import { describe, expect, it } from 'vitest'
import { canonicalLeaseKey, clampLeaseTtl, LEASE_MAX_TTL_MS, LEASE_MIN_TTL_MS, ResourceLeaseRegistry } from './resourceLeases'

const dot = { id: 'cred-dot', label: 'Dot' }
const hark = { id: 'cred-hark', label: 'Hark' }

describe('ResourceLeaseRegistry', () => {
  it('canonicalizes targets so spelling variants are one resource', () => {
    expect(canonicalLeaseKey('git_branch', ' Kushagrakshatri/BotArk.git@feat/x/ ')).toBe('git_branch:kushagrakshatri/botark@feat/x')
    expect(canonicalLeaseKey('git_branch', '   ')).toBeUndefined()
    expect(canonicalLeaseKey('file', 'x'.repeat(201))).toBeUndefined()
  })

  it('grants one holder, refuses the second, and renews for the same holder with the same fencing token', () => {
    let t = 1_000
    const reg = new ResourceLeaseRegistry(() => t)
    const first = reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark, scope: 'room:r/task:t', reason: 'merge' })
    expect(first).toMatchObject({ granted: true, renewed: false })
    expect(reg.acquire({ kind: 'pull_request', target: 'BotArk#4', holder: dot, scope: 'room:r/task:t' })).toMatchObject({ granted: false, heldBy: { holder: hark, reason: 'merge' } })
    t += 1000
    const again = reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark, scope: 'room:r/task:t' })
    expect(again).toMatchObject({ granted: true, renewed: true })
    if (first?.granted && again?.granted) expect(again.lease.fencingToken).toBe(first.lease.fencingToken)
  })

  it('expires leases and issues a new fencing token so a stale holder can tell', () => {
    let t = 0
    const reg = new ResourceLeaseRegistry(() => t)
    const first = reg.acquire({ kind: 'deploy', target: 'mac-mini', holder: hark, scope: 'room:r/task:t', ttlMs: LEASE_MIN_TTL_MS })
    t += LEASE_MIN_TTL_MS
    const second = reg.acquire({ kind: 'deploy', target: 'mac-mini', holder: dot, scope: 'room:r/task:t' })
    expect(second?.granted).toBe(true)
    if (first?.granted && second?.granted) {
      expect(second.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken)
      expect(reg.isCurrent('deploy', 'mac-mini', hark.id, first.lease.fencingToken)).toBe(false)
      expect(reg.isCurrent('deploy', 'mac-mini', dot.id, second.lease.fencingToken)).toBe(true)
    }
  })

  it('only releases for the holder with the current fencing token, and clears a revoked caller', () => {
    const reg = new ResourceLeaseRegistry(() => 0)
    const lease = reg.acquire({ kind: 'file', target: 'src/a.ts', holder: hark, scope: 'room:r/task:t' })
    if (!lease?.granted) throw new Error('expected grant')
    expect(reg.release({ kind: 'file', target: 'src/a.ts', holder: dot, fencingToken: lease.lease.fencingToken })).toBe(false)
    expect(reg.release({ kind: 'file', target: 'src/a.ts', holder: hark, fencingToken: lease.lease.fencingToken + 1 })).toBe(false)
    reg.acquire({ kind: 'file', target: 'src/b.ts', holder: hark, scope: 'room:r/task:t' })
    expect(reg.releaseAllFor(hark.id)).toBe(2)
    expect(reg.list()).toEqual([])
  })

  it('clamps TTLs', () => {
    expect(clampLeaseTtl(1)).toBe(LEASE_MIN_TTL_MS)
    expect(clampLeaseTtl(10 * LEASE_MAX_TTL_MS)).toBe(LEASE_MAX_TTL_MS)
    expect(clampLeaseTtl('x')).toBe(15 * 60_000)
  })
})

describe('lease persistence', () => {
  it('reloads live leases and never reissues a fencing token after a restart', () => {
    let saved: unknown
    const store = { load: () => saved as never, save: (s: unknown) => { saved = JSON.parse(JSON.stringify(s)) } }
    let t = 5_000
    const first = new ResourceLeaseRegistry({ now: () => t, store })
    const a = first.acquire({ kind: 'app_bundle', target: '/Applications/BotArk.app', holder: hark, scope: 'room:r/task:t' })
    if (!a?.granted) throw new Error('expected grant')

    // Restart: the lease survives and Dot is still refused.
    const second = new ResourceLeaseRegistry({ now: () => t, store })
    expect(second.acquire({ kind: 'app_bundle', target: '/Applications/BotArk.app', holder: dot, scope: 'room:r/task:t' })?.granted).toBe(false)
    expect(second.isCurrent('app_bundle', '/Applications/BotArk.app', hark.id, a.lease.fencingToken)).toBe(true)

    // After expiry and another restart, the new grant's token is strictly newer.
    t += LEASE_MAX_TTL_MS
    const third = new ResourceLeaseRegistry({ now: () => t, store })
    const b = third.acquire({ kind: 'app_bundle', target: '/Applications/BotArk.app', holder: dot, scope: 'room:r/task:t' })
    if (!b?.granted) throw new Error('expected grant')
    expect(b.lease.fencingToken).toBeGreaterThan(a.lease.fencingToken)
  })

  it('stays monotonic even if the lease file is lost', () => {
    let t = 10_000
    const before = new ResourceLeaseRegistry({ now: () => t })
    const a = before.acquire({ kind: 'deploy', target: 'x', holder: hark, scope: 'room:r/task:t' })
    t += 1
    const after = new ResourceLeaseRegistry({ now: () => t, store: { load: () => undefined, save: () => undefined } })
    const b = after.acquire({ kind: 'deploy', target: 'x', holder: dot, scope: 'room:r/task:t' })
    if (!a?.granted || !b?.granted) throw new Error('expected grants')
    expect(b.lease.fencingToken).toBeGreaterThan(a.lease.fencingToken)
  })

  it('ignores corrupt or expired persisted entries', () => {
    const reg = new ResourceLeaseRegistry({
      now: () => 100,
      store: {
        load: () => ({ nextFence: 3, leases: [{ key: 'bad' } as never, { key: 'file:a', kind: 'file', target: 'a', holder: hark, fencingToken: 2, acquiredAt: 0, expiresAt: 50 }] }),
        save: () => undefined
      }
    })
    expect(reg.list()).toEqual([])
  })
})

describe('action approvals', () => {
  it('binds an approval to the lease grant: expiry, stale lease, replay and restart', () => {
    let saved: unknown
    const store = { load: () => saved as never, save: (s: unknown) => { saved = JSON.parse(JSON.stringify(s)) } }
    let t = 1_000
    const reg = new ResourceLeaseRegistry({ now: () => t, store })
    const lease = reg.acquire({ kind: 'deploy', target: 'mac-mini', holder: hark, scope: 'room:r/task:t' })
    if (!lease?.granted) throw new Error('grant')
    const fence = lease.lease.fencingToken
    const base = { kind: 'deploy' as const, target: 'mac-mini', holderId: hark.id, fencingToken: fence, action: 'swap app' }

    // Cannot grant for a fence the caller doesn't hold.
    expect(reg.grantApproval({ ...base, fencingToken: fence + 1, id: 'x' })).toBeUndefined()

    const a = reg.grantApproval({ ...base, id: 'a1' })
    expect(a).toBeDefined()
    // Survives a restart, and a spent id stays spent after another restart.
    const reloaded = new ResourceLeaseRegistry({ now: () => t, store })
    expect(reloaded.consumeApproval({ ...base, id: 'a1' })).toMatchObject({ authorized: true })
    const reloadedAgain = new ResourceLeaseRegistry({ now: () => t, store })
    expect(reloadedAgain.consumeApproval({ ...base, id: 'a1' })).toEqual({ authorized: false, reason: 'already_used' })

    // Expiry.
    reloadedAgain.grantApproval({ ...base, id: 'a2', ttlMs: 1_000 })
    t += 2_000
    expect(reloadedAgain.consumeApproval({ ...base, id: 'a2' })).toEqual({ authorized: false, reason: 'expired' })
  })

  it('refuses an approval once the lease expired and moved to someone else', () => {
    let t = 0
    const reg = new ResourceLeaseRegistry(() => t)
    const lease = reg.acquire({ kind: 'deploy', target: 'x', holder: hark, scope: 'room:r/task:t', ttlMs: LEASE_MIN_TTL_MS })
    if (!lease?.granted) throw new Error('grant')
    const base = { kind: 'deploy' as const, target: 'x', holderId: hark.id, fencingToken: lease.lease.fencingToken, action: 'go' }
    reg.grantApproval({ ...base, id: 'a', ttlMs: LEASE_MAX_TTL_MS })
    t += LEASE_MIN_TTL_MS
    reg.acquire({ kind: 'deploy', target: 'x', holder: dot, scope: 'room:r/task:t' })
    // Approval TTL is capped at the lease's remaining time, so it is already gone.
    expect(reg.consumeApproval({ ...base, id: 'a' }).authorized).toBe(false)
  })
})

describe('approval fail-closed and scope', () => {
  const setup = (opts: { failSaves: () => boolean }) => {
    let saved: unknown
    const store = {
      load: () => saved as never,
      save: (s: unknown) => {
        if (opts.failSaves()) throw new Error('disk full')
        saved = JSON.parse(JSON.stringify(s))
      }
    }
    const reg = new ResourceLeaseRegistry({ now: () => 0, store })
    const lease = reg.acquire({ kind: 'deploy', target: 'x', holder: hark, scope: 'room:r/task:t' })
    if (!lease?.granted) throw new Error('grant')
    return { reg, store, base: { kind: 'deploy' as const, target: 'x', holderId: hark.id, fencingToken: lease.lease.fencingToken, action: 'swap app' } }
  }

  it('does not grant an approval it cannot store', () => {
    let fail = false
    const { reg, base } = setup({ failSaves: () => fail })
    fail = true
    expect(reg.grantApproval({ ...base, id: 'a' })).toBeUndefined()
    fail = false
    expect(reg.consumeApproval({ ...base, id: 'a' })).toEqual({ authorized: false, reason: 'unknown' })
  })

  it('refuses to authorize when spending the approval cannot be stored, so a restart cannot replay it', () => {
    let fail = false
    const { reg, store, base } = setup({ failSaves: () => fail })
    reg.grantApproval({ ...base, id: 'a' })
    fail = true
    expect(reg.consumeApproval({ ...base, id: 'a' })).toEqual({ authorized: false, reason: 'persist_failed' })
    fail = false
    // Storage recovered: the approval is still spendable once, and a restart sees it spent.
    expect(reg.consumeApproval({ ...base, id: 'a' }).authorized).toBe(true)
    const restarted = new ResourceLeaseRegistry({ now: () => 0, store })
    expect(restarted.consumeApproval({ ...base, id: 'a' })).toEqual({ authorized: false, reason: 'already_used' })
  })

  it('rejects overlength actions instead of truncating, so long actions cannot collide', () => {
    const { reg, base } = setup({ failSaves: () => false })
    const long = 'x'.repeat(300)
    expect(reg.grantApproval({ ...base, action: `${long}a`, id: 'a' })).toBeUndefined()
    reg.grantApproval({ ...base, action: long, id: 'b' })
    expect(reg.consumeApproval({ ...base, action: `${long}b`, id: 'b' })).toEqual({ authorized: false, reason: 'invalid_action' })
    expect(reg.consumeApproval({ ...base, action: long, id: 'b' }).authorized).toBe(true)
  })
})

describe('scope isolation (PR #4 blocker 2)', () => {
  const hark = { id: 'tok_hark', label: 'Hark' }
  it('refuses to move a held lock to another room or task on renewal', () => {
    const reg = new ResourceLeaseRegistry(() => 1_000)
    expect(reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark, scope: 'room:a/task:1' })?.granted).toBe(true)
    const moved = reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark, scope: 'room:b/task:2' })
    expect(moved).toMatchObject({ granted: false, reason: 'scope_mismatch' })
    expect(reg.current('pull_request', 'botark#4')?.scope).toBe('room:a/task:1')
    expect(reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark })?.granted).toBe(true)
    expect(reg.current('pull_request', 'botark#4')?.scope).toBe('room:a/task:1')
  })

  it('never grants an approval under an unscoped legacy lock, and drops legacy approvals on load', () => {
    let saved: unknown
    const store = { load: () => saved as never, save: (snap: unknown) => { saved = JSON.parse(JSON.stringify(snap)) } }
    const reg = new ResourceLeaseRegistry({ now: () => 1_000, store })
    const lease = reg.acquire({ kind: 'deploy', target: 'x', holder: hark })
    expect(lease?.granted).toBe(true)
    const token = lease && lease.granted ? lease.lease.fencingToken : -1
    expect(reg.grantApproval({ kind: 'deploy', target: 'x', holderId: hark.id, fencingToken: token, action: 'deploy x', id: 'appr_1' })).toBeUndefined()
    const snap = saved as { approvals: unknown[] }
    snap.approvals = [{ id: 'appr_legacy', key: 'deploy:x', holderId: hark.id, fencingToken: token, action: 'deploy x', approvedAt: 1_000, expiresAt: 999_999 }]
    const reloaded = new ResourceLeaseRegistry({ now: () => 2_000, store })
    expect(reloaded.listApprovals()).toEqual([])
    expect(reloaded.consumeApproval({ id: 'appr_legacy', kind: 'deploy', target: 'x', holderId: hark.id, fencingToken: token, action: 'deploy x' }).authorized).toBe(false)
  })
})

