import { afterEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
vi.mock('@/lib/bridge', () => ({ getBridge: () => ({ dispatchMcp: { request } }) }))

import { fetchOpenDispatchWork, hasRecordedTaskEvidence, roomWorkScope } from './roomOpenWork'
import { recordReplyArtifacts, resetRoomArtifactStoreForTests } from './roomArtifactRuntime'

afterEach(() => {
  request.mockReset()
  resetRoomArtifactStoreForTests()
})

const scope = { roomId: 'room_team', taskId: 'msg_1', memberNames: ['Hark', 'Dot'] }

describe('fetchOpenDispatchWork', () => {
  it('keeps only this goal\'s open work: matching scope, or unscoped work by a room member', async () => {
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
      inFlight: ['Approved, not yet done: swap app', 'Hark holds the lock on pull_request:botark#4 (merge)']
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
