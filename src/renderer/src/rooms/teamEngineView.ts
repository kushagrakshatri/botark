import { adapterRegistry } from '@adapters/registry'
import { StructuredSettleGate } from '@adapters/turnLifecycle'
import type { IncomingMessage, PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import {
  formatRoomWorkingActivity,
  hasInFlightTools,
  runningToolActivityLabel,
  type TeamAdapterCallbackEvent,
  type TeamCancelTurnCommand,
  type TeamEngineBridge,
  type TeamExecuteTurnCommand,
  type TeamItemStatus,
  type TeamMemberInfo,
  type TeamRoomState
} from '@shared/teamEngine'
import { getBridge } from '@/lib/bridge'
import { useBotStore } from '@/store/botStore'
import { cancelPlatformTurn } from '@/store/platformCancel'
import type { ChatMediaPart, ChatOptionWidget, ChatRichWidget, ChatToolCall } from '@/types'
import {
  cleanRoomReplyText,
  refusesRoomFrame,
  stripFinalPrefix,
  type CollabRoom,
  type RoomBoard,
  type RoomBoardItem,
  type RoomBoardItemStatus,
  type RoomBoardPhase,
  type RoomMember,
  type RoomMessage
} from './model'
import { activeRoomAccounts, roomTurnLockKey } from './roomLocks'
import { requestedTool } from './toolRequests'

let testBridgeOverride: TeamEngineBridge | null = null

export function setTeamBridgeOverrideForTests(bridge: TeamEngineBridge | null): void {
  testBridgeOverride = bridge
}

export function getTeamBridge(): TeamEngineBridge | undefined {
  if (testBridgeOverride) return testBridgeOverride
  return getBridge()?.team
}

function isAccountBusyInStore(accountId: string): boolean {
  const state = useBotStore.getState()
  if (state.activity[accountId]?.busy) return true
  return state.bots.some((b) => b.activeAccountId === accountId && state.typing[b.id])
}

export function isTeamMemberAvailableInRenderer(member: Pick<RoomMember, 'accountId' | 'agentId' | 'platform'>): boolean {
  const lockKey = roomTurnLockKey(member)
  if (activeRoomAccounts.has(lockKey) || isAccountBusyInStore(member.accountId)) return false
  const state = useBotStore.getState()
  const account = state.accounts[member.accountId]
  if (account?.pending) return false
  const adapter = adapterRegistry.get(member.platform)
  const adapterStatus = adapter?.getStatus(member.accountId)
  if (
    adapterStatus === 'busy' ||
    account?.status === 'busy' ||
    adapter?.getTurnState?.(member.accountId) === 'working'
  ) {
    return false
  }
  const adapterOffline = !adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error'
  const storeOffline = !account || account.status === 'offline' || account.status === 'error'
  return !(adapterOffline && storeOffline)
}

/** Why each account counts as unavailable (trace only; matrix diagnosis of "offline or unavailable"). */
export function collectUnavailableMemberDiag(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  const state = useBotStore.getState()
  for (const key of activeRoomAccounts) (out[key] ??= []).push('room_lock')
  for (const [accountId, account] of Object.entries(state.accounts)) {
    const adapter = adapterRegistry.get(account.platformId)
    const adapterStatus = adapter?.getStatus(accountId)
    const why: string[] = []
    if (account.pending) why.push('pending')
    if (account.status === 'busy') why.push('status_busy')
    if (adapterStatus === 'busy') why.push('adapter_busy')
    if (adapter?.getTurnState?.(accountId) === 'working') {
      why.push('turn_working')
      const info = (adapter as { debugTurnInfo?: (id: string) => string[] }).debugTurnInfo?.(accountId)
      if (info) why.push(...info)
    }
    if (state.activity[accountId]?.busy) why.push('activity_busy')
    if (state.bots.some((b) => b.activeAccountId === accountId && state.typing[b.id])) why.push('typing')
    if ((account.status === 'offline' || account.status === 'error') &&
      (!adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error')) why.push('offline')
    if (why.length) (out[accountId] ??= []).push(...why)
  }
  return out
}

export function collectUnavailableMemberKeys(): string[] {
  const keys = new Set<string>(activeRoomAccounts)
  const state = useBotStore.getState()
  for (const [accountId, account] of Object.entries(state.accounts)) {
    const adapter = adapterRegistry.get(account.platformId)
    const adapterStatus = adapter?.getStatus(accountId)
    const busy =
      account.pending ||
      account.status === 'busy' ||
      adapterStatus === 'busy' ||
      adapter?.getTurnState?.(accountId) === 'working' ||
      isAccountBusyInStore(accountId)
    const offline =
      (account.status === 'offline' || account.status === 'error') &&
      (!adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error')
    if (busy || offline) {
      keys.add(accountId)
    }
  }
  return [...keys]
}

export function toTeamMemberInfo(members: readonly RoomMember[]): TeamMemberInfo[] {
  return members.map((m) => ({
    botId: m.botId,
    accountId: m.accountId,
    platform: m.platform,
    name: m.name,
    available: isTeamMemberAvailableInRenderer(m),
    ...(m.agentId ? { agentId: m.agentId } : {}),
    ...(m.sessionId ? { sessionId: m.sessionId } : {}),
    ...(m.hermesSessionKey ? { hermesSessionKey: m.hermesSessionKey } : {})
  }))
}

function mapEngineStatusToBoardStatus(status: TeamItemStatus): RoomBoardItemStatus {
  switch (status) {
    case 'pending':
    case 'running':
    case 'background':
    case 'done':
    case 'failed':
    case 'skipped':
      return status
    case 'stuck':
    case 'no_output':
      return 'failed'
  }
}

function mapEnginePhaseToBoardPhase(state: TeamRoomState): RoomBoardPhase {
  if (state.phase === 'done') return 'done'
  return 'executing'
}

/**
 * Pure projection of authoritative main-process TeamRoomState into the UI's RoomBoard view model.
 */
export function projectTeamStateToRoomBoard(state: TeamRoomState): RoomBoard | undefined {
  if (!state.taskId && !state.frozen && state.items.length === 0 && !state.pendingApproval) {
    return undefined
  }
  const items: RoomBoardItem[] = state.items.map((item) => ({
    id: item.id,
    ownerBotId: item.ownerBotId,
    ownerName: item.ownerName,
    summary: item.summary,
    ...(item.activity ? { activity: item.activity } : {}),
    status: mapEngineStatusToBoardStatus(item.status),
    ...(item.artifactUrls[0] ? { artifactUrl: item.artifactUrls[0] } : {}),
    updatedAt: item.updatedAt,
    taskId: item.taskId,
    attemptId: item.attemptId,
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    wave: item.wave,
    startedAt: item.startedAt,
    expiresAt: item.expiresAt,
    ...(item.timedOut || item.status === 'stuck' ? { timedOut: true } : {}),
    ...(item.noOutput || item.status === 'no_output' ? { noOutput: true } : {}),
    lifecycle: item.lifecycle
  }))

  const checkpointReasons: string[] = []
  if (state.frozen) {
    checkpointReasons.push(state.frozenReason || 'Room frozen')
  } else if (state.waitingUserReason) {
    checkpointReasons.push(state.waitingUserReason)
  } else if (state.lastDecision?.validationNotes?.length) {
    checkpointReasons.push(...state.lastDecision.validationNotes)
  }

  const checkpoint =
    state.frozen || state.phase === 'waiting_user' || state.pendingApproval
      ? {
          kind:
            state.phase === 'waiting_user' || state.pendingApproval
              ? ('needs_user' as const)
              : ('checkpoint' as const),
          at: state.updatedAt,
          reasons:
            checkpointReasons.length > 0
              ? checkpointReasons
              : [state.pendingApproval?.summary || 'Waiting for your input']
        }
      : undefined

  return {
    taskId: state.taskId ?? `task_${state.roomId}`,
    brief: state.brief,
    phase: mapEnginePhaseToBoardPhase(state),
    wave: state.wave,
    items,
    decisions: [...state.decisions],
    openQuestions: [...state.openQuestions],
    claims: state.leases.map((l) => ({
      key: l.key,
      label: l.label,
      ownerBotId: l.ownerBotId,
      ownerName: l.ownerName,
      claimedAt: l.acquiredAt
    })),
    ...(checkpoint ? { checkpoint } : {}),
    ...(state.pendingApproval
      ? {
          pendingApproval: {
            id: state.pendingApproval.id,
            taskId: state.pendingApproval.taskId,
            ownerBotId: state.pendingApproval.ownerBotId,
            ownerName: state.pendingApproval.ownerName,
            summary: state.pendingApproval.summary,
            ...(state.pendingApproval.actionLabel
              ? { actionLabel: state.pendingApproval.actionLabel }
              : {}),
            ...(state.pendingApproval.options?.length
              ? { options: [...state.pendingApproval.options] }
              : {}),
            createdAt: state.pendingApproval.createdAt
          }
        }
      : {}),
    ...(state.lastDispatch
      ? {
          lastDispatch: {
            wave: state.lastDispatch.wave,
            at: state.lastDispatch.at,
            dispatched: state.lastDispatch.dispatched.map((d) => ({ botId: d.botId, name: d.name })),
            skipped: state.lastDispatch.skipped.map((s) => ({
              botId: s.botId,
              name: s.name,
              reason: s.reason
            }))
          }
        }
      : {}),
    ...(state.frozen ? { frozen: true, frozenReason: state.frozenReason } : {}),
    epoch: state.epoch,
    ...(state.lastDecision?.decision.flag ? { conductorFlag: state.lastDecision.decision.flag } : {}),
    ...(state.lastDecision?.fallbackUsed ? { conductorFallback: true } : {}),
    updatedAt: state.updatedAt
  }
}

export function projectTeamStateToRoomMessages(
  existing: readonly RoomMessage[],
  state: TeamRoomState
): RoomMessage[] {
  const byId = new Map<string, RoomMessage>()
  for (const msg of existing) {
    byId.set(msg.id, msg)
  }
  const memberById = new Map(state.members.map((m) => [m.botId, m]))
  for (const em of state.messages) {
    const member = em.authorBotId ? memberById.get(em.authorBotId) : undefined
    const hasRich = Boolean(em.media?.length || em.widgets?.length || em.richWidgets?.length)
    const mediaSource =
      member && (hasRich || (member.platform === 'grok' && /grok(?:att|store|doc):\/\//i.test(em.text)))
        ? {
            accountId: member.accountId,
            platform: member.platform as PlatformId,
            ...(member.agentId ? { agentId: member.agentId } : {}),
            ...(member.sessionId ? { sessionId: member.sessionId } : {})
          }
        : undefined
    const mapped: RoomMessage = {
      id: em.id,
      author: em.author,
      text: em.text,
      createdAt: em.createdAt,
      ...(em.authorBotId ? { authorBotId: em.authorBotId } : {}),
      ...(em.notice ? { notice: true } : {}),
      ...(em.references?.length ? { references: em.references } : {}),
      ...(em.media?.length ? { media: em.media as ChatMediaPart[] } : {}),
      ...(mediaSource ? { mediaSource } : {}),
      ...(em.widgets?.length ? { widgets: em.widgets as ChatOptionWidget[] } : {}),
      ...(em.richWidgets?.length ? { richWidgets: em.richWidgets as ChatRichWidget[] } : {}),
      ...(em.tools?.length ? { tools: em.tools as ChatToolCall[] } : {})
    }
    byId.set(em.id, mapped)
  }
  return [...byId.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
}

export function applyTeamEngineStateToCollabRoom(
  room: CollabRoom,
  state: TeamRoomState
): CollabRoom {
  const board = projectTeamStateToRoomBoard(state)
  const messages = projectTeamStateToRoomMessages(room.messages, state)
  const members = room.members.map((m) => {
    const synced = state.members.find((sm) => sm.botId === m.botId)
    return synced?.sessionId && synced.sessionId !== m.sessionId
      ? { ...m, sessionId: synced.sessionId }
      : m
  })
  const lastBotMsg =
    state.phase === 'done'
      ? [...messages].reverse().find((m) => Boolean(m.authorBotId) && !m.notice)
      : undefined
  return {
    ...room,
    brief: state.brief || room.brief,
    members,
    messages,
    ...(board ? { board } : {}),
    finalId: state.phase === 'done' ? lastBotMsg?.id ?? room.finalId : undefined
  }
}

export function hasInFlightTeamBoardItems(board: RoomBoard | undefined): boolean {
  if (!board || board.frozen || board.phase === 'done') return false
  return board.items.some((item) => item.status === 'running' || item.status === 'background')
}

export function effectiveRoomActiveSpeakers(
  room: Pick<CollabRoom, 'mode' | 'coordinatorId' | 'board'>,
  speaker: string | undefined,
  activeSpeakers: readonly string[] | undefined
): { speaker: string | undefined; activeSpeakers: readonly string[] | undefined } {
  if (room.mode === 'team' && !room.coordinatorId && room.board && !hasInFlightTeamBoardItems(room.board)) {
    return { speaker: undefined, activeSpeakers: undefined }
  }
  return { speaker, activeSpeakers }
}

export function activeSpeakersFromTeamState(state: TeamRoomState): string[] {
  if (state.frozen || state.phase === 'done') return []
  const names = state.items
    .filter(
      (item) =>
        item.epoch === state.epoch &&
        (item.status === 'running' || item.status === 'background')
    )
    .map((item) => item.ownerName)
  return [...new Set(names)]
}

/**
 * Extracts structured activity entries for currently working team members
 * (e.g. [{ name: 'Hark', activity: 'using browser' }]).
 */
export function activeSpeakerActivitiesFromTeamState(
  state: TeamRoomState
): Array<{ botId: string; name: string; activity?: string }> {
  if (state.frozen) return []
  const byBot = new Map<string, { botId: string; name: string; activity?: string }>()
  for (const item of state.items) {
    if (item.epoch !== state.epoch) continue
    if (item.status !== 'running' && item.status !== 'background') continue
    const prev = byBot.get(item.ownerBotId)
    const activity = item.activity?.trim() || prev?.activity
    byBot.set(item.ownerBotId, {
      botId: item.ownerBotId,
      name: item.ownerName,
      ...(activity ? { activity } : {})
    })
  }
  return [...byBot.values()]
}

/**
 * Formats what currently working room members are doing from structured activity
 * (board item `activity` or bot store `activity`), e.g. "Hark · using browser, Grok · searching".
 * Never reads message text.
 */
export function formatCollabRoomWorkingActivity(
  room: Pick<CollabRoom, 'board' | 'members'>,
  activeSpeakerNames?: readonly string[],
  accountActivities?: Readonly<Record<string, { busy?: boolean; text?: string | null; code?: string } | null | undefined>>
): string | undefined {
  const entries: Array<{ name: string; activity?: string }> = []
  const seenNames = new Set<string>()
  const memberByBotId = new Map(room.members.map((m) => [m.botId, m]))
  const memberByName = new Map(room.members.map((m) => [m.name, m]))

  const lookupStoreActivity = (accountId?: string): string | undefined => {
    if (!accountId || !accountActivities) return undefined
    const act = accountActivities[accountId]
    if (!act?.busy) return undefined
    const label = act.text?.trim() || (act.code && act.code !== 'idle' ? act.code.trim() : '')
    return label || undefined
  }

  for (const item of room.board?.items ?? []) {
    if (item.status !== 'running' && item.status !== 'background') continue
    const member = memberByBotId.get(item.ownerBotId)
    const activity = item.activity?.trim() || lookupStoreActivity(member?.accountId)
    if (!activity || seenNames.has(item.ownerName)) continue
    seenNames.add(item.ownerName)
    entries.push({ name: item.ownerName, activity })
  }

  for (const name of activeSpeakerNames ?? []) {
    if (seenNames.has(name)) continue
    const member = memberByName.get(name)
    const activity = lookupStoreActivity(member?.accountId)
    if (!activity) continue
    seenNames.add(name)
    entries.push({ name, activity })
  }

  return formatRoomWorkingActivity(entries)
}

interface ActiveTurnEntry {
  cmd: TeamExecuteTurnCommand
  conversationId: string
  sessionId?: string
}

interface PersistedSessionEntry {
  roomId: string
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  botName: string
  accountId: string
  sessionId: string
}

const activeControllers = new Map<string, AbortController>()
const activeTurnMeta = new Map<string, ActiveTurnEntry>()
/** Tracks turns that returned interim/noReply and are awaiting a late adapter completion. */
const awaitingLateTurns = new Map<string, ActiveTurnEntry>()
/**
 * Persisted team room sessions hydrated from main-process TeamRoomState.
 * Allows late replies arriving AFTER a renderer reload/crash to be correlated back to their
 * team room (as stale notes) and NEVER leak into the bot's 1-1 DM.
 */
const knownTeamSessions = new Map<string, PersistedSessionEntry>()

function sessionLookupKey(accountId: string, sessionId: string): string {
  return `${accountId}::${sessionId}`
}

/**
 * Indexes all sessionIds owned by a TeamRoomState so late replies after reload can
 * always be recognized as belonging to that team room (never routed into 1-1 DM).
 */
export function registerKnownTeamSessions(state: TeamRoomState): void {
  const memberById = new Map(state.members.map((m) => [m.botId, m]))
  // Index latest item per (accountId, sessionId) first
  for (const item of state.items) {
    const member = memberById.get(item.ownerBotId)
    const sessionId = item.sessionId || member?.sessionId
    if (!member || !sessionId) continue
    knownTeamSessions.set(sessionLookupKey(member.accountId, sessionId), {
      roomId: state.roomId,
      taskId: item.taskId,
      epoch: item.epoch,
      attemptId: item.attemptId,
      botId: item.ownerBotId,
      botName: item.ownerName,
      accountId: member.accountId,
      sessionId
    })
  }
  // Also index member sessionIds even when items were cleared on a new task
  for (const member of state.members) {
    if (!member.sessionId) continue
    const key = sessionLookupKey(member.accountId, member.sessionId)
    if (knownTeamSessions.has(key)) continue
    knownTeamSessions.set(key, {
      roomId: state.roomId,
      taskId: state.taskId ?? `task_${state.roomId}`,
      epoch: Math.max(0, state.epoch - 1),
      attemptId: state.knownAttemptIds[state.knownAttemptIds.length - 1] ?? `session_${member.botId}`,
      botId: member.botId,
      botName: member.name,
      accountId: member.accountId,
      sessionId: member.sessionId
    })
  }
}

export function clearKnownTeamSessionsForRoom(roomId: string): void {
  for (const [key, entry] of knownTeamSessions.entries()) {
    if (entry.roomId === roomId) knownTeamSessions.delete(key)
  }
}

export function cancelRendererTeamTurn(cmd: TeamCancelTurnCommand): void {
  const controller = activeControllers.get(cmd.attemptId)
  activeControllers.delete(cmd.attemptId)
  activeTurnMeta.delete(cmd.attemptId)
  awaitingLateTurns.delete(cmd.attemptId)
  controller?.abort()
  const bot = useBotStore.getState().bots.find((b) => b.id === cmd.member.botId)
  if (bot && cmd.member.platform !== 'gemini') {
    void cancelPlatformTurn({
      ...bot,
      activeAccountId: cmd.member.accountId,
      activeSessionId: cmd.member.sessionId,
      selectedAgentId: cmd.member.agentId
    }).catch(() => undefined)
  }
}

/**
 * Forwards heartbeats for BOTH currently executing turns (`activeTurnMeta`) and
 * turns awaiting late completions (`awaitingLateTurns`), so long healthy turns
 * (e.g. Grok streaming/tool activity) are never reaped at 5 min.
 */
export function forwardTeamHeartbeat(
  accountId: string,
  sessionId: string | undefined,
  activityLabel?: string
): void {
  const bridge = getTeamBridge()
  if (!bridge || !accountId) return
  const seenAttempts = new Set<string>()
  const candidates = [...activeTurnMeta.values(), ...awaitingLateTurns.values()]
  for (const entry of candidates) {
    if (seenAttempts.has(entry.cmd.attemptId)) continue
    if (entry.cmd.member.accountId !== accountId) continue
    if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue
    seenAttempts.add(entry.cmd.attemptId)
    bridge.reportAdapterEvent({
      type: 'heartbeat',
      roomId: entry.cmd.roomId,
      taskId: entry.cmd.taskId,
      epoch: entry.cmd.epoch,
      attemptId: entry.cmd.attemptId,
      botId: entry.cmd.member.botId,
      ...(activityLabel ? { activityLabel } : {})
    })
  }
}

/**
 * Forwards a late adapter message for an in-flight team turn (or a persisted team session
 * after renderer reload) using ONLY authoritative `turnLifecycle` ('interim' | 'completed' | undefined -> 'unknown').
 * Returns `true` when the message belongs to a team room so `adapterBridge` never leaks it into 1-1 DM.
 */
export function forwardLateTeamAdapterMessage(params: {
  accountId: string
  sessionId?: string
  conversationId?: string
  messageId: string
  text: string
  turnLifecycle?: 'interim' | 'completed'
  media?: unknown[]
  widgets?: unknown[]
  richWidgets?: unknown[]
  tools?: unknown[]
}): boolean {
  const bridge = getTeamBridge()
  const cleanedText = cleanRoomReplyText(params.text)

  // If an active executeRendererTeamTurn owns this turn, it is already subscribed to the
  // adapter and will report interim/completed once the turn settles. Swallow here so
  // adapterBridge neither leaks it to 1-1 DM nor double-reports completion via knownTeamSessions.
  for (const entry of activeTurnMeta.values()) {
    if (entry.cmd.member.accountId !== params.accountId) continue
    const convMatch = Boolean(params.conversationId && entry.conversationId === params.conversationId)
    const sessMatch = Boolean(params.sessionId && entry.sessionId && entry.sessionId === params.sessionId)
    if (convMatch || sessMatch) {
      return true
    }
  }

  const matches: Array<{ attemptId: string; cmd: TeamExecuteTurnCommand; sessionId?: string }> = []
  for (const [attemptId, entry] of awaitingLateTurns.entries()) {
    if (entry.cmd.member.accountId !== params.accountId) continue
    const convMatch = Boolean(params.conversationId && entry.conversationId === params.conversationId)
    const sessMatch = Boolean(params.sessionId && entry.sessionId && entry.sessionId === params.sessionId)
    if (convMatch || sessMatch) {
      matches.push({ attemptId, cmd: entry.cmd, sessionId: params.sessionId || entry.sessionId })
    }
  }
  if (matches.length === 1 && bridge) {
    const match = matches[0]!

    if (hasInFlightTools(params.tools)) {
      const activityLabel = runningToolActivityLabel(params.tools)
      bridge.reportAdapterEvent({
        type: 'heartbeat',
        roomId: match.cmd.roomId,
        taskId: match.cmd.taskId,
        epoch: match.cmd.epoch,
        attemptId: match.cmd.attemptId,
        botId: match.cmd.member.botId,
        ...(activityLabel ? { activityLabel } : {})
      })
      if (cleanedText) {
        bridge.reportAdapterEvent({
          type: 'interim',
          roomId: match.cmd.roomId,
          taskId: match.cmd.taskId,
          epoch: match.cmd.epoch,
          attemptId: match.cmd.attemptId,
          botId: match.cmd.member.botId,
          botName: match.cmd.member.name,
          messageId: params.messageId,
          text: cleanedText,
          lifecycle: 'interim',
          ...(match.sessionId ? { sessionId: match.sessionId } : {})
        })
      }
      return true
    }

    if (params.turnLifecycle === 'completed') {
      awaitingLateTurns.delete(match.attemptId)
      bridge.reportAdapterEvent({
        type: 'completed',
        roomId: match.cmd.roomId,
        taskId: match.cmd.taskId,
        epoch: match.cmd.epoch,
        attemptId: match.cmd.attemptId,
        botId: match.cmd.member.botId,
        botName: match.cmd.member.name,
        messageId: params.messageId,
        text: cleanedText,
        lifecycle: 'completed',
        ...(match.sessionId ? { sessionId: match.sessionId } : {}),
        ...(params.media?.length ? { media: params.media } : {}),
        ...(params.widgets?.length ? { widgets: params.widgets } : {}),
        ...(params.richWidgets?.length ? { richWidgets: params.richWidgets } : {}),
        ...(params.tools?.length ? { tools: params.tools } : {})
      })
      return true
    }

    bridge.reportAdapterEvent({
      type: 'interim',
      roomId: match.cmd.roomId,
      taskId: match.cmd.taskId,
      epoch: match.cmd.epoch,
      attemptId: match.cmd.attemptId,
      botId: match.cmd.member.botId,
      botName: match.cmd.member.name,
      messageId: params.messageId,
      text: cleanedText,
      lifecycle: params.turnLifecycle === 'interim' ? 'interim' : 'unknown',
      ...(match.sessionId ? { sessionId: match.sessionId } : {})
    })
    return true
  }

  // Fallback after renderer reload/crash: match against persisted team room sessions so late replies
  // are routed to their team room (as stale notes) and NEVER leak into the bot's 1-1 DM.
  if (params.sessionId) {
    const persisted = knownTeamSessions.get(sessionLookupKey(params.accountId, params.sessionId))
    if (persisted) {
      if (bridge) {
        if (hasInFlightTools(params.tools)) {
          const activityLabel = runningToolActivityLabel(params.tools)
          bridge.reportAdapterEvent({
            type: 'heartbeat',
            roomId: persisted.roomId,
            taskId: persisted.taskId,
            epoch: persisted.epoch,
            attemptId: persisted.attemptId,
            botId: persisted.botId,
            ...(activityLabel ? { activityLabel } : {})
          })
          return true
        }
        if (params.turnLifecycle === 'interim') {
          bridge.reportAdapterEvent({
            type: 'interim',
            roomId: persisted.roomId,
            taskId: persisted.taskId,
            epoch: persisted.epoch,
            attemptId: persisted.attemptId,
            botId: persisted.botId,
            botName: persisted.botName,
            messageId: params.messageId,
            text: cleanedText,
            lifecycle: 'interim',
            sessionId: params.sessionId
          })
        } else {
          bridge.reportAdapterEvent({
            type: 'completed',
            roomId: persisted.roomId,
            taskId: persisted.taskId,
            epoch: persisted.epoch,
            attemptId: persisted.attemptId,
            botId: persisted.botId,
            botName: persisted.botName,
            messageId: params.messageId,
            text: cleanedText,
            lifecycle: params.turnLifecycle === 'completed' ? 'completed' : 'unknown',
            sessionId: params.sessionId,
            ...(params.media?.length ? { media: params.media } : {}),
            ...(params.widgets?.length ? { widgets: params.widgets } : {}),
            ...(params.richWidgets?.length ? { richWidgets: params.richWidgets } : {}),
            ...(params.tools?.length ? { tools: params.tools } : {})
          })
        }
      }
      return true
    }
  }

  // Never let an orphaned `team-turn-*` conversation leak into the bot's 1-1 DM
  if (params.conversationId?.startsWith('team-turn-')) {
    return true
  }

  return false
}

export function clearTeamViewRuntimeForTests(): void {
  for (const c of activeControllers.values()) c.abort()
  activeControllers.clear()
  activeTurnMeta.clear()
  awaitingLateTurns.clear()
  knownTeamSessions.clear()
}

type BubbleEntry = Pick<
  IncomingMessage,
  'text' | 'media' | 'richWidgets' | 'widgets' | 'tools' | 'agentId' | 'sessionId' | 'turnLifecycle'
>

function hasBubbleContent(m: Pick<BubbleEntry, 'text' | 'media' | 'richWidgets' | 'widgets'>): boolean {
  return Boolean(m.text.trim() || m.media?.length || m.richWidgets?.length || m.widgets?.length)
}

function mergeTurnBubbles(entries: Iterable<BubbleEntry>) {
  const list = [...entries]
  const text = list
    .filter((m) => m.text.trim())
    .map((m) => cleanRoomReplyText(m.text))
    .filter((b) => b !== '')
    .join('\n\n')

  const media = [
    ...new Map(list.flatMap((m) => (m.media ?? []).map((p) => [p.path, p] as const))).values()
  ]
  const richWidgetsByKey = new Map<string, ChatRichWidget>()
  const widgetsByKey = new Map<string, ChatOptionWidget>()
  const toolsByKey = new Map<string, ChatToolCall>()
  let richIdx = 0
  let optIdx = 0
  let toolIdx = 0
  for (const m of list) {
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
  return {
    text,
    media,
    richWidgets: [...richWidgetsByKey.values()],
    widgets: [...widgetsByKey.values()],
    tools: [...toolsByKey.values()]
  }
}

async function openTeamWorkspacePortal(scope: string): Promise<string> {
  const bridge = getBridge()?.workspacePortal
  if (!bridge) return ''
  try {
    const state = await bridge.manage({ op: 'open', scope })
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function' &&
      typeof CustomEvent === 'function'
    ) {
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

const MAX_TEAM_TOOL_HOPS = 4

/**
 * Executes a single adapter turn dispatched by the main-process TeamEngine.
 * Uses ONLY authoritative adapter lifecycle signals (`turnLifecycle`: 'interim' | 'completed' | undefined -> 'unknown').
 * Restores full feature parity with `memberReply`:
 * - Hark per-room conversation creation (NEVER falls through to mainConversation)
 * - Muse startSession
 * - Hermes hermesSessionKey isolation
 * - Multi-bubble accumulation with cleanRoomReplyText & rich payload deduplication
 * - Workspace [TOOL] and portal support
 * - activeRoomAccounts lock & adapter.connect()
 * - Grok / Muse live event streaming & heartbeats during active turns
 */
export async function executeRendererTeamTurn(
  cmd: TeamExecuteTurnCommand,
  reportEvent: (event: TeamAdapterCallbackEvent) => void,
  onLiveReply?: (roomId: string, reply: RoomMessage | undefined) => void,
  opts?: {
    roomTitle?: string
    onSessionAllocated?: (roomId: string, botId: string, sessionId: string) => void
  }
): Promise<void> {
  const adapter = adapterRegistry.get(cmd.member.platform as PlatformId)
  if (!adapter) {
    reportEvent({
      type: 'failed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      error: `Adapter unavailable for ${cmd.member.platform}`,
      reason: 'unavailable'
    })
    return
  }

  const lockKey = roomTurnLockKey(cmd.member)
  if (activeRoomAccounts.has(lockKey)) {
    reportEvent({
      type: 'failed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      error: `@${cmd.member.name} is busy with another active turn`,
      reason: 'unavailable'
    })
    return
  }

  const controller = new AbortController()
  activeControllers.set(cmd.attemptId, controller)
  const { signal } = controller
  const conversationId = `team-turn-${cmd.attemptId}`
  let sessionId = cmd.member.sessionId
  const hermesSessionKey =
    cmd.member.platform === 'hermes'
      ? cmd.member.hermesSessionKey || `${cmd.roomId}-${cmd.member.botId}`
      : undefined

  // Check adapter status and attempt adapter.connect() when disconnected / stale-busy
  let status = adapter.getStatus(cmd.member.accountId)
  if (status !== 'online' && status !== 'attention') {
    const staleBusy =
      status === 'busy' && !activeRoomAccounts.has(lockKey) && !isAccountBusyInStore(cmd.member.accountId)
    if ((status !== 'busy' || staleBusy) && typeof adapter.connect === 'function') {
      try {
        const next = await adapter.connect(cmd.member.accountId)
        if (signal.aborted) {
          activeControllers.delete(cmd.attemptId)
          return
        }
        status = next
        if (next === 'online' || next === 'attention') {
          useBotStore.getState().setAccountStatus?.(cmd.member.accountId, next)
        }
      } catch {
        /* fall through to unavailable check */
      }
    }
  }
  if ((status !== 'online' && status !== 'attention') || activeRoomAccounts.has(lockKey)) {
    activeControllers.delete(cmd.attemptId)
    reportEvent({
      type: 'failed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      error: `@${cmd.member.name} is offline or busy`,
      reason: 'unavailable'
    })
    return
  }

  activeRoomAccounts.add(lockKey)
  const activeEntry: ActiveTurnEntry = { cmd, conversationId, sessionId }
  activeTurnMeta.set(cmd.attemptId, activeEntry)

  const syncSessionId = (nextSessionId: string | undefined) => {
    if (!nextSessionId || nextSessionId === sessionId) return
    sessionId = nextSessionId
    activeEntry.sessionId = nextSessionId
    knownTeamSessions.set(sessionLookupKey(cmd.member.accountId, nextSessionId), {
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      accountId: cmd.member.accountId,
      sessionId: nextSessionId
    })
    opts?.onSessionAllocated?.(cmd.roomId, cmd.member.botId, nextSessionId)
  }

  const replies = new Map<string, IncomingMessage>()
  const live = new Map<string, BubbleEntry>()
  let sawCompletedSignal = false
  let sawInterimSignal = false
  let lastMessageId: string | undefined
  let isTypingActive = false
  let isActivityBusy = false
  let isTurnStateWorking = false
  let settleGate: StructuredSettleGate | undefined

  const syncSettleGenerating = () => {
    settleGate?.setGenerating(isTypingActive || isActivityBusy || isTurnStateWorking)
  }

  const publishLivePreview = () => {
    if (!onLiveReply) return
    const merged = mergeTurnBubbles(live.values())
    if (!merged.text && !merged.media.length && !merged.richWidgets.length && !merged.widgets.length) {
      onLiveReply(cmd.roomId, undefined)
      return
    }
    onLiveReply(cmd.roomId, {
      id: lastMessageId || `live_${cmd.attemptId}`,
      author: cmd.member.name,
      authorBotId: cmd.member.botId,
      text: merged.text,
      ...(merged.media.length ? { media: merged.media } : {}),
      ...(merged.richWidgets.length ? { richWidgets: merged.richWidgets } : {}),
      ...(merged.widgets.length ? { widgets: merged.widgets } : {}),
      ...(merged.tools.length ? { tools: merged.tools } : {}),
      createdAt: Date.now()
    })
  }

  const unsubAdapter = adapter.subscribe((event) => {
    if (signal.aborted) return
    if (event.type === 'typing' && event.accountId === cmd.member.accountId) {
      const matches =
        event.conversationId === conversationId ||
        Boolean(sessionId && event.sessionId && event.sessionId === sessionId)
      if (!matches) return
      isTypingActive = event.isTyping
      syncSettleGenerating()
      if (event.isTyping) {
        settleGate?.noteActivity()
      }
      return
    }
    if (event.type === 'turn_state' && event.accountId === cmd.member.accountId) {
      const matches =
        !event.conversationId ||
        event.conversationId === conversationId ||
        Boolean(sessionId && event.sessionId && event.sessionId === sessionId)
      if (!matches) return
      if (event.sessionId && !sessionId) syncSessionId(event.sessionId)
      if (event.state === 'working') {
        isTurnStateWorking = true
        syncSettleGenerating()
        settleGate?.noteActivity()
        reportEvent({
          type: 'heartbeat',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          ...(event.activity ? { activityLabel: event.activity } : {})
        })
      } else if (event.state === 'failed') {
        isTurnStateWorking = false
        settleGate?.fail()
      } else {
        isTurnStateWorking = false
        syncSettleGenerating()
      }
      return
    }
    if (event.type === 'activity' && event.accountId === cmd.member.accountId) {
      if (event.sessionId && !sessionId) syncSessionId(event.sessionId)
      isActivityBusy = event.activity.busy
      syncSettleGenerating()
      if (event.activity.busy) {
        settleGate?.noteActivity()
        reportEvent({
          type: 'heartbeat',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          activityLabel: event.activity.text || event.activity.code || undefined
        })
      }
      return
    }
    if (event.type === 'message_delta' && event.accountId === cmd.member.accountId) {
      const matches =
        event.conversationId === conversationId ||
        Boolean(sessionId && event.sessionId && event.sessionId === sessionId)
      if (!matches) return
      if (event.sessionId && !sessionId) syncSessionId(event.sessionId)
      lastMessageId = event.messageId
      settleGate?.setToolsRunning(hasInFlightTools(event.tools))
      settleGate?.noteActivity()
      const deltaActivity = runningToolActivityLabel(event.tools)
      reportEvent({
        type: 'heartbeat',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        ...(deltaActivity ? { activityLabel: deltaActivity } : {})
      })
      const deltaText = stripFinalPrefix(event.text || '')
      if (deltaText.trim() || event.media?.length || event.richWidgets?.length || event.widgets?.length || event.tools?.length) {
        live.set(event.messageId, {
          text: deltaText,
          media: event.media,
          richWidgets: event.richWidgets,
          widgets: event.widgets,
          tools: event.tools,
          sessionId: event.sessionId
        })
      } else {
        live.delete(event.messageId)
      }
      publishLivePreview()
      return
    }
    if (event.type === 'message' && event.message.accountId === cmd.member.accountId) {
      const msg = event.message
      const matches =
        msg.conversationId === conversationId ||
        Boolean(sessionId && msg.sessionId && msg.sessionId === sessionId)
      if (!matches) return
      if (msg.sessionId && !sessionId) syncSessionId(msg.sessionId)
      lastMessageId = msg.id

      if (hasInFlightTools(msg.tools)) {
        sawInterimSignal = true
        settleGate?.setToolsRunning(true)
        settleGate?.noteActivity()
        const activityLabel = runningToolActivityLabel(msg.tools)
        reportEvent({
          type: 'heartbeat',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          ...(activityLabel ? { activityLabel } : {})
        })
        const cleaned = cleanRoomReplyText(msg.text)
        if (cleaned) {
          reportEvent({
            type: 'interim',
            roomId: cmd.roomId,
            taskId: cmd.taskId,
            epoch: cmd.epoch,
            attemptId: cmd.attemptId,
            botId: cmd.member.botId,
            botName: cmd.member.name,
            messageId: msg.id,
            text: cleaned,
            lifecycle: 'interim',
            ...(sessionId ? { sessionId } : {})
          })
        }
      } else if (msg.turnLifecycle === 'interim') {
        sawInterimSignal = true
        settleGate?.noteActivity()
        reportEvent({
          type: 'interim',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          messageId: msg.id,
          text: cleanRoomReplyText(msg.text),
          lifecycle: 'interim',
          ...(sessionId ? { sessionId } : {})
        })
      } else {
        settleGate?.setToolsRunning(false)
        settleGate?.noteActivity()
        if (msg.turnLifecycle === 'completed') {
          sawCompletedSignal = true
        }
        // Accumulate EVERY bubble of the turn — never overwrite earlier bubbles!
        if (hasBubbleContent(msg) || msg.tools?.length) {
          replies.set(msg.id, msg)
        }
      }
    }
  })

  // Subscribe to platform main-process stream/activity events (Grok / Muse) for live preview & heartbeats
  const unsubPlatform =
    cmd.member.platform === 'grok'
      ? getBridge()?.grok?.onEvent?.((event) => {
          if (signal.aborted || event.accountId !== cmd.member.accountId) return
          if (event.type === 'activity') {
            if (cmd.member.agentId && event.agentId !== cmd.member.agentId) return
            if (event.sessionId && !sessionId) syncSessionId(event.sessionId)
            if (event.busy) {
              reportEvent({
                type: 'heartbeat',
                roomId: cmd.roomId,
                taskId: cmd.taskId,
                epoch: cmd.epoch,
                attemptId: cmd.attemptId,
                botId: cmd.member.botId,
                activityLabel: event.activityText || event.activityCode || undefined
              })
            }
            return
          }
          if (event.type === 'stream') {
            const matchesConv = event.conversationId === conversationId
            const matchesSess = Boolean(sessionId && event.sessionId && event.sessionId === sessionId)
            if (!matchesConv && !matchesSess) return
            if (cmd.member.agentId && event.agentId !== cmd.member.agentId) return
            if (event.sessionId && !sessionId) syncSessionId(event.sessionId)
            lastMessageId = event.messageId
            const grokStreamActivity = runningToolActivityLabel(event.tools)
            reportEvent({
              type: 'heartbeat',
              roomId: cmd.roomId,
              taskId: cmd.taskId,
              epoch: cmd.epoch,
              attemptId: cmd.attemptId,
              botId: cmd.member.botId,
              ...(grokStreamActivity ? { activityLabel: grokStreamActivity } : {})
            })
            const text = stripFinalPrefix(event.text || '')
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
            } else {
              live.delete(event.messageId)
            }
            publishLivePreview()
          }
        })
      : cmd.member.platform === 'meta-muse'
        ? getBridge()?.muse?.onEvent?.((event) => {
            if (signal.aborted || event.type !== 'stream' || event.accountId !== cmd.member.accountId) return
            const eventSessionId = (event as { sessionId?: string }).sessionId
            const matchesConv = event.conversationId === conversationId
            const matchesSess = Boolean(sessionId && eventSessionId && eventSessionId === sessionId)
            if (!matchesConv && !matchesSess) return
            if (eventSessionId && !sessionId) syncSessionId(eventSessionId)
            lastMessageId = event.messageId
            const museStreamActivity = runningToolActivityLabel(event.tools)
            reportEvent({
              type: 'heartbeat',
              roomId: cmd.roomId,
              taskId: cmd.taskId,
              epoch: cmd.epoch,
              attemptId: cmd.attemptId,
              botId: cmd.member.botId,
              ...(museStreamActivity ? { activityLabel: museStreamActivity } : {})
            })
            const text = stripFinalPrefix(event.text || '')
            if (text.trim() || event.media?.length || event.richWidgets?.length || event.widgets?.length) {
              live.set(event.messageId, {
                text,
                media: event.media,
                richWidgets: event.richWidgets,
                widgets: event.widgets,
                tools: event.tools,
                sessionId: eventSessionId
              })
            } else {
              live.delete(event.messageId)
            }
            publishLivePreview()
          })
        : undefined

  try {
    // Restore Hark per-room conversation creation — NEVER fall through to user's personal Hark mainConversation!
    if (!sessionId && cmd.member.platform === 'hark') {
      const res = await getBridge()?.hark?.rpc({
        accountId: cmd.member.accountId,
        op: 'createConversation',
        title: opts?.roomTitle || cmd.roomTitle || 'Team Room'
      })
      if (signal.aborted) return
      const createdId =
        res && res.ok
          ? (res.data as { conversationId?: string } | undefined)?.conversationId
          : undefined
      if (!res || !res.ok || !createdId) {
        reportEvent({
          type: 'failed',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          error: (res && !res.ok ? res.message : undefined) ?? 'Hark per-room conversation unavailable',
          reason: 'unavailable'
        })
        return
      }
      syncSessionId(createdId)
    } else if (!sessionId && cmd.member.platform === 'meta-muse') {
      try {
        const started = await getBridge()?.muse?.startSession(cmd.member.accountId)
        if (signal.aborted) return
        if (started?.sessionId) syncSessionId(started.sessionId)
      } catch (err) {
        if (signal.aborted) return
        console.warn('[team-view] muse.startSession failed; falling back to chat.stream session allocation', err)
      }
    }

    // Workspace portal (for Hark / refusesRoomFrame) or [TOOL] protocol instructions
    let promptText = cmd.prompt
    if (refusesRoomFrame(cmd.member.platform as PlatformId)) {
      const portal = await openTeamWorkspacePortal(cmd.roomId)
      if (signal.aborted) return
      if (portal) promptText += portal
    } else {
      const hub = getBridge()?.workspace
      const workspace = hub
        ? await hub.manage(cmd.roomId, { op: 'status' }).catch(() => undefined)
        : undefined
      if (signal.aborted) return
      if (workspace?.tools.length) {
        promptText +=
          '\n\nTo request one workspace tool, reply with [TOOL] followed by JSON {"name":"…","args":{…}}. A person approves each call. ' +
          'Use paths relative to the workspace directory and use "." for the workspace root. Available tools: ' +
          JSON.stringify(
            workspace.tools.map((t) => ({ name: t.name, description: t.description, schema: t.inputSchema }))
          )
      }
    }

    let currentPrompt = promptText
    let receipt: Awaited<ReturnType<typeof adapter.sendMessage>> | undefined

    for (let hop = 0; hop <= MAX_TEAM_TOOL_HOPS; hop++) {
      receipt = await adapter.sendMessage({
        conversationId,
        accountId: cmd.member.accountId,
        agentId: cmd.member.agentId,
        sessionId,
        hermesSessionKey,
        text: currentPrompt,
        signal
      })
      if (signal.aborted) return
      if (receipt.sessionId && !sessionId) syncSessionId(receipt.sessionId)

      // Check if the latest reply bubble is an explicit workspace [TOOL] request
      const latestBubble = [...replies.values()].at(-1)
      const latestText = latestBubble ? cleanRoomReplyText(latestBubble.text) : ''
      if (
        hop < MAX_TEAM_TOOL_HOPS &&
        !refusesRoomFrame(cmd.member.platform as PlatformId) &&
        latestBubble &&
        /^\s*\[TOOL\]/i.test(latestText)
      ) {
        const hub = getBridge()?.workspace
        if (hub) {
          replies.delete(latestBubble.id)
          live.clear()
          let toolResultText: string
          try {
            const parsed = requestedTool(latestText)
            if (!parsed) throw new Error('Invalid tool request')
            reportEvent({
              type: 'heartbeat',
              roomId: cmd.roomId,
              taskId: cmd.taskId,
              epoch: cmd.epoch,
              attemptId: cmd.attemptId,
              botId: cmd.member.botId,
              activityLabel: `Tool: ${parsed.name}`
            })
            toolResultText = await hub.run(
              cmd.roomId,
              parsed.name,
              parsed.args,
              opts?.roomTitle || cmd.roomTitle || cmd.roomId,
              { botId: cmd.member.botId, accountId: cmd.member.accountId }
            )
          } catch (toolErr) {
            toolResultText = `Tool request failed: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`
          }
          if (signal.aborted) return
          currentPrompt = `[Tool result]\n${toolResultText}\n\nContinue with your response.`
          continue
        }
      }
      break
    }

    onLiveReply?.(cmd.roomId, undefined)

    let merged = mergeTurnBubbles(replies.values())
    if (hasInFlightTools(merged.tools)) {
      awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
      const activityLabel = runningToolActivityLabel(merged.tools)
      reportEvent({
        type: 'heartbeat',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        ...(activityLabel ? { activityLabel } : {})
      })
      return
    }
    let hasOutput = Boolean(
      merged.text ||
        merged.media.length ||
        merged.richWidgets.length ||
        merged.widgets.length ||
        merged.tools.length
    )

    // Structured settle rule for adapters whose platform gives no explicit terminal signal
    // (e.g. web chat bots like Gemini Web and Today): wait for stream close / generation
    // indicator off + settleWindowMs (default 8 s) with zero new output or activity.
    const completionRule = adapter.completionRule
    if (
      completionRule?.kind === 'settle_window' &&
      !sawCompletedSignal &&
      hasOutput &&
      !receipt?.noReply
    ) {
      settleGate = new StructuredSettleGate(completionRule.settleWindowMs, signal)
      settleGate.start({
        generating:
          isTypingActive ||
          isActivityBusy ||
          isTurnStateWorking ||
          adapter.getTurnState?.(cmd.member.accountId, sessionId) === 'working',
        toolsRunning: hasInFlightTools(merged.tools)
      })
      const settleOutcome = await settleGate.done
      settleGate = undefined
      if (signal.aborted || settleOutcome === 'aborted') return
      if (settleOutcome === 'failed') {
        reportEvent({
          type: 'failed',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          error: `${cmd.member.name} turn failed before settling`,
          reason: 'error'
        })
        return
      }
      merged = mergeTurnBubbles(replies.values())
      if (hasInFlightTools(merged.tools)) {
        awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
        const activityLabel = runningToolActivityLabel(merged.tools)
        reportEvent({
          type: 'heartbeat',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          ...(activityLabel ? { activityLabel } : {})
        })
        return
      }
      hasOutput = Boolean(
        merged.text ||
          merged.media.length ||
          merged.richWidgets.length ||
          merged.widgets.length ||
          merged.tools.length
      )
      reportEvent({
        type: 'completed',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        botName: cmd.member.name,
        messageId: lastMessageId || createId('msg'),
        text: merged.text,
        lifecycle: 'completed',
        ...(sessionId ? { sessionId } : {}),
        ...(merged.media.length ? { media: merged.media } : {}),
        ...(merged.widgets.length ? { widgets: merged.widgets } : {}),
        ...(merged.richWidgets.length ? { richWidgets: merged.richWidgets } : {}),
        ...(merged.tools.length ? { tools: merged.tools } : {})
      })
      return
    }

    if (sawCompletedSignal && hasOutput) {
      reportEvent({
        type: 'completed',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        botName: cmd.member.name,
        messageId: lastMessageId || createId('msg'),
        text: merged.text,
        lifecycle: 'completed',
        ...(sessionId ? { sessionId } : {}),
        ...(merged.media.length ? { media: merged.media } : {}),
        ...(merged.widgets.length ? { widgets: merged.widgets } : {}),
        ...(merged.richWidgets.length ? { richWidgets: merged.richWidgets } : {}),
        ...(merged.tools.length ? { tools: merged.tools } : {})
      })
      return
    }

    if (sawInterimSignal && !sawCompletedSignal && !hasOutput) {
      // Adapter explicitly signaled 'interim' and has not yet emitted 'completed'.
      // Register for late correlated completion or timeout/reaper.
      awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
      return
    }

    if (hasOutput) {
      // Adapter emitted replies with NO turnLifecycle signal.
      // If receipt.noReply is true, keep it in-flight as unknown (rely on timeout + Retry/Skip).
      if (receipt?.noReply) {
        awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
        reportEvent({
          type: 'interim',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          messageId: lastMessageId || createId('interim'),
          text: merged.text,
          lifecycle: 'unknown',
          ...(sessionId ? { sessionId } : {})
        })
        return
      }
      reportEvent({
        type: 'completed',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        botName: cmd.member.name,
        messageId: lastMessageId || createId('msg'),
        text: merged.text,
        lifecycle: sawCompletedSignal ? 'completed' : 'unknown',
        ...(sessionId ? { sessionId } : {}),
        ...(merged.media.length ? { media: merged.media } : {}),
        ...(merged.widgets.length ? { widgets: merged.widgets } : {}),
        ...(merged.richWidgets.length ? { richWidgets: merged.richWidgets } : {}),
        ...(merged.tools.length ? { tools: merged.tools } : {})
      })
      return
    }

    if (receipt?.noReply) {
      // Silent non-reply with no signal: stays in-flight with lifecycle 'unknown' until timeout -> stuck + Retry/Skip
      awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
      return
    }

    // Turn ended cleanly with NO usable output -> engine marks visible "Finished without a result" with Retry/Skip
    reportEvent({
      type: 'completed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      messageId: createId('empty'),
      text: '',
      lifecycle: 'unknown',
      ...(sessionId ? { sessionId } : {})
    })
  } catch (err) {
    if (signal.aborted) return
    onLiveReply?.(cmd.roomId, undefined)
    reportEvent({
      type: 'failed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      error: err instanceof Error ? err.message : String(err),
      reason: 'crash'
    })
  } finally {
    settleGate?.dispose()
    unsubAdapter()
    unsubPlatform?.()
    activeRoomAccounts.delete(lockKey)
    if (activeControllers.get(cmd.attemptId) === controller) {
      activeControllers.delete(cmd.attemptId)
      activeTurnMeta.delete(cmd.attemptId)
    }
  }
}
