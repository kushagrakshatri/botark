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
  fencingToken: number
  acquiredAt: number
  expiresAt: number
}

export type AcquireResult =
  | { granted: true; lease: ResourceLease; renewed: boolean }
  | { granted: false; heldBy: Pick<ResourceLease, 'key' | 'holder' | 'reason' | 'expiresAt'> }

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

export class ResourceLeaseRegistry {
  private readonly leases = new Map<string, ResourceLease>()
  private nextFence = 1

  constructor(private readonly now: () => number = Date.now) {}

  private sweep(): void {
    const t = this.now()
    for (const [key, lease] of this.leases) if (lease.expiresAt <= t) this.leases.delete(key)
  }

  /** Atomic check-and-set. The same holder re-acquiring renews its lease and keeps its fencing token. */
  acquire(input: { kind: LeaseKind; target: string; holder: LeaseHolder; ttlMs?: number; reason?: string }): AcquireResult | undefined {
    const key = canonicalLeaseKey(input.kind, input.target)
    if (!key) return undefined
    this.sweep()
    const t = this.now()
    const ttl = clampLeaseTtl(input.ttlMs)
    const reason = input.reason?.trim().slice(0, MAX_REASON_CHARS) || undefined
    const held = this.leases.get(key)
    if (held && held.holder.id !== input.holder.id) {
      return {
        granted: false,
        heldBy: { key, holder: held.holder, ...(held.reason ? { reason: held.reason } : {}), expiresAt: held.expiresAt }
      }
    }
    if (held) {
      const renewed: ResourceLease = { ...held, expiresAt: t + ttl, ...(reason ? { reason } : {}) }
      this.leases.set(key, renewed)
      return { granted: true, lease: renewed, renewed: true }
    }
    if (this.leases.size >= MAX_LEASES) return undefined
    const lease: ResourceLease = {
      key,
      kind: input.kind,
      target: input.target.trim().slice(0, MAX_TARGET_CHARS),
      holder: input.holder,
      ...(reason ? { reason } : {}),
      fencingToken: this.nextFence++,
      acquiredAt: t,
      expiresAt: t + ttl
    }
    this.leases.set(key, lease)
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
    return n
  }

  list(): ResourceLease[] {
    this.sweep()
    return [...this.leases.values()].sort((a, b) => a.acquiredAt - b.acquiredAt)
  }
}

/** Public view: never exposes the holder's credential id. */
export function toPublicLease(lease: Pick<ResourceLease, 'key' | 'holder' | 'reason' | 'expiresAt'> & Partial<ResourceLease>) {
  return {
    key: lease.key,
    holder: lease.holder.label,
    ...(lease.reason ? { reason: lease.reason } : {}),
    ...(lease.fencingToken !== undefined ? { fencing_token: lease.fencingToken } : {}),
    expires_at: new Date(lease.expiresAt).toISOString()
  }
}
