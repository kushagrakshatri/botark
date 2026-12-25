import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { adapterRegistry } from '@adapters/registry'
import {
  AdapterError,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAdapter,
  type SendReceipt
} from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import {
  advanceRoomMemory,
  electTaskLead,
  parseLeadNomination,
  turnPrompt,
  type CollabRoom,
  type RoomMember
} from './model'
import { RoomGoalStrip } from './RoomGoalStrip'
import {
  appendSpontaneousBotMessage,
  setRoomTaskLead,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeRoster(): RoomMember[] {
  return [
    { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 },
    { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
    { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', cursor: 0 },
    { botId: 'bot_hermes', accountId: 'acc_hermes', platform: 'hermes', name: 'Hermes', cursor: 0 }
  ]
}

interface TeamHarnessOptions {
  roster?: RoomMember[]
  limit?: number
  leadHistory?: string[]
  statuses?: Record<string, ConnectionStatus>
  handler: (
    member: RoomMember,
    message: OutgoingMessage
  ) => Promise<string | { text: string; sessionId?: string }>
}

function setupTeamRoom(opts: TeamHarnessOptions) {
  const roster = opts.roster ?? makeRoster()
  const statuses = opts.statuses ?? {}
  const room: CollabRoom = {
    id: 'room_team',
    title: 'Parallel Architecture',
    brief: '',
    members: roster,
    mode: 'team',
    limit: opts.limit ?? 8,
    messages: [],
    ...(opts.leadHistory ? { leadHistory: opts.leadHistory } : {})
  }
  useRooms.setState({
    rooms: [room],
    speakers: {},
    activeSpeakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    roundLimitPauses: {},
    slackDestinations: {}
  })
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = roster.map((m) => {
    const status = statuses[m.accountId] ?? 'online'
    accounts[m.accountId] = {
      id: m.accountId,
      platformId: m.platform,
      displayName: m.name,
      handle: `@${m.name.toLowerCase()}`,
      status
    }
    return {
      id: m.botId,
      name: m.name,
      emoji: '🤖',
      description: '',
      platformId: m.platform,
      groupId: 'g1',
      accountIds: [m.accountId],
      activeAccountId: m.accountId,
      selectedAgentId: m.agentId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
  })
  useBotStore.setState({ bots, accounts, activity: {}, typing: {} })

  const listeners = new Set<(msg: IncomingMessage) => void>()
  let msgSeq = 0
  const adapterMock: PlatformAdapter = {
    id: 'dot',
    getStatus: (accountId: string) => statuses[accountId] ?? 'online',
    onMessage: (listener: (msg: IncomingMessage) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    sendMessage: async (m: OutgoingMessage): Promise<SendReceipt> => {
      const member = roster.find((cand) => cand.accountId === m.accountId)!
      const res = await opts.handler(member, m)
      m.onAccepted?.()
      const data = typeof res === 'string' ? { text: res } : res
      const incoming: IncomingMessage = {
        id: `inc_${++msgSeq}`,
        conversationId: m.conversationId,
        accountId: m.accountId,
        text: data.text,
        sessionId: data.sessionId ?? m.sessionId ?? `sess_${member.botId}`,
        createdAt: Date.now()
      }
      for (const listener of [...listeners]) listener(incoming)
      return {
        messageId: incoming.id,
        acceptedAt: Date.now(),
        sessionId: incoming.sessionId
      }
    }
  } as unknown as PlatformAdapter

  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapterMock)
  // Stub window.electron so Hark createConversation and Muse startSession work cleanly without hanging.
  vi.stubGlobal('window', {
    electron: {
      hark: {
        rpc: async () => ({ ok: true, data: { conversationId: 'hark_conv_1' } })
      },
      muse: {
        startSession: async () => ({ sessionId: 'muse_sess_1' }),
        onEvent: () => () => {}
      }
    }
  })

  return { room, roster }
}

afterEach(() => {
  for (const room of useRooms.getState().rooms) stopRoom(room.id)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Team Mode: Parallel Wave Engine & Elected Peer Lead', () => {
  it('runs Wave 1 kickoff concurrently across all healthy members, elects the nominated Lead, and rotates ties least-recently-led', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const gates = {
      bot_dot: deferred<string>(),
      bot_muse: deferred<string>(),
      bot_hark: deferred<string>()
    }
    const inFlight = new Set<string>()
    let maxConcurrency = 0
    let leadSynthesisPrompt = ''
    let museCallCount = 0

    setupTeamRoom({
      roster,
      handler: async (member, message) => {
        if (member.botId === 'bot_muse') museCallCount++
        if (museCallCount <= 1 || member.botId !== 'bot_muse') {
          inFlight.add(member.botId)
          maxConcurrency = Math.max(maxConcurrency, inFlight.size)
          try {
            if (member.botId === 'bot_dot') return await gates.bot_dot.promise
            if (member.botId === 'bot_muse') return await gates.bot_muse.promise
            return await gates.bot_hark.promise
          } finally {
            inFlight.delete(member.botId)
          }
        }
        // Elected Lead's synthesis turn after Wave 1 settles
        leadSynthesisPrompt = message.text
        return '[FINAL]\n[DECISION] Adopt parallel waves.\nConsensus: All three pitches aligned.'
      }
    })

    const runPromise = submitBrief('room_team', 'Design the parallel collaboration protocol')

    // All 3 healthy members must be in flight simultaneously (proving parallel, not serial execution).
    await vi.waitFor(() => expect(inFlight.size).toBe(3))
    expect(maxConcurrency).toBe(3)
    expect(useRooms.getState().activeSpeakers['room_team']).toEqual(['Dot', 'Muse', 'Hark'])
    expect(useRooms.getState().speakers['room_team']).toBe('Dot, Muse, Hark')

    // Resolve pitches with peer nominations for @Muse
    gates.bot_dot.resolve('Angle: watch out for cursor races.\n[LEAD] @Muse\n[QUESTION] How to handle Hark timeouts?')
    gates.bot_muse.resolve('Angle: living board keeps state crisp.\n[DECISION] Keep manual/auto modes backward compatible.')
    gates.bot_hark.resolve('Angle: plain natural language works best for cloud models.\n[LEAD] ["bot_muse"]')

    await runPromise

    const finalRoom = useRooms.getState().rooms[0]!
    expect(finalRoom.board?.leadBotId).toBe('bot_muse')
    expect(finalRoom.board?.phase).toBe('done')
    expect(finalRoom.leadHistory).toEqual(['bot_muse'])
    expect(finalRoom.board?.decisions).toContain('Keep manual/auto modes backward compatible.')
    expect(finalRoom.board?.decisions).toContain('Adopt parallel waves.')
    expect(finalRoom.board?.openQuestions).toContain('How to handle Hark timeouts?')
    // Elected Lead saw all Wave 1 pitches in its synthesis turn.
    expect(leadSynthesisPrompt).toContain('watch out for cursor races')
    expect(leadSynthesisPrompt).toContain('plain natural language works best')

    // Verify least-recently-led rotation on zero-nomination ties & gentle non-refusesRoomFrame tie-breaker
    const zeroPitches = roster.map((m) => ({ botId: m.botId, text: 'No nomination here.' }))
    // Never-led members first; Dot vs Hark both never-led -> prefers non-refusesRoomFrame (Dot)
    expect(electTaskLead(roster, zeroPitches, undefined, ['bot_muse'])?.botId).toBe('bot_dot')
    // Once Dot & Muse have led, Hark is the only never-led candidate so Hark wins!
    expect(electTaskLead(roster, zeroPitches, undefined, ['bot_muse', 'bot_dot'])?.botId).toBe('bot_hark')
    // Explicit nomination for Hark always elects Hark regardless of refusesRoomFrame
    const harkNominated = [
      { botId: 'bot_dot', text: '[LEAD] @Hark' },
      { botId: 'bot_muse', text: 'Self pitch\n[LEAD] @Muse' } // self-only spam ignored since peer nominated Hark
    ]
    expect(electTaskLead(roster, harkNominated)?.botId).toBe('bot_hark')
    expect(parseLeadNomination('[LEAD] ["bot_hark"]', roster)).toBe('bot_hark')
  })

  it('immediately elects a single user-@mentioned healthy member as Lead without a kickoff wave', async () => {
    const roster = makeRoster().slice(0, 3)
    const called: string[] = []
    setupTeamRoom({
      roster,
      handler: async (member) => {
        called.push(member.botId)
        return '[FINAL]\nDirect lead synthesis complete.'
      }
    })

    await submitBrief('room_team', '@Hark please coordinate this release checklist')

    // Only Hark ran; no Wave 1 kickoff for Dot or Muse.
    expect(called).toEqual(['bot_hark'])
    const room = useRooms.getState().rooms[0]!
    expect(room.board?.leadBotId).toBe('bot_hark')
    expect(room.board?.phase).toBe('done')
    expect(room.leadHistory).toEqual(['bot_hark'])
  })

  it('dispatches 3 peers concurrently from Elected Lead and returns control to Lead ONLY ONCE after all 3 settle', async () => {
    const roster = makeRoster() // Dot, Muse, Hark, Hermes
    const peerGates = {
      bot_muse: deferred<string>(),
      bot_hark: deferred<string>(),
      bot_hermes: deferred<string>()
    }
    const peerInFlight = new Set<string>()
    let maxPeerConcurrency = 0
    let leadCalls = 0
    let secondLeadPrompt = ''

    setupTeamRoom({
      roster,
      handler: async (member, message) => {
        if (member.botId === 'bot_dot') {
          leadCalls++
          if (leadCalls === 1) {
            return '[HANDOFF] ["bot_muse", "bot_hark", "bot_hermes"]\n@Muse @Hark @Hermes please execute your modules in parallel.'
          }
          secondLeadPrompt = message.text
          return '[FINAL]\nAll 3 parallel deliverables synthesized.'
        }
        peerInFlight.add(member.botId)
        maxPeerConcurrency = Math.max(maxPeerConcurrency, peerInFlight.size)
        try {
          if (member.botId === 'bot_muse') return await peerGates.bot_muse.promise
          if (member.botId === 'bot_hark') return await peerGates.bot_hark.promise
          return await peerGates.bot_hermes.promise
        } finally {
          peerInFlight.delete(member.botId)
        }
      }
    })

    const runPromise = submitBrief('room_team', '@Dot lead the 3-way implementation')

    // All 3 dispatched peers must run concurrently.
    await vi.waitFor(() => expect(peerInFlight.size).toBe(3))
    expect(maxPeerConcurrency).toBe(3)
    expect(useRooms.getState().activeSpeakers['room_team']).toEqual(['Muse', 'Hark', 'Hermes'])
    expect(leadCalls).toBe(1)

    // Resolve first two peers — Lead must NOT be invoked yet!
    peerGates.bot_muse.resolve('Muse deliverable ready.\n[ARTIFACT] https://github.com/org/repo/pull/101')
    peerGates.bot_hark.resolve('Hark security audit complete.')
    await new Promise((r) => setTimeout(r, 25))
    expect(leadCalls).toBe(1)
    expect(useRooms.getState().activeSpeakers['room_team']).toEqual(['Hermes'])

    // Resolve the 3rd peer — now Lead runs ONCE with all 3 results visible.
    peerGates.bot_hermes.resolve('Hermes benchmarks verified.')
    await runPromise

    expect(leadCalls).toBe(2)
    expect(secondLeadPrompt).toContain('Muse deliverable ready')
    expect(secondLeadPrompt).toContain('Hark security audit complete')
    expect(secondLeadPrompt).toContain('Hermes benchmarks verified')
    const room = useRooms.getState().rooms[0]!
    expect(room.board?.items.find((i) => i.ownerBotId === 'bot_muse')?.artifactUrl).toBe(
      'https://github.com/org/repo/pull/101'
    )
  })

  it('isolates auth/adapter failures to the failing peer without aborting siblings or pausing outboxes', async () => {
    const roster = makeRoster()
    const pauseRoomSpy = vi.spyOn(useOutboxStore.getState(), 'pauseRoom')
    let leadCalls = 0

    setupTeamRoom({
      roster,
      statuses: { acc_hermes: 'offline' }, // Hermes is offline -> pre-flight skipped
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          leadCalls++
          if (leadCalls === 1) {
            return '[HANDOFF] ["bot_muse", "bot_hark"]\n@Muse @Hark run checks in parallel.'
          }
          return '[FINAL]\nProceeding with Muse result despite Hark auth failure.'
        }
        if (member.botId === 'bot_hark') {
          throw new Error('401 Unauthorized: Session cookie expired')
        }
        // Delay slightly so Hark fails BEFORE Muse resolves — Muse must still finish cleanly!
        await new Promise((r) => setTimeout(r, 20))
        return 'Muse check passed completely.'
      }
    })

    await submitBrief('room_team', '@Dot run diagnostics')

    expect(leadCalls).toBe(2)
    expect(pauseRoomSpy).not.toHaveBeenCalledWith('room_team', 'auth', expect.anything())
    expect(pauseRoomSpy).not.toHaveBeenCalledWith('room_team', 'adapter-error', expect.anything())
    const room = useRooms.getState().rooms[0]!
    expect(room.board?.items.find((i) => i.ownerBotId === 'bot_hermes')?.status).toBe('skipped')
    expect(room.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('failed')
    expect(room.board?.items.find((i) => i.ownerBotId === 'bot_muse')?.status).toBe('done')
    expect(room.messages.some((m) => m.authorBotId === 'bot_muse' && m.text.includes('Muse check passed'))).toBe(true)
    expect(room.messages.some((m) => m.notice && m.text.includes('Hark'))).toBe(true)
  })

  it('marks delivered-but-timed-out cloud peers as background without blocking Lead, and flips to done on late spontaneous reply', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const pauseRoomSpy = vi.spyOn(useOutboxStore.getState(), 'pauseRoom')
    let leadCalls = 0
    let secondLeadPrompt = ''

    setupTeamRoom({
      roster,
      handler: async (member, message) => {
        if (member.botId === 'bot_dot') {
          leadCalls++
          if (leadCalls === 1) {
            return '[HANDOFF] ["bot_muse", "bot_hark"]\n@Muse @Hark investigate in parallel.'
          }
          secondLeadPrompt = message.text
          return '[FINAL]\nDelivered interim synthesis while Hark continues in background.'
        }
        if (member.botId === 'bot_hark') {
          // Simulate slow cloud agent: message delivered (`onAccepted` fired), then no-reply timeout
          throw new AdapterError('no-reply', 'Timed out waiting for Hark cloud response')
        }
        return 'Muse completed fast analysis.'
      }
    })

    await submitBrief('room_team', '@Dot start cloud investigation')

    expect(leadCalls).toBe(2)
    expect(pauseRoomSpy).not.toHaveBeenCalledWith('room_team', 'adapter-error', expect.anything())
    expect(secondLeadPrompt).toContain('[background]')

    const afterWave = useRooms.getState().rooms[0]!
    expect(afterWave.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('background')
    expect(afterWave.board?.items.find((i) => i.ownerBotId === 'bot_muse')?.status).toBe('done')
    // No failure notice should be posted for a background continuation
    expect(afterWave.messages.some((m) => m.notice && m.text.includes('Hark'))).toBe(false)

    // Later, Hark's spontaneous late reply arrives!
    appendSpontaneousBotMessage(
      'bot_hark',
      'Late deep-research report ready at https://github.com/org/repo/pull/202\n[DECISION] Cache cloud lookups.',
      'hark_late_msg_1'
    )

    const afterLateReply = useRooms.getState().rooms[0]!
    const harkItem = afterLateReply.board?.items.find((i) => i.ownerBotId === 'bot_hark')
    expect(harkItem?.status).toBe('done')
    expect(harkItem?.artifactUrl).toBe('https://github.com/org/repo/pull/202')
    expect(afterLateReply.board?.decisions).toContain('Cache cloud lookups.')
  })

  it('gives Hark (refusesRoomFrame) plain natural-language Team Board context with zero protocol jargon', () => {
    const roster = makeRoster().slice(0, 3)
    const room: CollabRoom = {
      id: 'room_hark_frame',
      title: 'Team Design',
      brief: 'Evaluate mobile sync architecture',
      members: roster,
      mode: 'team',
      limit: 8,
      board: {
        taskId: 't1',
        brief: 'Evaluate mobile sync architecture',
        leadBotId: 'bot_muse',
        phase: 'executing',
        wave: 2,
        items: [
          {
            id: 'i1',
            ownerBotId: 'bot_dot',
            ownerName: 'Dot',
            summary: 'Audited IPC handlers',
            status: 'done',
            updatedAt: 100
          },
          {
            id: 'i2',
            ownerBotId: 'bot_hark',
            ownerName: 'Hark',
            summary: 'Review security boundary',
            status: 'running',
            updatedAt: 101
          }
        ],
        decisions: ['Keep wire mode backward compatible'],
        openQuestions: ['Should popup URLs allow 127.0.0.1?'],
        updatedAt: 101
      },
      messages: [
        { id: 'u1', author: 'User', text: 'Evaluate mobile sync architecture' },
        {
          id: 'm1',
          author: 'Muse',
          authorBotId: 'bot_muse',
          text: '[HANDOFF] ["bot_hark"]\n[LEAD] @Muse\n[DECISION] Keep wire mode backward compatible\n[QUESTION] Should popup URLs allow 127.0.0.1?\n@Hark please review the security boundary.'
        }
      ]
    }

    const harkPrompt = turnPrompt(room, roster[2]!, room.messages[1])
    expect(harkPrompt).toContain('Team status')
    expect(harkPrompt).toContain('Task lead: Muse')
    expect(harkPrompt).toContain('Keep wire mode backward compatible')
    expect(harkPrompt).toContain('Should popup URLs allow 127.0.0.1?')
    expect(harkPrompt).toContain('please review the security boundary')
    expect(harkPrompt).not.toMatch(/\[HANDOFF\]|\[TOOL\]|\[LEAD\]|\[DECISION\]|\[QUESTION\]|\[FINAL\]|Bot IDs:|Collaboration room:/)
  })

  it('ignores plain English slash-pairs in artifact extraction while preserving real file paths and URLs', () => {
    const roster = makeRoster().slice(0, 2)
    const room: CollabRoom = {
      id: 'room_art',
      title: 'Artifact Hygiene',
      brief: 'Clean up artifact extraction',
      members: roster,
      mode: 'team',
      limit: 8,
      messages: [
        {
          id: 'm1',
          author: 'Dot',
          authorBotId: 'bot_dot',
          text: [
            'We can meet in the morning/afternoon/evening to pick words/names and draft/build the spec.',
            'Also verify yes/no and read/write tradeoffs.',
            'Real files: src/renderer/src/rooms/roomMemory.ts, ./scripts/verify, docs/architecture/team-mode, build.gradle, release.apk.',
            'PR link: https://github.com/org/botark/pull/42'
          ].join('\n')
        }
      ]
    }

    const withMem = advanceRoomMemory(room, { now: 1234 })
    const refs = withMem.memory!.artifacts.map((a) => a.ref)

    expect(refs).not.toContain('morning/afternoon/evening')
    expect(refs).not.toContain('words/names')
    expect(refs).not.toContain('draft/build')
    expect(refs).not.toContain('yes/no')
    expect(refs).not.toContain('read/write')

    expect(refs).toContain('src/renderer/src/rooms/roomMemory.ts')
    expect(refs).toContain('./scripts/verify')
    expect(refs).toContain('docs/architecture/team-mode')
    expect(refs).toContain('build.gradle')
    expect(refs).toContain('release.apk')
    expect(refs).toContain('https://github.com/org/botark/pull/42')
  })

  it('supports manual Lead override via setRoomTaskLead, mobile wire compatibility, and Team Board strip UI', () => {
    const roster = makeRoster().slice(0, 3)
    setupTeamRoom({ roster, handler: async () => 'ok' })
    setRoomTaskLead('room_team', 'bot_dot')
    const updated = useRooms.getState().rooms[0]!
    expect(updated.board?.leadBotId).toBe('bot_dot')
    expect(updated.leadHistory).toEqual(['bot_dot'])

    // Mobile snapshot emits native mode: 'team', board, and coordinatorId -> board.leadBotId
    const buildSnapshot = createMobileSnapshotBuilder()
    const snap = buildSnapshot()
    const synced = snap.rooms?.find((r) => r.id === 'room_team')
    expect(synced?.mode).toBe('team')
    expect(synced?.coordinatorId).toBe('bot_dot')
    expect(synced?.board?.leadBotId).toBe('bot_dot')

    // Team Board strip renders Lead selector, Wave/Phase, and statuses
    const prevLocale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'en' })
    try {
      const html = renderToStaticMarkup(createElement(RoomGoalStrip, { room: updated }))
      expect(html).toContain('Team Board')
      expect(html).toContain('Wave 1')
      expect(html).toContain('Dot')
    } finally {
      usePrefsStore.setState({ locale: prevLocale })
    }
  })
})
