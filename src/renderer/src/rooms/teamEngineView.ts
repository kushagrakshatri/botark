import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import type {
  TeamAdapterCallbackEvent,
  TeamCancelTurnCommand,
  TeamEngineBridge,
  TeamExecuteTurnCommand,
  TeamItemStatus,
  TeamMemberInfo,
  TeamRoomState
} from '@shared/teamEngine'
import { getBridge } from '@/lib/bridge'
import { useBotStore } from '@/store/botStore'
import { cancelPlatformTurn } from '@/store/platformCancel'
import type { ChatMediaPart, ChatOptionWidget, ChatRichWidget, ChatToolCall } from '@/types'
import type {
  CollabRoom,
  RoomBoard,
  RoomBoardItem,
  RoomBoardItemStatus,
  RoomBoardPhase,
  RoomMember,
  RoomMessage
} from './model'

let testBridgeOverride: TeamEngineBridge | null = null

export function setTeamBridgeOverrideForTests(bridge: TeamEngineBridge | null): void {
  testBridgeOverride = bridge
}

export function getTeamBridge(): TeamEngineBridge | undefined {
  if (testBridgeOverride) return testBridgeOverride
  return getBridge()?.team
}

export function toTeamMemberInfo(members: readonly RoomMember[]): TeamMemberInfo[] {
  return members.map((m) => ({
    botId: m.botId,
    accountId: m.accountId,
    platform: m.platform,
    name: m.name,
    ...(m.agentId ? { agentId: m.agentId } : {}),
    ...(m.sessionId ? { sessionId: m.sessionId } : {})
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

export function activeSpeakersFromTeamState(state: TeamRoomState): string[] {
  if (state.frozen) return []
  const names = state.items
    .filter(
      (item) =>
        item.epoch === state.epoch &&
        (item.status === 'running' || item.status === 'background')
    )
    .map((item) => item.ownerName)
  return [...new Set(names)]
}

const activeControllers = new Map<string, AbortController>()
const activeTurnMeta = new Map<string, TeamExecuteTurnCommand>()
/** Tracks turns that returned interim/noReply and are awaiting a late adapter completion. */
const awaitingLateTurns = new Map<
  string,
  { cmd: TeamExecuteTurnCommand; conversationId: string; sessionId?: string }
>()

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

export function forwardTeamHeartbeat(accountId: string, sessionId: string | undefined, activityLabel?: string): void {
  const bridge = getTeamBridge()
  if (!bridge || !accountId) return
  for (const entry of awaitingLateTurns.values()) {
    if (entry.cmd.member.accountId !== accountId) continue
    if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue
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
 * Forwards a late adapter message for an in-flight team turn using ONLY authoritative
 * `turnLifecycle` ('interim' | 'completed' | undefined -> 'unknown').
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
  if (!bridge) return false
  const matches: Array<{ attemptId: string; cmd: TeamExecuteTurnCommand; sessionId?: string }> = []
  for (const [attemptId, entry] of awaitingLateTurns.entries()) {
    if (entry.cmd.member.accountId !== params.accountId) continue
    const convMatch = Boolean(params.conversationId && entry.conversationId === params.conversationId)
    const sessMatch = Boolean(params.sessionId && entry.sessionId && entry.sessionId === params.sessionId)
    if (convMatch || sessMatch) {
      matches.push({ attemptId, cmd: entry.cmd, sessionId: params.sessionId || entry.sessionId })
    }
  }
  if (matches.length !== 1) return false
  const match = matches[0]!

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
      text: params.text,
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
    text: params.text,
    lifecycle: params.turnLifecycle === 'interim' ? 'interim' : 'unknown',
    ...(match.sessionId ? { sessionId: match.sessionId } : {})
  })
  return true
}

export function clearTeamViewRuntimeForTests(): void {
  for (const c of activeControllers.values()) c.abort()
  activeControllers.clear()
  activeTurnMeta.clear()
  awaitingLateTurns.clear()
}

/**
 * Executes a single adapter turn dispatched by the main-process TeamEngine.
 * Uses ONLY authoritative adapter lifecycle signals (`turnLifecycle`: 'interim' | 'completed' | undefined -> 'unknown').
 * ZERO prose-based ack or completion detection.
 */
export async function executeRendererTeamTurn(
  cmd: TeamExecuteTurnCommand,
  reportEvent: (event: TeamAdapterCallbackEvent) => void,
  onLiveReply?: (roomId: string, reply: RoomMessage | undefined) => void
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

  const controller = new AbortController()
  activeControllers.set(cmd.attemptId, controller)
  activeTurnMeta.set(cmd.attemptId, cmd)
  const { signal } = controller
  const conversationId = `team-turn-${cmd.attemptId}`
  let sessionId = cmd.member.sessionId
  let sawInterimOnly = false
  let completedMessage: IncomingMessage | undefined
  let unknownMessage: IncomingMessage | undefined

  const unsub = adapter.subscribe((event) => {
    if (signal.aborted) return
    if (event.type === 'activity' && event.accountId === cmd.member.accountId) {
      if (event.sessionId && !sessionId) sessionId = event.sessionId
      if (event.activity.busy) {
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
      if (event.sessionId && !sessionId) sessionId = event.sessionId
      reportEvent({
        type: 'heartbeat',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId
      })
      if (onLiveReply && event.text) {
        onLiveReply(cmd.roomId, {
          id: event.messageId,
          author: cmd.member.name,
          authorBotId: cmd.member.botId,
          text: event.text,
          createdAt: Date.now()
        })
      }
      return
    }
    if (event.type === 'message' && event.message.accountId === cmd.member.accountId) {
      const msg = event.message
      const matches =
        msg.conversationId === conversationId ||
        Boolean(sessionId && msg.sessionId && msg.sessionId === sessionId)
      if (!matches) return
      if (msg.sessionId && !sessionId) sessionId = msg.sessionId

      if (msg.turnLifecycle === 'interim') {
        sawInterimOnly = true
        reportEvent({
          type: 'interim',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          messageId: msg.id,
          text: msg.text,
          lifecycle: 'interim',
          ...(sessionId ? { sessionId } : {})
        })
      } else if (msg.turnLifecycle === 'completed') {
        sawInterimOnly = false
        completedMessage = msg
      } else {
        // Adapter gave NO turnLifecycle signal: record lifecycle as 'unknown' without guessing from prose.
        unknownMessage = msg
      }
    }
  })

  try {
    const receipt = await adapter.sendMessage({
      conversationId,
      accountId: cmd.member.accountId,
      agentId: cmd.member.agentId,
      sessionId,
      text: cmd.prompt,
      signal
    })
    if (signal.aborted) return
    if (receipt.sessionId && !sessionId) sessionId = receipt.sessionId
    onLiveReply?.(cmd.roomId, undefined)

    if (completedMessage) {
      reportEvent({
        type: 'completed',
        roomId: cmd.roomId,
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: cmd.member.botId,
        botName: cmd.member.name,
        messageId: completedMessage.id,
        text: completedMessage.text,
        lifecycle: 'completed',
        ...(sessionId ? { sessionId } : {}),
        ...(completedMessage.media?.length ? { media: completedMessage.media } : {}),
        ...(completedMessage.widgets?.length ? { widgets: completedMessage.widgets } : {}),
        ...(completedMessage.richWidgets?.length ? { richWidgets: completedMessage.richWidgets } : {}),
        ...(completedMessage.tools?.length ? { tools: completedMessage.tools } : {})
      })
      return
    }

    if (sawInterimOnly) {
      // Adapter explicitly signaled 'interim' and has not yet emitted 'completed'.
      // Register for late correlated completion or timeout/reaper.
      awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
      return
    }

    if (unknownMessage) {
      // Adapter emitted a reply with NO turnLifecycle signal.
      // If receipt.noReply is true, keep it in-flight as unknown (rely on timeout + Retry/Skip).
      if (receipt.noReply) {
        awaitingLateTurns.set(cmd.attemptId, { cmd, conversationId, sessionId })
        reportEvent({
          type: 'interim',
          roomId: cmd.roomId,
          taskId: cmd.taskId,
          epoch: cmd.epoch,
          attemptId: cmd.attemptId,
          botId: cmd.member.botId,
          botName: cmd.member.name,
          messageId: unknownMessage.id,
          text: unknownMessage.text,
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
        messageId: unknownMessage.id,
        text: unknownMessage.text,
        lifecycle: 'unknown',
        ...(sessionId ? { sessionId } : {}),
        ...(unknownMessage.media?.length ? { media: unknownMessage.media } : {}),
        ...(unknownMessage.widgets?.length ? { widgets: unknownMessage.widgets } : {}),
        ...(unknownMessage.richWidgets?.length ? { richWidgets: unknownMessage.richWidgets } : {}),
        ...(unknownMessage.tools?.length ? { tools: unknownMessage.tools } : {})
      })
      return
    }

    if (receipt.noReply) {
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
    unsub()
    if (activeControllers.get(cmd.attemptId) === controller) {
      activeControllers.delete(cmd.attemptId)
      activeTurnMeta.delete(cmd.attemptId)
    }
  }
}
