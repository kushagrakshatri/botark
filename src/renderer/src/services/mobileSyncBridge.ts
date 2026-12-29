import { belongsToSelectedSession } from './sessionEvents'
import {
  clearFailedMediaForAccount,
  createMobileSnapshotBuilder,
  resolveMediaForMobile,
  sanitizeMobileOptionWidgets,
  sanitizeMobileRichWidgets
} from './mobileSnapshotBuilder'
import {
  acquireDesktopLiveRunsSync,
  refreshDesktopLiveRuns,
  useDesktopLiveRunsStore
} from './desktopLiveRunsSync'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterEvent, PlatformId } from '@adapters/types'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import { createId } from '@shared/id'
import {
  diffMobileSnapshots,
  MOBILE_ALL_PLATFORM_IDS,
  MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS,
  MOBILE_LIVE_RUNS_MAX_ENTRIES,
  MOBILE_ROOM_DEFAULT_TURN_LIMIT,
  MOBILE_ROOM_TITLE_MAX_CHARS,
  MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES,
  validateMobileRoomCreateInput,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileManageCommand,
  type MobileManageResult,
  type MobilePlatformId,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncedApproval,
  type MobileSyncedDecision,
  type MobileSyncedLiveRun,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import {
  clampTranscriptContentBytes,
  sanitizeExportFilename,
  serializeTranscriptJson,
  serializeTranscriptMarkdown,
  toWellFormedText,
  transcriptExportMimeType,
  type TranscriptDocument
} from '@shared/transcriptExport'
import { getBridge } from '@/lib/bridge'
import {
  buildBotTranscript,
  buildRoomTranscript,
  platformDisplayName,
  transcriptMarkdownLabels
} from '@/lib/conversationExport'
import { isHumanRoomMessage, supportsCollabRooms, type CollabRoom } from '@/rooms/model'
import {
  addRoom,
  continueRoomGoal,
  deleteRoom,
  markRoomGoalDone,
  renameRoom,
  sendBranchConclusionToParent,
  setPinRoom,
  stopRoom,
  submitBrief,
  useRooms
} from '@/rooms/roomStore'
import {
  executeMobileIdeaCard,
  fetchMobileSurfaces,
  previewMobileSurfaceFile,
  runMobileDotGoal,
  runMobileGrokScheduleToggle,
  runMobileHarkCardAction,
  runMobileHarkPanelApp,
  runMobileMuseFeedAction
} from './mobileSurfaces'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import {
  collectApprovalDecisions,
  createAdapterApprovalDecisionSource,
  createDecisionSourceRegistry,
  createDecisionTimestampTracker,
  findDecisionForCommand,
  toMobileDecisionDecideResult,
  toMobileSyncedApproval,
  toMobileSyncedDecision,
  type ApprovalDecisionTarget,
  type DecisionItem,
  type DecisionSource
} from '@/workspace/decisionsModel'
import { credentialDecisionSource } from '@/workspace/credentialDecisionSource'
import { dispatchDecisionSource } from '@/workspace/dispatchDecisionSource'
import { dsBotSecretDecisionSource } from '@/workspace/dsBotSecretDecisionSource'
import { miniAppDecisionSource } from '@/workspace/miniAppDecisionSource'
import { peerSyncDecisionSource } from '@/workspace/peerSyncDecisionSource'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'

const SNAPSHOT_DEBOUNCE_MS = 750
const SNAPSHOT_MAX_WAIT_MS = 3_000
const MAX_RECENT_ROOM_CREATES = 256
const MOBILE_LIVE_RUN_LABEL_MAX_CHARS = 120
const MOBILE_PLATFORM_ID_SET: ReadonlySet<string> = new Set(MOBILE_ALL_PLATFORM_IDS)
const LIVE_RUN_UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g
const DEFAULT_MOBILE_DECISION_SOURCES: readonly DecisionSource[] = [
  dispatchDecisionSource,
  miniAppDecisionSource,
  credentialDecisionSource,
  dsBotSecretDecisionSource,
  peerSyncDecisionSource
]

let latestApprovals: Record<string, MobileSyncedApproval[]> = {}
let latestExternalDecisions: DecisionItem[] = []
let latestDecisions: DecisionItem[] = []
let latestSyncedDecisions: MobileSyncedDecision[] = []
const approvalTimestamps = createDecisionTimestampTracker()
const recentRoomCreates = new Map<string, { fingerprint: string; roomId: string }>()

export function selectMobileApprovalTargets(
  accounts: ReturnType<typeof useBotStore.getState>['accounts'],
  bots: ReturnType<typeof useBotStore.getState>['bots']
): ApprovalDecisionTarget[] {
  const targets: ApprovalDecisionTarget[] = []
  for (const account of Object.values(accounts)) {
    if (account.status === 'offline') continue
    const adapter = adapterRegistry.get(account.platformId)
    if (!adapter?.listApprovals || !adapter.decideApproval) continue
    const bot =
      bots.find((candidate) => candidate.activeAccountId === account.id) ??
      bots.find((candidate) => candidate.accountIds.includes(account.id))
    targets.push({
      accountId: account.id,
      platformId: account.platformId,
      ...(bot ? { botId: bot.id } : {})
    })
  }
  return targets.sort((a, b) => a.accountId.localeCompare(b.accountId))
}

function recomputeDecisions(extra: readonly DecisionItem[] = []): MobileSyncedDecision[] {
  const store = useBotStore.getState()
  const targets = selectMobileApprovalTargets(store.accounts, store.bots)
  const approvalDecisions = collectApprovalDecisions(latestApprovals, targets, Date.now(), approvalTimestamps)
  const byId = new Map<string, DecisionItem>()
  for (const item of [...approvalDecisions, ...latestExternalDecisions, ...extra]) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  const nextDecisions = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  const sameItems =
    nextDecisions.length === latestDecisions.length &&
    nextDecisions.every((item, index) => item === latestDecisions[index])
  if (sameItems) return latestSyncedDecisions
  const nextSynced = nextDecisions.map(toMobileSyncedDecision)
  const sameWire =
    nextSynced.length === latestSyncedDecisions.length &&
    nextSynced.every((item, index) => {
      const prev = latestSyncedDecisions[index]
      return (
        prev !== undefined &&
        prev.id === item.id &&
        prev.source === item.source &&
        prev.status === item.status &&
        prev.resolvedOptionId === item.resolvedOptionId &&
        prev.title === item.title &&
        prev.detail === item.detail &&
        prev.createdAt === item.createdAt &&
        prev.expiresAt === item.expiresAt &&
        prev.botId === item.botId &&
        prev.roomId === item.roomId &&
        prev.accountId === item.accountId &&
        prev.platformId === item.platformId &&
        prev.approvalId === item.approvalId &&
        prev.callerLabel === item.callerLabel &&
        prev.sourceName === item.sourceName &&
        JSON.stringify(prev.miniApp) === JSON.stringify(item.miniApp) &&
        JSON.stringify(prev.secretInput) === JSON.stringify(item.secretInput) &&
        prev.options.length === item.options.length &&
        prev.options.every((opt, i) => {
          const p = item.options[i]
          return (
            p?.id === opt.id &&
            p?.label === opt.label &&
            p?.style === opt.style &&
            p?.scope === opt.scope &&
            p?.decision === opt.decision &&
            p?.opensUrl === opt.opensUrl
          )
        })
      )
    })
  latestDecisions = nextDecisions
  if (!sameWire) latestSyncedDecisions = nextSynced
  return latestSyncedDecisions
}

function botIdForEvent(idOrAccount: string): string {
  const { bots } = useBotStore.getState()
  return bots.some((b) => b.id === idOrAccount)
    ? idOrAccount
    : bots.find((b) => b.accountIds.includes(idOrAccount) || b.activeAccountId === idOrAccount)?.id ?? idOrAccount
}

function queueCompanionMessage(command: MobileSendCommand): MobileSendResult {
  const store = useBotStore.getState()
  const existing = store.messages[command.botId]?.find((message) => message.id === command.clientMessageId)
  if (existing?.role === 'user') {
    const incoming = command.attachments ?? []
    const stored = existing.attachments ?? []
    const matches = stored.length === incoming.length && stored.every((attachment, index) => {
      const next = incoming[index]!
      const bytes = next.dataUrl.slice(next.dataUrl.indexOf(',') + 1)
      return attachment.name === next.name && attachment.mimeType === next.mimeType && attachment.dataBase64 === bytes
    })
    if (!matches) return { ok: false, status: 409, message: 'Message ID is already in use' }
  }
  return store.queueMobileMessage(command)
}

function queueCompanionRoomMessage(command: MobileRoomSendCommand): MobileSendResult {
  const room = useRooms.getState().rooms.find((r) => r.id === command.roomId)
  if (!room) return { ok: false, status: 404, message: 'Room no longer exists on the desktop' }
  const text = command.text.trim()
  if (!text) return { ok: false, status: 400, message: 'Message text is required' }
  const existing = room.messages.find((m) => m.id === command.clientMessageId)
  if (existing) {
    return isHumanRoomMessage(existing) && existing.text === text
      ? { ok: true, messageId: existing.id }
      : { ok: false, status: 409, message: 'Message ID is already in use' }
  }
  if (room.members.length === 0) {
    return { ok: false, status: 409, message: 'Room has no members on the desktop' }
  }
  void submitBrief(command.roomId, text, { author: 'User', messageId: command.clientMessageId })
  return { ok: true, messageId: command.clientMessageId }
}

function sendCompanionBranchConclusion(command: MobileRoomSendConclusionCommand): MobileRoomSendConclusionResult {
  const room = useRooms.getState().rooms.find((r) => r.id === command.roomId)
  if (!room) {
    return { ok: false, status: 404, code: 'room_not_found', message: 'Room no longer exists on the desktop' }
  }
  if (!room.branchOrigin?.parentRoomId) {
    return { ok: false, status: 400, code: 'not_a_branch', message: 'This room was not branched from another room' }
  }
  const result = sendBranchConclusionToParent(command.roomId, command.messageId)
  if (result.ok) return { ok: true }
  switch (result.reason) {
    case 'not-a-branch':
      return { ok: false, status: 400, code: 'not_a_branch', message: 'This room was not branched from another room' }
    case 'parent-missing':
      return { ok: false, status: 409, code: 'parent_missing', message: 'The parent room no longer exists on the desktop' }
    default:
      return { ok: false, status: 400, code: 'invalid_message', message: 'Choose a non-empty assistant reply from this branch' }
  }
}

function createCompanionRoom(
  command: MobileRoomCreateCommand,
  publishNow: () => MobileWorkspaceSnapshot
): MobileRoomCreateResult {
  const validated = validateMobileRoomCreateInput(command)
  if (!validated.ok) {
    return { ok: false, status: 400, code: validated.code, message: validated.message }
  }
  const {
    title = '',
    goal = '',
    memberIds,
    mode = 'auto',
    turnLimit = MOBILE_ROOM_DEFAULT_TURN_LIMIT,
    pinned,
    clientRequestId
  } = validated.command
  const fingerprint = JSON.stringify([title, goal, memberIds, mode, turnLimit, pinned ?? false])
  const requestKey = clientRequestId
    ? JSON.stringify([command.deviceId ?? '', clientRequestId])
    : undefined
  const previous = requestKey ? recentRoomCreates.get(requestKey) : undefined
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      return { ok: false, status: 409, code: 'duplicate_request', message: 'Request ID is already in use' }
    }
    if (useRooms.getState().rooms.some((r) => r.id === previous.roomId)) {
      return { ok: true, roomId: previous.roomId }
    }
    recentRoomCreates.delete(requestKey!)
  }

  const store = useBotStore.getState()
  const isConnected = (status?: string) =>
    status === 'online' || status === 'attention' || status === 'busy'
  for (const id of memberIds) {
    const bot = store.bots.find((b) => b.id === id)
    if (!bot) {
      return { ok: false, status: 404, code: 'unknown_bot', message: `Bot "${id}" was not found on the desktop` }
    }
    if (!supportsCollabRooms(bot.platformId)) {
      return {
        ok: false,
        status: 400,
        code: 'ineligible_bot',
        message: `${bot.name || id} is not eligible for collaboration rooms`
      }
    }
    const storeStatus = store.accounts[bot.activeAccountId]?.status
    const adapterStatus = adapterRegistry.get(bot.platformId)?.getStatus(bot.activeAccountId)
    if (!isConnected(storeStatus) && !isConnected(adapterStatus)) {
      return {
        ok: false,
        status: 409,
        code: 'bot_offline',
        message: `${bot.name || id} is not connected on the desktop`
      }
    }
  }
  try {
    const room = addRoom(
      title,
      memberIds,
      mode,
      turnLimit,
      pinned !== undefined ? { pinned } : undefined
    )
    if (requestKey) {
      if (recentRoomCreates.size >= MAX_RECENT_ROOM_CREATES) {
        const oldest = recentRoomCreates.keys().next().value
        if (oldest !== undefined) recentRoomCreates.delete(oldest)
      }
      recentRoomCreates.set(requestKey, { fingerprint, roomId: room.id })
    }
    if (goal) {
      const messageId = clientRequestId ? `${clientRequestId.slice(0, 120)}_brief` : createId('mobile_room')
      void submitBrief(room.id, goal, { author: 'User', messageId })
    }
    const snapshot = publishNow()
    const synced = snapshot.rooms?.find((r) => r.id === room.id)
    return { ok: true, roomId: room.id, ...(synced ? { room: synced } : {}) }
  } catch (error) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_request',
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

async function handleCompanionManageCommand(
  command: MobileManageCommand,
  publishNow: () => MobileWorkspaceSnapshot
): Promise<MobileManageResult> {
  switch (command.kind) {
    case 'pinRoom': {
      const room = useRooms.getState().rooms.find((r) => r.id === command.roomId)
      if (!room) {
        return { ok: false, status: 404, code: 'not_found', message: 'Room not found on the desktop' }
      }
      const nextPinned = command.pinned !== undefined ? command.pinned : !room.pinned
      setPinRoom(room.id, nextPinned)
      publishNow()
      return { ok: true, kind: 'pinRoom', roomId: room.id, pinned: nextPinned }
    }
    case 'renameRoom': {
      const title = command.title.trim()
      if (!title || [...title].length > MOBILE_ROOM_TITLE_MAX_CHARS) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_request',
          message: `Title must be 1–${MOBILE_ROOM_TITLE_MAX_CHARS} characters`
        }
      }
      const room = useRooms.getState().rooms.find((r) => r.id === command.roomId)
      if (!room) {
        return { ok: false, status: 404, code: 'not_found', message: 'Room not found on the desktop' }
      }
      renameRoom(room.id, title)
      publishNow()
      return { ok: true, kind: 'renameRoom', roomId: room.id, title }
    }
    case 'deleteRoom': {
      const room = useRooms.getState().rooms.find((r) => r.id === command.roomId)
      if (!room) {
        return { ok: false, status: 404, code: 'not_found', message: 'Room not found on the desktop' }
      }
      deleteRoom(room.id)
      publishNow()
      return { ok: true, kind: 'deleteRoom', roomId: room.id }
    }
    case 'deleteBot': {
      const store = useBotStore.getState()
      const bot = store.bots.find((b) => b.id === command.botId)
      if (!bot) {
        return { ok: false, status: 404, code: 'not_found', message: 'Bot not found on the desktop' }
      }
      await store.removeBot(bot.id)
      publishNow()
      return { ok: true, kind: 'deleteBot', botId: bot.id }
    }
  }
}

function cleanLiveRunLabel(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const cleaned = toWellFormedText(raw).replace(LIVE_RUN_UNSAFE_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
  // Re-apply `toWellFormedText` after slicing so truncation never splits a surrogate pair.
  return cleaned ? toWellFormedText(cleaned.slice(0, maxChars)) : ''
}

function sameMobileLiveRun(a: MobileSyncedLiveRun, b: MobileSyncedLiveRun): boolean {
  return (
    a.runId === b.runId &&
    a.kind === b.kind &&
    a.botId === b.botId &&
    a.botName === b.botName &&
    a.platformId === b.platformId &&
    a.roomId === b.roomId &&
    a.roomTitle === b.roomTitle &&
    a.phase === b.phase &&
    a.startedAt === b.startedAt &&
    a.lastActivityAt === b.lastActivityAt &&
    a.stuck === b.stuck &&
    a.lastSummary === b.lastSummary
  )
}

/**
 * Whitelist projection from the desktop Live Runs store (fed by the main-process
 * `ActiveRunsRegistry`, whose `lastSummary` is already secret-redacted) to `activeRuns`
 * (`live-runs-v1`). Caps at 64 entries, omits non-mobile `platformId`s, attaches live room
 * titles, and reuses `previous` entries/array by reference for structural-sharing diffs.
 */
export function mapDesktopRunsToMobileActiveRuns(
  runs: readonly DesktopLiveRunView[],
  rooms: readonly CollabRoom[],
  previous?: readonly MobileSyncedLiveRun[]
): MobileSyncedLiveRun[] {
  const roomTitleById = new Map<string, string>()
  for (const room of rooms) {
    const title = cleanLiveRunLabel(room.title, MOBILE_LIVE_RUN_LABEL_MAX_CHARS)
    if (title) roomTitleById.set(room.id, title)
  }
  const next: MobileSyncedLiveRun[] = []
  let identical = previous !== undefined && runs.length <= MOBILE_LIVE_RUNS_MAX_ENTRIES && previous.length === Math.min(runs.length, MOBILE_LIVE_RUNS_MAX_ENTRIES)
  for (const run of runs) {
    if (next.length >= MOBILE_LIVE_RUNS_MAX_ENTRIES) break
    if (!run || typeof run.runId !== 'string' || !run.runId.trim()) continue
    if (run.kind !== 'bot' && run.kind !== 'room') continue
    const botId = typeof run.botId === 'string' ? run.botId.trim() : ''
    const roomId = typeof run.roomId === 'string' ? run.roomId.trim() : ''
    const roomTitle = roomId ? roomTitleById.get(roomId) : undefined
    const platformId = MOBILE_PLATFORM_ID_SET.has(run.platformId) ? (run.platformId as MobilePlatformId) : undefined
    const lastSummary = cleanLiveRunLabel(run.lastSummary, MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS)
    const mapped: MobileSyncedLiveRun = {
      runId: run.runId,
      kind: run.kind,
      ...(botId ? { botId } : {}),
      botName: cleanLiveRunLabel(run.botName, MOBILE_LIVE_RUN_LABEL_MAX_CHARS) || run.runId,
      ...(platformId ? { platformId } : {}),
      ...(roomId ? { roomId } : {}),
      ...(roomTitle ? { roomTitle } : {}),
      phase: run.phase,
      startedAt: Number.isFinite(run.startedAt) ? run.startedAt : 0,
      lastActivityAt: Number.isFinite(run.lastActivityAt) ? run.lastActivityAt : 0,
      stuck: run.stuck === true,
      ...(lastSummary ? { lastSummary } : {})
    }
    const prev = previous?.[next.length]
    const chosen = prev && sameMobileLiveRun(prev, mapped) ? prev : mapped
    if (chosen !== prev) identical = false
    next.push(chosen)
  }
  if (identical && previous && previous.length === next.length) return previous as MobileSyncedLiveRun[]
  return next
}

/**
 * Renders a bot or room transcript for `GET /api/mobile/v1/(bots|rooms)/:id/export` using the
 * desktop whitelist serializers. Bots on platforms outside `command.allowedPlatforms` are
 * treated as absent so legacy clients never receive stripped-platform transcripts.
 */
export function buildMobileTranscriptExport(command: MobileTranscriptExportCommand): MobileTranscriptExportResult {
  const locale = usePrefsStore.getState().locale
  let doc: TranscriptDocument
  if (command.target.kind === 'bot') {
    const botId = command.target.botId
    const state = useBotStore.getState()
    const bot = state.bots.find((candidate) => candidate.id === botId)
    if (!bot || !command.allowedPlatforms.includes(bot.platformId as MobilePlatformId)) {
      return { ok: false, status: 404, code: 'not_found', message: 'Bot not found on the desktop' }
    }
    doc = buildBotTranscript(bot, platformDisplayName(bot.platformId), state.messages[bot.id] ?? [], locale)
  } else {
    const roomId = command.target.roomId
    const room = useRooms.getState().rooms.find((candidate) => candidate.id === roomId)
    if (!room) {
      return { ok: false, status: 404, code: 'not_found', message: 'Room not found on the desktop' }
    }
    doc = buildRoomTranscript(room, locale)
  }
  const format = command.format
  const rendered = format === 'md'
    ? serializeTranscriptMarkdown(doc, transcriptMarkdownLabels(locale))
    : serializeTranscriptJson(doc)
  const clamped = clampTranscriptContentBytes(rendered, MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES)
  return {
    ok: true,
    format,
    filename: sanitizeExportFilename(doc.title, format),
    mimeType: transcriptExportMimeType(format),
    content: clamped.content,
    truncated: clamped.truncated
  }
}

export interface MobileSyncBridgeOptions {
  decisionSources?: readonly DecisionSource[]
}

/**
 * Connects BotArk Desktop's renderer store & adapters to the local zero-server
 * MobileSyncServer running in the Electron main process.
 */
export function startMobileSyncBridge(options: MobileSyncBridgeOptions = {}): () => void {
  const mobileSync = getBridge()?.mobileSync
  if (!mobileSync) return () => undefined
  const externalSources = options.decisionSources ?? DEFAULT_MOBILE_DECISION_SOURCES

  const buildSnapshot = createMobileSnapshotBuilder()
  const syncEpoch = createId('msync')
  let syncRevision = 0
  let lastSyncedSnapshot: MobileWorkspaceSnapshot | undefined
  let status: MobileSyncStateView | undefined
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstChangeAt = 0
  const hasClients = () => !disposed && Boolean(status?.running && status.devices.some((d) => d.connected))
  const cancelSnapshotPush = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  const sendFullSnapshot = (
    snapshot: MobileWorkspaceSnapshot,
    meta?: { snapshotRequestId: string; publishSnapshot: boolean }
  ) => {
    syncRevision++
    lastSyncedSnapshot = snapshot
    const payload: MobileWorkspaceSnapshotUpdate = {
      ...snapshot,
      syncEpoch,
      syncRevision,
      ...(meta ?? {})
    }
    mobileSync.pushSnapshot(payload)
  }

  let latestActiveRuns: MobileSyncedLiveRun[] = []
  const recomputeActiveRuns = (): MobileSyncedLiveRun[] => {
    latestActiveRuns = mapDesktopRunsToMobileActiveRuns(
      useDesktopLiveRunsStore.getState().runs,
      useRooms.getState().rooms,
      latestActiveRuns
    )
    return latestActiveRuns
  }

  const pushWorkspaceSnapshot = (): MobileWorkspaceSnapshot => {
    const syncedDecisions = recomputeDecisions()
    const next = buildSnapshot(scheduleSnapshotPush, latestApprovals, syncedDecisions, recomputeActiveRuns())
    if (!lastSyncedSnapshot || !mobileSync.pushSnapshotPatch) {
      sendFullSnapshot(next)
      return next
    }
    const patch = diffMobileSnapshots(lastSyncedSnapshot, next, syncEpoch, syncRevision, syncRevision + 1)
    if (!patch) return next
    syncRevision++
    lastSyncedSnapshot = next
    mobileSync.pushSnapshotPatch(patch)
    return next
  }

  const scheduleSnapshotPush = () => {
    if (!hasClients()) return
    if (timer) clearTimeout(timer)
    else firstChangeAt = Date.now()
    const delay = Math.min(SNAPSHOT_DEBOUNCE_MS, Math.max(0, firstChangeAt + SNAPSHOT_MAX_WAIT_MS - Date.now()))
    timer = setTimeout(() => {
      timer = null
      if (hasClients()) pushWorkspaceSnapshot()
    }, delay)
  }

  const lastPushedStatus = new Map<string, string>()
  const lastPushedTyping = new Map<string, boolean>()
  const pushedApprovalAccounts = new Set<string>()

  const publishApprovals = (accountId: string, pending: readonly MobileSyncedApproval[]) => {
    const now = Date.now()
    const store = useBotStore.getState()
    const platformId = store.accounts[accountId]?.platformId ?? 'meta-muse'
    const enriched = pending.map((approval) =>
      toMobileSyncedApproval(approval, approvalTimestamps.resolve(`${platformId}:${accountId}:${approval.id}`, approval, now))
    )
    const prevList = latestApprovals[accountId]
    const approvalsUnchanged =
      prevList !== undefined &&
      prevList.length === enriched.length &&
      JSON.stringify(prevList) === JSON.stringify(enriched)
    if (approvalsUnchanged && (!hasClients() || pushedApprovalAccounts.has(accountId))) return
    latestApprovals = { ...latestApprovals, [accountId]: enriched }
    const syncedDecisions = recomputeDecisions()
    if (!hasClients()) return
    pushedApprovalAccounts.add(accountId)
    mobileSync.pushEvent({ type: 'approvals', accountId, pending: enriched })
    mobileSync.pushEvent({ type: 'decisions', decisions: syncedDecisions })
    scheduleSnapshotPush()
  }

  const refreshAccountApprovals = async (
    accountId: string,
    platformId: PlatformId,
    decidedApprovalId?: string
  ): Promise<void> => {
    const adapter = adapterRegistry.get(platformId)
    const current = latestApprovals[accountId]
    try {
      const refreshed = await adapter?.listApprovals?.(accountId)
      // A live update may have arrived while the refresh was in flight.
      if (latestApprovals[accountId] !== current) return
      publishApprovals(
        accountId,
        refreshed ?? (decidedApprovalId ? (current ?? []).filter((a) => a.id !== decidedApprovalId) : current ?? [])
      )
    } catch {
      if (decidedApprovalId && current) {
        publishApprovals(accountId, current.filter((a) => a.id !== decidedApprovalId))
      }
    }
  }

  const decisionRegistry = createDecisionSourceRegistry([
    createAdapterApprovalDecisionSource((platformId) => adapterRegistry.get(platformId)),
    ...externalSources
  ])

  const refreshExternalDecisions = async (): Promise<void> => {
    if (disposed || externalSources.length === 0) return
    const lists = await Promise.all(
      externalSources.map(async (source) => {
        try {
          return (await source.list?.()) ?? []
        } catch {
          return []
        }
      })
    )
    if (disposed) return
    const prevWire = latestSyncedDecisions
    latestExternalDecisions = lists.flat()
    const syncedDecisions = recomputeDecisions()
    if (syncedDecisions !== prevWire && hasClients()) {
      mobileSync.pushEvent({ type: 'decisions', decisions: syncedDecisions })
      scheduleSnapshotPush()
    }
  }

  const handleDecideDecisionCommand = async (
    command: MobileDecisionDecideCommand
  ): Promise<MobileDecisionDecideResult> => {
    recomputeDecisions()
    let item = findDecisionForCommand(latestDecisions, command)
    if (!item) {
      const listed = await decisionRegistry.list()
      item = findDecisionForCommand(listed, command)
    }
    if (!item) {
      return { ok: false, status: 404, code: 'unknown_decision', message: 'Decision not found on the desktop' }
    }
    const isSecretFill = Boolean(
      item.secretInput &&
        ((item.secretInput.kind === 'fill' && command.optionId === 'fill') ||
          (item.secretInput.kind === 'allow' && command.optionId === 'replace'))
    )
    const outcome = isSecretFill
      ? await decisionRegistry.submitInput(
          item,
          command.secretValue ?? '',
          command.secretScope,
          command.optionId === 'replace' ? 'replace' : 'fill'
        )
      : await decisionRegistry.decide(item, command.optionId)
    if ((outcome.ok || outcome.code === 'already_resolved') && item.approvalId && item.source !== 'ds-bot-secret') {
      await refreshAccountApprovals(item.accountId, item.platformId, item.approvalId)
    } else if (outcome.ok || (outcome.code === 'already_resolved' && item.source === 'ds-bot-secret')) {
      await refreshExternalDecisions()
      const syncedDecisions = recomputeDecisions()
      if (hasClients()) mobileSync.pushEvent({ type: 'decisions', decisions: syncedDecisions })
      scheduleSnapshotPush()
    }
    return toMobileDecisionDecideResult(item.id, outcome)
  }

  const refreshApprovalTargets = () => {
    const store = useBotStore.getState()
    for (const target of selectMobileApprovalTargets(store.accounts, store.bots)) {
      void refreshAccountApprovals(target.accountId, target.platformId)
    }
  }

  // Push whenever bots, groups, accounts, or messages change
  const unsubStore = useBotStore.subscribe((state, prev) => {
    if (
      state.bots !== prev.bots ||
      state.groups !== prev.groups ||
      state.accounts !== prev.accounts ||
      state.messages !== prev.messages ||
      state.collapsedGroups !== prev.collapsedGroups ||
      state.selectedBotId !== prev.selectedBotId
    ) {
      scheduleSnapshotPush()
    }
  })

  // Push when collaboration rooms, live speaker turns, streaming replies, or room errors change
  const unsubRooms = useRooms.subscribe((state, prev) => {
    if (
      state.rooms !== prev.rooms ||
      state.speakers !== prev.speakers ||
      state.activeSpeakers !== prev.activeSpeakers ||
      state.liveReplies !== prev.liveReplies ||
      state.turnProgress !== prev.turnProgress ||
      state.errors !== prev.errors
    ) {
      scheduleSnapshotPush()
    }
  })

  // Push when the main-process Active Runs Registry reports a new, updated, or finished run.
  const unsubLiveRuns = useDesktopLiveRunsStore.subscribe((state, prev) => {
    if (state.runs !== prev.runs) scheduleSnapshotPush()
  })
  const releaseLiveRunsSync = acquireDesktopLiveRunsSync()

  // Forward real-time streaming deltas, typing, status, and approvals immediately
  // for every platform; the main-process server filters per client capability.
  const handleAdapterEvent = (platformId: PlatformId, event: AdapterEvent) => {
    const store = useBotStore.getState()
    const accountId = event.type === 'message' ? event.message.accountId : event.accountId
    const account = store.accounts[accountId]
    if (account && account.platformId !== platformId) return
    if (!belongsToSelectedSession(event, store.bots)) return
    if (
      (event.type === 'status' && event.status === 'online') ||
      (event.type === 'login' && event.signedIn)
    ) {
      clearFailedMediaForAccount(event.accountId)
    }
    if (!hasClients() && event.type !== 'approvals') return
    switch (event.type) {
      case 'message_delta': {
        const richWidgets = sanitizeMobileRichWidgets(event.richWidgets)
        const widgets = sanitizeMobileOptionWidgets(event.widgets)
        mobileSync.pushEvent({
          type: 'message_delta',
          botId: botIdForEvent(event.conversationId),
          accountId: event.accountId,
          messageId: event.messageId,
          text: event.text,
          tools: event.tools,
          media: resolveMediaForMobile(event.accountId, event.media, undefined, scheduleSnapshotPush),
          ...(richWidgets ? { richWidgets } : {}),
          ...(widgets ? { widgets } : {})
        })
        break
      }
      case 'message': {
        const richWidgets = sanitizeMobileRichWidgets(event.message.richWidgets)
        const widgets = sanitizeMobileOptionWidgets(event.message.widgets)
        mobileSync.pushEvent({
          type: 'message',
          botId: botIdForEvent(event.message.conversationId),
          message: {
            id: event.message.id,
            botId: botIdForEvent(event.message.conversationId),
            accountId: event.message.accountId,
            role: 'bot',
            text: event.message.text,
            createdAt: event.message.createdAt,
            tools: event.message.tools,
            media: resolveMediaForMobile(
              event.message.accountId,
              event.message.media,
              undefined,
              scheduleSnapshotPush
            ),
            ...(richWidgets ? { richWidgets } : {}),
            ...(widgets ? { widgets } : {})
          }
        })
        break
      }
      case 'typing': {
        const botId = botIdForEvent(event.conversationId)
        if (lastPushedTyping.get(botId) === event.isTyping) break
        lastPushedTyping.set(botId, event.isTyping)
        mobileSync.pushEvent({
          type: 'typing',
          botId,
          isTyping: event.isTyping
        })
        break
      }
      case 'status': {
        const sig = JSON.stringify([event.status, event.detail ?? ''])
        if (lastPushedStatus.get(event.accountId) === sig) break
        lastPushedStatus.set(event.accountId, sig)
        mobileSync.pushEvent({
          type: 'status',
          accountId: event.accountId,
          status: event.status,
          detail: event.detail
        })
        break
      }
      case 'approvals':
        publishApprovals(event.accountId, event.pending)
        break
    }
  }

  const adapterUnsubs = adapterRegistry.list().map((adapter) =>
    adapter.subscribe((event) => handleAdapterEvent(adapter.id, event))
  )

  const unsubscribeSend = mobileSync.onSendCommand(queueCompanionMessage)
  const unsubscribeRoomSend = mobileSync.onSendRoomCommand?.(queueCompanionRoomMessage)
  const unsubscribeSendConclusion = mobileSync.onSendConclusionCommand?.(sendCompanionBranchConclusion)
  const unsubscribeRoomCreate = mobileSync.onCreateRoomCommand?.((command) =>
    createCompanionRoom(command, () => {
      cancelSnapshotPush()
      return pushWorkspaceSnapshot()
    })
  )
  const unsubscribeDecisionDecide = mobileSync.onDecideDecisionCommand?.(handleDecideDecisionCommand)
  const unsubscribeExportTranscript = mobileSync.onExportTranscriptCommand?.((command) =>
    buildMobileTranscriptExport(command)
  )
  const unsubscribeSurfaces = mobileSync.onSurfacesCommand?.((command) =>
    fetchMobileSurfaces(command.section)
  )
  const unsubscribeExecuteIdeaCard = mobileSync.onExecuteIdeaCardCommand?.((command) =>
    executeMobileIdeaCard(command)
  )
  const unsubscribeSurfaceFilePreview = mobileSync.onSurfaceFilePreviewCommand?.((command) =>
    previewMobileSurfaceFile(command)
  )
  const unsubscribeHarkCardAction = mobileSync.onHarkCardActionCommand?.((command) =>
    runMobileHarkCardAction(command)
  )
  const unsubscribeHarkPanelApp = mobileSync.onHarkPanelAppCommand?.((command) =>
    runMobileHarkPanelApp(command)
  )
  const unsubscribeMuseFeedAction = mobileSync.onMuseFeedActionCommand?.((command) =>
    runMobileMuseFeedAction(command)
  )
  const unsubscribeGrokScheduleToggle = mobileSync.onGrokScheduleToggleCommand?.((command) =>
    runMobileGrokScheduleToggle(command)
  )
  const unsubscribeDotGoal = mobileSync.onDotGoalCommand?.((command) =>
    runMobileDotGoal(command)
  )
  const unsubscribeManage = mobileSync.onManageCommand?.((command) =>
    handleCompanionManageCommand(command, () => {
      cancelSnapshotPush()
      return pushWorkspaceSnapshot()
    })
  )

  // Execute the remaining commands sent from paired devices.
  const unsubCommands = mobileSync.onCommand((cmd) => {
    const store = useBotStore.getState()
    if (cmd.kind === 'stopGeneration') {
      void store.cancelGeneration(cmd.botId)
    } else if (cmd.kind === 'stopRoom') {
      stopRoom(cmd.roomId)
      scheduleSnapshotPush()
    } else if (cmd.kind === 'markRoomGoalDone') {
      markRoomGoalDone(cmd.roomId)
      scheduleSnapshotPush()
    } else if (cmd.kind === 'continueRoomGoal') {
      void continueRoomGoal(cmd.roomId)
      scheduleSnapshotPush()
    } else if (cmd.kind === 'newSession') {
      const bot = store.bots.find((b) => b.id === cmd.botId)
      if (!bot) return
      if (bot.platformId === 'meta-muse') void store.startNewMuseSession(bot.id)
      else if (bot.platformId === 'hermes') void store.startNewHermesSession(bot.id)
      else if (bot.platformId === 'antigravity') store.startNewAntigravitySession(bot.id)
      else if (bot.platformId === 'qwen') void store.startNewQwenSession(bot.id)
      else if (bot.platformId === 'doubao') void store.startNewDoubaoSession(bot.id)
      else if (bot.platformId === 'gemini') void store.startNewGeminiSession(bot.id)
      else if (bot.platformId === 'gemini-web') store.startNewGeminiWebSession(bot.id)
      else if (bot.platformId === 'grok' && bot.activeAccountId && bot.selectedAgentId) {
        void getBridge()
          ?.grok?.rpc({
            accountId: bot.activeAccountId,
            op: 'call',
            method: 'StartFreshGrokBotConversation',
            params: { agent_id: bot.selectedAgentId }
          })
          .then(() => store.setSelectedAgent(bot.id, bot.selectedAgentId!))
          .catch(() => undefined)
      }
    } else if (cmd.kind === 'decideApproval') {
      const adapter = adapterRegistry.get(cmd.platformId)
      if (adapter?.decideApproval) {
        void adapter
          .decideApproval(cmd.accountId, cmd.approvalId, cmd.decision, {
            ...(cmd.scope ? { scope: cmd.scope } : {}),
            ...(cmd.opensUrl ? { opensUrl: cmd.opensUrl } : {})
          })
          .then(() => refreshAccountApprovals(cmd.accountId, cmd.platformId, cmd.approvalId))
          .catch(() => {
            const current = latestApprovals[cmd.accountId]
            if (current) publishApprovals(cmd.accountId, current)
          })
      }
    }
  })

  const unsubState = mobileSync.onStateChanged((st) => {
    const wasRunning = status?.running
    const hadClients = hasClients()
    status = st
    if (wasRunning === false && st.running) lastSyncedSnapshot = undefined
    if (!hasClients()) {
      cancelSnapshotPush()
      lastPushedStatus.clear()
      lastPushedTyping.clear()
      pushedApprovalAccounts.clear()
    } else if (!hadClients) {
      refreshApprovalTargets()
      void refreshExternalDecisions()
      void refreshDesktopLiveRuns()
    }
    if (st.snapshotRequestId) {
      // A pending store update can share the same snapshot as the explicit request.
      const publishSnapshot = timer !== null
      cancelSnapshotPush()
      sendFullSnapshot(
        buildSnapshot(scheduleSnapshotPush, latestApprovals, recomputeDecisions(), recomputeActiveRuns()),
        {
          snapshotRequestId: st.snapshotRequestId,
          publishSnapshot
        }
      )
      if (hasClients()) {
        refreshApprovalTargets()
        void refreshExternalDecisions()
      }
    }
  })
  const unsubDispatchDecisions = externalSources.length > 0
    ? getBridge()?.dispatchMcp?.onDecisionsChanged?.(() => {
        void refreshExternalDecisions()
      })
    : undefined
  const unsubCredentialDecisions = externalSources.length > 0
    ? getBridge()?.credentialVault?.onDecisionsChanged?.(() => {
        void refreshExternalDecisions()
      })
    : undefined
  const unsubPeerSyncDecisions = externalSources.length > 0
    ? getBridge()?.peerSync?.onStateChanged?.(() => {
        void refreshExternalDecisions()
      })
    : undefined
  const unsubDsBotSecretStore = externalSources.length > 0
    ? useDsBotSecretsStore.subscribe((state, prev) => {
        if (state.byAccount !== prev.byAccount) void refreshExternalDecisions()
      })
    : undefined
  const unsubDsBotSecretEvents = externalSources.length > 0
    ? getBridge()?.dsBot?.onEvent?.((ev) => {
        if (ev.type === 'secrets' || ev.type === 'roster_changed') void refreshExternalDecisions()
      })
    : undefined
  void mobileSync.getState().then((st) => {
    if (disposed || status) return
    status = st
    if (hasClients()) {
      refreshApprovalTargets()
      void refreshExternalDecisions()
      void refreshDesktopLiveRuns()
    }
    scheduleSnapshotPush()
  }).catch(() => undefined)

  return () => {
    disposed = true
    cancelSnapshotPush()
    unsubStore()
    unsubRooms()
    unsubLiveRuns()
    releaseLiveRunsSync()
    unsubscribeSend()
    unsubscribeRoomSend?.()
    unsubscribeSendConclusion?.()
    unsubscribeRoomCreate?.()
    unsubscribeDecisionDecide?.()
    unsubscribeExportTranscript?.()
    unsubscribeSurfaces?.()
    unsubscribeExecuteIdeaCard?.()
    unsubscribeSurfaceFilePreview?.()
    unsubscribeHarkCardAction?.()
    unsubscribeHarkPanelApp?.()
    unsubscribeMuseFeedAction?.()
    unsubscribeGrokScheduleToggle?.()
    unsubscribeDotGoal?.()
    unsubscribeManage?.()
    unsubCommands()
    unsubState()
    unsubDispatchDecisions?.()
    unsubCredentialDecisions?.()
    unsubPeerSyncDecisions?.()
    unsubDsBotSecretStore?.()
    unsubDsBotSecretEvents?.()
    for (const u of adapterUnsubs) u()
  }
}
