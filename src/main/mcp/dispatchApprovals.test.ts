import { afterEach, describe, expect, it, vi } from 'vitest'
import { DispatchApprovalCoordinator } from './dispatchApprovals'

describe('DispatchApprovalCoordinator (Decision Inbox bridge)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('publishes an approval card with caller label, category, target, and redacted summary, and resolves allow_once', async () => {
    const onChanged = vi.fn()
    const coordinator = new DispatchApprovalCoordinator({ timeoutMs: 5_000, onChanged })
    const pending = coordinator.requestApproval({
      tokenId: 'tok_research',
      tokenLabel: 'Claude Desktop',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'acc-1:agent-research',
      agentName: 'Research Bot',
      accountLabel: 'researcher@example.com',
      summary: 'Summarize https://example.com with Bearer secret-token-value-1234567890'
    })

    const cards = coordinator.list()
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      tokenId: 'tok_research',
      tokenLabel: 'Claude Desktop',
      category: 'send',
      target: 'acc-1:agent-research',
      agentName: 'Research Bot',
      status: 'pending'
    })
    expect(cards[0]!.summary).not.toContain('secret-token-value-1234567890')
    expect(onChanged).toHaveBeenCalledTimes(1)

    const jsonPending = coordinator.requestApproval({
      tokenId: 'tok_json',
      tokenLabel: 'JSON Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'acc-1:agent-research',
      agentName: 'Research Bot',
      summary: '{"password":"card-pw-leak","api_key":"short-key-leak"} session_token=sess-leak session_id=sid-leak'
    })
    const jsonCard = coordinator.list().find((c) => c.tokenId === 'tok_json')!
    expect(jsonCard.summary).not.toContain('card-pw-leak')
    expect(jsonCard.summary).not.toContain('short-key-leak')
    expect(jsonCard.summary).not.toContain('sess-leak')
    expect(jsonCard.summary).not.toContain('sid-leak')
    await coordinator.decide(jsonCard.id, 'deny')
    await expect(jsonPending).resolves.toBe('denied')

    const first = await coordinator.decide(cards[0]!.id, 'allow_once')
    expect(first).toEqual({ ok: true, optionId: 'allow_once' })
    await expect(pending).resolves.toBe('approved')

    const replay = await coordinator.decide(cards[0]!.id, 'allow_once')
    expect(replay).toEqual({ ok: true, optionId: 'allow_once', alreadyResolved: true })
    const conflict = await coordinator.decide(cards[0]!.id, 'deny')
    expect(conflict).toMatchObject({ ok: false, code: 'already_resolved' })
    expect(coordinator.list()).toEqual([])
  })

  it('auto-denies on timeout, expires the card, and rejects late approvals', async () => {
    vi.useFakeTimers()
    const coordinator = new DispatchApprovalCoordinator({ timeoutMs: 1_000 })
    const pending = coordinator.requestApproval({
      tokenId: 'default',
      tokenLabel: 'Default',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'acc-1:agent-a',
      agentName: 'Agent A',
      summary: 'Unattended task'
    })
    const [card] = coordinator.list()
    await vi.advanceTimersByTimeAsync(1_050)
    await expect(pending).resolves.toBe('timeout')

    const late = await coordinator.decide(card!.id, 'allow_once')
    expect(late).toMatchObject({ ok: false, code: 'decision_expired' })
    expect(coordinator.list()).toEqual([])
  })

  it('coalesces concurrent decisions on the same card and caps pending queue size', async () => {
    const coordinator = new DispatchApprovalCoordinator({ timeoutMs: 10_000, maxPending: 2 })
    const make = (n: number) =>
      coordinator.requestApproval({
        tokenId: 'default',
        tokenLabel: 'Default',
        clientAddress: '127.0.0.1',
        tool: 'delegate_task',
        category: 'send',
        target: 'acc-1:agent-a',
        agentName: 'Agent A',
        summary: `Task ${n}`
      })
    const p1 = make(1)
    const p2 = make(2)
    await expect(make(3)).resolves.toBe('denied')

    const cards = coordinator.list()
    const c1 = cards.find((c) => c.summary === 'Task 1')!
    const c2 = cards.find((c) => c.summary === 'Task 2')!
    const [r1, r2, r3] = await Promise.all([
      coordinator.decide(c1.id, 'deny'),
      coordinator.decide(c1.id, 'deny'),
      coordinator.decide(c1.id, 'allow_once')
    ])
    expect(r1).toEqual({ ok: true, optionId: 'deny' })
    expect(r2).toEqual({ ok: true, optionId: 'deny', alreadyResolved: true })
    expect(r3).toMatchObject({ ok: false, code: 'already_resolved' })
    await expect(p1).resolves.toBe('denied')

    await coordinator.decide(c2.id, 'allow_once')
    await expect(p2).resolves.toBe('approved')
  })

  it('cancels pending cards for a revoked token immediately', async () => {
    const coordinator = new DispatchApprovalCoordinator({ timeoutMs: 10_000 })
    const p1 = coordinator.requestApproval({
      tokenId: 'tok_revoked',
      tokenLabel: 'Revoked',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'acc-1:agent-a',
      agentName: 'Agent A',
      summary: 'Task 1'
    })
    const p2 = coordinator.requestApproval({
      tokenId: 'tok_ok',
      tokenLabel: 'Keep',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'acc-1:agent-a',
      agentName: 'Agent A',
      summary: 'Task 2'
    })

    coordinator.cancelForToken('tok_revoked')
    await expect(p1).resolves.toBe('revoked')
    expect(coordinator.list().map((c) => c.tokenId)).toEqual(['tok_ok'])

    coordinator.cancelAll()
    await expect(p2).resolves.toBe('denied')
  })
})
