import type { DispatchAgentTarget, DispatchActiveRunKind, DispatchActiveRunPhase } from '@shared/dispatchMcp'
import { DISPATCH_ACTIVE_RUN_PHASES } from '@shared/dispatchMcp'
import { toWellFormedText } from '@shared/transcriptExport'
import { sanitizeUntrustedText } from '../miniapps/sanitize'
import { redactDispatchSummary } from './dispatchAuditLog'

export const ACTIVE_RUNS_MAX_ENTRIES = 256
export const ACTIVE_RUN_STUCK_THRESHOLD_MS = 120_000
export const ACTIVE_RUN_SUMMARY_MAX_CHARS = 120
export const ACTIVE_RUN_ID_MAX_CHARS = 128
const ACTIVE_RUN_LABEL_MAX_CHARS = 120
const ACTIVE_RUN_INTERNAL_ID_MAX_CHARS = 256

const VALID_KINDS: ReadonlySet<string> = new Set<DispatchActiveRunKind>(['bot', 'room'])
const VALID_PHASES: ReadonlySet<string> = new Set<DispatchActiveRunPhase>(DISPATCH_ACTIVE_RUN_PHASES)

const DEFAULT_PHASE_SUMMARY: Record<DispatchActiveRunPhase, string> = {
  queued: 'Queued',
  connecting: 'Connecting',
  streaming: 'Streaming reply',
  waiting_tool: 'Waiting on tool',
  waiting_approval: 'Waiting for approval',
  retrying: 'Retrying'
}

export type ActiveRunSource = 'main' | 'renderer'

export interface ActiveRunUpsert {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  /** Main-process-only scope correlation; never exposed in `ActiveRunView`. */
  accountId?: string
  /** Main-process-only scope correlation; never exposed in `ActiveRunView`. */
  agentId?: string
  roomId?: string
  /** Main-process-only correlation; never exposed in `ActiveRunView`. */
  sessionId?: string
  phase: DispatchActiveRunPhase
  startedAt?: number
  lastSummary?: string
}

/** Internal registry record. Contains scope/correlation ids that must never be sent to MCP callers. */
export interface ActiveRunRecord {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  accountId?: string
  agentId?: string
  roomId?: string
  sessionId?: string
  phase: DispatchActiveRunPhase
  startedAt: number
  lastActivityAt: number
  lastSummary: string
  source: ActiveRunSource
  /** `WebContents.id` of the renderer that reported this run, used to purge runs on reload/crash. */
  ownerWebContentsId?: number
  seq: number
}

/** Public, whitelisted live-run view returned by `list_active_runs`. */
export interface ActiveRunView {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  roomId?: string
  phase: DispatchActiveRunPhase
  startedAt: number
  lastActivityAt: number
  elapsedMs: number
  idleMs: number
  stuck: boolean
  lastSummary: string
}

export interface ActiveRunsRegistryOptions {
  maxEntries?: number
  stuckThresholdMs?: number
  now?: () => number
}

/**
 * Sanitize a run status summary: strips control/bidi marks and lone surrogates, redacts
 * secret-shaped tokens, collapses whitespace, and caps length. Callers must pass short
 * phase or tool labels — never prompt text, message content, or file contents.
 */
export function sanitizeActiveRunSummary(raw: unknown, phase: DispatchActiveRunPhase): string {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_PHASE_SUMMARY[phase]
  const cleaned = redactDispatchSummary(sanitizeUntrustedText(raw), ACTIVE_RUN_SUMMARY_MAX_CHARS)
  return cleaned || DEFAULT_PHASE_SUMMARY[phase]
}

function cleanLabel(raw: unknown, fallback: string, maxChars = ACTIVE_RUN_LABEL_MAX_CHARS): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = sanitizeUntrustedText(raw).replace(/\s+/g, ' ').trim()
  // Re-apply `toWellFormedText` after slicing so truncation never splits a surrogate pair.
  return cleaned ? toWellFormedText(cleaned.slice(0, maxChars)) : fallback
}

function cleanOptionalId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = toWellFormedText(sanitizeUntrustedText(raw).trim().slice(0, ACTIVE_RUN_INTERNAL_ID_MAX_CHARS))
  return cleaned || undefined
}

export function isValidActiveRunId(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= ACTIVE_RUN_ID_MAX_CHARS
}

/**
 * Bounded, in-memory registry of in-flight bot requests and room turns (#219 Phase 3).
 * Entries are removed on completion, error, abort, renderer unload, and connector shutdown.
 * When full, the oldest-started entry is evicted so memory stays strictly bounded.
 */
export class ActiveRunsRegistry {
  private readonly entries = new Map<string, ActiveRunRecord>()
  private readonly listeners = new Set<() => void>()
  private readonly maxEntries: number
  private readonly stuckThresholdMs: number
  private readonly clock: () => number
  private seq = 0

  constructor(opts: ActiveRunsRegistryOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? ACTIVE_RUNS_MAX_ENTRIES)
    this.stuckThresholdMs = Math.max(1, opts.stuckThresholdMs ?? ACTIVE_RUN_STUCK_THRESHOLD_MS)
    this.clock = opts.now ?? Date.now
  }

  get thresholdMs(): number {
    return this.stuckThresholdMs
  }

  get size(): number {
    return this.entries.size
  }

  /** Subscribe to registry mutations (upsert, update, end, clearOwner, clear). Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        /* a faulty subscriber must never break run tracking */
      }
    }
  }

  private now(): number {
    const value = this.clock()
    return Number.isFinite(value) ? value : Date.now()
  }

  private evictOldest(): void {
    let oldest: ActiveRunRecord | undefined
    for (const entry of this.entries.values()) {
      if (
        !oldest ||
        entry.startedAt < oldest.startedAt ||
        (entry.startedAt === oldest.startedAt && entry.seq < oldest.seq)
      ) {
        oldest = entry
      }
    }
    if (oldest) this.entries.delete(oldest.runId)
  }

  upsert(input: ActiveRunUpsert, meta: { source?: ActiveRunSource; ownerWebContentsId?: number } = {}): ActiveRunView | undefined {
    if (!isValidActiveRunId(input?.runId)) return undefined
    if (!VALID_KINDS.has(input.kind) || !VALID_PHASES.has(input.phase)) return undefined
    const runId = input.runId.trim()
    const now = this.now()
    const existing = this.entries.get(runId)
    if (existing) {
      existing.kind = input.kind
      existing.botId = cleanLabel(input.botId, existing.botId, ACTIVE_RUN_INTERNAL_ID_MAX_CHARS)
      existing.botName = cleanLabel(input.botName, existing.botName)
      existing.platformId = cleanLabel(input.platformId, existing.platformId, 64)
      const accountId = cleanOptionalId(input.accountId)
      const agentId = cleanOptionalId(input.agentId)
      const roomId = cleanOptionalId(input.roomId)
      const sessionId = cleanOptionalId(input.sessionId)
      if (accountId) existing.accountId = accountId
      if (agentId) existing.agentId = agentId
      if (roomId) existing.roomId = roomId
      if (sessionId) existing.sessionId = sessionId
      existing.phase = input.phase
      existing.lastActivityAt = now
      existing.lastSummary = sanitizeActiveRunSummary(input.lastSummary, input.phase)
      this.emitChange()
      return this.toView(existing, now)
    }

    while (this.entries.size >= this.maxEntries) this.evictOldest()

    const startedAt =
      typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) && input.startedAt > 0
        ? input.startedAt
        : now
    const accountId = cleanOptionalId(input.accountId)
    const agentId = cleanOptionalId(input.agentId)
    const roomId = cleanOptionalId(input.roomId)
    const sessionId = cleanOptionalId(input.sessionId)
    const record: ActiveRunRecord = {
      runId,
      kind: input.kind,
      botId: cleanLabel(input.botId, runId, ACTIVE_RUN_INTERNAL_ID_MAX_CHARS),
      botName: cleanLabel(input.botName, 'Bot'),
      platformId: cleanLabel(input.platformId, 'unknown', 64),
      ...(accountId ? { accountId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(roomId ? { roomId } : {}),
      ...(sessionId ? { sessionId } : {}),
      phase: input.phase,
      startedAt,
      lastActivityAt: now,
      lastSummary: sanitizeActiveRunSummary(input.lastSummary, input.phase),
      source: meta.source ?? 'main',
      ...(meta.ownerWebContentsId !== undefined ? { ownerWebContentsId: meta.ownerWebContentsId } : {}),
      seq: ++this.seq
    }
    this.entries.set(runId, record)
    this.emitChange()
    return this.toView(record, now)
  }

  /** Update an existing run's phase/summary; returns `undefined` if the run is no longer registered. */
  update(runId: string, patch: { phase?: DispatchActiveRunPhase; lastSummary?: string }): ActiveRunView | undefined {
    const existing = this.entries.get(runId)
    if (!existing) return undefined
    const now = this.now()
    if (patch.phase && VALID_PHASES.has(patch.phase)) existing.phase = patch.phase
    existing.lastActivityAt = now
    existing.lastSummary = sanitizeActiveRunSummary(patch.lastSummary, existing.phase)
    this.emitChange()
    return this.toView(existing, now)
  }

  end(runId: string): boolean {
    if (typeof runId !== 'string') return false
    const removed = this.entries.delete(runId.trim())
    if (removed) this.emitChange()
    return removed
  }

  /** Internal record lookup (includes scope ids); never return this directly to MCP callers. */
  getRecord(runId: string): ActiveRunRecord | undefined {
    if (typeof runId !== 'string') return undefined
    return this.entries.get(runId.trim())
  }

  get(runId: string): ActiveRunView | undefined {
    const record = this.getRecord(runId)
    return record ? this.toView(record, this.now()) : undefined
  }

  listRecords(): ActiveRunRecord[] {
    return [...this.entries.values()].sort((a, b) => a.startedAt - b.startedAt || a.seq - b.seq)
  }

  list(): ActiveRunView[] {
    const now = this.now()
    return this.listRecords().map((record) => this.toView(record, now))
  }

  /** Remove all runs reported by a renderer `WebContents` (called on reload, crash, or destroy). */
  clearOwner(ownerWebContentsId: number): number {
    let removed = 0
    for (const [runId, record] of this.entries) {
      if (record.ownerWebContentsId !== ownerWebContentsId) continue
      this.entries.delete(runId)
      removed++
    }
    if (removed > 0) this.emitChange()
    return removed
  }

  clear(): void {
    if (this.entries.size === 0) return
    this.entries.clear()
    this.emitChange()
  }

  toView(record: ActiveRunRecord, now = this.now()): ActiveRunView {
    const idleMs = Math.max(0, now - record.lastActivityAt)
    return {
      runId: record.runId,
      kind: record.kind,
      botId: record.botId,
      botName: record.botName,
      platformId: record.platformId,
      ...(record.roomId ? { roomId: record.roomId } : {}),
      phase: record.phase,
      startedAt: record.startedAt,
      lastActivityAt: record.lastActivityAt,
      elapsedMs: Math.max(0, now - record.startedAt),
      idleMs,
      stuck: idleMs > this.stuckThresholdMs,
      lastSummary: record.lastSummary
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Conservative scope rules (#219 Phase 3)                                    */
/* -------------------------------------------------------------------------- */

/**
 * Minimal room shape needed for scope evaluation. `accountId`/`agentId` identify the
 * backing platform account/agent of each bot member.
 */
export interface DispatchRoomScopeMember {
  accountId: string
  agentId?: string
}

export interface DispatchRoomScopeTarget {
  roomId: string
  members: readonly DispatchRoomScopeMember[]
}

function targetMatchesMember(target: DispatchAgentTarget, member: DispatchRoomScopeMember): boolean {
  const agentId = member.agentId?.trim()
  return Boolean(member.accountId) && Boolean(agentId) && target.accountId === member.accountId && target.agentId === agentId
}

/**
 * Conservative room-visibility rule (tokens only carry per-agent bot scopes):
 *
 * A local collaboration room is visible to a token **if and only if** the room has at
 * least one bot member AND **every** bot member's exact `(accountId, agentId)` pair is
 * present in the token's effective scope (`global allowlist ∩ token allowlist`).
 *
 * Consequences (intentional, fail-closed):
 * - A room containing even one unauthorized bot — or a bot on a platform outside the
 *   connector allowlist, or a bot with no pinned `agentId` — is completely invisible:
 *   it cannot be listed, read, or stopped by that token.
 * - An empty room (0 bot members) is never visible, so removing the last member never
 *   widens access via vacuous truth.
 * - PeerSync multi-owner rooms live outside the local collaboration-room store and are
 *   excluded by default (no per-token PeerSync room scope exists).
 */
export function isRoomVisibleToScope(
  room: DispatchRoomScopeTarget | undefined,
  scope: readonly DispatchAgentTarget[]
): boolean {
  if (!room || room.members.length === 0 || scope.length === 0) return false
  return room.members.every((member) => scope.some((target) => targetMatchesMember(target, member)))
}

/**
 * Scope rule for live runs:
 * - `bot` runs (direct bot sends and delegated Dispatch tasks) are in scope only when
 *   their exact `(accountId, agentId)` pair is present in the token's effective scope.
 * - `room` runs are in scope only when the entire room is visible under
 *   `isRoomVisibleToScope` (every member bot allowed). If the room cannot be resolved
 *   (deleted or renderer unavailable), the run is treated as out of scope (fail closed).
 */
export function isRunInScope(
  run: Pick<ActiveRunRecord, 'kind' | 'accountId' | 'agentId' | 'roomId'>,
  scope: readonly DispatchAgentTarget[],
  roomLookup?: (roomId: string) => DispatchRoomScopeTarget | undefined
): boolean {
  if (scope.length === 0) return false
  if (run.kind === 'room') {
    if (!run.roomId || !roomLookup) return false
    return isRoomVisibleToScope(roomLookup(run.roomId), scope)
  }
  const agentId = run.agentId?.trim()
  if (!run.accountId || !agentId) return false
  return scope.some((target) => target.accountId === run.accountId && target.agentId === agentId)
}
