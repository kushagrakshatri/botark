import { describe, expect, it } from 'vitest'
import { AgentCard, Task, TaskState, taskStateToJSON } from '@a2a-js/sdk'
import { A2A_TASK_STATES } from '@shared/a2aTypes'
import { buildMemberAgentCard } from './agentCardBuilder'
import { fromStateJson, taskFromJson, taskToJson, toStateJson } from './codec'
import { InMemoryEphemeralSdkTaskCache } from './ephemeralTaskCache'
import { MainAccountLockRegistry } from './mainAccountLocks'
import { StructuredSettleGate } from './settleGate'
import { FakeClock } from './fakeClock'

const ctx = {} as never

describe('A2A v1.0 codec', () => {
  it('emits SCREAMING_SNAKE "TASK_STATE_*" strings and round-trips every state', () => {
    for (const s of A2A_TASK_STATES) expect(toStateJson(fromStateJson(s))).toBe(s)
    expect(taskStateToJSON(TaskState.TASK_STATE_INPUT_REQUIRED)).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(A2A_TASK_STATES).not.toContain('input-required' as never)
  })

  it('round-trips a Task with text/url/data parts through ProtoJSON', () => {
    const json = {
      id: 't1',
      contextId: 'room_1',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-27T23:59:00Z' },
      artifacts: [{ artifactId: 'reply', parts: [{ text: 'hi' }, { url: 'https://example.com' }, { data: { a: 1 } }] }],
      history: []
    }
    const task = taskFromJson(json)
    expect(task.status?.state).toBe(TaskState.TASK_STATE_WORKING)
    expect(task.artifacts[0]!.parts[0]!.content).toEqual({ $case: 'text', value: 'hi' })
    const back = taskToJson(task) as typeof json
    expect(back.status.state).toBe('TASK_STATE_WORKING')
    expect(back.artifacts[0]!.parts).toEqual(json.artifacts[0]!.parts)
    expect(Task.fromJSON(back)).toEqual(task)
  })
})

describe('InMemoryEphemeralSdkTaskCache', () => {
  const task = (id: string, state: TaskState, contextId = 'room') => Task.fromJSON({ id, contextId, status: { state: taskStateToJSON(state) } })

  it('stores non-terminal tasks as copies and evicts terminal ones on save', async () => {
    const cache = new InMemoryEphemeralSdkTaskCache()
    const t = task('a', TaskState.TASK_STATE_WORKING)
    await cache.save(t, ctx)
    t.contextId = 'mutated'
    expect((await cache.load('a', ctx))?.contextId).toBe('room')
    await cache.save(task('a', TaskState.TASK_STATE_COMPLETED), ctx)
    expect(await cache.load('a', ctx)).toBeUndefined()
    expect(cache.size).toBe(0)
  })

  it('lists by context, evicts and clears', async () => {
    const cache = new InMemoryEphemeralSdkTaskCache()
    await cache.hydrateFromReducedTask(task('a', TaskState.TASK_STATE_AUTH_REQUIRED, 'r1'), ctx)
    await cache.save(task('b', TaskState.TASK_STATE_WORKING, 'r2'), ctx)
    const r1 = await cache.list({ contextId: 'r1' } as never, ctx)
    expect(r1.tasks.map((t) => t.id)).toEqual(['a'])
    cache.evict('a')
    expect(cache.size).toBe(1)
    cache.clearAll()
    expect(cache.size).toBe(0)
  })

  it('has no filesystem dependency', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('./ephemeralTaskCache.ts', import.meta.url), 'utf8'))
    expect(src).not.toMatch(/from ['"]node:fs|from ['"]fs['"]|writeFile|appendFile/)
  })
})

describe('MainAccountLockRegistry', () => {
  it('allows one holder per platform+account and ignores stale releases', () => {
    const locks = new MainAccountLockRegistry(() => 5)
    const a = locks.tryAcquire('hark', 'acc1', { kind: 'team_task', taskId: 't1', roomId: 'r', botId: 'b' })!
    expect(a).toBeDefined()
    expect(locks.tryAcquire('hark', 'acc1', { kind: 'direct_send', conversationId: 'c' })).toBeUndefined()
    expect(locks.tryAcquire('grok', 'acc1', { kind: 'direct_send', conversationId: 'c' })).toBeDefined()
    expect(locks.holderOf('hark', 'acc1')).toMatchObject({ kind: 'team_task', taskId: 't1' })
    expect(locks.release(a)).toBe(true)
    expect(locks.release(a)).toBe(false)
    const b = locks.tryAcquire('hark', 'acc1', { kind: 'team_task', taskId: 't2', roomId: 'r', botId: 'b' })!
    expect(locks.release(a)).toBe(false)
    expect(locks.isLocked('hark', 'acc1')).toBe(true)
    expect(locks.releaseTask('t2')).toBe(1)
    expect(locks.isLocked('hark', 'acc1')).toBe(false)
    expect(b.acquiredAt).toBe(5)
  })
})

describe('StructuredSettleGate', () => {
  it('fires once after the quiet window and restarts on touch', () => {
    const clock = new FakeClock()
    const fired: number[] = []
    const gate = new StructuredSettleGate(8_000, (q) => fired.push(q), clock)
    gate.touch()
    clock.advance(10_000)
    expect(fired).toEqual([])
    gate.arm()
    clock.advance(6_000)
    gate.touch()
    clock.advance(7_999)
    expect(fired).toEqual([])
    clock.advance(1)
    expect(fired).toEqual([8_000])
    clock.advance(20_000)
    expect(fired).toHaveLength(1)
    gate.arm(45_000)
    gate.cancel()
    clock.advance(60_000)
    expect(fired).toHaveLength(1)
  })
})

describe('buildMemberAgentCard', () => {
  it('produces a valid v1.0 AgentCard advertising the BotArk extension', () => {
    const card = buildMemberAgentCard({ botId: 'bot_1', accountId: 'acc', platform: 'hark', name: 'Hark · Kush' }, { appVersion: '0.27.0' })
    const json = AgentCard.toJSON(card) as Record<string, any>
    expect(json.name).toBe('Hark · Kush')
    expect(json.supportedInterfaces[0]).toMatchObject({ url: 'botark://local/agents/bot_1', protocolVersion: '1.0' })
    expect(json.capabilities.extensions[0]).toMatchObject({ uri: 'https://botark.space/extensions/team-task/v1', required: true })
    expect(AgentCard.fromJSON(json)).toEqual(card)
  })
})
