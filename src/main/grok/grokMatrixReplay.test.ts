import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GrokConnectClient } from './connectClient'
import { watchUntilReply } from './grokRpc'
import { stopGrokAccountWatch } from './grokWatchManager'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { isReady: () => false }
}))
vi.mock('./grokSandAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./grokSandAuth')>()
  return {
    ...actual,
    getValidGrokCredential: vi.fn(async () => ({ tokens: { accessToken: 'tok' }, machineId: 'mach' })),
    grokCredentialRevision: vi.fn(() => 1),
    activeGrokCredentialSignal: vi.fn(() => new AbortController().signal),
    grokFetcherForAccount: vi.fn(() => fetch)
  }
})
vi.mock('./grokMachineId', () => ({ getOrCreateGrokMachineId: () => 'mach' }))

afterEach(() => { stopGrokAccountWatch('*') })

/**
 * Live Grok matrix captures (Dec 28 rounds 69-76, work/matrix/grok_*.trace.jsonl) replayed
 * through watchUntilReply: each trace's structured live frames and transcript rows, at their
 * recorded offsets. Built by work/matrix/trace2grokfixture.py; text is a placeholder of the
 * recorded length. r76's first watch expects the corrected result (its live run was the bug).
 */
interface LiveEv { running?: boolean; subagents?: boolean; activity?: string; turnId?: string; outcome?: string }
interface RowEv { id: string; req: string | null; role: string; seq: string; streaming: boolean; textLen: number; media: number }
interface Watch {
  attemptId: string
  anchorReq: string
  abortAt?: number
  events: Array<{ at: number; live?: LiveEv; row?: RowEv }>
  expect: { terminalIdle?: boolean; messageIds?: string[]; aborted?: boolean }
}
const dir = join(__dirname, '__fixtures__', 'grok-matrix')
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { case: string; watches: Watch[] })

const scope = { accountId: 'account', agentId: 'agent', sessionId: 'session' }
const frameOf = (ev: { live?: LiveEv; row?: RowEv }): Record<string, unknown> => {
  if (ev.live) {
    const l = ev.live
    return { agentState: { live: [{
      agentId: scope.agentId, updatedAtMs: '1', staleAfterMs: '30000',
      ...(l.running ? { isRunning: true } : {}),
      ...(l.subagents ? { hasRunningSubagents: true } : {}),
      ...(l.activity ? { activity: { kind: l.activity } } : {}),
      ...(l.turnId ? { lastTurnSettlement: { turnId: l.turnId, outcome: l.outcome ?? 'success', settledAtMs: '1' } } : {})
    }] } }
  }
  const r = ev.row!
  return { rows: { agent_id: scope.agentId, session_id: scope.sessionId, entries: [{
    entry_id: r.id, seq: r.seq, kind: 'send-message', ...(r.req ? { request_id: r.req } : {}),
    ...(r.streaming ? { is_streaming: true } : {}),
    ...(r.textLen ? { content: 'x'.repeat(r.textLen) } : {}),
    ...(r.media ? { attachments: Array.from({ length: r.media }, (_, i) => ({ path: `grokatt://m${i}.png`, name: `m${i}.png` })) } : {})
  }] } }
}

describe.each(fixtures)('grok matrix replay $case', ({ watches }) => {
  it.each(watches)('watch $attemptId', async (w) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms))
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    const seqs = w.events.flatMap((e) => e.row ? [BigInt(e.row.seq)] : [])
    const userSeq = String((seqs.length ? seqs.reduce((a, b) => (a < b ? a : b)) : 2n) - 1n)
    const user = { entry_id: 'echo', seq: userSeq, client_nonce: 'nonce', request_id: w.anchorReq, kind: 'message', content: 'prompt' }
    const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
      yield { rows: { agent_id: scope.agentId, session_id: scope.sessionId, entries: [user] } }
      let at = 0
      for (const ev of w.events) {
        if (ev.at > at) await wait(ev.at - at, signal)
        at = Math.max(at, ev.at)
        if (signal.aborted) return
        yield frameOf(ev)
      }
      await wait(600_000, signal)
    }
    const settled = vi.fn()
    const rejected = vi.fn()
    const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
      ...scope, conversationId: `team-turn-${w.attemptId}`, afterMessageId: 'nonce', timeoutMs: 600_000, signal: controller.signal
    }).then(settled, rejected)
    const lastAt = w.events.reduce((m, e) => Math.max(m, e.at), 0)
    try {
      if (w.abortAt !== undefined) {
        await vi.advanceTimersByTimeAsync(w.abortAt)
        expect(settled).not.toHaveBeenCalled()
        controller.abort()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(settled.mock.calls.length + rejected.mock.calls.length).toBe(1)
        const result = settled.mock.calls[0]?.[0] as { terminalIdle?: true } | undefined
        expect(result?.terminalIdle).toBeUndefined()
        return
      }
      // Nothing settles before the last recorded output, then one terminal result.
      const lastRowAt = w.events.reduce((m, e) => e.row ? Math.max(m, e.at) : m, 0)
      if (lastRowAt > 0) {
        await vi.advanceTimersByTimeAsync(lastRowAt - 1)
        expect(settled).not.toHaveBeenCalled()
      }
      await vi.advanceTimersByTimeAsync(lastAt - Math.max(0, lastRowAt - 1) + 20_000)
      expect(rejected).not.toHaveBeenCalled()
      expect(settled).toHaveBeenCalledTimes(1)
      const result = settled.mock.calls[0]![0] as { terminalIdle?: true; messages: Array<{ messageId: string; media?: unknown[] }> }
      expect(result.terminalIdle).toBe(w.expect.terminalIdle ? true : undefined)
      expect(result.messages.map((m) => m.messageId)).toEqual((w.expect.messageIds ?? []).map((id) => `grok_${id}`))
    } finally {
      controller.abort()
      await pending
      vi.useRealTimers()
    }
  })
})
