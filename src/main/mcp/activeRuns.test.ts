import { describe, expect, it } from 'vitest'
import type { DispatchAgentTarget } from '@shared/dispatchMcp'
import { toWellFormedText } from '@shared/transcriptExport'
import {
  ACTIVE_RUN_STUCK_THRESHOLD_MS,
  ACTIVE_RUN_SUMMARY_MAX_CHARS,
  ACTIVE_RUNS_MAX_ENTRIES,
  ActiveRunsRegistry,
  isRoomVisibleToScope,
  isRunInScope,
  sanitizeActiveRunSummary
} from './activeRuns'

const SCOPE_A: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-a' }]
const SCOPE_AB: DispatchAgentTarget[] = [
  { accountId: 'acc-1', agentId: 'agent-a' },
  { accountId: 'acc-1', agentId: 'agent-b' }
]

function botRun(runId: string, overrides: Partial<Parameters<ActiveRunsRegistry['upsert']>[0]> = {}) {
  return {
    runId,
    kind: 'bot' as const,
    botId: 'bot-1',
    botName: 'Research Bot',
    platformId: 'grok',
    accountId: 'acc-1',
    agentId: 'agent-a',
    phase: 'connecting' as const,
    ...overrides
  }
}

describe('ActiveRunsRegistry', () => {
  it('tracks lifecycle transitions, preserves startedAt, and cleans up on end', () => {
    let now = 1_000
    const registry = new ActiveRunsRegistry({ now: () => now })

    const created = registry.upsert(botRun('bot:1', { phase: 'queued' }))
    expect(created).toMatchObject({
      runId: 'bot:1',
      kind: 'bot',
      phase: 'queued',
      startedAt: 1_000,
      lastActivityAt: 1_000,
      elapsedMs: 0,
      idleMs: 0,
      stuck: false,
      lastSummary: 'Queued'
    })

    now = 2_500
    const streaming = registry.update('bot:1', { phase: 'streaming', lastSummary: 'Streaming reply' })
    expect(streaming).toMatchObject({
      phase: 'streaming',
      startedAt: 1_000,
      lastActivityAt: 2_500,
      elapsedMs: 1_500,
      lastSummary: 'Streaming reply'
    })

    now = 4_000
    const waiting = registry.upsert(botRun('bot:1', { phase: 'waiting_tool', lastSummary: 'Tool: search' }))
    expect(waiting).toMatchObject({ phase: 'waiting_tool', startedAt: 1_000, lastActivityAt: 4_000, lastSummary: 'Tool: search' })

    expect(registry.size).toBe(1)
    expect(registry.end('bot:1')).toBe(true)
    expect(registry.end('bot:1')).toBe(false)
    expect(registry.get('bot:1')).toBeUndefined()
    expect(registry.list()).toEqual([])
    expect(registry.size).toBe(0)
  })

  it('never exposes internal scope/session identifiers on public views', () => {
    const registry = new ActiveRunsRegistry({ now: () => 10 })
    const view = registry.upsert(botRun('bot:1', { sessionId: 'sess-secret', phase: 'streaming' }))
    expect(view).toBeDefined()
    expect(Object.keys(view!).sort()).toEqual([
      'botId',
      'botName',
      'elapsedMs',
      'idleMs',
      'kind',
      'lastActivityAt',
      'lastSummary',
      'phase',
      'platformId',
      'runId',
      'startedAt',
      'stuck'
    ])
    expect(JSON.stringify(registry.list())).not.toContain('sess-secret')
    expect(JSON.stringify(registry.list())).not.toContain('acc-1')
    expect(registry.getRecord('bot:1')?.sessionId).toBe('sess-secret')
  })

  it('flags stuck strictly past the threshold using an injected clock', () => {
    let now = 100_000
    const registry = new ActiveRunsRegistry({ now: () => now })
    expect(registry.thresholdMs).toBe(ACTIVE_RUN_STUCK_THRESHOLD_MS)
    registry.upsert(botRun('bot:1', { phase: 'streaming' }))

    now += ACTIVE_RUN_STUCK_THRESHOLD_MS
    expect(registry.get('bot:1')?.stuck).toBe(false)
    expect(registry.get('bot:1')?.idleMs).toBe(ACTIVE_RUN_STUCK_THRESHOLD_MS)

    now += 1
    expect(registry.get('bot:1')?.stuck).toBe(true)
    expect(registry.get('bot:1')?.elapsedMs).toBe(ACTIVE_RUN_STUCK_THRESHOLD_MS + 1)

    // Fresh activity clears the stuck flag without resetting startedAt.
    registry.update('bot:1', { phase: 'streaming' })
    const refreshed = registry.get('bot:1')
    expect(refreshed?.stuck).toBe(false)
    expect(refreshed?.startedAt).toBe(100_000)
    expect(refreshed?.idleMs).toBe(0)
  })

  it('caps entries and evicts the oldest-started run first', () => {
    let now = 0
    const registry = new ActiveRunsRegistry({ maxEntries: 3, now: () => now })
    now = 10
    registry.upsert(botRun('run-1'))
    now = 20
    registry.upsert(botRun('run-2'))
    now = 30
    registry.upsert(botRun('run-3'))
    now = 40
    registry.upsert(botRun('run-4'))

    expect(registry.size).toBe(3)
    expect(registry.list().map((run) => run.runId)).toEqual(['run-2', 'run-3', 'run-4'])
    // Ending an evicted run is a harmless no-op.
    expect(registry.end('run-1')).toBe(false)
    expect(ACTIVE_RUNS_MAX_ENTRIES).toBe(256)
  })

  it('purges only the owning renderer WebContents runs on reload/crash', () => {
    const registry = new ActiveRunsRegistry({ now: () => 5 })
    registry.upsert(botRun('bot:1'), { source: 'renderer', ownerWebContentsId: 7 })
    registry.upsert(botRun('room:1', { kind: 'room', roomId: 'room-1' }), { source: 'renderer', ownerWebContentsId: 7 })
    registry.upsert(botRun('bot:2'), { source: 'renderer', ownerWebContentsId: 9 })
    registry.upsert(botRun('dispatch:task-1'), { source: 'main' })

    expect(registry.clearOwner(7)).toBe(2)
    expect(registry.list().map((run) => run.runId).sort()).toEqual(['bot:2', 'dispatch:task-1'])
    registry.clear()
    expect(registry.size).toBe(0)
  })

  it('sanitizes and redacts lastSummary and falls back to a phase label', () => {
    expect(sanitizeActiveRunSummary(undefined, 'waiting_approval')).toBe('Waiting for approval')
    expect(sanitizeActiveRunSummary('   ', 'retrying')).toBe('Retrying')
    const redacted = sanitizeActiveRunSummary('Tool: api_key=sk-live-abcdef123456\u202e\u0007', 'waiting_tool')
    expect(redacted).not.toContain('sk-live-abcdef123456')
    expect(redacted).not.toContain('\u202e')
    expect(redacted).not.toContain('\u0007')
    expect(redacted).toContain('[REDACTED]')
    expect(sanitizeActiveRunSummary('x'.repeat(500), 'streaming').length).toBeLessThanOrEqual(ACTIVE_RUN_SUMMARY_MAX_CHARS + 1)
  })

  it('never splits a surrogate pair when truncating run labels or summaries', () => {
    const registry = new ActiveRunsRegistry({ now: () => 1 })
    const view = registry.upsert(
      botRun('bot:emoji', { botName: `${'n'.repeat(119)}😀`, lastSummary: `${'s'.repeat(119)}😀` })
    )
    expect(toWellFormedText(view!.botName)).toBe(view!.botName)
    expect(view?.botName.endsWith('\uFFFD')).toBe(true)
    expect(toWellFormedText(view!.lastSummary)).toBe(view!.lastSummary)
    expect(view?.lastSummary.endsWith('\uFFFD…')).toBe(true)
    const serialized = JSON.stringify(view)
    expect(toWellFormedText(serialized)).toBe(serialized)
  })

  it('rejects malformed upserts without throwing', () => {
    const registry = new ActiveRunsRegistry({ now: () => 1 })
    expect(registry.upsert(botRun(''))).toBeUndefined()
    expect(registry.upsert(botRun('x'.repeat(200)))).toBeUndefined()
    expect(registry.upsert({ ...botRun('ok'), kind: 'bogus' as 'bot' })).toBeUndefined()
    expect(registry.upsert({ ...botRun('ok'), phase: 'bogus' as 'queued' })).toBeUndefined()
    expect(registry.size).toBe(0)
  })
})

describe('dispatch scope derivation rules (#219 Phase 3)', () => {
  const roomA = { roomId: 'room-a', members: [{ accountId: 'acc-1', agentId: 'agent-a' }] }
  const roomAB = {
    roomId: 'room-ab',
    members: [
      { accountId: 'acc-1', agentId: 'agent-a' },
      { accountId: 'acc-1', agentId: 'agent-b' }
    ]
  }
  const roomMixedPlatform = {
    roomId: 'room-mixed',
    members: [
      { accountId: 'acc-1', agentId: 'agent-a' },
      { accountId: 'muse-acc', platform: 'meta-muse' }
    ]
  }
  const roomNoAgent = { roomId: 'room-noagent', members: [{ accountId: 'acc-1' }] }
  const roomEmpty = { roomId: 'room-empty', members: [] }

  it('exposes a room only when every member bot is inside the token scope', () => {
    expect(isRoomVisibleToScope(roomA, SCOPE_A)).toBe(true)
    expect(isRoomVisibleToScope(roomAB, SCOPE_A)).toBe(false)
    expect(isRoomVisibleToScope(roomAB, SCOPE_AB)).toBe(true)
  })

  it('hides rooms with non-allowlisted platforms, unpinned agents, or zero members', () => {
    expect(isRoomVisibleToScope(roomMixedPlatform, SCOPE_AB)).toBe(false)
    expect(isRoomVisibleToScope(roomNoAgent, SCOPE_A)).toBe(false)
    expect(isRoomVisibleToScope(roomEmpty, SCOPE_AB)).toBe(false)
    expect(isRoomVisibleToScope(roomA, [])).toBe(false)
    expect(isRoomVisibleToScope(undefined, SCOPE_AB)).toBe(false)
  })

  it('scopes bot runs by exact (accountId, agentId) and room runs by full room visibility', () => {
    const lookup = (roomId: string) => ({ 'room-a': roomA, 'room-ab': roomAB })[roomId]
    const runA = { kind: 'bot' as const, accountId: 'acc-1', agentId: 'agent-a' }
    const runB = { kind: 'bot' as const, accountId: 'acc-1', agentId: 'agent-b' }
    const runNoAgent = { kind: 'bot' as const, accountId: 'acc-1' }
    const roomRunA = { kind: 'room' as const, roomId: 'room-a', accountId: 'acc-1', agentId: 'agent-a' }
    const roomRunAB = { kind: 'room' as const, roomId: 'room-ab', accountId: 'acc-1', agentId: 'agent-a' }
    const roomRunMissing = { kind: 'room' as const, roomId: 'room-gone', accountId: 'acc-1', agentId: 'agent-a' }

    expect(isRunInScope(runA, SCOPE_A, lookup)).toBe(true)
    expect(isRunInScope(runB, SCOPE_A, lookup)).toBe(false)
    expect(isRunInScope(runNoAgent, SCOPE_A, lookup)).toBe(false)
    expect(isRunInScope(roomRunA, SCOPE_A, lookup)).toBe(true)
    // Speaker is bot A, but the room also contains unauthorized bot B -> out of scope.
    expect(isRunInScope(roomRunAB, SCOPE_A, lookup)).toBe(false)
    expect(isRunInScope(roomRunAB, SCOPE_AB, lookup)).toBe(true)
    // Fail closed when the room cannot be resolved or no lookup is available.
    expect(isRunInScope(roomRunMissing, SCOPE_AB, lookup)).toBe(false)
    expect(isRunInScope(roomRunA, SCOPE_AB)).toBe(false)
  })
})
