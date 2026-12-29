import type { A2aTaskStateJson, BotArkStatusSignal } from './a2aTypes'
import type {
  MuseMediaPartView,
  MuseOptionWidgetView,
  MuseRichWidgetView,
  MuseToolCallView
} from './ipc'
export type TeamPlatformId =
  | 'meta-muse'
  | 'grok'
  | 'hark'
  | 'dot'
  | 'hermes'
  | 'antigravity'
  | 'cue'
  | 'ds-bot'
  | 'gemini'
  | 'gemini-web'
  | 'qwen'
  | 'doubao'
  | 'orca'
  | 'today'
  | (string & {})

export const TEAM_ENGINE_CHANNELS = {
  intent: 'bothub:team:intent',
  getState: 'bothub:team:get-state',
  listStates: 'bothub:team:list-states',
  syncRoster: 'bothub:team:sync-roster',
  stateChanged: 'bothub:team:state-changed',
  executeTurn: 'bothub:team:execute-turn',
  executeTurnAck: 'bothub:team:execute-turn-ack',
  rendererReady: 'bothub:team:renderer-ready',
  updateAvailability: 'bothub:team:update-availability',
  cancelTurn: 'bothub:team:cancel-turn',
  adapterEvent: 'bothub:team:adapter-event',
  getConductorSettings: 'bothub:team:get-conductor-settings',
  setConductorSettings: 'bothub:team:set-conductor-settings'
} as const

export type ConductorProviderKind = 'gemini-api' | 'agy-cli' | 'mock'

export interface ConductorSettings {
  provider: ConductorProviderKind
  model: string
  agyBinaryPath?: string
}

export type TeamRoutingIntentMode = 'auto' | 'continue' | 'team' | 'new_goal'

export type TeamItemLifecycle = 'interim' | 'completed' | 'unknown'

export type TeamItemStatus =
  | 'pending'
  | 'running'
  | 'background'
  | 'done'
  | 'failed'
  | 'stuck'
  | 'no_output'
  | 'skipped'

export type TeamRoomPhase = 'idle' | 'executing' | 'waiting_user' | 'done' | 'frozen'

export type ConductorAction =
  | 'dispatch'
  | 'wait'
  | 'finish'
  | 'continue_task'
  | 'new_task'
  | 'ask_user'
  | 'ignore'

export interface ConductorOutput {
  action: ConductorAction
  to: string[]
  asks: Record<string, string>
  /** Optional structural resource claims keyed by botId (e.g. { grok: "att.com:device-unlock" }). */
  claims?: Record<string, string>
  /** Optional short tappable quick-reply labels when action is `ask_user`. */
  options?: string[]
  flag: string
}

export interface TeamMemberInfo {
  botId: string
  accountId: string
  platform: TeamPlatformId
  name: string
  agentId?: string
  sessionId?: string
  hermesSessionKey?: string
  available?: boolean
  /** Optional short capability description passed to the conductor. */
  capabilities?: string
}

export interface TeamReference {
  label: string
  text: string
}

export interface TeamTaskItem {
  id: string
  taskId: string
  epoch: number
  wave: number
  attemptId: string
  ownerBotId: string
  ownerName: string
  ask?: string
  summary: string
  /** Latest structured activity label while working (e.g. "using browser", "searching", "Running browser"). */
  activity?: string
  status: TeamItemStatus
  lifecycle: TeamItemLifecycle
  claimKey?: string
  claimLabel?: string
  sessionId?: string
  artifactUrls: string[]
  startedAt: number
  lastHeartbeatAt: number
  expiresAt: number
  updatedAt: number
  error?: string
  timedOut?: boolean
  noOutput?: boolean
  /** Latest A2A v1.0 task state for this attempt (main-process executors only). */
  a2aState?: A2aTaskStateJson
}

export interface TeamLease {
  key: string
  label: string
  ownerBotId: string
  ownerName: string
  attemptId?: string
  taskId: string
  epoch: number
  acquiredAt: number
  expiresAt: number
}

export interface TeamPendingApproval {
  id: string
  taskId: string
  epoch: number
  ownerBotId: string
  ownerName: string
  summary: string
  actionLabel?: string
  options?: string[]
  createdAt: number
}

export interface TeamRoomMessage {
  id: string
  author: string
  authorBotId?: string
  text: string
  createdAt: number
  notice?: boolean
  staleNote?: boolean
  epoch?: number
  attemptId?: string
  lifecycle?: TeamItemLifecycle
  references?: TeamReference[]
  media?: unknown[]
  widgets?: unknown[]
  richWidgets?: unknown[]
  tools?: unknown[]
}

export type TeamSkipReasonCode =
  | 'busy_in_flight'
  | 'adapter_busy'
  | 'unavailable'
  | 'unknown_member'
  | 'claim_conflict'
  | 'in_flight_claim_conflict'
  | 'duplicate_dispatch_claim'

export interface TeamSkippedTarget {
  botId: string
  name: string
  reason: string
  code?: TeamSkipReasonCode
}

export interface TeamDispatchReceipt {
  wave: number
  epoch: number
  attemptId: string
  at: number
  dispatched: Array<{ botId: string; name: string; ask?: string }>
  skipped: TeamSkippedTarget[]
}

export interface TeamBounceEntry {
  botId: string
  /** Canonical sorted target signature for this dispatch (supports multi-bot & cycle detection). */
  targetsKey?: string
  botIds?: string[]
  at: number
  /** Engine-tracked structured progress version at the time of dispatch (never derived from prose regex). */
  progressVersion: number
}

export interface TeamConductorRecord {
  at: number
  decision: ConductorOutput
  rawDecision?: ConductorOutput
  provider: string
  fallbackUsed?: boolean
  validationNotes?: string[]
  overriddenAction?: ConductorAction
  skippedTargets?: TeamSkippedTarget[]
}

export interface TeamRoomState {
  roomId: string
  seq: number
  epoch: number
  frozen: boolean
  frozenReason?: string
  frozenAt?: number
  phase: TeamRoomPhase
  taskId?: string
  brief: string
  wave: number
  waveStartedAt?: number
  waveDispatchCount: number
  members: TeamMemberInfo[]
  items: TeamTaskItem[]
  leases: TeamLease[]
  messages: TeamRoomMessage[]
  staleNotes: TeamRoomMessage[]
  pendingApproval?: TeamPendingApproval
  waitingUserReason?: string
  waitingUserOptions?: string[]
  lastDecision?: TeamConductorRecord
  lastDispatch?: TeamDispatchReceipt
  decisions: string[]
  openQuestions: string[]
  artifacts: string[]
  /** Monotonic counter incremented ONLY on structured progress (adapter media/widgets/tools/artifacts, new claims, human input). */
  progressVersion: number
  recentTurns: TeamBounceEntry[]
  completedAttemptIds: string[]
  /** All attemptIds dispatched in this room (used to reject unknown/forged adapter callbacks). */
  knownAttemptIds: string[]
  updatedAt: number
}

export interface TeamEventBase {
  eventId: string
  roomId: string
  seq: number
  at: number
}

export interface TaskCreatedEvent extends TeamEventBase {
  type: 'TaskCreated'
  taskId: string
  brief: string
  epoch: number
  members?: TeamMemberInfo[]
  routingMode?: TeamRoutingIntentMode
}

export interface WaveDispatchedTarget {
  botId: string
  name: string
  ask?: string
  claimKey?: string
  claimLabel?: string
  sessionId?: string
  itemId: string
  attemptId: string
  expiresAt: number
}

export interface WaveDispatchedEvent extends TeamEventBase {
  type: 'WaveDispatched'
  taskId: string
  epoch: number
  wave: number
  attemptId: string
  targets: WaveDispatchedTarget[]
  skipped?: TeamSkippedTarget[]
  reason?: string
}

export interface PeerInterimEvent extends TeamEventBase {
  type: 'PeerInterim'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  botName: string
  messageId?: string
  text: string
  lifecycle: 'interim' | 'unknown'
  sessionId?: string
}

export interface PeerCompletedEvent extends TeamEventBase {
  type: 'PeerCompleted'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  botName: string
  messageId: string
  text: string
  lifecycle: 'completed' | 'unknown'
  hasUsableOutput: boolean
  artifacts?: string[]
  sessionId?: string
  media?: unknown[]
  widgets?: unknown[]
  richWidgets?: unknown[]
  tools?: unknown[]
}

export interface PeerAsyncUpdateEvent extends TeamEventBase {
  type: 'PeerAsyncUpdate'
  taskId: string
  epoch: number
  botId: string
  botName: string
  messageId: string
  text: string
  sessionId?: string
  matchReason?: string
  media?: MuseMediaPartView[]
  widgets?: MuseOptionWidgetView[]
  richWidgets?: MuseRichWidgetView[]
  tools?: MuseToolCallView[]
}

export interface PeerFailedEvent extends TeamEventBase {
  type: 'PeerFailed'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  botName: string
  error: string
  reason?: 'crash' | 'no_output' | 'unavailable' | 'cancelled' | 'error'
}

export interface PeerHeartbeatEvent extends TeamEventBase {
  type: 'PeerHeartbeat'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  activityLabel?: string
}

export interface PeerTimedOutEvent extends TeamEventBase {
  type: 'PeerTimedOut'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  botName: string
  reason: string
}

export interface UserMessageEvent extends TeamEventBase {
  type: 'UserMessage'
  messageId: string
  author: string
  text: string
  routingMode?: TeamRoutingIntentMode
  references?: TeamReference[]
}

export interface ConductorDecisionEvent extends TeamEventBase {
  type: 'ConductorDecision'
  taskId?: string
  epoch: number
  decision: ConductorOutput
  rawDecision?: ConductorOutput
  provider: string
  fallbackUsed?: boolean
  validationNotes?: string[]
  overriddenAction?: ConductorAction
  skippedTargets?: TeamSkippedTarget[]
}

export interface ApprovalRequestedEvent extends TeamEventBase {
  type: 'ApprovalRequested'
  taskId: string
  epoch: number
  approvalId: string
  ownerBotId: string
  ownerName: string
  summary: string
  actionLabel?: string
  options?: string[]
}

export interface ApprovalGrantedEvent extends TeamEventBase {
  type: 'ApprovalGranted'
  taskId: string
  epoch: number
  approvalId: string
  ownerBotId: string
  option?: string
  note?: string
}

export interface ApprovalDeniedEvent extends TeamEventBase {
  type: 'ApprovalDenied'
  taskId: string
  epoch: number
  approvalId: string
  ownerBotId: string
  note?: string
}

export interface TaskFinishedEvent extends TeamEventBase {
  type: 'TaskFinished'
  taskId: string
  epoch: number
  nextEpoch?: number
  reason: string
  by: 'conductor' | 'user'
}

export interface RoomFrozenEvent extends TeamEventBase {
  type: 'RoomFrozen'
  taskId?: string
  epoch: number
  nextEpoch: number
  reason: string
  voidedApprovalIds: string[]
  cancelledAttemptIds: string[]
}

export interface PeerSkippedEvent extends TeamEventBase {
  type: 'PeerSkipped'
  taskId: string
  epoch: number
  botId: string
  botName: string
  reason?: string
}

export interface RoomRosterSyncedEvent extends TeamEventBase {
  type: 'RoomRosterSynced'
  members: TeamMemberInfo[]
  brief?: string
}

export interface LeaseAcquiredEvent extends TeamEventBase {
  type: 'LeaseAcquired'
  taskId: string
  epoch: number
  key: string
  label: string
  ownerBotId: string
  ownerName: string
  attemptId?: string
  expiresAt: number
}

export interface LeaseReleasedEvent extends TeamEventBase {
  type: 'LeaseReleased'
  taskId: string
  epoch: number
  key: string
  ownerBotId: string
  reason?: string
}

/** A2A v1.0 task status for one attempt, dual-written beside the legacy Peer* events. */
export interface TaskStatusUpdatedEvent extends TeamEventBase {
  type: 'TaskStatusUpdated'
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  state: A2aTaskStateJson
  signalKind?: BotArkStatusSignal['kind']
  channel?: string
  final: boolean
}

export type TeamEvent =
  | TaskCreatedEvent
  | WaveDispatchedEvent
  | PeerInterimEvent
  | PeerCompletedEvent
  | PeerAsyncUpdateEvent
  | PeerFailedEvent
  | PeerHeartbeatEvent
  | PeerTimedOutEvent
  | UserMessageEvent
  | ConductorDecisionEvent
  | ApprovalRequestedEvent
  | ApprovalGrantedEvent
  | ApprovalDeniedEvent
  | TaskFinishedEvent
  | RoomFrozenEvent
  | PeerSkippedEvent
  | RoomRosterSyncedEvent
  | LeaseAcquiredEvent
  | LeaseReleasedEvent
  | TaskStatusUpdatedEvent

export type TeamUserIntent =
  | {
      type: 'user_message'
      roomId: string
      messageId?: string
      author?: string
      text: string
      routingMode?: TeamRoutingIntentMode
      references?: TeamReference[]
    }
  | { type: 'continue_goal'; roomId: string; text?: string }
  | { type: 'ask_team'; roomId: string; text: string }
  | { type: 'new_goal'; roomId: string; text: string }
  | { type: 'retry_peer'; roomId: string; botId: string }
  | { type: 'skip_peer'; roomId: string; botId: string }
  | { type: 'approve'; roomId: string; approvalId: string; option?: string; note?: string }
  | { type: 'deny'; roomId: string; approvalId: string; note?: string }
  | { type: 'freeze_room'; roomId: string; reason?: string }
  | { type: 'mark_done'; roomId: string; reason?: string }
  | { type: 'clear_room'; roomId: string }
  | { type: 'delete_room'; roomId: string }

export interface TeamExecuteTurnCommand {
  roomId: string
  roomTitle?: string
  taskId: string
  epoch: number
  wave: number
  attemptId: string
  member: TeamMemberInfo
  prompt: string
  ask?: string
  references?: TeamReference[]
}

export interface TeamCancelTurnCommand {
  roomId: string
  attemptId: string
  member: TeamMemberInfo
}

export type TeamAdapterCallbackEvent =
  | {
      type: 'interim'
      roomId: string
      taskId: string
      epoch: number
      attemptId: string
      botId: string
      botName: string
      messageId?: string
      text: string
      lifecycle: 'interim' | 'unknown'
      sessionId?: string
    }
  | {
      type: 'completed'
      roomId: string
      taskId: string
      epoch: number
      attemptId: string
      botId: string
      botName: string
      messageId: string
      text: string
      lifecycle: 'completed' | 'unknown'
      sessionId?: string
      artifacts?: string[]
      media?: unknown[]
      widgets?: unknown[]
      richWidgets?: unknown[]
      tools?: unknown[]
    }
  | {
      type: 'heartbeat'
      roomId: string
      taskId: string
      epoch: number
      attemptId: string
      botId: string
      activityLabel?: string
    }
  | {
      type: 'failed'
      roomId: string
      taskId: string
      epoch: number
      attemptId: string
      botId: string
      botName: string
      error: string
      reason?: 'crash' | 'no_output' | 'unavailable' | 'cancelled' | 'error'
    }

export interface TeamEngineBridge {
  getState(roomId: string): Promise<TeamRoomState | null>
  listStates(): Promise<TeamRoomState[]>
  syncRoster(roomId: string, members: TeamMemberInfo[], brief?: string): Promise<TeamRoomState>
  sendIntent(intent: TeamUserIntent): Promise<TeamRoomState>
  reportAdapterEvent(event: TeamAdapterCallbackEvent): void
  ackExecuteTurn?(attemptId: string, result: { accepted: boolean; error?: string }): void
  notifyRendererReady?(mounted: boolean): void
  /** diag: per-account reasons, trace-only (never used for control flow). */
  updateAvailability?(unavailableKeys: string[], diag?: Record<string, string[]>): void
  getConductorSettings?(): Promise<ConductorSettings>
  setConductorSettings?(settings: Partial<ConductorSettings>): Promise<ConductorSettings>
  onStateChanged(listener: (state: TeamRoomState) => void): () => void
  onExecuteTurn(listener: (cmd: TeamExecuteTurnCommand) => void): () => void
  onCancelTurn(listener: (cmd: TeamCancelTurnCommand) => void): () => void
}

const IN_FLIGHT_TOOL_STATUS_RE =
  /^(running|pending|active|started|in_progress|queued|waiting_for_input|awaiting_input)$/i

/**
 * Returns true if a structured tools array contains any tool whose status
 * indicates it is still running or pending (never inspects prose text).
 */
export function hasInFlightTools(tools?: readonly unknown[]): boolean {
  if (!Array.isArray(tools) || tools.length === 0) return false
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    const status = (tool as { status?: unknown }).status
    if (typeof status === 'string' && IN_FLIGHT_TOOL_STATUS_RE.test(status.trim())) {
      return true
    }
  }
  return false
}

export function runningToolActivityLabel(tools?: readonly unknown[]): string | undefined {
  if (!Array.isArray(tools)) return undefined
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    const rec = tool as { status?: unknown; name?: unknown }
    if (typeof rec.status === 'string' && IN_FLIGHT_TOOL_STATUS_RE.test(rec.status.trim())) {
      const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : 'tool'
      return `Running ${name}`
    }
  }
  return undefined
}

/**
 * Formats structured active-bot working status for room headers/strips
 * (e.g. "Hark · using browser" or "Hark · using browser, Grok · searching").
 * Driven strictly by structured activity labels, never message prose.
 */
export function formatRoomWorkingActivity(
  entries: readonly { name: string; activity?: string }[]
): string | undefined {
  const parts: string[] = []
  for (const entry of entries) {
    const activity = entry.activity?.trim()
    if (!activity) continue
    parts.push(`${entry.name} · ${activity}`)
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}
