import type {
  ConductorAction,
  ConductorOutput,
  TeamLease,
  TeamRoomState,
  TeamSkippedTarget
} from '@shared/teamEngine'
import { getActiveLeases, getInFlightItems, normalizeClaimKey } from './reducer'

export interface HardRuleConfig {
  /** Max total peer dispatches permitted within a single wave (one task run). */
  maxDispatchesPerWave: number
  /** Max wall clock duration (ms) for a single wave before circuit-breaking. */
  maxWaveWallTimeMs: number
  /** Max repeats/bounces with zero structured progress before pausing for user input. */
  maxLoopBounces: number
}

export const DEFAULT_HARD_RULE_CONFIG: HardRuleConfig = {
  maxDispatchesPerWave: 8,
  maxWaveWallTimeMs: 15 * 60_000,
  maxLoopBounces: 3
}

export interface ValidatedDecision {
  decision: ConductorOutput
  rawDecision: ConductorOutput
  overriddenAction?: ConductorAction
  validationNotes: string[]
  skippedTargets: TeamSkippedTarget[]
  /**
   * Targets skipped only because their adapter is busy outside this room. The engine queues
   * them and dispatches when the member's busy signal clears (busy means wait, not ask_user).
   */
  queuedTargets?: Array<{ botId: string; ask?: string; claim?: string }>
}

/**
 * Structural exact-key lease conflict check.
 * Compares ONLY exact normalized claim keys — NEVER performs text/token matching on prose.
 */
export function findConflictingLease(
  targetBotId: string,
  explicitClaimKey: string | undefined,
  activeLeases: readonly TeamLease[]
): TeamLease | undefined {
  if (!explicitClaimKey) return undefined
  const normExplicit = normalizeClaimKey(explicitClaimKey)
  if (!normExplicit) return undefined

  for (const lease of activeLeases) {
    if (lease.ownerBotId === targetBotId) continue
    const normLease = normalizeClaimKey(lease.key)
    if (normLease && normExplicit === normLease) {
      return lease
    }
  }
  return undefined
}

export interface DetectedLoop {
  period: number
  cycleKeys: string[]
}

function entryTargetsKey(entry: { botId: string; targetsKey?: string; botIds?: string[] }): string {
  if (entry.targetsKey) return entry.targetsKey
  if (entry.botIds?.length) return [...entry.botIds].sort().join(',')
  return entry.botId
}

/**
 * Detects repeating dispatch loops with ZERO structured progress (`progressVersion` unchanged):
 * - Period 1 (A -> A -> A -> A): same target set repeated > maxLoopBounces times
 * - Period 2 (A -> B -> A -> B -> A): two-target bounce > maxLoopBounces transitions
 * - Period 3..4 (A -> B -> C -> A -> B -> C -> A): longer cycles repeating 2+ full cycles
 */
export function detectTurnLoop(
  state: TeamRoomState,
  proposedTargets: readonly string[],
  maxLoopBounces: number,
  proposedClaims?: Readonly<Record<string, string>>
): DetectedLoop | null {
  if (proposedTargets.length === 0) return null

  // A new structural claim not already held by the target bot counts as structured progress.
  if (proposedClaims) {
    for (const botId of proposedTargets) {
      const rawClaim = proposedClaims[botId]
      if (!rawClaim) continue
      const normKey = normalizeClaimKey(rawClaim)
      if (!normKey) continue
      const alreadyHeld = state.leases.some(
        (l) => l.epoch === state.epoch && l.key === normKey && l.ownerBotId === botId
      )
      if (!alreadyHeld) return null
    }
  }

  const currentProgress = state.progressVersion
  const proposedKey = [...proposedTargets].sort().join(',')

  // Collect trailing contiguous window where progressVersion stayed flat at currentProgress.
  const flatKeys: string[] = []
  for (let i = state.recentTurns.length - 1; i >= 0; i--) {
    const entry = state.recentTurns[i]!
    if (entry.progressVersion !== currentProgress) break
    flatKeys.push(entryTargetsKey(entry))
  }
  flatKeys.reverse()
  flatKeys.push(proposedKey)

  // Period 1: A -> A -> A -> A (maxLoopBounces repeats after the initial dispatch = maxLoopBounces + 1 entries)
  const repeatWindow = maxLoopBounces + 1
  if (flatKeys.length >= repeatWindow) {
    const tail = flatKeys.slice(-repeatWindow)
    if (tail.every((k) => k === proposedKey)) {
      return { period: 1, cycleKeys: [proposedKey] }
    }
  }

  // Period 2: A -> B -> A -> B -> A (maxLoopBounces + 2 entries = maxLoopBounces + 1 bounces > maxLoopBounces)
  const bounceWindow = maxLoopBounces + 2
  if (flatKeys.length >= bounceWindow) {
    const tail = flatKeys.slice(-bounceWindow)
    const a = tail[tail.length - 1]!
    const b = tail[tail.length - 2]!
    if (a !== b) {
      let ok = true
      for (let i = tail.length - 1; i >= 0; i--) {
        const expected = (tail.length - 1 - i) % 2 === 0 ? a : b
        if (tail[i] !== expected) {
          ok = false
          break
        }
      }
      if (ok) {
        return { period: 2, cycleKeys: [a, b] }
      }
    }
  }

  // Period 3..4: longer cycles repeating at least 2 full periods + next step (2 * p + 1 entries)
  for (let period = 3; period <= 4; period++) {
    const cycleWindow = period * 2 + 1
    if (flatKeys.length < cycleWindow) continue
    const tail = flatKeys.slice(-cycleWindow)
    const periodSlice = tail.slice(0, period)
    // Ensure it is a genuine period-p cycle (not all identical)
    if (new Set(periodSlice).size < 2) continue
    let matches = true
    for (let i = period; i < tail.length; i++) {
      if (tail[i] !== tail[i - period]) {
        matches = false
        break
      }
    }
    if (matches) {
      return { period, cycleKeys: periodSlice }
    }
  }

  return null
}

/**
 * Checks whether a peer's completed turn contains usable output.
 */
export function hasUsablePeerOutput(payload: {
  text?: string
  media?: unknown[]
  widgets?: unknown[]
  richWidgets?: unknown[]
  artifacts?: string[]
}): boolean {
  if (typeof payload.text === 'string' && payload.text.trim().length > 0) return true
  if (payload.media && payload.media.length > 0) return true
  if (payload.widgets && payload.widgets.length > 0) return true
  if (payload.richWidgets && payload.richWidgets.length > 0) return true
  if (payload.artifacts && payload.artifacts.length > 0) return true
  return false
}

/**
 * Enforces ALL hard rules in code before the engine executes any conductor decision.
 *
 * Rules enforced:
 * 0. Frozen room refuses all dispatches/continuations/finishes.
 * 1. `finish` is refused while any item is in flight, any active lease is held,
 *    any pendingApproval is open, or ANY unresolved no_output item exists in the current task.
 * 2. Never dispatch a bot that is already busy/in-flight, unavailable, or taking an exact
 *    normalized claim held by another bot (or another bot in the same dispatch).
 * 3. `dispatch` / `continue_task` with empty `to` never leaves a silent executing phase
 *    (`wait` if work is in flight, `ask_user` otherwise).
 * 4. Circuit breakers: max dispatches per wave (accumulated across a task run), max wall
 *    time per wave, and structured loop detector (A->A repeats, A<->B bounces, longer cycles
 *    with zero structured progress -> ask_user).
 */
export function validateConductorDecision(
  state: TeamRoomState,
  rawDecision: ConductorOutput,
  options: {
    now?: number
    config?: Partial<HardRuleConfig>
    claimKeysByBot?: Record<string, string>
    unavailableBotIds?: ReadonlySet<string>
    busyBotIds?: ReadonlySet<string>
  } = {}
): ValidatedDecision {
  const now = options.now ?? Date.now()
  const config: HardRuleConfig = { ...DEFAULT_HARD_RULE_CONFIG, ...options.config }
  const validationNotes: string[] = []
  const skippedTargets: TeamSkippedTarget[] = []
  const inFlight = getInFlightItems(state)
  const activeLeases = getActiveLeases(state, now)
  const memberById = new Map(state.members.map((m) => [m.botId, m]))

  const mergedClaims: Record<string, string> = {
    ...(rawDecision.claims ?? {}),
    ...(options.claimKeysByBot ?? {})
  }

  const clonedOptions = Array.isArray(rawDecision.options)
    ? rawDecision.options
        .filter((o): o is string => typeof o === 'string' && Boolean(o.trim()))
        .map((o) => o.trim())
    : []

  const clonedRaw: ConductorOutput = {
    action: rawDecision.action,
    to: [...rawDecision.to],
    asks: { ...rawDecision.asks },
    ...(Object.keys(mergedClaims).length > 0 ? { claims: { ...mergedClaims } } : {}),
    ...(clonedOptions.length > 0 ? { options: [...clonedOptions] } : {}),
    flag: rawDecision.flag
  }

  // Rule 0: Frozen room blocks all automated dispatch/finish
  if (state.frozen && rawDecision.action !== 'ignore' && rawDecision.action !== 'ask_user') {
    const reason = 'Room is frozen; automated dispatch blocked.'
    validationNotes.push(reason)
    return {
      decision: { action: 'ignore', to: [], asks: {}, flag: reason },
      rawDecision: clonedRaw,
      overriddenAction: 'ignore',
      validationNotes,
      skippedTargets
    }
  }

  // Rule 1: `finish` refused while items are in flight, leases are held, pendingApproval is open,
  // or ANY unresolved no_output item exists in the current task (across all waves).
  if (rawDecision.action === 'finish') {
    const unresolvedNoOutput = state.items.filter(
      (i) =>
        i.epoch === state.epoch &&
        (!state.taskId || i.taskId === state.taskId) &&
        i.status === 'no_output'
    )
    const openApproval =
      state.pendingApproval &&
      state.pendingApproval.epoch === state.epoch &&
      (!state.taskId || state.pendingApproval.taskId === state.taskId)
        ? state.pendingApproval
        : undefined

    if (
      inFlight.length > 0 ||
      activeLeases.length > 0 ||
      unresolvedNoOutput.length > 0 ||
      openApproval
    ) {
      const reasons: string[] = []
      if (inFlight.length > 0) {
        reasons.push(`in-flight work: ${inFlight.map((i) => i.ownerName).join(', ')}`)
      }
      if (activeLeases.length > 0) {
        reasons.push(
          `active leases: ${activeLeases.map((l) => `${l.ownerName} (${l.label})`).join(', ')}`
        )
      }
      if (openApproval) {
        reasons.push(`pending approval: ${openApproval.ownerName}`)
      }
      if (unresolvedNoOutput.length > 0) {
        reasons.push(
          `unresolved empty output: ${unresolvedNoOutput.map((i) => i.ownerName).join(', ')}`
        )
      }
      const nextAction: ConductorAction = inFlight.length > 0 && !openApproval ? 'wait' : 'ask_user'
      const note = `Refused finish while ${reasons.join(' and ')}`
      validationNotes.push(note)
      return {
        decision: {
          action: nextAction,
          to: [],
          asks: {},
          flag: note
        },
        rawDecision: clonedRaw,
        overriddenAction: nextAction,
        validationNotes,
        skippedTargets
      }
    }
    return {
      decision: { action: 'finish', to: [], asks: {}, flag: rawDecision.flag || 'Task complete' },
      rawDecision: clonedRaw,
      validationNotes,
      skippedTargets
    }
  }

  // Rule 1b: Never leave an active executing room silently hung on `wait` / `ignore` with nothing in flight.
  if (rawDecision.action === 'wait' && inFlight.length === 0) {
    const note = 'Refused wait while nothing is in flight; needs user input'
    validationNotes.push(note)
    return {
      decision: {
        action: 'ask_user',
        to: [],
        asks: {},
        flag:
          rawDecision.flag ||
          'Nothing is running in this room; choose Continue, Ask Team, or Mark Done'
      },
      rawDecision: clonedRaw,
      overriddenAction: 'ask_user',
      validationNotes,
      skippedTargets
    }
  }

  if (
    rawDecision.action === 'ignore' &&
    !state.frozen &&
    state.phase === 'executing' &&
    inFlight.length === 0
  ) {
    const note = 'Refused ignore during executing phase while nothing is in flight; needs user input'
    validationNotes.push(note)
    return {
      decision: {
        action: 'ask_user',
        to: [],
        asks: {},
        flag:
          rawDecision.flag ||
          'No active work is running; choose Continue, Ask Team, or Mark Done'
      },
      rawDecision: clonedRaw,
      overriddenAction: 'ask_user',
      validationNotes,
      skippedTargets
    }
  }

  // Actions that dispatch bots: `dispatch` and `continue_task`
  const isDispatchAction =
    rawDecision.action === 'dispatch' || rawDecision.action === 'continue_task'

  if (!isDispatchAction) {
    const decision: ConductorOutput =
      clonedRaw.action === 'ask_user'
        ? clonedRaw
        : {
            action: clonedRaw.action,
            to: [...clonedRaw.to],
            asks: { ...clonedRaw.asks },
            ...(clonedRaw.claims ? { claims: { ...clonedRaw.claims } } : {}),
            flag: clonedRaw.flag
          }
    return {
      decision,
      rawDecision: clonedRaw,
      validationNotes,
      skippedTargets
    }
  }

  // Empty `to` on dispatch/continue_task: never leave a silent executing phase
  if (rawDecision.to.length === 0) {
    const nextAction: ConductorAction = inFlight.length > 0 ? 'wait' : 'ask_user'
    const note =
      inFlight.length > 0
        ? 'No new targets specified; waiting on in-flight work'
        : 'No targets specified while nothing is in flight; needs user input'
    validationNotes.push(note)
    return {
      decision: { action: nextAction, to: [], asks: {}, flag: rawDecision.flag || note },
      rawDecision: clonedRaw,
      overriddenAction: nextAction,
      validationNotes,
      skippedTargets
    }
  }

  // Rule 4a: Max wave wall time circuit breaker
  if (
    state.waveStartedAt !== undefined &&
    state.wave > 0 &&
    now - state.waveStartedAt > config.maxWaveWallTimeMs
  ) {
    const note = `Wave wall-time circuit breaker tripped (${Math.round((now - state.waveStartedAt) / 1000)}s > ${Math.round(config.maxWaveWallTimeMs / 1000)}s)`
    validationNotes.push(note)
    return {
      decision: { action: 'ask_user', to: [], asks: {}, flag: note },
      rawDecision: clonedRaw,
      overriddenAction: 'ask_user',
      validationNotes,
      skippedTargets
    }
  }

  // Rule 2: Filter targets against roster, busy/in-flight state, unavailable bots,
  // active structural claims/leases, and same-dispatch duplicate claims.
  const seen = new Set<string>()
  const allowedTargets: string[] = []
  const allowedAsks: Record<string, string> = {}
  const allowedClaims: Record<string, string> = {}
  const claimsInThisDispatch = new Map<string, { botId: string; name: string; label: string }>()
  const queuedTargets: NonNullable<ValidatedDecision['queuedTargets']> = []

  const inFlightLeaseLike: TeamLease[] = inFlight
    .filter((i) => Boolean(i.claimKey))
    .map((i) => ({
      key: normalizeClaimKey(i.claimKey!),
      label: i.claimLabel || i.claimKey!,
      ownerBotId: i.ownerBotId,
      ownerName: i.ownerName,
      attemptId: i.attemptId,
      taskId: i.taskId,
      epoch: i.epoch,
      acquiredAt: i.startedAt,
      expiresAt: i.expiresAt
    }))

  for (const botId of rawDecision.to) {
    if (seen.has(botId)) continue
    seen.add(botId)
    const member = memberById.get(botId)
    if (!member) {
      validationNotes.push(`Dropped unknown target ${botId}`)
      skippedTargets.push({ botId, name: botId, reason: 'unknown roster member', code: 'unknown_member' })
      continue
    }

    const busyItem = inFlight.find((item) => item.ownerBotId === botId)
    const adapterBusy = Boolean(options.busyBotIds?.has(botId))
    if (busyItem) {
      const reason = adapterBusy
        ? `already busy in wave ${busyItem.wave} (adapter reports busy)`
        : `already busy in wave ${busyItem.wave}`
      validationNotes.push(`Blocked double-dispatch to ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason, code: 'busy_in_flight' })
      continue
    }

    if (adapterBusy) {
      const reason = 'adapter reports busy'
      validationNotes.push(`Blocked double-dispatch to ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason, code: 'adapter_busy' })
      const queuedAsk = rawDecision.asks[botId]
      const queuedClaim = mergedClaims[botId]?.trim()
      queuedTargets.push({ botId, ...(queuedAsk ? { ask: queuedAsk } : {}), ...(queuedClaim ? { claim: queuedClaim } : {}) })
      continue
    }

    if (options.unavailableBotIds?.has(botId)) {
      const reason = 'offline or unavailable'
      validationNotes.push(`Skipped ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason, code: 'unavailable' })
      continue
    }

    const ask = rawDecision.asks[botId]
    const rawClaim = mergedClaims[botId]?.trim()
    const normClaim = rawClaim ? normalizeClaimKey(rawClaim) : ''

    if (normClaim) {
      const conflictingLease = findConflictingLease(botId, normClaim, activeLeases)
      if (conflictingLease) {
        const reason = `claim '${conflictingLease.label}' is held by ${conflictingLease.ownerName}`
        validationNotes.push(`Blocked dispatch to ${member.name}: ${reason}`)
        skippedTargets.push({ botId, name: member.name, reason, code: 'claim_conflict' })
        continue
      }

      const inFlightConflict = findConflictingLease(botId, normClaim, inFlightLeaseLike)
      if (inFlightConflict) {
        const reason = `work '${inFlightConflict.label}' is already in flight with ${inFlightConflict.ownerName}`
        validationNotes.push(`Blocked dispatch to ${member.name}: ${reason}`)
        skippedTargets.push({ botId, name: member.name, reason, code: 'in_flight_claim_conflict' })
        continue
      }

      const sameDispatchConflict = claimsInThisDispatch.get(normClaim)
      if (sameDispatchConflict) {
        const reason = `claim '${sameDispatchConflict.label}' already taken in this dispatch by ${sameDispatchConflict.name}`
        validationNotes.push(`Blocked dispatch to ${member.name}: ${reason}`)
        skippedTargets.push({ botId, name: member.name, reason, code: 'duplicate_dispatch_claim' })
        continue
      }

      claimsInThisDispatch.set(normClaim, {
        botId: member.botId,
        name: member.name,
        label: rawClaim!
      })
      allowedClaims[botId] = rawClaim!
    }

    allowedTargets.push(botId)
    if (ask) allowedAsks[botId] = ask
  }

  if (allowedTargets.length === 0) {
    // A bot busy elsewhere is a wait: the engine dispatches the queued turn once it is free.
    const nextAction: ConductorAction = inFlight.length > 0 || queuedTargets.length > 0 ? 'wait' : 'ask_user'
    const note =
      validationNotes.length > 0
        ? validationNotes.join('; ')
        : 'No eligible targets available for dispatch'
    return {
      decision: { action: nextAction, to: [], asks: {}, flag: note },
      rawDecision: clonedRaw,
      overriddenAction: nextAction,
      validationNotes: validationNotes.length > 0 ? validationNotes : [note],
      skippedTargets,
      ...(queuedTargets.length ? { queuedTargets } : {})
    }
  }

  // Rule 4b: Max dispatches per wave circuit breaker
  if (state.waveDispatchCount + allowedTargets.length > config.maxDispatchesPerWave) {
    const note = `Max dispatches per wave exceeded (${state.waveDispatchCount} + ${allowedTargets.length} > ${config.maxDispatchesPerWave})`
    validationNotes.push(note)
    return {
      decision: { action: 'ask_user', to: [], asks: {}, flag: note },
      rawDecision: clonedRaw,
      overriddenAction: 'ask_user',
      validationNotes,
      skippedTargets
    }
  }

  // Rule 4c: Structured loop detector (A->A repeats, A<->B bounces, longer cycles with zero structured progress)
  const loop = detectTurnLoop(state, allowedTargets, config.maxLoopBounces, allowedClaims)
  if (loop) {
    const labelFor = (key: string) =>
      key
        .split(',')
        .map((id) => memberById.get(id)?.name ?? id)
        .join('+')
    const cycleDesc = loop.cycleKeys.map(labelFor).join(' -> ')
    const note =
      loop.period === 1
        ? `Loop detected: ${cycleDesc} repeated ${config.maxLoopBounces}x with no structured progress`
        : `Loop detected: ${cycleDesc} cycled with no structured progress`
    validationNotes.push(note)
    return {
      decision: { action: 'ask_user', to: [], asks: {}, flag: note },
      rawDecision: clonedRaw,
      overriddenAction: 'ask_user',
      validationNotes,
      skippedTargets
    }
  }

  return {
    decision: {
      action: rawDecision.action,
      to: allowedTargets,
      asks: allowedAsks,
      ...(Object.keys(allowedClaims).length > 0 ? { claims: allowedClaims } : {}),
      flag: rawDecision.flag
    },
    rawDecision: clonedRaw,
    validationNotes,
    skippedTargets,
    ...(queuedTargets.length ? { queuedTargets } : {})
  }
}
