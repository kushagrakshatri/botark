import { describe, expect, it } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo, TeamRoomState } from '@shared/teamEngine'
import { routeAsyncPeerMessage } from './asyncRouter'
import { buildConductorSystemInstruction, MockConductor } from './conductor'
import { TeamEngine } from './engine'
import { MemoryEventLog } from './eventLog'
import { createInitialTeamRoomState } from './reducer'

const GROK_MEMBER: TeamMemberInfo = {
  botId: 'bot_my2qtin85m0t4uo',
  accountId: 'acc_my2qtin84pcjtws',
  platform: 'grok',
  name: 'Grok Bot',
  agentId: 'agent_d2bed2'
}

const DOT_MEMBER: TeamMemberInfo = {
  botId: 'bot_dot',
  accountId: 'acc_dot',
  platform: 'dot',
  name: 'Dot',
  sessionId: 'dot_room_hearsay'
}

const MUSE_MEMBER: TeamMemberInfo = {
  botId: 'bot_muse',
  accountId: 'acc_muse',
  platform: 'meta-muse',
  name: 'Muse',
  sessionId: 'muse_sess_hearsay'
}

const ROSTER: TeamMemberInfo[] = [GROK_MEMBER, DOT_MEMBER, MUSE_MEMBER]

function makeHearsayWaitingRoom(overrides: Partial<TeamRoomState> = {}): TeamRoomState {
  const base = createInitialTeamRoomState('room_my826s5c7xn90ya')
  return {
    ...base,
    seq: 187,
    epoch: 3,
    phase: 'waiting_user',
    taskId: 'task_my827gjk3k5bcr2m',
    brief: 'Fix LFM3 on-screen names and SHA-256 model upgrade safety on Hearsay',
    wave: 7,
    members: ROSTER.map((m) => ({ ...m })),
    items: [
      {
        id: 'item_my8a32gukdnedtv',
        taskId: 'task_my827gjk3k5bcr2m',
        epoch: 3,
        wave: 7,
        attemptId: 'att_my8a32gujrha810',
        ownerBotId: GROK_MEMBER.botId,
        ownerName: GROK_MEMBER.name,
        ask: 'Open the pull request for `cursor/lfm3-vocab-injection-b73d` (commit `bb7eeeb`) targeting `arch/lfm3-audio-v1` so GitHub CI runs on it.',
        summary: 'Launched Cursor cloud agent',
        status: 'done',
        lifecycle: 'completed',
        claimKey: 'hearsay open prs',
        claimLabel: 'hearsay:open-prs',
        artifactUrls: [],
        startedAt: 1798522878270,
        lastHeartbeatAt: 1798522900166,
        expiresAt: 1798523778270,
        updatedAt: 1798522900166
      }
    ],
    messages: [
      {
        id: 'grok_t695s2973',
        author: 'Grok Bot',
        authorBotId: GROK_MEMBER.botId,
        text:
          'The [names agent](https://cursor.com/agents/bc-cce73ad7-4970-5893-8634-19a5a0d1b73d) is opening the new PR into `arch/lfm3-audio-v1`. ' +
          'The SHA-256 fix is already open as [PR #8](https://github.com/kushagrakshatri/hearsay/pull/8) on `arch/lfm3-audio-v1`.',
        createdAt: 1798522900166,
        epoch: 3,
        attemptId: 'att_my8a32gujrha810',
        lifecycle: 'completed'
      }
    ],
    waitingUserReason:
      'External Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d is running in the background to open the follow-up LFM3 names PR (into arch/lfm3-audio-v1) and wait for GitHub CI.',
    ...overrides
  }
}

describe('routeAsyncPeerMessage (fail-closed relevance router)', () => {
  it('replays Dec 28 21:41->21:44 Hearsay scenario: routes unsolicited Grok update by Cursor agent job ID', () => {
    const room = makeHearsayWaitingRoom()
    const match = routeAsyncPeerMessage([room], {
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_t695s2974',
      text: 'Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d finished and opened PR #9 with green CI.',
      unsolicited: true
    })
    expect(match).toEqual({
      roomId: 'room_my826s5c7xn90ya',
      member: expect.objectContaining({ botId: GROK_MEMBER.botId }),
      matchReason: 'job_id:bc-cce73ad7-4970-5893-8634-19a5a0d1b73d'
    })
  })

  it('routes unsolicited Grok update by branch name even without repeating the Cursor agent ID', () => {
    const room = makeHearsayWaitingRoom()
    const match = routeAsyncPeerMessage([room], {
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_t695s2974',
      text: 'PR #9 from `cursor/lfm3-vocab-injection-b73d` into `arch/lfm3-audio-v1` is now open and all CI checks passed.',
      unsolicited: true
    })
    expect(match?.roomId).toBe('room_my826s5c7xn90ya')
    expect(match?.matchReason).toBe('branch:cursor/lfm3-vocab-injection-b73d')
  })

  it('DROPS private 1:1 Grok DM reply (unsolicited: false) even when it mentions the exact same job ID and branch', () => {
    const room = makeHearsayWaitingRoom()
    const match = routeAsyncPeerMessage([room], {
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_dm_reply_1',
      text: 'Checked bc-cce73ad7-4970-5893-8634-19a5a0d1b73d on cursor/lfm3-vocab-injection-b73d for you in DM.',
      unsolicited: false
    })
    expect(match).toBeNull()
  })

  it('DROPS unrelated unsolicited Grok messages while Hearsay room is waiting_user', () => {
    const room = makeHearsayWaitingRoom()
    for (const noise of [
      'Your morning calendar summary: 3 meetings today.',
      'Flight price alert: SFO to NRT dropped by $120.',
      'PR #8 on an unrelated project is ready for review.'
    ]) {
      const match = routeAsyncPeerMessage([room], {
        platform: 'grok',
        accountId: GROK_MEMBER.accountId,
        agentId: GROK_MEMBER.agentId,
        messageId: `grok_noise_${noise.length}`,
        text: noise,
        unsolicited: true
      })
      expect(match).toBeNull()
    }
  })

  it('DROPS unsolicited Grok messages matching rooms that are done, frozen, or idle', () => {
    for (const [phase, frozen] of [
      ['done', false],
      ['frozen', true],
      ['idle', false]
    ] as const) {
      const room = makeHearsayWaitingRoom({ phase, frozen })
      const match = routeAsyncPeerMessage([room], {
        platform: 'grok',
        accountId: GROK_MEMBER.accountId,
        agentId: GROK_MEMBER.agentId,
        messageId: `grok_closed_${phase}`,
        text: 'Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d finished!',
        unsolicited: true
      })
      expect(match).toBeNull()
    }
  })

  it('DROPS on ambiguous tie across two active rooms with equal correlation score', () => {
    const roomA = makeHearsayWaitingRoom({ roomId: 'room_a' })
    const roomB = makeHearsayWaitingRoom({ roomId: 'room_b' })
    const match = routeAsyncPeerMessage([roomA, roomB], {
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_tie_1',
      text: 'Agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d completed.',
      unsolicited: true
    })
    expect(match).toBeNull()
  })

  it('routes to the strict top-scoring room when two active rooms differ in specificity', () => {
    const roomA = makeHearsayWaitingRoom({ roomId: 'room_a' })
    const roomB = makeHearsayWaitingRoom({
      roomId: 'room_b',
      waitingUserReason: 'Working on arch/lfm3-audio-v1 release notes',
      items: [
        {
          ...makeHearsayWaitingRoom().items[0]!,
          ask: 'Draft notes for `arch/lfm3-audio-v1`',
          claimKey: undefined,
          claimLabel: undefined
        }
      ],
      messages: [
        {
          id: 'grok_other',
          author: 'Grok Bot',
          authorBotId: GROK_MEMBER.botId,
          text: 'Drafting release notes for `arch/lfm3-audio-v1`.',
          createdAt: 1798522900166,
          epoch: 3,
          lifecycle: 'completed'
        }
      ]
    })
    const match = routeAsyncPeerMessage([roomA, roomB], {
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_strict_winner',
      text: 'Agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d opened PR on `arch/lfm3-audio-v1`.',
      unsolicited: true
    })
    expect(match?.roomId).toBe('room_a')
    expect(match?.matchReason).toBe('job_id:bc-cce73ad7-4970-5893-8634-19a5a0d1b73d')
  })

  it('DROPS dedicated-session bot (Dot/Muse) messages on a different sessionId (1:1 DM)', () => {
    const room = makeHearsayWaitingRoom()
    const dotDm = routeAsyncPeerMessage([room], {
      platform: 'dot',
      accountId: DOT_MEMBER.accountId,
      sessionId: 'dot_private_dm_room',
      messageId: 'dot_dm_1',
      text: 'Here is your private DM answer about bc-cce73ad7-4970-5893-8634-19a5a0d1b73d.',
      unsolicited: true
    })
    expect(dotDm).toBeNull()

    const museDm = routeAsyncPeerMessage([room], {
      platform: 'meta-muse',
      accountId: MUSE_MEMBER.accountId,
      sessionId: 'muse_personal_session',
      messageId: 'muse_dm_1',
      text: 'Private Muse note.',
      unsolicited: true
    })
    expect(museDm).toBeNull()
  })

  it('ROUTES dedicated-session bot (Dot/Muse) messages on the room exact sessionId (session_bound)', () => {
    const room = makeHearsayWaitingRoom()
    const dotMatch = routeAsyncPeerMessage([room], {
      platform: 'dot',
      accountId: DOT_MEMBER.accountId,
      sessionId: 'dot_room_hearsay',
      messageId: 'dot_async_1',
      text: 'Delayed Phase-2 file upload complete.',
      unsolicited: true
    })
    expect(dotMatch).toEqual({
      roomId: 'room_my826s5c7xn90ya',
      member: expect.objectContaining({ botId: DOT_MEMBER.botId }),
      matchReason: 'session_bound'
    })

    const museMatch = routeAsyncPeerMessage([room], {
      platform: 'meta-muse',
      accountId: MUSE_MEMBER.accountId,
      sessionId: 'muse_sess_hearsay',
      messageId: 'muse_async_1',
      text: 'Scheduled check completed.',
      unsolicited: true
    })
    expect(museMatch).toEqual({
      roomId: 'room_my826s5c7xn90ya',
      member: expect.objectContaining({ botId: MUSE_MEMBER.botId }),
      matchReason: 'session_bound'
    })
  })
})

describe('TeamEngine.handleAsyncPeerMessage + Conductor auto-wake', () => {
  it('wakes a waiting_user room on unsolicited Grok completion, appends PeerAsyncUpdate, and dispatches Dot without user prompt', async () => {
    const dispatched: TeamExecuteTurnCommand[] = []
    const conductor = new MockConductor([
      // 1. User says "open" -> dispatch Grok
      {
        action: 'dispatch',
        to: [GROK_MEMBER.botId],
        asks: {
          [GROK_MEMBER.botId]: 'Open PR for `cursor/lfm3-vocab-injection-b73d` into `arch/lfm3-audio-v1`.'
        },
        claims: { [GROK_MEMBER.botId]: 'hearsay:open-prs' },
        flag: 'Open names PR'
      },
      // 2. Grok launches Cursor agent and settles -> Conductor pauses in waiting_user
      {
        action: 'ask_user',
        to: [],
        asks: {},
        flag: 'External Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d is running in background.'
      },
      // 3. Unsolicited Grok follow-up arrives -> Conductor wakes automatically and dispatches Dot to review PR #9!
      {
        action: 'dispatch',
        to: [DOT_MEMBER.botId],
        asks: {
          [DOT_MEMBER.botId]: 'Review PR #9 opened by Grok on `arch/lfm3-audio-v1`.'
        },
        flag: 'Review newly opened PR #9'
      }
    ])

    const eventLog = new MemoryEventLog()
    const engine = new TeamEngine({
      eventLog,
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: { reapIntervalMs: 0 }
    })

    const roomId = 'room_hearsay_live'
    await engine.syncRoster(roomId, ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId, text: 'open' })

    const grokCmd = dispatched[0]!
    expect(grokCmd.member.botId).toBe(GROK_MEMBER.botId)

    const paused = await engine.handleAdapterEvent({
      type: 'completed',
      roomId,
      taskId: grokCmd.taskId,
      epoch: grokCmd.epoch,
      attemptId: grokCmd.attemptId,
      botId: GROK_MEMBER.botId,
      botName: GROK_MEMBER.name,
      messageId: 'grok_t695s2973',
      text: 'The [names agent](https://cursor.com/agents/bc-cce73ad7-4970-5893-8634-19a5a0d1b73d) is opening the new PR into `arch/lfm3-audio-v1`.',
      lifecycle: 'completed'
    })
    expect(paused.phase).toBe('waiting_user')
    const progressBefore = paused.progressVersion

    // Unsolicited Grok completion arrives 3 minutes later with NO user prompt
    const matchedRoomId = await engine.handleAsyncPeerMessage({
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_t695s2974',
      text: 'Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d finished: PR #9 into `arch/lfm3-audio-v1` is open and CI passed.',
      unsolicited: true
    })

    expect(matchedRoomId).toBe(roomId)
    const afterWake = engine.getState(roomId)!
    expect(afterWake.phase).toBe('executing')
    expect(afterWake.waitingUserReason).toBeUndefined()
    expect(afterWake.progressVersion).toBeGreaterThan(progressBefore)
    expect(afterWake.messages.some((m) => m.id === 'grok_t695s2974')).toBe(true)

    // Event log recorded PeerAsyncUpdate and Conductor saw triggerEvent.type === 'PeerAsyncUpdate'
    const asyncEvents = eventLog.readAll(roomId).filter((e) => e.type === 'PeerAsyncUpdate')
    expect(asyncEvents).toHaveLength(1)
    expect(conductor.calls[2]!.triggerEvent.type).toBe('PeerAsyncUpdate')
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1]!.member.botId).toBe(DOT_MEMBER.botId)

    // Duplicate messageId is strictly idempotent (never double-posts or double-wakes Conductor)
    const dup = await engine.handleAsyncPeerMessage({
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_t695s2974',
      text: 'Cursor agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d finished: PR #9 into `arch/lfm3-audio-v1` is open and CI passed.',
      unsolicited: true
    })
    expect(dup).toBeNull()
    expect(conductor.calls).toHaveLength(3)
    expect(eventLog.readAll(roomId).filter((e) => e.type === 'PeerAsyncUpdate')).toHaveLength(1)

    engine.dispose()
  })

  it('ignores async updates arriving while the bot already has an in-flight attempt in any active room', async () => {
    const conductor = new MockConductor([
      {
        action: 'dispatch',
        to: [GROK_MEMBER.botId],
        asks: { [GROK_MEMBER.botId]: 'Watch bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' },
        flag: 'Dispatch Grok'
      }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })

    const roomId = 'room_inflight_guard'
    await engine.syncRoster(roomId, ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId, text: 'Start agent bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' })

    // Grok is still in-flight! Async update must be ignored to prevent double-posting with PeerCompleted.
    const res = await engine.handleAsyncPeerMessage({
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_midflight_1',
      text: 'Update on bc-cce73ad7-4970-5893-8634-19a5a0d1b73d',
      unsolicited: true
    })
    expect(res).toBeNull()
    expect(engine.getState(roomId)!.messages.some((m) => m.id === 'grok_midflight_1')).toBe(false)
    engine.dispose()
  })

  it('ignores async updates for frozen or done rooms', async () => {
    const dispatched: TeamExecuteTurnCommand[] = []
    const conductor = new MockConductor([
      {
        action: 'dispatch',
        to: [GROK_MEMBER.botId],
        asks: { [GROK_MEMBER.botId]: 'Run bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' },
        flag: 'Go'
      },
      { action: 'ask_user', to: [], asks: {}, flag: 'Waiting' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: { async dispatchTurn(cmd) { dispatched.push(cmd) } },
      config: { reapIntervalMs: 0 }
    })

    const roomId = 'room_frozen_done'
    await engine.syncRoster(roomId, ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId, text: 'Check bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' })
    const cmd = dispatched[0]!
    await engine.handleAdapterEvent({
      type: 'completed',
      roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: GROK_MEMBER.botId,
      botName: GROK_MEMBER.name,
      messageId: 'grok_done_1',
      text: 'Launched bc-cce73ad7-4970-5893-8634-19a5a0d1b73d.',
      lifecycle: 'completed'
    })

    // Freeze room -> async update ignored
    await engine.handleIntent({ type: 'freeze_room', roomId, reason: 'Stop' })
    const whileFrozen = await engine.handleAsyncPeerMessage({
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_after_freeze',
      text: 'bc-cce73ad7-4970-5893-8634-19a5a0d1b73d finished!',
      unsolicited: true
    })
    expect(whileFrozen).toBeNull()

    // Mark done in another room -> async update ignored
    const roomDone = 'room_marked_done'
    conductor.enqueue(
      {
        action: 'dispatch',
        to: [GROK_MEMBER.botId],
        asks: { [GROK_MEMBER.botId]: 'Run bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' },
        flag: 'Go'
      },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    )
    await engine.syncRoster(roomDone, ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: roomDone, text: 'Run bc-cce73ad7-4970-5893-8634-19a5a0d1b73d' })
    const cmd2 = dispatched[1]!
    await engine.handleAdapterEvent({
      type: 'completed',
      roomId: roomDone,
      taskId: cmd2.taskId,
      epoch: cmd2.epoch,
      attemptId: cmd2.attemptId,
      botId: GROK_MEMBER.botId,
      botName: GROK_MEMBER.name,
      messageId: 'grok_done_2',
      text: 'Done with bc-cce73ad7-4970-5893-8634-19a5a0d1b73d.',
      lifecycle: 'completed'
    })
    expect(engine.getState(roomDone)!.phase).toBe('done')

    const whileDone = await engine.handleAsyncPeerMessage({
      platform: 'grok',
      accountId: GROK_MEMBER.accountId,
      agentId: GROK_MEMBER.agentId,
      messageId: 'grok_after_done',
      text: 'Follow-up on bc-cce73ad7-4970-5893-8634-19a5a0d1b73d',
      unsolicited: true
    })
    expect(whileDone).toBeNull()

    engine.dispose()
  })

  it('includes PeerAsyncUpdate guidance in conductor system instruction', () => {
    const sys = buildConductorSystemInstruction(ROSTER)
    expect(sys).toContain('PeerAsyncUpdate')
  })
})
