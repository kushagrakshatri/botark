import type {
  TeamEvent,
  TeamLease,
  TeamRoomMessage,
  TeamRoomState,
  TeamTaskItem
} from '@shared/teamEngine'

const MAX_COMPLETED_ATTEMPTS = 256
const MAX_RECENT_TURNS = 32
const MAX_STALE_NOTES = 64
const MAX_BOARD_ITEMS = 64

export function normalizeClaimKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
}

export function createInitialTeamRoomState(roomId: string): TeamRoomState {
  return {
    roomId,
    seq: 0,
    epoch: 0,
    frozen: false,
    phase: 'idle',
    brief: '',
    wave: 0,
    waveDispatchCount: 0,
    members: [],
    items: [],
    leases: [],
    messages: [],
    staleNotes: [],
    decisions: [],
    openQuestions: [],
    artifacts: [],
    facts: [],
    recentTurns: [],
    completedAttemptIds: [],
    updatedAt: 0
  }
}

export function getInFlightItems(state: TeamRoomState): TeamTaskItem[] {
  return state.items.filter(
    (item) =>
      item.epoch === state.epoch &&
      (item.status === 'running' || item.status === 'background')
  )
}

export function getActiveLeases(state: TeamRoomState, now: number): TeamLease[] {
  return state.leases.filter(
    (lease) => lease.epoch === state.epoch && lease.expiresAt > now
  )
}

export function isAttemptInFlight(
  state: TeamRoomState,
  attemptId: string,
  botId: string
): boolean {
  return state.items.some(
    (item) =>
      item.epoch === state.epoch &&
      item.attemptId === attemptId &&
      item.ownerBotId === botId &&
      (item.status === 'running' || item.status === 'background')
  )
}

function appendUnique(existing: readonly string[], incoming: readonly string[] | undefined, max = 64): string[] {
  if (!incoming || incoming.length === 0) return [...existing]
  const seen = new Set(existing.map((v) => v.toLowerCase()))
  const next = [...existing]
  for (const raw of incoming) {
    const cleaned = raw.trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    next.push(cleaned)
  }
  return next.length > max ? next.slice(-max) : next
}

function pushStaleNote(state: TeamRoomState, note: TeamRoomMessage): TeamRoomMessage[] {
  const next = [...state.staleNotes, note]
  return next.length > MAX_STALE_NOTES ? next.slice(-MAX_STALE_NOTES) : next
}

function capItems(items: TeamTaskItem[]): TeamTaskItem[] {
  return items.length > MAX_BOARD_ITEMS ? items.slice(-MAX_BOARD_ITEMS) : items
}

function summarizeText(text: string, fallback: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return fallback
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine
}

/**
 * Pure reducer state machine over append-only room events.
 * Zero side effects; deterministic replay from event log.
 */
export function reduceTeamEvent(state: TeamRoomState, event: TeamEvent): TeamRoomState {
  const baseSeq = Math.max(state.seq, event.seq)
  const baseUpdatedAt = Math.max(state.updatedAt, event.at)

  switch (event.type) {
    case 'RoomRosterSynced': {
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        members: event.members.map((m) => ({ ...m })),
        ...(event.brief !== undefined && !state.brief ? { brief: event.brief } : {})
      }
    }

    case 'UserMessage': {
      const msg: TeamRoomMessage = {
        id: event.messageId,
        author: event.author,
        text: event.text,
        createdAt: event.at,
        ...(event.references?.length ? { references: event.references } : {})
      }
      const alreadyExists = state.messages.some((m) => m.id === msg.id)
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        messages: alreadyExists ? state.messages : [...state.messages, msg]
      }
    }

    case 'TaskCreated': {
      const nextEpoch = Math.max(state.epoch, event.epoch)
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        epoch: nextEpoch,
        frozen: false,
        frozenReason: undefined,
        frozenAt: undefined,
        phase: 'executing',
        taskId: event.taskId,
        brief: event.brief,
        wave: 0,
        waveStartedAt: event.at,
        waveDispatchCount: 0,
        members: event.members ? event.members.map((m) => ({ ...m })) : state.members,
        // Drop items/leases from previous tasks/epochs so stale items never freeze new tasks
        items: [],
        leases: [],
        pendingApproval: undefined,
        waitingUserReason: undefined,
        waitingUserOptions: undefined,
        decisions: [],
        openQuestions: [],
        artifacts: [],
        facts: [],
        recentTurns: []
      }
    }

    case 'WaveDispatched': {
      // Epoch fencing: ignore dispatches for superseded epochs
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const waveChanged = event.wave !== state.wave
      const newItems: TeamTaskItem[] = []
      const replacedBotIds = new Set<string>()
      const newLeases: TeamLease[] = []

      for (const target of event.targets) {
        replacedBotIds.add(target.botId)
        newItems.push({
          id: target.itemId,
          taskId: event.taskId,
          epoch: event.epoch,
          wave: event.wave,
          attemptId: target.attemptId,
          ownerBotId: target.botId,
          ownerName: target.name,
          ...(target.ask ? { ask: target.ask } : {}),
          summary: target.ask ? summarizeText(target.ask, 'Working') : 'Working',
          status: 'running',
          lifecycle: 'unknown',
          ...(target.claimKey ? { claimKey: normalizeClaimKey(target.claimKey) } : {}),
          ...(target.claimLabel ? { claimLabel: target.claimLabel } : {}),
          ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          artifactUrls: [],
          startedAt: event.at,
          lastHeartbeatAt: event.at,
          expiresAt: target.expiresAt,
          updatedAt: event.at
        })
        if (target.claimKey) {
          const normKey = normalizeClaimKey(target.claimKey)
          if (normKey) {
            newLeases.push({
              key: normKey,
              label: target.claimLabel || target.claimKey,
              ownerBotId: target.botId,
              ownerName: target.name,
              attemptId: target.attemptId,
              taskId: event.taskId,
              epoch: event.epoch,
              acquiredAt: event.at,
              expiresAt: target.expiresAt
            })
          }
        }
      }

      // Keep prior items except supersede older failed/stuck/no_output/pending items for re-dispatched bots
      const keptItems = state.items.filter(
        (item) =>
          !(
            replacedBotIds.has(item.ownerBotId) &&
            (item.status === 'failed' ||
              item.status === 'stuck' ||
              item.status === 'no_output' ||
              item.status === 'pending')
          )
      )

      const newLeaseKeys = new Set(newLeases.map((l) => l.key))
      const keptLeases = state.leases.filter(
        (l) => l.epoch === event.epoch && !newLeaseKeys.has(l.key)
      )

      const factCount = state.artifacts.length + state.facts.length
      const nextRecentTurns = [
        ...state.recentTurns,
        ...event.targets.map((t) => ({ botId: t.botId, at: event.at, factCount }))
      ].slice(-MAX_RECENT_TURNS)

      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        frozen: false,
        frozenReason: undefined,
        frozenAt: undefined,
        phase: 'executing',
        taskId: event.taskId,
        wave: event.wave,
        waveStartedAt: waveChanged || !state.waveStartedAt ? event.at : state.waveStartedAt,
        waveDispatchCount: waveChanged
          ? event.targets.length
          : state.waveDispatchCount + event.targets.length,
        items: capItems([...keptItems, ...newItems]),
        leases: [...keptLeases, ...newLeases],
        waitingUserReason: undefined,
        waitingUserOptions: undefined,
        lastDispatch: {
          wave: event.wave,
          epoch: event.epoch,
          attemptId: event.attemptId,
          at: event.at,
          dispatched: event.targets.map((t) => ({
            botId: t.botId,
            name: t.name,
            ...(t.ask ? { ask: t.ask } : {})
          })),
          skipped: event.skipped ?? []
        },
        recentTurns: nextRecentTurns
      }
    }

    case 'PeerInterim': {
      // Epoch fencing: stale epoch replies are recorded as notes only and never mutate active state.
      if (event.epoch < state.epoch) {
        if (!event.text.trim()) return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
        const note: TeamRoomMessage = {
          id: event.messageId || `stale_${event.eventId}`,
          author: event.botName,
          authorBotId: event.botId,
          text: event.text,
          createdAt: event.at,
          staleNote: true,
          epoch: event.epoch,
          attemptId: event.attemptId,
          lifecycle: event.lifecycle
        }
        return {
          ...state,
          seq: baseSeq,
          updatedAt: baseUpdatedAt,
          staleNotes: pushStaleNote(state, note)
        }
      }

      if (state.completedAttemptIds.includes(event.attemptId)) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }

      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        if (item.status !== 'running' && item.status !== 'background') return item
        return {
          ...item,
          lifecycle: event.lifecycle,
          lastHeartbeatAt: event.at,
          updatedAt: event.at,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          ...(event.text.trim() ? { summary: summarizeText(event.text, item.summary) } : {})
        }
      })

      const members = event.sessionId
        ? state.members.map((m) =>
            m.botId === event.botId ? { ...m, sessionId: event.sessionId } : m
          )
        : state.members

      let messages = state.messages
      if (event.text.trim()) {
        const msgId = event.messageId || `interim_${event.eventId}`
        if (!messages.some((m) => m.id === msgId)) {
          messages = [
            ...messages,
            {
              id: msgId,
              author: event.botName,
              authorBotId: event.botId,
              text: event.text,
              createdAt: event.at,
              epoch: event.epoch,
              attemptId: event.attemptId,
              lifecycle: event.lifecycle
            }
          ]
        }
      }

      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        members,
        messages
      }
    }

    case 'PeerHeartbeat': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        if (item.status !== 'running' && item.status !== 'background') return item
        return {
          ...item,
          lastHeartbeatAt: event.at,
          updatedAt: event.at,
          ...(event.activityLabel ? { summary: event.activityLabel } : {})
        }
      })
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items
      }
    }

    case 'PeerCompleted': {
      // Epoch fencing: replies from a superseded epoch become notes only.
      if (event.epoch < state.epoch) {
        const note: TeamRoomMessage = {
          id: event.messageId || `stale_${event.eventId}`,
          author: event.botName,
          authorBotId: event.botId,
          text: event.text || '(empty stale reply)',
          createdAt: event.at,
          staleNote: true,
          epoch: event.epoch,
          attemptId: event.attemptId,
          lifecycle: event.lifecycle
        }
        return {
          ...state,
          seq: baseSeq,
          updatedAt: baseUpdatedAt,
          staleNotes: pushStaleNote(state, note)
        }
      }

      // Duplicate completion idempotency: ignore if this attempt already completed.
      if (state.completedAttemptIds.includes(event.attemptId)) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }

      const completedAttemptIds = [...state.completedAttemptIds, event.attemptId].slice(
        -MAX_COMPLETED_ATTEMPTS
      )

      const nextArtifacts = appendUnique(state.artifacts, event.artifacts)
      const nextFacts = appendUnique(state.facts, event.facts)

      let matchedItem = false
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        matchedItem = true
        if (!event.hasUsableOutput) {
          return {
            ...item,
            status: 'no_output' as const,
            lifecycle: event.lifecycle,
            noOutput: true,
            summary: 'Finished without a result',
            error: 'Finished without a result',
            updatedAt: event.at,
            ...(event.sessionId ? { sessionId: event.sessionId } : {})
          }
        }
        return {
          ...item,
          status: 'done' as const,
          lifecycle: event.lifecycle,
          noOutput: false,
          timedOut: false,
          error: undefined,
          summary: summarizeText(event.text, 'Completed'),
          artifactUrls: appendUnique(item.artifactUrls, event.artifacts, 16),
          updatedAt: event.at,
          ...(event.sessionId ? { sessionId: event.sessionId } : {})
        }
      })

      // If no matching item existed (e.g. direct completion), ignore modifying items unless matched.
      const finalItems = matchedItem ? items : state.items

      // Release leases bound to this attempt upon completion
      const leases = state.leases.filter((l) => l.attemptId !== event.attemptId)

      const members = event.sessionId
        ? state.members.map((m) =>
            m.botId === event.botId ? { ...m, sessionId: event.sessionId } : m
          )
        : state.members

      const messages = [...state.messages]
      if (!event.hasUsableOutput) {
        messages.push({
          id: event.messageId || `noout_${event.eventId}`,
          author: 'BotArk',
          notice: true,
          text: `${event.botName} finished without a result. Retry or Skip to continue.`,
          createdAt: event.at,
          epoch: event.epoch,
          attemptId: event.attemptId
        })
      } else if (!messages.some((m) => m.id === event.messageId)) {
        messages.push({
          id: event.messageId,
          author: event.botName,
          authorBotId: event.botId,
          text: event.text,
          createdAt: event.at,
          epoch: event.epoch,
          attemptId: event.attemptId,
          lifecycle: event.lifecycle,
          ...(event.media?.length ? { media: event.media } : {}),
          ...(event.widgets?.length ? { widgets: event.widgets } : {}),
          ...(event.richWidgets?.length ? { richWidgets: event.richWidgets } : {}),
          ...(event.tools?.length ? { tools: event.tools } : {})
        })
      }

      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items: finalItems,
        leases,
        members,
        messages,
        artifacts: nextArtifacts,
        facts: nextFacts,
        completedAttemptIds
      }
    }

    case 'PeerFailed': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        const status = event.reason === 'no_output' ? ('no_output' as const) : ('failed' as const)
        return {
          ...item,
          status,
          noOutput: event.reason === 'no_output',
          error: event.error,
          summary: event.reason === 'no_output' ? 'Finished without a result' : event.error || 'Failed',
          updatedAt: event.at
        }
      })
      const leases = state.leases.filter((l) => l.attemptId !== event.attemptId)
      const notice: TeamRoomMessage = {
        id: `fail_${event.eventId}`,
        author: 'BotArk',
        notice: true,
        text: `${event.botName} failed: ${event.error}`,
        createdAt: event.at,
        epoch: event.epoch,
        attemptId: event.attemptId
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        leases,
        messages: [...state.messages, notice]
      }
    }

    case 'PeerTimedOut': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        return {
          ...item,
          status: 'stuck' as const,
          timedOut: true,
          error: event.reason,
          summary: event.reason || 'Stuck / timed out',
          updatedAt: event.at
        }
      })
      const leases = state.leases.filter((l) => l.attemptId !== event.attemptId)
      const notice: TeamRoomMessage = {
        id: `timeout_${event.eventId}`,
        author: 'BotArk',
        notice: true,
        text: `${event.botName} is stuck (${event.reason}). Retry or Skip to continue.`,
        createdAt: event.at,
        epoch: event.epoch,
        attemptId: event.attemptId
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        leases,
        messages: [...state.messages, notice]
      }
    }

    case 'PeerSkipped': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const items = state.items.map((item) => {
        if (item.ownerBotId !== event.botId) return item
        if (
          item.status !== 'stuck' &&
          item.status !== 'failed' &&
          item.status !== 'no_output' &&
          item.status !== 'running' &&
          item.status !== 'background' &&
          item.status !== 'pending'
        ) {
          return item
        }
        return {
          ...item,
          status: 'skipped' as const,
          timedOut: false,
          noOutput: false,
          error: undefined,
          summary: event.reason || 'Skipped by user',
          updatedAt: event.at
        }
      })
      const leases = state.leases.filter((l) => l.ownerBotId !== event.botId)
      const notice: TeamRoomMessage = {
        id: `skip_${event.eventId}`,
        author: 'BotArk',
        notice: true,
        text: `Skipped ${event.botName} — continuing without them.`,
        createdAt: event.at,
        epoch: event.epoch
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        leases,
        messages: [...state.messages, notice]
      }
    }

    case 'ConductorDecision': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const effectiveAction = event.overriddenAction ?? event.decision.action
      const waitingUser = effectiveAction === 'ask_user'
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: waitingUser ? 'waiting_user' : state.phase,
        ...(waitingUser
          ? {
              waitingUserReason: event.decision.flag || 'Needs your input to continue'
            }
          : {}),
        lastDecision: {
          at: event.at,
          decision: event.decision,
          ...(event.rawDecision ? { rawDecision: event.rawDecision } : {}),
          provider: event.provider,
          ...(event.fallbackUsed ? { fallbackUsed: true } : {}),
          ...(event.validationNotes?.length ? { validationNotes: event.validationNotes } : {}),
          ...(event.overriddenAction ? { overriddenAction: event.overriddenAction } : {})
        }
      }
    }

    case 'ApprovalRequested': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: 'waiting_user',
        waitingUserReason: event.summary,
        waitingUserOptions: event.options,
        pendingApproval: {
          id: event.approvalId,
          taskId: event.taskId,
          epoch: event.epoch,
          ownerBotId: event.ownerBotId,
          ownerName: event.ownerName,
          summary: event.summary,
          ...(event.actionLabel ? { actionLabel: event.actionLabel } : {}),
          ...(event.options?.length ? { options: event.options } : {}),
          createdAt: event.at
        }
      }
    }

    case 'ApprovalGranted': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const cleared = state.pendingApproval?.id === event.approvalId
      const text = `Approved${event.option ? `: ${event.option}` : ''}${event.note ? ` — ${event.note}` : ''}`
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: state.frozen ? 'frozen' : 'executing',
        pendingApproval: cleared ? undefined : state.pendingApproval,
        waitingUserReason: cleared ? undefined : state.waitingUserReason,
        waitingUserOptions: cleared ? undefined : state.waitingUserOptions,
        messages: [
          ...state.messages,
          {
            id: `appr_ok_${event.eventId}`,
            author: 'User',
            text,
            createdAt: event.at,
            epoch: event.epoch
          }
        ]
      }
    }

    case 'ApprovalDenied': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const cleared = state.pendingApproval?.id === event.approvalId
      const text = `Denied${event.note ? ` — ${event.note}` : ''}`
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: state.frozen ? 'frozen' : 'waiting_user',
        pendingApproval: cleared ? undefined : state.pendingApproval,
        waitingUserReason: cleared ? 'Approval denied' : state.waitingUserReason,
        waitingUserOptions: undefined,
        messages: [
          ...state.messages,
          {
            id: `appr_deny_${event.eventId}`,
            author: 'User',
            text,
            createdAt: event.at,
            epoch: event.epoch
          }
        ]
      }
    }

    case 'TaskFinished': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: 'done',
        pendingApproval: undefined,
        waitingUserReason: undefined,
        waitingUserOptions: undefined,
        leases: [],
        decisions: event.reason ? appendUnique(state.decisions, [event.reason], 24) : state.decisions
      }
    }

    case 'RoomFrozen': {
      const nextEpoch = Math.max(state.epoch + 1, event.nextEpoch)
      const items = state.items.map((item) => {
        if (item.status === 'running' || item.status === 'background' || item.status === 'pending') {
          return {
            ...item,
            status: 'failed' as const,
            error: 'Room frozen',
            summary: 'Stopped (room frozen)',
            updatedAt: event.at
          }
        }
        return item
      })
      const notice: TeamRoomMessage = {
        id: `freeze_${event.eventId}`,
        author: 'BotArk',
        notice: true,
        text: `Room frozen${event.reason ? `: ${event.reason}` : ''}. In-flight work cancelled and pending approvals voided.`,
        createdAt: event.at,
        epoch: nextEpoch
      }
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        epoch: nextEpoch,
        frozen: true,
        frozenReason: event.reason,
        frozenAt: event.at,
        phase: 'frozen',
        items,
        leases: [],
        pendingApproval: undefined,
        waitingUserReason: event.reason || 'Room frozen',
        waitingUserOptions: undefined,
        messages: [...state.messages, notice]
      }
    }

    case 'LeaseAcquired': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const normKey = normalizeClaimKey(event.key)
      if (!normKey) return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      const filtered = state.leases.filter(
        (l) => l.epoch === event.epoch && l.key !== normKey
      )
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        leases: [
          ...filtered,
          {
            key: normKey,
            label: event.label,
            ownerBotId: event.ownerBotId,
            ownerName: event.ownerName,
            ...(event.attemptId ? { attemptId: event.attemptId } : {}),
            taskId: event.taskId,
            epoch: event.epoch,
            acquiredAt: event.at,
            expiresAt: event.expiresAt
          }
        ]
      }
    }

    case 'LeaseReleased': {
      if (event.epoch < state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const normKey = normalizeClaimKey(event.key)
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        leases: state.leases.filter(
          (l) => !(l.key === normKey && l.ownerBotId === event.ownerBotId)
        )
      }
    }
  }
}

export function replayTeamEvents(
  roomId: string,
  events: readonly TeamEvent[]
): TeamRoomState {
  let state = createInitialTeamRoomState(roomId)
  for (const event of events) {
    state = reduceTeamEvent(state, event)
  }
  return state
}
