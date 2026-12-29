import { createId } from '@shared/id'
import {
  hasInFlightTools,
  runningToolActivityLabel,
  type ConductorAction,
  type ConductorOutput,
  type TeamAdapterCallbackEvent,
  type TeamCancelTurnCommand,
  type TeamEvent,
  type TeamExecuteTurnCommand,
  type TeamMemberInfo,
  type TeamReference,
  type TeamRoomState,
  type TeamUserIntent,
  type WaveDispatchedTarget,
  type TaskStatusUpdatedEvent
} from '@shared/teamEngine'
import {
  memberMatchesIncoming,
  routeAsyncPeerMessage,
  type IncomingAsyncPeerMessage
} from './asyncRouter'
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
  type HardRuleConfig,
  type ValidatedDecision
} from './validator'

export interface TeamAdapterTransport {
  dispatchTurn(cmd: TeamExecuteTurnCommand): Promise<{ accepted?: boolean; error?: string } | void>
  cancelTurn?(cmd: TeamCancelTurnCommand): Promise<boolean>
  isMemberAvailable?(member: TeamMemberInfo): boolean
  isMemberBusy?(member: TeamMemberInfo): boolean
}

export interface TeamEngineConfig {
  /** Optional hard max wall time (ms) for an in-flight item. 0 (default) disables total-duration timeout so long active work keeps going. */
  itemTtlMs: number
  /** Max idle time (ms) without a heartbeat/activity before an in-flight item is fenced as `stuck`. Default: 150s. */
  heartbeatTimeoutMs: number
  /** Minimum interval (ms) between persisted PeerHeartbeat events per attempt. Default: 10s. */
  heartbeatPersistIntervalMs: number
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
  itemTtlMs: 0,
  heartbeatTimeoutMs: 150_000,
  heartbeatPersistIntervalMs: 10_000,
  reapIntervalMs: 15_000,
  hardRules: DEFAULT_HARD_RULE_CONFIG,
  now: () => Date.now(),
  createId
}

export type TeamStateListener = (state: TeamRoomState) => void
export type TeamRoomDeletedListener = (roomId: string) => void
export type TeamApprovalResolvedListener = (info: {
  roomId: string
  approvalId: string
  approved: boolean
  option?: string
  note?: string
}) => void

/**
 * Main-process Team v3 Engine.
 *
 * Owns:
 * - Append-only per-room event log + pure reducer state machine
 * - Startup crash recovery & stale in-flight reaping (TTL + heartbeat)
 * - Pluggable Conductor loop with untrusted-data framing & deterministic fallback
 * - Hard-rule validation in code (structural claims/leases, finish guard, epoch fencing, circuit breakers, no-output guard)
 * - Authoritative adapter turn lifecycle (interim / completed / unknown)
 * - Preemptive Freeze Room (aborts active conductor call + epoch bump + cancel in-flight + void pending approvals)
 */
export class TeamEngine {
  private readonly eventLog: TeamEventLog
  private conductor: ConductorProvider
  private readonly transport: TeamAdapterTransport
  private readonly config: TeamEngineConfig
  private readonly states = new Map<string, TeamRoomState>()
  private readonly deletedRoomIds = new Set<string>()
  private readonly listeners = new Set<TeamStateListener>()
  private readonly deletedListeners = new Set<TeamRoomDeletedListener>()
  private readonly approvalListeners = new Set<TeamApprovalResolvedListener>()
  /** Tracks attempts dispatched during THIS process lifetime (absent after cold app restart or renderer reload). */
  private readonly liveAttempts = new Map<string, { roomId: string; member: TeamMemberInfo; epoch: number }>()
  /** Tracks last persisted heartbeat timestamp per attemptId to coalesce fsyncs. */
  private readonly lastPersistedHeartbeatAt = new Map<string, number>()
  /** Tracks active conductor AbortControllers per room so Freeze/Clear/Delete can preempt immediately. */
  private readonly activeConductorControllers = new Map<string, AbortController>()
  /** Rooms currently preempted by an urgent freeze/clear/delete intent. */
  private readonly preemptedRooms = new Set<string>()
  /** Serializes conductor + state transitions per room to prevent race conditions. */
  private readonly roomQueues = new Map<string, Promise<unknown>>()
  private reapTimer?: ReturnType<typeof setInterval>
  /**
   * Per room: a dispatch the validator held back because the member was busy elsewhere
   * (live 16:05: Grok busy in another room). Sent when the member's busy signal clears;
   * dropped by a newer non-wait decision, a new epoch, freeze or delete. In memory only.
   */
  private readonly busyQueue = new Map<string, { epoch: number; flag?: string; targets: NonNullable<ValidatedDecision['queuedTargets']> }>()

  constructor(deps: {
    eventLog: TeamEventLog
    conductor: ConductorProvider
    transport: TeamAdapterTransport
    config?: Partial<Omit<TeamEngineConfig, 'hardRules'>> & { hardRules?: Partial<HardRuleConfig> }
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

  /** Hot-swaps the pluggable conductor provider (e.g. after settings change). */
  setConductor(conductor: ConductorProvider): void {
    this.conductor = conductor
  }

  getConductor(): ConductorProvider {
    return this.conductor
  }

  dispose(): void {
    if (this.reapTimer) {
      clearInterval(this.reapTimer)
      this.reapTimer = undefined
    }
    for (const controller of this.activeConductorControllers.values()) {
      controller.abort(new Error('Engine disposed'))
    }
    this.activeConductorControllers.clear()
    this.preemptedRooms.clear()
    this.listeners.clear()
    this.deletedListeners.clear()
    this.approvalListeners.clear()
    this.liveAttempts.clear()
    this.lastPersistedHeartbeatAt.clear()
  }

  subscribe(listener: TeamStateListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onRoomDeleted(listener: TeamRoomDeletedListener): () => void {
    this.deletedListeners.add(listener)
    return () => {
      this.deletedListeners.delete(listener)
    }
  }

  onApprovalResolved(listener: TeamApprovalResolvedListener): () => void {
    this.approvalListeners.add(listener)
    return () => {
      this.approvalListeners.delete(listener)
    }
  }

  isRoomDeleted(roomId: string): boolean {
    return this.deletedRoomIds.has(roomId)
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

  private emitRoomDeleted(roomId: string): void {
    for (const listener of this.deletedListeners) {
      try {
        listener(roomId)
      } catch (err) {
        console.error('[team-engine] room deleted listener error', err)
      }
    }
  }

  private emitApprovalResolved(info: {
    roomId: string
    approvalId: string
    approved: boolean
    option?: string
    note?: string
  }): void {
    for (const listener of this.approvalListeners) {
      try {
        listener(info)
      } catch (err) {
        console.error('[team-engine] approval listener error', err)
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
    if (this.deletedRoomIds.has(roomId)) return null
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

  private appendAndReduce<T extends TeamEvent>(
    roomId: string,
    build: (base: { eventId: string; roomId: string; seq: number; at: number }) => T
  ): { state: TeamRoomState; event: T } {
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
   * Reaps stale in-flight items (TTL expired, heartbeat timed out, or orphaned after app restart / renderer reload)
   * into visible `stuck` state with Retry/Skip.
   */
  reapStaleItemsSync(
    roomId: string,
    opts: { startupOrphanCheck?: boolean; orphanReason?: string } = {}
  ): TeamEvent[] {
    const state = this.ensureState(roomId)
    const now = this.config.now()
    const inFlight = getInFlightItems(state)
    const memberById = new Map(state.members.map((m) => [m.botId, m]))
    const reapedEvents: TeamEvent[] = []

    const hasHardTtl = this.config.itemTtlMs > 0
    for (const item of inFlight) {
      const ttlExpired =
        hasHardTtl && (now >= item.expiresAt || now - item.startedAt > this.config.itemTtlMs)
      const heartbeatStale = now - item.lastHeartbeatAt > this.config.heartbeatTimeoutMs
      const member = memberById.get(item.ownerBotId)
      const adapterStillBusy = Boolean(member && this.transport.isMemberBusy?.(member))
      const orphanedOnRestart = Boolean(
        opts.startupOrphanCheck && !this.liveAttempts.has(item.attemptId) && !adapterStillBusy
      )

      if (!ttlExpired && !heartbeatStale && !orphanedOnRestart) continue

      let reason: string
      if (orphanedOnRestart && !ttlExpired && !heartbeatStale) {
        reason = opts.orphanReason ?? 'Interrupted by app restart — Retry or Skip'
      } else if (heartbeatStale) {
        reason = `No heartbeat for ${Math.round((now - item.lastHeartbeatAt) / 1000)}s`
      } else {
        reason = `Turn TTL exceeded (${Math.round((now - item.startedAt) / 1000)}s)`
      }

      // Fence the timed-out attempt (late result kept as stale note); never kill the running bot.
      this.liveAttempts.delete(item.attemptId)
      this.lastPersistedHeartbeatAt.delete(item.attemptId)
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
   * Sweeps all rooms for timed-out items through `enqueueRoom` so reaping never races
   * with active room transitions or blocks Freeze.
   */
  reapAllRooms(): void {
    // Periodic fallback for a busy member that frees without any signal reaching the engine.
    void this.handleAvailabilityChanged()
    for (const roomId of [...this.states.keys()]) {
      void this.enqueueRoom(roomId, async () => {
        if (!this.states.has(roomId)) return
        const reaped = this.reapStaleItemsSync(roomId)
        if (reaped.length > 0) {
          const lastTimeout = reaped[reaped.length - 1]!
          const state = this.ensureState(roomId)
          if (!state.frozen && state.phase === 'executing') {
            await this.runConductorCycle(roomId, lastTimeout)
          }
        }
      })
    }
  }

  /**
   * Called when the desktop renderer reloads or crashes.
   * Immediately clears all live attempt ownership, rebuilds room state from the authoritative
   * event log, and reaps orphaned in-flight items whose adapter is no longer actively busy
   * to visible `stuck` state with Retry/Skip semantics.
   */
  async handleRendererUnavailable(): Promise<void> {
    this.liveAttempts.clear()
    this.lastPersistedHeartbeatAt.clear()
    const roomIds = [...new Set([...this.states.keys(), ...this.eventLog.listRoomIds()])]
    await Promise.allSettled(
      roomIds.map((roomId) =>
        this.enqueueRoom(roomId, async () => {
          if (this.deletedRoomIds.has(roomId)) return
          const events = this.eventLog.readAll(roomId)
          if (events.length > 0) {
            this.states.set(roomId, replayTeamEvents(roomId, events))
          } else if (!this.states.has(roomId)) {
            return
          }
          this.reapStaleItemsSync(roomId, {
            startupOrphanCheck: true,
            orphanReason: 'Interrupted by renderer reload — Retry or Skip'
          })
          const latest = this.states.get(roomId)
          if (latest) this.emit(latest)
        })
      )
    )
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
      this.deletedRoomIds.delete(roomId)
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
        expiresAt:
          base.at +
          (params.ttlMs ??
            (this.config.itemTtlMs > 0
              ? this.config.itemTtlMs
              : Math.max(this.config.heartbeatTimeoutMs, 15 * 60_000)))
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

  private preemptConductor(roomId: string, reason: string): void {
    this.preemptedRooms.add(roomId)
    const activeController = this.activeConductorControllers.get(roomId)
    if (activeController && !activeController.signal.aborted) {
      activeController.abort(new Error(reason))
    }
  }

  /**
   * Handles all user intents from the renderer or mobileSync.
   * Urgent preemption intents (`freeze_room`, `clear_room`, `delete_room`) immediately abort
   * any in-flight `conductor.decide()` BEFORE entering the per-room queue.
   */
  async handleIntent(intent: TeamUserIntent): Promise<TeamRoomState> {
    const roomId = intent.roomId
    if (
      intent.type === 'freeze_room' ||
      intent.type === 'clear_room' ||
      intent.type === 'delete_room'
    ) {
      const reason =
        intent.type === 'freeze_room'
          ? intent.reason ?? 'Frozen by user'
          : intent.type === 'clear_room'
            ? 'Room cleared'
            : 'Room deleted'
      this.preemptConductor(roomId, reason)
    }

    return this.enqueueRoom(roomId, async () => {
      try {
        switch (intent.type) {
          case 'freeze_room': {
            await this.freezeRoomInternal(roomId, intent.reason ?? 'Frozen by user')
            return structuredClone(this.ensureState(roomId))
          }

          case 'clear_room': {
            const current = this.ensureState(roomId)
            await this.cancelInFlightAttempts(roomId)
            this.eventLog.clear?.(roomId)
            for (const [attemptId, meta] of this.liveAttempts.entries()) {
              if (meta.roomId === roomId) {
                this.liveAttempts.delete(attemptId)
                this.lastPersistedHeartbeatAt.delete(attemptId)
              }
            }
            const fresh = createInitialTeamRoomState(roomId)
            fresh.members = current.members.map(({ sessionId: _drop, ...rest }) => ({ ...rest }))
            fresh.updatedAt = this.config.now()
            this.states.set(roomId, fresh)
            this.emit(fresh)
            return structuredClone(fresh)
          }

          case 'delete_room': {
            if (this.states.has(roomId)) {
              await this.cancelInFlightAttempts(roomId)
            }
            for (const [attemptId, meta] of this.liveAttempts.entries()) {
              if (meta.roomId === roomId) {
                this.liveAttempts.delete(attemptId)
                this.lastPersistedHeartbeatAt.delete(attemptId)
              }
            }
            this.eventLog.clear?.(roomId)
            this.states.delete(roomId)
            this.deletedRoomIds.add(roomId)
            this.emitRoomDeleted(roomId)
            return createInitialTeamRoomState(roomId)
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
                nextEpoch: current.epoch + 1,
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
            this.emitApprovalResolved({
              roomId,
              approvalId: pending.id,
              approved: true,
              ...(intent.option ? { option: intent.option } : {}),
              ...(intent.note ? { note: intent.note } : {})
            })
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
            this.emitApprovalResolved({
              roomId,
              approvalId: pending.id,
              approved: false,
              ...(intent.note ? { note: intent.note } : {})
            })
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
              ...(prevItem?.claimLabel || prevItem?.claimKey
                ? { claims: { [member.botId]: prevItem.claimLabel || prevItem.claimKey! } }
                : {}),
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
      } finally {
        if (
          intent.type === 'freeze_room' ||
          intent.type === 'clear_room' ||
          intent.type === 'delete_room'
        ) {
          this.preemptedRooms.delete(roomId)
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
      routingMode?: 'auto' | 'continue' | 'team' | 'new_goal'
      references?: TeamReference[]
    }
  ): Promise<TeamRoomState> {
    const text = params.text.trim()
    if (!text) return structuredClone(this.ensureState(roomId))
    this.deletedRoomIds.delete(roomId)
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

  private isKnownAttempt(state: TeamRoomState, attemptId: string): boolean {
    if (state.knownAttemptIds.includes(attemptId)) return true
    if (state.items.some((i) => i.attemptId === attemptId)) return true
    if (state.completedAttemptIds.includes(attemptId)) return true
    return false
  }

  private recordHeartbeatInternal(
    current: TeamRoomState,
    params: {
      roomId: string
      taskId: string
      epoch: number
      attemptId: string
      botId: string
      activityLabel?: string
    }
  ): void {
    const now = this.config.now()
    const lastPersisted = this.lastPersistedHeartbeatAt.get(params.attemptId) ?? 0
    const shouldPersist =
      this.config.heartbeatPersistIntervalMs <= 0 ||
      now - lastPersisted >= this.config.heartbeatPersistIntervalMs

    if (shouldPersist) {
      this.lastPersistedHeartbeatAt.set(params.attemptId, now)
      this.appendAndReduce(params.roomId, (base) => ({
        ...base,
        type: 'PeerHeartbeat',
        taskId: params.taskId,
        epoch: params.epoch,
        attemptId: params.attemptId,
        botId: params.botId,
        ...(params.activityLabel ? { activityLabel: params.activityLabel } : {})
      }))
    } else {
      // Update in-memory heartbeat without fsyncing a PeerHeartbeat per streaming token
      const nextItems = current.items.map((item) => {
        if (item.attemptId !== params.attemptId || item.ownerBotId !== params.botId) return item
        if (item.status !== 'running' && item.status !== 'background') return item
        return {
          ...item,
          lastHeartbeatAt: now,
          updatedAt: now,
          ...(params.activityLabel
            ? { summary: params.activityLabel, activity: params.activityLabel }
            : {})
        }
      })
      const nextLeases = current.leases.map((lease) =>
        lease.attemptId === params.attemptId
          ? { ...lease, expiresAt: Math.max(lease.expiresAt, now + this.config.heartbeatTimeoutMs) }
          : lease
      )
      const nextState: TeamRoomState = {
        ...current,
        items: nextItems,
        leases: nextLeases,
        updatedAt: Math.max(current.updatedAt, now)
      }
      this.states.set(params.roomId, nextState)
      this.emit(nextState)
    }
  }

  /**
   * Handles authoritative lifecycle callbacks emitted by adapters:
   * - `interim` (or `unknown` interim): updates heartbeat & records message; NEVER completes turn.
   * - `completed`: completes attempt (checking running tools, busy empty completion, epoch fence, known attempt, duplicate completion, usable output) & invokes conductor.
   * - `heartbeat`: updates `lastHeartbeatAt` in memory immediately and coalesces persistence to at most once per ~10s.
   * - `failed`: marks item failed (checking epoch fence, known attempt, dedupe) & invokes conductor.
   */
  /**
   * Records an A2A v1.0 task-status transition from a main-process executor. Non-terminal states
   * also count as liveness (like a heartbeat). Terminal outcomes arrive separately as adapter events.
   */
  async handleTaskStatus(report: {
    roomId: string
    taskId: string
    epoch: number
    attemptId: string
    botId: string
    state: TaskStatusUpdatedEvent['state']
    signalKind?: TaskStatusUpdatedEvent['signalKind']
    channel?: string
    final: boolean
  }): Promise<TeamRoomState> {
    return this.enqueueRoom(report.roomId, async () => {
      if (this.deletedRoomIds.has(report.roomId)) return createInitialTeamRoomState(report.roomId)
      const current = this.ensureState(report.roomId)
      if (report.epoch !== current.epoch || !this.isKnownAttempt(current, report.attemptId)) {
        return structuredClone(current)
      }
      this.appendAndReduce(report.roomId, (base) => ({
        ...base,
        type: 'TaskStatusUpdated',
        taskId: report.taskId,
        epoch: report.epoch,
        attemptId: report.attemptId,
        botId: report.botId,
        state: report.state,
        ...(report.signalKind ? { signalKind: report.signalKind } : {}),
        ...(report.channel ? { channel: report.channel } : {}),
        final: report.final
      }))
      return structuredClone(this.ensureState(report.roomId))
    })
  }

  private hasInFlightAttemptForIncoming(incoming: IncomingAsyncPeerMessage): boolean {
    for (const state of this.states.values()) {
      if (state.frozen || state.phase === 'done' || state.phase === 'idle') continue
      const inFlight = getInFlightItems(state)
      if (inFlight.length === 0) continue
      const memberById = new Map(state.members.map((m) => [m.botId, m]))
      for (const item of inFlight) {
        const member = memberById.get(item.ownerBotId)
        if (member && memberMatchesIncoming(member, incoming)) {
          return true
        }
      }
    }
    return false
  }

  /**
   * Handles a relevance-gated unsolicited async message from a peer provider
   * (e.g., Grok waking up when an external Cursor Cloud Agent completes).
   * Returns the matched roomId when ingested, or null when dropped.
   */
  async handleAsyncPeerMessage(incoming: IncomingAsyncPeerMessage): Promise<string | null> {
    if (!incoming.messageId?.trim()) return null
    if (!hasUsablePeerOutput(incoming)) return null
    if (this.hasInFlightAttemptForIncoming(incoming)) return null

    const match = routeAsyncPeerMessage(this.listStates(), incoming)
    if (!match) return null

    return this.enqueueRoom(match.roomId, async () => {
      if (this.deletedRoomIds.has(match.roomId) || this.preemptedRooms.has(match.roomId)) {
        return null
      }
      const current = this.ensureState(match.roomId)
      if (current.frozen || !current.taskId) return null
      if (current.phase !== 'executing' && current.phase !== 'waiting_user') return null
      if (current.messages.some((m) => m.id === incoming.messageId)) return null

      const member = current.members.find((m) => m.botId === match.member.botId)
      if (!member) return null
      if (getInFlightItems(current).some((item) => item.ownerBotId === member.botId)) {
        return null
      }
      if (this.hasInFlightAttemptForIncoming(incoming)) return null

      const { event } = this.appendAndReduce(match.roomId, (base) => ({
        ...base,
        type: 'PeerAsyncUpdate',
        taskId: current.taskId!,
        epoch: current.epoch,
        botId: member.botId,
        botName: member.name,
        messageId: incoming.messageId,
        text: incoming.text,
        ...(incoming.sessionId ? { sessionId: incoming.sessionId } : {}),
        ...(match.matchReason ? { matchReason: match.matchReason } : {}),
        ...(incoming.media?.length ? { media: incoming.media } : {}),
        ...(incoming.widgets?.length ? { widgets: incoming.widgets } : {}),
        ...(incoming.richWidgets?.length ? { richWidgets: incoming.richWidgets } : {}),
        ...(incoming.tools?.length ? { tools: incoming.tools } : {})
      }))

      await this.runConductorCycle(match.roomId, event)
      return match.roomId
    })
  }

  async handleAdapterEvent(cb: TeamAdapterCallbackEvent): Promise<TeamRoomState> {
    const result = this.handleAdapterEventInRoom(cb)
    // A turn ended, so its member may be free: a dispatch queued on it (any room) may go now.
    if (cb.type === 'completed' || cb.type === 'failed') {
      void result.then(() => this.handleAvailabilityChanged(), () => undefined)
    }
    return result
  }

  private handleAdapterEventInRoom(cb: TeamAdapterCallbackEvent): Promise<TeamRoomState> {
    return this.enqueueRoom(cb.roomId, async () => {
      if (this.deletedRoomIds.has(cb.roomId)) {
        return createInitialTeamRoomState(cb.roomId)
      }
      const current = this.ensureState(cb.roomId)

      // Strict epoch upper-bound guard: never accept forged/future epochs above current.epoch
      if (cb.epoch > current.epoch) {
        return structuredClone(current)
      }

      switch (cb.type) {
        case 'heartbeat': {
          if (cb.epoch !== current.epoch) {
            return structuredClone(current)
          }
          if (!isAttemptInFlight(current, cb.attemptId, cb.botId)) {
            return structuredClone(current)
          }
          this.recordHeartbeatInternal(current, {
            roomId: cb.roomId,
            taskId: cb.taskId,
            epoch: cb.epoch,
            attemptId: cb.attemptId,
            botId: cb.botId,
            ...(cb.activityLabel ? { activityLabel: cb.activityLabel } : {})
          })
          return structuredClone(this.ensureState(cb.roomId))
        }

        case 'interim': {
          if (cb.epoch === current.epoch && !this.isKnownAttempt(current, cb.attemptId)) {
            return structuredClone(current)
          }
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
          this.lastPersistedHeartbeatAt.delete(cb.attemptId)
          // Ignore unknown attemptIds and stale epochs for failed callbacks
          if (!this.isKnownAttempt(current, cb.attemptId)) {
            return structuredClone(current)
          }
          const isStaleEpoch = cb.epoch < current.epoch
          if (isStaleEpoch) {
            return structuredClone(current)
          }
          // Dedupe failed like completed
          if (current.completedAttemptIds.includes(cb.attemptId)) {
            return structuredClone(current)
          }
          const wasInFlight = isAttemptInFlight(current, cb.attemptId, cb.botId)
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
          if (wasInFlight && !after.frozen && cb.reason !== 'cancelled') {
            await this.runConductorCycle(cb.roomId, event)
          }
          return structuredClone(this.ensureState(cb.roomId))
        }

        case 'completed': {
          // Defense in depth across all adapters: a completion whose structured tools array
          // still has any running/pending tool is NOT completion; treat it as a heartbeat and
          // keep the item in flight (per-turn TTL / heartbeat timeouts still apply).
          if (hasInFlightTools(cb.tools)) {
            if (cb.epoch === current.epoch && isAttemptInFlight(current, cb.attemptId, cb.botId)) {
              const activityLabel = runningToolActivityLabel(cb.tools)
              this.recordHeartbeatInternal(current, {
                roomId: cb.roomId,
                taskId: cb.taskId,
                epoch: cb.epoch,
                attemptId: cb.attemptId,
                botId: cb.botId,
                ...(activityLabel ? { activityLabel } : {})
              })
            }
            return structuredClone(this.ensureState(cb.roomId))
          }

          // Ignore unknown attemptIds (never dispatched by this engine)
          if (!this.isKnownAttempt(current, cb.attemptId)) {
            return structuredClone(current)
          }
          // Duplicate completion idempotency: already-settled attempts are ignored completely
          // (not re-appended to the event log, never wake the conductor, never double-counted).
          if (current.completedAttemptIds.includes(cb.attemptId)) {
            return structuredClone(current)
          }
          // Epoch fencing: stale epoch replies are recorded as notes only and NEVER wake the conductor!
          const isStaleEpoch = cb.epoch < current.epoch
          // Unknown/cancelled/reaped attempt check: only active current-epoch attempts wake the conductor
          const wasInFlight = !isStaleEpoch && isAttemptInFlight(current, cb.attemptId, cb.botId)

          // If current-epoch attempt was already reaped (e.g. stuck after reload) or skipped, record as stale note instead of mutating active items
          const isTerminatedNonDuplicate = !isStaleEpoch && !wasInFlight

          const artifacts = cb.artifacts?.filter((a) => typeof a === 'string' && a.trim().length > 0) ?? []
          const usable = hasUsablePeerOutput({
            text: cb.text,
            media: cb.media,
            widgets: cb.widgets,
            richWidgets: cb.richWidgets,
            artifacts
          })

          // Defense in depth: an empty completion (hasUsableOutput false) while the bot's
          // adapter still reports busy must NOT finalize the attempt or cause a re-dispatch.
          if (!usable && !isStaleEpoch && wasInFlight) {
            const member =
              this.liveAttempts.get(cb.attemptId)?.member ??
              current.members.find((m) => m.botId === cb.botId)
            if (member && this.transport.isMemberBusy?.(member)) {
              this.recordHeartbeatInternal(current, {
                roomId: cb.roomId,
                taskId: cb.taskId,
                epoch: cb.epoch,
                attemptId: cb.attemptId,
                botId: cb.botId,
                activityLabel: 'Working'
              })
              return structuredClone(this.ensureState(cb.roomId))
            }
          }

          this.liveAttempts.delete(cb.attemptId)
          this.lastPersistedHeartbeatAt.delete(cb.attemptId)

          if (isTerminatedNonDuplicate) {
            // Route late completion for an already-reaped/terminated attempt as a stale note
            const staleEpoch = Math.max(0, current.epoch - 1)
            this.appendAndReduce(cb.roomId, (base) => ({
              ...base,
              type: 'PeerCompleted',
              taskId: cb.taskId,
              epoch: staleEpoch,
              attemptId: cb.attemptId,
              botId: cb.botId,
              botName: cb.botName,
              messageId: cb.messageId,
              text: cb.text,
              lifecycle: cb.lifecycle,
              hasUsableOutput: usable,
              ...(artifacts.length ? { artifacts } : {}),
              ...(cb.sessionId ? { sessionId: cb.sessionId } : {}),
              ...(cb.media?.length ? { media: cb.media } : {}),
              ...(cb.widgets?.length ? { widgets: cb.widgets } : {}),
              ...(cb.richWidgets?.length ? { richWidgets: cb.richWidgets } : {}),
              ...(cb.tools?.length ? { tools: cb.tools } : {})
            }))
            return structuredClone(this.ensureState(cb.roomId))
          }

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
            ...(cb.sessionId ? { sessionId: cb.sessionId } : {}),
            ...(cb.media?.length ? { media: cb.media } : {}),
            ...(cb.widgets?.length ? { widgets: cb.widgets } : {}),
            ...(cb.richWidgets?.length ? { richWidgets: cb.richWidgets } : {}),
            ...(cb.tools?.length ? { tools: cb.tools } : {})
          }))

          const after = this.ensureState(cb.roomId)
          if (!isStaleEpoch && wasInFlight && !after.frozen) {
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

    if (current.pendingApproval) {
      this.emitApprovalResolved({
        roomId,
        approvalId: current.pendingApproval.id,
        approved: false,
        note: reason
      })
    }
  }

  private async cancelAttempt(roomId: string, attemptId: string, botId: string): Promise<void> {
    const current = this.ensureState(roomId)
    const member =
      this.liveAttempts.get(attemptId)?.member ??
      current.members.find((m) => m.botId === botId)
    this.liveAttempts.delete(attemptId)
    this.lastPersistedHeartbeatAt.delete(attemptId)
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

  /**
   * A member's structured busy/availability state may have changed (renderer availability push,
   * an attempt ending, the reaper tick). Sends each room's queued dispatch whose member is free.
   */
  async handleAvailabilityChanged(): Promise<void> {
    await Promise.all([...this.busyQueue.keys()].map((roomId) => this.enqueueRoom(roomId, () => this.flushBusyQueue(roomId))))
  }

  private async flushBusyQueue(roomId: string): Promise<void> {
    const queued = this.busyQueue.get(roomId)
    if (!queued) return
    const state = this.ensureState(roomId)
    if (this.deletedRoomIds.has(roomId) || this.preemptedRooms.has(roomId) || state.frozen || state.epoch !== queued.epoch) {
      this.busyQueue.delete(roomId)
      return
    }
    const members = new Map(state.members.map((m) => [m.botId, m]))
    const anyFree = queued.targets.some((t) => {
      const member = members.get(t.botId)
      // Free means main's busy check is clear AND the renderer's live availability no longer lists
      // the member (main can free a moment before the renderer; flushing in that gap made the
      // validator call the member unavailable and ask the user). The renderer's next push re-flushes.
      return Boolean(
        member &&
          !this.transport.isMemberBusy?.(member) &&
          (this.transport.isMemberAvailable?.(member) ?? true)
      )
    })
    if (!anyFree) return
    this.busyQueue.delete(roomId)
    // Through the validator again: a target still busy is re-queued, the double-dispatch guard holds.
    const asks: Record<string, string> = {}
    const claims: Record<string, string> = {}
    for (const t of queued.targets) {
      if (t.ask) asks[t.botId] = t.ask
      if (t.claim) claims[t.botId] = t.claim
    }
    await this.executeValidatedDecision(roomId, {
      action: 'dispatch',
      to: queued.targets.map((t) => t.botId),
      asks,
      ...(Object.keys(claims).length ? { claims } : {}),
      flag: queued.flag || 'Queued dispatch: member is free'
    }, 'busy-queue', false)
  }

  private async runConductorCycle(roomId: string, triggerEvent: TeamEvent): Promise<void> {
    const state = this.ensureState(roomId)
    if (state.frozen || this.preemptedRooms.has(roomId)) return

    const controller = new AbortController()
    this.activeConductorControllers.set(roomId, controller)

    let rawDecision: ConductorOutput
    let providerName = this.conductor.name
    let fallbackUsed = false

    try {
      rawDecision = await this.conductor.decide(
        {
          state: structuredClone(state),
          triggerEvent,
          now: this.config.now()
        },
        controller.signal
      )
    } catch (err) {
      // If preempted by Freeze / Clear / Delete, abort immediately without fallback
      if (controller.signal.aborted || this.preemptedRooms.has(roomId)) {
        return
      }
      const detail = err instanceof Error ? err.message : String(err)
      console.error(`[team-engine] conductor provider "${this.conductor.name}" failed:`, detail)
      rawDecision = fallbackConductorDecision(state, triggerEvent, detail)
      providerName = `${this.conductor.name}:fallback`
      fallbackUsed = true
    } finally {
      if (this.activeConductorControllers.get(roomId) === controller) {
        this.activeConductorControllers.delete(roomId)
      }
    }

    if (controller.signal.aborted || this.preemptedRooms.has(roomId) || this.ensureState(roomId).frozen) {
      return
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

    // Handle `new_task`: bump epoch & create fresh task (voiding any pending approval with visible notice),
    // then ALWAYS validate and dispatch its targets through validateConductorDecision (if `to` is empty -> ask_user).
    if (rawDecision.action === 'new_task' && !current.frozen) {
      const briefText =
        triggerEvent?.type === 'UserMessage'
          ? triggerEvent.text
          : rawDecision.flag || current.brief || 'New task'
      const prevApproval = current.pendingApproval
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
      if (prevApproval) {
        this.emitApprovalResolved({
          roomId,
          approvalId: prevApproval.id,
          approved: false,
          note: 'New task started'
        })
      }
      // Route through validateConductorDecision as a dispatch (never bypass validator; empty `to` -> ask_user)
      const dispatchDecision: ConductorOutput = {
        action: 'dispatch',
        to: rawDecision.to,
        asks: rawDecision.asks,
        ...(rawDecision.claims ? { claims: rawDecision.claims } : {}),
        flag: rawDecision.flag
      }
      await this.executeValidatedDecision(roomId, dispatchDecision, providerName, fallbackUsed)
      return
    }

    // Collect unavailable and busy members from transport
    const unavailableBotIds = new Set<string>()
    const busyBotIds = new Set<string>()
    for (const m of current.members) {
      if (this.transport.isMemberBusy?.(m)) {
        busyBotIds.add(m.botId)
      }
      if (this.transport.isMemberAvailable && !this.transport.isMemberAvailable(m)) {
        unavailableBotIds.add(m.botId)
      }
    }

    const validated = validateConductorDecision(current, rawDecision, {
      now: this.config.now(),
      config: this.config.hardRules,
      claimKeysByBot: rawDecision.claims,
      unavailableBotIds,
      busyBotIds
    })

    // Record the ConductorDecision event (with any hard-rule overrides/notes/skipped targets)
    this.appendAndReduce(roomId, (base) => ({
      ...base,
      type: 'ConductorDecision',
      ...(current.taskId ? { taskId: current.taskId } : {}),
      epoch: current.epoch,
      decision: validated.decision,
      ...(validated.overriddenAction
        ? { rawDecision: validated.rawDecision, overriddenAction: validated.overriddenAction }
        : {}),
      provider: providerName,
      ...(fallbackUsed ? { fallbackUsed: true } : {}),
      ...(validated.validationNotes.length ? { validationNotes: validated.validationNotes } : {}),
      ...(validated.skippedTargets.length ? { skippedTargets: validated.skippedTargets } : {})
    }))

    current = this.ensureState(roomId)
    const effectiveAction: ConductorAction = validated.decision.action
    if (validated.queuedTargets?.length) {
      this.busyQueue.set(roomId, { epoch: current.epoch, ...(rawDecision.flag ? { flag: rawDecision.flag } : {}), targets: validated.queuedTargets })
    } else if (rawDecision.action !== 'wait') {
      this.busyQueue.delete(roomId)
    }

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
          nextEpoch: current.epoch + 1,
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

      // A wave is ONE user turn of work (resets on TaskCreated or a new UserMessage in the active task).
      const activeWave = current.wave === 0 ? 1 : current.wave
      const waveAttemptId = this.config.createId('wave')
      const now = this.config.now()
      const memberById = new Map(current.members.map((m) => [m.botId, m]))

      const targets: WaveDispatchedTarget[] = []
      for (const botId of validated.decision.to) {
        const member = memberById.get(botId)
        if (!member) continue
        const attemptId = this.config.createId('att')
        const ask = validated.decision.asks[botId] || validated.decision.flag || current.brief
        const rawClaim = validated.decision.claims?.[botId]?.trim()
        const normClaimKey = rawClaim ? normalizeClaimKey(rawClaim) : ''
        targets.push({
          botId: member.botId,
          name: member.name,
          ask,
          ...(normClaimKey ? { claimKey: normClaimKey, claimLabel: rawClaim } : {}),
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          itemId: this.config.createId('item'),
          attemptId,
          expiresAt:
            now +
            (this.config.itemTtlMs > 0
              ? this.config.itemTtlMs
              : Math.max(this.config.heartbeatTimeoutMs, 15 * 60_000))
        })
      }

      if (targets.length === 0) return

      const { state: dispatchedState } = this.appendAndReduce(roomId, (base) => ({
        ...base,
        type: 'WaveDispatched',
        taskId: current.taskId!,
        epoch: current.epoch,
        wave: activeWave,
        attemptId: waveAttemptId,
        targets,
        ...(validated.skippedTargets.length ? { skipped: validated.skippedTargets } : {}),
        ...(validated.decision.flag ? { reason: validated.decision.flag } : {})
      }))

      // Collect recent user references to pass along with the turn command
      const recentReferences = collectRecentReferences(dispatchedState)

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
          wave: activeWave,
          attemptId: target.attemptId,
          member,
          prompt,
          ask: target.ask,
          ...(recentReferences.length > 0 ? { references: recentReferences } : {})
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

function collectRecentReferences(state: TeamRoomState): TeamReference[] {
  const refs: TeamReference[] = []
  for (const msg of state.messages.slice(-12)) {
    if (msg.notice || msg.staleNote || !msg.references?.length) continue
    for (const ref of msg.references) {
      refs.push({ label: ref.label, text: ref.text })
    }
  }
  return refs.slice(-8)
}

function formatMessageWithRefs(msg: TeamRoomState['messages'][number]): string {
  const base = `${msg.author}: ${msg.text}`
  if (!msg.references?.length) return base
  const refBlock = msg.references
    .map((r) => `[Attachment: ${r.label}]\n${r.text}`)
    .join('\n\n')
  return `${base}\n\n${refBlock}`
}

function formatRoomWorkScope(roomId: string, taskId: string): string {
  const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 64)
  return `room:${clean(roomId)}/task:${clean(taskId)}`
}

/**
 * Builds the peer turn prompt.
 * Respects `refusesRoomFrame` for Hark (`platform === 'hark'`): plain natural-language framing
 * with zero control-tag or multi-agent protocol jargon.
 */
export function buildPeerTurnPrompt(
  state: TeamRoomState,
  member: TeamMemberInfo,
  ask?: string
): string {
  const plainAssistant = member.platform === 'hark'
  const recent = state.messages
    .filter((m) => !m.notice && !m.staleNote)
    .slice(-12)
    .map(formatMessageWithRefs)
    .join('\n\n')

  if (plainAssistant) {
    const parts = [
      'Please help with the user’s request below using the context provided.',
      state.brief ? `User request: ${state.brief}` : '',
      ask && ask !== state.brief ? `Focus on: ${ask}` : '',
      state.taskId
        ? `Work scope (if using claim_resource): ${formatRoomWorkScope(state.roomId, state.taskId)}`
        : '',
      recent ? `Recent discussion:\n${recent}` : '',
      'Reply directly and concisely with your findings, answer, or concrete question.'
    ].filter(Boolean)
    return parts.join('\n\n')
  }

  const parts = [
    `Goal: ${state.brief}`,
    ask ? `Your assignment (@${member.name}): ${ask}` : '',
    state.taskId
      ? `Work scope (for claim_resource): ${formatRoomWorkScope(state.roomId, state.taskId)}`
      : '',
    recent ? `Recent room discussion:\n${recent}` : '',
    'Respond directly with your findings, output, or concrete question. Do not emit control tags.'
  ].filter(Boolean)
  return parts.join('\n\n')
}

export { createInitialTeamRoomState }
