import { afterEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
vi.mock('@/lib/bridge', () => ({ getBridge: () => ({ dispatchMcp: { request } }) }))

import { fetchOpenDispatchWork, hasRecordedTaskEvidence } from './roomOpenWork'
import { recordReplyArtifacts, resetRoomArtifactStoreForTests } from './roomArtifactRuntime'

afterEach(() => {
  request.mockReset()
  resetRoomArtifactStoreForTests()
})

describe('fetchOpenDispatchWork', () => {
  it('maps pending approval cards to waiting-on-user, and locks and unused approvals to in-flight', async () => {
    const future = Date.now() + 60_000
    request.mockResolvedValue({
      decisions: [
        { status: 'pending', expiresAtMs: future, summary: 'Hark wants to: swap app', tokenLabel: 'Hark', tool: 'request_action_approval' },
        { status: 'approved', expiresAtMs: future, summary: 'old', tokenLabel: 'x', tool: 'y' },
        { status: 'pending', expiresAtMs: 1, summary: 'expired', tokenLabel: 'x', tool: 'y' }
      ],
      openWork: {
        approvedActions: [{ key: 'app_bundle:/applications/botark.app', action: 'swap app', expiresAtMs: future }],
        leases: [{ key: 'pull_request:botark#4', holder: 'Hark', reason: 'merge', expiresAtMs: future }]
      }
    })
    expect(await fetchOpenDispatchWork()).toEqual({
      waitingOnUser: ['Hark wants to: swap app'],
      inFlight: ['Approved, not yet done: swap app', 'Hark holds the lock on pull_request:botark#4 (merge)']
    })
    expect(request).toHaveBeenCalledWith({ op: 'listOpenWork' })
  })

  it('returns nothing when the connector errors', async () => {
    request.mockRejectedValue(new Error('stopped'))
    expect(await fetchOpenDispatchWork()).toEqual({ waitingOnUser: [], inFlight: [] })
  })
})

describe('hasRecordedTaskEvidence', () => {
  const board = { taskId: 't1', brief: '', phase: 'executing' as const, wave: 1, items: [], decisions: [], openQuestions: [], updatedAt: 1 }
  it('needs a PR/commit artifact recorded earlier for this task', () => {
    expect(hasRecordedTaskEvidence('r1', board)).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 'other', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/1' })
    expect(hasRecordedTaskEvidence('r1', board)).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 't1', botId: 'b', botName: 'B', text: 'https://github.com/a/b/pull/2' })
    expect(hasRecordedTaskEvidence('r1', board)).toBe(true)
  })
})
