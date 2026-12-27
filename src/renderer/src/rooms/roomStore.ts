import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError, type ConnectionStatus, type IncomingMessage, type SendReceipt } from '@adapters/types'
import { createId } from '@shared/id'
import { classifyOutboxSendError, type OutboxItem } from '@shared/outbox'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { cancelPlatformTurn, useBotStore, type DeliverOutcome } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { isSupersededTurnError, SEND_HARD_TIMEOUT_MS, SEND_TIMEOUT_TEXT, SendTimeoutError, withTimeout } from '@/store/delivery'
import { registerLocalRoomsProvider } from '@/lib/workspaceNavigation'
import type { Bot } from '@/types'
import {
  applyReplyUpdatesToBoard,
  BACKGROUND_ITEM_TTL_MS,
  classifyRoomReply,
  completeBackgroundBoardItem,
  findBackgroundBoardItems,
  cleanRoomReplyText,
  electTaskLead,
  freshRoomSession,
  isFinal,
  isHumanRoomMessage,
  mentions,
  normalizeLeadHistory,
  normalizeMentionName,
  normalizeRoomBoard,
  parseTeamControlDirectives,
  reapExpiredBackgroundItems,
  recordLeadHistory,
  refusesRoomFrame,
  roomBriefKey,
  roomFailureNotice,
  roomNoticeMember,
  roomRecipient,
  splitMentionSegments,
  stripFinalPrefix,
  summarizeReplyForBoard,
  isDefaultCollabPlatform,
  supportsCollabRooms,
  turnPrompt,
  upsertBoardItem,
  type BoardItemCorrelation,
  type CollabRoom,
  type LeadPitch,
  type RoomBoard,
  type RoomBoardDispatchReceipt,
  type RoomBoardItem,
  type RoomBoardPendingApproval,
  type RoomBoardPhase,
  type RoomMember,
  type RoomMessage,
  type RoomReference,
  type TeamRoutingMode
} from './model'

export type { TeamRoutingMode } from './model'
import {
  buildBranchConclusionMessage,
  canBranchRoom,
  createBranchedRoom,
  normalizeRoomBranchOrigin,
  type SendBranchConclusionResult
} from './roomBranch'
import {
  advanceRoomMemory,
  normalizeRoomMemory,
  normalizeRoomPromptBudget,
  rebuildRoomMemory,
  setRoomMemoryNotes
} from './roomMemory'
import { createShardedRoomStorage } from './roomStorage'
import {
  COORDINATOR_ROOM_SUFFIX,
  DEFAULT_THREAD_TITLE,
  deriveRoomTitleFromPrompt,
  isGenericRoomTitle
} from './roomTitle'
import { requestedTool } from './toolRequests'
import { capabilityEvidence, carryOverClaims, classifyTeamBrief, pickRoutedResponder } from './teamCoordination'
import { checkpointMarker, evaluateFinalGate } from './teamBoard'
import { fetchOpenDispatchWork, hasRecordedTaskEvidence } from './roomOpenWork'
import { recordReplyArtifacts, roomArtifactStore } from './roomArtifactRuntime'


function safeListRoomArtifacts(roomId: string): ReturnType<ReturnType<typeof roomArtifactStore>['listByRoom']> {
  try {
    return roomArtifactStore().listByRoom(roomId)
  } catch {
    return []
  }
}

export interface RoomTurnProgress {
  turn: number
  limit: number
  activityLabel?: string
}

export interface RoomQueuedTurnRef {
  botId: string
  triggerId: string
  handoffId?: string
}

export interface RoomRoundLimitPause {
  limit: number
  pending: RoomQueuedTurnRef[]
  pendingTool?: {
    botId: string
    name: string
    args: Record<string, unknown>
    postId: string
  }
}

interface QueuedRoomTurn {
  member: RoomMember
  trigger: RoomMessage
  handoff?: RoomMessage
  /** Present when continueRoom folded an outbox item in; released only once actually dispatched. */
  outboxItemId?: string
}

interface SlackDestination {
  channel: string
  thread?: string
  bindingGeneration?: number
}

interface RoomState {
  externalAudiences: Record<string, string | undefined>
  slackDestinations: Record<string, SlackDestination | undefined>
  rooms: CollabRoom[]
  speakers: Record<string, string | undefined>
  activeSpeakers: Record<string, string[] | undefined>
  liveReplies: Record<string, RoomMessage | undefined>
  turnProgress: Record<string, RoomTurnProgress | undefined>
  errors: Record<string, string | undefined>
  roundLimitPauses: Record<string, RoomRoundLimitPause | undefined>
}

function roomStorageBacking(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

const ROOMS_STORAGE_KEY = 'botark-collaboration-rooms'
let warnedRoomStorage = false
const roomPersistence = createShardedRoomStorage({
  name: ROOMS_STORAGE_KEY,
  backing: roomStorageBacking,
  onError: (error) => {
    if (warnedRoomStorage) return
    warnedRoomStorage = true
    console.warn('[rooms] could not save collaboration rooms:', error instanceof Error ? error.name : 'error')
  },
  debounceMs: 350
})

export const flushRoomPersistence = roomPersistence.flush

export function clearRoomPersistence(): void {
  roomPersistence.storage.removeItem(ROOMS_STORAGE_KEY)
}

if (typeof window !== 'undefined') {
  window.addEventListener?.('pagehide', flushRoomPersistence)
}

export const useRooms = create<RoomState>()(
  persist(
    (): RoomState => ({
      rooms: [],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    }),
    {
      name: ROOMS_STORAGE_KEY,
      storage: roomPersistence.storage,
      partialize: (s) => ({ rooms: s.rooms }),
      onRehydrateStorage: () => (state) => {
        if (state) roomPersistence.rebindRestored(state.rooms)
      },
      merge: (persisted, current) => {
        const raw = persisted && typeof persisted === 'object' ? (persisted as { rooms?: unknown }) : {}
        const safeRooms = Array.isArray(raw.rooms)
          ? raw.rooms
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string'))
              .map((r) => {
                const memory = r.memory !== undefined ? normalizeRoomMemory(r.memory) : undefined
                const promptBudget = r.promptBudget !== undefined ? normalizeRoomPromptBudget(r.promptBudget) : undefined
                const branchOrigin = r.branchOrigin !== undefined ? normalizeRoomBranchOrigin(r.branchOrigin) : undefined
                let board = r.board !== undefined ? normalizeRoomBoard(r.board) : undefined
                if (board) {
                  board = reapExpiredBackgroundItems(board, Date.now(), { requireSessionId: true })
                }
                if (board?.resumeDispatch) {
                  board = { ...board, checkpoint: { kind: 'needs_user', at: Date.now(), reasons: [
                    'An automatic continuation was interrupted. Its remote action may still be running; check the agent before explicitly continuing.'
                  ] } }
                }
                const leadHistory = r.leadHistory !== undefined ? normalizeLeadHistory(r.leadHistory) : undefined
                return {
                  id: String(r.id),
                  title: typeof r.title === 'string' && r.title.trim() ? r.title : '协作讨论',
                  pinned: typeof r.pinned === 'boolean' ? r.pinned : undefined,
                  unread: typeof r.unread === 'number' && Number.isFinite(r.unread) && r.unread > 0 ? Math.floor(r.unread) : undefined,
                  avatar: typeof r.avatar === 'string' ? r.avatar : undefined,
                  avatarShape: typeof r.avatarShape === 'string' ? r.avatarShape : undefined,
                  avatarColor: typeof r.avatarColor === 'string' ? r.avatarColor : undefined,
                  members: Array.isArray(r.members) ? (r.members as RoomMember[]).map((m) => ({
                    ...m,
                    cursor: typeof m.cursor === 'number' && Number.isFinite(m.cursor) ? Math.max(0, Math.floor(m.cursor)) : 0,
                    ...(typeof m.briefKey === 'string' ? { briefKey: m.briefKey } : {})
                  })) : [],
                  messages: Array.isArray(r.messages) ? (r.messages as RoomMessage[]).map((m) =>
                    r.finalId && m?.id === r.finalId ? { ...m, final: true } : m
                  ) : [],
                  mode: r.mode === 'manual' ? ('manual' as const) : r.mode === 'team' ? ('team' as const) : ('auto' as const),
                  limit: typeof r.limit === 'number' && r.limit > 0 ? r.limit : 6,
                  brief: typeof r.brief === 'string' ? r.brief : '',
                  coordinatorId: typeof r.coordinatorId === 'string' ? r.coordinatorId : undefined,
                  slackParent: typeof r.slackParent === 'string' ? r.slackParent : undefined,
                  slackChannel: typeof r.slackChannel === 'string' ? r.slackChannel : undefined,
                  slackThread: typeof r.slackThread === 'string' ? r.slackThread : undefined,
                  finalId: typeof r.finalId === 'string' ? r.finalId : undefined,
                  createdAt: typeof r.createdAt === 'number' ? r.createdAt : undefined,
                  ...(memory ? { memory } : {}),
                  ...(promptBudget ? { promptBudget } : {}),
                  ...(branchOrigin ? { branchOrigin } : {}),
                  ...(board ? { board } : {}),
                  ...(leadHistory ? { leadHistory } : {})
                }
              })
          : []
        return { ...current, rooms: safeRooms }
      }
    }
  )
)

registerLocalRoomsProvider(() => useRooms.getState().rooms)

const isConnectedStatus = (status?: ConnectionStatus) =>
  status === 'online' || status === 'attention' || status === 'busy'

function turnLockKey(member: Pick<RoomMember, 'accountId' | 'agentId'>): string {
  return member.agentId ? `${member.accountId}::${member.agentId}` : member.accountId
}

function findBotForMember(member: RoomMember, bots: Bot[], occupiedIds: ReadonlySet<string>): Bot | undefined {
  return (
    bots.find((b) => b.id === member.botId) ??
    bots.find(
      (b) =>
        !occupiedIds.has(b.id) &&
        b.platformId === member.platform &&
        (b.activeAccountId === member.accountId || b.accountIds?.includes(member.accountId)) &&
        (!member.agentId || b.selectedAgentId === member.agentId)
    )
  )
}

function reconcileRoomMemberList(
  members: RoomMember[],
  bots: Bot[],
  accounts: Record<string, { handle?: string } | undefined>
): { members: RoomMember[]; changed: boolean } {
  let changed = false
  const usedNames = new Set<string>()
  const eligibleMembers = members.filter((member) => {
    if (supportsCollabRooms(member.platform)) return true
    changed = true
    return false
  })
  const occupiedIds = new Set(eligibleMembers.map((member) => member.botId))
  const next = eligibleMembers.map((member) => {
    const bot = findBotForMember(member, bots, occupiedIds)
    if (!bot) {
      usedNames.add(normalizeMentionName(member.name))
      return member
    }
    const nextBotId = bot.id || member.botId
    occupiedIds.add(nextBotId)
    const nextAccountId =
      bot.activeAccountId ||
      (bot.accountIds?.includes(member.accountId) ? member.accountId : bot.accountIds?.[0]) ||
      member.accountId
    const nextAgentId = bot.selectedAgentId
    const rawName = bot.name?.trim()
    let nextName = member.name
    if (rawName) {
      const handle = accounts[nextAccountId]?.handle?.trim()
      const escapedRaw = rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const matchesWithHandle =
        Boolean(handle) && member.name.toLowerCase() === `${rawName} · ${handle}`.toLowerCase()
      const matchesWithNum = new RegExp(`^${escapedRaw} \\(\\d+\\)$`, 'i').test(member.name)
      if (
        member.name.toLowerCase() === rawName.toLowerCase() ||
        matchesWithHandle ||
        matchesWithNum
      ) {
        nextName = member.name
      } else {
        nextName = rawName
      }
      if (usedNames.has(normalizeMentionName(nextName))) {
        if (handle && !usedNames.has(normalizeMentionName(`${rawName} · ${handle}`))) {
          nextName = `${rawName} · ${handle}`
        } else {
          let n = 2
          while (usedNames.has(normalizeMentionName(`${rawName} (${n})`))) n++
          nextName = `${rawName} (${n})`
        }
      }
    }
    usedNames.add(normalizeMentionName(nextName))
    const resetSession = nextAccountId !== member.accountId || nextAgentId !== member.agentId
    if (
      nextBotId !== member.botId ||
      nextAccountId !== member.accountId ||
      nextAgentId !== member.agentId ||
      nextName !== member.name
    ) {
      changed = true
      return {
        ...member,
        botId: nextBotId,
        accountId: nextAccountId,
        agentId: nextAgentId,
        name: nextName,
        ...(resetSession ? freshRoomSession(member.platform) : {})
      }
    }
    return member
  })
  return { members: changed ? next : members, changed }
}

function initialMember(bot: Bot): RoomMember {
  return {
    botId: bot.id, platform: bot.platformId, accountId: bot.activeAccountId,
    agentId: bot.selectedAgentId, name: bot.name.trim() || bot.id, ...freshRoomSession(bot.platformId)
  }
}

function revokeCoordination(room: CollabRoom): CollabRoom {
  stopRoom(room.id)
  return {
    ...room, coordinatorId: undefined, mode: 'manual',
    members: room.members.filter((m) => m.botId === room.coordinatorId)
  }
}

export function setRoomAdministrator(botId: string, enabled: boolean) {
  const existing = useRooms.getState().rooms.find((r) => r.coordinatorId === botId)
  if (existing) {
    if (!enabled) update(existing.id, revokeCoordination)
    return existing.id
  }
  const { bots, accounts } = useBotStore.getState()
  const owner = bots.find((b) => b.id === botId)
  if (!enabled || !owner || !supportsCollabRooms(owner.platformId)) return
  const members = [owner, ...bots.filter((b) => b !== owner && isDefaultCollabPlatform(b.platformId))].map(initialMember)
  const room: CollabRoom = {
    id: createId('room'), title: owner.name + COORDINATOR_ROOM_SUFFIX, coordinatorId: owner.id,
    members: reconcileRoomMemberList(members, bots, accounts).members,
    messages: [], brief: '', mode: 'auto', limit: 8, createdAt: Date.now()
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))
  return room.id
}

function reconcileRooms(targetRoomId?: string) {
  const { bots, accounts } = useBotStore.getState()
  const { rooms } = useRooms.getState()
  let anyChanged = false
  const nextRooms = rooms.map((room) => {
    if (targetRoomId && room.id !== targetRoomId) return room
    let members = room.members
    if (room.coordinatorId) {
      const owner = bots.find((b) => b.id === room.coordinatorId)
      const original = members.find((m) => m.botId === room.coordinatorId)
      if (!owner || !supportsCollabRooms(owner.platformId) || owner.activeAccountId !== original?.accountId || owner.selectedAgentId !== original?.agentId) {
        anyChanged = true
        return revokeCoordination(room)
      }
      const roster = [owner, ...bots.filter((b) => b !== owner && isDefaultCollabPlatform(b.platformId))].map((b) =>
        members.find((m) => m.botId === b.id) ?? initialMember(b)
      )
      if (roster.length !== members.length || roster.some((m, i) => m !== members[i])) {
        stopRoom(room.id)
        members = roster
      }
    }
    const res = reconcileRoomMemberList(members, bots, accounts)
    if (!res.changed && members === room.members) return room
    anyChanged = true
    if (res.members.some((m, i) => m.accountId !== members[i]!.accountId || m.agentId !== members[i]!.agentId)) {
      stopRoom(room.id)
    }
    return { ...room, members: res.members }
  })
  if (anyChanged) {
    useRooms.setState({ rooms: nextRooms })
  }
}

useBotStore.subscribe((state, prev) => {
  if (state.bots !== prev.bots) {
    reconcileRooms()
  }
  if (state.accounts !== prev.accounts) {
    for (const room of useRooms.getState().rooms) if (room.board?.checkpoint?.resumeRound !== undefined) void resumeSettledTeam(room.id)
  }
})

interface RoomRunTimeouts {
  prepMs?: number
  turnMs?: number
  predecessorGraceMs?: number
}

interface RoomRun {
  controller: AbortController
  finished: Promise<void>
  finish: () => void
  slackDestination?: SlackDestination
}

const pendingTurns = new Map<string, Promise<unknown>>()
const runs = new Map<string, RoomRun>()

export type RoomRunLifecyclePhase = 'queued' | 'connecting' | 'streaming' | 'waiting_tool' | 'retrying'

export interface RoomRunLifecycleEvent {
  type: 'start' | 'phase' | 'activity' | 'end'
  roomId: string
  phase?: RoomRunLifecyclePhase
  botId?: string
  /** Short non-sensitive status label (phase or tool name) — never prompt or message text. */
  summary?: string
}

/** Only plain tool identifiers may surface in `list_active_runs[].lastSummary`, never arbitrary bot prose. */
const SAFE_ROOM_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

let roomRunObserver: ((event: RoomRunLifecycleEvent) => void) | undefined

/** Observe local room-turn lifecycle transitions (used by the Dispatch MCP Active Runs bridge). */
export function setRoomRunObserver(observer: ((event: RoomRunLifecycleEvent) => void) | undefined): void {
  roomRunObserver = observer
}

function emitRoomRun(event: RoomRunLifecycleEvent): void {
  if (!roomRunObserver) return
  try {
    roomRunObserver(event)
  } catch {
    /* observers must never break a room turn */
  }
}

/** True while a room loop is active (used by scheduled prompts to avoid interrupting a turn). */
export function isRoomRunning(id: string): boolean {
  const state = useRooms.getState()
  return runs.has(id) || Boolean(state.speakers[id]) || Boolean(state.activeSpeakers[id]?.length)
}
const activeAccounts = new Set<string>()

export function getRoomBusyAccountKeys(): ReadonlySet<string> {
  return activeAccounts
}

export function isRoomMemberUnavailable(member: RoomMember): boolean {
  if (activeAccounts.has(turnLockKey(member)) || isAccountBusyInStore(member.accountId)) return true
  const state = useBotStore.getState()
  const account = state.accounts[member.accountId]
  if (account?.pending) return true
  const adapterStatus = adapterRegistry.get(member.platform)?.getStatus(member.accountId)
  if (adapterStatus === 'busy' || account?.status === 'busy') return true
  const adapterOffline = !adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error'
  const storeOffline = !account || account.status === 'offline' || account.status === 'error'
  return adapterOffline && storeOffline
}
const roomById = (id: string) => useRooms.getState().rooms.find((r) => r.id === id)

const forwardedSpontaneousRefs = new Set<string>()

const TEAM_PROGRESS_MAX_CHARS = 360
const TEAM_PROGRESS_REJECT_RE =
  /\[(?:FINAL|HANDOFF|TOOL|NEEDS[ _-]?YOU|DECISION|ARTIFACT|QUESTION)\]|(?:https?|grok(?:att|store|doc)):\/\/|\r?\n|\b(?:done|finished|confirmed|verified|sent|found|attached|here (?:is|are)|closed)\b/i
const TEAM_PROGRESS_GERUND_VERBS =
  '(?:working\\s+on|checking|looking(?:\\s+(?:into|at|up|for))?|searching|researching|submitting|setting\\s+up|reviewing|auditing|inspecting|tracing|verifying|investigating|pulling|gathering|analy[sz]ing|testing|building|packaging|staging|running|starting|preparing|drafting|retrying|fetching|opening|loading|reading|comparing|compiling|scheduling|creating|generating)'
const TEAM_PROGRESS_BASE_VERBS =
  '(?:work\\s+on|check|look(?:\\s+(?:into|at|up|for))?|search|research|submit|set\\s+up|review|audit|inspect|trace|verify|investigate|pull|gather|analy[sz]e|test|build|package|stage|run|start|prepare|draft|retry|fetch|open|load|read|compare|compile|schedule|create|generate)'
const TEAM_PROGRESS_OPENING_RE = new RegExp(
  `^(?:(?:ok(?:ay)?|sure|got it|copy that|roger|alright)[,.\\s—–-]+)?(?:${TEAM_PROGRESS_GERUND_VERBS}|on it|one moment|hang on|i(?:['’]m|\\s+am)\\s+(?:${TEAM_PROGRESS_GERUND_VERBS}|on it)|(?:let me|i(?:['’]ll|\\s+will))\\s+${TEAM_PROGRESS_BASE_VERBS})\\b`,
  'i'
)

// A provider can finish an acknowledgement bubble while its actual work is ongoing.
export function isTeamProgressOnly(text: string, hasPayload = false): boolean {
  const body = text.trim()
  if (!body || hasPayload) return false
  if (
    /^[\p{Zs}\t]*\[(?:HANDOFF|TEAM_ACTION|PASS)\]/imu.test(body) ||
    /^[\p{Zs}\t]*```(?:json[\p{Zs}\t]+)?botark-team\b/imu.test(body)
  ) {
    return false
  }
  if (checkpointMarker(body) === 'checkpoint' || /^\[TOOL\]|^status:/i.test(body)) return true
  if (/^\[(?:FINAL|HANDOFF|NEEDS[ _-]?YOU|DECISION|ARTIFACT|QUESTION)\]/im.test(body)) return false
  if (/^progress:/i.test(body)) return true
  if (body.length > TEAM_PROGRESS_MAX_CHARS || TEAM_PROGRESS_REJECT_RE.test(body)) return false
  return TEAM_PROGRESS_OPENING_RE.test(body)
}

function isBackgroundItemExpired(item: RoomBoardItem, now: number): boolean {
  return (item.expiresAt ?? item.updatedAt + BACKGROUND_ITEM_TTL_MS) <= now
}

export function hasLiveCurrentWaveBackground(board: RoomBoard | undefined, now = Date.now()): boolean {
  if (!board) return false
  return board.items.some(
    (item) =>
      item.status === 'background' &&
      (item.taskId === undefined || item.taskId === board.taskId) &&
      (item.wave === undefined || item.wave >= board.wave) &&
      !isBackgroundItemExpired(item, now)
  )
}

/**
 * Refreshes `expiresAt` on any live `background` board item belonging to `accountId`
 * (and matching `sessionId` when present) so genuinely active long-running tasks
 * stay alive while truly dead ones expire cleanly.
 */
export function touchBackgroundBoardItem(
  accountId: string,
  sessionId: string | undefined,
  now = Date.now()
): void {
  if (!accountId) return
  const rooms = useRooms.getState().rooms
  let anyChanged = false
  const nextRooms = rooms.map((room) => {
    const board = room.board
    if (!board) return room
    const matchingBotIds = new Set(
      room.members.filter((m) => m.accountId === accountId).map((m) => m.botId)
    )
    if (matchingBotIds.size === 0) return room
    let roomChanged = false
    const nextItems = board.items.map((item) => {
      if (item.status !== 'background' || !matchingBotIds.has(item.ownerBotId)) return item
      if (sessionId && item.sessionId && item.sessionId !== sessionId) return item
      roomChanged = true
      return {
        ...item,
        expiresAt: now + BACKGROUND_ITEM_TTL_MS,
        updatedAt: now
      }
    })
    if (!roomChanged) return room
    anyChanged = true
    return {
      ...room,
      board: {
        ...board,
        items: nextItems,
        updatedAt: now
      }
    }
  })
  if (anyChanged) {
    useRooms.setState({ rooms: nextRooms })
  }
}

export interface SpontaneousRoomCorrelation extends BoardItemCorrelation {
  roomId?: string
}

export interface SpontaneousRoomPayload {
  media?: RoomMessage['media']
  widgets?: RoomMessage['widgets']
  richWidgets?: RoomMessage['richWidgets']
}

function hasRoomPayload(payload?: SpontaneousRoomPayload): boolean {
  return Boolean(payload?.media?.length || payload?.widgets?.length || payload?.richWidgets?.length)
}

/**
 * Append a bot-initiated message (not a room turn reply).
 * Transcript posts still fan out to every room containing the bot unless `roomId`
 * correlation is known. Background board completion never uses `ownerBotId` alone:
 * it requires a unique in-flight background item, or explicit room/task/item/attempt correlation.
 */
export function appendSpontaneousBotMessage(
  botId: string,
  text: string,
  refId?: string,
  correlation?: SpontaneousRoomCorrelation,
  payload?: SpontaneousRoomPayload
): void {
  const body = text.trim()
  const hasPayload = hasRoomPayload(payload)
  if (!body && !hasPayload) return
  const progressOnly = isTeamProgressOnly(body, hasPayload)
  const state = useRooms.getState()
  const candidateRooms = state.rooms.filter((room) => {
    if (correlation?.roomId && room.id !== correlation.roomId) return false
    return room.members.some((m) => m.botId === botId)
  })

  const backgroundMatches: Array<{ roomId: string; item: RoomBoardItem }> = []
  for (const room of candidateRooms) {
    if (!room.board) continue
    for (const item of findBackgroundBoardItems(room.board, botId, correlation)) {
      if (progressOnly) continue
      if (!correlation?.sessionId && !(correlation?.roomId && correlation.itemId && correlation.attemptId)) continue
      if (correlation.sessionId && !item.sessionId && !correlation.attemptId) continue
      backgroundMatches.push({ roomId: room.id, item })
    }
  }
  // Completing by ownerBotId across rooms is unsafe. Only a unique correlated
  // (or uniquely pending) background item may flip to done.
  const completionTarget = backgroundMatches.length === 1 ? backgroundMatches[0] : undefined

  for (const room of candidateRooms) {
    const member = room.members.find((m) => m.botId === botId)
    if (!member) continue
    // Per-room dedupe on the source message id (re-delivered events must not double-post).
    if (refId) {
      const key = `${room.id}|${botId}|${refId}`
      if (forwardedSpontaneousRefs.has(key) ||
        room.messages.some((m) => m.authorBotId === botId && m.sourceMessageId === refId)) continue
      forwardedSpontaneousRefs.add(key)
      if (forwardedSpontaneousRefs.size > 4000) {
        forwardedSpontaneousRefs.delete(forwardedSpontaneousRefs.values().next().value!)
      }
    }
    const media = payload?.media?.length ? payload.media : undefined
    const widgets = payload?.widgets?.length ? payload.widgets : undefined
    const richWidgets = payload?.richWidgets?.length ? payload.richWidgets : undefined
    const mediaSource =
      media || widgets || richWidgets || (member.platform === 'grok' && /grok(?:att|store|doc):\/\//i.test(body))
        ? {
            accountId: member.accountId,
            platform: member.platform,
            agentId: member.agentId,
            sessionId: correlation?.sessionId ?? member.sessionId
          }
        : undefined
    // Append only — never submitBrief() (which would stop an active run and re-trigger room turns).
    const post: RoomMessage = {
      id: createId('post'), author: member.name, authorBotId: botId, text: body,
      ...(hasPayload && !body ? { localOnly: true } : {}),
      ...(media ? { media } : {}),
      ...(mediaSource ? { mediaSource } : {}),
      ...(widgets ? { widgets } : {}),
      ...(richWidgets ? { richWidgets } : {}),
      ...(refId ? { sourceMessageId: refId } : {}), createdAt: Date.now()
    }
    update(room.id, (r) => {
      const next = advanceRoomMemory({ ...r, messages: [...r.messages, post] })
      if (!next.board || !completionTarget || completionTarget.roomId !== r.id) return next
      const completed = completeBackgroundBoardItem(next.board, botId, member.name, body, {
        itemId: completionTarget.item.id,
        ...(completionTarget.item.taskId ? { taskId: completionTarget.item.taskId } : {}),
        ...(completionTarget.item.attemptId ? { attemptId: completionTarget.item.attemptId } : {}),
        ...(correlation?.taskId ? { taskId: correlation.taskId } : {}),
        ...(correlation?.itemId ? { itemId: correlation.itemId } : {}),
        ...(correlation?.attemptId ? { attemptId: correlation.attemptId } : {}),
        ...(completionTarget.item.sessionId ? { sessionId: completionTarget.item.sessionId } : {})
      })
      if (completed !== next.board) {
        recordReplyArtifacts({
          roomId: r.id,
          taskId: completionTarget.item.taskId ?? next.board.taskId,
          itemId: completionTarget.item.id,
          ...(completionTarget.item.attemptId ? { attemptId: completionTarget.item.attemptId } : {}),
          botId,
          botName: member.name,
          text: body
        })
      }
      return { ...next, board: completed !== next.board && completed.checkpoint?.resumeRound !== undefined ? { ...completed, checkpoint: { ...completed.checkpoint, resumeTriggerId: post.id } } : completed }
    })
    if (completionTarget?.roomId === room.id) void resumeSettledTeam(room.id)
  }
}

/** Route late adapter events by the parked room session, not the active direct-chat bot.
 * If more than one room/attempt matches, do not forward to any.
 */
const pendingLateRoomReplies = new Map<string, {
  roomId: string
  botId: string
  accountId: string
  taskId: string
  sessionId?: string
  reply?: { sessionId: string; text: string; refId: string; payload?: SpontaneousRoomPayload }
}>()
export function forwardCorrelatedRoomReply(
  accountId: string,
  sessionId: string | undefined,
  text: string,
  refId: string,
  conversationId?: string,
  payload?: SpontaneousRoomPayload
): boolean {
  const hasPayload = hasRoomPayload(payload)
  const active = conversationId ? pendingLateRoomReplies.get(conversationId) : undefined
  if (active && active.accountId === accountId && sessionId && (!active.sessionId || active.sessionId === sessionId)) {
    active.reply = { sessionId, text, refId, ...(hasPayload ? { payload } : {}) }
    return true
  }
  if (!sessionId || (!text.trim() && !hasPayload)) return false
  const matches = useRooms.getState().rooms.flatMap((room) => room.board ? room.members
    .filter((member) => member.accountId === accountId)
    .flatMap((member) => findBackgroundBoardItems(room.board!, member.botId, { sessionId })
      .filter((item) => item.sessionId === sessionId)
      .map((item) => ({ roomId: room.id, botId: member.botId, item }))) : [])
  if (matches.length !== 1) return false
  const match = matches[0]!
  appendSpontaneousBotMessage(match.botId, text, refId, {
    roomId: match.roomId, sessionId, itemId: match.item.id, taskId: match.item.taskId, attemptId: match.item.attemptId
  }, payload)
  return true
}

export const roomRunFinished = (id: string) => runs.get(id)?.finished

export function roomSlackDestination(room: CollabRoom): SlackDestination | undefined {
  if (room.coordinatorId) return
  const binding = useRooms.getState().slackDestinations[room.slackParent ?? room.id]
  const active = runs.get(room.id)
  if (active) return active.slackDestination
  if (binding && room.slackChannel) return { ...binding, channel: room.slackChannel, thread: room.slackThread }
  return binding
}

export function isViewingRoom(id: string): boolean {
  const state = useBotStore.getState()
  if (state.selectedBotId !== id || state.settingsOpen || state.canvasOpen || state.liveRunsOpen || state.webSessionOpen) return false
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
  return true
}

function countNewBotMessages(prev: readonly RoomMessage[], next: readonly RoomMessage[]): number {
  if (next.length <= prev.length) return 0
  return next.slice(prev.length).filter((message) =>
    !message.notice &&
    message.author !== 'Tool' &&
    !message.localOnly &&
    !isHumanRoomMessage(message) &&
    !message.author.startsWith('Slack ')
  ).length
}

function withRoomUnread(prev: CollabRoom, next: CollabRoom): CollabRoom {
  const added = countNewBotMessages(prev.messages, next.messages)
  if (added <= 0 || isViewingRoom(prev.id)) return next
  return { ...next, unread: (prev.unread ?? 0) + added }
}

function update(id: string, fn: (room: CollabRoom) => CollabRoom) {
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => (r.id === id ? withRoomUnread(r, fn(r)) : r))
  }))
}

export function markRoomRead(id: string) {
  const room = roomById(id)
  if (!room || !room.unread) return
  update(id, (r) => ({ ...r, unread: undefined }))
}

/** Clear unread only while the room is actually visible on screen. */
export function markRoomReadIfViewing(id: string) {
  if (!isViewingRoom(id)) return
  markRoomRead(id)
}

export function setRoomAvatar(id: string, avatar: string | undefined) {
  update(id, (r) => {
    const { avatar: _drop, ...rest } = r
    return avatar ? { ...rest, avatar } : rest
  })
}

export function setRoomCharacter(id: string, character: { shape?: string; color?: string }) {
  update(id, (r) => {
    const { avatar: _drop, ...rest } = r
    return {
      ...rest,
      avatarShape: character.shape ?? r.avatarShape,
      avatarColor: character.color ?? r.avatarColor
    }
  })
}

export function resetRoomAppearance(id: string) {
  update(id, (r) => {
    const { avatar: _a, avatarShape: _s, avatarColor: _c, ...rest } = r
    return rest
  })
}

function recordHandoff(roomId: string, post: RoomMessage, botId: string) {
  update(roomId, (room) => {
    const target = room.messages.find((message) => message.id === post.id)
    if (!target || target.handoffBotIds?.includes(botId)) return room
    const handoffBotIds = [...(target.handoffBotIds ?? []), botId]
    const messages = room.messages.map((message) =>
      message.id === post.id ? { ...message, handoffBotIds } : message
    )
    let memory = room.memory
    const digestIndex = memory?.digest.findIndex((item) => item.messageId === post.id) ?? -1
    if (memory && digestIndex >= 0 && !/→ \d+ handoff/.test(memory.digest[digestIndex]!.text)) {
      const item = memory.digest[digestIndex]!
      const suffix = ` → ${handoffBotIds.length} handoff${handoffBotIds.length > 1 ? 's' : ''}`
      const digest = [...memory.digest]
      digest[digestIndex] = { ...item, text: `${item.text.slice(0, Math.max(0, 150 - suffix.length))}${suffix}` }
      memory = { ...memory, digest }
    }
    return { ...room, messages, ...(memory !== room.memory ? { memory } : {}) }
  })
}

export function stopRoom(id: string) {
  for (const [key, entry] of pendingLateRoomReplies) if (entry.roomId === id) pendingLateRoomReplies.delete(key)
  update(id, (r) => {
    if (r.board?.resumeDispatch && runs.has(id)) return { ...r, board: { ...r.board, checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Automatic continuation stopped; verify remote work before continuing.'] } } }
    return r.board?.checkpoint?.resumeRound !== undefined ? { ...r, board: { ...r.board, checkpoint: { ...r.board.checkpoint, resumeRound: undefined } } } : r
  })
  const run = runs.get(id)
  runs.delete(id)
  run?.controller.abort()
  run?.finish()
  if (run) emitRoomRun({ type: 'end', roomId: id })
  void useOutboxStore.getState().pauseRoom(id, 'room-stopped').catch(() => undefined)
  useRooms.setState((s) => ({
    speakers: { ...s.speakers, [id]: undefined },
    activeSpeakers: { ...s.activeSpeakers, [id]: undefined },
    liveReplies: { ...s.liveReplies, [id]: undefined },
    turnProgress: { ...s.turnProgress, [id]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [id]: undefined }
  }))
}

function setRoomActiveSpeakers(id: string, names: readonly string[]) {
  const unique = [...new Set(names.filter(Boolean))]
  useRooms.setState((s) => ({
    activeSpeakers: { ...s.activeSpeakers, [id]: unique.length ? unique : undefined },
    speakers: { ...s.speakers, [id]: unique.length ? unique.join(', ') : undefined }
  }))
}

function removeRoomActiveSpeakerPatch(
  state: RoomState,
  id: string,
  memberName: string
): Pick<RoomState, 'speakers' | 'activeSpeakers'> {
  const prevList = state.activeSpeakers[id]
  if (prevList?.length) {
    const nextList = prevList.filter((name) => name !== memberName)
    return {
      activeSpeakers: { ...state.activeSpeakers, [id]: nextList.length ? nextList : undefined },
      speakers: { ...state.speakers, [id]: nextList.length ? nextList.join(', ') : undefined }
    }
  }
  return {
    activeSpeakers: state.activeSpeakers,
    speakers: clearRoomSpeaker(state, id, memberName)
  }
}

export function setRoomTaskLead(roomId: string, botId: string): void {
  update(roomId, (r) => {
    const member = r.members.find((m) => m.botId === botId)
    if (!member) return r
    const now = Date.now()
    const leadHistory = recordLeadHistory(r.leadHistory, botId)
    const board: RoomBoard = r.board
      ? { ...r.board, leadBotId: botId, updatedAt: now }
      : {
          taskId: createId('task'),
          brief: r.brief || r.title,
          leadBotId: botId,
          phase: 'executing',
          wave: 1,
          items: [],
          decisions: [],
          openQuestions: [],
          updatedAt: now
        }
    return { ...r, board, leadHistory }
  })
}

export function markRoomGoalDone(roomId: string): void {
  update(roomId, (r) => {
    if (!r.board) return r
    const { checkpoint: _cleared, pendingApproval: _clearedApproval, ...rest } = r.board
    return {
      ...r,
      board: {
        ...rest,
        phase: 'done',
        updatedAt: Date.now()
      }
    }
  })
}

export async function continueRoomGoal(roomId: string): Promise<void> {
  if (runs.has(roomId)) return
  const room = roomById(roomId)
  if (!room || room.mode !== 'team' || room.coordinatorId || !room.board) return
  const lead = room.board.leadBotId
    ? room.members.find((m) => m.botId === room.board!.leadBotId)
    : undefined
  if (!lead) return
  update(roomId, (r) => {
    if (!r.board) return r
    const { checkpoint: _cleared, pendingApproval: _clearedApproval, ...rest } = r.board
    return {
      ...r,
      board: {
        ...rest,
        phase: r.board.phase === 'done' ? 'executing' : r.board.phase,
        updatedAt: Date.now()
      }
    }
  })
  await submitBrief(roomId, 'Continue from checkpoint and finish with [FINAL].')
}

export async function resolveRoomPendingApproval(
  id: string,
  decision: { approvalId: string; approved: boolean; option?: string; note?: string }
): Promise<boolean> {
  if (runs.has(id)) return false
  const room = roomById(id)
  const board = room?.board
  const pending = board?.pendingApproval
  if (!room || room.mode !== 'team' || room.coordinatorId || !board || !pending) return false
  if (pending.id !== decision.approvalId || pending.taskId !== board.taskId) return false

  const owner = room.members.find((m) => m.botId === pending.ownerBotId)
  if (!owner || !isMemberHealthyForTeamWave(owner)) {
    const notice: RoomMessage = {
      id: createId('post'),
      author: 'BotArk',
      notice: true,
      text: `Cannot apply decision: ${pending.ownerName} is offline or unavailable.`,
      createdAt: Date.now()
    }
    update(id, (r) => ({ ...r, messages: [...r.messages, notice] }))
    return false
  }

  const option = decision.option?.trim() || ''
  const note = decision.note?.trim() || ''
  const text = decision.approved
    ? `Approved${option ? `: ${option}` : ''}${note ? ` — ${note}` : ''}`
    : `Denied${note ? ` — ${note}` : ''}`
  const now = Date.now()
  const userMessage: RoomMessage = {
    id: createId('post'),
    author: 'User',
    text,
    createdAt: now
  }
  const nextWave = board.wave + 1
  setError(id)
  update(id, (r) => {
    if (!r.board) return r
    const {
      pendingApproval: _clearedApproval,
      checkpoint: _clearedCheckpoint,
      resumeDispatch: _clearedResume,
      ...rest
    } = r.board
    return advanceRoomMemory({
      ...r,
      finalId: undefined,
      messages: [...r.messages, userMessage],
      board: {
        ...rest,
        leadBotId: owner.botId,
        phase: 'executing',
        wave: nextWave,
        openQuestions: [],
        updatedAt: now
      },
      leadHistory: recordLeadHistory(r.leadHistory, owner.botId)
    })
  })

  const run = createRoomRun(id, roomSlackDestination(room))
  try {
    await runTeamLeadLoop(id, run, {
      initialLeadBotId: owner.botId,
      initialTrigger: userMessage,
      startWave: nextWave,
      startRound: 0
    })
  } catch (e) {
    if (!run.controller.signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: undefined },
        activeSpeakers: { ...s.activeSpeakers, [id]: undefined },
        liveReplies: { ...s.liveReplies, [id]: undefined },
        turnProgress: { ...s.turnProgress, [id]: undefined }
      }))
    }
    run.finish()
    void resumeSettledTeam(id)
  }
  return true
}

export async function retryRoomBoardMember(roomId: string, botId: string): Promise<boolean> {
  if (runs.has(roomId)) return false
  const room = roomById(roomId)
  const board = room?.board
  if (!room || room.mode !== 'team' || room.coordinatorId || !board) return false
  const member = room.members.find((m) => m.botId === botId)
  if (!member || !isMemberHealthyForTeamWave(member)) {
    const label = member?.name ?? botId
    const reason = `Cannot retry ${label}: offline or unavailable.`
    setError(roomId, reason)
    const notice: RoomMessage = {
      id: createId('post'),
      author: 'BotArk',
      notice: true,
      text: reason,
      createdAt: Date.now()
    }
    update(roomId, (r) => ({ ...r, messages: [...r.messages, notice] }))
    return false
  }

  const now = Date.now()
  const existingItem =
    board.items.findLast((i) => i.ownerBotId === botId && (i.status === 'failed' || i.status === 'background')) ??
    board.items.findLast((i) => i.ownerBotId === botId)
  const nextWave = board.wave
  const trigger: RoomMessage =
    room.messages.findLast((m) => m.handoffBotIds?.includes(botId)) ??
    room.messages.findLast((m) => !m.notice) ??
    room.messages.at(-1) ?? {
      id: board.taskId,
      author: 'User',
      text: board.brief || room.title,
      createdAt: now
    }

  setError(roomId)
  update(roomId, (r) => {
    if (!r.board) return r
    const { checkpoint: _clearedCheckpoint, ...rest } = r.board
    const cleanedItems = existingItem
      ? rest.items.filter((i) => !(i.ownerBotId === botId && i.status === 'background' && i.id !== existingItem.id))
      : rest.items.filter((i) => !(i.ownerBotId === botId && i.status === 'background'))
    return {
      ...r,
      board: upsertBoardItem(
        {
          ...rest,
          items: cleanedItems,
          phase: r.board.phase === 'done' ? 'executing' : r.board.phase,
          updatedAt: now
        },
        {
          ...(existingItem ? { itemId: existingItem.id } : {}),
          ownerBotId: member.botId,
          ownerName: member.name,
          summary: 'Retrying task',
          status: 'running',
          wave: nextWave,
          startedAt: now,
          timedOut: false,
          passed: false,
          updatedAt: now
        }
      )
    }
  })

  const run = createRoomRun(roomId, roomSlackDestination(room))
  const { signal } = run.controller
  let succeeded = false
  try {
    if (member.botId === board.leadBotId) {
      await runTeamLeadLoop(roomId, run, {
        initialLeadBotId: member.botId,
        initialTrigger: trigger,
        startWave: nextWave,
        startRound: 0
      })
      succeeded = true
    } else {
      setRoomActiveSpeakers(roomId, [member.name])
      useRooms.setState((s) => ({
        turnProgress: { ...s.turnProgress, [roomId]: { turn: 1, limit: room.limit } }
      }))
      const outcome = await executeTeamMemberTurn(roomId, member, trigger, signal, {
        isLeadTurn: false
      })
      signal.throwIfAborted()
      if (outcome.ok) {
        succeeded = true
        const latest = roomById(roomId)
        const latestBoard = latest?.board
        const lead = latestBoard?.leadBotId
          ? latest?.members.find((m) => m.botId === latestBoard.leadBotId)
          : undefined
        if (
          latest &&
          latestBoard &&
          lead &&
          lead.botId !== member.botId &&
          isMemberHealthyForTeamWave(lead) &&
          !hasLiveCurrentWaveBackground(latestBoard, Date.now())
        ) {
          await runTeamLeadLoop(roomId, run, {
            initialLeadBotId: lead.botId,
            initialTrigger: outcome.post,
            startWave: latestBoard.wave,
            startRound: 0
          })
        }
      }
    }
  } catch (e) {
    if (!signal.aborted) setError(roomId, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(roomId) === run) {
      runs.delete(roomId)
      emitRoomRun({ type: 'end', roomId })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [roomId]: undefined },
        activeSpeakers: { ...s.activeSpeakers, [roomId]: undefined },
        liveReplies: { ...s.liveReplies, [roomId]: undefined },
        turnProgress: { ...s.turnProgress, [roomId]: undefined }
      }))
    }
    run.finish()
    void resumeSettledTeam(roomId)
  }
  return succeeded
}

export async function skipRoomBoardMemberAndResume(roomId: string, botId: string): Promise<boolean> {
  const room = roomById(roomId)
  const board = room?.board
  if (!room || room.mode !== 'team' || room.coordinatorId || !board) return false
  const hasTarget = board.items.some(
    (item) =>
      item.ownerBotId === botId &&
      (item.status === 'background' || item.status === 'failed' || item.status === 'pending')
  )
  if (!hasTarget) return false

  const now = Date.now()
  const memberName =
    room.members.find((m) => m.botId === botId)?.name ??
    board.items.find((i) => i.ownerBotId === botId)?.ownerName ??
    botId
  const notice: RoomMessage = {
    id: createId('post'),
    author: 'BotArk',
    notice: true,
    text: `Skipped ${memberName} — continuing without them.`,
    createdAt: now
  }

  update(roomId, (r) => {
    if (!r.board) return r
    const nextItems: RoomBoardItem[] = r.board.items.map((item) => {
      if (
        item.ownerBotId !== botId ||
        (item.status !== 'background' && item.status !== 'failed' && item.status !== 'pending')
      ) {
        return item
      }
      const { timedOut: _t, expiresAt: _e, required: _r, ...rest } = item
      return {
        ...rest,
        status: 'skipped' as const,
        summary: 'Skipped by user',
        updatedAt: now
      }
    })
    return {
      ...r,
      messages: [...r.messages, notice],
      board: {
        ...r.board,
        items: nextItems,
        updatedAt: now
      }
    }
  })

  const latest = roomById(roomId)
  const nextBoard = latest?.board
  const lead = nextBoard?.leadBotId
    ? latest?.members.find((m) => m.botId === nextBoard.leadBotId)
    : undefined
  if (
    latest &&
    nextBoard &&
    !runs.has(roomId) &&
    !hasLiveCurrentWaveBackground(nextBoard, Date.now()) &&
    lead &&
    lead.botId !== botId &&
    isMemberHealthyForTeamWave(lead) &&
    nextBoard.phase !== 'done'
  ) {
    update(roomId, (r) => {
      if (!r.board) return r
      const { checkpoint: _clearedCheckpoint, ...rest } = r.board
      return { ...r, board: { ...rest, updatedAt: Date.now() } }
    })
    const run = createRoomRun(roomId, roomSlackDestination(latest))
    try {
      await runTeamLeadLoop(roomId, run, {
        initialLeadBotId: lead.botId,
        initialTrigger: notice,
        startWave: nextBoard.wave,
        startRound: 0
      })
    } catch (e) {
      if (!run.controller.signal.aborted) setError(roomId, e instanceof Error ? e.message : String(e))
    } finally {
      if (runs.get(roomId) === run) {
        runs.delete(roomId)
        emitRoomRun({ type: 'end', roomId })
        useRooms.setState((s) => ({
          speakers: { ...s.speakers, [roomId]: undefined },
          activeSpeakers: { ...s.activeSpeakers, [roomId]: undefined },
          liveReplies: { ...s.liveReplies, [roomId]: undefined },
          turnProgress: { ...s.turnProgress, [roomId]: undefined }
        }))
      }
      run.finish()
      void resumeSettledTeam(roomId)
    }
  }
  return true
}

function setError(id: string, error?: string) {
  useRooms.setState((s) => ({ errors: { ...s.errors, [id]: error } }))
}

function setRoundLimitPause(id: string, pause?: RoomRoundLimitPause) {
  useRooms.setState((s) => ({ roundLimitPauses: { ...s.roundLimitPauses, [id]: pause } }))
}

function mergeRoundLimitPause(id: string, next: RoomRoundLimitPause): RoomRoundLimitPause {
  const prev = useRooms.getState().roundLimitPauses[id]
  if (!prev) {
    setRoundLimitPause(id, next)
    return next
  }
  const seen = new Set<string>()
  const pending: RoomQueuedTurnRef[] = []
  for (const item of [...prev.pending, ...next.pending]) {
    const key = JSON.stringify([item.botId, item.triggerId, item.handoffId ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    pending.push(item)
  }
  const pendingTool = next.pendingTool ?? prev.pendingTool
  const merged: RoomRoundLimitPause = {
    limit: Math.max(prev.limit, next.limit),
    pending,
    ...(pendingTool ? { pendingTool } : {})
  }
  setRoundLimitPause(id, merged)
  return merged
}

function pauseRoomOutboxForRoundLimit(roomId: string): void {
  const outbox = useOutboxStore.getState()
  for (const queue of Object.values(outbox.queues)) {
    if (queue.target.kind !== 'room-member' || queue.target.roomId !== roomId || queue.items.length === 0) continue
    if (queue.paused && queue.paused.reason !== 'round-limit') continue
    void outbox.pause(queue.key, 'round-limit').catch(() => undefined)
  }
}

function formatRoundLimitError(roomId: string, limit: number, pending: readonly RoomQueuedTurnRef[]): string {
  const room = roomById(roomId)
  const names: string[] = []
  const addName = (name?: string) => {
    if (name && !names.includes(name)) names.push(name)
  }
  for (const item of pending) {
    addName(room?.members.find((m) => m.botId === item.botId)?.name ?? item.botId)
  }
  for (const queue of Object.values(useOutboxStore.getState().queues)) {
    const target = queue.target
    if (target.kind !== 'room-member' || target.roomId !== roomId || queue.items.length === 0) continue
    addName(room?.members.find((m) => m.botId === target.memberBotId)?.name)
  }
  const suffix = names.length ? `，待回复：${names.map((name) => '@' + name).join('、')}` : ''
  return `已达 ${limit} 轮上限${suffix}`
}

function clearRoomSpeaker(state: RoomState, id: string, memberName: string) {
  return state.speakers[id] === memberName ? { ...state.speakers, [id]: undefined } : state.speakers
}

export function renameRoom(id: string, title: string) {
  const trimmed = title.trim()
  if (!trimmed) return
  update(id, (r) => ({ ...r, title: trimmed }))
}

export function togglePinRoom(id: string) {
  update(id, (room) => ({ ...room, pinned: !room.pinned }))
}

export function setPinRoom(id: string, pinned: boolean) {
  update(id, (room) => ({ ...room, pinned: Boolean(pinned) }))
}

export function updateRoomConfig(
  id: string,
  patch: Partial<Pick<CollabRoom, 'mode' | 'limit' | 'promptBudget'>>
) {
  update(id, (r) => {
    const next: CollabRoom = {
      ...r,
      ...(patch.mode && !r.coordinatorId ? { mode: patch.mode } : {}),
      ...(patch.limit !== undefined
        ? { limit: Math.max(1, Math.min(24, Math.round(patch.limit))) }
        : {})
    }
    if (patch.promptBudget !== undefined) {
      const promptBudget = normalizeRoomPromptBudget(patch.promptBudget)
      if (promptBudget) next.promptBudget = promptBudget
      else delete next.promptBudget
    }
    return next
  })
}

export function clearRoomTranscript(id: string) {
  stopRoom(id)
  setError(id, undefined)
  update(id, (r) => ({
    ...r,
    messages: [],
    finalId: undefined,
    brief: '',
    memory: undefined,
    board: undefined,
    members: r.members.map((m) => ({ ...m, ...freshRoomSession(m.platform) }))
  }))
}

export function updateRoomMemoryNotes(id: string, notes: string) {
  update(id, (r) => {
    const base = r.memory ?? advanceRoomMemory(r).memory
    const memory = setRoomMemoryNotes(base, notes)
    return { ...r, memory }
  })
}

export function resetRoomMemory(id: string) {
  update(id, (r) => rebuildRoomMemory(r))
}

export function deleteRoom(id: string) {
  stopRoom(id)
  const toRemove = new Set(
    useRooms
      .getState()
      .rooms.filter((r) => r.id === id || r.slackParent === id)
      .map((r) => r.id)
  )
  for (const rid of toRemove) stopRoom(rid)
  useRooms.setState((s) => ({
    rooms: s.rooms.filter((r) => !toRemove.has(r.id))
  }))
  const workspace = getBridge()?.workspace
  if (workspace) {
    // The IPC handler disposes the workspace scope alongside the deleted room.
    const dispose = { op: 'dispose' } as { op: 'dispose' } & Parameters<typeof workspace.manage>[1]
    for (const rid of toRemove) {
      void workspace.manage(rid, dispose).catch((error) => console.error('[room] workspace cleanup failed', error))
    }
  }
  const botState = useBotStore.getState()
  if (botState.selectedBotId && toRemove.has(botState.selectedBotId)) {
    const remainingRoom = useRooms.getState().rooms[0]?.id
    const firstBot = botState.bots[0]?.id ?? null
    botState.selectBot(remainingRoom ?? firstBot)
  }
}

export function addRoom(
  title: string,
  ids: string[],
  mode: CollabRoom['mode'],
  limit: number,
  options?: { pinned?: boolean }
) {
  const { bots, accounts } = useBotStore.getState()
  const usedNames = new Set<string>()
  const members: RoomMember[] = [...new Set(ids)].map((id) => {
    const bot = bots.find((b) => b.id === id)
    const storeStatus = bot ? accounts[bot.activeAccountId]?.status : undefined
    const adapterStatus = bot
      ? adapterRegistry.get(bot.platformId)?.getStatus(bot.activeAccountId)
      : undefined
    if (!bot || (!isConnectedStatus(storeStatus) && !isConnectedStatus(adapterStatus))) {
      throw new Error('请选择已连接的 Bot')
    }
    if (!supportsCollabRooms(bot.platformId)) {
      throw new Error('Orca Bot 暂不支持加入协作群聊（避免向其 Home 会话注入群聊指令）')
    }
    const rawBase = bot.name?.trim() || accounts[bot.activeAccountId]?.displayName?.trim() || id
    let candidate = rawBase
    if (usedNames.has(normalizeMentionName(candidate))) {
      const handle = accounts[bot.activeAccountId]?.handle?.trim()
      if (handle && !usedNames.has(normalizeMentionName(`${rawBase} · ${handle}`))) {
        candidate = `${rawBase} · ${handle}`
      } else {
        let n = 2
        while (usedNames.has(normalizeMentionName(`${rawBase} (${n})`))) n++
        candidate = `${rawBase} (${n})`
      }
    }
    usedNames.add(normalizeMentionName(candidate))
    return {
      botId: id,
      platform: bot.platformId,
      accountId: bot.activeAccountId,
      name: candidate,
      agentId: bot.selectedAgentId,
      ...freshRoomSession(bot.platformId)
    }
  })
  if (members.length < 2 || members.length > 6) throw new Error('请选择 2–6 位成员')
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) throw new Error('轮数应为 1–24')
  const room: CollabRoom = {
    id: createId('room'),
    title: title.trim() || DEFAULT_THREAD_TITLE,
    ...(options?.pinned !== undefined ? { pinned: Boolean(options.pinned) } : {}),
    members,
    messages: [],
    mode,
    limit,
    brief: '',
    createdAt: Date.now()
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))
  return room
}

/**
 * Starts a fresh thread using either an existing room's squad (members, mode,
 * coordinatorId, limit) or an explicit list of bot IDs. Defaults to unpinned
 * with `'Team Thread'` so the first human prompt auto-titles it cleanly.
 */
export function createRoomFromSquad(
  sourceRoomIdOrBotIds: string | readonly string[],
  options?: {
    title?: string
    mode?: CollabRoom['mode']
    limit?: number
    pinned?: boolean
  }
): CollabRoom {
  if (Array.isArray(sourceRoomIdOrBotIds)) {
    return addRoom(
      options?.title ?? '',
      [...sourceRoomIdOrBotIds],
      options?.mode ?? 'auto',
      options?.limit ?? 8,
      options?.pinned !== undefined ? { pinned: options.pinned } : undefined
    )
  }
  const source = roomById(sourceRoomIdOrBotIds as string)
  if (!source) throw new Error('未找到该群聊')
  const mode = options?.mode ?? source.mode
  const limit = options?.limit ?? source.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) throw new Error('轮数应为 1–24')
  const room: CollabRoom = {
    id: createId('room'),
    title: options?.title?.trim() || DEFAULT_THREAD_TITLE,
    ...(options?.pinned !== undefined ? { pinned: Boolean(options.pinned) } : {}),
    members: source.members.map((m) => ({
      ...m,
      ...freshRoomSession(m.platform)
    })),
    messages: [],
    mode,
    limit,
    brief: '',
    ...(source.coordinatorId ? { coordinatorId: source.coordinatorId } : {}),
    createdAt: Date.now()
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))
  return room
}

export function canBranchRoomById(roomId: string): boolean {
  const state = useRooms.getState()
  return canBranchRoom(state.rooms.find((r) => r.id === roomId), state)
}

/**
 * Creates an independent local room branched from `messageId` in `roomId` (#272).
 * Leaves the parent room untouched and never starts a turn in the new branch.
 */
export function branchRoom(
  roomId: string,
  messageId: string,
  options: { title?: string } = {}
): CollabRoom | undefined {
  const state = useRooms.getState()
  const parent = state.rooms.find((r) => r.id === roomId)
  if (!parent || !canBranchRoom(parent, state)) return undefined
  const title = options.title?.trim() || t('Branch of {room}', { room: parent.title })
  const branched = createBranchedRoom(parent, messageId, { title })
  if (!branched) return undefined
  useRooms.setState((s) => ({ rooms: [...s.rooms, branched] }))
  return branched
}

/** Resolves the live parent room for a branch, or `undefined` if unbranched or deleted. */
export function getBranchParentRoom(room: CollabRoom | undefined): CollabRoom | undefined {
  const parentId = room?.branchOrigin?.parentRoomId
  if (!parentId) return undefined
  return roomById(parentId)
}

/**
 * Posts a user-confirmed assistant conclusion from a branched room back into its
 * parent room as a user-attributed message. Appends to the transcript without
 * triggering any bot turn in either room.
 */
export function sendBranchConclusionToParent(
  branchRoomId: string,
  messageId: string
): SendBranchConclusionResult {
  const branch = roomById(branchRoomId)
  if (!branch?.branchOrigin?.parentRoomId) return { ok: false, reason: 'not-a-branch' }
  const parent = roomById(branch.branchOrigin.parentRoomId)
  if (!parent) return { ok: false, reason: 'parent-missing' }
  const built = buildBranchConclusionMessage(branch, messageId)
  if (!built.ok) return built
  update(parent.id, (r) => advanceRoomMemory({ ...r, messages: [...r.messages, built.message] }))
  return { ok: true, parentRoomId: parent.id, message: built.message }
}

export function removeMember(roomId: string, botId: string): { ok: boolean; error?: string } {
  const room = roomById(roomId)
  if (!room) return { ok: false, error: '未找到该群聊' }
  if (room.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  if (!room.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '该成员不在当前群聊中' }
  }
  if (room.members.length <= 1) {
    return { ok: false, error: '群聊至少需要保留一位成员' }
  }
  if (runs.has(roomId) || useRooms.getState().speakers[roomId]) {
    stopRoom(roomId)
  }
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) =>
      r.id === roomId ? { ...r, members: r.members.filter((m) => m.botId !== botId) } : r
    ),
    errors: { ...s.errors, [roomId]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [roomId]: undefined }
  }))
  return { ok: true }
}

/** Add a sidebar bot to an existing group chat (used by drag-and-drop). */
export function addMemberToRoom(roomId: string, botId: string): { ok: boolean; error?: string } {
  const room = roomById(roomId)
  if (!room) return { ok: false, error: '未找到该群聊' }
  if (room.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  if (room.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '该 Bot 已在群聊中' }
  }
  if (room.members.length >= 6) {
    return { ok: false, error: '群聊成员已达上限（6 位）' }
  }
  const { bots, accounts } = useBotStore.getState()
  const bot = bots.find((b) => b.id === botId)
  if (!bot) return { ok: false, error: '未找到该 Bot' }
  if (!supportsCollabRooms(bot.platformId)) {
    return { ok: false, error: 'Orca Bot 暂不支持加入协作群聊（避免向其 Home 会话注入群聊指令）' }
  }
  const storeStatus = accounts[bot.activeAccountId]?.status
  const adapterStatus = adapterRegistry.get(bot.platformId)?.getStatus(bot.activeAccountId)
  if (!isConnectedStatus(storeStatus) && !isConnectedStatus(adapterStatus)) {
    return { ok: false, error: '请先连接该 Bot 再加入群聊' }
  }

  const usedNames = new Set(room.members.map((m) => normalizeMentionName(m.name)))
  const rawBase = bot.name?.trim() || accounts[bot.activeAccountId]?.displayName?.trim() || botId
  let name = rawBase
  if (usedNames.has(normalizeMentionName(name))) {
    const handle = accounts[bot.activeAccountId]?.handle?.trim()
    if (handle && !usedNames.has(normalizeMentionName(`${rawBase} · ${handle}`))) {
      name = `${rawBase} · ${handle}`
    } else {
      let n = 2
      while (usedNames.has(normalizeMentionName(`${rawBase} (${n})`))) n++
      name = `${rawBase} (${n})`
    }
  }

  if (runs.has(roomId) || useRooms.getState().speakers[roomId]) {
    stopRoom(roomId)
  }
  const member: RoomMember = {
    botId,
    platform: bot.platformId,
    accountId: bot.activeAccountId,
    name,
    agentId: bot.selectedAgentId,
    ...freshRoomSession(bot.platformId)
  }
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => (r.id === roomId ? { ...r, members: [...r.members, member] } : r)),
    errors: { ...s.errors, [roomId]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [roomId]: undefined }
  }))
  return { ok: true }
}

export function moveMemberToRoom(
  sourceRoomId: string,
  botId: string,
  targetRoomId: string
): { ok: boolean; error?: string } {
  if (sourceRoomId === targetRoomId) {
    return { ok: false, error: '目标群聊不能与当前群聊相同' }
  }
  const source = roomById(sourceRoomId)
  if (!source) return { ok: false, error: '未找到源群聊' }
  const target = roomById(targetRoomId)
  if (!target) return { ok: false, error: '未找到目标群聊' }
  if (source.coordinatorId || target.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  const member = source.members.find((m) => m.botId === botId)
  if (!member) return { ok: false, error: '该成员不在当前群聊中' }
  if (!supportsCollabRooms(member.platform)) {
    return { ok: false, error: 'Orca Bot 暂不支持加入协作群聊（避免向其 Home 会话注入群聊指令）' }
  }
  if (source.members.length <= 1) {
    return { ok: false, error: '当前群聊至少需要保留一位成员' }
  }
  if (target.members.length >= 6) {
    return { ok: false, error: '目标群聊成员已达上限（6 位）' }
  }
  if (target.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '目标群聊中已包含该 Bot' }
  }
  if (target.members.some((m) => normalizeMentionName(m.name) === normalizeMentionName(member.name))) {
    return { ok: false, error: `目标群聊中已存在同名成员「${member.name}」` }
  }

  if (runs.has(sourceRoomId) || useRooms.getState().speakers[sourceRoomId]) {
    stopRoom(sourceRoomId)
  }
  if (runs.has(targetRoomId) || useRooms.getState().speakers[targetRoomId]) {
    stopRoom(targetRoomId)
  }

  const movedMember: RoomMember = {
    ...member,
    ...freshRoomSession(member.platform)
  }

  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => {
      if (r.id === sourceRoomId) {
        return { ...r, members: r.members.filter((m) => m.botId !== botId) }
      }
      if (r.id === targetRoomId) {
        return { ...r, members: [...r.members, movedMember] }
      }
      return r
    }),
    errors: {
      ...s.errors,
      [sourceRoomId]: undefined,
      [targetRoomId]: undefined
    },
    roundLimitPauses: {
      ...s.roundLimitPauses,
      [sourceRoomId]: undefined,
      [targetRoomId]: undefined
    }
  }))
  return { ok: true }
}

/**
 * Publish the workspace over HTTP so a member that refuses the external
 * `[TOOL]` protocol can still read and write it with its own web tools.
 * Returns the prompt fragment to append, or an empty string when the portal
 * could not be started (or no workspace directory is bound).
 */
async function openWorkspacePortal(scope: string): Promise<string> {
  const bridge = getBridge()?.workspacePortal
  if (!bridge) return ''
  try {
    const state = await bridge.manage({ op: 'open', scope })
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('botark:workspace-portal-updated', { detail: { scope } }))
    }
    if (!state.running || !state.entryUrl) return ''
    return (
      `\n\n本机工作区已挂载为在线文档：${state.entryUrl}\n` +
      '需要查看、搜索或修改工作区时，用你的网页抓取工具打开这个地址，按页面上的说明操作即可。'
    )
  } catch {
    return ''
  }
}

/** A delivered turn that produced no reply: the member has the message, only the answer is missing. */
export const NO_REPLY_ERROR = '已送达，但没有收到回复'
export { roomFailureNotice }

export const ROOM_PREP_TIMEOUT_MS = 60_000
export const ROOM_TURN_TIMEOUT_MS = SEND_HARD_TIMEOUT_MS
export const ROOM_PREDECESSOR_GRACE_MS = 3_000

/** A failed turn, and whether the member's platform had already taken the message. */
export class RoomTurnError extends Error {
  constructor(message: string, readonly delivered: boolean) {
    super(message)
    this.name = 'RoomTurnError'
  }
}

/** Target member is busy or temporarily disconnected before send; safe to enqueue without double-sending. */
export class RoomMemberUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoomMemberUnavailableError'
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function raceRoomAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function boundedRoomStep<T>(promise: Promise<T>, signal: AbortSignal, ms: number, timeoutMessage: string): Promise<T> {
  return raceRoomAbort(
    withTimeout(promise, ms).catch((error) => {
      if (error instanceof SendTimeoutError) throw new RoomTurnError(timeoutMessage, false)
      throw error
    }),
    signal
  )
}

async function waitForPreviousTurn(previous: Promise<unknown>, signal: AbortSignal, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await raceRoomAbort(
      Promise.race([
        previous.then(() => true, () => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs)
        })
      ]),
      signal
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isAccountBusyInStore(accountId: string): boolean {
  const state = useBotStore.getState()
  if (state.activity[accountId]?.busy) return true
  return state.bots.some((b) => b.activeAccountId === accountId && state.typing[b.id])
}

type RoomIncomingReply = Pick<IncomingMessage, 'text' | 'media' | 'richWidgets' | 'widgets' | 'tools' | 'agentId' | 'sessionId' | 'turnLifecycle'>

function hasIncomingReplyContent(m: Pick<RoomIncomingReply, 'text' | 'media' | 'richWidgets' | 'widgets'>): boolean {
  return Boolean(m.text.trim() || m.media?.length || m.richWidgets?.length || m.widgets?.length)
}

function collectRoomReply(incoming: Iterable<RoomIncomingReply>, member: RoomMember, sessionId?: string) {
  const messages = [...incoming]
  // Clean each bubble separately (linear scan, code-aware) so the cleaned tail
  // bubble computed in buildReply always matches the tail of this joined text.
  const bubbles = messages.filter((m) => m.text.trim()).map((m) => cleanRoomReplyText(m.text))
  const text = bubbles.filter((b) => b !== '').join('\n\n')
  const media = [...new Map(messages.flatMap((m) => (m.media ?? []).map((part) => [part.path, part] as const))).values()]
  const richWidgetsByKey = new Map<string, NonNullable<RoomIncomingReply['richWidgets']>[number]>()
  const widgetsByKey = new Map<string, NonNullable<RoomIncomingReply['widgets']>[number]>()
  const toolsByKey = new Map<string, NonNullable<RoomIncomingReply['tools']>[number]>()
  let richIdx = 0
  let optIdx = 0
  let toolIdx = 0
  for (const m of messages) {
    for (const w of m.richWidgets ?? []) {
      const key = w.widgetId ? `${w.kind}:${w.widgetId}` : `idx:${richIdx++}`
      richWidgetsByKey.set(key, w)
    }
    for (const w of m.widgets ?? []) {
      const key = w.widgetId ? `opt:${w.widgetId}` : `idx:${optIdx++}`
      widgetsByKey.set(key, w)
    }
    for (const tool of m.tools ?? []) {
      const key = tool.id ? `tool:${tool.id}` : `idx:${toolIdx++}`
      toolsByKey.set(key, tool)
    }
  }
  const richWidgets = [...richWidgetsByKey.values()]
  const widgets = [...widgetsByKey.values()]
  const tools = [...toolsByKey.values()]
  const sourceMessage = messages.find((m) =>
    m.media?.length ||
    m.richWidgets?.length ||
    m.widgets?.length ||
    (member.platform === 'grok' && /grok(?:att|store|doc):\/\//i.test(m.text))
  )
  const mediaSource = sourceMessage ? {
    accountId: member.accountId,
    platform: member.platform,
    agentId: sourceMessage?.agentId ?? member.agentId,
    sessionId: sourceMessage?.sessionId ?? sessionId
  } : undefined
  return { text, media, richWidgets, widgets, tools, mediaSource }
}

async function memberReply(
  room: CollabRoom,
  member: RoomMember,
  trigger: RoomMessage,
  postId: string,
  signal: AbortSignal,
  timeouts: { prepMs: number; turnMs: number } = { prepMs: ROOM_PREP_TIMEOUT_MS, turnMs: ROOM_TURN_TIMEOUT_MS },
  hooks?: { onAccepted?: () => void }
) {
  signal.throwIfAborted()
  const adapter = adapterRegistry.get(member.platform)
  const bot = useBotStore
    .getState()
    .bots.find((b) => b.id === member.botId && b.accountIds.includes(member.accountId))
  const lockKey = turnLockKey(member)
  if (!bot || !adapter) {
    throw new Error(`@${member.name} 正忙或已断开连接`)
  }
  if (activeAccounts.has(lockKey)) {
    throw new RoomMemberUnavailableError(`@${member.name} 正忙或已断开连接`)
  }
  let status = adapter.getStatus(member.accountId)
  if (status !== 'online' && status !== 'attention') {
    const staleBusy = status === 'busy' && !activeAccounts.has(lockKey) && !isAccountBusyInStore(member.accountId)
    if ((status !== 'busy' || staleBusy) && typeof adapter.connect === 'function') {
      try {
        const next = await boundedRoomStep(
          (async () => adapter.connect(member.accountId))(),
          signal,
          timeouts.prepMs,
          `@${member.name} 连接超时`
        )
        signal.throwIfAborted()
        status = next
        if (next === 'online' || next === 'attention') {
          useBotStore.getState().setAccountStatus?.(member.accountId, next)
        }
      } catch (err) {
        if (signal.aborted || err instanceof RoomTurnError) throw err
      }
    }
  }
  if ((status !== 'online' && status !== 'attention') || activeAccounts.has(lockKey)) {
    throw new RoomMemberUnavailableError(`@${member.name} 正忙或已断开连接`)
  }
  activeAccounts.add(lockKey)
  const conversationId = 'room-turn-' + createId('turn')
  if (room.mode === 'team' && !room.coordinatorId && room.board) pendingLateRoomReplies.set(conversationId, {
    roomId: room.id, botId: member.botId, accountId: member.accountId, taskId: room.board.taskId, sessionId: member.sessionId
  })
  let accepted = false
  let dispatched = false
  let sessionId = member.sessionId
  const replies = new Map<string, RoomIncomingReply>()
  const unsubscribe = adapter.onMessage((m) => {
    if (m.conversationId === conversationId && m.accountId === member.accountId && hasIncomingReplyContent(m)) {
      replies.set(m.id, m)
      if (m.sessionId && !sessionId) sessionId = m.sessionId
    }
  })
  const live = new Map<string, RoomIncomingReply>()
  const publishLiveReply = () => {
    const draft = collectRoomReply(live.values(), member, sessionId)
    emitRoomRun({ type: 'activity', roomId: room.id, botId: member.botId })
    useRooms.setState((s) => ({
      liveReplies: {
        ...s.liveReplies,
        [room.id]: live.size
          ? {
              id: postId,
              author: member.name,
              authorBotId: member.botId,
              text: draft.text,
              media: draft.media,
              mediaSource: draft.mediaSource,
              ...(draft.richWidgets.length ? { richWidgets: draft.richWidgets } : {}),
              ...(draft.widgets.length ? { widgets: draft.widgets } : {}),
              ...(draft.tools.length ? { tools: draft.tools } : {})
            }
          : undefined
      }
    }))
  }
  const unsubscribeLive = member.platform === 'grok' ? getBridge()?.grok?.onEvent?.((event) => {
    if (signal.aborted || event.type !== 'stream' || event.conversationId !== conversationId ||
        event.accountId !== member.accountId || (member.agentId && event.agentId !== member.agentId)) return
    const text = stripFinalPrefix(event.text)
    if (text.trim() || event.media?.length || event.richWidgets?.length || event.widgets?.length) {
      live.set(event.messageId, {
        text,
        media: event.media,
        richWidgets: event.richWidgets,
        widgets: event.widgets,
        tools: event.tools,
        agentId: event.agentId,
        sessionId: event.sessionId
      })
    } else if (!live.delete(event.messageId)) {
      return
    }
    publishLiveReply()
  }) : member.platform === 'meta-muse' ? getBridge()?.muse?.onEvent?.((event) => {
    if (signal.aborted || event.type !== 'stream' || event.conversationId !== conversationId ||
        event.accountId !== member.accountId) return
    const eventSessionId = (event as { sessionId?: string }).sessionId
    if (eventSessionId && !sessionId) sessionId = eventSessionId
    const text = stripFinalPrefix(event.text)
    if (text.trim() || event.media?.length || event.richWidgets?.length || event.widgets?.length) {
      live.set(event.messageId, {
        text,
        media: event.media,
        richWidgets: event.richWidgets,
        widgets: event.widgets,
        tools: event.tools,
        sessionId: eventSessionId
      })
    } else if (!live.delete(event.messageId)) {
      return
    }
    publishLiveReply()
  }) : undefined
  const unsubscribeAdapter = adapter.subscribe?.((event) => {
    if (signal.aborted) return
    if (event.type === 'message_delta') {
      if (event.accountId !== member.accountId) return
      const matchesConv = event.conversationId === conversationId
      const matchesSession = Boolean(sessionId && event.sessionId && event.sessionId === sessionId)
      if (!matchesConv && !matchesSession) return
      if (event.sessionId && !sessionId) sessionId = event.sessionId
      const text = stripFinalPrefix(event.text)
      if (text.trim() || event.media?.length || event.richWidgets?.length || event.widgets?.length || event.tools?.length) {
        live.set(event.messageId, {
          text,
          media: event.media,
          richWidgets: event.richWidgets,
          widgets: event.widgets,
          tools: event.tools,
          sessionId: event.sessionId
        })
      } else if (!live.delete(event.messageId)) {
        return
      }
      publishLiveReply()
      return
    }
    if (event.type === 'activity') {
      if (event.accountId !== member.accountId) return
      if (sessionId && event.sessionId && event.sessionId !== sessionId) return
      if (event.sessionId && !sessionId) sessionId = event.sessionId
      const rawLabel = (event.activity.text || event.activity.code || '').trim()
      const label = event.activity.busy && rawLabel && rawLabel !== 'idle' ? rawLabel : undefined
      emitRoomRun({
        type: 'activity',
        roomId: room.id,
        botId: member.botId,
        ...(label && SAFE_ROOM_TOOL_NAME_RE.test(label) ? { summary: label } : {})
      })
      useRooms.setState((s) => {
        const prev = s.turnProgress[room.id]
        if (!prev || prev.activityLabel === label) return s
        return {
          turnProgress: {
            ...s.turnProgress,
            [room.id]: label ? { ...prev, activityLabel: label } : { turn: prev.turn, limit: prev.limit }
          }
        }
      })
    }
  })
  let requestedSessionId: string | undefined
  const buildReply = (resolvedSessionId?: string) => {
    const incoming = [...replies.values()]
    const rotatedIncoming = requestedSessionId
      ? incoming.findLast((m) => m.sessionId && m.sessionId !== requestedSessionId)?.sessionId
      : undefined
    const finalSessionId = rotatedIncoming || resolvedSessionId || sessionId
    const reply = collectRoomReply(incoming, member, finalSessionId)
    if (!reply.text && !reply.media.length && !reply.richWidgets.length && !reply.widgets.length) return undefined
    // Interpret a final marker from its own bubble while retaining earlier replies.
    // finalBubble is the *cleaned* tail bubble: collectRoomReply cleans each
    // bubble with the same function, so its length always matches the tail of
    // reply.text (the raw tail can be longer once tags/blank lines are stripped,
    // which previously chopped earlier bubbles and leaked raw protocol tags).
    // The tail is the last non-empty *cleaned* bubble: a trailing
    // protocol-only bubble (e.g. a lone <event-ref ... />) is raw-nonblank
    // but cleans to '', and testing that raw tail with isFinal would miss a
    // [FINAL] marker on the real last bubble, leaving the round open.
    let cleanedTail: string | undefined
    let lastBubble: RoomIncomingReply | undefined
    for (let idx = incoming.length - 1; idx >= 0; idx--) {
      const candidate = incoming[idx]!
      const cleaned = cleanRoomReplyText(candidate.text)
      if (cleaned) {
        cleanedTail = cleaned
        lastBubble = candidate
        break
      }
      if (!lastBubble && hasIncomingReplyContent(candidate)) {
        lastBubble = candidate
      }
    }
    const finalBubble = (member.platform === 'grok' || member.platform === 'meta-muse') &&
      cleanedTail && cleanedTail !== reply.text && isFinal(cleanedTail) && !/^\[FINAL\](?:\s|$)/i.test(reply.text.trimStart()) ? cleanedTail : undefined
    const sessionRotated = Boolean(requestedSessionId && finalSessionId && finalSessionId !== requestedSessionId)
    const hasRichPayload = Boolean(reply.media.length || reply.widgets.length || reply.richWidgets.length)
    const tailText = cleanedTail ?? reply.text
    const hasExplicitDispatch =
      /^[\p{Zs}\t]*\[(?:HANDOFF|TEAM_ACTION)\]/imu.test(tailText) ||
      /^[\p{Zs}\t]*```(?:json[\p{Zs}\t]+)?botark-team\b/imu.test(tailText)
    let progressOnly: boolean
    if (lastBubble?.turnLifecycle === 'interim') {
      progressOnly = true
    } else if (lastBubble?.turnLifecycle === 'completed' && member.platform !== 'grok') {
      progressOnly =
        !hasExplicitDispatch &&
        !hasRichPayload &&
        (checkpointMarker(tailText) === 'checkpoint' || /^[\p{Zs}\t]*(?:progress|status):/iu.test(tailText))
    } else {
      progressOnly = isTeamProgressOnly(tailText, hasRichPayload)
    }
    return { ...reply, finalBubble, progressOnly, sessionId: finalSessionId, hermesSessionKey, sessionRotated }
  }
  const hermesSessionKey = member.platform === 'hermes'
    ? member.hermesSessionKey || `${room.id}-${member.botId}` : undefined
  const cancel = () => {
    // Gemini's adapter aborts this exact room request via the supplied signal.
    if (member.platform === 'gemini') return
    void cancelPlatformTurn({
      ...bot,
      activeAccountId: member.accountId,
      activeSessionId: sessionId,
      selectedAgentId: member.agentId
    }).catch(() => {})
  }
  try {
    if (!sessionId && member.platform === 'hark') {
      const res = await boundedRoomStep(
        (async () => getBridge()?.hark.rpc({
          accountId: member.accountId,
          op: 'createConversation',
          title: room.title
        }))(),
        signal,
        timeouts.prepMs,
        `@${member.name} 创建会话超时`
      )
      signal.throwIfAborted()
      if (!res?.ok) throw new Error(res?.message ?? 'Hark unavailable')
      sessionId = (res.data as { conversationId: string }).conversationId
    } else if (!sessionId && member.platform === 'meta-muse') {
      try {
        const started = await boundedRoomStep(
          (async () => getBridge()?.muse.startSession(member.accountId))(),
          signal,
          timeouts.prepMs,
          'Muse session start timed out'
        )
        sessionId = started?.sessionId ?? undefined
      } catch (err) {
        if (signal.aborted) throw err
        // Never brick the entire collaboration room if `session.start` fails or is unsupported
        // on a specific Muse VM: fall back to `chat.stream` allocating/returning `receipt.sessionId`.
        console.warn('[room] muse.startSession failed; falling back to chat.stream session allocation', err)
        sessionId = undefined
      }
    }
    signal.throwIfAborted()
    if (sessionId && sessionId !== member.sessionId)
      update(room.id, (r) => ({
        ...r,
        members: r.members.map((m) => (m.botId === member.botId ? { ...m, sessionId } : m))
      }))
    const contextMember = member.sessionId || hermesSessionKey ? member : { ...member, cursor: 0, briefKey: undefined }
    let prompt = turnPrompt(room, contextMember, trigger)
    if (refusesRoomFrame(member.platform)) {
      const portal = await boundedRoomStep(
        openWorkspacePortal(room.id),
        signal,
        timeouts.prepMs,
        `@${member.name} 工作区准备超时`
      ).catch((err) => {
        if (signal.aborted) throw err
        return ''
      })
      if (portal) prompt += portal
    } else {
      const hub = getBridge()?.workspace
      const workspace = hub
        ? await boundedRoomStep(
            (async () => hub.manage(room.id, { op: 'status' }))(),
            signal,
            timeouts.prepMs,
            `@${member.name} 工作区准备超时`
          ).catch((err) => {
            if (signal.aborted) throw err
            return undefined
          })
        : undefined
      if (workspace?.tools.length) {
        prompt +=
          '\n\nTo request one workspace tool, reply with [TOOL] followed by JSON {"name":"…","args":{…}}. A person approves each call. ' +
          'Use paths relative to the workspace directory and use "." for the workspace root. Available tools: ' +
          JSON.stringify(workspace.tools.map((t) => ({ name: t.name, description: t.description, schema: t.inputSchema })))
      }
    }
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    dispatched = true
    requestedSessionId = sessionId
    const pendingLate = pendingLateRoomReplies.get(conversationId)
    if (pendingLate) pendingLate.sessionId = sessionId
    const receipt = await withTimeout(new Promise<SendReceipt>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error('Aborted'))
        return
      }
      const onAbort = () => {
        reject(signal.reason ?? new Error('Aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      adapter
        .sendMessage({
          conversationId,
          sessionId,
          accountId: member.accountId,
          agentId: member.agentId,
          hermesSessionKey,
          text: prompt,
          onAccepted: () => {
            accepted = true
            hooks?.onAccepted?.()
          },
          signal
        })
        .then(
          (res) => {
            if (!accepted) {
              accepted = true
              hooks?.onAccepted?.()
            }
            signal.removeEventListener('abort', onAbort)
            resolve(res)
          },
          (err) => {
            signal.removeEventListener('abort', onAbort)
            reject(err)
          }
        )
    }), timeouts.turnMs)
    signal.throwIfAborted()
    const resolvedSessionId = receipt.sessionId || sessionId
    const reply = buildReply(resolvedSessionId)
    if (!reply) throw new RoomTurnError(NO_REPLY_ERROR, true)
    if (room.mode === 'team' && !room.coordinatorId && reply.progressOnly && !/^\s*\[TOOL\]/i.test(reply.text)) {
      if (reply.sessionId) update(room.id, (r) => ({ ...r, members: r.members.map((m) => m.botId === member.botId ? { ...m, sessionId: reply.sessionId } : m) }))
      throw new RoomTurnError('Progress update received; awaiting result', true)
    }
    pendingLateRoomReplies.delete(conversationId)
    return reply
  } catch (error) {
    if (signal.aborted || error instanceof RoomTurnError || isSupersededTurnError(error)) throw error
    if (pendingLateRoomReplies.get(conversationId)?.reply?.sessionId && !sessionId) {
      sessionId = pendingLateRoomReplies.get(conversationId)!.reply!.sessionId
      update(room.id, (r) => ({ ...r, members: r.members.map((m) => m.botId === member.botId ? { ...m, sessionId } : m) }))
    }
    if (dispatched) {
      const completed = buildReply(sessionId)
      if (completed) {
        if (room.mode === 'team' && !room.coordinatorId &&
            (completed.progressOnly || error instanceof SendTimeoutError)) {
          if (completed.sessionId) update(room.id, (r) => ({ ...r, members: r.members.map((m) => m.botId === member.botId ? { ...m, sessionId: completed.sessionId } : m) }))
          // A timeout cannot tell whether a partial bubble is the turn's last reply.
          // Keep the accepted remote action alive and wait for the correlated result.
          throw new RoomTurnError(SEND_TIMEOUT_TEXT, true)
        }
        if (error instanceof SendTimeoutError && checkpointMarker(completed.text) === 'checkpoint') throw new RoomTurnError(SEND_TIMEOUT_TEXT, true)
        if (error instanceof SendTimeoutError) cancel()
        pendingLateRoomReplies.delete(conversationId)
        return completed
      }
    }
    if (error instanceof SendTimeoutError) {
      // An accepted cloud turn may still complete asynchronously; don't cancel it.
      if (dispatched && !accepted && !(room.mode === 'team' && !room.coordinatorId)) cancel()
      throw new RoomTurnError(SEND_TIMEOUT_TEXT, accepted || dispatched)
    }
    // An adapter's 'no-reply' means the platform took the message even when onAccepted never fired.
    const delivered = accepted || (error instanceof AdapterError && error.code === 'no-reply')
    throw new RoomTurnError(error instanceof Error ? error.message : String(error), delivered)
  } finally {
    if (signal.aborted) pendingLateRoomReplies.delete(conversationId)
    unsubscribe()
    unsubscribeLive?.()
    unsubscribeAdapter?.()
    activeAccounts.delete(lockKey)
    signal.removeEventListener('abort', cancel)
  }
}

export function retryRoomBrief(id: string, botId?: string): Promise<void> {
  const room = roomById(id)
  if (!room) return Promise.resolve()
  const brief = room.brief.trim() || room.messages.findLast(isHumanRoomMessage)?.text.trim() || ''
  if (!brief) return Promise.resolve()
  const latestNotice = room.messages.findLast((m) => m.notice)
  const roomError = useRooms.getState().errors[id]
  const failedMember =
    (botId ? room.members.find((m) => m.botId === botId) : undefined) ??
    (latestNotice ? roomNoticeMember(latestNotice.text, room.members) : undefined) ??
    (roomError ? roomNoticeMember(roomError, room.members) : undefined)
  const target = room.coordinatorId
    ? room.members.find((m) => m.botId === room.coordinatorId)
    : failedMember
  if (target) {
    const state = useBotStore.getState()
    const account = state.accounts[target.accountId]
    if (account && (account.status === 'offline' || account.status === 'error') && !account.pending) {
      void state.connectAccount(account.id)
    }
  }
  if (!room.coordinatorId && failedMember) {
    return submitBrief(id, `@${failedMember.name} ${brief}`)
  }
  return submitBrief(id, brief)
}

function createRoomRun(id: string, destination?: SlackDestination): RoomRun {
  const controller = new AbortController()
  let finish!: () => void
  const finished = new Promise<void>((resolve) => { finish = resolve })
  const run: RoomRun = { controller, finished, finish, slackDestination: destination }
  runs.set(id, run)
  emitRoomRun({ type: 'start', roomId: id, phase: 'queued' })
  return run
}

function snapshotQueue(queue: readonly QueuedRoomTurn[]): RoomQueuedTurnRef[] {
  return queue.map(({ member, trigger, handoff }) => ({
    botId: member.botId,
    triggerId: trigger.id,
    ...(handoff ? { handoffId: handoff.id } : {})
  }))
}

async function executeWorkspaceTool(
  id: string,
  room: CollabRoom,
  member: RoomMember,
  toolName: string | undefined,
  toolArgs: Record<string, unknown>,
  signal: AbortSignal,
  destination?: SlackDestination,
  parseError?: unknown
): Promise<{ result: RoomMessage; toolFailed: boolean }> {
  let resultText: string
  let toolFailed = false
  emitRoomRun({
    type: 'phase',
    roomId: id,
    phase: 'waiting_tool',
    botId: member.botId,
    summary: toolName && SAFE_ROOM_TOOL_NAME_RE.test(toolName) ? `Tool: ${toolName}` : 'Running tool'
  })
  try {
    signal.throwIfAborted()
    if (parseError !== undefined) throw parseError
    if (!toolName) throw new Error('无效的工具请求')
    const bridge = getBridge()?.workspace
    if (!bridge) throw new Error('工作区不可用')
    const recipient = roomRecipient(room, destination ? `Slack ${destination.channel}` : undefined)
    resultText = await bridge.run(id, toolName, toolArgs, recipient, {
      botId: member.botId,
      accountId: member.accountId
    })
  } catch (error) {
    signal.throwIfAborted()
    const toolError = `工具请求失败：${error instanceof Error ? error.message : String(error)}`
    resultText = destination && toolName ? '工具请求失败。请使用已有信息继续。' : toolError
    toolFailed = true
    setError(id, `@${member.name}：${toolError}`)
  }
  signal.throwIfAborted()
  const result: RoomMessage = {
    id: createId('post'), author: 'Tool', text: resultText, createdAt: Date.now(),
    ...(toolFailed ? { localOnly: true } : {}),
    ...(!toolFailed && toolName ? { references: [{ label: 'Requested tool', text: toolName }] } : {})
  }
  update(id, (r) => advanceRoomMemory({
    ...r,
    messages: [...r.messages, result]
  }))
  return { result, toolFailed }
}

function enqueueToolResult(
  executed: { result: RoomMessage; toolFailed: boolean },
  member: RoomMember,
  coordinator: RoomMember | undefined,
  queue: QueuedRoomTurn[],
  toolRecovery: Set<string>,
  hasBudget: boolean
): void {
  const { result, toolFailed } = executed
  const isCoordinator = member.botId === coordinator?.botId
  const isQueued = (botId: string) => queue.some((item) => item.member.botId === botId)
  if (!toolFailed) {
    queue.unshift({ member, trigger: result })
  } else if (coordinator && !isCoordinator) {
    if (!isQueued(coordinator.botId)) queue.push({ member: coordinator, trigger: result })
  } else if (!queue.length && hasBudget && !toolRecovery.has(member.botId)) {
    toolRecovery.add(member.botId)
    queue.push({ member, trigger: result })
  }
}

function enqueueDeferredRoomTurn(roomId: string, member: RoomMember, turn: QueuedRoomTurn, roundBudget: number): void {
  const text = (turn.handoff?.text ?? turn.trigger.text).trim() || `@${member.name}`
  void useOutboxStore
    .getState()
    .enqueue({
      id: createId('out'),
      target: { kind: 'room-member', roomId, memberBotId: member.botId, accountId: member.accountId },
      text,
      roomTriggerId: turn.trigger.id,
      ...(turn.handoff ? { roomHandoffId: turn.handoff.id } : {}),
      roomRoundBudget: roundBudget
    })
    .catch(() => undefined)
}

async function runRoomLoop(
  id: string,
  run: RoomRun,
  queue: QueuedRoomTurn[],
  options: {
    limitOverride?: number
    /** Honest total room limit to report in the pause banner when limitOverride is a reserved slice. */
    roundLimitLabel?: number
    pendingTool?: RoomRoundLimitPause['pendingTool']
    timeouts?: RoomRunTimeouts
    trackedBotId?: string
    onTurnAccepted?: () => void
    onTurnSettled?: (outcome: DeliverOutcome) => void
  } = {}
): Promise<void> {
  const { signal } = run.controller
  const destination = run.slackDestination
  const timeouts = options.timeouts
  const effectiveLimit = (room: CollabRoom) => options.limitOverride ?? room.limit
  const failed = new Set<string>()
  const toolRecovery = new Set<string>()
  const isQueued = (botId: string) => queue.some(({ member }) => member.botId === botId)
  try {
    if (options.pendingTool) {
      const current = roomById(id)
      const pendingMember = current?.members.find((m) => m.botId === options.pendingTool!.botId)
      if (current && pendingMember) {
        const coordinator = current.coordinatorId ? current.members.find((m) => m.botId === current.coordinatorId) : undefined
        const executed = await executeWorkspaceTool(
          id, current, pendingMember, options.pendingTool.name, options.pendingTool.args, signal, destination
        )
        enqueueToolResult(executed, pendingMember, coordinator, queue, toolRecovery, effectiveLimit(current) > 0)
      }
    }
    for (let turn = 0; queue.length; turn++) {
      signal.throwIfAborted()
      const current = roomById(id)
      if (!current) break
      const coordinator = current.coordinatorId ? current.members.find((m) => m.botId === current.coordinatorId) : undefined
      const limit = effectiveLimit(current)
      if (turn >= limit) {
        const displayLimit = options.roundLimitLabel ?? limit
        const mergedPause = mergeRoundLimitPause(id, { limit: displayLimit, pending: snapshotQueue(queue) })
        pauseRoomOutboxForRoundLimit(id)
        setError(id, formatRoundLimitError(id, displayLimit, mergedPause.pending))
        break
      }
      const next = queue.shift()!
      const member = current.members.find((m) => m.botId === next.member.botId)
      if (!member) continue
      const isCoordinator = member.botId === coordinator?.botId
      if (next.handoff) recordHandoff(id, next.handoff, member.botId)
      const pendingKey = JSON.stringify([id, turnLockKey(member)])
      emitRoomRun({ type: 'phase', roomId: id, phase: 'connecting', botId: member.botId })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: member.name },
        activeSpeakers: { ...s.activeSpeakers, [id]: [member.name] },
        turnProgress: { ...s.turnProgress, [id]: { turn: turn + 1, limit } }
      }))
      const postId = createId('post')
      let pending: ReturnType<typeof memberReply> | undefined
      let reply: Awaited<ReturnType<typeof memberReply>>
      let claimedOutboxId: string | undefined
      let outboxItemSettled = false
      try {
        const previous = pendingTurns.get(pendingKey)
        if (previous) {
          const settled = await waitForPreviousTurn(
            previous,
            signal,
            timeouts?.predecessorGraceMs ?? ROOM_PREDECESSOR_GRACE_MS
          )
          if (!settled) {
            throw new RoomTurnError(`@${member.name} 上一轮仍未结束，请停止后重试`, false)
          }
        }
        signal.throwIfAborted()
        const active = roomById(id)
        if (!active) break
        const currentMember = active.members.find((m) => m.botId === member.botId)
        if (!currentMember) continue
        if (next.outboxItemId) {
          const claimed = await useOutboxStore.getState().claim(next.outboxItemId).catch(() => null)
          signal.throwIfAborted()
          if (!claimed) continue
          claimedOutboxId = next.outboxItemId
        }
        const onTurnAccepted = () => {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            const idToRelease = claimedOutboxId
            void useOutboxStore.getState().ack(idToRelease).catch(() => undefined)
            void useOutboxStore.getState().release(idToRelease, 'delivered').catch(() => undefined)
          }
          if (options.trackedBotId === member.botId) options.onTurnAccepted?.()
        }
        emitRoomRun({ type: 'phase', roomId: id, phase: 'streaming', botId: currentMember.botId })
        pending = memberReply(
          active,
          currentMember,
          next.trigger,
          postId,
          signal,
          {
            prepMs: timeouts?.prepMs ?? ROOM_PREP_TIMEOUT_MS,
            turnMs: timeouts?.turnMs ?? ROOM_TURN_TIMEOUT_MS
          },
          claimedOutboxId || (options.trackedBotId === member.botId && options.onTurnAccepted)
            ? { onAccepted: onTurnAccepted }
            : undefined
        )
        pendingTurns.set(pendingKey, pending)
        reply = await pending
      } catch (error) {
        if (signal.aborted) {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            await useOutboxStore.getState().release(claimedOutboxId, 'stopped', { reason: 'room-stopped' }).catch(() => undefined)
          }
          signal.throwIfAborted()
        }
        if (error instanceof RoomMemberUnavailableError) {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            await useOutboxStore.getState().release(claimedOutboxId, 'requeue').catch(() => undefined)
          } else if (!next.outboxItemId) {
            enqueueDeferredRoomTurn(id, member, next, Math.max(0, limit - turn))
          }
          if (options.trackedBotId === member.botId) {
            options.onTurnSettled?.({
              ok: false,
              accepted: false,
              error: error.message,
              failureKind: 'busy-offline'
            })
          }
          emitRoomRun({ type: 'phase', roomId: id, phase: 'retrying', botId: member.botId })
          useRooms.setState((s) => ({
            ...removeRoomActiveSpeakerPatch(s, id, member.name),
            liveReplies: { ...s.liveReplies, [id]: undefined }
          }))
          continue
        }
        if (isSupersededTurnError(error)) {
          if (options.trackedBotId === member.botId) {
            options.onTurnSettled?.({ ok: false, accepted: true, failureKind: 'superseded' })
          }
          useRooms.setState((s) => ({
            ...removeRoomActiveSpeakerPatch(s, id, member.name),
            liveReplies: { ...s.liveReplies, [id]: undefined }
          }))
          break
        }
        failed.add(member.botId)
        const detail = error instanceof Error ? error.message : String(error)
        const delivered = error instanceof RoomTurnError && error.delivered
        const failureKind = classifyOutboxSendError(error)
        if (options.trackedBotId === member.botId) {
          options.onTurnSettled?.({ ok: false, accepted: delivered, error: detail, failureKind })
        }
        if (failureKind !== 'busy-offline') {
          void useOutboxStore
            .getState()
            .pauseRoom(id, failureKind === 'auth' ? 'auth' : 'adapter-error', detail)
            .catch(() => undefined)
        }
        const skipped = isCoordinator && queue.length
          ? `，待回复：${queue.map(({ member: queued }) => '@' + queued.name).join('、')}`
          : ''
        setError(id, `@${member.name}：${delivered && detail !== NO_REPLY_ERROR ? `已送达，但没有回复（${detail}）` : detail}${skipped}`)
        const notice: RoomMessage = {
          id: createId('post'), author: 'BotArk', notice: true,
          text: roomFailureNotice(member.name, delivered), createdAt: Date.now()
        }
        useRooms.setState((s) => ({
          rooms: s.rooms.map((r) => r.id === id ? { ...r, messages: [...r.messages, notice] } : r),
          ...removeRoomActiveSpeakerPatch(s, id, member.name),
          liveReplies: { ...s.liveReplies, [id]: undefined }
        }))
        if (isCoordinator) break
        if (coordinator && !isQueued(coordinator.botId)) queue.push({ member: coordinator, trigger: notice })
        continue
      } finally {
        if (pending && pendingTurns.get(pendingKey) === pending) pendingTurns.delete(pendingKey)
        if (claimedOutboxId && !outboxItemSettled) {
          outboxItemSettled = true
          await useOutboxStore.getState().release(claimedOutboxId, 'requeue').catch(() => undefined)
        }
      }
      if (options.trackedBotId === member.botId) {
        options.onTurnSettled?.({ ok: true, accepted: true })
      }
      signal.throwIfAborted()
      const latest = roomById(id)
      if (!latest) break
      const latestLimit = effectiveLimit(latest)
      // Use the roster from the prompt to resolve names, then deliver by current bot ID.
      // Only slice by finalBubble when it is verifiably the tail of reply.text.
      const finalBubble = reply.finalBubble && reply.text.endsWith(reply.finalBubble)
        ? reply.finalBubble : undefined
      const hasRichPayload = reply.media.length > 0 || reply.richWidgets.length > 0 || reply.widgets.length > 0
      const classified = classifyRoomReply(finalBubble ?? reply.text, member.botId, current.members, latest, hasRichPayload)
      const currentMembers = new Map(latest.members.map((m) => [m.botId, m]))
      const targets = classified.kind === 'post' ? classified.botIds : []
      const done = classified.kind === 'final'
      const toolRequest = classified.kind === 'tool'
      const postText = finalBubble
        ? [done ? '[FINAL]' : '', reply.text.slice(0, -finalBubble.length).trimEnd(),
            done ? stripFinalPrefix(classified.text) : classified.text].filter(Boolean).join('\n\n')
        : classified.text
      const post: RoomMessage = {
        id: postId,
        author: member.name,
        authorBotId: member.botId,
        ...(done ? { final: true } : {}),
        ...(toolRequest || (hasRichPayload && !stripFinalPrefix(postText).trim()) ? { localOnly: true } : {}),
        ...(reply.media.length ? { media: reply.media } : {}),
        ...(reply.mediaSource ? { mediaSource: reply.mediaSource } : {}),
        ...(reply.richWidgets.length ? { richWidgets: reply.richWidgets } : {}),
        ...(reply.widgets.length ? { widgets: reply.widgets } : {}),
        ...(reply.tools.length ? { tools: reply.tools } : {}),
        text: postText,
        createdAt: Date.now()
      }
      const appendPost = Boolean(post.text || post.media?.length || post.richWidgets?.length || post.widgets?.length || targets.length)
      const hasSession = Boolean(reply.sessionId || reply.hermesSessionKey)
      // A rotated/recreated upstream session starts empty: reset cursor so the next turn
      // re-seeds full framing, brief, and room memory instead of delta-only context.
      const cursor = reply.sessionRotated ? 0 : hasSession ? latest.messages.length + Number(appendPost) : 0
      const briefKey = hasSession && !reply.sessionRotated ? roomBriefKey(latest) : undefined
      const storedMember = currentMembers.get(member.botId)
      const members = storedMember && (storedMember.cursor !== cursor || storedMember.sessionId !== reply.sessionId ||
        storedMember.hermesSessionKey !== reply.hermesSessionKey || storedMember.briefKey !== briefKey)
        ? latest.members.map((m) => m === storedMember ? {
          ...m, cursor, briefKey, sessionId: reply.sessionId, hermesSessionKey: reply.hermesSessionKey
        } : m)
        : latest.members
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => r.id === id ? withRoomUnread(r, advanceRoomMemory({
          ...r,
          finalId: done ? post.id : undefined,
          messages: appendPost ? [...r.messages, post] : r.messages,
          members
        })) : r),
        ...removeRoomActiveSpeakerPatch(s, id, member.name),
        liveReplies: { ...s.liveReplies, [id]: undefined }
      }))
      if (done) break
      if (toolRequest) {
        let parsedTool: { name: string; args: Record<string, unknown> } | undefined
        let parseError: unknown
        try {
          signal.throwIfAborted()
          parsedTool = requestedTool(post.text)
          if (!parsedTool) throw new Error('无效的工具请求')
        } catch (error) {
          signal.throwIfAborted()
          parsedTool = undefined
          parseError = error
        }
        if (!parsedTool) {
          const executed = await executeWorkspaceTool(
            id, latest, member, undefined, {}, signal, destination, parseError ?? new Error('无效的工具请求')
          )
          enqueueToolResult(executed, member, coordinator, queue, toolRecovery, turn + 1 < latestLimit)
          continue
        }
        if (turn + 1 >= latestLimit) {
          const displayLimit = options.roundLimitLabel ?? latestLimit
          mergeRoundLimitPause(id, {
            limit: displayLimit,
            pending: snapshotQueue(queue),
            pendingTool: { botId: member.botId, name: parsedTool.name, args: parsedTool.args, postId: post.id }
          })
          pauseRoomOutboxForRoundLimit(id)
          setError(id, `已达 ${displayLimit} 轮上限，工具 ${parsedTool.name} 尚未执行。`)
          break
        }
        const executed = await executeWorkspaceTool(
          id, latest, member, parsedTool.name, parsedTool.args, signal, destination
        )
        enqueueToolResult(executed, member, coordinator, queue, toolRecovery, turn + 1 < latestLimit)
        continue
      }
      for (const botId of targets) {
        const target = currentMembers.get(botId)
        if (!target || botId === member.botId || failed.has(botId)) continue
        const queued = queue.find(({ member }) => member.botId === botId)
        if (queued) {
          queued.trigger = post
          queued.handoff = post
        } else {
          queue.push({ member: target, trigger: post, handoff: post })
        }
      }
    }
  } catch (e) {
    if (!signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: undefined },
        activeSpeakers: { ...s.activeSpeakers, [id]: undefined },
        liveReplies: { ...s.liveReplies, [id]: undefined },
        turnProgress: { ...s.turnProgress, [id]: undefined }
      }))
    }
    run.finish()
  }
}

const REVIEW_WAVE_RE = /\b(?:review|critique|audit|verify|check|inspect)\b|审阅|评审|复核|核实|挑刺/iu

function isMemberHealthyForTeamWave(member: RoomMember): boolean {
  if (activeAccounts.has(turnLockKey(member)) || isAccountBusyInStore(member.accountId)) return false
  const state = useBotStore.getState()
  const bot = state.bots.find((b) => b.id === member.botId && b.accountIds.includes(member.accountId))
  const adapter = adapterRegistry.get(member.platform)
  if (!bot || !adapter) return false
  const account = state.accounts[member.accountId]
  if (account?.pending) return false
  const adapterStatus = adapter.getStatus(member.accountId)
  const storeStatus = account?.status
  if (adapterStatus === 'busy' || storeStatus === 'busy') return false
  if (adapterStatus === 'offline' || adapterStatus === 'error') return false
  if (storeStatus === 'offline' || storeStatus === 'error') return false
  return (
    adapterStatus === 'online' ||
    adapterStatus === 'attention' ||
    storeStatus === 'online' ||
    storeStatus === 'attention'
  )
}

type TeamTurnOutcome =
  | {
      ok: true
      member: RoomMember
      post: RoomMessage
      classified: ReturnType<typeof classifyRoomReply>
      reply: Awaited<ReturnType<typeof memberReply>>
    }
  | { ok: false; member: RoomMember; kind: 'background'; delivered: true }
  | { ok: false; member: RoomMember; kind: 'failed'; delivered: false; error: string }
  | { ok: false; member: RoomMember; kind: 'superseded' }

async function executeTeamMemberTurn(
  id: string,
  member: RoomMember,
  trigger: RoomMessage,
  signal: AbortSignal,
  opts: {
    isLeadTurn: boolean
    waveStartCursor?: number
    timeouts?: RoomRunTimeouts
  }
): Promise<TeamTurnOutcome> {
  const pendingKey = JSON.stringify([id, turnLockKey(member)])
  const postId = createId('post')
  const turnStartedAt = Date.now()
  let pending: ReturnType<typeof memberReply> | undefined
  let reply: Awaited<ReturnType<typeof memberReply>>

  try {
    const previous = pendingTurns.get(pendingKey)
    if (previous) {
      const settled = await waitForPreviousTurn(
        previous,
        signal,
        opts.timeouts?.predecessorGraceMs ?? ROOM_PREDECESSOR_GRACE_MS
      )
      if (!settled) {
        throw new RoomTurnError(`@${member.name} 上一轮仍未结束，请停止后重试`, false)
      }
    }
    signal.throwIfAborted()
    const active = roomById(id)
    if (!active) return { ok: false, member, kind: 'superseded' }
    const currentMember = active.members.find((m) => m.botId === member.botId)
    if (!currentMember) return { ok: false, member, kind: 'superseded' }

    emitRoomRun({ type: 'phase', roomId: id, phase: 'streaming', botId: currentMember.botId })
    pending = memberReply(active, currentMember, trigger, postId, signal, {
      prepMs: opts.timeouts?.prepMs ?? ROOM_PREP_TIMEOUT_MS,
      turnMs: opts.timeouts?.turnMs ?? ROOM_TURN_TIMEOUT_MS
    })
    pendingTurns.set(pendingKey, pending)
    reply = await pending
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted()
    if (isSupersededTurnError(error)) {
      useRooms.setState((s) => ({
        ...removeRoomActiveSpeakerPatch(s, id, member.name),
        liveReplies: s.liveReplies[id]?.authorBotId === member.botId
          ? { ...s.liveReplies, [id]: undefined }
          : s.liveReplies
      }))
      return { ok: false, member, kind: 'superseded' }
    }
    const detail = error instanceof Error ? error.message : String(error)
    const delivered = error instanceof RoomTurnError && error.delivered
    if (delivered) {
      // Slow cloud agent received the message but timed out waiting for a reply:
      // isolate as 'background' without failing siblings or pausing outboxes.
      const now = Date.now()
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => {
          if (r.id !== id || !r.board) return r
          const sessionId = r.members.find((m) => m.botId === member.botId)?.sessionId
          const parked = upsertBoardItem(r.board, {
            ownerBotId: member.botId,
            ownerName: member.name,
            summary: 'Working in background (delivered, awaiting reply)',
            status: 'background',
            taskId: r.board.taskId,
            wave: r.board.wave,
            startedAt: turnStartedAt,
            expiresAt: now + BACKGROUND_ITEM_TTL_MS,
            ...(sessionId ? { sessionId } : {}),
            updatedAt: now
          })
          return {
            ...r,
            board: sessionId
              ? {
                  ...parked,
                  items: parked.items.map((item) =>
                    item.ownerBotId === member.botId && item.status === 'background'
                      ? { ...item, sessionId, wave: item.wave ?? r.board!.wave, startedAt: item.startedAt ?? turnStartedAt, expiresAt: item.expiresAt ?? now + BACKGROUND_ITEM_TTL_MS }
                      : item
                  )
                }
              : parked
          }
        }),
        ...removeRoomActiveSpeakerPatch(s, id, member.name),
        liveReplies: s.liveReplies[id]?.authorBotId === member.botId
          ? { ...s.liveReplies, [id]: undefined }
          : s.liveReplies
      }))
      for (const [key, entry] of pendingLateRoomReplies) {
        if (entry.roomId !== id || entry.botId !== member.botId) continue
        pendingLateRoomReplies.delete(key)
        if (entry.taskId !== roomById(id)?.board?.taskId || !entry.reply) continue
        const { sessionId, text, refId, payload } = entry.reply
        if (isTeamProgressOnly(text, hasRoomPayload(payload))) continue
        forwardCorrelatedRoomReply(entry.accountId, sessionId, text, refId, undefined, payload)
      }
      return { ok: false, member, kind: 'background', delivered: true }
    }

    for (const [key, entry] of pendingLateRoomReplies) if (entry.roomId === id && entry.botId === member.botId) pendingLateRoomReplies.delete(key)
    // Failure isolation: mark ONLY this peer failed and append a compact notice without aborting siblings.
    const notice: RoomMessage = {
      id: createId('post'),
      author: 'BotArk',
      notice: true,
      text: roomFailureNotice(member.name, false),
      createdAt: Date.now()
    }
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => {
        if (r.id !== id) return r
        return {
          ...r,
          messages: [...r.messages, notice],
          ...(r.board
            ? {
                board: upsertBoardItem(r.board, {
                  ownerBotId: member.botId,
                  ownerName: member.name,
                  summary: detail || 'Failed',
                  status: 'failed'
                })
              }
            : {})
        }
      }),
      ...removeRoomActiveSpeakerPatch(s, id, member.name),
      liveReplies: s.liveReplies[id]?.authorBotId === member.botId
        ? { ...s.liveReplies, [id]: undefined }
        : s.liveReplies
    }))
    return { ok: false, member, kind: 'failed', delivered: false, error: detail }
  } finally {
    if (pending && pendingTurns.get(pendingKey) === pending) pendingTurns.delete(pendingKey)
  }

  signal.throwIfAborted()
  const latest = roomById(id)
  if (!latest) return { ok: false, member, kind: 'superseded' }

  const finalBubble =
    reply.finalBubble && reply.text.endsWith(reply.finalBubble) ? reply.finalBubble : undefined
  const hasRichPayload = reply.media.length > 0 || reply.richWidgets.length > 0 || reply.widgets.length > 0
  const classified = classifyRoomReply(
    finalBubble ?? reply.text,
    member.botId,
    latest.members,
    latest,
    hasRichPayload
  )
  // A terminal marker is a request to close the goal, not proof that work is complete.
  const isTeamRoom = !latest.coordinatorId && latest.mode === 'team'
  const requestedFinal = opts.isLeadTurn && classified.kind === 'final'
  const finalGate =
    requestedFinal && isTeamRoom && latest.board
      ? await (async () => {
          const board = latest.board!
          const finalText = stripFinalPrefix(classified.text)
          const open = await fetchOpenDispatchWork({ roomId: latest.id, taskId: board.taskId, memberNames: latest.members.map((m) => m.name) })
          return evaluateFinalGate(board, member.botId, finalText, {
            waitingOnUser: open.waitingOnUser,
            inFlight: open.inFlight,
            connectorUnavailable: !open.available,
            hasRecordedEvidence: hasRecordedTaskEvidence(latest.id, board, finalText)
          })
        })()
      : undefined
  signal.throwIfAborted()
  const done = requestedFinal && (!finalGate || finalGate.ok)
  if (requestedFinal && !done && classified.kind === 'final') {
    Object.assign(classified, { kind: 'post', text: (finalGate?.kind === 'needs_user' ? '[NEEDS YOU]\n' : '[CHECKPOINT]\n') + stripFinalPrefix(classified.text), botIds: [] })
  }
  const structuredNeedsUser = classified.kind === 'post' ? classified.needsUser : undefined
  const rawDirectives =
    !done && opts.isLeadTurn && isTeamRoom && !structuredNeedsUser
      ? parseTeamControlDirectives(finalBubble ?? reply.text, latest.members)
      : undefined
  const explicitCheckpoint =
    finalGate && !finalGate.ok
      ? finalGate.kind
      : !done && opts.isLeadTurn && isTeamRoom
        ? structuredNeedsUser
          ? 'needs_user'
          : checkpointMarker(finalBubble ?? reply.text) ??
            (rawDirectives?.structuredAction === 'checkpoint' ? 'checkpoint' : undefined)
        : undefined
  const toolRequest = classified.kind === 'tool'
  const peerPassed = !opts.isLeadTurn && isTeamRoom && classified.kind === 'post' && classified.passed === true
  const passSummary = peerPassed
    ? classified.passReason
      ? `Passed: ${classified.passReason}`
      : 'Passed (no relevant access/delta)'
    : undefined
  const targets = classified.kind === 'post' ? classified.botIds : []
  const hasHandoffTargets = targets.some((bid) => bid !== member.botId && latest.members.some((m) => m.botId === bid))
  let postText = finalBubble
    ? [
        done ? '[FINAL]' : '',
        reply.text.slice(0, -finalBubble.length).trimEnd(),
        done ? stripFinalPrefix(classified.text) : classified.text
      ]
        .filter(Boolean)
        .join('\n\n')
    : classified.text
  if (peerPassed && passSummary) {
    const withoutPassLine = postText
      .split(/\r?\n/)
      .filter((line) => !/^[\p{Zs}\t]*\[PASS\](?:[\p{Zs}\t:：—–-]+.*)?$/iu.test(line))
      .join('\n')
      .trim()
    if (!withoutPassLine) postText = passSummary
  } else if (!postText.trim() && structuredNeedsUser?.question) {
    postText = structuredNeedsUser.question
  }

  const post: RoomMessage = {
    id: postId,
    author: member.name,
    authorBotId: member.botId,
    ...(done ? { final: true } : {}),
    ...(toolRequest || (hasRichPayload && !stripFinalPrefix(postText).trim())
      ? { localOnly: true }
      : {}),
    ...(reply.media.length ? { media: reply.media } : {}),
    ...(reply.mediaSource ? { mediaSource: reply.mediaSource } : {}),
    ...(reply.richWidgets.length ? { richWidgets: reply.richWidgets } : {}),
    ...(reply.widgets.length ? { widgets: reply.widgets } : {}),
    ...(reply.tools.length ? { tools: reply.tools } : {}),
    text: postText,
    createdAt: Date.now()
  }
  const appendPost = Boolean(post.text || post.media?.length || post.richWidgets?.length || post.widgets?.length || targets.length)
  const hasSession = Boolean(reply.sessionId || reply.hermesSessionKey)

  // Atomic merge via setState updater so concurrent wave replies never clobber sibling updates.
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => {
      if (r.id !== id) return r
      const nextMessages = appendPost ? [...r.messages, post] : r.messages
      const cursor = reply.sessionRotated
        ? 0
        : hasSession
          ? (opts.waveStartCursor ?? nextMessages.length)
          : 0
      const briefKey = hasSession && !reply.sessionRotated ? roomBriefKey(r) : undefined
      const members = r.members.map((m) =>
        m.botId === member.botId
          ? {
              ...m,
              cursor,
              briefKey,
              sessionId: reply.sessionId,
              hermesSessionKey: reply.hermesSessionKey
            }
          : m
      )
      let board = r.board
      if (board) {
        if (peerPassed && passSummary) {
          board = upsertBoardItem(board, {
            ownerBotId: member.botId,
            ownerName: member.name,
            summary: passSummary,
            status: 'skipped',
            passed: true,
            required: false,
            updatedAt: Date.now()
          })
        } else {
          board = applyReplyUpdatesToBoard(board, member.botId, member.name, post.text, 'done')
        }
        if (done) {
          const {
            checkpoint: _closed,
            pendingApproval: _closedApproval,
            verificationNotes: _prevNotes,
            ...rest
          } = board
          const verificationNotes = finalGate && !finalGate.ok && finalGate.reasons.length > 0
            ? finalGate.reasons
            : undefined
          board = {
            ...rest,
            phase: 'done',
            ...(verificationNotes ? { verificationNotes } : {}),
            updatedAt: Date.now()
          }
        } else if (explicitCheckpoint === 'needs_user' || (explicitCheckpoint === 'checkpoint' && !hasHandoffTargets)) {
          const { verificationNotes: _prevNotes, pendingApproval: _prevApproval, ...rest } = board
          const now = Date.now()
          const open = board.items
            .filter((i) => i.ownerBotId !== member.botId && (i.status === 'running' || i.status === 'background' || i.status === 'pending' || i.status === 'failed'))
            .map((i) => `${i.ownerName}: ${i.status}`)
          const extraReasons = [
            ...(structuredNeedsUser?.question ? [structuredNeedsUser.question] : []),
            ...(rawDirectives?.checkpointReason ? [rawDirectives.checkpointReason] : [])
          ]
          const baseReasons = finalGate && !finalGate.ok
            ? finalGate.reasons
            : explicitCheckpoint === 'needs_user' && board.openQuestions.length > 0
              ? [...open, ...board.openQuestions]
              : open
          const reasons = [...new Set([...baseReasons, ...extraReasons])]
          const pendingApproval: RoomBoardPendingApproval | undefined =
            explicitCheckpoint === 'needs_user'
              ? {
                  id: createId('appr'),
                  taskId: board.taskId,
                  ownerBotId: member.botId,
                  ownerName: member.name,
                  summary:
                    structuredNeedsUser?.question ||
                    reasons[0] ||
                    summarizeReplyForBoard(post.text, 'Waiting for your decision'),
                  ...(structuredNeedsUser?.actionLabel ? { actionLabel: structuredNeedsUser.actionLabel } : {}),
                  ...(structuredNeedsUser?.options?.length ? { options: structuredNeedsUser.options } : {}),
                  createdAt: now
                }
              : undefined
          board = {
            ...rest,
            checkpoint: { kind: explicitCheckpoint, at: now, reasons },
            ...(pendingApproval ? { pendingApproval } : {}),
            updatedAt: now
          }
        } else if (opts.isLeadTurn && (board.checkpoint || board.pendingApproval)) {
          const { checkpoint: _cleared, pendingApproval: _clearedApproval, ...rest } = board
          board = { ...rest, updatedAt: Date.now() }
        }
        recordReplyArtifacts({ roomId: r.id, taskId: board.taskId, botId: member.botId, botName: member.name, text: post.text })
      }
      return withRoomUnread(
        r,
        advanceRoomMemory({
          ...r,
          ...(done ? { finalId: post.id } : opts.isLeadTurn ? { finalId: undefined } : {}),
          messages: nextMessages,
          members,
          ...(board ? { board } : {})
        })
      )
    }),
    ...removeRoomActiveSpeakerPatch(s, id, member.name),
    liveReplies: s.liveReplies[id]?.authorBotId === member.botId
      ? { ...s.liveReplies, [id]: undefined }
      : s.liveReplies
  }))

  return { ok: true, member, post, classified, reply }
}

function parkTeamContinuation(id: string, round: number): void {
  update(id, (r) => r.board && r.board.phase !== 'done' && r.board.checkpoint?.kind !== 'needs_user'
    ? { ...r, board: { ...r.board, checkpoint: { kind: 'checkpoint', at: Date.now(),
      reasons: r.board.checkpoint?.reasons ?? ['Waiting for correlated background replies'], resumeRound: round } } }
    : r)
}

/** Write a recovery intent before sending. On reload an ambiguous send is never blindly replayed. */
async function resumeSettledTeam(id: string): Promise<void> {
  if (runs.has(id) || useRooms.getState().roundLimitPauses[id]) return
  const room = roomById(id)
  const board = room?.board
  const round = board?.checkpoint?.resumeRound
  const lead = room?.members.find((m) => m.botId === board?.leadBotId)
  const trigger = room?.messages.find((message) => message.id === board?.checkpoint?.resumeTriggerId) ?? room?.messages.at(-1)
  if (!room || room.mode !== 'team' || room.coordinatorId || !board || !lead || !isMemberHealthyForTeamWave(lead) || !trigger || round === undefined || board.phase === 'done' ||
      board.resumeDispatch || board.checkpoint?.kind !== 'checkpoint' ||
      hasLiveCurrentWaveBackground(board, Date.now())) return
  update(id, (r) => r.board ? { ...r, board: {
    ...r.board, checkpoint: undefined, resumeDispatch: { taskId: board.taskId, triggerId: trigger.id, leadBotId: lead.botId, round }
  } } : r)
  if (!flushRoomPersistence()) {
    update(id, (r) => r.board ? { ...r, board: { ...r.board, checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Cannot save automatic continuation safely; no action dispatched. Check storage before continuing.'] } } } : r)
    return
  }
  const run = createRoomRun(id, roomSlackDestination(room))
  let settled = false
  try {
    await runTeamLeadLoop(id, run, { initialLeadBotId: lead.botId, initialTrigger: trigger, startWave: board.wave, startRound: round })
    settled = true
  } catch (e) {
    if (!run.controller.signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      if (settled) update(id, (r) => r.board?.taskId === board.taskId ? { ...r, board: { ...r.board, resumeDispatch: undefined } } : r)
      else update(id, (r) => r.board?.taskId === board.taskId ? { ...r, board: { ...r.board, checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Automatic continuation interrupted; verify remote work before continuing.'] } } } : r)
      flushRoomPersistence()
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      setRoomActiveSpeakers(id, [])
      useRooms.setState((st) => ({ turnProgress: { ...st.turnProgress, [id]: undefined }, liveReplies: { ...st.liveReplies, [id]: undefined } }))
    }
    run.finish()
    void resumeSettledTeam(id)
  }
}

async function runTeamLeadLoop(
  id: string,
  run: RoomRun,
  options: {
    initialLeadBotId: string
    initialTrigger: RoomMessage
    startWave: number
    startRound: number
    limitOverride?: number
    timeouts?: RoomRunTimeouts
  }
): Promise<void> {
  const { signal } = run.controller
  const destination = run.slackDestination
  const effectiveLimit = (room: CollabRoom) => options.limitOverride ?? room.limit
  let waveCount = options.startWave
  let roundStep = options.startRound
  let currentTrigger = options.initialTrigger
  let consecutiveAllSkipped = 0
  let noHandoffRetry = false
  let unresolvedRetry = false

  const reapRoomBoard = (now = Date.now()): CollabRoom | undefined => {
    const cur = roomById(id)
    if (!cur?.board) return cur
    const reaped = reapExpiredBackgroundItems(cur.board, now)
    if (reaped !== cur.board) {
      update(id, (r) => (r.board ? { ...r, board: reapExpiredBackgroundItems(r.board, now) } : r))
      return roomById(id)
    }
    return cur
  }

  while (true) {
    signal.throwIfAborted()
    const current = reapRoomBoard()
    if (!current) break
    const activeLeadId = current.board?.leadBotId ?? options.initialLeadBotId
    const lead = current.members.find((m) => m.botId === activeLeadId)
    if (!lead) break

    const limit = effectiveLimit(current)
    if (roundStep >= limit) {
      const mergedPause = mergeRoundLimitPause(id, {
        limit,
        pending: [{ botId: lead.botId, triggerId: currentTrigger.id }]
      })
      pauseRoomOutboxForRoundLimit(id)
      setError(id, formatRoundLimitError(id, limit, mergedPause.pending))
      break
    }

    roundStep++
    useRooms.setState((s) => ({
      turnProgress: { ...s.turnProgress, [id]: { turn: roundStep, limit } }
    }))
    setRoomActiveSpeakers(id, [lead.name])
    update(id, (r) =>
      r.board
        ? {
            ...r,
            board: upsertBoardItem(r.board, {
              ownerBotId: lead.botId,
              ownerName: lead.name,
              summary: 'Coordinating next step',
              status: 'running'
            })
          }
        : r
    )

    const outcome = await executeTeamMemberTurn(id, lead, currentTrigger, signal, {
      isLeadTurn: true,
      timeouts: options.timeouts
    })

    if (!outcome.ok) {
      if (outcome.kind === 'failed') {
        setError(id, `@${lead.name}：${outcome.error}`)
      } else if (outcome.kind === 'background') {
        parkTeamContinuation(id, roundStep)
      }
      break
    }

    const { post, classified } = outcome
    if (classified.kind === 'final') break

    if (classified.kind === 'tool') {
      const latest = roomById(id)
      if (!latest) break
      let parsedTool: { name: string; args: Record<string, unknown> } | undefined
      let parseError: unknown
      try {
        signal.throwIfAborted()
        parsedTool = requestedTool(post.text)
        if (!parsedTool) throw new Error('无效的工具请求')
      } catch (error) {
        signal.throwIfAborted()
        parsedTool = undefined
        parseError = error
      }
      if (!parsedTool) {
        const executed = await executeWorkspaceTool(
          id, latest, lead, undefined, {}, signal, destination, parseError ?? new Error('无效的工具请求')
        )
        currentTrigger = executed.result
        continue
      }
      if (roundStep >= effectiveLimit(latest)) {
        mergeRoundLimitPause(id, {
          limit: effectiveLimit(latest),
          pending: [],
          pendingTool: { botId: lead.botId, name: parsedTool.name, args: parsedTool.args, postId: post.id }
        })
        pauseRoomOutboxForRoundLimit(id)
        setError(id, `已达 ${effectiveLimit(latest)} 轮上限，工具 ${parsedTool.name} 尚未执行。`)
        break
      }
      const executed = await executeWorkspaceTool(
        id, latest, lead, parsedTool.name, parsedTool.args, signal, destination
      )
      currentTrigger = executed.result
      continue
    }

    // Lead dispatched one or more peers for the next parallel wave.
    const latest = reapRoomBoard()
    if (!latest) break
    if (latest.board?.checkpoint?.kind === 'needs_user') break
    const targetIds = [...new Set(classified.botIds)].filter((bid) => bid !== lead.botId)
    const targetMembers = targetIds
      .map((bid) => latest.members.find((m) => m.botId === bid))
      .filter((m): m is RoomMember => Boolean(m))
    const unresolvedTargets = classified.unresolvedTargets?.length ? classified.unresolvedTargets : undefined

    if (targetMembers.length === 0) {
      if (unresolvedTargets?.length) {
        const now = Date.now()
        update(id, (r) =>
          r.board
            ? {
                ...r,
                board: {
                  ...r.board,
                  lastDispatch: {
                    wave: r.board.wave,
                    at: now,
                    dispatched: [],
                    skipped: [],
                    unresolved: unresolvedTargets
                  },
                  updatedAt: now
                }
              }
            : r
        )
        if (!unresolvedRetry) {
          unresolvedRetry = true
          const rosterGuide = latest.members
            .filter((m) => m.botId !== lead.botId)
            .map((m) => `@${m.name} = ${JSON.stringify(m.botId)}`)
            .join(', ')
          currentTrigger = {
            ...post,
            text: `${post.text}\n\nYour handoff target(s) could not be resolved: ${unresolvedTargets.join(', ')}. Retry now using valid roster bot IDs or names (${rosterGuide}), or deliver verified [FINAL] / [NEEDS YOU].`
          }
          continue
        }
        const reason = `Dispatch failed: unresolved targets ${unresolvedTargets.join(', ')}`
        const notice: RoomMessage = {
          id: createId('post'),
          author: 'BotArk',
          notice: true,
          text: reason,
          createdAt: now
        }
        update(id, (r) => ({
          ...r,
          messages: [...r.messages, notice],
          ...(r.board
            ? {
                board: {
                  ...r.board,
                  checkpoint: { kind: 'checkpoint', at: now, reasons: [reason] },
                  updatedAt: now
                }
              }
            : {})
        }))
        break
      }
      if (hasLiveCurrentWaveBackground(latest.board, Date.now())) {
        parkTeamContinuation(id, roundStep)
        break
      }
      // A plain progress response or malformed dispatch is not a terminal outcome.
      // Prompt once for an actionable continuation, then stop visibly rather than spin.
      if (!noHandoffRetry && !latest.board?.checkpoint) {
        noHandoffRetry = true
        currentTrigger = { ...post, text: post.text + '\n\nContinue this goal now: dispatch required work, deliver verified [FINAL], or state [NEEDS YOU] if blocked on the user.' }
        continue
      }
      update(id, (r) => r.board ? { ...r, board: { ...r.board, checkpoint: { kind: 'checkpoint', at: Date.now(), reasons: r.board.checkpoint?.reasons.length ? r.board.checkpoint.reasons : ['Lead returned no actionable next step'] } } } : r)
      break
    }
    noHandoffRetry = false
    unresolvedRetry = false

    const latestLimit = effectiveLimit(latest)
    if (roundStep >= latestLimit) {
      const pending = targetMembers.map((m) => ({
        botId: m.botId,
        triggerId: post.id,
        handoffId: post.id
      }))
      const mergedPause = mergeRoundLimitPause(id, { limit: latestLimit, pending })
      pauseRoomOutboxForRoundLimit(id)
      setError(id, formatRoundLimitError(id, latestLimit, mergedPause.pending))
      break
    }

    for (const target of targetMembers) {
      recordHandoff(id, post, target.botId)
    }

    const dispatchNow = Date.now()
    const healthyTargets: RoomMember[] = []
    const skippedTargets: RoomMember[] = []
    const skippedReceipts: RoomBoardDispatchReceipt['skipped'] = []
    const staleBgIdsToReplace = new Map<string, string>()

    for (const target of targetMembers) {
      const liveCurrentWaveBg = latest.board?.items.find(
        (item) =>
          item.status === 'background' &&
          item.ownerBotId === target.botId &&
          (item.taskId === undefined || item.taskId === latest.board?.taskId) &&
          (item.wave === undefined || item.wave >= latest.board!.wave) &&
          !isBackgroundItemExpired(item, dispatchNow)
      )
      if (liveCurrentWaveBg) {
        skippedReceipts.push({
          botId: target.botId,
          name: target.name,
          reason: 'already running in background'
        })
        continue
      }
      // If Lead explicitly dispatches a peer whose previous background item is from an earlier wave,
      // clear/replace the stale item and dispatch that peer cleanly.
      const staleBg = latest.board?.items.find(
        (item) => item.status === 'background' && item.ownerBotId === target.botId
      )
      if (staleBg) staleBgIdsToReplace.set(target.botId, staleBg.id)

      if (isMemberHealthyForTeamWave(target)) {
        healthyTargets.push(target)
      } else {
        skippedTargets.push(target)
        skippedReceipts.push({
          botId: target.botId,
          name: target.name,
          reason: 'offline or busy'
        })
      }
    }

    waveCount++
    roundStep++
    const nextPhase: RoomBoardPhase = REVIEW_WAVE_RE.test(post.text) ? 'reviewing' : 'executing'
    const dispatchReceipt: RoomBoardDispatchReceipt = {
      wave: waveCount,
      at: dispatchNow,
      dispatched: healthyTargets.map((m) => ({ botId: m.botId, name: m.name })),
      skipped: skippedReceipts,
      ...(unresolvedTargets?.length ? { unresolved: unresolvedTargets } : {})
    }
    update(id, (r) => {
      if (!r.board) return r
      let board: RoomBoard = {
        ...r.board,
        wave: waveCount,
        phase: nextPhase,
        lastDispatch: dispatchReceipt,
        updatedAt: dispatchNow
      }
      for (const skipped of skippedTargets) {
        board = upsertBoardItem(board, {
          ownerBotId: skipped.botId,
          ownerName: skipped.name,
          summary: 'Assigned, but offline — not done',
          status: 'skipped',
          required: true,
          wave: waveCount,
          updatedAt: dispatchNow
        })
      }
      for (const target of healthyTargets) {
        const replaceId = staleBgIdsToReplace.get(target.botId)
        board = upsertBoardItem(board, {
          ...(replaceId ? { itemId: replaceId } : {}),
          ownerBotId: target.botId,
          ownerName: target.name,
          summary: nextPhase === 'reviewing' ? 'Peer critique wave' : 'Executing assigned task',
          status: 'running',
          wave: waveCount,
          timedOut: false,
          passed: false,
          updatedAt: dispatchNow
        })
      }
      return { ...r, board }
    })

    if (healthyTargets.length === 0) {
      if (hasLiveCurrentWaveBackground(latest.board, dispatchNow)) {
        parkTeamContinuation(id, roundStep)
        break
      }
      if (classified.explicitHandoff) {
        const skipSummary = skippedReceipts.map((s) => `${s.name} (${s.reason})`).join(', ')
        const notice: RoomMessage = {
          id: createId('post'),
          author: 'BotArk',
          notice: true,
          text: skipSummary ? `No targets could be dispatched: ${skipSummary}` : 'No targets could be dispatched.',
          createdAt: dispatchNow
        }
        update(id, (r) => ({ ...r, messages: [...r.messages, notice] }))
      }
      consecutiveAllSkipped++
      if (consecutiveAllSkipped >= 2) break
      currentTrigger = post
      continue
    }
    consecutiveAllSkipped = 0

    const preWaveCursor = roomById(id)?.messages.length ?? 0
    useRooms.setState((s) => ({
      turnProgress: { ...s.turnProgress, [id]: { turn: roundStep, limit: latestLimit } }
    }))
    setRoomActiveSpeakers(id, healthyTargets.map((m) => m.name))

    // Run ALL dispatched peers concurrently and return control to the Elected Lead ONLY ONCE after all settle.
    const settled = await Promise.allSettled(
      healthyTargets.map((peer) =>
        executeTeamMemberTurn(id, peer, post, signal, {
          isLeadTurn: false,
          waveStartCursor: preWaveCursor,
          timeouts: options.timeouts
        })
      )
    )
    signal.throwIfAborted()

    let lastReplyPost: RoomMessage | undefined
    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value.ok) {
        lastReplyPost = res.value.post
      }
    }
    currentTrigger = lastReplyPost ?? post
  }
}

async function runTeamModeBrief(
  id: string,
  run: RoomRun,
  room: CollabRoom,
  message: RoomMessage,
  text: string,
  timeouts?: RoomRunTimeouts,
  onAccepted?: () => void,
  routingMode: TeamRoutingMode = 'auto'
): Promise<void> {
  const { signal } = run.controller
  const healthyMembers: RoomMember[] = []
  const skippedMembers: RoomMember[] = []
  for (const member of room.members) {
    if (isMemberHealthyForTeamWave(member)) healthyMembers.push(member)
    else skippedMembers.push(member)
  }
  if (healthyMembers.length === 0) {
    setError(id, '当前没有在线可用的成员')
    return
  }

  const healthyIds = new Set(healthyMembers.map((m) => m.botId))
  const now = Date.now()
  let initialBoard: RoomBoard = {
    taskId: message.id,
    brief: text,
    phase: 'kickoff',
    wave: 1,
    items: skippedMembers.map((m) => ({
      id: createId('item'),
      ownerBotId: m.botId,
      ownerName: m.name,
      summary: 'Offline or unavailable — skipped',
      status: 'skipped',
      updatedAt: now
    })),
    decisions: [],
    openQuestions: [],
    updatedAt: now
  }
  const priorBoard = room.board ? reapExpiredBackgroundItems(room.board, now) : undefined
  const liveClaims = carryOverClaims(priorBoard?.claims, now)
  if (liveClaims.length) initialBoard = { ...initialBoard, claims: liveClaims }

  const mentioned = mentions(text, room.members)
  const mentionedHealthy = mentioned.filter((m) => healthyIds.has(m.botId))

  // Short go-aheads and status questions on an ongoing task go to one member, not a full kickoff.
  const trimmedText = text.trimStart()
  const explicitNewTask = /^\s*\[(?:NEW TASK|NEW GOAL)\]/i.test(trimmedText)
  const effectiveMode: TeamRoutingMode = explicitNewTask ? 'new_goal' : routingMode

  const leadSegments = mentionedHealthy.length === 1 && mentioned.length === 1
    ? splitMentionSegments(trimmedText, room.members)
    : []
  const directMentionPrefix =
    leadSegments[0]?.member && leadSegments[0].member.botId === mentionedHealthy[0]?.botId
      ? trimmedText.slice(leadSegments[0].text.length).replace(/^[\s,:，：]+/u, '')
      : text
  const recentMessages = room.messages.filter((m) => m.id !== message.id)

  const preservePriorGoalOnInitialBoard = (board: RoomBoard): void => {
    const keptItems = board.items.filter((item) => item.status !== 'skipped')
    initialBoard = {
      ...initialBoard,
      items: [
        ...keptItems,
        ...initialBoard.items.filter(
          (item) => !keptItems.some((k) => k.ownerBotId === item.ownerBotId && k.status === 'background')
        )
      ],
      taskId: board.taskId,
      brief: board.brief,
      decisions: board.decisions,
      openQuestions: board.openQuestions,
      wave: board.wave + 1
    }
  }

  let briefKind: ReturnType<typeof classifyTeamBrief>
  let routed: RoomMember | undefined
  let directLead: RoomMember | undefined
  let preserveGoal = false
  let forceTeamWave = false

  if (effectiveMode === 'new_goal') {
    briefKind = 'full'
    directLead = mentioned.length === 1 && mentionedHealthy.length === 1 ? mentionedHealthy[0] : undefined
  } else if (effectiveMode === 'team') {
    briefKind = priorBoard ? 'followup' : 'full'
    preserveGoal = Boolean(priorBoard)
    forceTeamWave = true
  } else if (effectiveMode === 'continue') {
    if (!priorBoard) {
      briefKind = 'full'
      directLead = mentioned.length === 1 && mentionedHealthy.length === 1 ? mentionedHealthy[0] : undefined
    } else {
      briefKind = 'followup'
      preserveGoal = true
      const approvalOwnerId = priorBoard.pendingApproval?.ownerBotId
      if (approvalOwnerId) {
        const approvalOwner = healthyMembers.find((m) => m.botId === approvalOwnerId)
        if (!approvalOwner || (mentioned.length > 0 && !mentioned.some((m) => m.botId === approvalOwnerId))) {
          update(id, (r) => ({
            ...r,
            board: {
              ...priorBoard,
              checkpoint: {
                kind: 'needs_user',
                at: Date.now(),
                reasons: ['The agent owning the proposed action is unavailable; no action was dispatched.']
              }
            }
          }))
          return
        }
        directLead = approvalOwner
        routed = approvalOwner
      } else if (mentioned.length === 1 && mentionedHealthy.length === 1) {
        directLead = mentionedHealthy[0]
      } else {
        const leadCandidate = priorBoard.leadBotId
          ? healthyMembers.find((m) => m.botId === priorBoard.leadBotId)
          : undefined
        directLead =
          leadCandidate ??
          pickRoutedResponder(
            'followup',
            healthyMembers,
            priorBoard,
            recentMessages,
            capabilityEvidence(priorBoard, safeListRoomArtifacts(room.id)),
            text
          )
        routed = directLead
      }
    }
  } else {
    briefKind = classifyTeamBrief(directMentionPrefix, priorBoard, recentMessages)
    // A status question is not consent to a pending operation. Keep the human
    // checkpoint intact rather than starting another turn that might replay it.
    if (
      (priorBoard?.checkpoint?.kind === 'needs_user' || priorBoard?.pendingApproval) &&
      (briefKind === 'quick' || (priorBoard?.resumeDispatch && briefKind === 'followup'))
    ) {
      const notice: RoomMessage = {
        id: createId('post'),
        author: 'BotArk',
        notice: true,
        text:
          'Waiting for your decision: ' +
          (priorBoard.checkpoint?.reasons.join('; ') ||
            priorBoard.pendingApproval?.summary ||
            'The previous action still needs your approval.'),
        createdAt: Date.now()
      }
      update(id, (r) => ({ ...r, messages: [...r.messages, notice], board: priorBoard }))
      return
    }

    // Strict owner routing while a scoped pendingApproval is open.
    if (priorBoard?.pendingApproval && (briefKind === 'continue' || briefKind === 'followup')) {
      const approvalOwnerId = priorBoard.pendingApproval.ownerBotId
      const approvalOwner = healthyMembers.find((m) => m.botId === approvalOwnerId)
      if (
        !approvalOwner ||
        (briefKind === 'continue' && mentioned.length > 0 && !mentioned.some((m) => m.botId === approvalOwnerId))
      ) {
        update(id, (r) => ({
          ...r,
          board: {
            ...priorBoard,
            checkpoint: {
              kind: 'needs_user',
              at: Date.now(),
              reasons: ['The agent owning the proposed action is unavailable; no action was dispatched.']
            }
          }
        }))
        return
      }
      directLead = approvalOwner
      routed = approvalOwner
      preserveGoal = true
    } else {
      routed =
        briefKind === 'full'
          ? undefined
          : pickRoutedResponder(
              briefKind,
              healthyMembers,
              priorBoard,
              recentMessages,
              capabilityEvidence(priorBoard, safeListRoomArtifacts(room.id)),
              text
            )

      // Case A: User explicitly @mentions exactly one healthy member, or a routed follow-up -> one Lead.
      directLead =
        briefKind === 'continue' && priorBoard?.leadBotId
          ? routed
          : mentioned.length === 1 && mentionedHealthy.length === 1
            ? mentionedHealthy[0]
            : routed
      // An unavailable owner cannot implicitly transfer an approval to another agent.
      if (
        briefKind === 'continue' &&
        priorBoard?.leadBotId &&
        (!directLead || (mentioned.length > 0 && !mentioned.some((member) => member.botId === priorBoard.leadBotId)))
      ) {
        update(id, (r) => ({
          ...r,
          board: {
            ...priorBoard,
            checkpoint: {
              kind: 'needs_user',
              at: Date.now(),
              reasons: ['The agent owning the proposed action is unavailable; no action was dispatched.']
            }
          }
        }))
        return
      }
      preserveGoal = briefKind !== 'full' && Boolean(priorBoard)
    }
  }

  if (directLead && !forceTeamWave) {
    const lead = directLead
    if (preserveGoal && priorBoard?.items.some((item) => item.ownerBotId === lead.botId && item.status === 'background')) {
      update(id, (r) => ({
        ...r,
        board: {
          ...priorBoard,
          leadBotId: lead.botId,
          checkpoint:
            priorBoard.checkpoint?.kind === 'needs_user' && briefKind !== 'continue'
              ? priorBoard.checkpoint
              : {
                  kind: 'checkpoint',
                  at: Date.now(),
                  reasons: ['The lead is still working; your follow-up will be included when it returns.'],
                  resumeRound: 0
                }
        }
      }))
      return
    }
    // A routed follow-up continues the same goal: keep its task id (so its artifacts stay in scope),
    // its brief, decisions and open questions, instead of turning "yup go ahead" into the new goal.
    if (preserveGoal && priorBoard) {
      preservePriorGoalOnInitialBoard(priorBoard)
    }
    initialBoard = upsertBoardItem(
      { ...initialBoard, leadBotId: lead.botId, phase: 'executing', wave: initialBoard.wave },
      {
        ownerBotId: lead.botId,
        ownerName: lead.name,
        summary: routed
          ? briefKind === 'continue'
            ? 'Continuing the task (routed go-ahead)'
            : briefKind === 'followup'
              ? 'Continuing the same goal (follow-up)'
              : 'Answering status question (routed)'
          : 'Elected Lead (direct @mention)',
        status: 'running',
        updatedAt: now
      }
    )
    update(id, (r) => ({
      ...r,
      board: initialBoard,
      leadHistory: recordLeadHistory(r.leadHistory, lead.botId)
    }))
    onAccepted?.()
    await runTeamLeadLoop(id, run, {
      initialLeadBotId: lead.botId,
      initialTrigger: message,
      startWave: initialBoard.wave,
      startRound: 0,
      timeouts
    })
    return
  }

  // A substantive follow-up (or explicit 'team' wave) keeps the old goal.
  if (preserveGoal && priorBoard) {
    preservePriorGoalOnInitialBoard(priorBoard)
  }
  const hasLiveCurrentWaveBg = (botId: string) =>
    Boolean(
      priorBoard &&
        preserveGoal &&
        priorBoard.items.some(
          (item) =>
            item.ownerBotId === botId &&
            item.status === 'background' &&
            (item.taskId === undefined || item.taskId === priorBoard.taskId) &&
            (item.wave === undefined || item.wave >= priorBoard.wave) &&
            !isBackgroundItemExpired(item, now)
        )
    )
  const waveBaseMembers = forceTeamWave
    ? healthyMembers
    : mentionedHealthy.length >= 2
      ? mentionedHealthy
      : healthyMembers
  const kickoffParticipants = waveBaseMembers.filter((member) =>
    forceTeamWave
      ? !hasLiveCurrentWaveBg(member.botId)
      : !initialBoard.items.some((item) => item.ownerBotId === member.botId && item.status === 'background')
  )
  if (!kickoffParticipants.length) {
    update(id, (r) => ({
      ...r,
      board: {
        ...initialBoard,
        checkpoint: { kind: 'checkpoint', at: Date.now(), reasons: ['All available members have pending background work.'] }
      }
    }))
    return
  }
  for (const member of kickoffParticipants) {
    initialBoard = upsertBoardItem(initialBoard, {
      ownerBotId: member.botId,
      ownerName: member.name,
      summary: forceTeamWave ? 'Team wave input' : 'Kickoff pitch',
      status: 'running',
      wave: initialBoard.wave,
      updatedAt: now
    })
  }
  if (forceTeamWave && priorBoard?.leadBotId && room.members.some((m) => m.botId === priorBoard.leadBotId)) {
    initialBoard = { ...initialBoard, leadBotId: priorBoard.leadBotId, phase: 'executing' }
  }
  update(id, (r) => ({ ...r, board: initialBoard }))
  onAccepted?.()

  const preWaveCursor = roomById(id)?.messages.length ?? 0
  useRooms.setState((s) => ({
    turnProgress: { ...s.turnProgress, [id]: { turn: 1, limit: room.limit } }
  }))
  setRoomActiveSpeakers(id, kickoffParticipants.map((m) => m.name))

  const settled = await Promise.allSettled(
    kickoffParticipants.map((member) =>
      executeTeamMemberTurn(id, member, message, signal, {
        isLeadTurn: false,
        waveStartCursor: preWaveCursor,
        timeouts
      })
    )
  )
  signal.throwIfAborted()

  const pitches: LeadPitch[] = []
  const hardFailedIds = new Set<string>()
  let lastKickoffPost: RoomMessage | undefined
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      if (res.value.ok) {
        pitches.push({ botId: res.value.member.botId, text: res.value.post.text })
        lastKickoffPost = res.value.post
      } else if (res.value.kind === 'failed') {
        hardFailedIds.add(res.value.member.botId)
      }
    }
  }

  const latest = roomById(id)
  if (!latest) return
  const eligibleIds = kickoffParticipants
    .filter((m) => !hardFailedIds.has(m.botId))
    .map((m) => m.botId)
  const leadCandidates = eligibleIds.length > 0 ? eligibleIds : kickoffParticipants.map((m) => m.botId)
  const priorLeadMember =
    forceTeamWave && priorBoard?.leadBotId
      ? latest.members.find(
          (m) =>
            m.botId === priorBoard.leadBotId &&
            healthyIds.has(m.botId) &&
            !hardFailedIds.has(m.botId)
        )
      : undefined
  const electedLead =
    priorLeadMember ?? electTaskLead(latest.members, pitches, leadCandidates, latest.leadHistory)
  if (!electedLead) return

  update(id, (r) => ({
    ...r,
    leadHistory: recordLeadHistory(r.leadHistory, electedLead.botId),
    ...(r.board
      ? {
          board: {
            ...r.board,
            leadBotId: electedLead.botId,
            phase: 'executing',
            updatedAt: Date.now()
          }
        }
      : {})
  }))

  await runTeamLeadLoop(id, run, {
    initialLeadBotId: electedLead.botId,
    initialTrigger: lastKickoffPost ?? message,
    startWave: initialBoard.wave,
    startRound: 1,
    timeouts
  })
}

/**
 * Resumes a room paused at its round cap for another `extraRounds` turns
 * (defaulting to `room.limit`) without appending a new human brief or resetting
 * member sessions, cursors, or room memory.
 */
export async function continueRoom(id: string, extraRounds?: number): Promise<void> {
  if (runs.has(id)) return
  const pause = useRooms.getState().roundLimitPauses[id]
  const outbox = useOutboxStore.getState()
  // Only unpaused or round-limit-paused queues join a continuation; manual/room-stopped/auth queues stay held.
  const deferredQueues = Object.values(outbox.queues).filter(
    (q) =>
      q.target.kind === 'room-member' &&
      q.target.roomId === id &&
      q.items.length > 0 &&
      (!q.paused || q.paused.reason === 'round-limit')
  )
  if (!pause && deferredQueues.length === 0) return
  reconcileRooms(id)
  const room = roomById(id)
  if (!room) return
  stopRoom(id)
  setError(id)
  setRoundLimitPause(id, undefined)
  const run = createRoomRun(id, roomSlackDestination(room))
  const byId = new Map(room.messages.map((m) => [m.id, m]))
  const fallbackTrigger = room.messages.at(-1)
  const queue: QueuedRoomTurn[] = []
  const turnRefKey = (botId: string, triggerId: string, handoffId?: string) =>
    JSON.stringify([botId, triggerId, handoffId ?? null])
  const outboxByRef = new Map<string, string>()
  for (const deferred of deferredQueues) {
    for (const item of deferred.items) {
      if (item.status === 'sending' || item.target.kind !== 'room-member' || !item.roomTriggerId) continue
      const ref = turnRefKey(item.target.memberBotId, item.roomTriggerId, item.roomHandoffId)
      if (!outboxByRef.has(ref)) outboxByRef.set(ref, item.id)
    }
  }
  const pairedOutboxIds = new Set<string>()
  for (const item of pause?.pending ?? []) {
    const member = room.members.find((m) => m.botId === item.botId)
    const trigger = byId.get(item.triggerId) ?? fallbackTrigger
    if (!member || !trigger) continue
    const handoff = item.handoffId ? byId.get(item.handoffId) : undefined
    const pairedId = outboxByRef.get(turnRefKey(item.botId, trigger.id, item.handoffId))
    if (pairedId) pairedOutboxIds.add(pairedId)
    queue.push({ member, trigger, ...(handoff ? { handoff } : {}), ...(pairedId ? { outboxItemId: pairedId } : {}) })
  }
  for (const deferred of deferredQueues) {
    const deferredTarget = deferred.target
    if (deferredTarget.kind !== 'room-member') continue
    const member = room.members.find((m) => m.botId === deferredTarget.memberBotId)
    if (!member) continue
    if (deferred.paused?.reason === 'round-limit') {
      await outbox.resume(deferred.key).catch(() => undefined)
    }
    for (const item of deferred.items) {
      if (item.status === 'sending' || pairedOutboxIds.has(item.id)) continue
      const baseTrigger = (item.roomTriggerId ? byId.get(item.roomTriggerId) : undefined) ?? fallbackTrigger
      const trigger = baseTrigger && item.text.trim() && item.text.trim() !== baseTrigger.text
        ? { ...baseTrigger, text: item.text.trim() }
        : baseTrigger ?? { id: item.id, author: 'User', text: item.text, createdAt: Date.now() }
      const handoff = item.roomHandoffId ? byId.get(item.roomHandoffId) : undefined
      // Keep the item in the outbox until runRoomLoop actually claims & dispatches it.
      queue.push({ member, trigger, ...(handoff ? { handoff } : {}), outboxItemId: item.id })
    }
  }
  const limitOverride = typeof extraRounds === 'number' && Number.isFinite(extraRounds)
    ? Math.max(1, Math.min(24, Math.round(extraRounds)))
    : undefined
  if (room.mode === 'team' && !room.coordinatorId && room.board?.leadBotId && fallbackTrigger) {
    try {
      await runTeamLeadLoop(id, run, {
        initialLeadBotId: room.board.leadBotId,
        initialTrigger: fallbackTrigger,
        startWave: room.board.wave,
        startRound: 0,
        limitOverride
      })
    } finally {
      if (runs.get(id) === run) {
        runs.delete(id)
        emitRoomRun({ type: 'end', roomId: id })
        useRooms.setState((s) => ({
          speakers: { ...s.speakers, [id]: undefined },
          activeSpeakers: { ...s.activeSpeakers, [id]: undefined },
          liveReplies: { ...s.liveReplies, [id]: undefined },
          turnProgress: { ...s.turnProgress, [id]: undefined }
        }))
      }
      run.finish()
    }
    return
  }
  await runRoomLoop(id, run, queue, { limitOverride, pendingTool: pause?.pendingTool })
}

/** Deliver the head queued follow-up for a room member through the standard room loop & round budget. */
export async function deliverQueuedRoomMemberTurn(
  item: OutboxItem,
  hooks?: { onAccepted?: () => void }
): Promise<DeliverOutcome> {
  const target = item.target
  if (target.kind !== 'room-member') {
    return { ok: false, accepted: false, error: 'Invalid room outbox target', failureKind: 'adapter-error' }
  }
  const roomId = target.roomId
  if (runs.has(roomId)) return { ok: false, accepted: false, failureKind: 'busy-offline' }
  const room = roomById(roomId)
  if (!room) return { ok: false, accepted: false, error: 'Room no longer exists', failureKind: 'adapter-error' }
  const member = room.members.find((m) => m.botId === target.memberBotId)
  if (!member) return { ok: false, accepted: false, error: 'Room member no longer exists', failureKind: 'adapter-error' }
  if (isRoomMemberUnavailable(member)) {
    return { ok: false, accepted: false, error: `@${member.name} 正忙或已断开连接`, failureKind: 'busy-offline' }
  }
  const existingPause = useRooms.getState().roundLimitPauses[roomId]
  if (existingPause && (item.roomRoundBudget === undefined || item.roomRoundBudget > 0)) {
    pauseRoomOutboxForRoundLimit(roomId)
    setError(roomId, formatRoundLimitError(roomId, existingPause.limit, existingPause.pending))
    return { ok: false, accepted: false, error: 'Room round limit reached', failureKind: 'adapter-error' }
  }
  const byId = new Map(room.messages.map((m) => [m.id, m]))
  const baseTrigger = (item.roomTriggerId ? byId.get(item.roomTriggerId) : undefined) ?? room.messages.at(-1)
  const trigger = baseTrigger && item.text.trim() && item.text.trim() !== baseTrigger.text
    ? { ...baseTrigger, text: item.text.trim() }
    : baseTrigger ?? { id: item.id, author: 'User', text: item.text, createdAt: Date.now() }
  const handoff = item.roomHandoffId ? byId.get(item.roomHandoffId) : undefined
  const budget = item.roomRoundBudget ?? room.limit
  if (existingPause || budget <= 0) {
    const merged = mergeRoundLimitPause(roomId, {
      limit: room.limit,
      pending: [{ botId: member.botId, triggerId: trigger.id, ...(handoff ? { handoffId: handoff.id } : {}) }]
    })
    pauseRoomOutboxForRoundLimit(roomId)
    setError(roomId, formatRoundLimitError(roomId, room.limit, merged.pending))
    return { ok: false, accepted: false, error: 'Room round limit reached', failureKind: 'adapter-error' }
  }
  const run = createRoomRun(roomId, roomSlackDestination(room))
  let settled: DeliverOutcome | undefined
  await runRoomLoop(roomId, run, [{ member, trigger, ...(handoff ? { handoff } : {}) }], {
    limitOverride: budget,
    roundLimitLabel: room.limit,
    trackedBotId: member.botId,
    ...(hooks?.onAccepted ? { onTurnAccepted: hooks.onAccepted } : {}),
    onTurnSettled: (outcome) => {
      settled = outcome
    }
  })
  if (useRooms.getState().roundLimitPauses[roomId]) {
    pauseRoomOutboxForRoundLimit(roomId)
  }
  if (settled) return settled
  return { ok: false, accepted: false, failureKind: 'stopped' }
}

export async function submitBrief(
  id: string,
  input: string,
  { author = 'User', messageId = createId('post'), references = [], slackDestination, timeouts, scheduleId, onAccepted, routingMode }: {
    author?: string
    messageId?: string
    references?: RoomReference[]
    slackDestination?: SlackDestination
    timeouts?: RoomRunTimeouts
    scheduleId?: string
    onAccepted?: () => void
    routingMode?: TeamRoutingMode
  } = {}
) {
  reconcileRooms(id)
  const room = roomById(id)
  const text = input.trim() || (references.length ? '请查看随附资料。' : '')
  if (!room || !text) return
  stopRoom(id)
  void useOutboxStore.getState().clearRoom(id).catch(() => undefined)
  setError(id)
  const destination = slackDestination ?? roomSlackDestination(room)
  const run = createRoomRun(id, destination)
  const signal = run.controller.signal
  const message: RoomMessage = {
    id: messageId, author, text, createdAt: Date.now(),
    ...(references.length ? { references } : {}),
    ...(scheduleId ? { scheduleId } : {})
  }
  try {
    update(id, (r) => {
      const isFirstHuman =
        isHumanRoomMessage(message) &&
        !r.messages.some((m) => !m.notice && isHumanRoomMessage(m))
      const derivedTitle =
        isFirstHuman && isGenericRoomTitle(r.title, r.members)
          ? deriveRoomTitleFromPrompt(input, 48, r.members)
          : ''
      return advanceRoomMemory({
        ...r,
        ...(derivedTitle ? { title: derivedTitle } : {}),
        brief: text,
        finalId: undefined,
        messages: [...r.messages, message]
      })
    })
    if (room.members.length === 0) {
      setError(id, '群聊没有可对话的成员')
      return
    }
    if (room.mode === 'team' && !room.coordinatorId) {
      await runTeamModeBrief(id, run, roomById(id) ?? room, message, text, timeouts, onAccepted, routingMode)
      return
    }
    const coordinator = room.members.find((m) => m.botId === room.coordinatorId)
    const initial = coordinator ? [coordinator] : mentions(text, room.members)
    if (!initial.length && room.mode === 'auto') {
      const { accounts } = useBotStore.getState()
      const first = room.members.find((member) => {
        const status = adapterRegistry.get(member.platform)?.getStatus(member.accountId)
        return status === 'online' || status === 'attention'
      }) ?? room.members.find((member) => isConnectedStatus(accounts[member.accountId]?.status))
        ?? room.members[0]
      if (first) initial.push(first)
    }
    const queue: QueuedRoomTurn[] = initial.map((member) => ({ member, trigger: message }))
    if (!queue.length && room.mode === 'manual') {
      setError(
        id,
        `当前为「手动 @」模式，请用 @成员名 指定回复的成员（如 @${room.members[0]?.name ?? '成员'}）`
      )
      return
    }
    onAccepted?.()
    await runRoomLoop(id, run, queue, { timeouts })
  } catch (e) {
    if (!signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: undefined },
        activeSpeakers: { ...s.activeSpeakers, [id]: undefined },
        liveReplies: { ...s.liveReplies, [id]: undefined },
        turnProgress: { ...s.turnProgress, [id]: undefined }
      }))
    }
    run.finish()
    void resumeSettledTeam(id)
  }
}
