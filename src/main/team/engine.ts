import { createId } from '@shared/id'
import type {
  ConductorAction,
  ConductorOutput,
  TeamAdapterCallbackEvent,
  TeamCancelTurnCommand,
  TeamEvent,
  TeamExecuteTurnCommand,
  TeamMemberInfo,
  TeamRoomState,
  TeamUserIntent,
  WaveDispatchedTarget
} from '@shared/teamEngine'
import {
  fallbackConductorDecision,
  type ConductorProvider
} from './conductor'
import type { TeamEventLog } from './eventLog'
import {
  createInitialTeamRoomState,
  getInFlightItems,
  isAttemptInFlight,
  normalizeClaimKey,
  reduceTeamEvent,
  replayTeamEvents
} from './reducer'
import {
  DEFAULT_HARD_RULE_CONFIG,
  hasUsablePeerOutput,
  validateConductorDecision,
  type HardRuleConfig
} from './validator'

export interface TeamAdapterTransport {
  dispatchTurn(cmd: TeamExecuteTurnCommand): Promise<{ accepted?: boolean; error?: string } | void>
  cancelTurn?(cmd: TeamCancelTurnCommand): Promise<boolean>
  isMemberAvailable?(member: TeamMemberInfo): boolean
}

export interface TeamEngineConfig {
  /** Max wall time (ms) an in-flight item can live before reaping to `stuck`. Default: 15 min. */
  itemTtlMs: number
  /** Max time (ms) without a heartbeat before an in-flight item is reaped to `stuck`. Default: 5 min. */
  heartbeatTimeoutMs: number
  /** Periodic reaper sweep interval (ms). Set 0 to disable background timer (e.g. in deterministic tests). */
  reapIntervalMs: number
  /** Hard-rule circuit breaker config. */
  hardRules: HardRuleConfig
  /** Injectable clock for deterministic tests & simulator. */
  now: () => number
  /** Injectable ID generator for deterministic tests. */
  createId: (prefix: string) => string
}

export const DEFAULT_TEAM_ENGINE_CONFIG: TeamEngineConfig = {
  itemTtlMs: 15 * 60_000,
  heartbeatTimeoutMs: 5 * 60_000,
  reapIntervalMs: 15_000,
  hardRules: DEFAULT_HARD_RULE_CONFIG,
  now: () => Date.now(),
  createId
}

export type TeamStateListener = (state: TeamRoomState) => void

/**
 * Main-process Team v3 Engine.
 *
 * Owns:
 * - Append-only per-room event log + pure reducer state machine
 * - Startup crash recovery & stale in-flight reaping (TTL + heartbeat)
 * - Pluggable Conductor loop with untrusted-data framing & deterministic fallback
 * - Hard-rule validation in code (claims/leases, finish guard, epoch fencing, circuit breakers, no-output guard)
 * - Authoritative adapter turn lifecycle (interim / completed / unknown)
 * - One-click Freeze Room (epoch bump + cancel in-flight + void pending approvals)
 */
export class TeamEngine {
  private readonly eventLog: TeamEventLog
  private readonly conductor: ConductorProvider
  private readonly transport: TeamAdapterTransport
  private readonly config: TeamEngineConfig
  private readonly states = new Map<string, TeamRoomState>()
  private readonly listeners = new Set<TeamStateListener>()
  /** Tracks attempts dispatched during THIS process lifetime (absent after cold app restart). */
  private readonly liveAttempts = new Map<string, { roomId: string; member: TeamMemberInfo; epoch: number }>()
  /** Serializes conductor + state transitions per room to prevent race conditions. */
  private readonly roomQueues = new Map<string, Promise<unknown>>()
  private reapTimer?: ReturnType<typeof setInterval>

  constructor(deps: {
    eventLog: TeamEventLog
    conductor: ConductorProvider
    transport: TeamAdapterTransport
    config?: Partial<TeamEngineConfig> & { hardRules?: Partial<HardRuleConfig> }
  }) {
    this.eventLog = deps.eventLog
    this.conductor = deps.conductor
    this.transport = deps.transport
    this.config = {
      ...DEFAULT_TEAM_ENGINE_CONFIG,
      ...deps.config,
      hardRules: {
        ...DEFAULT_HARD_RULE_CONFIG,
        ...deps.config?.hardRules
      }
    }

    // Rehydrate all persisted rooms and reap stale / orphaned in-flight items on startup
    for (const roomId of this.eventLog.listRoomIds()) {
      this.loadRoom(roomId, { onStartup: true })
    }

    if (this.config.reapIntervalMs > 0) {
      this.reapTimer = setInterval(() => {
        this.reapAllRooms()
      }, this.config.reapIntervalMs)
      this.reapTimer.unref?.()
    }
  }

  dispose(): void {
    if (this.reapTimer) {
      clearInterval(this.reapTimer)
      this.reapTimer = undefined
    }
    this.listeners.clear()
    this.liveAttempts.clear()
  }

  subscribe(listener: TeamStateListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(state: TeamRoomState): void {
    const snapshot = structuredClone(state)
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (err) {
        console.error('[team-engine] listener error', err)
      }
    }
  }

  private loadRoom(roomId: string, opts: { onStartup?: boolean } = {}): TeamRoomState {
    const events = this.eventLog.readAll(roomId)
    const state = replayTeamEvents(roomId, events)
    this.states.set(roomId, state)
    if (opts.onStartup) {
      this.reapStaleItemsSync(roomId, { startupOrphanCheck: true })
    }
    return this.states.get(roomId)!
  }

  private ensureState(roomId: string): TeamRoomState {
    const existing = this.states.get(roomId)
    if (existing) return existing
    return this.loadRoom(roomId)
  }

  getState(roomId: string): TeamRoomState | null {
    const existing = this.states.get(roomId)
    if (existing) return structuredClone(existing)
    const events = this.eventLog.readAll(roomId)
    if (events.length === 0) return null
    const loaded = this.loadRoom(roomId)
    return structuredClone(loaded)
  }

  listStates(): TeamRoomState[] {
    return [...this.states.values()].map((s) => structuredClone(s))
  }

  getEvents(roomId: string): TeamEvent[] {
    return this.eventLog.readAll(roomId)
  }

  private enqueueRoom<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.roomQueues.get(roomId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.roomQueues.set(
      roomId,
      next.catch(() => undefined)
    )
    return next
  }

  private appendAndReduce<T extends TeamEvent>(roomId: string, build: (base: { eventId: string; roomId: string; seq: number; at: number }) => T): { state: TeamRoomState; event: T } {
    const current = this.ensureState(roomId)
    const event = build({
      eventId: this.config.createId('evt'),
      roomId,
      seq: current.seq + 1,
      at: this.config.now()
    })
    this.eventLog.append(roomId, event)
    const nextState = reduceTeamEvent(current, event)
    this.states.set(roomId, nextState)
    this.emit(nextState)
    return { state: nextState, event }
  }

  /**
   * Reaps stale in-flight items (TTL expired, heartbeat timed out, or orphaned after app restart)
   * into visible `stuck` state with Retry/Skip.
   */
  reapStaleItemsSync(roomId: string, opts: { startupOrphanCheck?: boolean } = {}): TeamEvent[] {
    const state = this.ensureState(roomId)
    const now = this.config.now()
    const inFlight = getInFlightItems(state)
    const reapedEvents: TeamEvent[] = []

    for (const item of inFlight) {
      const ttlExpired = now >= item.expiresAt || now - item.startedAt > this.config.itemTtlMs
      const heartbeatStale = now - item.lastHeartbeatAt > this.config.heartbeatTimeoutMs
      const orphanedOnRestart = Boolean(opts.startupOrphanCheck && !this.liveAttempts.has(item.attemptId))

      if (!ttlExpired && !heartbeatStale && !orphanedOnRestart) continue

      let reason: string
      if (orphanedOnRestart && !ttlExpired && !heartbeatStale) {
        reason = 'Interrupted by app restart — Retry or Skip'
      } else if (heartbeatStale) {
        reason = `No heartbeat for ${Math.round((now - item.lastHeartbeatAt) / 1000)}s`
      } else {
        reason = `Turn TTL exceeded (${Math.round((now - item.startedAt) / 1000)}s)`
      }

      this.liveAttempts.delete(item.attemptId)
      const { event } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'PeerTimedOut',
        taskId: item.taskId,
        epoch: item.epoch,
        attemptId: item.attemptId,
        botId: item.ownerBotId,
        botName: item.ownerName,
        reason
      }))
      reapedEvents.push(event)
    }

    return reapedEvents
  }

  /**
   * Sweeps all rooms for timed-out items and notifies the conductor for any newly timed-out rooms.
   */
  reapAllRooms(): void {
    for (const roomId of this.states.keys()) {
      const reaped = this.reapStaleItemsSync(roomId)
      if (reaped.length > 0) {
        const lastTimeout = reaped[reaped.length - 1]!
        const state = this.ensureState(roomId)
        if (!state.frozen && state.phase === 'executing') {
          void this.enqueueRoom(roomId, async () => {
            await this.runConductorCycle(roomId, lastTimeout)
          })
        }
      }
    }
  }

  /**
   * Manually trigger reaping for a room (useful in deterministic simulator & tests).
   */
  async checkTimeouts(roomId: string): Promise<TeamRoomState> {
    return this.enqueueRoom(roomId, async () => {
      const reaped = this.reapStaleItemsSync(roomId)
      if (reaped.length > 0) {
        const state = this.ensureState(roomId)
        if (!state.frozen && state.phase === 'executing') {
          await this.runConductorCycle(roomId, reaped[reaped.length - 1]!)
        }
      }
      return structuredClone(this.ensureState(roomId))
    })
  }

  async syncRoster(
    roomId: string,
    members: TeamMemberInfo[],
    brief?: string
  ): Promise<TeamRoomState> {
    return this.enqueueRoom(roomId, async () => {
      const { state } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'RoomRosterSynced',
        members: members.map((m) => ({ ...m })),
        ...(brief !== undefined ? { brief } : {})
      }))
      return structuredClone(state)
    })
  }

  async requestApproval(
    roomId: string,
    params: {
      ownerBotId: string
      ownerName?: string
      summary: string
      actionLabel?: string
      options?: string[]
      approvalId?: string
    }
  ): Promise<TeamRoomState> {
    return this.enqueueRoom(roomId, async () => {
      const current = this.ensureState(roomId)
      const ownerName =
        params.ownerName ??
        current.members.find((m) => m.botId === params.ownerBotId)?.name ??
        params.ownerBotId
      const taskId = current.taskId ?? this.config.createId('task')
      const { state } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'ApprovalRequested',
        taskId,
        epoch: current.epoch,
        approvalId: params.approvalId ?? this.config.createId('appr'),
        ownerBotId: params.ownerBotId,
        ownerName,
        summary: params.summary,
        ...(params.actionLabel ? { actionLabel: params.actionLabel } : {}),
        ...(params.options?.length ? { options: params.options } : {})
      }))
      return structuredClone(state)
    })
  }

  async acquireLease(
    roomId: string,
    params: {
      key: string
      label?: string
      ownerBotId: string
      ownerName?: string
      attemptId?: string
      ttlMs?: number
    }
  ): Promise<TeamRoomState> {
    return this.enqueueRoom(roomId, async () => {
      const current = this.ensureState(roomId)
      const ownerName =
        params.ownerName ??
        current.members.find((m) => m.botId === params.ownerBotId)?.name ??
        params.ownerBotId
      const taskId = current.taskId ?? this.config.createId('task')
      const { state } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'LeaseAcquired',
        taskId,
        epoch: current.epoch,
        key: normalizeClaimKey(params.key),
        label: params.label || params.key,
        ownerBotId: params.ownerBotId,
        ownerName,
        ...(params.attemptId ? { attemptId: params.attemptId } : {}),
        expiresAt: base.at + (params.ttlMs ?? this.config.itemTtlMs)
      }))
      return structuredClone(state)
    })
  }

  async releaseLease(
    roomId: string,
    params: { key: string; ownerBotId: string; reason?: string }
  ): Promise<TeamRoomState> {
    return this.enqueueRoom(roomId, async () => {
      const current = this.ensureState(roomId)
      const taskId = current.taskId ?? ''
      const { state } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'LeaseReleased',
        taskId,
        epoch: current.epoch,
        key: normalizeClaimKey(params.key),
        ownerBotId: params.ownerBotId,
        ...(params.reason ? { reason: params.reason } : {})
      }))
      return structuredClone(state)
    })
  }

  /**
   * Handles all user intents from the renderer or mobileSync.
   */
  async handleIntent(intent: TeamUserIntent): Promise<TeamRoomState> {
    return this.enqueueRoom(intent.roomId, async () => {
      const roomId = intent.roomId
      switch (intent.type) {
        case 'freeze_room': {
          await this.freezeRoomInternal(roomId, intent.reason ?? 'Frozen by user')
          return structuredClone(this.ensureState(roomId))
        }

        case 'mark_done': {
          const current = this.ensureState(roomId)
          if (current.taskId) {
            await this.cancelInFlightAttempts(roomId)
            this.appendAndReduce(roomId, (base) => ({
              ...base,
              type: 'TaskFinished',
              taskId: current.taskId!,
              epoch: current.epoch,
              reason: intent.reason ?? 'Marked done by user',
              by: 'user'
            }))
          }
          return structuredClone(this.ensureState(roomId))
        }

        case 'approve': {
          const current = this.ensureState(roomId)
          const pending = current.pendingApproval
          if (!pending || pending.id !== intent.approvalId || current.frozen) {
            return structuredClone(current)
          }
          const { event } = this.appendAndReduce(roomId, (base) => ({
            ...base,
            type: 'ApprovalGranted',
            taskId: pending.taskId,
            epoch: current.epoch,
            approvalId: pending.id,
            ownerBotId: pending.ownerBotId,
            ...(intent.option ? { option: intent.option } : {}),
            ...(intent.note ? { note: intent.note } : {})
          }))
          await this.runConductorCycle(roomId, event)
          return structuredClone(this.ensureState(roomId))
        }

        case 'deny': {
          const current = this.ensureState(roomId)
          const pending = current.pendingApproval
          if (!pending || pending.id !== intent.approvalId || current.frozen) {
            return structuredClone(current)
          }
          const { event } = this.appendAndReduce(roomId, (base) => ({
            ...base,
            type: 'ApprovalDenied',
            taskId: pending.taskId,
            epoch: current.epoch,
            approvalId: pending.id,
            ownerBotId: pending.ownerBotId,
            ...(intent.note ? { note: intent.note } : {})
          }))
          await this.runConductorCycle(roomId, event)
          return structuredClone(this.ensureState(roomId))
        }

        case 'retry_peer': {
          const current = this.ensureState(roomId)
          const member = current.members.find((m) => m.botId === intent.botId)
          if (!member || !current.taskId || current.frozen) {
            return structuredClone(current)
          }
          const prevItem = [...current.items]
            .reverse()
            .find((i) => i.ownerBotId === intent.botId)
          const ask = prevItem?.ask || `Retry your part for: ${current.brief}`
          const syntheticDecision: ConductorOutput = {
            action: 'dispatch',
            to: [member.botId],
            asks: { [member.botId]: ask },
            flag: `User requested retry of ${member.name}`
          }
          await this.executeValidatedDecision(roomId, syntheticDecision, 'user-retry', false)
          return structuredClone(this.ensureState(roomId))
        }

        case 'skip_peer': {
          const current = this.ensureState(roomId)
          if (!current.taskId || current.frozen) {
            return structuredClone(current)
          }
          const memberName =
            current.members.find((m) => m.botId === intent.botId)?.name ??
            current.items.find((i) => i.ownerBotId === intent.botId)?.ownerName ??
            intent.botId
          // Cancel any in-flight attempt for this bot
          for (const item of getInFlightItems(current)) {
            if (item.ownerBotId === intent.botId) {
              await this.cancelAttempt(roomId, item.attemptId, item.ownerBotId)
            }
          }
          const { event } = this.appendAndReduce(roomId, (base) => ({
            ...base,
            type: 'PeerSkipped',
            taskId: current.taskId!,
            epoch: current.epoch,
            botId: intent.botId,
            botName: memberName,
            reason: 'Skipped by user'
          }))
          await this.runConductorCycle(roomId, event)
          return structuredClone(this.ensureState(roomId))
        }

        case 'new_goal': {
          return this.handleUserMessageInternal(roomId, {
            text: intent.text,
            routingMode: 'new_goal'
          })
        }

        case 'ask_team': {
          return this.handleUserMessageInternal(roomId, {
            text: intent.text,
            routingMode: 'team'
          })
        }

        case 'continue_goal': {
          return this.handleUserMessageInternal(roomId, {
            text: intent.text?.trim() || 'Continue working on the current goal.',
            routingMode: 'continue'
          })
        }

        case 'user_message': {
          return this.handleUserMessageInternal(roomId, {
            messageId: intent.messageId,
            author: intent.author,
            text: intent.text,
            routingMode: intent.routingMode,
            references: intent.references
          })
        }
      }
    })
  }

  private async handleUserMessageInternal(
    roomId: string,
    params: {
      messageId?: string
      author?: string
      text: string
      routingMode?: TeamUserIntent extends never ? never : 'auto' | 'continue' | 'team' | 'new_goal'
      references?: Array<{ label: string; text: string }>
    }
  ): Promise<TeamRoomState> {
    const text = params.text.trim()
    if (!text) return structuredClone(this.ensureState(roomId))
    const messageId = params.messageId ?? this.config.createId('post')
    const author = params.author ?? 'User'

    const before = this.ensureState(roomId)

    // Explicit `new_goal` bumps epoch immediately and creates a new task
    if (params.routingMode === 'new_goal') {
      await this.cancelInFlightAttempts(roomId)
      const nextEpoch = before.epoch + 1
      const taskId = this.config.createId('task')
      this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'TaskCreated',
        taskId,
        brief: text,
        epoch: nextEpoch,
        routingMode: 'new_goal'
      }))
    } else if (!before.taskId || before.phase === 'idle' || before.frozen) {
      // Starting from idle or frozen unfreezes and creates a task with bumped epoch
      const nextEpoch = before.epoch + 1
      const taskId = this.config.createId('task')
      this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'TaskCreated',
        taskId,
        brief: text,
        epoch: nextEpoch,
        routingMode: params.routingMode ?? 'auto'
      }))
    }

    const { event: userEvent } = this.appendAndReduce(roomId, (base) => ({
      ...base,
      type: 'UserMessage',
      messageId,
      author,
      text,
      ...(params.routingMode ? { routingMode: params.routingMode } : {}),
      ...(params.references?.length ? { references: params.references } : {})
    }))

    await this.runConductorCycle(roomId, userEvent)
    return structuredClone(this.ensureState(roomId))
  }

  /**
   * Handles authoritative lifecycle callbacks emitted by adapters:
   * - `interim` (or `unknown` interim): updates heartbeat & records message; NEVER completes turn.
   * - `completed`: completes attempt (checking epoch fence, duplicate completion, usable output) & invokes conductor.
   * - `heartbeat`: updates `lastHeartbeatAt`.
   * - `failed`: marks item failed & invokes conductor.
   */
  async handleAdapterEvent(cb: TeamAdapterCallbackEvent): Promise<TeamRoomState> {
    return this.enqueueRoom(cb.roomId, async () => {
      const current = this.ensureState(cb.roomId)

      switch (cb.type) {
        case 'heartbeat': {
          this.appendAndReduce(cb.roomId, (base) => ({
            ...base,
            type: 'PeerHeartbeat',
            taskId: cb.taskId,
            epoch: cb.epoch,
            attemptId: cb.attemptId,
            botId: cb.botId,
            ...(cb.activityLabel ? { activityLabel: cb.activityLabel } : {})
          }))
          return structuredClone(this.ensureState(cb.roomId))
        }

        case 'interim': {
          this.appendAndReduce(cb.roomId, (base) => ({
            ...base,
            type: 'PeerInterim',
            taskId: cb.taskId,
            epoch: cb.epoch,
            attemptId: cb.attemptId,
            botId: cb.botId,
            botName: cb.botName,
            ...(cb.messageId ? { messageId: cb.messageId } : {}),
            text: cb.text,
            lifecycle: cb.lifecycle,
            ...(cb.sessionId ? { sessionId: cb.sessionId } : {})
          }))
          // Interim replies NEVER trigger conductor completion or finish the turn.
          return structuredClone(this.ensureState(cb.roomId))
        }

        case 'failed': {
          this.liveAttempts.delete(cb.attemptId)
          // Epoch fence check before invoking conductor
          const isStaleEpoch = cb.epoch < current.epoch
          const { event } = this.appendAndReduce(cb.roomId, (base) => ({
            ...base,
            type: 'PeerFailed',
            taskId: cb.taskId,
            epoch: cb.epoch,
            attemptId: cb.attemptId,
            botId: cb.botId,
            botName: cb.botName,
            error: cb.error,
            ...(cb.reason ? { reason: cb.reason } : {})
          }))
          const after = this.ensureState(cb.roomId)
          if (!isStaleEpoch && !after.frozen && cb.reason !== 'cancelled') {
            await this.runConductorCycle(cb.roomId, event)
          }
          return structuredClone(this.ensureState(cb.roomId))
        }

        case 'completed': {
          this.liveAttempts.delete(cb.attemptId)
          // Epoch fencing: stale epoch replies are recorded as notes only and NEVER wake the conductor!
          const isStaleEpoch = cb.epoch < current.epoch
          // Duplicate completion idempotency: already completed attempts NEVER wake the conductor again!
          const isDuplicate = !isStaleEpoch && current.completedAttemptIds.includes(cb.attemptId)
          // Unknown/cancelled attempt check: only active current-epoch attempts wake the conductor
          const wasInFlight = !isStaleEpoch && isAttemptInFlight(current, cb.attemptId, cb.botId)

          const artifacts = extractUrls(cb.text)
          const facts = extractFacts(cb.text)
          const usable = hasUsablePeerOutput({
            text: cb.text,
            media: cb.media,
            widgets: cb.widgets,
            richWidgets: cb.richWidgets,
            artifacts
          })

          const { event } = this.appendAndReduce(cb.roomId, (base) => ({
            ...base,
            type: 'PeerCompleted',
            taskId: cb.taskId,
            epoch: cb.epoch,
            attemptId: cb.attemptId,
            botId: cb.botId,
            botName: cb.botName,
            messageId: cb.messageId,
            text: cb.text,
            lifecycle: cb.lifecycle,
            hasUsableOutput: usable,
            ...(artifacts.length ? { artifacts } : {}),
            ...(facts.length ? { facts } : {}),
            ...(cb.sessionId ? { sessionId: cb.sessionId } : {}),
            ...(cb.media?.length ? { media: cb.media } : {}),
            ...(cb.widgets?.length ? { widgets: cb.widgets } : {}),
            ...(cb.richWidgets?.length ? { richWidgets: cb.richWidgets } : {}),
            ...(cb.tools?.length ? { tools: cb.tools } : {})
          }))

          const after = this.ensureState(cb.roomId)
          if (!isStaleEpoch && !isDuplicate && wasInFlight && !after.frozen) {
            await this.runConductorCycle(cb.roomId, event)
          }
          return structuredClone(this.ensureState(cb.roomId))
        }
      }
    })
  }

  private async freezeRoomInternal(roomId: string, reason: string): Promise<void> {
    const current = this.ensureState(roomId)
    const inFlight = getInFlightItems(current)
    const cancelledAttemptIds = inFlight.map((i) => i.attemptId)
    const voidedApprovalIds = current.pendingApproval ? [current.pendingApproval.id] : []

    // Cancel all in-flight work where adapter supports cancel
    await this.cancelInFlightAttempts(roomId)

    this.appendAndReduce(roomId, (base) => ({
      ...base,
      type: 'RoomFrozen',
      ...(current.taskId ? { taskId: current.taskId } : {}),
      epoch: current.epoch,
      nextEpoch: current.epoch + 1,
      reason,
      voidedApprovalIds,
      cancelledAttemptIds
    }))
  }

  private async cancelAttempt(roomId: string, attemptId: string, botId: string): Promise<void> {
    const current = this.ensureState(roomId)
    const member =
      this.liveAttempts.get(attemptId)?.member ??
      current.members.find((m) => m.botId === botId)
    this.liveAttempts.delete(attemptId)
    if (member && this.transport.cancelTurn) {
      await this.transport
        .cancelTurn({ roomId, attemptId, member })
        .catch(() => false)
    }
  }

  private async cancelInFlightAttempts(roomId: string): Promise<void> {
    const current = this.ensureState(roomId)
    const inFlight = getInFlightItems(current)
    await Promise.allSettled(
      inFlight.map((item) => this.cancelAttempt(roomId, item.attemptId, item.ownerBotId))
    )
  }

  private async runConductorCycle(roomId: string, triggerEvent: TeamEvent): Promise<void> {
    const state = this.ensureState(roomId)
    if (state.frozen) return

    let rawDecision: ConductorOutput
    let providerName = this.conductor.name
    let fallbackUsed = false

    try {
      rawDecision = await this.conductor.decide({
        state: structuredClone(state),
        triggerEvent,
        now: this.config.now()
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      rawDecision = fallbackConductorDecision(state, triggerEvent, detail)
      providerName = `${this.conductor.name}:fallback`
      fallbackUsed = true
    }

    await this.executeValidatedDecision(roomId, rawDecision, providerName, fallbackUsed, triggerEvent)
  }

  private async executeValidatedDecision(
    roomId: string,
    rawDecision: ConductorOutput,
    providerName: string,
    fallbackUsed: boolean,
    triggerEvent?: TeamEvent
  ): Promise<void> {
    let current = this.ensureState(roomId)

    // Handle `new_task`: bump epoch & create fresh task before dispatching any targets
    if (rawDecision.action === 'new_task' && !current.frozen) {
      const briefText =
        triggerEvent?.type === 'UserMessage'
          ? triggerEvent.text
          : rawDecision.flag || current.brief || 'New task'
      await this.cancelInFlightAttempts(roomId)
      const nextEpoch = current.epoch + 1
      const nextTaskId = this.config.createId('task')
      this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'TaskCreated',
        taskId: nextTaskId,
        brief: briefText,
        epoch: nextEpoch
      }))
      current = this.ensureState(roomId)
      // If the conductor also specified initial targets for the new task, dispatch them
      if (rawDecision.to.length > 0) {
        const dispatchDecision: ConductorOutput = {
          action: 'dispatch',
          to: rawDecision.to,
          asks: rawDecision.asks,
          flag: rawDecision.flag
        }
        await this.executeValidatedDecision(roomId, dispatchDecision, providerName, fallbackUsed)
        return
      }
      // Record the new_task decision and dispatch to available members if conductor gave empty `to`
      this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'ConductorDecision',
        taskId: current.taskId,
        epoch: current.epoch,
        decision: rawDecision,
        provider: providerName,
        ...(fallbackUsed ? { fallbackUsed: true } : {})
      }))
      return
    }

    // Collect unavailable members from transport
    const unavailableBotIds = new Set<string>()
    if (this.transport.isMemberAvailable) {
      for (const m of current.members) {
        if (!this.transport.isMemberAvailable(m)) {
          unavailableBotIds.add(m.botId)
        }
      }
    }

    const validated = validateConductorDecision(current, rawDecision, {
      now: this.config.now(),
      config: this.config.hardRules,
      unavailableBotIds
    })

    // Record the ConductorDecision event (with any hard-rule overrides/notes)
    this.appendAndReduce(roomId, (base) => ({
      ...base,
      type: 'ConductorDecision',
      ...(current.taskId ? { taskId: current.taskId } : {}),
      epoch: current.epoch,
      decision: validated.decision,
      ...(validated.overriddenAction ? { rawDecision: validated.rawDecision, overriddenAction: validated.overriddenAction } : {}),
      provider: providerName,
      ...(fallbackUsed ? { fallbackUsed: true } : {}),
      ...(validated.validationNotes.length ? { validationNotes: validated.validationNotes } : {})
    }))

    current = this.ensureState(roomId)
    const effectiveAction: ConductorAction = validated.decision.action

    if (effectiveAction === 'wait' || effectiveAction === 'ignore' || effectiveAction === 'ask_user') {
      return
    }

    if (effectiveAction === 'finish') {
      if (current.taskId) {
        this.appendAndReduce(roomId, (base) => ({
          ...base,
          type: 'TaskFinished',
          taskId: current.taskId!,
          epoch: current.epoch,
          reason: validated.decision.flag || 'Goal met',
          by: 'conductor'
        }))
      }
      return
    }

    if (
      (effectiveAction === 'dispatch' || effectiveAction === 'continue_task') &&
      validated.decision.to.length > 0
    ) {
      if (!current.taskId) {
        const taskId = this.config.createId('task')
        const nextEpoch = Math.max(1, current.epoch)
        this.appendAndReduce(roomId, (base) => ({
          ...base,
          type: 'TaskCreated',
          taskId,
          brief: current.brief || validated.decision.flag || 'Team task',
          epoch: nextEpoch
        }))
        current = this.ensureState(roomId)
      }

      const nextWave = current.wave + 1
      const waveAttemptId = this.config.createId('wave')
      const now = this.config.now()
      const memberById = new Map(current.members.map((m) => [m.botId, m]))

      const targets: WaveDispatchedTarget[] = []
      for (const botId of validated.decision.to) {
        const member = memberById.get(botId)
        if (!member) continue
        const attemptId = this.config.createId('att')
        const ask = validated.decision.asks[botId] || validated.decision.flag || current.brief
        targets.push({
          botId: member.botId,
          name: member.name,
          ask,
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          itemId: this.config.createId('item'),
          attemptId,
          expiresAt: now + this.config.itemTtlMs
        })
      }

      if (targets.length === 0) return

      const { state: dispatchedState } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'WaveDispatched',
        taskId: current.taskId!,
        epoch: current.epoch,
        wave: nextWave,
        attemptId: waveAttemptId,
        targets,
        ...(validated.skippedTargets.length ? { skipped: validated.skippedTargets } : {}),
        ...(validated.decision.flag ? { reason: validated.decision.flag } : {})
      }))

      // Dispatch turns via transport
      for (const target of targets) {
        const member = memberById.get(target.botId)!
        this.liveAttempts.set(target.attemptId, {
          roomId,
          member,
          epoch: dispatchedState.epoch
        })
        const prompt = buildPeerTurnPrompt(dispatchedState, member, target.ask)
        const cmd: TeamExecuteTurnCommand = {
          roomId,
          taskId: dispatchedState.taskId!,
          epoch: dispatchedState.epoch,
          wave: nextWave,
          attemptId: target.attemptId,
          member,
          prompt,
          ask: target.ask
        }
        // Dispatch asynchronously so parallel peers run concurrently without blocking the room queue
        void Promise.resolve(this.transport.dispatchTurn(cmd))
          .then((res) => {
            if (res && res.accepted === false && res.error) {
              void this.handleAdapterEvent({
                type: 'failed',
                roomId,
                taskId: cmd.taskId,
                epoch: cmd.epoch,
                attemptId: cmd.attemptId,
                botId: member.botId,
                botName: member.name,
                error: res.error,
                reason: 'unavailable'
              })
            }
          })
          .catch((err) => {
            const detail = err instanceof Error ? err.message : String(err)
            void this.handleAdapterEvent({
              type: 'failed',
              roomId,
              taskId: cmd.taskId,
              epoch: cmd.epoch,
              attemptId: cmd.attemptId,
              botId: member.botId,
              botName: member.name,
              error: detail,
              reason: 'crash'
            })
          })
      }
    }
  }
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]]+/gi

function extractUrls(text: string): string[] {
  if (!text) return []
  const urls = new Set<string>()
  for (const m of text.matchAll(URL_RE)) {
    const cleaned = m[0].replace(/[.,;:!?)]+$/, '')
    if (cleaned) urls.add(cleaned)
  }
  return [...urls].slice(0, 12)
}

/**
 * Extracts concrete factual signals (file paths, commit SHAs, PR/issue numbers, prices/amounts)
 * purely for loop-detector progress tracking (NEVER for control flow!).
 */
function extractFacts(text: string): string[] {
  if (!text) return []
  const facts = new Set<string>()
  for (const url of extractUrls(text)) facts.add(url)
  for (const m of text.matchAll(/\b(?:src|tests|docs)\/[\w./-]+(?::\d+)?/g)) {
    facts.add(m[0])
  }
  for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
    if (/[a-f]/.test(m[0]) && /\d/.test(m[0])) facts.add(m[0])
  }
  for (const m of text.matchAll(/\$\d+(?:,\d{3})*(?:\.\d{2})?/g)) {
    facts.add(m[0])
  }
  return [...facts].slice(0, 16)
}

function buildPeerTurnPrompt(
  state: TeamRoomState,
  member: TeamMemberInfo,
  ask?: string
): string {
  const recent = state.messages
    .filter((m) => !m.notice && !m.staleNote)
    .slice(-12)
    .map((m) => `${m.author}: ${m.text}`)
    .join('\n\n')
  const parts = [
    `Goal: ${state.brief}`,
    ask ? `Your assignment (@${member.name}): ${ask}` : '',
    recent ? `Recent room discussion:\n${recent}` : '',
    'Respond directly with your findings, output, or concrete question. Do not emit control tags.'
  ].filter(Boolean)
  return parts.join('\n\n')
}

export { createInitialTeamRoomState }
