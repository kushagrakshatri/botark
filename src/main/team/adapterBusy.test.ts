import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import type { GrokConnectClient } from '../grok/connectClient'
import { watchUntilReply } from '../grok/grokRpc'
import { ensureGrokAccountWatch, stopGrokAccountWatch } from '../grok/grokWatchManager'
import { cancelHarkWatch, registerHarkViewStop } from '../hark/harkClient'
import { HarkWatchRegistry } from '../hark/watchRegistry'
import { createProductionMemberBusyChecker, isProductionMemberBusy } from './adapterBusy'
import { MockConductor } from './conductor'
import { TeamEngine } from './engine'
import { MemoryEventLog } from './eventLog'
import { acknowledgeDesktopExecuteTurn, createDesktopTransport } from './teamIpc'

const GROK_MEMBER: TeamMemberInfo = {
  botId: 'grok',
  accountId: 'acc_grok_busy_test',
  platform: 'grok',
  name: 'Grok',
  agentId: 'agent-1',
  sessionId: 'sess-1'
}

const GROK_OTHER_SESSION: TeamMemberInfo = {
  botId: 'grok_s2',
  accountId: 'acc_grok_busy_test',
  platform: 'grok',
  name: 'Grok S2',
  agentId: 'agent-1',
  sessionId: 'sess-2'
}

const GROK_OTHER_AGENT: TeamMemberInfo = {
  botId: 'grok_a2',
  accountId: 'acc_grok_busy_test',
  platform: 'grok',
  name: 'Grok A2',
  agentId: 'agent-2',
  sessionId: 'sess-1'
}

const HARK_MEMBER: TeamMemberInfo = {
  botId: 'hark',
  accountId: 'acc_hark_busy_test',
  platform: 'hark',
  name: 'Hark',
  sessionId: 'conv-1'
}

const TODAY_MEMBER: TeamMemberInfo = {
  botId: 'today',
  accountId: 'acc_today_busy_test',
  platform: 'today',
  name: 'Today'
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function createPushStream() {
  const queue: Array<Record<string, unknown>> = []
  let wake: (() => void) | undefined
  let ended = false

  const push = (frame: Record<string, unknown>) => {
    queue.push(frame)
    wake?.()
    wake = undefined
  }

  const close = () => {
    ended = true
    wake?.()
    wake = undefined
  }

  async function* iterate(_req: unknown, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>, void, void> {
    const onAbort = () => {
      wake?.()
      wake = undefined
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      while (!ended && !signal?.aborted) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return { push, close, iterate }
}

afterEach(() => {
  stopGrokAccountWatch(GROK_MEMBER.accountId)
  cancelHarkWatch(HARK_MEMBER.accountId)
  vi.restoreAllMocks()
})

describe('production isMemberBusy wiring', () => {
  it('wires isMemberBusy by default in createDesktopTransport without needing an override', () => {
    const transport = createDesktopTransport({ isMounted: () => true, send: () => true })
    expect(typeof transport.isMemberBusy).toBe('function')
    expect(transport.isMemberBusy?.(GROK_MEMBER)).toBe(false)
    expect(transport.isMemberBusy?.(HARK_MEMBER)).toBe(false)
    expect(transport.isMemberBusy?.(TODAY_MEMBER)).toBe(false)
    expect(
      transport.isMemberBusy?.({
        botId: 'unknown',
        accountId: 'acc_u',
        platform: 'unknown-platform',
        name: 'Unknown'
      })
    ).toBe(false)
  })

  it('does not reap Grok live turn on renderer reload and blocks double-dispatch with busy_in_flight while Grok watch reports active agent_state', async () => {
    const stream = createPushStream()
    const fakeClient = {
      listTranscriptEntries: async () => ({ generation: 1, current_updated_seq: '0', entries: [] }),
      watchTranscripts: stream.iterate
    } as unknown as GrokConnectClient

    ensureGrokAccountWatch({
      accountId: GROK_MEMBER.accountId,
      targets: [{ agentId: GROK_MEMBER.agentId!, sessionId: GROK_MEMBER.sessionId! }],
      createClient: async () => fakeClient,
      emit: () => undefined
    })

    const sentCmds: TeamExecuteTurnCommand[] = []
    // Use the REAL production desktop transport (no isMemberBusy override!)
    const transport = createDesktopTransport({
      isMounted: () => true,
      ackTimeoutMs: 500,
      send: (_channel, payload) => {
        const cmd = payload as TeamExecuteTurnCommand
        sentCmds.push(cmd)
        queueMicrotask(() => {
          acknowledgeDesktopExecuteTurn(cmd.attemptId, { accepted: true })
        })
        return true
      }
    })

    const conductor = new MockConductor([
      {
        action: 'dispatch',
        to: ['grok', 'hark'],
        asks: { grok: 'Check Gmail', hark: 'Check bill' },
        flag: 'Start both'
      },
      {
        action: 'dispatch',
        to: ['grok'],
        asks: { grok: 'Check Gmail again' },
        flag: 'Retry Grok while still running'
      }
    ])

    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport,
      config: { reapIntervalMs: 0 }
    })

    await engine.syncRoster('room_prod_reload', [GROK_MEMBER, HARK_MEMBER])
    await engine.handleIntent({
      type: 'user_message',
      roomId: 'room_prod_reload',
      text: 'Check everything'
    })
    expect(sentCmds.map((c) => c.member.botId)).toEqual(['grok', 'hark'])

    // Grok's persistent WatchGrokBotTranscripts stream reports agent is actively running
    stream.push({
      agent_state: {
        agent_id: GROK_MEMBER.agentId,
        session_id: GROK_MEMBER.sessionId,
        is_running: true,
        is_composing_message: false
      }
    })
    await waitUntil(() => isProductionMemberBusy(GROK_MEMBER))
    expect(isProductionMemberBusy(GROK_OTHER_SESSION)).toBe(false)
    expect(isProductionMemberBusy(GROK_OTHER_AGENT)).toBe(false)
    expect(isProductionMemberBusy(HARK_MEMBER)).toBe(false)

    // Simulate renderer reload: Grok's item MUST NOT be reaped; idle Hark's item IS reaped to stuck
    await engine.handleRendererUnavailable()
    const afterReload = engine.getState('room_prod_reload')!
    const grokItem = afterReload.items.find((i) => i.ownerBotId === 'grok')
    const harkItem = afterReload.items.find((i) => i.ownerBotId === 'hark')
    expect(grokItem?.status).toBe('running')
    expect(grokItem?.timedOut).toBeFalsy()
    expect(harkItem?.status).toBe('stuck')
    expect(harkItem?.timedOut).toBe(true)

    // Follow-up dispatch targeting Grok while still live MUST be blocked with code busy_in_flight
    const dispatchesBefore = sentCmds.length
    const afterFollowUp = await engine.handleIntent({
      type: 'user_message',
      roomId: 'room_prod_reload',
      text: 'Status update?'
    })
    expect(sentCmds.length).toBe(dispatchesBefore)
    expect(afterFollowUp.lastDecision?.skippedTargets).toEqual([
      expect.objectContaining({ botId: 'grok', code: 'busy_in_flight' })
    ])

    // Once Grok reports idle, busy clears and an orphaned turn can be reaped
    stream.push({
      agent_state: {
        agent_id: GROK_MEMBER.agentId,
        session_id: GROK_MEMBER.sessionId,
        is_running: false,
        is_composing_message: false
      }
    })
    await waitUntil(() => !isProductionMemberBusy(GROK_MEMBER))

    await engine.handleRendererUnavailable()
    const afterIdleReload = engine.getState('room_prod_reload')!
    expect(afterIdleReload.items.find((i) => i.ownerBotId === 'grok')?.status).toBe('stuck')

    stream.close()
    engine.dispose()
  })

  it('blocks dispatch to an adapter-busy bot with code adapter_busy when no room item is in flight', async () => {
    const stream = createPushStream()
    const fakeClient = {
      listTranscriptEntries: async () => ({ generation: 1, current_updated_seq: '0', entries: [] }),
      watchTranscripts: stream.iterate
    } as unknown as GrokConnectClient

    ensureGrokAccountWatch({
      accountId: GROK_MEMBER.accountId,
      targets: [{ agentId: GROK_MEMBER.agentId!, sessionId: '' }],
      createClient: async () => fakeClient,
      emit: () => undefined
    })

    // Agent-wide busy frame (no session_id) marks the agent busy for any session
    stream.push({
      agent_state: {
        agent_id: GROK_MEMBER.agentId,
        is_running: true
      }
    })
    await waitUntil(() => isProductionMemberBusy(GROK_MEMBER))
    expect(isProductionMemberBusy(GROK_OTHER_SESSION)).toBe(true)
    expect(isProductionMemberBusy(GROK_OTHER_AGENT)).toBe(false)

    const sentCmds: TeamExecuteTurnCommand[] = []
    const transport = createDesktopTransport({
      isMounted: () => true,
      ackTimeoutMs: 500,
      send: (_channel, payload) => {
        const cmd = payload as TeamExecuteTurnCommand
        sentCmds.push(cmd)
        queueMicrotask(() => {
          acknowledgeDesktopExecuteTurn(cmd.attemptId, { accepted: true })
        })
        return true
      }
    })

    const conductor = new MockConductor([
      {
        action: 'dispatch',
        to: ['grok'],
        asks: { grok: 'Do something else' },
        flag: 'Dispatch busy Grok'
      }
    ])

    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport,
      config: { reapIntervalMs: 0 }
    })

    await engine.syncRoster('room_adapter_busy', [GROK_MEMBER])
    const state = await engine.handleIntent({
      type: 'user_message',
      roomId: 'room_adapter_busy',
      text: 'Ask Grok'
    })

    expect(sentCmds).toHaveLength(0)
    // Busy elsewhere is a wait with the dispatch queued, not ask_user (live 16:05 seq 12).
    expect(state.phase).toBe('executing')
    expect(state.lastDecision?.overriddenAction).toBe('wait')
    expect(state.lastDecision?.skippedTargets).toEqual([
      expect.objectContaining({ botId: 'grok', code: 'adapter_busy' })
    ])
    await engine.handleAvailabilityChanged()
    expect(sentCmds).toHaveLength(0)

    // turn_failed clears busy state immediately
    stream.push({
      turn_failed: {
        agent_id: GROK_MEMBER.agentId,
        code: 'TURN_FAILED',
        summary: 'Failed'
      }
    })
    await waitUntil(() => !isProductionMemberBusy(GROK_MEMBER))
    // The structured busy signal cleared: the queued dispatch goes out once.
    await engine.handleAvailabilityChanged()
    await waitUntil(() => sentCmds.length === 1)
    expect(sentCmds[0]).toMatchObject({ ask: 'Do something else' })

    stream.close()
    engine.dispose()
  })

  it('tracks active Grok watchUntilReply turn even without a persistent account watch', async () => {
    const stream = createPushStream()
    const fakeClient = {
      watchTranscripts: stream.iterate
    } as unknown as GrokConnectClient

    const ac = new AbortController()
    const watchPromise = watchUntilReply(fakeClient, {
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId!,
      sessionId: GROK_MEMBER.sessionId!,
      timeoutMs: 10_000,
      signal: ac.signal
    })

    expect(isProductionMemberBusy(GROK_MEMBER)).toBe(true)
    expect(isProductionMemberBusy(GROK_OTHER_SESSION)).toBe(false)
    expect(isProductionMemberBusy(GROK_OTHER_AGENT)).toBe(false)

    ac.abort()
    await watchPromise.catch(() => undefined)
    expect(isProductionMemberBusy(GROK_MEMBER)).toBe(false)
  })

  it('does not treat Hark project view observers as busy while reply watches report busy', () => {
    const unregisterView = registerHarkViewStop(HARK_MEMBER.accountId, () => undefined)
    try {
      expect(isProductionMemberBusy(HARK_MEMBER)).toBe(false)
    } finally {
      unregisterView()
    }

    const registry = new HarkWatchRegistry()
    const viewToken = registry.add('acc_1', () => undefined, undefined, 'conv-1', 'view')
    expect(registry.hasActiveReply('acc_1', 'conv-1')).toBe(false)
    const replyToken = registry.add('acc_1', () => undefined, undefined, 'conv-1', 'reply')
    expect(registry.hasActiveReply('acc_1', 'conv-1')).toBe(true)
    expect(registry.hasActiveReply('acc_1', 'conv-2')).toBe(false)
    registry.remove('acc_1', replyToken)
    expect(registry.hasActiveReply('acc_1', 'conv-1')).toBe(false)
    registry.remove('acc_1', viewToken)
  })

  it('routes every wired platform to its adapter busy probe with scoped ids and returns false for today / unknown / empty accountId', () => {
    const probes = {
      grok: vi.fn(() => true),
      'meta-muse': vi.fn(() => true),
      hark: vi.fn(() => true),
      dot: vi.fn(() => true),
      hermes: vi.fn(() => true),
      antigravity: vi.fn(() => true),
      'gemini-web': vi.fn(() => true),
      cue: vi.fn(() => true),
      'ds-bot': vi.fn(() => true),
      gemini: vi.fn(() => true),
      qwen: vi.fn(() => true),
      doubao: vi.fn(() => true),
      orca: vi.fn(() => true)
    }
    const check = createProductionMemberBusyChecker(probes)

    expect(check({ botId: 'b1', accountId: 'a_grok', platform: 'grok', name: 'Grok', agentId: 'ag1', sessionId: 's1' })).toBe(true)
    expect(probes.grok).toHaveBeenCalledWith('a_grok', 'ag1', 's1')

    expect(check({ botId: 'b2', accountId: 'a_muse', platform: 'meta-muse', name: 'Muse', sessionId: 's2' })).toBe(true)
    expect(probes['meta-muse']).toHaveBeenCalledWith('a_muse', 's2')

    expect(check({ botId: 'b3', accountId: 'a_hark', platform: 'hark', name: 'Hark', sessionId: 's3' })).toBe(true)
    expect(probes.hark).toHaveBeenCalledWith('a_hark', 's3')

    expect(check({ botId: 'b4', accountId: 'a_dot', platform: 'dot', name: 'Dot' })).toBe(true)
    expect(probes.dot).toHaveBeenCalledWith('a_dot')

    expect(check({ botId: 'b5', accountId: 'a_hermes', platform: 'hermes', name: 'Hermes' })).toBe(true)
    expect(probes.hermes).toHaveBeenCalledWith('a_hermes')

    expect(check({ botId: 'b6', accountId: 'a_ag', platform: 'antigravity', name: 'Antigravity' })).toBe(true)
    expect(probes.antigravity).toHaveBeenCalledWith('a_ag')

    expect(check({ botId: 'b7', accountId: 'a_gw', platform: 'gemini-web', name: 'Gemini Web' })).toBe(true)
    expect(probes['gemini-web']).toHaveBeenCalledWith('a_gw')

    expect(check({ botId: 'b8', accountId: 'a_cue', platform: 'cue', name: 'Cue', sessionId: 's8' })).toBe(true)
    expect(probes.cue).toHaveBeenCalledWith('a_cue', 's8')

    expect(check({ botId: 'b9', accountId: 'a_ds', platform: 'ds-bot', name: 'DS Bot', agentId: 'bot:alpha' })).toBe(true)
    expect(probes['ds-bot']).toHaveBeenCalledWith('a_ds', 'bot:alpha')

    expect(check({ botId: 'b10', accountId: 'a_gem', platform: 'gemini', name: 'Gemini', sessionId: 's10' })).toBe(true)
    expect(probes.gemini).toHaveBeenCalledWith('a_gem', 's10')

    expect(check({ botId: 'b11', accountId: 'a_qwen', platform: 'qwen', name: 'Qwen', sessionId: 's11' })).toBe(true)
    expect(probes.qwen).toHaveBeenCalledWith('a_qwen', 's11')

    expect(check({ botId: 'b12', accountId: 'a_db', platform: 'doubao', name: 'Doubao', sessionId: 's12' })).toBe(true)
    expect(probes.doubao).toHaveBeenCalledWith('a_db', 's12')

    expect(check({ botId: 'b13', accountId: 'a_orca', platform: 'orca', name: 'Orca' })).toBe(true)
    expect(probes.orca).toHaveBeenCalledWith('a_orca')

    expect(check(TODAY_MEMBER)).toBe(false)
    const checkWithToday = createProductionMemberBusyChecker({
      ...probes,
      today: vi.fn(() => true)
    })
    expect(checkWithToday({ ...TODAY_MEMBER, sessionId: 'thread_1' })).toBe(true)
    expect(check({ botId: 'b_empty', accountId: '', platform: 'grok', name: 'Empty' })).toBe(false)
    expect(check({ botId: 'b_unk', accountId: 'a_unk', platform: 'nonexistent', name: 'Unk' })).toBe(false)
  })
})
