import { afterEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
vi.mock('@/lib/bridge', () => ({ getBridge: () => ({ dispatchMcp: { request } }) }))

import { fetchOpenDispatchWork, hasRecordedTaskEvidence, roomWorkScope } from './roomOpenWork'
import { recordReplyArtifacts, resetRoomArtifactStoreForTests } from './roomArtifactRuntime'
import { evaluateFinalGate } from './teamBoard'

afterEach(() => {
  request.mockReset()
  resetRoomArtifactStoreForTests()
})

const scope = { roomId: 'room_team', taskId: 'msg_1', memberNames: ['Hark', 'Dot'] }

describe('fetchOpenDispatchWork', () => {
  it('keeps only this goal\'s open work: matching scope only, never unscoped work even by a room member', async () => {
    const future = Date.now() + 60_000
    const ours = roomWorkScope('room_team', 'msg_1')
    request.mockResolvedValue({
      openWork: {
        pendingApprovals: [
          { summary: 'Hark wants to: swap app', holder: 'Hark', scope: ours, expiresAtMs: future },
          { summary: 'Other room swap', holder: 'Hark', scope: roomWorkScope('room_other', 'x'), expiresAtMs: future },
          { summary: 'Unscoped by outsider', holder: 'Claude Desktop', expiresAtMs: future },
          { summary: 'Expired', holder: 'Hark', scope: ours, expiresAtMs: 1 }
        ],
        approvedActions: [{ key: 'app_bundle:/applications/botark.app', action: 'swap app', holder: 'Dot', expiresAtMs: future }],
        leases: [
          { key: 'pull_request:botark#4', holder: 'Hark', reason: 'merge', scope: ours, expiresAtMs: future },
          { key: 'pull_request:other#1', holder: 'Hark', scope: roomWorkScope('room_other', 'x'), expiresAtMs: future }
        ]
      }
    })
    expect(await fetchOpenDispatchWork(scope)).toEqual({
      available: true,
      waitingOnUser: ['Hark wants to: swap app'],
      inFlight: ['Hark holds the lock on pull_request:botark#4 (merge)']
    })
    expect(request).toHaveBeenCalledWith({ op: 'listOpenWork' })
  })

  it('reports unavailable, not empty, when the connector errors or answers without open work', async () => {
    request.mockRejectedValue(new Error('stopped'))
    expect(await fetchOpenDispatchWork(scope)).toEqual({ available: false, waitingOnUser: [], inFlight: [] })
    request.mockResolvedValue({})
    expect((await fetchOpenDispatchWork(scope)).available).toBe(false)
  })

  it('reports unavailable on timeout', async () => {
    vi.useFakeTimers()
    request.mockReturnValue(new Promise(() => undefined))
    const pending = fetchOpenDispatchWork(scope)
    await vi.advanceTimersByTimeAsync(1_600)
    expect((await pending).available).toBe(false)
    vi.useRealTimers()
  })
})

describe('hasRecordedTaskEvidence', () => {
  const board = { taskId: 't1', brief: '', phase: 'executing' as const, wave: 1, items: [], decisions: [], openQuestions: [], updatedAt: 1 }
  it('needs links recorded earlier for this task that cover the PRs and commits the final names', () => {
    expect(hasRecordedTaskEvidence('r1', board, 'Merged.')).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 'other', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/4' })
    expect(hasRecordedTaskEvidence('r1', board, 'Merged.')).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 't1', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/2 and https://github.com/a/b/commit/36b7caf9' })
    expect(hasRecordedTaskEvidence('r1', board, 'Merged.')).toBe(true)
    expect(hasRecordedTaskEvidence('r1', board, 'Merged PR #2 at 36b7caf.')).toBe(true)
    // A PR or commit the task never recorded is not covered.
    expect(hasRecordedTaskEvidence('r1', board, 'Merged PR #4.')).toBe(false)
    expect(hasRecordedTaskEvidence('r1', board, 'Pushed abc1234.')).toBe(false)
  })
})

describe('fail closed without a bridge (PR #4 blocker 1)', () => {
  it('reports unavailable when the dispatch bridge is missing, and the gate holds the final', async () => {
    vi.resetModules()
    vi.doMock('@/lib/bridge', () => ({ getBridge: () => ({}) }))
    const mod = await import('./roomOpenWork')
    const open = await mod.fetchOpenDispatchWork(scope)
    expect(open).toEqual({ available: false, waitingOnUser: [], inFlight: [] })
    const { evaluateFinalGate } = await import('./teamBoard')
    const board = { items: [], openQuestions: [] } as never
    const gate = evaluateFinalGate(board, 'lead', 'Done.', { connectorUnavailable: !open.available })
    expect(gate.ok).toBe(false)
    expect(gate.reasons).toContain("Couldn't check BotArk approvals and locks")
    vi.doUnmock('@/lib/bridge')
    vi.resetModules()
  })
})

describe('evidence must match the claim (PR #4 blocker 3)', () => {
  const board = { taskId: 't3', brief: '', phase: 'executing' as const, wave: 1, items: [], decisions: [], openQuestions: [], updatedAt: 1 }
  it('needs test evidence for a tests-pass claim, a PR for a merge claim, and the exact recorded commit', () => {
    recordReplyArtifacts({ roomId: 'r3', taskId: 't3', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/4 https://github.com/a/b/commit/36b7caf9' })
    expect(hasRecordedTaskEvidence('r3', board, 'Merged PR #4.')).toBe(true)
    // A PR link doesn't prove tests passed.
    expect(hasRecordedTaskEvidence('r3', board, 'All 3,310 tests pass.')).toBe(false)
    expect(hasRecordedTaskEvidence('r3', board, 'Merged PR #4, tests pass.')).toBe(false)
    // A longer, different hash that merely starts with the recorded prefix is not covered.
    expect(hasRecordedTaskEvidence('r3', board, 'Pushed 36b7caf9ee12.')).toBe(false)
    expect(hasRecordedTaskEvidence('r3', board, 'Pushed 36b7caf.')).toBe(true)
    recordReplyArtifacts({ roomId: 'r3', taskId: 't3', botId: 'b', botName: 'B', text: 'CI: https://github.com/a/b/actions/runs/123456' })
    expect(hasRecordedTaskEvidence('r3', board, 'Merged PR #4, all 3,310 tests pass.')).toBe(true)
  })

  it('a merge claim is not covered by a commit link alone', () => {
    recordReplyArtifacts({ roomId: 'r4', taskId: 't3', botId: 'b', botName: 'B', text: 'https://github.com/a/b/commit/d4423410' })
    expect(hasRecordedTaskEvidence('r4', board, 'Merged.')).toBe(false)
    expect(hasRecordedTaskEvidence('r4', board, 'Pushed d442341.')).toBe(true)
  })

  it('composes hasRecordedTaskEvidence with evaluateFinalGate for commit and test-status claims', () => {
    const check = (roomId: string, finalText: string) =>
      evaluateFinalGate(board, 'lead', finalText, {
        hasRecordedEvidence: hasRecordedTaskEvidence(roomId, board, finalText)
      })

    // Without recorded evidence, commit and test-status claims must be held by the final gate.
    for (const claim of ['Pushed abc1234.', 'Committed abc1234.', 'Suite green.', 'Tests green.', 'Suite passing.']) {
      expect(check('r5', claim), claim).toEqual({
        ok: false,
        kind: 'checkpoint',
        reasons: ['done claim without recorded evidence']
      })
    }

    // Normal conversation with no done claim still passes without recorded evidence.
    expect(check('r5', 'Here is the summary you asked for.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(check('r5', 'Let us review the test suite plan tomorrow.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })

    // A mismatched commit or PR link does not satisfy commit SHA or test-status claims.
    recordReplyArtifacts({ roomId: 'r5', taskId: 't3', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/4 https://github.com/a/b/commit/36b7caf9' })
    for (const claim of ['Pushed abc1234.', 'Committed abc1234.', 'Suite green.', 'Tests green.', 'Suite passing.']) {
      expect(check('r5', claim).ok, claim).toBe(false)
    }

    // Matching commit evidence passes push/commit claims, while test-status claims still need test_result evidence.
    recordReplyArtifacts({ roomId: 'r5', taskId: 't3', botId: 'b', botName: 'B', text: 'https://github.com/a/b/commit/abc12349' })
    expect(check('r5', 'Pushed abc1234.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(check('r5', 'Committed abc1234.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(check('r5', 'Suite green.').ok).toBe(false)
    expect(check('r5', 'Tests green.').ok).toBe(false)
    expect(check('r5', 'Suite passing.').ok).toBe(false)

    // Matching test_result evidence passes suite/test-status claims.
    recordReplyArtifacts({ roomId: 'r5', taskId: 't3', botId: 'b', botName: 'B', text: 'CI: https://github.com/a/b/actions/runs/123456' })
    expect(check('r5', 'Suite green.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(check('r5', 'Tests green.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(check('r5', 'Suite passing.')).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
  })
})

