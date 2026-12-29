import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MobileSyncedRoom } from '@shared/mobileSync'
import { MAX_MOBILE_WIDGET_HTML_CHARS } from '@shared/mobileWidgets'
import type { TeamExecuteTurnCommand, TeamMemberInfo, TeamRoomState } from '@shared/teamEngine'
import { MockConductor } from './conductor'
import { TeamEngine } from './engine'
import { JsonlEventLog, MemoryEventLog } from './eventLog'
import { overlayTeamStateOnMobileRoom, projectTeamStateToMobileBoard } from './projection'
import {
  acknowledgeDesktopExecuteTurn,
  createDesktopTransport
} from './teamIpc'
import { KeyedThrottler } from './throttle'
import { dispatchMobileCommand, handleMobileSendRoomMessage } from '../mobileSync/mobileSyncIpc'

const ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
]

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-hb-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Item 5: Heartbeat coalescing & KeyedThrottler', () => {
  it('coalesces 200 streaming heartbeats into at most 1 persisted PeerHeartbeat per 10s while keeping lastHeartbeatAt fresh in memory', async () => {
    let clock = 100_000
    const dispatched: TeamExecuteTurnCommand[] = []
    const dir = makeTempDir()
    const log = new JsonlEventLog(dir)
    const appendSpy = vi.spyOn(log, 'append')
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Stream long answer' }, flag: 'Go' }
    ])
    const engine = new TeamEngine({
      eventLog: log,
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: {
        now: () => clock,
        reapIntervalMs: 0,
        heartbeatPersistIntervalMs: 10_000
      }
    })

    await engine.syncRoster('room_hb', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_hb', text: 'Write essay' })
    const cmd = dispatched[0]!
    const appendsBefore = appendSpy.mock.calls.length

    // 200 streaming tokens over 4 seconds (every 20ms)
    for (let i = 0; i < 200; i++) {
      clock += 20
      await engine.handleAdapterEvent({
        type: 'heartbeat',
        roomId: 'room_hb',
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: 'grok'
      })
    }

    const heartbeatAppendsAfterBurst = appendSpy.mock.calls
      .slice(appendsBefore)
      .filter(([, evt]) => evt.type === 'PeerHeartbeat')
    expect(heartbeatAppendsAfterBurst.length).toBeLessThanOrEqual(1)
    expect(engine.getState('room_hb')?.items[0]?.lastHeartbeatAt).toBe(clock)

    // After 10s elapses, next heartbeat persists one more time
    clock += 10_000
    await engine.handleAdapterEvent({
      type: 'heartbeat',
      roomId: 'room_hb',
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: 'grok'
    })
    const heartbeatAppendsAfter10s = appendSpy.mock.calls
      .slice(appendsBefore)
      .filter(([, evt]) => evt.type === 'PeerHeartbeat')
    expect(heartbeatAppendsAfter10s.length).toBe(2)

    engine.dispose()
  })

  it('throttles rapid state emits with leading + trailing delivery of latest value', async () => {
    vi.useFakeTimers()
    try {
      const emitted: number[] = []
      const throttler = new KeyedThrottler<number>(250, (_key, val) => emitted.push(val))
      throttler.push('r1', 1)
      throttler.push('r1', 2)
      throttler.push('r1', 3)
      throttler.push('r1', 4)
      expect(emitted).toEqual([1])

      vi.advanceTimersByTime(250)
      expect(emitted).toEqual([1, 4])
      throttler.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Item 10 & Item 14: Mobile double-fire fix & deleted room rejection', () => {
  it('handles stopRoom, markRoomGoalDone, and continueRoomGoal ONCE in TeamEngine without forwarding to renderer', async () => {
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Work' }, flag: 'Start' },
      { action: 'dispatch', to: ['hark'], asks: { hark: 'Continue' }, flag: 'Continue' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_mob', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_mob', text: 'Go' })

    const forwarded: unknown[] = []
    const handleSpy = vi.spyOn(engine, 'handleIntent')

    dispatchMobileCommand({ kind: 'continueRoomGoal', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    dispatchMobileCommand({ kind: 'markRoomGoalDone', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    dispatchMobileCommand({ kind: 'stopRoom', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )

    expect(forwarded).toHaveLength(0)
    expect(handleSpy).toHaveBeenCalledTimes(3)

    // Non-team room (unknown to TeamEngine) MUST still forward to renderer
    dispatchMobileCommand({ kind: 'stopRoom', roomId: 'regular_room' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    expect(forwarded).toEqual([{ kind: 'stopRoom', roomId: 'regular_room' }])

    engine.dispose()
  })

  it('clears and deletes engine log/state and rejects mobile messages to deleted rooms with 404', async () => {
    const dir = makeTempDir()
    const log = new JsonlEventLog(dir)
    const deletedIds: string[] = []
    const engine = new TeamEngine({
      eventLog: log,
      conductor: new MockConductor([
        { action: 'dispatch', to: ['grok'], asks: { grok: 'Go' }, flag: 'Start' }
      ]),
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    engine.onRoomDeleted((id) => deletedIds.push(id))

    await engine.syncRoster('room_del', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_del', text: 'Hello' })
    expect(log.readAll('room_del').length).toBeGreaterThan(0)

    // clear_room clears log & messages while keeping roster
    const cleared = await engine.handleIntent({ type: 'clear_room', roomId: 'room_del' })
    expect(cleared.messages).toHaveLength(0)
    expect(cleared.members).toHaveLength(2)
    expect(log.readAll('room_del')).toHaveLength(0)

    // delete_room clears log, removes state, fires observer, and rejects mobile sends with 404
    await engine.handleIntent({ type: 'delete_room', roomId: 'room_del' })
    expect(engine.getState('room_del')).toBeNull()
    expect(engine.isRoomDeleted('room_del')).toBe(true)
    expect(deletedIds).toEqual(['room_del'])
    expect(log.readAll('room_del')).toHaveLength(0)

    const forwardSpy = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }))
    const res = await handleMobileSendRoomMessage(
      { roomId: 'room_del', text: 'Are you there?', clientMessageId: 'mob_1' },
      engine,
      forwardSpy
    )
    expect(res).toEqual({ ok: false, status: 404, message: 'Room has been deleted' })
    expect(forwardSpy).not.toHaveBeenCalled()

    engine.dispose()
  })
})

describe('Item 13 & Item 4: Desktop transport ack, availability, and renderer unavailable reaping', () => {
  it('refuses dispatchTurn when renderer bridge is unmounted and succeeds only on ack', async () => {
    const unmounted = createDesktopTransport({
      isMounted: () => false,
      send: () => true
    })
    const res1 = await unmounted.dispatchTurn({
      roomId: 'r1',
      taskId: 't1',
      epoch: 1,
      wave: 1,
      attemptId: 'att_unmounted',
      member: ROSTER[0]!,
      prompt: 'hi'
    })
    expect(res1?.accepted).toBe(false)

    // Mounted transport awaits renderer ack
    const mounted = createDesktopTransport({
      isMounted: () => true,
      ackTimeoutMs: 500,
      send: (_ch, payload) => {
        const cmd = payload as TeamExecuteTurnCommand
        queueMicrotask(() => {
          acknowledgeDesktopExecuteTurn(cmd.attemptId, { accepted: true })
        })
        return true
      }
    })
    const res2 = await mounted.dispatchTurn({
      roomId: 'r1',
      taskId: 't1',
      epoch: 1,
      wave: 1,
      attemptId: 'att_acked',
      member: ROSTER[0]!,
      prompt: 'hi'
    })
    expect(res2).toEqual({ accepted: true })

    // isMemberAvailable checks member.available flag
    expect(mounted.isMemberAvailable?.({ ...ROSTER[0]!, available: false })).toBe(false)
    expect(mounted.isMemberAvailable?.({ ...ROSTER[0]!, available: true })).toBe(true)
  })

  it('reaps orphaned live attempts immediately on handleRendererUnavailable to visible stuck state', async () => {
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor: new MockConductor([
        { action: 'dispatch', to: ['grok'], asks: { grok: 'Check' }, flag: 'Start' }
      ]),
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_reload', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_reload', text: 'Start' })
    expect(engine.getState('room_reload')?.items[0]?.status).toBe('running')

    await engine.handleRendererUnavailable()
    const afterReload = engine.getState('room_reload')!
    expect(afterReload.items[0]?.status).toBe('stuck')
    expect(afterReload.items[0]?.timedOut).toBe(true)
    expect(afterReload.items[0]?.error).toContain('renderer reload')
    engine.dispose()
  })
})

describe('Team v3 mobile projection parity & rich message preservation', () => {
  function makeBaseMobileRoom(id = 'room_proj'): MobileSyncedRoom {
    return {
      id,
      title: 'Team Room',
      mode: 'team',
      goal: '',
      isFinal: false,
      running: false,
      turnLimit: 8,
      taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
      members: [],
      tasks: [],
      messages: [],
      updatedAtMs: 100
    }
  }

  function makeBaseTeamState(overrides: Partial<TeamRoomState> = {}): TeamRoomState {
    return {
      roomId: 'room_proj',
      seq: 5,
      epoch: 1,
      frozen: false,
      phase: 'executing',
      taskId: 'task_1',
      brief: 'Ship v3 parity',
      wave: 2,
      waveDispatchCount: 1,
      members: ROSTER,
      items: [],
      leases: [],
      messages: [],
      staleNotes: [],
      decisions: [],
      openQuestions: [],
      artifacts: [],
      progressVersion: 1,
      recentTurns: [],
      completedAttemptIds: [],
      knownAttemptIds: [],
      updatedAt: 2_000,
      ...overrides
    }
  }

  it('preserves media, richWidgets, widgets, and tools (including widget-only empty-text messages) and sanitizes unsafe links/oversized HTML', () => {
    const oversizedHtml = `<div>${'X'.repeat(MAX_MOBILE_WIDGET_HTML_CHARS + 5_000)}</div>`
    const state = makeBaseTeamState({
      messages: [
        {
          id: 'm_rich',
          author: 'Grok',
          authorBotId: 'grok',
          text: '',
          createdAt: 1_500,
          media: [
            { kind: 'image', path: 'data:image/png;base64,iVBORw0KGgo=', name: 'chart.png', mimeType: 'image/png' },
            { kind: 'file', path: 'javascript:alert(1)', name: 'xss.js' },
            { kind: 'file', path: 'data:text/html;base64,PHNjcmlwdD4=', name: 'bad.html' }
          ],
          richWidgets: [
            { kind: 'html', widgetId: 'w_html', html: oversizedHtml },
            {
              kind: 'text_with_button',
              widgetId: 'w_btn',
              text: 'Choose action',
              buttons: [
                { label: 'Safe', url: 'https://example.com/ok?token=secret&keep=1' },
                { label: 'Unsafe', url: 'javascript:alert(1)' }
              ]
            },
            { kind: 'unknown_future_widget', widgetId: 'w_unknown', payload: { nested: true } }
          ],
          widgets: [
            {
              kind: 'option',
              widgetId: 'opt_1',
              options: ['Option A', 'Option B'],
              buttonStyle: 'dotted_lines',
              baseVersion: 1
            }
          ],
          tools: [
            { id: 't1', name: 'web_search', status: 'completed', summary: 'Found 3 docs' },
            { id: 't2', name: 'browser', status: 'in_progress' }
          ]
        }
      ]
    })

    const projected = overlayTeamStateOnMobileRoom(makeBaseMobileRoom(), state)
    expect(projected.messages).toHaveLength(1)
    const msg = projected.messages[0]!
    expect(msg.text).toBe('')
    expect(msg.media).toEqual([
      { kind: 'image', path: 'data:image/png;base64,iVBORw0KGgo=', name: 'chart.png', mimeType: 'image/png' }
    ])
    expect(msg.richWidgets).toHaveLength(2)
    const htmlWidget = msg.richWidgets![0]!
    expect(htmlWidget.kind).toBe('html')
    if (htmlWidget.kind === 'html') {
      expect(htmlWidget.html.length).toBe(MAX_MOBILE_WIDGET_HTML_CHARS)
    }
    const btnWidget = msg.richWidgets![1]!
    expect(btnWidget.kind).toBe('text_with_button')
    if (btnWidget.kind === 'text_with_button') {
      expect(btnWidget.buttons[0]?.url).toBe('https://example.com/ok?keep=1')
      expect(btnWidget.buttons[1]?.url).toBeUndefined()
    }
    expect(msg.widgets).toHaveLength(1)
    expect(msg.widgets![0]?.options).toEqual(['Option A', 'Option B'])
    expect(msg.tools).toEqual([
      { id: 't1', name: 'web_search', status: 'completed', summary: 'Found 3 docs' },
      { id: 't2', name: 'browser', status: 'running' }
    ])
  })

  it('projects waiting_user, frozen, idle, pendingApproval, stuck, no_output, and conductor metadata accurately', () => {
    const waitingState = makeBaseTeamState({
      phase: 'waiting_user',
      waitingUserReason: 'External CI job running',
      waitingUserOptions: ['Check CI', 'Wait'],
      pendingApproval: {
        id: 'appr_1',
        taskId: 'task_1',
        epoch: 1,
        ownerBotId: 'grok',
        ownerName: 'Grok',
        summary: 'Deploy to staging?',
        actionLabel: 'Deploy Now',
        options: ['Staging', 'Canary'],
        createdAt: 1_800
      },
      lastDecision: {
        at: 1_900,
        decision: { action: 'ask_user', to: [], asks: {}, flag: 'Awaiting deploy confirmation' },
        provider: 'gemini-api',
        fallbackUsed: true
      },
      items: [
        {
          id: 'item_stuck',
          taskId: 'task_1',
          epoch: 1,
          wave: 1,
          attemptId: 'att_1',
          ownerBotId: 'grok',
          ownerName: 'Grok',
          summary: 'Run migration',
          status: 'stuck',
          lifecycle: 'unknown',
          artifactUrls: [],
          startedAt: 1_000,
          lastHeartbeatAt: 1_100,
          expiresAt: 1_500,
          updatedAt: 1_600
        },
        {
          id: 'item_no_out',
          taskId: 'task_1',
          epoch: 1,
          wave: 1,
          attemptId: 'att_2',
          ownerBotId: 'hark',
          ownerName: 'Hark',
          summary: 'Inspect logs',
          status: 'no_output',
          lifecycle: 'completed',
          artifactUrls: [],
          startedAt: 1_000,
          lastHeartbeatAt: 1_200,
          expiresAt: 1_500,
          updatedAt: 1_700
        }
      ]
    })

    const waitingBoard = projectTeamStateToMobileBoard(waitingState)!
    expect(waitingBoard.phase).toBe('waiting_user')
    expect(waitingBoard.waitingUserReason).toBe('External CI job running')
    expect(waitingBoard.waitingUserOptions).toEqual(['Check CI', 'Wait'])
    expect(waitingBoard.pendingApproval).toEqual({
      id: 'appr_1',
      ownerBotId: 'grok',
      ownerName: 'Grok',
      summary: 'Deploy to staging?',
      actionLabel: 'Deploy Now',
      options: ['Staging', 'Canary'],
      createdAt: 1_800
    })
    expect(waitingBoard.conductorFlag).toBe('Awaiting deploy confirmation')
    expect(waitingBoard.conductorFallback).toBe(true)
    expect(waitingBoard.checkpoint?.kind).toBe('needs_user')
    expect(waitingBoard.items.map((i) => i.status)).toEqual(['stuck', 'no_output'])

    const frozenBoard = projectTeamStateToMobileBoard(
      makeBaseTeamState({ phase: 'executing', frozen: true, frozenReason: 'Paused by user' })
    )!
    expect(frozenBoard.phase).toBe('frozen')
    expect(frozenBoard.frozen).toBe(true)
    expect(frozenBoard.checkpoint?.kind).toBe('checkpoint')
    expect(frozenBoard.checkpoint?.reasons).toEqual(['Paused by user'])

    const idleBoard = projectTeamStateToMobileBoard(makeBaseTeamState({ phase: 'idle' }))!
    expect(idleBoard.phase).toBe('idle')
  })

  it('projects conductor ask_user options into MobileSyncedRoomBoard.waitingUserOptions end-to-end', async () => {
    const dispatched: TeamExecuteTurnCommand[] = []
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Check PRs' }, flag: 'Start' },
      {
        action: 'ask_user',
        to: [],
        asks: {},
        options: ['Merge both', 'Keep open'],
        flag: 'PR #8 and PR #9 are green. Ready to merge them or keep them open?'
      }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_proj', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_proj', text: 'Check PRs' })
    const cmd = dispatched[0]!
    const state = await engine.handleAdapterEvent({
      type: 'completed',
      roomId: 'room_proj',
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: 'grok',
      botName: 'Grok',
      messageId: 'm_done',
      text: 'Both PRs green',
      lifecycle: 'completed'
    })

    const projected = overlayTeamStateOnMobileRoom(makeBaseMobileRoom('room_proj'), state)
    expect(projected.board?.phase).toBe('waiting_user')
    expect(projected.board?.waitingUserOptions).toEqual(['Merge both', 'Keep open'])
    expect(projected.running).toBe(false)
    engine.dispose()
  })

  it('computes authoritative taskCounts from engineState.items and overwrites stale renderer counts', () => {
    const makeItem = (idx: number, status: TeamRoomState['items'][number]['status']) => ({
      id: `item_${idx}`,
      taskId: 'task_1',
      epoch: 1,
      wave: 11,
      attemptId: `att_${idx}`,
      ownerBotId: idx % 2 === 0 ? 'grok' : 'hark',
      ownerName: idx % 2 === 0 ? 'Grok' : 'Hark',
      summary: `Step ${idx}`,
      status,
      lifecycle: 'completed' as const,
      artifactUrls: [],
      startedAt: 1_000,
      lastHeartbeatAt: 1_100,
      expiresAt: 1_500,
      updatedAt: 1_600
    })

    const waitingItems = [
      ...Array.from({ length: 18 }, (_, i) => makeItem(i, 'done')),
      makeItem(18, 'stuck'),
      makeItem(19, 'stuck'),
      makeItem(20, 'failed')
    ]
    const staleRoom: MobileSyncedRoom = {
      ...makeBaseMobileRoom('room_counts'),
      taskCounts: { open: 3, working: 3, done: 18, failed: 0, total: 21 }
    }
    const waitingState = makeBaseTeamState({
      roomId: 'room_counts',
      phase: 'waiting_user',
      wave: 11,
      waitingUserReason: 'Ready to merge?',
      items: waitingItems
    })

    const projected = overlayTeamStateOnMobileRoom(staleRoom, waitingState)
    expect(projected.running).toBe(false)
    expect(projected.taskCounts).toEqual({
      open: 0,
      working: 0,
      done: 18,
      failed: 3,
      total: 21
    })

    // In-flight mix: running + background + pending count as open; running + background count as working; skipped/no_output/failed/stuck never count as open
    const mixedState = makeBaseTeamState({
      roomId: 'room_counts',
      phase: 'executing',
      items: [
        makeItem(1, 'running'),
        makeItem(2, 'background'),
        makeItem(3, 'pending'),
        makeItem(4, 'done'),
        makeItem(5, 'done'),
        makeItem(6, 'skipped'),
        makeItem(7, 'no_output')
      ]
    })
    const projectedMixed = overlayTeamStateOnMobileRoom(staleRoom, mixedState)
    expect(projectedMixed.taskCounts).toEqual({
      open: 3,
      working: 2,
      done: 2,
      failed: 1,
      total: 7
    })
  })
})
