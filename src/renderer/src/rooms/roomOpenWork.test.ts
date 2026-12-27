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
  it('matches exact task-scoped IDs or URIs before final', () => {
    const url = 'https://github.com/a/b/pull/4'
    expect(hasRecordedTaskEvidence('r1', board, [url])).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 'other', botId: 'b', botName: 'B', text: url })
    expect(hasRecordedTaskEvidence('r1', board, [url])).toBe(false)
    recordReplyArtifacts({ roomId: 'r1', taskId: 't1', botId: 'b', botName: 'B', text: url })
    expect(hasRecordedTaskEvidence('r1', board, [url])).toBe(true)
    expect(hasRecordedTaskEvidence('r1', board, [url + '0'])).toBe(false)
    expect(hasRecordedTaskEvidence('r1', board, [])).toBe(false)
    expect(hasRecordedTaskEvidence('r1', board, [url, 'wrong'])).toBe(false)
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

describe('structured final evidence', () => {
  const board = { taskId: 't3', brief: '', phase: 'executing' as const, wave: 1, items: [], decisions: [], openQuestions: [], updatedAt: 1 }
  it('checks a prior recorded exact ref, without inferring meaning from prose', () => {
    const ref = 'https://github.com/a/b/commit/36b7caf9'
    const claim = '[FINAL] ' + JSON.stringify({ evidence: [ref] }) + '\nPushed.'
    expect(evaluateFinalGate(board, 'lead', claim, { hasRecordedEvidence: hasRecordedTaskEvidence('r3', board, [ref]) }).ok).toBe(false)
    expect(evaluateFinalGate(board, 'lead', 'Pushed.').ok).toBe(true)
    recordReplyArtifacts({ roomId: 'r3', taskId: 't3', botId: 'b', botName: 'B', text: ref })
    expect(evaluateFinalGate(board, 'lead', claim, { hasRecordedEvidence: hasRecordedTaskEvidence('r3', board, [ref]) }).ok).toBe(true)
    expect(evaluateFinalGate(board, 'lead', '[FINAL] {invalid}', { hasRecordedEvidence: false }).ok).toBe(false)
  })
})
