import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityAdapter } from './antigravity/AntigravityAdapter'
import { CueAdapter } from './cue/CueAdapter'
import { DotAdapter } from './dot/DotAdapter'
import { DoubaoAdapter } from './doubao/adapter'
import { DsBotAdapter } from './dsbot/DsBotAdapter'
import { GeminiWebAdapter } from './gemini-web/GeminiWebAdapter'
import { GeminiAdapter } from './gemini/adapter'
import { GrokBotAdapter } from './grokbot/GrokBotAdapter'
import { HarkAdapter } from './hark/HarkAdapter'
import { HermesAdapter } from './hermes/HermesAdapter'
import { MuseAdapter } from './meta-muse/adapter'
import { OrcaAdapter } from './orca/OrcaAdapter'
import { PLATFORMS } from './platforms'
import { QwenAdapter } from './qwen/adapter'
import { TodayAdapter } from './today/TodayAdapter'
import {
  ADAPTER_COMPLETION_RULES,
  AdapterTurnStateTracker,
  StructuredSettleGate
} from './turnLifecycle'
import {
  DEFAULT_ADAPTER_SETTLE_WINDOW_MS,
  type AdapterEvent,
  type PlatformAdapter
} from './types'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('General adapter turn lifecycle and completion rules', () => {
  it('documents an explicit structured completion rule for every platform and exposes it on every adapter instance', () => {
    const adapters: PlatformAdapter[] = [
      new AntigravityAdapter(),
      new MuseAdapter(),
      new GrokBotAdapter(),
      new DotAdapter(),
      new HarkAdapter(),
      new HermesAdapter(),
      new CueAdapter(),
      new DsBotAdapter(),
      new GeminiAdapter(),
      new QwenAdapter(),
      new DoubaoAdapter(),
      new OrcaAdapter(),
      new GeminiWebAdapter(),
      new TodayAdapter()
    ]

    expect(adapters.map((a) => a.id).sort()).toEqual(PLATFORMS.map((p) => p.id).sort())

    for (const adapter of adapters) {
      const documented = ADAPTER_COMPLETION_RULES[adapter.id]
      expect(documented, `missing documented rule for ${adapter.id}`).toBeDefined()
      expect(adapter.completionRule).toEqual(documented)
      expect(typeof adapter.getTurnState).toBe('function')
      expect(adapter.getTurnState?.('acc_idle')).toBeUndefined()
      if (documented.kind === 'settle_window') {
        expect(documented.settleWindowMs).toBe(DEFAULT_ADAPTER_SETTLE_WINDOW_MS)
      }
      expect(documented.signal.length).toBeGreaterThan(0)
    }

    // Web-chat / stateless-poll adapters use structured 8s settle windows
    expect(ADAPTER_COMPLETION_RULES['gemini-web'].kind).toBe('settle_window')
    expect(ADAPTER_COMPLETION_RULES.today.kind).toBe('settle_window')
  })

  it('tracks working -> done and working -> failed structured turn states with deduplication', () => {
    const events: AdapterEvent[] = []
    const tracker = new AdapterTurnStateTracker((ev) => events.push(ev))

    tracker.set({ accountId: 'acc1', sessionId: 's1', state: 'working', activity: 'using browser' })
    tracker.set({ accountId: 'acc1', sessionId: 's1', state: 'working', activity: 'using browser' })
    expect(tracker.get('acc1', 's1')).toBe('working')
    expect(tracker.get('acc1')).toBe('working')
    expect(events).toHaveLength(1)

    tracker.set({ accountId: 'acc1', sessionId: 's1', state: 'working', activity: 'searching' })
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ type: 'turn_state', state: 'working', activity: 'searching' })

    tracker.set({ accountId: 'acc1', sessionId: 's1', state: 'done' })
    expect(tracker.get('acc1', 's1')).toBe('done')
    expect(events).toHaveLength(3)
    expect(events[2]).toMatchObject({ type: 'turn_state', state: 'done' })

    tracker.set({ accountId: 'acc1', sessionId: 's2', state: 'failed' })
    expect(tracker.get('acc1', 's2')).toBe('failed')
    expect(tracker.get('acc1', 's1')).toBe('done')
  })

  it('StructuredSettleGate waits the full 8s window, resets on new activity, and pauses while generating or running tools', async () => {
    vi.useFakeTimers()
    const gate = new StructuredSettleGate(DEFAULT_ADAPTER_SETTLE_WINDOW_MS)
    let resolved: string | undefined
    void gate.done.then((outcome) => {
      resolved = outcome
    })

    gate.start({ generating: false, toolsRunning: false })
    await vi.advanceTimersByTimeAsync(7_900)
    expect(resolved).toBeUndefined()

    // Activity at 7.9s resets the 8s window
    gate.noteActivity()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(resolved).toBeUndefined()

    // Generation indicator turning back on pauses settlement indefinitely until it turns off
    gate.setGenerating(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(resolved).toBeUndefined()

    // Generation off, but a tool is still running -> still paused
    gate.setToolsRunning(true)
    gate.setGenerating(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(resolved).toBeUndefined()

    // Tool completes -> fresh 8s settle window starts
    gate.setToolsRunning(false)
    await vi.advanceTimersByTimeAsync(7_900)
    expect(resolved).toBeUndefined()

    await vi.advanceTimersByTimeAsync(200)
    expect(resolved).toBe('settled')
  })

  it('CueAdapter stays working and withholds completion when a stream done frame carries a running tool', () => {
    let emitMain: ((ev: unknown) => void) | undefined
    vi.stubGlobal('window', {
      electron: {
        cue: {
          onEvent: (fn: (ev: unknown) => void) => {
            emitMain = fn
            return () => undefined
          },
          rpc: vi.fn(),
          authStatus: vi.fn()
        }
      }
    })

    const adapter = new CueAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))

    emitMain?.({
      type: 'stream',
      accountId: 'acc_cue',
      sessionId: 'sess_1',
      conversationId: 'team-turn-1',
      messageId: 'cue_m1',
      text: 'Working on it',
      done: true,
      tools: [{ id: 't1', name: 'browser', status: 'running' }]
    })

    expect(adapter.getTurnState('acc_cue', 'sess_1')).toBe('working')
    expect(events.filter((e) => e.type === 'message')).toHaveLength(0)
    expect(events.some((e) => e.type === 'turn_state' && e.state === 'working' && e.activity === 'Running browser')).toBe(true)

    emitMain?.({
      type: 'stream',
      accountId: 'acc_cue',
      sessionId: 'sess_1',
      conversationId: 'team-turn-1',
      messageId: 'cue_m1',
      text: 'Browser check complete.',
      done: true,
      tools: [{ id: 't1', name: 'browser', status: 'completed' }]
    })

    expect(adapter.getTurnState('acc_cue', 'sess_1')).toBe('done')
    expect(events.filter((e) => e.type === 'message')).toEqual([
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({
          id: 'cue_m1',
          text: 'Browser check complete.',
          turnLifecycle: 'completed'
        })
      })
    ])
  })

  it('DsBotAdapter stays working and withholds completion when a stream done frame carries a running tool', () => {
    let emitMain: ((ev: unknown) => void) | undefined
    vi.stubGlobal('window', {
      electron: {
        dsBot: {
          onEvent: (fn: (ev: unknown) => void) => {
            emitMain = fn
            return () => undefined
          },
          rpc: vi.fn(),
          authStatus: vi.fn()
        }
      }
    })

    const adapter = new DsBotAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))

    emitMain?.({
      type: 'stream',
      accountId: 'acc_ds',
      conversationId: 'team-turn-2',
      messageId: 'ds_m1',
      text: 'Searching files',
      done: true,
      tools: [{ id: 't1', name: 'shell', status: 'running' }]
    })

    expect(adapter.getTurnState('acc_ds')).toBe('working')
    expect(events.filter((e) => e.type === 'message')).toHaveLength(0)
    expect(events.some((e) => e.type === 'turn_state' && e.state === 'working' && e.activity === 'Running shell')).toBe(true)

    emitMain?.({
      type: 'stream',
      accountId: 'acc_ds',
      conversationId: 'team-turn-2',
      messageId: 'ds_m1',
      text: 'All checks passed.',
      done: true,
      tools: [{ id: 't1', name: 'shell', status: 'completed' }]
    })

    expect(adapter.getTurnState('acc_ds')).toBe('done')
    expect(events.filter((e) => e.type === 'message')).toEqual([
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({
          id: 'ds_m1',
          text: 'All checks passed.',
          turnLifecycle: 'completed'
        })
      })
    ])
  })
})
