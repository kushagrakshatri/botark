/**
 * Enforced resource leases for agents that coordinate through BotArk's dispatch connector.
 *
 * Unlike the advisory `Claim:` lines parsed from room replies, a lease is taken BEFORE an
 * agent acts: `acquire` is a synchronous check-and-set in the main process, so two callers
 * can never both hold the same key. Each grant carries a monotonically increasing fencing
 * token; a holder whose lease expired and was re-granted can detect that it is stale.
 *
 * Leases bind cooperating callers only. An agent acting outside BotArk without calling
 * claim_resource is not blocked; the room board still shows its advisory claim.
 */

export const LEASE_KINDS = ['git_branch', 'pull_request', 'app_bundle', 'deploy', 'file', 'other'] as const
export type LeaseKind = (typeof LEASE_KINDS)[number]

export const LEASE_DEFAULT_TTL_MS = 15 * 60_000
export const LEASE_MIN_TTL_MS = 30_000
export const LEASE_MAX_TTL_MS = 2 * 60 * 60_000
const MAX_TARGET_CHARS = 200
const MAX_REASON_CHARS = 200
const MAX_LEASES = 256

export interface LeaseHolder {
  /** Stable credential key of the caller (never the raw token). */
  id: string
  label: string
}

export interface ResourceLease {
  key: string
  kind: LeaseKind
  target: string
  holder: LeaseHolder
  reason?: string
  /** Optional work scope the holder named, e.g. "room:<id>/task:<id>", so open work can be matched to a goal. */
  scope?: string
  fencingToken: number
  acquiredAt: number
  expiresAt: number
}

export type AcquireResult =
  | { granted: true; lease: ResourceLease; renewed: boolean }
  | { granted: false; heldBy: Pick<ResourceLease, 'key' | 'holder' | 'reason' | 'expiresAt'>; reason?: 'scope_mismatch' }

export function isLeaseKind(raw: unknown): raw is LeaseKind {
  return typeof raw === 'string' && (LEASE_KINDS as readonly string[]).includes(raw)
}

/**
 * Canonical key so "Kush/BotArk @ feat/x " and "kush/botark@feat/x" are one resource.
 * Whitespace is removed, case folded, and a trailing slash or `.git` dropped.
 */
export function canonicalLeaseKey(kind: LeaseKind, target: string): string | undefined {
  const cleaned = target
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/\.git(?=@|$)/, '')
    .replace(/\/+$/, '')
  if (!cleaned || cleaned.length > MAX_TARGET_CHARS) return undefined
  return `${kind}:${cleaned}`
}

export function clampLeaseTtl(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return LEASE_DEFAULT_TTL_MS
  return Math.min(LEASE_MAX_TTL_MS, Math.max(LEASE_MIN_TTL_MS, Math.floor(raw)))
}

/** A one-time approval Kush gave for one exact action under one lease grant. */
export interface ActionApproval {
  id: string
  key: string
  holderId: string
  fencingToken: number
  action: string
  approvedAt: number
  expiresAt: number
}

export interface LeaseSnapshot {
  nextFence: number
  leases: ResourceLease[]
  approvals?: ActionApproval[]
  consumedApprovalIds?: string[]
}

export const APPROVAL_DEFAULT_TTL_MS = 10 * 60_000
const MAX_APPROVALS = 128
const MAX_CONSUMED_IDS = 512
const MAX_ACTION_CHARS = 300

export type ConsumeResult =
  | { authorized: true; approval: ActionApproval }
  | { authorized: false; reason: 'unknown' | 'already_used' | 'expired' | 'wrong_holder' | 'stale_lease' | 'scope_mismatch' | 'invalid_action' | 'persist_failed' }

export const MAX_APPROVAL_ACTION_CHARS = MAX_ACTION_CHARS

/** Whitespace-normalized action text, or '' when empty or too long. Never truncates, so distinct long actions can't collide. */
export function normalizeAction(raw: string): string {
  const normalized = raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
  return normalized.length > MAX_ACTION_CHARS ? '' : normalized
}

/** Optional persistence so live leases and fencing order survive an app or connector restart. */
export interface LeaseStore {
  load(): LeaseSnapshot | undefined
  save(snapshot: LeaseSnapshot): void
}

function isPersistedLease(raw: unknown): raw is ResourceLease {
  if (!raw || typeof raw !== 'object') return false
  const l = raw as Record<string, unknown>
  const holder = l['holder'] as Record<string, unknown> | undefined
  return (
    typeof l['key'] === 'string' &&
    isLeaseKind(l['kind']) &&
    typeof l['target'] === 'string' &&
    Boolean(holder) &&
    typeof holder?.['id'] === 'string' &&
    typeof holder?.['label'] === 'string' &&
    typeof l['fencingToken'] === 'number' &&
    typeof l['acquiredAt'] === 'number' &&
    typeof l['expiresAt'] === 'number'
  )
}

export class ResourceLeaseRegistry {
  private readonly leases = new Map<string, ResourceLease>()
  private readonly approvals = new Map<string, ActionApproval>()
  private readonly consumed: string[] = []
  private nextFence: number
  private readonly now: () => number
  private readonly store?: LeaseStore

  constructor(nowOrOpts: (() => number) | { now?: () => number; store?: LeaseStore } = Date.now) {
    const opts = typeof nowOrOpts === 'function' ? { now: nowOrOpts } : nowOrOpts
    this.now = opts.now ?? Date.now
    this.store = opts.store
    let snapshot: LeaseSnapshot | undefined
    try {
      snapshot = this.store?.load()
    } catch {
      snapshot = undefined
    }
    const t = this.now()
    let maxFence = 0
    for (const lease of Array.isArray(snapshot?.leases) ? snapshot!.leases : []) {
      if (!isPersistedLease(lease) || lease.expiresAt <= t) continue
      this.leases.set(lease.key, lease)
      maxFence = Math.max(maxFence, lease.fencingToken)
    }
    for (const a of Array.isArray(snapshot?.approvals) ? snapshot!.approvals : []) {
      if (a && typeof a.id === 'string' && typeof a.key === 'string' && typeof a.holderId === 'string' &&
        typeof a.fencingToken === 'number' && typeof a.action === 'string' && typeof a.expiresAt === 'number' && a.expiresAt > t) {
        // Legacy approvals on an unscoped (or missing) lock are dropped: they would be ungoverned by any
        // room's gate. The holder must scope its lock and ask again.
        const lease = this.leases.get(a.key)
        if (!lease?.scope || lease.fencingToken !== a.fencingToken) continue
        this.approvals.set(a.id, a)
      }
    }
    for (const id of Array.isArray(snapshot?.consumedApprovalIds) ? snapshot!.consumedApprovalIds : []) {
      if (typeof id === 'string') this.consumed.push(id)
    }
    // Fencing tokens never go backwards: seeded past the persisted counter and past wall-clock ms,
    // so even a lost or corrupt lease file can't hand out a token an old holder still has.
    const persistedNext = typeof snapshot?.nextFence === 'number' && Number.isFinite(snapshot.nextFence) ? snapshot.nextFence : 0
    this.nextFence = Math.max(persistedNext, maxFence + 1, Math.floor(t))
  }

  /** Returns false when a store is configured and the write failed. */
  private persist(): boolean {
    if (!this.store) return true
    try {
      this.store.save({
        nextFence: this.nextFence,
        leases: [...this.leases.values()],
        approvals: [...this.approvals.values()],
        consumedApprovalIds: this.consumed.slice(-MAX_CONSUMED_IDS)
      })
      return true
    } catch {
      // Leases tolerate a failed write (the next mutation retries); approvals fail closed (see below).
      return false
    }
  }

  private sweep(): void {
    const t = this.now()
    let changed = false
    for (const [key, lease] of this.leases) {
      if (lease.expiresAt <= t) {
        this.leases.delete(key)
        changed = true
      }
    }
    for (const [id, a] of this.approvals) {
      if (a.expiresAt <= t) {
        this.approvals.delete(id)
        changed = true
      }
    }
    if (changed) this.persist()
  }

  /** Atomic check-and-set. The same holder re-acquiring renews its lease and keeps its fencing token. */
  acquire(input: { kind: LeaseKind; target: string; holder: LeaseHolder; ttlMs?: number; reason?: string; scope?: string }): AcquireResult | undefined {
    const key = canonicalLeaseKey(input.kind, input.target)
    if (!key) return undefined
    this.sweep()
    const t = this.now()
    const ttl = clampLeaseTtl(input.ttlMs)
    const reason = input.reason?.trim().slice(0, MAX_REASON_CHARS) || undefined
    const scope = normalizeLeaseScope(input.scope)
    const held = this.leases.get(key)
    if (held && held.holder.id !== input.holder.id) {
      return {
        granted: false,
        heldBy: { key, holder: held.holder, ...(held.reason ? { reason: held.reason } : {}), expiresAt: held.expiresAt }
      }
    }
    if (held) {
      // A renewal can't move a lock to another room or task; a legacy unscoped lock may adopt one scope.
      if (held.scope && scope && held.scope !== scope) {
        return {
          granted: false,
          reason: 'scope_mismatch',
          heldBy: { key, holder: held.holder, ...(held.reason ? { reason: held.reason } : {}), expiresAt: held.expiresAt }
        }
      }
      const renewed: ResourceLease = { ...held, expiresAt: t + ttl, ...(reason ? { reason } : {}), ...(scope ? { scope } : {}) }
      this.leases.set(key, renewed)
      this.persist()
      return { granted: true, lease: renewed, renewed: true }
    }
    if (this.leases.size >= MAX_LEASES) return undefined
    const lease: ResourceLease = {
      key,
      kind: input.kind,
      target: input.target.trim().slice(0, MAX_TARGET_CHARS),
      holder: input.holder,
      ...(reason ? { reason } : {}),
      ...(scope ? { scope } : {}),
      fencingToken: this.nextFence++,
      acquiredAt: t,
      expiresAt: t + ttl
    }
    this.leases.set(key, lease)
    this.persist()
    return { granted: true, lease, renewed: false }
  }

  /** Only the holder can release, and only with its current fencing token. */
  release(input: { kind: LeaseKind; target: string; holder: LeaseHolder; fencingToken: number }): boolean {
    const key = canonicalLeaseKey(input.kind, input.target)
    if (!key) return false
    this.sweep()
    const held = this.leases.get(key)
    if (!held || held.holder.id !== input.holder.id || held.fencingToken !== input.fencingToken) return false
    this.leases.delete(key)
    this.persist()
    return true
  }

  /** True when `fencingToken` is still the live grant for this key and holder. */
  isCurrent(kind: LeaseKind, target: string, holderId: string, fencingToken: number): boolean {
    const key = canonicalLeaseKey(kind, target)
    if (!key) return false
    this.sweep()
    const held = this.leases.get(key)
    return Boolean(held && held.holder.id === holderId && held.fencingToken === fencingToken)
  }

  /** Releases every lease a caller holds, e.g. when its token is revoked. */
  releaseAllFor(holderId: string): number {
    let n = 0
    for (const [key, lease] of this.leases) {
      if (lease.holder.id === holderId) {
        this.leases.delete(key)
        n++
      }
    }
    if (n) this.persist()
    return n
  }

  /** Live lease for a key, if any. */
  current(kind: LeaseKind, target: string): ResourceLease | undefined {
    const key = canonicalLeaseKey(kind, target)
    if (!key) return undefined
    this.sweep()
    return this.leases.get(key)
  }

  /**
   * Records Kush's approval for one exact action under the holder's current lease grant.
   * Returns undefined when the caller no longer holds that grant.
   */
  grantApproval(input: { kind: LeaseKind; target: string; holderId: string; fencingToken: number; action: string; id: string; ttlMs?: number }): ActionApproval | undefined {
    if (!this.isCurrent(input.kind, input.target, input.holderId, input.fencingToken)) return undefined
    // Approvals are only granted under a scoped lock, so every approval belongs to exactly one goal.
    if (!this.current(input.kind, input.target)?.scope) return undefined
    const action = normalizeAction(input.action)
    if (!action) return undefined
    const t = this.now()
    const lease = this.current(input.kind, input.target)!
    const ttl = Math.min(input.ttlMs ?? APPROVAL_DEFAULT_TTL_MS, Math.max(0, lease.expiresAt - t))
    const approval: ActionApproval = {
      id: input.id,
      key: lease.key,
      holderId: input.holderId,
      fencingToken: input.fencingToken,
      action,
      approvedAt: t,
      expiresAt: t + ttl
    }
    if (this.approvals.size >= MAX_APPROVALS) return undefined
    this.approvals.set(approval.id, approval)
    // Fail closed: an approval that isn't durably recorded is not granted.
    if (!this.persist()) {
      this.approvals.delete(approval.id)
      return undefined
    }
    return approval
  }

  /** Single use: authorizes once, then the id is spent, even across restarts. */
  consumeApproval(input: { id: string; kind: LeaseKind; target: string; holderId: string; fencingToken: number; action: string }): ConsumeResult {
    if (this.consumed.includes(input.id)) return { authorized: false, reason: 'already_used' }
    const raw = this.approvals.get(input.id)
    if (!raw) return { authorized: false, reason: 'unknown' }
    this.sweep()
    const approval = this.approvals.get(input.id)
    if (!approval) return { authorized: false, reason: 'expired' }
    if (approval.holderId !== input.holderId) return { authorized: false, reason: 'wrong_holder' }
    if (!normalizeAction(input.action)) return { authorized: false, reason: 'invalid_action' }
    const key = canonicalLeaseKey(input.kind, input.target)
    if (key !== approval.key || normalizeAction(input.action) !== approval.action || input.fencingToken !== approval.fencingToken) {
      return { authorized: false, reason: 'scope_mismatch' }
    }
    if (!this.isCurrent(input.kind, input.target, input.holderId, input.fencingToken)) {
      return { authorized: false, reason: 'stale_lease' }
    }
    this.approvals.delete(approval.id)
    this.consumed.push(approval.id)
    if (this.consumed.length > MAX_CONSUMED_IDS) this.consumed.splice(0, this.consumed.length - MAX_CONSUMED_IDS)
    // Fail closed: if spending the approval can't be recorded, a restart could replay it, so refuse
    // this use and leave the approval spendable once storage works again.
    if (!this.persist()) {
      this.consumed.pop()
      this.approvals.set(approval.id, approval)
      return { authorized: false, reason: 'persist_failed' }
    }
    return { authorized: true, approval }
  }

  /** Approved actions that have not been used yet. */
  listApprovals(): ActionApproval[] {
    this.sweep()
    return [...this.approvals.values()]
  }

  list(): ResourceLease[] {
    this.sweep()
    return [...this.leases.values()].sort((a, b) => a.acquiredAt - b.acquiredAt)
  }
}

/** Public view: never exposes the holder's credential id. */
/** Scopes are short, case-folded identifiers like "room:abc/task:xyz". */
export function normalizeLeaseScope(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase()
  return s && s.length <= 160 && /^[a-z0-9:/_.-]+$/.test(s) ? s : undefined
}

/** Parses a normalized room scope ("room:<roomId>" or "room:<roomId>/task:<taskId>"). */
export function parseLeaseRoomScope(scope: string | undefined): { roomId: string; taskId?: string } | null {
  const norm = normalizeLeaseScope(scope)
  if (!norm) return null
  const match = /^room:([a-z0-9_.-]+)(?:\/task:([a-z0-9_.-]+))?$/i.exec(norm)
  if (!match) return null
  return {
    roomId: match[1]!,
    ...(match[2] ? { taskId: match[2] } : {})
  }
}

export function toPublicLease(lease: Pick<ResourceLease, 'key' | 'holder' | 'reason' | 'expiresAt'> & Partial<ResourceLease>) {
  return {
    key: lease.key,
    holder: lease.holder.label,
    ...(lease.reason ? { reason: lease.reason } : {}),
    ...(lease.fencingToken !== undefined ? { fencing_token: lease.fencingToken } : {}),
    expires_at: new Date(lease.expiresAt).toISOString()
  }
}

/** JSON file store with atomic replace (write temp, then rename). */
export function createFileLeaseStore(
  path: string,
  fs: {
    readFileSync: (p: string, enc: 'utf8') => string
    writeFileSync: (p: string, data: string, opts: { mode: number }) => void
    renameSync: (a: string, b: string) => void
  }
): LeaseStore {
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(path, 'utf8')) as LeaseSnapshot
        return parsed && typeof parsed === 'object' ? parsed : undefined
      } catch {
        return undefined
      }
    },
    save(snapshot) {
      const tmp = `${path}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
      fs.renameSync(tmp, path)
    }
  }
}
