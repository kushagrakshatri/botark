import type {
  MobileSyncedRoom,
  MobileSyncedRoomBoard,
  MobileSyncedRoomBoardItemStatus,
  MobileSyncedRoomBoardPhase,
  MobileSyncedRoomMessage,
  MobileSyncedRoomPendingApproval,
  MobileSyncedRoomTaskCounts
} from '@shared/mobileSync'
import {
  sanitizeMobileMedia,
  sanitizeMobileOptionWidgets,
  sanitizeMobileRichWidgets,
  sanitizeMobileTools
} from '@shared/mobileWidgets'
import type { TeamItemStatus, TeamRoomState } from '@shared/teamEngine'
import { getInFlightItems } from './reducer'

function mapItemStatusToMobile(status: TeamItemStatus): MobileSyncedRoomBoardItemStatus {
  switch (status) {
    case 'pending':
    case 'running':
    case 'background':
    case 'done':
    case 'failed':
    case 'stuck':
    case 'no_output':
    case 'skipped':
      return status
  }
}

function mapPhaseToMobile(state: TeamRoomState): MobileSyncedRoomBoardPhase {
  if (state.frozen) return 'frozen'
  if (state.pendingApproval) return 'waiting_user'
  switch (state.phase) {
    case 'done':
      return 'done'
    case 'executing':
      return 'executing'
    case 'waiting_user':
      return 'waiting_user'
    case 'frozen':
      return 'frozen'
    case 'idle':
      return 'idle'
  }
}

export function projectTeamStateToMobileBoard(
  state: TeamRoomState
): MobileSyncedRoomBoard | undefined {
  if (!state.taskId) return undefined
  const checkpointReasons: string[] = []
  if (state.frozen) {
    checkpointReasons.push(state.frozenReason || 'Room frozen')
  } else if (state.pendingApproval) {
    checkpointReasons.push(`${state.pendingApproval.ownerName}: ${state.pendingApproval.summary}`)
  } else if (state.waitingUserReason) {
    checkpointReasons.push(state.waitingUserReason)
  }

  const waitingUserReason =
    typeof state.waitingUserReason === 'string' && state.waitingUserReason.trim()
      ? state.waitingUserReason.trim()
      : undefined
  const waitingUserOptions = Array.isArray(state.waitingUserOptions)
    ? state.waitingUserOptions
        .filter((opt): opt is string => typeof opt === 'string' && Boolean(opt.trim()))
        .map((opt) => opt.trim())
        .slice(0, 12)
    : undefined

  let pendingApproval: MobileSyncedRoomPendingApproval | undefined
  if (state.pendingApproval) {
    const options = Array.isArray(state.pendingApproval.options)
      ? state.pendingApproval.options
          .filter((opt): opt is string => typeof opt === 'string' && Boolean(opt.trim()))
          .map((opt) => opt.trim())
          .slice(0, 12)
      : undefined
    pendingApproval = {
      id: state.pendingApproval.id,
      ownerBotId: state.pendingApproval.ownerBotId,
      ownerName: state.pendingApproval.ownerName,
      summary: state.pendingApproval.summary,
      ...(state.pendingApproval.actionLabel?.trim()
        ? { actionLabel: state.pendingApproval.actionLabel.trim() }
        : {}),
      ...(options && options.length > 0 ? { options } : {}),
      createdAt: state.pendingApproval.createdAt
    }
  }

  const conductorFlag =
    typeof state.lastDecision?.decision.flag === 'string' && state.lastDecision.decision.flag.trim()
      ? state.lastDecision.decision.flag.trim()
      : undefined
  const conductorFallback =
    typeof state.lastDecision?.fallbackUsed === 'boolean'
      ? state.lastDecision.fallbackUsed
      : undefined

  return {
    taskId: state.taskId,
    brief: state.brief,
    phase: mapPhaseToMobile(state),
    wave: state.wave,
    items: state.items.slice(-32).map((item) => ({
      id: item.id,
      ownerBotId: item.ownerBotId,
      ownerName: item.ownerName,
      summary: item.summary,
      status: mapItemStatusToMobile(item.status),
      ...(item.artifactUrls[0] ? { artifactUrl: item.artifactUrls[0] } : {}),
      updatedAt: item.updatedAt
    })),
    decisions: state.decisions.slice(-24),
    openQuestions: state.openQuestions.slice(-24),
    ...(checkpointReasons.length > 0
      ? {
          checkpoint: {
            kind:
              state.pendingApproval || state.phase === 'waiting_user'
                ? ('needs_user' as const)
                : ('checkpoint' as const),
            at: state.updatedAt,
            reasons: checkpointReasons.slice(0, 10)
          }
        }
      : {}),
    ...(state.frozen ? { frozen: true } : {}),
    ...(waitingUserReason ? { waitingUserReason } : {}),
    ...(waitingUserOptions && waitingUserOptions.length > 0 ? { waitingUserOptions } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(conductorFlag ? { conductorFlag } : {}),
    ...(conductorFallback !== undefined ? { conductorFallback } : {}),
    updatedAt: state.updatedAt
  }
}

function mapTeamMessageToMobile(msg: TeamRoomState['messages'][number]): MobileSyncedRoomMessage {
  const media = sanitizeMobileMedia(msg.media)
  const richWidgets = sanitizeMobileRichWidgets(msg.richWidgets)
  const widgets = sanitizeMobileOptionWidgets(msg.widgets)
  const tools = sanitizeMobileTools(msg.tools)
  return {
    id: msg.id,
    author: msg.author,
    text: typeof msg.text === 'string' ? msg.text : '',
    ...(msg.authorBotId ? { authorBotId: msg.authorBotId } : {}),
    ...(msg.notice ? { notice: true } : {}),
    ...(msg.references?.length ? { references: msg.references } : {}),
    ...(media ? { media } : {}),
    ...(richWidgets ? { richWidgets } : {}),
    ...(widgets ? { widgets } : {}),
    ...(tools ? { tools } : {}),
    createdAt: msg.createdAt
  }
}

function computeAuthoritativeTaskCounts(state: TeamRoomState): MobileSyncedRoomTaskCounts {
  let open = 0
  let working = 0
  let done = 0
  let failed = 0
  for (const item of state.items) {
    switch (item.status) {
      case 'running':
      case 'background':
        open += 1
        working += 1
        break
      case 'pending':
        open += 1
        break
      case 'done':
        done += 1
        break
      case 'failed':
      case 'stuck':
      case 'no_output':
        failed += 1
        break
      case 'skipped':
        break
    }
  }
  return {
    open,
    working,
    done,
    failed,
    total: state.items.length
  }
}

/**
 * Overlays authoritative main-process TeamEngine state onto a MobileSyncedRoom
 * so Android/iOS companion clients always reflect main-process engine state.
 */
export function overlayTeamStateOnMobileRoom(
  room: MobileSyncedRoom,
  engineState: TeamRoomState
): MobileSyncedRoom {
  if (room.mode !== 'team' || room.coordinatorId) return room
  const inFlight = getInFlightItems(engineState)
  const activeSpeakers = [...new Set(inFlight.map((i) => i.ownerName))]
  const board = projectTeamStateToMobileBoard(engineState)
  const taskCounts = computeAuthoritativeTaskCounts(engineState)

  const engineMsgIds = new Set(engineState.messages.map((m) => m.id))
  const mergedMessages =
    engineState.messages.length > 0
      ? [
          ...room.messages.filter((m) => !engineMsgIds.has(m.id)),
          ...engineState.messages.map(mapTeamMessageToMobile)
        ]
          .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
          .slice(-60)
      : room.messages

  return {
    ...room,
    goal: engineState.brief || room.goal,
    isFinal: engineState.phase === 'done',
    running: inFlight.length > 0 && !engineState.frozen,
    speaker: activeSpeakers.length > 0 ? activeSpeakers.join(', ') : undefined,
    activeSpeakers: activeSpeakers.length > 0 ? activeSpeakers : undefined,
    taskCounts,
    ...(board ? { board } : {}),
    messages: mergedMessages,
    updatedAtMs: Math.max(room.updatedAtMs, engineState.updatedAt)
  }
}

export function overlayTeamStatesOnMobileRooms(
  rooms: readonly MobileSyncedRoom[] | undefined,
  getState: (roomId: string) => TeamRoomState | null
): MobileSyncedRoom[] | undefined {
  if (!rooms) return undefined
  let changed = false
  const next = rooms.map((room) => {
    if (room.mode !== 'team' || room.coordinatorId) return room
    const engineState = getState(room.id)
    if (!engineState || engineState.seq === 0) return room
    changed = true
    return overlayTeamStateOnMobileRoom(room, engineState)
  })
  return changed ? next : [...rooms]
}
