import type {
  TeamEvent,
  TeamLease,
  TeamRoomMessage,
  TeamRoomState,
  TeamTaskItem
} from '@shared/teamEngine'

const MAX_COMPLETED_ATTEMPTS = 256
const MAX_KNOWN_ATTEMPTS = 512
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
    progressVersion: 0,
    recentTurns: [],
    completedAttemptIds: [],
    knownAttemptIds: [],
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
  if (state.staleNotes.some((existing) => existing.id === note.id)) {
    return state.staleNotes
  }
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
      const inActiveTask = Boolean(state.taskId && state.epoch > 0 && !state.frozen)
      const startNewWave =
        !alreadyExists &&
        (event.routingMode === 'continue' || (inActiveTask && state.wave > 0))
      const refreshInitialWave = !alreadyExists && inActiveTask && state.wave === 0
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        progressVersion: state.progressVersion + 1,
        ...(startNewWave
          ? {
              wave: Math.max(1, state.wave + 1),
              waveStartedAt: event.at,
              waveDispatchCount: 0,
              recentTurns: []
            }
          : refreshInitialWave
            ? {
                waveStartedAt: event.at,
                waveDispatchCount: 0,
                recentTurns: []
              }
            : {}),
        messages: alreadyExists ? state.messages : [...state.messages, msg]
      }
    }

    case 'TaskCreated': {
      const nextEpoch = Math.max(state.epoch, event.epoch)
      const messages = state.pendingApproval
        ? [
            ...state.messages,
            {
              id: `void_appr_${event.eventId}`,
              author: 'BotArk',
              notice: true,
              text: `Voided pending approval (${state.pendingApproval.ownerName}: ${state.pendingApproval.summary}) because a new task started.`,
              createdAt: event.at,
              epoch: nextEpoch
            }
          ]
        : state.messages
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
        messages,
        pendingApproval: undefined,
        waitingUserReason: undefined,
        waitingUserOptions: undefined,
        decisions: [],
        openQuestions: [],
        artifacts: [],
        progressVersion: state.progressVersion + 1,
        recentTurns: []
      }
    }

    case 'WaveDispatched': {
      // Epoch fencing: ignore dispatches for superseded or future epochs
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const isInitialWave = state.wave === 0
      const waveChanged = !isInitialWave && event.wave !== state.wave
      const newItems: TeamTaskItem[] = []
      const replacedBotIds = new Set<string>()
      const newLeases: TeamLease[] = []
      let addedNewClaim = false

      for (const target of event.targets) {
        replacedBotIds.add(target.botId)
        const normKey = target.claimKey ? normalizeClaimKey(target.claimKey) : ''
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
          ...(normKey ? { claimKey: normKey } : {}),
          ...(target.claimLabel ? { claimLabel: target.claimLabel } : {}),
          ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          artifactUrls: [],
          startedAt: event.at,
          lastHeartbeatAt: event.at,
          expiresAt: target.expiresAt,
          updatedAt: event.at
        })
        if (normKey) {
          const alreadyHeldByBot = state.leases.some(
            (l) => l.epoch === event.epoch && l.key === normKey && l.ownerBotId === target.botId
          )
          if (!alreadyHeldByBot) addedNewClaim = true
          newLeases.push({
            key: normKey,
            label: target.claimLabel || target.claimKey || normKey,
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

      const nextProgressVersion = addedNewClaim ? state.progressVersion + 1 : state.progressVersion
      const targetBotIds = event.targets.map((t) => t.botId)
      const targetsKey = [...targetBotIds].sort().join(',')
      const nextRecentTurns =
        targetBotIds.length > 0
          ? [
              ...state.recentTurns,
              {
                botId: targetBotIds[0]!,
                botIds: targetBotIds,
                targetsKey,
                at: event.at,
                progressVersion: nextProgressVersion
              }
            ].slice(-MAX_RECENT_TURNS)
          : state.recentTurns

      const knownAttemptIds = [
        ...state.knownAttemptIds,
        ...event.targets.map((t) => t.attemptId)
      ].slice(-MAX_KNOWN_ATTEMPTS)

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
        progressVersion: nextProgressVersion,
        recentTurns: nextRecentTurns,
        knownAttemptIds
      }
    }

    case 'PeerInterim': {
      if (event.epoch > state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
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

      const leases = state.leases.map((lease) =>
        lease.attemptId === event.attemptId
          ? { ...lease, expiresAt: Math.max(lease.expiresAt, event.at + 150_000) }
          : lease
      )

      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        leases,
        members,
        messages
      }
    }

    case 'TaskStatusUpdated': {
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      // Records the A2A state only; terminal outcomes still flow through PeerCompleted/PeerFailed.
      const items = state.items.map((item) =>
        item.attemptId === event.attemptId && item.ownerBotId === event.botId
          ? { ...item, a2aState: event.state }
          : item
      )
      return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt, items }
    }

    case 'PeerHeartbeat': {
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        if (item.status !== 'running' && item.status !== 'background') return item
        return {
          ...item,
          lastHeartbeatAt: event.at,
          updatedAt: event.at,
          ...(event.activityLabel
            ? { summary: event.activityLabel, activity: event.activityLabel }
            : {})
        }
      })
      const leases = state.leases.map((lease) =>
        lease.attemptId === event.attemptId
          ? { ...lease, expiresAt: Math.max(lease.expiresAt, event.at + 150_000) }
          : lease
      )
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        items,
        leases
      }
    }

    case 'PeerCompleted': {
      // Duplicate completion idempotency: ignore if this attempt already settled (even if epoch later advanced).
      if (state.completedAttemptIds.includes(event.attemptId)) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      // Epoch fencing: ignore future epochs; replies from a superseded epoch become notes only.
      if (event.epoch > state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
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

      const completedAttemptIds = [...state.completedAttemptIds, event.attemptId].slice(
        -MAX_COMPLETED_ATTEMPTS
      )

      const nextArtifacts = appendUnique(state.artifacts, event.artifacts)
      const hasStructuredProgress =
        nextArtifacts.length > state.artifacts.length ||
        Boolean(event.media?.length) ||
        Boolean(event.widgets?.length) ||
        Boolean(event.richWidgets?.length) ||
        Boolean(event.tools?.length)

      let matchedItem = false
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        matchedItem = true
        if (!event.hasUsableOutput) {
          return {
            ...item,
            status: 'no_output' as const,
            lifecycle: event.lifecycle,
            activity: undefined,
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
          activity: undefined,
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
      } else {
        const finalMessage: TeamRoomMessage = {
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
        }
        const existing = messages.findIndex((m) => m.id === event.messageId)
        if (existing < 0) {
          messages.push(finalMessage)
        } else {
          const previous = messages[existing]!
          // Main-process executors reuse the provider bubble id on terminal
          // completion. Upgrade the same attempt's interim message in place
          // (including authoritative text/media), rather than dropping the final.
          if (previous.attemptId === event.attemptId && previous.authorBotId === event.botId &&
              previous.epoch === event.epoch && previous.lifecycle !== 'completed') {
            messages[existing] = { ...finalMessage, createdAt: previous.createdAt }
          }
        }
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
        progressVersion: hasStructuredProgress ? state.progressVersion + 1 : state.progressVersion,
        completedAttemptIds
      }
    }

    case 'PeerAsyncUpdate': {
      if (
        event.epoch !== state.epoch ||
        state.frozen ||
        state.phase === 'done' ||
        state.phase === 'idle'
      ) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      if (state.messages.some((m) => m.id === event.messageId)) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const asyncMessage: TeamRoomMessage = {
        id: event.messageId,
        author: event.botName,
        authorBotId: event.botId,
        text: event.text,
        createdAt: event.at,
        epoch: event.epoch,
        lifecycle: 'completed',
        ...(event.media?.length ? { media: event.media } : {}),
        ...(event.widgets?.length ? { widgets: event.widgets } : {}),
        ...(event.richWidgets?.length ? { richWidgets: event.richWidgets } : {}),
        ...(event.tools?.length ? { tools: event.tools } : {})
      }
      const members = event.sessionId
        ? state.members.map((m) =>
            m.botId === event.botId ? { ...m, sessionId: event.sessionId } : m
          )
        : state.members
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        members,
        messages: [...state.messages, asyncMessage],
        progressVersion: state.progressVersion + 1
      }
    }

    case 'PeerFailed': {
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      // Dedupe failed like completed
      if (state.completedAttemptIds.includes(event.attemptId)) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const completedAttemptIds = [...state.completedAttemptIds, event.attemptId].slice(
        -MAX_COMPLETED_ATTEMPTS
      )
      const items = state.items.map((item) => {
        if (item.attemptId !== event.attemptId || item.ownerBotId !== event.botId) return item
        const status = event.reason === 'no_output' ? ('no_output' as const) : ('failed' as const)
        return {
          ...item,
          status,
          activity: undefined,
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
        completedAttemptIds,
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
          activity: undefined,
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
          activity: undefined,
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
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const effectiveAction = event.overriddenAction ?? event.decision.action
      const waitingUser = effectiveAction === 'ask_user'
      // A wait on a bot busy elsewhere (queued dispatch) keeps the room executing, not idle.
      const waitingInFlight =
        effectiveAction === 'wait' && !state.frozen &&
        (getInFlightItems(state).length > 0 || Boolean(event.skippedTargets?.some((t) => t.code === 'adapter_busy')))
      const messages = event.fallbackUsed
        ? [
            ...state.messages,
            {
              id: `fallback_${event.eventId}`,
              author: 'BotArk',
              notice: true,
              text: event.decision.flag
                ? `Conductor offline, using fallback (${event.decision.flag})`
                : 'Conductor offline, using fallback',
              createdAt: event.at,
              epoch: event.epoch
            }
          ]
        : state.messages
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: waitingUser ? 'waiting_user' : waitingInFlight ? 'executing' : state.phase,
        ...(waitingUser
          ? {
              waitingUserReason: event.decision.flag || 'Needs your input to continue',
              waitingUserOptions: event.decision.options?.length
                ? [...event.decision.options]
                : undefined
            }
          : waitingInFlight
            ? {
                waitingUserReason: undefined,
                waitingUserOptions: undefined
              }
            : {}),
        messages,
        lastDecision: {
          at: event.at,
          decision: event.decision,
          ...(event.rawDecision ? { rawDecision: event.rawDecision } : {}),
          provider: event.provider,
          ...(event.fallbackUsed ? { fallbackUsed: true } : {}),
          ...(event.validationNotes?.length ? { validationNotes: event.validationNotes } : {}),
          ...(event.overriddenAction ? { overriddenAction: event.overriddenAction } : {}),
          ...(event.skippedTargets?.length ? { skippedTargets: event.skippedTargets } : {})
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
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const cleared = state.pendingApproval?.id === event.approvalId
      const text = `Approved${event.option ? `: ${event.option}` : ''}${event.note ? ` — ${event.note}` : ''}`
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: state.frozen ? 'frozen' : 'executing',
        progressVersion: state.progressVersion + 1,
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
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const cleared = state.pendingApproval?.id === event.approvalId
      const text = `Denied${event.note ? ` — ${event.note}` : ''}`
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        phase: state.frozen ? 'frozen' : 'waiting_user',
        progressVersion: state.progressVersion + 1,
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
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const nextEpoch = Math.max(state.epoch + 1, event.nextEpoch ?? event.epoch + 1)
      const items = state.items.map((item) => {
        if (item.status === 'running' || item.status === 'background' || item.status === 'pending') {
          return {
            ...item,
            status: 'skipped' as const,
            summary: 'Stopped (task finished)',
            updatedAt: event.at
          }
        }
        return item
      })
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        epoch: nextEpoch,
        phase: 'done',
        items,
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
      if (event.epoch !== state.epoch) {
        return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      }
      const normKey = normalizeClaimKey(event.key)
      if (!normKey) return { ...state, seq: baseSeq, updatedAt: baseUpdatedAt }
      const alreadyHeldByBot = state.leases.some(
        (l) => l.epoch === event.epoch && l.key === normKey && l.ownerBotId === event.ownerBotId
      )
      const filtered = state.leases.filter(
        (l) => l.epoch === event.epoch && l.key !== normKey
      )
      return {
        ...state,
        seq: baseSeq,
        updatedAt: baseUpdatedAt,
        progressVersion: alreadyHeldByBot ? state.progressVersion : state.progressVersion + 1,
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
