import { describe, expect, it } from 'vitest'
import type { TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../../team/conductor'
import { TeamEngine } from '../../team/engine'
import { MemoryEventLog } from '../../team/eventLog'
import { createDesktopTransport } from '../../team/teamIpc'
import { MainHarkTeamExecutor, type HarkTurnDriver, type HarkTurnUpdate } from './harkExecutor'

const HARK: TeamMemberInfo = { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', sessionId: 'conv_1' }

/** Driver whose watch emits a running browser tool, then waits until the test releases the answer. */
function gatedDriver() {
  let release!: (updates: HarkTurnUpdate[]) => void
  const released = new Promise<HarkTurnUpdate[]>((r) => { release = r })
  let first = true
  const sent: string[] = []
  const driver: HarkTurnDriver = {
    async createConversation() { return 'conv_new' },
    async workspacePortalSuffix() { return '' },
    async send(_a, _c, text) { sent.push(text); return { responseMessageId: 'r1' } },
    async watch(_a, _c, opts) {
      if (first) {
        first = false
        opts.onUpdate({ messageId: 'hark_m1', text: '', done: false, tools: [{ id: 't', name: 'browser', status: 'running' }], activity: 'Running browser' })
        const updates = await released
        for (const u of updates) opts.onUpdate(u)
        return { outcome: 'completed' }
      }
      return { outcome: 'completed' }
    }
  }
  return { driver, release, sent }
}

async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
}

describe('Hark main-process executor wired into TeamEngine', () => {
  it('survives a renderer reload mid-tool, is never re-dispatched while busy, and completes exactly once', async () => {
    const eventLog = new MemoryEventLog()
    const g = gatedDriver()
    let engine!: TeamEngine
    const exec = new MainHarkTeamExecutor(g.driver, {
      adapterEvent: (ev) => void engine.handleAdapterEvent(ev),
      taskStatus: (r) => void engine.handleTaskStatus(r)
    }, { rewatchDelayMs: 5, heartbeatIntervalMs: 60_000 })
    let rendererSends = 0
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => { rendererSends++; return false },
      isMemberBusy: () => false,
      mainExecutors: { hark: exec }
    })
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['hark'], asks: { hark: 'open example.com, give me the title' }, flag: 'Go' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    engine = new TeamEngine({ eventLog, conductor, transport, config: { reapIntervalMs: 0 } })
    await engine.syncRoster('room_w2', [HARK])
    await engine.handleIntent({ type: 'user_message', roomId: 'room_w2', text: 'title of example.com?' })
    await until(() => g.sent.length === 1)
    expect(rendererSends).toBe(0)
    expect(transport.isMemberBusy?.(HARK)).toBe(true)

    // Cmd+R while the browser tool runs: the turn must not be orphaned.
    await engine.handleRendererUnavailable()
    const mid = engine.getState('room_w2')!
    expect(mid.items[0]?.status).toBe('running')
    expect(mid.items[0]?.a2aState).toBe('TASK_STATE_WORKING')

    g.release([
      { messageId: 'hark_m1', text: '', done: false, tools: [{ id: 't', name: 'browser', status: 'completed' }] },
      { messageId: 'hark_m2', text: 'Example Domain', done: true }
    ])
    await until(() => eventLog.readAll('room_w2').some((e) => e.type === 'PeerCompleted'))
    await until(() => exec.activeCount === 0)

    const events = eventLog.readAll('room_w2')
    const completed = events.filter((e) => e.type === 'PeerCompleted')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ text: 'Example Domain' })
    expect(events.filter((e) => e.type === 'WaveDispatched')).toHaveLength(1)
    expect(events.some((e) => e.type === 'PeerTimedOut')).toBe(false)
    const statuses = events.filter((e) => e.type === 'TaskStatusUpdated').map((e) => (e as { state: string }).state)
    expect(statuses).toEqual(['TASK_STATE_WORKING', 'TASK_STATE_COMPLETED'])
    // The completion arrived after the tool finished, never while it ran.
    const completedSeq = completed[0]!.seq
    const workingSeq = events.find((e) => e.type === 'TaskStatusUpdated')!.seq
    expect(completedSeq).toBeGreaterThan(workingSeq)
    engine.dispose()
  })

  it('a cold restart (no live executor) still fences the orphaned Hark turn', async () => {
    const eventLog = new MemoryEventLog()
    const g = gatedDriver()
    let engine!: TeamEngine
    const exec = new MainHarkTeamExecutor(g.driver, {
      adapterEvent: (ev) => void engine.handleAdapterEvent(ev),
      taskStatus: (r) => void engine.handleTaskStatus(r)
    }, { rewatchDelayMs: 5, heartbeatIntervalMs: 60_000 })
    const conductor = new MockConductor([{ action: 'dispatch', to: ['hark'], asks: { hark: 'x' }, flag: 'Go' }])
    engine = new TeamEngine({
      eventLog,
      conductor,
      transport: createDesktopTransport({ isMounted: () => false, send: () => false, isMemberBusy: () => false, mainExecutors: { hark: exec } }),
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_cold', [HARK])
    await engine.handleIntent({ type: 'user_message', roomId: 'room_cold', text: 'go' })
    await until(() => g.sent.length === 1)
    exec.cancelAll()
    engine.dispose()

    const restarted = new TeamEngine({
      eventLog,
      conductor: new MockConductor([]),
      transport: createDesktopTransport({ isMounted: () => false, send: () => false, isMemberBusy: () => false, mainExecutors: {} }),
      config: { reapIntervalMs: 0 }
    })
    expect(restarted.getState('room_cold')?.items[0]?.status).toBe('stuck')
    restarted.dispose()
  })
})
