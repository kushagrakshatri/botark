import type {
  ConductorAction,
  ConductorOutput,
  TeamLease,
  TeamRoomState
} from '@shared/teamEngine'
import { getActiveLeases, getInFlightItems, normalizeClaimKey } from './reducer'

export interface HardRuleConfig {
  /** Max total peer dispatches permitted within a single wave. */
  maxDispatchesPerWave: number
  /** Max wall clock duration (ms) for a single wave before circuit-breaking. */
  maxWaveWallTimeMs: number
  /** Max back-and-forth bounces between the same two bots with no new artifacts/facts. */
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
  skippedTargets: Array<{ botId: string; name: string; reason: string }>
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'into',
  'onto',
  'your',
  'our',
  'now',
  'please',
  'can',
  'you',
  'run',
  'get',
  'check',
  'com',
  'org',
  'net',
  'www'
])

function tokenizeClaimScope(raw: string): string[] {
  // Collapse ampersands inside brand names (e.g. "AT&T" -> "att") before tokenizing
  const collapsed = raw.replace(/([a-zA-Z])&([a-zA-Z])/g, '$1$2')
  const norm = normalizeClaimKey(collapsed)
  if (!norm) return []
  return [...new Set(norm.split(' ').filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok)))]
}

/**
 * Determines whether a proposed dispatch (claimKey or ask text) collides with an
 * active claim/lease held by a DIFFERENT bot.
 */
export function findConflictingLease(
  targetBotId: string,
  ask: string | undefined,
  explicitClaimKey: string | undefined,
  activeLeases: readonly TeamLease[]
): TeamLease | undefined {
  const normExplicit = explicitClaimKey
    ? normalizeClaimKey(explicitClaimKey.replace(/([a-zA-Z])&([a-zA-Z])/g, '$1$2'))
    : ''
  const askTokens = new Set([
    ...tokenizeClaimScope(explicitClaimKey ?? ''),
    ...tokenizeClaimScope(ask ?? '')
  ])

  for (const lease of activeLeases) {
    if (lease.ownerBotId === targetBotId) continue
    const normLease = normalizeClaimKey(lease.key.replace(/([a-zA-Z])&([a-zA-Z])/g, '$1$2'))
    if (normExplicit && normLease && normExplicit === normLease) {
      return lease
    }
    const leaseTokens = tokenizeClaimScope(lease.label || lease.key)
    if (leaseTokens.length === 0 || askTokens.size === 0) continue
    let overlap = 0
    for (const tok of leaseTokens) {
      if (askTokens.has(tok)) overlap++
    }
    const threshold = leaseTokens.length <= 2 ? leaseTokens.length : 2
    if (overlap >= threshold) {
      return lease
    }
  }
  return undefined
}

/**
 * Detects an A <-> B bounce loop with zero new artifacts/facts recorded.
 * Returns the pair of bouncing botIds if the proposed target would exceed `maxLoopBounces`.
 */
export function detectTwoBotLoop(
  state: TeamRoomState,
  proposedTargets: readonly string[],
  maxLoopBounces: number
): [string, string] | null {
  if (proposedTargets.length !== 1) return null
  const nextBotId = proposedTargets[0]!
  const currentFactCount = state.artifacts.length + state.facts.length
  const sequence = [
    ...state.recentTurns,
    { botId: nextBotId, at: state.updatedAt, factCount: currentFactCount }
  ]
  if (sequence.length < maxLoopBounces + 2) return null

  const tail = sequence[sequence.length - 1]!
  const prev = sequence[sequence.length - 2]!
  if (tail.botId === prev.botId) return null
  if (tail.factCount !== currentFactCount || prev.factCount !== currentFactCount) return null

  const botA = tail.botId
  const botB = prev.botId
  let bounces = 0
  for (let i = sequence.length - 1; i >= 1; i--) {
    const cur = sequence[i]!
    const prior = sequence[i - 1]!
    if (cur.factCount !== currentFactCount || prior.factCount !== currentFactCount) break
    if (
      (cur.botId === botA && prior.botId === botB) ||
      (cur.botId === botB && prior.botId === botA)
    ) {
      bounces++
    } else {
      break
    }
  }

  return bounces > maxLoopBounces ? [botA, botB] : null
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
 * 1. Frozen room refuses all dispatches/continuations.
 * 2. `finish` is refused while any item is in flight or any active lease is held.
 * 3. Never dispatch a bot that is already busy/in-flight OR onto work another bot holds
 *    an active claim/lease on.
 * 4. Circuit breakers: max dispatches per wave, max wall time per wave, and A<->B loop
 *    detector (3x bounce with no new artifacts/facts -> ask_user).
 */
export function validateConductorDecision(
  state: TeamRoomState,
  rawDecision: ConductorOutput,
  options: {
    now?: number
    config?: Partial<HardRuleConfig>
    claimKeysByBot?: Record<string, string>
    unavailableBotIds?: ReadonlySet<string>
  } = {}
): ValidatedDecision {
  const now = options.now ?? Date.now()
  const config: HardRuleConfig = { ...DEFAULT_HARD_RULE_CONFIG, ...options.config }
  const validationNotes: string[] = []
  const skippedTargets: Array<{ botId: string; name: string; reason: string }> = []
  const inFlight = getInFlightItems(state)
  const activeLeases = getActiveLeases(state, now)
  const memberById = new Map(state.members.map((m) => [m.botId, m]))

  const clonedRaw: ConductorOutput = {
    action: rawDecision.action,
    to: [...rawDecision.to],
    asks: { ...rawDecision.asks },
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

  // Rule 2: `finish` refused while any item is in flight or any active lease is held
  if (rawDecision.action === 'finish') {
    const unresolvedNoOutput = state.items.filter(
      (i) => i.epoch === state.epoch && i.wave === state.wave && i.status === 'no_output'
    )
    if (inFlight.length > 0 || activeLeases.length > 0 || unresolvedNoOutput.length > 0) {
      const reasons: string[] = []
      if (inFlight.length > 0) {
        reasons.push(
          `in-flight work: ${inFlight.map((i) => i.ownerName).join(', ')}`
        )
      }
      if (activeLeases.length > 0) {
        reasons.push(
          `active leases: ${activeLeases.map((l) => `${l.ownerName} (${l.label})`).join(', ')}`
        )
      }
      if (unresolvedNoOutput.length > 0) {
        reasons.push(
          `unresolved empty output: ${unresolvedNoOutput.map((i) => i.ownerName).join(', ')}`
        )
      }
      const nextAction: ConductorAction = inFlight.length > 0 ? 'wait' : 'ask_user'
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

  // Actions that dispatch bots: `dispatch` and `continue_task` (when `to` is non-empty)
  const isDispatching =
    rawDecision.action === 'dispatch' ||
    (rawDecision.action === 'continue_task' && rawDecision.to.length > 0)

  if (!isDispatching) {
    return {
      decision: clonedRaw,
      rawDecision: clonedRaw,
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

  // Rule 1: Filter targets against roster, busy/in-flight state, unavailable bots, and active claims/leases
  const seen = new Set<string>()
  const allowedTargets: string[] = []
  const allowedAsks: Record<string, string> = {}

  for (const botId of rawDecision.to) {
    if (seen.has(botId)) continue
    seen.add(botId)
    const member = memberById.get(botId)
    if (!member) {
      validationNotes.push(`Dropped unknown target ${botId}`)
      skippedTargets.push({ botId, name: botId, reason: 'unknown roster member' })
      continue
    }

    if (options.unavailableBotIds?.has(botId)) {
      const reason = 'offline or unavailable'
      validationNotes.push(`Skipped ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason })
      continue
    }

    const busyItem = inFlight.find((item) => item.ownerBotId === botId)
    if (busyItem) {
      const reason = `already busy in wave ${busyItem.wave}`
      validationNotes.push(`Blocked double-dispatch to ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason })
      continue
    }

    const ask = rawDecision.asks[botId]
    const explicitClaimKey = options.claimKeysByBot?.[botId]
    const conflictingLease = findConflictingLease(
      botId,
      ask ?? rawDecision.flag,
      explicitClaimKey,
      activeLeases
    )
    if (conflictingLease) {
      const reason = `claim '${conflictingLease.label}' is held by ${conflictingLease.ownerName}`
      validationNotes.push(`Blocked dispatch to ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason })
      continue
    }

    // Also block if another bot has an in-flight item whose claimKey conflicts
    const inFlightLeaseLike: TeamLease[] = inFlight
      .filter((i) => i.ownerBotId !== botId && (i.claimKey || i.claimLabel))
      .map((i) => ({
        key: i.claimKey || normalizeClaimKey(i.claimLabel || ''),
        label: i.claimLabel || i.claimKey || '',
        ownerBotId: i.ownerBotId,
        ownerName: i.ownerName,
        attemptId: i.attemptId,
        taskId: i.taskId,
        epoch: i.epoch,
        acquiredAt: i.startedAt,
        expiresAt: i.expiresAt
      }))
    const inFlightConflict = findConflictingLease(
      botId,
      ask ?? rawDecision.flag,
      explicitClaimKey,
      inFlightLeaseLike
    )
    if (inFlightConflict) {
      const reason = `work '${inFlightConflict.label}' is already in flight with ${inFlightConflict.ownerName}`
      validationNotes.push(`Blocked dispatch to ${member.name}: ${reason}`)
      skippedTargets.push({ botId, name: member.name, reason })
      continue
    }

    allowedTargets.push(botId)
    if (ask) allowedAsks[botId] = ask
  }

  if (allowedTargets.length === 0) {
    const nextAction: ConductorAction = inFlight.length > 0 ? 'wait' : 'ask_user'
    const note =
      validationNotes.length > 0
        ? validationNotes.join('; ')
        : 'No eligible targets available for dispatch'
    return {
      decision: { action: nextAction, to: [], asks: {}, flag: note },
      rawDecision: clonedRaw,
      overriddenAction: nextAction,
      validationNotes: validationNotes.length > 0 ? validationNotes : [note],
      skippedTargets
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

  // Rule 4c: A <-> B loop detector (3x bounces with no new artifacts/facts -> ask_user)
  const loopPair = detectTwoBotLoop(state, allowedTargets, config.maxLoopBounces)
  if (loopPair) {
    const nameA = memberById.get(loopPair[0])?.name ?? loopPair[0]
    const nameB = memberById.get(loopPair[1])?.name ?? loopPair[1]
    const note = `Loop detected: ${nameA} and ${nameB} bounced ${config.maxLoopBounces}x with no new artifacts or facts`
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
      flag: rawDecision.flag
    },
    rawDecision: clonedRaw,
    validationNotes,
    skippedTargets
  }
}
