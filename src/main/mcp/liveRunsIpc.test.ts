import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DISPATCH_RUNS_CHANGED_CHANNEL,
  DISPATCH_RUNS_LIST_CHANNEL,
  DISPATCH_RUNS_STOP_CHANNEL,
  type DesktopLiveRunStopResult,
  type DesktopLiveRunsSnapshot
} from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, fn)
    },
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      mocks.listeners.set(channel, fn)
    }
  },
  app: { getPath: () => '/tmp', getLocale: () => 'en-US' }
}))

import { ActiveRunsRegistry } from './activeRuns'
import { getActiveRunsRegistry, resetDispatchRuntimeForTests } from './dispatchRuntimeBridge'
import {
  buildDesktopLiveRunsSnapshot,
  registerLiveRunsIpc,
  resetLiveRunsIpcForTests,
  toDesktopLiveRun,
  type LiveRunsIpcDeps
} from './liveRunsIpc'

const NOW = 1_800_000_000_000

class FakeWebContents extends EventEmitter {
  readonly mainFrame = { id: 1 }
  destroyed = false
  sent: Array<{ channel: string; args: unknown[] }> = []

  constructor(readonly id: number) {
    super()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, args })
  }
}

class FakeWindow {
  destroyed = false
  constructor(readonly webContents: FakeWebContents) {}
  isDestroyed(): boolean {
    return this.destroyed
  }
}

async function invoke<T>(channel: string, event: unknown, ...args: unknown[]): Promise<T> {
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler for ${channel}`)
  return (await handler(event, ...args)) as T
}

describe('ActiveRunsRegistry.subscribe', () => {
  it('notifies on real mutations only and stops after unsubscribe', () => {
    let now = NOW
    const registry = new ActiveRunsRegistry({ now: () => now })
    const listener = vi.fn()
    const unsubscribe = registry.subscribe(listener)

    registry.end('missing')
    registry.clear()
    expect(listener).not.toHaveBeenCalled()

    registry.upsert({ runId: 'bot:1', kind: 'bot', botId: 'b1', botName: 'Bot', platformId: 'grok', phase: 'connecting' })
    expect(listener).toHaveBeenCalledTimes(1)

    now += 1_000
    registry.update('bot:1', { phase: 'streaming' })
    expect(listener).toHaveBeenCalledTimes(2)

    registry.end('bot:1')
    expect(listener).toHaveBeenCalledTimes(3)

    registry.upsert(
      { runId: 'bot:2', kind: 'bot', botId: 'b2', botName: 'Bot 2', platformId: 'grok', phase: 'queued' },
      { ownerWebContentsId: 7 }
    )
    expect(listener).toHaveBeenCalledTimes(4)
    expect(registry.clearOwner(7)).toBe(1)
    expect(listener).toHaveBeenCalledTimes(5)

    registry.upsert({ runId: 'bot:3', kind: 'bot', botId: 'b3', botName: 'Bot 3', platformId: 'grok', phase: 'queued' })
    registry.clear()
    expect(listener).toHaveBeenCalledTimes(7)

    unsubscribe()
    registry.upsert({ runId: 'bot:4', kind: 'bot', botId: 'b4', botName: 'Bot 4', platformId: 'grok', phase: 'queued' })
    expect(listener).toHaveBeenCalledTimes(7)
  })

  it('isolates a throwing subscriber from other subscribers and mutations', () => {
    const registry = new ActiveRunsRegistry({ now: () => NOW })
    const healthy = vi.fn()
    registry.subscribe(() => {
      throw new Error('boom')
    })
    registry.subscribe(healthy)
    expect(() =>
      registry.upsert({ runId: 'bot:1', kind: 'bot', botId: 'b1', botName: 'Bot', platformId: 'grok', phase: 'queued' })
    ).not.toThrow()
    expect(healthy).toHaveBeenCalledTimes(1)
    expect(registry.size).toBe(1)
  })
})

describe('liveRunsIpc projection', () => {
  it('whitelists fields and re-sanitizes summaries so internal ids and secrets never leak', () => {
    const registry = new ActiveRunsRegistry({ now: () => NOW, stuckThresholdMs: 120_000 })
    registry.upsert(
      {
        runId: 'bot:b1',
        kind: 'bot',
        botId: 'b1',
        botName: 'Research',
        platformId: 'grok',
        accountId: 'acc-secret',
        agentId: 'agent-secret',
        sessionId: 'sess-secret',
        phase: 'waiting_tool',
        startedAt: NOW - 150_000,
        lastSummary: 'read_file\u0007 api_key=sk-live-1234567890abcdef'
      },
      { source: 'renderer', ownerWebContentsId: 42 }
    )
    const snapshot = buildDesktopLiveRunsSnapshot(registry, NOW)
    expect(snapshot.stuckThresholdMs).toBe(120_000)
    expect(snapshot.now).toBe(NOW)
    expect(snapshot.runs).toHaveLength(1)
    const row = snapshot.runs[0]!
    expect(Object.keys(row).sort()).toEqual([
      'botId',
      'botName',
      'kind',
      'lastActivityAt',
      'lastSummary',
      'phase',
      'platformId',
      'runId',
      'startedAt',
      'stuck'
    ])
    expect(row.lastSummary).not.toContain('sk-live-1234567890abcdef')
    expect(row.lastSummary).not.toContain('\u0007')
    expect(row.stuck).toBe(false)
    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toContain('acc-secret')
    expect(serialized).not.toContain('agent-secret')
    expect(serialized).not.toContain('sess-secret')
    expect(serialized).not.toContain('ownerWebContentsId')

    const stuckSnapshot = buildDesktopLiveRunsSnapshot(registry, NOW + 120_001)
    expect(stuckSnapshot.runs[0]!.stuck).toBe(true)
    expect(toDesktopLiveRun(registry.toView(registry.getRecord('bot:b1')!, NOW)).stuck).toBe(false)
  })
})

describe('liveRunsIpc handlers', () => {
  let contents: FakeWebContents
  let win: FakeWindow
  let stopRenderer: ReturnType<typeof vi.fn>
  let stopLocalRun: ReturnType<typeof vi.fn>

  function register(deps: Partial<LiveRunsIpcDeps> = {}): void {
    registerLiveRunsIpc(() => win as unknown as Electron.BrowserWindow, {
      now: () => NOW,
      stopRenderer: stopRenderer as unknown as LiveRunsIpcDeps['stopRenderer'],
      stopLocalRun: stopLocalRun as unknown as LiveRunsIpcDeps['stopLocalRun'],
      ...deps
    })
  }

  beforeEach(() => {
    resetDispatchRuntimeForTests()
    resetLiveRunsIpcForTests()
    stopRenderer = vi.fn(async () => ({ ok: true, stopped: true }))
    stopLocalRun = vi.fn(() => false)
    contents = new FakeWebContents(11)
    win = new FakeWindow(contents)
    register()
  })

  afterEach(() => {
    resetLiveRunsIpcForTests()
    resetDispatchRuntimeForTests()
  })

  it('registers both local channels', () => {
    expect(mocks.handlers.has(DISPATCH_RUNS_LIST_CHANNEL)).toBe(true)
    expect(mocks.handlers.has(DISPATCH_RUNS_STOP_CHANNEL)).toBe(true)
  })

  it('rejects undefined frame, subframe, non-primary WebContents, and destroyed windows on list and stop', async () => {
    const registry = getActiveRunsRegistry()
    registry.upsert({ runId: 'bot:b1', kind: 'bot', botId: 'b1', botName: 'Bot', platformId: 'grok', phase: 'streaming' })

    const secondary = new FakeWebContents(99)
    const badEvents: Array<[string, unknown]> = [
      ['undefined frame', { sender: contents, senderFrame: undefined }],
      ['subframe', { sender: contents, senderFrame: { id: 2 } }],
      ['non-primary WebContents', { sender: secondary, senderFrame: secondary.mainFrame }],
      ['missing sender', { sender: undefined, senderFrame: contents.mainFrame }]
    ]
    for (const [label, event] of badEvents) {
      await expect(invoke(DISPATCH_RUNS_LIST_CHANNEL, event), label).rejects.toThrow('Desktop window required')
      await expect(invoke(DISPATCH_RUNS_STOP_CHANNEL, event, 'bot:b1'), label).rejects.toThrow('Desktop window required')
    }

    win.destroyed = true
    await expect(
      invoke(DISPATCH_RUNS_LIST_CHANNEL, { sender: contents, senderFrame: contents.mainFrame })
    ).rejects.toThrow('Desktop window required')
    win.destroyed = false
    contents.destroyed = true
    await expect(
      invoke(DISPATCH_RUNS_STOP_CHANNEL, { sender: contents, senderFrame: contents.mainFrame }, 'bot:b1')
    ).rejects.toThrow('Desktop window required')
    contents.destroyed = false

    expect(stopRenderer).not.toHaveBeenCalled()
    expect(registry.get('bot:b1')).toBeDefined()

    const ok = await invoke<DesktopLiveRunsSnapshot>(DISPATCH_RUNS_LIST_CHANNEL, {
      sender: contents,
      senderFrame: contents.mainFrame
    })
    expect(ok.runs.map((r) => r.runId)).toEqual(['bot:b1'])
  })

  it('validates stop payloads before touching the registry or renderer', async () => {
    const mainFrameEvent = { sender: contents, senderFrame: contents.mainFrame }
    for (const bad of [undefined, null, 42, {}, '', '   ', 'x'.repeat(200)]) {
      const result = await invoke<DesktopLiveRunStopResult>(DISPATCH_RUNS_STOP_CHANNEL, mainFrameEvent, bad)
      expect(result).toMatchObject({ ok: false, stopped: false, code: 'invalid_run_id' })
    }
    expect(stopRenderer).not.toHaveBeenCalled()
    expect(stopLocalRun).not.toHaveBeenCalled()
  })

  it('delegates renderer-owned stops to the renderer stop_run path and ends the registry entry', async () => {
    const registry = getActiveRunsRegistry()
    registry.upsert(
      {
        runId: 'room:r1',
        kind: 'room',
        botId: 'b1',
        botName: 'Bot',
        platformId: 'grok',
        roomId: 'r1',
        accountId: 'acc-1',
        agentId: 'ag-1',
        phase: 'streaming'
      },
      { source: 'renderer', ownerWebContentsId: 11 }
    )

    const result = await invoke<DesktopLiveRunStopResult>(
      DISPATCH_RUNS_STOP_CHANNEL,
      { sender: contents, senderFrame: contents.mainFrame },
      '  room:r1  '
    )
    expect(result).toEqual({ ok: true, stopped: true })
    expect(stopRenderer).toHaveBeenCalledTimes(1)
    expect(stopRenderer.mock.calls[0]![0]).toMatchObject({ runId: 'room:r1', kind: 'room', roomId: 'r1', botId: 'b1' })
    expect(stopLocalRun).not.toHaveBeenCalled()
    expect(registry.get('room:r1')).toBeUndefined()
  })

  it('handles unknown and already-finished runs cleanly without pausing idle bots', async () => {
    const registry = getActiveRunsRegistry()
    const mainFrameEvent = { sender: contents, senderFrame: contents.mainFrame }

    const unknown = await invoke<DesktopLiveRunStopResult>(DISPATCH_RUNS_STOP_CHANNEL, mainFrameEvent, 'bot:gone')
    expect(unknown).toEqual({ ok: true, stopped: false, code: 'not_found' })
    expect(stopRenderer).not.toHaveBeenCalled()

    registry.upsert(
      { runId: 'bot:idle', kind: 'bot', botId: 'idle', botName: 'Idle', platformId: 'grok', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 11 }
    )
    stopRenderer.mockResolvedValueOnce({ ok: true, stopped: false })
    const alreadyIdle = await invoke<DesktopLiveRunStopResult>(DISPATCH_RUNS_STOP_CHANNEL, mainFrameEvent, 'bot:idle')
    expect(alreadyIdle).toEqual({ ok: true, stopped: false, code: 'not_found' })
    // The stale row is pruned so the panel does not show a phantom run.
    expect(registry.get('bot:idle')).toBeUndefined()

    registry.upsert(
      { runId: 'bot:offline', kind: 'bot', botId: 'off', botName: 'Off', platformId: 'grok', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 11 }
    )
    stopRenderer.mockResolvedValueOnce({ ok: false, stopped: false, message: 'Desktop renderer is unavailable' })
    const unavailable = await invoke<DesktopLiveRunStopResult>(DISPATCH_RUNS_STOP_CHANNEL, mainFrameEvent, 'bot:offline')
    expect(unavailable).toEqual({
      ok: false,
      stopped: false,
      code: 'unavailable',
      message: 'Desktop renderer is unavailable'
    })
    expect(registry.get('bot:offline')).toBeDefined()
  })

  it('routes main-owned delegated runs through stopLocalRun instead of the renderer', async () => {
    const registry = getActiveRunsRegistry()
    registry.upsert(
      { runId: 'dispatch:t1', kind: 'bot', botId: 'agent-1', botName: 'Delegated', platformId: 'grok', phase: 'connecting' },
      { source: 'main' }
    )
    stopLocalRun.mockImplementationOnce((runId: string) => registry.end(runId))

    const stopped = await invoke<DesktopLiveRunStopResult>(
      DISPATCH_RUNS_STOP_CHANNEL,
      { sender: contents, senderFrame: contents.mainFrame },
      'dispatch:t1'
    )
    expect(stopped).toEqual({ ok: true, stopped: true })
    expect(stopLocalRun).toHaveBeenCalledWith('dispatch:t1')
    expect(stopRenderer).not.toHaveBeenCalled()
    expect(registry.get('dispatch:t1')).toBeUndefined()

    registry.upsert(
      { runId: 'dispatch:t2', kind: 'bot', botId: 'agent-1', botName: 'Delegated', platformId: 'grok', phase: 'connecting' },
      { source: 'main' }
    )
    const finished = await invoke<DesktopLiveRunStopResult>(
      DISPATCH_RUNS_STOP_CHANNEL,
      { sender: contents, senderFrame: contents.mainFrame },
      'dispatch:t2'
    )
    expect(finished).toEqual({ ok: true, stopped: false, code: 'not_found' })
    expect(registry.get('dispatch:t2')).toBeUndefined()
  })

  it('pushes coalesced dispatch:runs:changed snapshots to the primary window on registry mutations', async () => {
    const registry = getActiveRunsRegistry()
    registry.upsert({ runId: 'bot:1', kind: 'bot', botId: 'b1', botName: 'One', platformId: 'grok', phase: 'connecting' })
    registry.upsert({ runId: 'bot:2', kind: 'bot', botId: 'b2', botName: 'Two', platformId: 'muse', phase: 'queued' })
    await Promise.resolve()

    const pushes = contents.sent.filter((m) => m.channel === DISPATCH_RUNS_CHANGED_CHANNEL)
    expect(pushes).toHaveLength(1)
    const snapshot = pushes[0]!.args[0] as DesktopLiveRunsSnapshot
    expect(snapshot.runs.map((r) => r.runId)).toEqual(['bot:1', 'bot:2'])
    expect(snapshot.now).toBe(NOW)

    registry.end('bot:1')
    await Promise.resolve()
    const afterEnd = contents.sent.filter((m) => m.channel === DISPATCH_RUNS_CHANGED_CHANNEL)
    expect(afterEnd).toHaveLength(2)
    expect((afterEnd[1]!.args[0] as DesktopLiveRunsSnapshot).runs.map((r) => r.runId)).toEqual(['bot:2'])

    // A destroyed window is never sent to.
    win.destroyed = true
    registry.end('bot:2')
    await Promise.resolve()
    expect(contents.sent.filter((m) => m.channel === DISPATCH_RUNS_CHANGED_CHANNEL)).toHaveLength(2)
  })
})
