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
    const first = reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark, reason: 'merge' })
    expect(first).toMatchObject({ granted: true, renewed: false })
    expect(reg.acquire({ kind: 'pull_request', target: 'BotArk#4', holder: dot })).toMatchObject({ granted: false, heldBy: { holder: hark, reason: 'merge' } })
    t += 1000
    const again = reg.acquire({ kind: 'pull_request', target: 'botark#4', holder: hark })
    expect(again).toMatchObject({ granted: true, renewed: true })
    if (first?.granted && again?.granted) expect(again.lease.fencingToken).toBe(first.lease.fencingToken)
  })

  it('expires leases and issues a new fencing token so a stale holder can tell', () => {
    let t = 0
    const reg = new ResourceLeaseRegistry(() => t)
    const first = reg.acquire({ kind: 'deploy', target: 'mac-mini', holder: hark, ttlMs: LEASE_MIN_TTL_MS })
    t += LEASE_MIN_TTL_MS
    const second = reg.acquire({ kind: 'deploy', target: 'mac-mini', holder: dot })
    expect(second?.granted).toBe(true)
    if (first?.granted && second?.granted) {
      expect(second.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken)
      expect(reg.isCurrent('deploy', 'mac-mini', hark.id, first.lease.fencingToken)).toBe(false)
      expect(reg.isCurrent('deploy', 'mac-mini', dot.id, second.lease.fencingToken)).toBe(true)
    }
  })

  it('only releases for the holder with the current fencing token, and clears a revoked caller', () => {
    const reg = new ResourceLeaseRegistry(() => 0)
    const lease = reg.acquire({ kind: 'file', target: 'src/a.ts', holder: hark })
    if (!lease?.granted) throw new Error('expected grant')
    expect(reg.release({ kind: 'file', target: 'src/a.ts', holder: dot, fencingToken: lease.lease.fencingToken })).toBe(false)
    expect(reg.release({ kind: 'file', target: 'src/a.ts', holder: hark, fencingToken: lease.lease.fencingToken + 1 })).toBe(false)
    reg.acquire({ kind: 'file', target: 'src/b.ts', holder: hark })
    expect(reg.releaseAllFor(hark.id)).toBe(2)
    expect(reg.list()).toEqual([])
  })

  it('clamps TTLs', () => {
    expect(clampLeaseTtl(1)).toBe(LEASE_MIN_TTL_MS)
    expect(clampLeaseTtl(10 * LEASE_MAX_TTL_MS)).toBe(LEASE_MAX_TTL_MS)
    expect(clampLeaseTtl('x')).toBe(15 * 60_000)
  })
})
