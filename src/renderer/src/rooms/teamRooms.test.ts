import {
  BACKGROUND_ITEM_TTL_MS,
  evaluateFinalGate,
  normalizeRoomBoard,
  reapExpiredBackgroundItems
} from './teamBoard'
import { DotAdapter } from '@adapters/dot/DotAdapter'
import type { AdapterEvent, AdapterListener } from '@adapters/types'
import type { DotTurnEvent } from '@shared/dotTarget'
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
  classifyRoomReply,
  electTaskLead,
  isFinal,
  parseLeadNomination,
  roomFailureNotice,
  stripFinalPrefix,
  turnPrompt,
  type CollabRoom,
  type RoomBoard,
  type RoomMember
} from './model'
import { RoomGoalStrip } from './RoomGoalStrip'
import {
  appendSpontaneousBotMessage,
  continueRoomGoal,
  forwardCorrelatedRoomReply,
  isTeamProgressOnly,
  markRoomGoalDone,
  flushRoomPersistence,
  resolveRoomPendingApproval,
  retryRoomBoardMember,
  setRoomTaskLead,
  skipRoomBoardMemberAndResume,
  stopRoom,
  submitBrief,
  touchBackgroundBoardItem,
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
  enableSubscribe?: boolean
  handler: (
    member: RoomMember,
    message: OutgoingMessage
  ) => Promise<string | { text: string; sessionId?: string; turnLifecycle?: IncomingMessage['turnLifecycle'] }>
}

function setupTeamRoom(opts: TeamHarnessOptions) {
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { data.set(key, value) }),
    removeItem: (key: string) => { data.delete(key) },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size }
  }
  vi.stubGlobal('localStorage', storage)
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
  const eventListeners = new Set<AdapterListener>()
  let msgSeq = 0
  const adapterMock: PlatformAdapter = {
    id: 'dot',
    getStatus: (accountId: string) => statuses[accountId] ?? 'online',
    ...(opts.enableSubscribe
      ? {
          subscribe: (listener: AdapterListener) => {
            eventListeners.add(listener)
            return () => eventListeners.delete(listener)
          }
        }
      : {}),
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
        ...(data.turnLifecycle ? { turnLifecycle: data.turnLifecycle } : {}),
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
  const harkRpc = vi.fn(async (_request: unknown) => ({ ok: true, data: { conversationId: 'hark_conv_1' } }))
  vi.stubGlobal('window', {
    electron: {
      dispatchMcp: { request: async () => ({ openWork: { pendingApprovals: [], approvedActions: [], leases: [] } }) },
      hark: {
        rpc: harkRpc
      },
      muse: {
        startSession: async () => ({ sessionId: 'muse_sess_1' }),
        onEvent: () => () => {}
      }
    }
  })

  return {
    room,
    roster,
    storage,
    harkRpc,
    emit: (m: IncomingMessage) => { for (const listener of listeners) listener(m) },
    emitEvent: (ev: AdapterEvent) => { for (const listener of [...eventListeners]) listener(ev) }
  }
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
    expect(finalRoom.board?.phase).not.toBe('done')
    expect(finalRoom.board?.checkpoint?.kind).toBe('needs_user')
    expect(finalRoom.board?.checkpoint?.reasons).toEqual(['1 open question(s) for you'])
    expect(finalRoom.messages.at(-1)?.final).toBeUndefined()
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

  it('routes a short go-ahead to the previous lead and a status question to the last finisher, without a kickoff', async () => {
    const roster = makeRoster().slice(0, 3)
    const called: string[] = []
    setupTeamRoom({
      roster,
      handler: async (member) => {
        called.push(member.botId)
        return member.botId === 'bot_dot'
          ? '[FINAL]\nClaim: swap the BotArk app\nSwapped; PID 91523.'
          : '[FINAL]\nDone.'
      }
    })

    await submitBrief('room_team', '@Dot plan the release')
    const planTask = useRooms.getState().rooms[0]!.board?.taskId
    // Grok still owes a background reply on this task.
    useRooms.setState((st) => ({
      rooms: st.rooms.map((r) => r.board ? { ...r, board: { ...r.board, items: [...r.board.items, { id: 'bg_grok', ownerBotId: 'bot_grok', ownerName: 'Grok Bot', summary: 'Long run', status: 'background', updatedAt: Date.now(), sessionId: 'sess-g' }] } } : r)
    }))
    called.length = 0
    await submitBrief('room_team', 'yup go ahead')
    // The pending background item survives the go-ahead with its correlation intact.
    expect(useRooms.getState().rooms[0]!.board?.items.find((i) => i.id === 'bg_grok')).toMatchObject({ status: 'background', sessionId: 'sess-g' })
    expect(called).toEqual(['bot_dot'])
    // The go-ahead continues the same goal and task instead of becoming the goal.
    expect(useRooms.getState().rooms[0]!.board?.brief).toBe('@Dot plan the release')
    expect(useRooms.getState().rooms[0]!.board?.taskId).toBe(planTask)
    expect(useRooms.getState().rooms[0]!.board?.claims?.[0]).toMatchObject({ ownerBotId: 'bot_dot' })

    called.length = 0
    await submitBrief('room_team', 'app swap done?')
    expect(called).toEqual(['bot_dot'])
    // The claim survives into the next brief so nobody else repeats the swap.
    expect(useRooms.getState().rooms[0]!.board?.claims?.[0]?.label).toBe('swap the BotArk app')

    called.length = 0
    await submitBrief('room_team', 'what should we improve next for collaboration?')
    // An open-ended brief still gets a full parallel kickoff.
    expect(new Set(called)).toEqual(new Set(['bot_dot', 'bot_muse', 'bot_hark']))
  })

  it('keeps substantive correction in the same goal, but starts unmistakably unrelated and explicit new tasks', async () => {
    const roster = makeRoster().slice(0, 3)
    const called: string[] = []
    setupTeamRoom({ roster, handler: async (member) => {
      called.push(member.botId)
      return '[FINAL]\n[DECISION] Preserve remaining credits.'
    }})
    await submitBrief('room_team', '@Dot compare phone upgrade offers')
    const taskId = useRooms.getState().rooms[0]!.board!.taskId
    for (const followup of [
      "but that's exactly I want y'all to do: find a better strategy",
      "so what's the decision here? i think I have credits",
      '@Dot fix it, refer to the previous chats',
    ]) {
      called.length = 0
      await submitBrief('room_team', followup)
      const board = useRooms.getState().rooms[0]!.board!
      expect(board.taskId).toBe(taskId)
      expect(board.brief).toBe('@Dot compare phone upgrade offers')
      expect(board.decisions).toContain('Preserve remaining credits.')
      expect(called).toEqual(['bot_dot'])
    }
    await submitBrief('room_team', 'what should I have for lunch?')
    const lunchTaskId = useRooms.getState().rooms[0]!.board!.taskId
    expect(lunchTaskId).not.toBe(taskId)
    await submitBrief('room_team', '[NEW TASK] compare a different phone upgrade')
    expect(useRooms.getState().rooms[0]!.board!.taskId).not.toBe(lunchTaskId)
  })

  it('does not dispatch status checks or late completions while a human decision is pending', async () => {
    const called: string[] = []
    setupTeamRoom({ roster: makeRoster().slice(0, 3), handler: async (member) => {
      called.push(member.botId)
      return '[NEEDS YOU]\n[QUESTION] Approve the purchase?'
    } })
    await submitBrief('room_team', '@Dot prepare purchase')
    const prior = useRooms.getState().rooms[0]!.board!
    expect(prior.checkpoint?.kind).toBe('needs_user')
    called.length = 0
    await submitBrief('room_team', 'done yet?')
    expect(called).toEqual([])
    expect(useRooms.getState().rooms[0]!.board!.checkpoint).toEqual(prior.checkpoint)
    // Explicit approval goes only to the lead, never to a different named peer.
    await submitBrief('room_team', '@Muse yes go ahead')
    expect(called).toEqual([])
    await submitBrief('room_team', 'yes go ahead')
    expect(called).toEqual(['bot_dot'])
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
          return leadCalls === 2 ? '[FINAL]\nDelivered interim synthesis while Hark continues in background.' : '[FINAL]\nCollected both reports.'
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
    const parkedHark = afterWave.board?.items.find((i) => i.ownerBotId === 'bot_hark')
    expect(parkedHark?.status).toBe('background')
    expect(parkedHark?.taskId).toBe(afterWave.board?.taskId)
    expect(parkedHark?.attemptId).toBeTruthy()
    expect(afterWave.board?.items.find((i) => i.ownerBotId === 'bot_muse')?.status).toBe('done')
    expect(afterWave.board?.phase).not.toBe('done')
    expect(afterWave.board?.checkpoint?.resumeRound).toBeDefined()
    expect(afterWave.board?.checkpoint?.reasons).toContain('Hark working in background')
    expect(normalizeRoomBoard(JSON.parse(JSON.stringify(afterWave.board)))?.checkpoint?.resumeRound).toBe(afterWave.board?.checkpoint?.resumeRound)
    // No failure notice should be posted for a background continuation
    expect(afterWave.messages.some((m) => m.notice && m.text.includes('Hark'))).toBe(false)

    // A late message from Hark on another session (or with no session) is unrelated and must not complete it.
    appendSpontaneousBotMessage('bot_hark', 'Unrelated reply in another chat', 'hark_other_1', { sessionId: 'sess_elsewhere' })
    appendSpontaneousBotMessage('bot_hark', 'Progress: still digging', 'hark_progress_1')
    expect(useRooms.getState().rooms[0]!.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('background')

    // Later, Hark's late reply arrives on the session the turn was sent on.
    const parkedSession = parkedHark?.sessionId
    expect(parkedSession).toBeTruthy()
    expect(forwardCorrelatedRoomReply('acc_hark', parkedSession, "I'm checking the account now.", 'hark_progress_2')).toBe(true)
    expect(useRooms.getState().rooms[0]!.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('background')
    expect(leadCalls).toBe(2)
    expect(forwardCorrelatedRoomReply('acc_hark', parkedSession, 'Late deep-research report ready at https://github.com/org/repo/pull/202\n[DECISION] Cache cloud lookups.', 'hark_late_msg_1')).toBe(true)

    const afterLateReply = useRooms.getState().rooms[0]!
    const harkItem = afterLateReply.board?.items.find((i) => i.ownerBotId === 'bot_hark')
    expect(harkItem?.status).toBe('done')
    expect(harkItem?.artifactUrl).toBe('https://github.com/org/repo/pull/202')
    expect(afterLateReply.board?.decisions).toContain('Cache cloud lookups.')
    await vi.waitFor(() => expect(useRooms.getState().rooms[0]?.board?.phase).toBe('done'))
    expect(leadCalls).toBe(3)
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
    expect(synced?.board?.items.every((item) => !('attemptId' in item) && !('taskId' in item))).toBe(true)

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

  function backgroundBoard(taskId: string, itemId: string, attemptId: string, ownerBotId = 'bot_hark'): RoomBoard {
    return {
      taskId,
      brief: 'Investigate',
      phase: 'executing',
      wave: 2,
      items: [
        {
          id: itemId,
          ownerBotId,
          ownerName: ownerBotId === 'bot_hark' ? 'Hark' : 'Muse',
          summary: 'Working in background (delivered, awaiting reply)',
          status: 'background',
          taskId,
          attemptId,
          updatedAt: 10
        }
      ],
      decisions: [],
      openQuestions: [],
      updatedAt: 10
    }
  }

  it('isolates a correlated late reply to the target room and never completes a sibling room by ownerBotId', () => {
    const roster = makeRoster().slice(0, 3)
    const roomA: CollabRoom = {
      id: 'room_a',
      title: 'Room A',
      brief: '',
      members: roster,
      mode: 'team',
      limit: 8,
      messages: [],
      board: backgroundBoard('task_a', 'item_a', 'attempt_a')
    }
    const roomB: CollabRoom = {
      id: 'room_b',
      title: 'Room B',
      brief: '',
      members: roster,
      mode: 'team',
      limit: 8,
      messages: [],
      board: backgroundBoard('task_b', 'item_b', 'attempt_b')
    }
    useRooms.setState({
      rooms: [roomA, roomB],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {}
    })

    appendSpontaneousBotMessage('bot_hark', 'Uncorrelated late reply from Hark', 'late_uncorrelated')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_a')?.board?.items[0]?.status).toBe('background')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_b')?.board?.items[0]?.status).toBe('background')

    appendSpontaneousBotMessage(
      'bot_hark',
      'Room A result ready.\n[DECISION] Keep room callbacks isolated.',
      'late_room_a',
      { roomId: 'room_a', taskId: 'task_a', itemId: 'item_a', attemptId: 'attempt_a' }
    )

    const afterA = useRooms.getState().rooms.find((r) => r.id === 'room_a')!
    const afterB = useRooms.getState().rooms.find((r) => r.id === 'room_b')!
    expect(afterA.board?.items[0]?.status).toBe('done')
    expect(afterA.board?.decisions).toContain('Keep room callbacks isolated.')
    expect(afterA.messages.some((m) => m.sourceMessageId === 'late_room_a')).toBe(true)
    expect(afterB.board?.items[0]?.status).toBe('background')
    expect(afterB.messages.some((m) => m.sourceMessageId === 'late_room_a')).toBe(false)
  })

  it('completes only the correlated background item and ignores a sibling bot in the same room', () => {
    const roster = makeRoster().slice(0, 3)
    const board: RoomBoard = {
      taskId: 'task_shared',
      brief: 'Investigate',
      phase: 'executing',
      wave: 2,
      items: [
        {
          id: 'item_hark',
          ownerBotId: 'bot_hark',
          ownerName: 'Hark',
          summary: 'Working in background (delivered, awaiting reply)',
          status: 'background',
          taskId: 'task_shared',
          attemptId: 'attempt_hark',
          updatedAt: 10
        },
        {
          id: 'item_muse',
          ownerBotId: 'bot_muse',
          ownerName: 'Muse',
          summary: 'Working in background (delivered, awaiting reply)',
          status: 'background',
          taskId: 'task_shared',
          attemptId: 'attempt_muse',
          updatedAt: 11
        }
      ],
      decisions: [],
      openQuestions: [],
      updatedAt: 11
    }
    useRooms.setState({
      rooms: [{
        id: 'room_shared',
        title: 'Shared',
        brief: '',
        members: roster,
        mode: 'team',
        limit: 8,
        messages: [],
        board
      }],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {}
    })

    appendSpontaneousBotMessage(
      'bot_hark',
      'Hark background work finished.',
      'late_hark_only',
      { roomId: 'room_shared', taskId: 'task_shared', itemId: 'item_hark', attemptId: 'attempt_hark' }
    )

    const room = useRooms.getState().rooms[0]!
    expect(room.board?.items.find((i) => i.id === 'item_hark')?.status).toBe('done')
    expect(room.board?.items.find((i) => i.id === 'item_muse')?.status).toBe('background')
  })

  it('keeps duplicate and out-of-order late callbacks idempotent after a background item is done', () => {
    const roster = makeRoster().slice(0, 3)
    useRooms.setState({
      rooms: [{
        id: 'room_idempotent',
        title: 'Idempotent',
        brief: '',
        members: roster,
        mode: 'team',
        limit: 8,
        messages: [],
        board: backgroundBoard('task_idem', 'item_idem', 'attempt_idem')
      }],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {}
    })

    appendSpontaneousBotMessage(
      'bot_hark',
      'First late completion.',
      'late_first',
      { roomId: 'room_idempotent', itemId: 'item_idem', attemptId: 'attempt_idem' }
    )
    const afterFirst = useRooms.getState().rooms[0]!
    expect(afterFirst.board?.items[0]?.status).toBe('done')
    const doneSummary = afterFirst.board?.items[0]?.summary

    appendSpontaneousBotMessage(
      'bot_hark',
      'First late completion.',
      'late_first',
      { roomId: 'room_idempotent', itemId: 'item_idem', attemptId: 'attempt_idem' }
    )
    appendSpontaneousBotMessage(
      'bot_hark',
      'Stale out-of-order callback that should not reopen the item.',
      'late_stale',
      { roomId: 'room_idempotent', itemId: 'item_idem', attemptId: 'attempt_old' }
    )
    appendSpontaneousBotMessage(
      'bot_hark',
      'Second distinct late callback after the item is already done.',
      'late_second',
      { roomId: 'room_idempotent', itemId: 'item_idem', attemptId: 'attempt_idem' }
    )

    const afterDupes = useRooms.getState().rooms[0]!
    expect(afterDupes.board?.items[0]?.status).toBe('done')
    expect(afterDupes.board?.items[0]?.summary).toBe(doneSummary)
    expect(afterDupes.messages.filter((m) => m.sourceMessageId === 'late_first')).toHaveLength(1)
  })

  it('parks an accepted partial timeout, never cancels it, and only resumes after the substantive correlated result', async () => {
    const remote = deferred<string>()
    const resumed = deferred<string>()
    let leadCalls = 0
    const h = setupTeamRoom({ roster: makeRoster().slice(0, 3), handler: async (member, message) => {
      if (member.botId === 'bot_dot') {
        leadCalls++
        if (leadCalls === 1) return '[HANDOFF] ["bot_hark"]\nCheck the account.'
        if (leadCalls === 2) return '[FINAL]\nWaiting on the account.'
        // Intent must already be durably written BEFORE entering the provider.
        const envelope = JSON.parse(h.storage.getItem('botark-collaboration-rooms')!)
        expect(envelope.state.rooms[0].board.resumeDispatch.taskId).toBeTruthy()
        return resumed.promise
      }
      message.onAccepted?.()
      h.emit({ id: 'partial', conversationId: message.conversationId, accountId: message.accountId,
        sessionId: message.sessionId, text: 'Checking the account now.', createdAt: Date.now() })
      return remote.promise
    } })
    await submitBrief('room_team', '@Dot investigate', { timeouts: { turnMs: 25 } })
    const board = useRooms.getState().rooms[0]!.board!
    const peer = board.items.find((i) => i.ownerBotId === 'bot_hark')!
    expect(peer.status).toBe('background')
    expect(h.harkRpc.mock.calls.some(([request]) => (request as {op?: string}).op === 'call')).toBe(false)
    expect(board.checkpoint?.resumeRound).toBeDefined()
    expect(leadCalls).toBe(2)
    expect(forwardCorrelatedRoomReply('acc_hark', peer.sessionId, '[STATUS] Still checking', 'partial2')).toBe(true)
    expect(leadCalls).toBe(2)
    expect(forwardCorrelatedRoomReply('acc_hark', peer.sessionId, 'Account result is ready.', 'result')).toBe(true)
    await vi.waitFor(() => expect(leadCalls).toBe(3))
    expect(useRooms.getState().rooms[0]!.board?.resumeDispatch).toBeDefined()
    // Rehydration of the very same storage uses the persisted intent to display explicit recovery.
    expect(normalizeRoomBoard(JSON.parse(JSON.stringify(useRooms.getState().rooms[0]!.board)))?.resumeDispatch).toBeDefined()
    resumed.resolve('[FINAL]\nAccount details received.')
    await vi.waitFor(() => expect(useRooms.getState().rooms[0]!.board?.resumeDispatch).toBeUndefined())
    expect(useRooms.getState().rooms[0]!.board?.phase).toBe('done')
    remote.resolve('Late duplicate')
  })

  it('fails closed when the continuation intent cannot be saved', async () => {
    let calls = 0
    const h = setupTeamRoom({ roster: makeRoster().slice(0, 3), handler: async (member) => {
      if (member.botId === 'bot_dot') return ++calls === 1 ? '[HANDOFF] ["bot_hark"]\nCheck it.' : '[FINAL]\nWaiting.'
      throw new AdapterError('no-reply', 'Timed out')
    } })
    await submitBrief('room_team', '@Dot investigate')
    expect(flushRoomPersistence()).toBe(true)
    const session = useRooms.getState().rooms[0]!.board!.items.find((i) => i.ownerBotId === 'bot_hark')!.sessionId
    h.storage.setItem.mockImplementation(() => { throw new Error('disk write failed') })
    expect(forwardCorrelatedRoomReply('acc_hark', session, 'Account report is ready.', 'storage_result')).toBe(true)
    expect(calls).toBe(2)
    await vi.waitFor(() => expect(useRooms.getState().rooms[0]!.board?.checkpoint).toMatchObject({ kind: 'needs_user' }))
  })

  it('restores an interrupted resume intent as explicit recovery, not automatic redispatch', async () => {
    let calls = 0
    setupTeamRoom({ roster: makeRoster().slice(0, 2), handler: async () => { calls++; return '[FINAL]\nAnswer.' } })
    const room = useRooms.getState().rooms[0]!
    useRooms.setState({ rooms: [{ ...room, brief: 'Investigate the account', board: {
      taskId: 'task_recovery', brief: 'Investigate the account', leadBotId: 'bot_dot', wave: 1, phase: 'executing',
      decisions: [], openQuestions: [], items: [], updatedAt: 1,
      resumeDispatch: { taskId: 'task_recovery', triggerId: 'result', leadBotId: 'bot_dot', round: 2 },
      checkpoint: { kind: 'checkpoint', at: 1, reasons: [], resumeRound: 2 }
    } }] })
    expect(flushRoomPersistence()).toBe(true)
    await useRooms.persist.rehydrate()
    expect(useRooms.getState().rooms[0]?.board?.checkpoint?.kind).toBe('needs_user')
    await submitBrief('room_team', "What's the status?")
    expect(calls).toBe(0)
  })

  it('retains a callback arriving before the timeout parks its exact conversation', async () => {
    let leadCalls = 0
    setupTeamRoom({ roster: makeRoster().slice(0, 3), handler: async (member, message) => {
      if (member.botId === 'bot_dot') {
        return ++leadCalls === 1 ? '[HANDOFF] ["bot_hark"]\nCheck the account.' : '[FINAL]\nAccount details checked.'
      }
      expect(forwardCorrelatedRoomReply(member.accountId, message.sessionId, 'Account details are ready.', 'early_callback', message.conversationId)).toBe(true)
      throw new AdapterError('no-reply', 'Timed out waiting for provider')
    } })
    await submitBrief('room_team', '@Dot investigate')
    expect(useRooms.getState().rooms[0]?.board?.phase).toBe('done')
    expect(useRooms.getState().rooms[0]?.messages.filter((m) => m.sourceMessageId === 'early_callback')).toHaveLength(1)
    expect(leadCalls).toBe(2)
  })

  it('re-prompts a lead once when it sends only a progress update and no handoff', async () => {
    let calls = 0
    setupTeamRoom({ roster: makeRoster().slice(0, 2), handler: async () =>
      ++calls === 1 ? 'I have the relevant details.' : '[FINAL]\nAnswer with the requested information.' })
    await submitBrief('room_team', '@Dot investigate')
    expect(calls).toBe(2)
    expect(useRooms.getState().rooms[0]?.board?.phase).toBe('done')
  })

  it('localizes room failure notices for English while preserving Chinese copy', () => {
    const prevLocale = usePrefsStore.getState().locale
    try {
      usePrefsStore.setState({ locale: 'en' })
      expect(roomFailureNotice('Hark', true)).toBe('Hark received the message but hasn’t replied yet.')
      expect(roomFailureNotice('Hark', false)).toBe('The message wasn’t delivered to Hark.')
      usePrefsStore.setState({ locale: 'zh' })
      expect(roomFailureNotice('Hark', true)).toBe('Hark 已收到消息，本轮还没有回复。')
      expect(roomFailureNotice('Hark', false)).toBe('Hark 本轮未送达。')
    } finally {
      usePrefsStore.setState({ locale: prevLocale })
    }
  })

  it('keeps unverified [FINAL] open and shows the evidence blocker', async () => {
    const roster = makeRoster().slice(0, 2)
    setupTeamRoom({
      roster,
      handler: async () => '[FINAL]\nAll 3,310 tests passed and PR #77 is merged.'
    })

    await submitBrief('room_team', '@Dot ship PR #77')

    const room = useRooms.getState().rooms[0]!
    const finalMsg = room.messages.at(-1)!
    expect(finalMsg.final).toBeUndefined()
    expect(finalMsg.text.startsWith('[CHECKPOINT]')).toBe(true)
    expect(room.finalId).toBeUndefined()
    expect(room.board?.phase).not.toBe('done')
    expect(room.board?.checkpoint?.reasons).toEqual(['done claim without recorded evidence'])

    // evaluateFinalGate itself still reports ok: false with the exact reason.
    expect(evaluateFinalGate(room.board!, 'bot_dot', stripFinalPrefix(finalMsg.text))).toMatchObject({
      ok: false,
      reasons: ['done claim without recorded evidence']
    })

    const prevLocale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'en' })
    try {
      const html = renderToStaticMarkup(createElement(RoomGoalStrip, { room }))
      expect(html).toContain('done claim without recorded evidence')
      expect(html).toContain('done claim without recorded evidence')
    } finally {
      usePrefsStore.setState({ locale: prevLocale })
    }
  })

  it('pauses on explicit [NEEDS YOU] with Continue / Mark done actions and supports markRoomGoalDone and continueRoomGoal', async () => {
    const roster = makeRoster().slice(0, 2)
    let calls = 0
    setupTeamRoom({
      roster,
      handler: async () => {
        calls++
        if (calls === 1) {
          return '[NEEDS YOU]\n[QUESTION] Approve production deploy?\nWaiting on your sign-off.'
        }
        return '[FINAL]\nDeployment plan confirmed.'
      }
    })

    await submitBrief('room_team', '@Dot prepare deploy')

    const paused = useRooms.getState().rooms[0]!
    expect(paused.board?.phase).not.toBe('done')
    expect(paused.board?.checkpoint?.kind).toBe('needs_user')
    expect(paused.board?.checkpoint?.reasons).toContain('Approve production deploy?')
    expect(paused.finalId).toBeUndefined()

    const prevLocale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'en' })
    try {
      const html = renderToStaticMarkup(createElement(RoomGoalStrip, { room: paused }))
      expect(html).toContain('Continue')
      expect(html).toContain('Mark done')
      expect(html).toContain('Approve production deploy?')
    } finally {
      usePrefsStore.setState({ locale: prevLocale })
    }

    // markRoomGoalDone clears checkpoint and sets phase to done.
    markRoomGoalDone('room_team')
    const markedDone = useRooms.getState().rooms[0]!
    expect(markedDone.board?.checkpoint).toBeUndefined()
    expect(markedDone.board?.phase).toBe('done')

    // Re-attach a needs_user checkpoint and verify continueRoomGoal clears it and dispatches to the Lead.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_team' && r.board
          ? {
              ...r,
              board: {
                ...r.board,
                phase: 'executing',
                openQuestions: [],
                checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Need approval'] }
              }
            }
          : r
      )
    }))
    await continueRoomGoal('room_team')
    const resumed = useRooms.getState().rooms[0]!
    expect(calls).toBe(2)
    expect(resumed.board?.checkpoint).toBeUndefined()
    expect(resumed.board?.phase).toBe('done')
    expect(resumed.messages.at(-1)?.final).toBe(true)
  })

  it('recognizes [FINAL] on its own line after a short intro sentence while ignoring fenced code blocks and quoted examples', async () => {
    const roster = makeRoster().slice(0, 2)
    const introFinal = "I'll audit both files alone.\n\n[FINAL]\nBoth modules are clean and consistent."
    expect(isFinal(introFinal)).toBe(true)
    expect(stripFinalPrefix(introFinal)).toBe("I'll audit both files alone.\n\nBoth modules are clean and consistent.")

    const fencedFinal = 'Here is the protocol format:\n```\n[FINAL]\nDone.\n```'
    expect(isFinal(fencedFinal)).toBe(false)
    expect(stripFinalPrefix(fencedFinal)).toBe(fencedFinal)

    const quotedFinal = '> [FINAL]\n> Quoted example only.'
    expect(isFinal(quotedFinal)).toBe(false)

    const handoffThenFinal = '[HANDOFF] ["bot_muse"]\n[FINAL]\n@Muse please review.'
    expect(isFinal(handoffThenFinal)).toBe(false)

    const sampleRoom: CollabRoom = {
      id: 'room_intro_final',
      title: 'Audit',
      brief: 'Audit both files',
      members: roster,
      mode: 'team',
      limit: 8,
      board: {
        taskId: 't1',
        brief: 'Audit both files',
        leadBotId: 'bot_dot',
        phase: 'executing',
        wave: 1,
        items: [],
        decisions: [],
        openQuestions: [],
        updatedAt: 1
      },
      messages: []
    }
    expect(classifyRoomReply(introFinal, 'bot_dot', roster, sampleRoom)).toEqual({
      kind: 'final',
      text: introFinal
    })
    expect(classifyRoomReply(fencedFinal, 'bot_dot', roster, sampleRoom)).toMatchObject({
      kind: 'post'
    })
    expect(classifyRoomReply(handoffThenFinal, 'bot_dot', roster, sampleRoom)).toEqual({
      kind: 'post',
      text: '[FINAL]\n@Muse please review.',
      botIds: ['bot_muse'],
      explicitHandoff: true
    })

    // End-to-end team turn: intro line before [FINAL] closes the board as done.
    setupTeamRoom({
      roster,
      handler: async () => introFinal
    })
    await submitBrief('room_team', '@Dot audit both files')
    const room = useRooms.getState().rooms[0]!
    expect(room.board?.phase).toBe('done')
    expect(room.messages.at(-1)?.final).toBe(true)
    expect(room.finalId).toBe(room.messages.at(-1)?.id)
    expect(stripFinalPrefix(room.messages.at(-1)!.text)).toBe(
      "I'll audit both files alone.\n\nBoth modules are clean and consistent."
    )
  })

  it('preserves a 10,000-char human brief without truncation in a Wave 2 peer handoff prompt under default budget', async () => {
    const roster = makeRoster().slice(0, 2) // Dot, Muse
    const sentinelStart = 'START_SENTINEL_FILE_A'
    const sentinelMid = 'MIDDLE_SENTINEL_FUNCTION_B'
    const sentinelEnd = 'END_SENTINEL_ASSERTION_C'
    const fillerChunk = 'const checkInvariant = (value: number) => value > 0;\n'
    const body = fillerChunk.repeat(Math.ceil(10_200 / fillerChunk.length)).slice(0, 10_000)
    const longBrief = `@Dot ${sentinelStart}\n${body.slice(0, 5_000)}\n${sentinelMid}\n${body.slice(5_000)}\n${sentinelEnd}`
    expect(longBrief.length).toBeGreaterThanOrEqual(10_000)

    let leadCalls = 0
    let peerPrompt = ''
    setupTeamRoom({
      roster,
      handler: async (member, message) => {
        if (member.botId === 'bot_dot') {
          leadCalls++
          if (leadCalls === 1) {
            return '[HANDOFF] ["bot_muse"]\n@Muse please audit the full code brief above.'
          }
          return '[FINAL]\nSynthesized audit complete.'
        }
        peerPrompt = message.text
        return 'Muse audited every section of the 10k brief.'
      }
    })

    await submitBrief('room_team', longBrief)

    expect(peerPrompt).toContain(sentinelStart)
    expect(peerPrompt).toContain(sentinelMid)
    expect(peerPrompt).toContain(sentinelEnd)
    expect(peerPrompt).toContain(longBrief)
    expect(peerPrompt).not.toContain('[truncated')
  })

  it('routes substantive followup answers during needs_user to the owning lead while still blocking status pings and crash-recovery followups', async () => {
    const called: Array<{ botId: string; text: string }> = []
    let turn = 0
    setupTeamRoom({
      roster: makeRoster().slice(0, 3),
      handler: async (member, msg) => {
        called.push({ botId: member.botId, text: msg.text })
        turn++
        if (turn === 1) return '[NEEDS YOU]\nWhich app and code should I use?'
        return '[FINAL]\nGot it, proceeding with your details.'
      }
    })

    await submitBrief('room_team', '@Dot unlock Harsh phone')
    const taskId = useRooms.getState().rooms[0]!.board!.taskId
    expect(useRooms.getState().rooms[0]!.board?.checkpoint?.kind).toBe('needs_user')

    // Status ping stays blocked.
    called.length = 0
    await submitBrief('room_team', 'done yet?')
    expect(called).toEqual([])
    expect(useRooms.getState().rooms[0]!.board?.checkpoint?.kind).toBe('needs_user')

    // Substantive user answer routes directly to the owning lead and keeps the same taskId.
    called.length = 0
    await submitBrief('room_team', 'there. you go: 123456')
    expect(called.map((c) => c.botId)).toEqual(['bot_dot'])
    expect(useRooms.getState().rooms[0]!.board?.taskId).toBe(taskId)
    expect(useRooms.getState().rooms[0]!.board?.phase).toBe('done')

    // Re-enter needs_user with a longer status+context answer (> 10 words).
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.board
          ? {
              ...r,
              board: {
                ...r.board,
                phase: 'executing',
                checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Confirm credits'] }
              }
            }
          : r
      )
    }))
    called.length = 0
    await submitBrief(
      'room_team',
      "so what's the decision here? i think I have credits I mean that's the reason I got the phone"
    )
    expect(called.map((c) => c.botId)).toEqual(['bot_dot'])
    expect(useRooms.getState().rooms[0]!.board?.taskId).toBe(taskId)

    // Crash-recovery resumeDispatch still blocks followup answers.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.board
          ? {
              ...r,
              board: {
                ...r.board,
                phase: 'executing',
                resumeDispatch: { taskId, triggerId: 't1', leadBotId: 'bot_dot', round: 1 },
                checkpoint: { kind: 'needs_user', at: Date.now(), reasons: ['Interrupted continuation'] }
              }
            }
          : r
      )
    }))
    called.length = 0
    await submitBrief('room_team', 'there. you go: 123456')
    expect(called).toEqual([])
  })

  it('strips unambiguous short-alias @mention prefixes cleanly in directMentionPrefix', async () => {
    const roster: RoomMember[] = [
      { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot · kushagrakshatri16@gmail.com', cursor: 0 },
      { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse · Muse', cursor: 0 },
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark · Kush', cursor: 0 }
    ]
    const called: string[] = []
    let turn = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        called.push(member.botId)
        turn++
        return turn === 1 ? '[NEEDS YOU]\nApprove AT&T check?' : '[FINAL]\nChecked the bill.'
      }
    })

    // Short alias `@Dot` elects `Dot · kushagrakshatri16@gmail.com` directly without kickoff.
    await submitBrief('room_team', '@Dot check the bill')
    expect(called).toEqual(['bot_dot'])
    const taskId = useRooms.getState().rooms[0]!.board!.taskId

    // `@Dot done yet?` strips `@Dot` -> classified as `quick` -> blocked by needs_user!
    called.length = 0
    await submitBrief('room_team', '@Dot done yet?')
    expect(called).toEqual([])

    // `@Dot yes go ahead` strips `@Dot` -> classified as `continue` -> dispatches to Dot, preserving taskId!
    called.length = 0
    await submitBrief('room_team', '@Dot yes go ahead')
    expect(called).toEqual(['bot_dot'])
    expect(useRooms.getState().rooms[0]!.board?.taskId).toBe(taskId)
  })

  it('filters non-actionable attribution, hold, and deferred mentions for Team Lead prose while preserving real handoffs and explicit [HANDOFF]', () => {
    const roster: RoomMember[] = [
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark · Kush', cursor: 0 },
      { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse · Muse', cursor: 0 },
      { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot · kushagrakshatri16@gmail.com', cursor: 0 },
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok Bot', cursor: 0 }
    ]
    const teamRoom: CollabRoom = {
      id: 'room_guard',
      title: 'Guard',
      brief: 'AT&T unlock',
      members: roster,
      mode: 'team',
      limit: 8,
      messages: [],
      board: {
        taskId: 't1',
        brief: 'AT&T unlock',
        leadBotId: 'bot_hark',
        phase: 'executing',
        wave: 1,
        items: [],
        decisions: [],
        openQuestions: [],
        updatedAt: 1
      }
    }

    // Real imperative & direct-question handoffs preserved (including short aliases).
    expect(
      classifyRoomReply(
        '@Muse, please run 36-month totals... @Dot, can an existing account get the new-line price? @Grok, the Dec 21 recap is still missing.',
        'bot_hark',
        roster,
        teamRoom
      )
    ).toMatchObject({ kind: 'post', botIds: ['bot_muse', 'bot_dot', 'bot_grok'] })

    expect(
      classifyRoomReply('@Grok Bot, any September SplitPay or Zelle from him?', 'bot_hark', roster, teamRoom)
    ).toMatchObject({ kind: 'post', botIds: ['bot_grok'] })

    // Actionable handoff + hold directive: routes ONLY to Grok, not Muse.
    expect(
      classifyRoomReply(
        '@Grok Bot, post any AT&T payoff or SplitPay emails you found. @Muse hold the draft until I report.',
        'bot_hark',
        roster,
        teamRoom
      )
    ).toMatchObject({ kind: 'post', botIds: ['bot_grok'] })

    // Deferred, scheduled, asking-user, hold, and attribution mentions route to [].
    for (const nonActionable of [
      'Next: @Grok Bot retries the unlock Mon Dec 28 at 5:30 PM PT.',
      'After he ports: @Grok Bot does cleanup, @Muse reviews.',
      'Once he confirms: @Muse sends the message.',
      'Later: @Dot verifies the credit.',
      'When the unlock clears: @Grok Bot closes the ticket.',
      'Want @Muse to draft the WhatsApp?',
      'Should @Grok Bot retry tomorrow?',
      'Confirmed by @Dot, verified by @Grok Bot, agreed with @Muse, noted by @Dot, flagged by @Grok (@Muse).',
      'Per @Dot and from @Grok Bot, the payoff is $0.',
      '@Muse stand by. @Dot stay off. @Grok wait.',
      '@Grok Bot is scheduled for Mon Dec 28. @Muse is standing by.'
    ]) {
      expect(classifyRoomReply(nonActionable, 'bot_hark', roster, teamRoom), nonActionable).toMatchObject({
        kind: 'post',
        botIds: []
      })
    }

    // Explicit [HANDOFF] always bypasses the prose filter.
    expect(
      classifyRoomReply('[HANDOFF] ["bot_muse"]\nWant @Muse to draft the WhatsApp?', 'bot_hark', roster, teamRoom)
    ).toMatchObject({ kind: 'post', botIds: ['bot_muse'] })

    // Auto mode is never altered by the Team Lead filter.
    const autoRoom: CollabRoom = { ...teamRoom, mode: 'auto', board: undefined }
    expect(
      classifyRoomReply('Next: @Grok Bot retries Mon Dec 28.', 'bot_hark', roster, autoRoom)
    ).toMatchObject({ kind: 'post', botIds: ['bot_grok'] })
  })

  it('detects all real Grok progress acks in isTeamProgressOnly without false positives on short completed answers', () => {
    const realAcks = [
      "Submitting the unlock request for `669-340-9846` on the live AT&T page now (4-digit passcode first, 6-digit fallback only if rejected; stopping immediately if both fail). I'll report the confirmation number or exact AT&T response in a couple of minutes.",
      'Setting up the Monday, Dec 28 AT&T unlock retry routine and pulling together the drafts for Harsh now.',
      'Reviewing `fix/team-continuity` (`1ebd58e`) for state-machine and restart races now.',
      "I'm auditing the auth flow now.",
      "Let me trace the restart race.",
      'One moment, comparing the two bills.'
    ]
    for (const ack of realAcks) {
      expect(isTeamProgressOnly(ack), ack).toBe(true)
    }

    const notProgress = [
      'Confirmed: routine is active for Mon, Dec 28.',
      "Done. The PIN's made and good until Dec 30.",
      'Yes, August is still open.',
      '[NEEDS YOU]\nNeed your passcode.',
      '[FINAL]\nAll checks passed.',
      'I have the relevant details.',
      'Checking complete — found 2 issues.',
      'Reviewing https://github.com/org/repo/pull/10 now.',
      'Line 1\nLine 2'
    ]
    for (const msg of notProgress) {
      expect(isTeamProgressOnly(msg), msg).toBe(false)
    }

    // Any rich payload prevents progress-only classification even if the text looks like an ack.
    expect(isTeamProgressOnly('Checking the screenshot now.', true)).toBe(false)
  })

  it('preserves media, widgets, and richWidgets on late correlated replies (including payload-only replies)', async () => {
    const roster = makeRoster().slice(0, 3)
    const media = [{ kind: 'image' as const, path: 'grokatt://unlock/receipt.png', name: 'receipt.png' }]
    const widgets = [{ kind: 'option' as const, widgetId: 'w1', options: ['Mon 5:30 PM'], buttonStyle: 'dotted_lines' as const, baseVersion: 1 }]
    const richWidgets = [{ kind: 'grok_form' as const, widgetId: 'rw1', formKind: 'secret-request' as const, entryId: 'e1', title: 'Passcode', fields: [] }]

    let leadCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          leadCalls++
          return leadCalls === 1 ? '[HANDOFF] ["bot_hark"]\nSubmit unlock.' : '[FINAL]\nDone.'
        }
        throw new AdapterError('no-reply', 'Timed out waiting for Hark')
      }
    })

    await submitBrief('room_team', '@Dot submit unlock')
    const parked = useRooms.getState().rooms[0]!.board!.items.find((i) => i.ownerBotId === 'bot_hark')!
    expect(parked.status).toBe('background')

    // Even if text looks like a progress ack, carrying rich payload completes the item and preserves attachments!
    expect(
      forwardCorrelatedRoomReply(
        'acc_hark',
        parked.sessionId,
        'Checking the receipt attached.',
        'late_rich_1',
        undefined,
        { media, widgets, richWidgets }
      )
    ).toBe(true)

    const roomAfter = useRooms.getState().rooms[0]!
    const lateMsg = roomAfter.messages.find((m) => m.sourceMessageId === 'late_rich_1')
    expect(lateMsg).toBeDefined()
    expect(lateMsg?.media).toEqual(media)
    expect(lateMsg?.widgets).toEqual(widgets)
    expect(lateMsg?.richWidgets).toEqual(richWidgets)
    expect(roomAfter.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('done')
    await vi.waitFor(() => expect(useRooms.getState().rooms[0]?.board?.phase).toBe('done'))

    // Payload-only late reply (empty text) is also accepted and completes a background item.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => ({
        ...r,
        board: {
          ...r.board!,
          phase: 'executing',
          items: [
            {
              id: 'bg_payload_only',
              ownerBotId: 'bot_hark',
              ownerName: 'Hark',
              summary: 'Working in background',
              status: 'background',
              taskId: r.board!.taskId,
              attemptId: 'att_payload_only',
              sessionId: parked.sessionId,
              updatedAt: Date.now()
            }
          ]
        }
      }))
    }))
    expect(
      forwardCorrelatedRoomReply('acc_hark', parked.sessionId, '', 'late_payload_only', undefined, { media })
    ).toBe(true)
    const roomPayloadOnly = useRooms.getState().rooms[0]!
    const payloadOnlyMsg = roomPayloadOnly.messages.find((m) => m.sourceMessageId === 'late_payload_only')
    expect(payloadOnlyMsg?.media).toEqual(media)
    expect(roomPayloadOnly.board?.items.find((i) => i.id === 'bg_payload_only')?.status).toBe('done')
  })

  it('preserves rich payloads when a correlated callback arrives before timeout parks its conversation', async () => {
    const roster = makeRoster().slice(0, 3)
    const richWidgets = [{ kind: 'grok_form' as const, widgetId: 'rw1', formKind: 'secret-request' as const, entryId: 'e1', title: 'Passcode', fields: [] }]
    let leadCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member, message) => {
        if (member.botId === 'bot_dot') {
          return ++leadCalls === 1 ? '[HANDOFF] ["bot_hark"]\nSend card.' : '[FINAL]\nCard received.'
        }
        expect(
          forwardCorrelatedRoomReply(
            member.accountId,
            message.sessionId,
            'Checking form attached.',
            'early_rich',
            message.conversationId,
            { richWidgets }
          )
        ).toBe(true)
        throw new AdapterError('no-reply', 'Timed out waiting for provider')
      }
    })
    await submitBrief('room_team', '@Dot send card')
    const earlyMsg = useRooms.getState().rooms[0]!.messages.find((m) => m.sourceMessageId === 'early_rich')
    expect(earlyMsg?.richWidgets).toEqual(richWidgets)
    expect(useRooms.getState().rooms[0]!.board?.phase).toBe('done')
  })

  it('trusts authoritative turnLifecycle: parks 500+ char multi-line interim updates and accepts completed replies without regex false positives', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const multiLineInterim = [
      'Line 1: Pulling the complete billing history from the remote portal for all 4 lines.',
      'Line 2: Cross-referencing https://example.com/statement/2026-12 against the trade-in ledger.',
      'Line 3: Inspecting installment credit cadence across months 1 through 36 in detail.',
      'Line 4: Verifying whether payoff triggers forfeiture of remaining promotional credits.',
      'Line 5: Still running the second verification query before posting the full breakdown — hang tight while I finish collecting every line item and number.'
    ].join('\n')
    expect(multiLineInterim.length).toBeGreaterThan(500)

    let dotCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) {
            // Even though this is >500 chars, 5 lines, and contains a URL, turnLifecycle:'interim' parks it as background!
            return { text: multiLineInterim, turnLifecycle: 'interim', sessionId: 'sess_dot_1' }
          }
          return { text: '[FINAL]\nDone.', turnLifecycle: 'completed', sessionId: 'sess_dot_1' }
        }
        return { text: 'Ok', turnLifecycle: 'completed' }
      }
    })

    await submitBrief('room_team', '@Dot audit billing')
    const afterInterim = useRooms.getState().rooms[0]!
    expect(afterInterim.board?.phase).not.toBe('done')
    const dotBg = afterInterim.board?.items.find((i) => i.ownerBotId === 'bot_dot')
    expect(dotBg?.status).toBe('background')
    expect(dotBg?.expiresAt).toBeGreaterThan(Date.now())
    expect(afterInterim.board?.checkpoint?.resumeRound).toBeDefined()

    // Completed reply starting with "Checking out..." must NOT trigger a progress-only false positive for Dot/Hark/Muse.
    let harkReplies = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_hark') {
          harkReplies++
          return {
            text: 'Checking out the new repo layout worked — here are the 3 findings on auth, routing, and persistence.',
            turnLifecycle: 'completed'
          }
        }
        return { text: '[FINAL]\nSynthesized.', turnLifecycle: 'completed' }
      }
    })
    await submitBrief('room_team', '@Hark inspect the repo layout')
    const afterCompleted = useRooms.getState().rooms[0]!
    expect(harkReplies).toBeGreaterThanOrEqual(1)
    expect(afterCompleted.messages.some((m) => m.authorBotId === 'bot_hark' && m.text.includes('3 findings'))).toBe(true)
    expect(afterCompleted.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('done')
  })

  it('emits authoritative turnLifecycle from DotAdapter (stillBusy -> interim, settled -> completed) and forwards live adapter deltas/activity in rooms', async () => {
    let emitDot!: (event: DotTurnEvent) => void
    vi.stubGlobal('window', {
      electron: {
        dot: {
          onEvent: (listener: (event: DotTurnEvent) => void) => {
            emitDot = listener
            return () => {}
          },
          rpc: vi.fn(),
          authStatus: vi.fn()
        }
      }
    })
    const dotAdapter = new DotAdapter()
    const seen: IncomingMessage[] = []
    dotAdapter.onMessage((m) => seen.push(m))

    emitDot({
      type: 'stream',
      accountId: 'acc_dot',
      conversationId: 'conv_1',
      roomId: 'dot_room_1',
      messageId: 'm_interim',
      text: 'Working step 1...\nStep 2...',
      done: true,
      stillBusy: true
    })
    emitDot({
      type: 'stream',
      accountId: 'acc_dot',
      conversationId: 'conv_1',
      roomId: 'dot_room_1',
      messageId: 'm_done',
      text: 'All steps finished.',
      done: true,
      stillBusy: false
    })

    expect(seen).toHaveLength(2)
    expect(seen[0]).toMatchObject({ id: 'm_interim', turnLifecycle: 'interim' })
    expect(seen[1]).toMatchObject({ id: 'm_done', turnLifecycle: 'completed' })

    // Verify adapter.subscribe forwards message_delta and activity into liveReplies and turnProgress
    const roster = makeRoster().slice(0, 2)
    const gate = deferred<string>()
    let sentConvId = ''
    const h = setupTeamRoom({
      roster,
      enableSubscribe: true,
      handler: async (_member, msg) => {
        sentConvId = msg.conversationId
        return { text: await gate.promise, turnLifecycle: 'completed' }
      }
    })

    const run = submitBrief('room_team', '@Dot stream check')
    await vi.waitFor(() => expect(sentConvId).toBeTruthy())

    h.emitEvent({
      type: 'activity',
      accountId: 'acc_dot',
      activity: { code: 'thinking', text: 'Searching codebase', emoji: null, agentId: null, subagents: 0, busy: true }
    })
    expect(useRooms.getState().turnProgress['room_team']?.activityLabel).toBe('Searching codebase')

    h.emitEvent({
      type: 'message_delta',
      accountId: 'acc_dot',
      conversationId: sentConvId,
      messageId: 'delta_1',
      text: 'Partial streamed answer'
    })
    expect(useRooms.getState().liveReplies['room_team']?.text).toBe('Partial streamed answer')

    gate.resolve('[FINAL]\nComplete streamed answer.')
    await run
    expect(useRooms.getState().liveReplies['room_team']).toBeUndefined()
    expect(useRooms.getState().rooms[0]?.board?.phase).toBe('done')
  })

  it('replays the exact ArkBot Improv 00:34/00:36 bug: reaps 1-hour-old zombie background item on Muse, dispatches all 3 peers in parallel from mid-message [HANDOFF], records lastDispatch, and finishes [FINAL]', async () => {
    const roster: RoomMember[] = [
      { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot · Kush', cursor: 0 },
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok Bot', cursor: 0 },
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark · Kush', cursor: 0 },
      { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse · Muse', cursor: 0 }
    ]
    const peerGates = {
      bot_grok: deferred<string>(),
      bot_hark: deferred<string>(),
      bot_muse: deferred<string>()
    }
    const inFlight = new Set<string>()
    let maxConcurrency = 0
    let dotCalls = 0

    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) {
            return {
              text: [
                'I have the AT&T thread context; dispatching parallel checks across all three peers now.',
                '',
                '[CHECKPOINT]',
                '[HANDOFF] ["bot_grok","bot_hark","bot_muse"]',
                'Grok: check payoff rules.',
                'Hark: check email confirmations.',
                'Muse: verify billing cycle dates.'
              ].join('\n'),
              turnLifecycle: 'completed'
            }
          }
          return {
            text: '[FINAL]\nAll 3 peers reported in and findings are synthesized.',
            turnLifecycle: 'completed'
          }
        }
        inFlight.add(member.botId)
        maxConcurrency = Math.max(maxConcurrency, inFlight.size)
        try {
          if (member.botId === 'bot_grok') return { text: await peerGates.bot_grok.promise, turnLifecycle: 'completed' }
          if (member.botId === 'bot_hark') return { text: await peerGates.bot_hark.promise, turnLifecycle: 'completed' }
          return { text: await peerGates.bot_muse.promise, turnLifecycle: 'completed' }
        } finally {
          inFlight.delete(member.botId)
        }
      }
    })

    // Seed room with an ongoing task and a 1-hour-old zombie background item on Muse!
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => ({
        ...r,
        brief: 'Investigate AT&T bill',
        board: {
          taskId: 'task_improv',
          brief: 'Investigate AT&T bill',
          leadBotId: 'bot_dot',
          phase: 'executing',
          wave: 2,
          items: [
            {
              id: 'zombie_muse',
              ownerBotId: 'bot_muse',
              ownerName: 'Muse · Muse',
              summary: 'Working in background (delivered, awaiting reply)',
              status: 'background',
              taskId: 'task_improv',
              attemptId: 'att_zombie',
              sessionId: 'sess_muse_old',
              wave: 1,
              updatedAt: oneHourAgo
            }
          ],
          decisions: [],
          openQuestions: [],
          updatedAt: oneHourAgo
        }
      }))
    }))

    const runPromise = submitBrief('room_team', '@Dot check why nothing ran and finish the plan')

    // All 3 peers (including Muse whose zombie background item was reaped!) must run concurrently!
    await vi.waitFor(() => expect(inFlight.size).toBe(3))
    expect(maxConcurrency).toBe(3)

    const midBoard = useRooms.getState().rooms[0]!.board!
    expect(midBoard.lastDispatch).toMatchObject({
      dispatched: [
        { botId: 'bot_grok', name: 'Grok Bot' },
        { botId: 'bot_hark', name: 'Hark · Kush' },
        { botId: 'bot_muse', name: 'Muse · Muse' }
      ],
      skipped: []
    })

    peerGates.bot_grok.resolve('Grok: payoff rules confirmed.')
    peerGates.bot_hark.resolve('Hark: email receipts verified.')
    peerGates.bot_muse.resolve('Muse: billing cycle dates verified.')

    await runPromise

    const doneRoom = useRooms.getState().rooms[0]!
    expect(dotCalls).toBe(2)
    expect(doneRoom.board?.phase).toBe('done')
    expect(doneRoom.board?.items.find((i) => i.ownerBotId === 'bot_muse')?.status).toBe('done')
    expect(doneRoom.messages.at(-1)?.final).toBe(true)
  })

  it('auto-repairs once on unresolved [HANDOFF] target with roster IDs, then dispatches cleanly', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    let dotCalls = 0
    let repairPrompt = ''
    const peerCalled: string[] = []

    setupTeamRoom({
      roster,
      handler: async (member, msg) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) return '[HANDOFF] ["nonexistent_bot"]\nPlease check.'
          if (dotCalls === 2) {
            repairPrompt = msg.text
            return '[HANDOFF] ["bot_muse"]\n@Muse please check.'
          }
          return '[FINAL]\nMuse completed the check.'
        }
        peerCalled.push(member.botId)
        return 'Muse check complete.'
      }
    })

    await submitBrief('room_team', '@Dot run check')

    expect(dotCalls).toBe(3)
    expect(repairPrompt).toContain('nonexistent_bot')
    expect(repairPrompt).toContain('"bot_muse"')
    expect(peerCalled).toEqual(['bot_muse'])
    const room = useRooms.getState().rooms[0]!
    expect(room.board?.phase).toBe('done')
    expect(room.board?.lastDispatch?.dispatched).toEqual([{ botId: 'bot_muse', name: 'Muse' }])

    // If retry STILL fails with unresolved target, set visible checkpoint + notice
    let failCalls = 0
    setupTeamRoom({
      roster,
      handler: async () => {
        failCalls++
        return '[HANDOFF] ["ghost_agent"]\nTry again.'
      }
    })
    await submitBrief('room_team', '@Dot run failing handoff')
    expect(failCalls).toBe(2)
    const failedRoom = useRooms.getState().rooms[0]!
    expect(failedRoom.board?.checkpoint?.reasons[0]).toContain('Dispatch failed: unresolved targets ghost_agent')
    expect(failedRoom.messages.some((m) => m.notice && m.text.includes('ghost_agent'))).toBe(true)
  })

  it('reaps expired and sessionless background items on rehydration while keeping fresh session-bound background items alive, and extends expiry via touchBackgroundBoardItem', async () => {
    const roster = makeRoster().slice(0, 3)
    setupTeamRoom({ roster, handler: async () => '[FINAL]\nOk' })
    const now = Date.now()
    const expiredAt = now - BACKGROUND_ITEM_TTL_MS - 60_000
    const freshAt = now - 60_000

    const room = useRooms.getState().rooms[0]!
    useRooms.setState({
      rooms: [
        {
          ...room,
          board: {
            taskId: 'task_rehydrate',
            brief: 'Background longevity test',
            leadBotId: 'bot_dot',
            phase: 'executing',
            wave: 2,
            items: [
              {
                id: 'expired_item',
                ownerBotId: 'bot_muse',
                ownerName: 'Muse',
                summary: 'Stale background',
                status: 'background',
                taskId: 'task_rehydrate',
                sessionId: 'sess_muse',
                updatedAt: expiredAt,
                expiresAt: now - 10_000
              },
              {
                id: 'sessionless_item',
                ownerBotId: 'bot_dot',
                ownerName: 'Dot',
                summary: 'No session',
                status: 'background',
                taskId: 'task_rehydrate',
                updatedAt: freshAt,
                expiresAt: now + BACKGROUND_ITEM_TTL_MS
              },
              {
                id: 'fresh_item',
                ownerBotId: 'bot_hark',
                ownerName: 'Hark',
                summary: 'Active background',
                status: 'background',
                taskId: 'task_rehydrate',
                sessionId: 'sess_hark_live',
                wave: 2,
                updatedAt: freshAt,
                expiresAt: now + 5 * 60_000
              }
            ],
            decisions: [],
            openQuestions: [],
            updatedAt: freshAt
          }
        }
      ]
    })

    expect(flushRoomPersistence()).toBe(true)
    await useRooms.persist.rehydrate()

    const restoredBoard = useRooms.getState().rooms[0]!.board!
    expect(restoredBoard.items.find((i) => i.id === 'expired_item')).toMatchObject({
      status: 'failed',
      timedOut: true,
      summary: 'Timed out in background (no reply received)'
    })
    expect(restoredBoard.items.find((i) => i.id === 'sessionless_item')).toMatchObject({
      status: 'failed',
      timedOut: true
    })
    expect(restoredBoard.items.find((i) => i.id === 'fresh_item')).toMatchObject({
      status: 'background',
      sessionId: 'sess_hark_live'
    })

    // Live heartbeat extends expiresAt on matching background item
    const heartbeatNow = now + 120_000
    touchBackgroundBoardItem('acc_hark', 'sess_hark_live', heartbeatNow)
    const afterHeartbeat = useRooms.getState().rooms[0]!.board!.items.find((i) => i.id === 'fresh_item')!
    expect(afterHeartbeat.expiresAt).toBe(heartbeatNow + BACKGROUND_ITEM_TTL_MS)

    // Reap with no expired items returns exact same board reference
    const liveBoard = useRooms.getState().rooms[0]!.board!
    expect(reapExpiredBackgroundItems(liveBoard, heartbeatNow + 1000)).toBe(liveBoard)
  })

  it('handles peer [PASS] cleanly by marking board item skipped with passed:true and allowing Lead [FINAL]', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    let dotCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) return '[HANDOFF] ["bot_muse", "bot_hark"]\nCheck AT&T account and billing emails.'
          return '[FINAL]\nHark retrieved the AT&T account details; Muse passed with no access.'
        }
        if (member.botId === 'bot_muse') {
          return '[PASS] No AT&T access'
        }
        return 'Hark: Balance is $0 and device is eligible.'
      }
    })

    await submitBrief('room_team', '@Dot check AT&T eligibility')

    const room = useRooms.getState().rooms[0]!
    expect(dotCalls).toBe(2)
    const museItem = room.board?.items.find((i) => i.ownerBotId === 'bot_muse')
    expect(museItem).toMatchObject({
      status: 'skipped',
      passed: true,
      summary: 'Passed: No AT&T access'
    })
    expect(room.messages.some((m) => m.authorBotId === 'bot_muse' && m.text === 'Passed: No AT&T access')).toBe(true)
    expect(room.board?.phase).toBe('done')
    expect(room.messages.at(-1)?.final).toBe(true)
  })

  it('populates board.pendingApproval for [NEEDS YOU] and structured needs_user, persists across reload, and enforces strict taskId normalization', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    let call = 0
    setupTeamRoom({
      roster,
      handler: async () => {
        call++
        if (call === 1) {
          return '[NEEDS YOU]\nApprove sending the customer refund?'
        }
        return [
          'Ready to ship once you pick an environment.',
          '```botark-team',
          JSON.stringify({
            action: 'needs_user',
            question: 'Which environment should I deploy?',
            actionLabel: 'Deploy now',
            options: ['Staging', 'Production']
          }),
          '```'
        ].join('\n')
      }
    })

    // 1. Plain [NEEDS YOU] creates pendingApproval
    await submitBrief('room_team', '@Dot prepare customer refund')
    const afterPlain = useRooms.getState().rooms[0]!.board!
    expect(afterPlain.pendingApproval).toMatchObject({
      taskId: afterPlain.taskId,
      ownerBotId: 'bot_dot',
      ownerName: 'Dot',
      summary: 'Approve sending the customer refund?'
    })
    expect(afterPlain.pendingApproval?.id).toMatch(/^appr_/)

    // 2. Structured botark-team needs_user creates pendingApproval with actionLabel and options
    await submitBrief('room_team', '@Muse prepare release', { routingMode: 'new_goal' })
    const afterStructured = useRooms.getState().rooms[0]!.board!
    expect(afterStructured.pendingApproval).toMatchObject({
      taskId: afterStructured.taskId,
      ownerBotId: 'bot_muse',
      ownerName: 'Muse',
      summary: 'Which environment should I deploy?',
      actionLabel: 'Deploy now',
      options: ['Staging', 'Production']
    })

    // Survives JSON round-trip / normalizeRoomBoard
    const normalized = normalizeRoomBoard(JSON.parse(JSON.stringify(afterStructured)))
    expect(normalized?.pendingApproval).toEqual(afterStructured.pendingApproval)

    // Drops pendingApproval if taskId does not match board.taskId or required fields are missing
    const mismatched = normalizeRoomBoard({
      ...JSON.parse(JSON.stringify(afterStructured)),
      pendingApproval: { ...afterStructured.pendingApproval, taskId: 'wrong_task' }
    })
    expect(mismatched?.pendingApproval).toBeUndefined()

    const invalidCreatedAt = normalizeRoomBoard({
      ...JSON.parse(JSON.stringify(afterStructured)),
      pendingApproval: { ...afterStructured.pendingApproval, createdAt: Number.NaN }
    })
    expect(invalidCreatedAt?.pendingApproval).toBeUndefined()
  })

  it('resolves scoped pendingApproval strictly to ownerBotId on the same taskId, and rejects wrong approvalId or offline owner without transferring', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const statuses: Record<string, ConnectionStatus> = {
      acc_dot: 'online',
      acc_muse: 'online',
      acc_hark: 'online'
    }
    const called: Array<{ botId: string; text: string }> = []
    let turn = 0
    setupTeamRoom({
      roster,
      statuses,
      handler: async (member, msg) => {
        called.push({ botId: member.botId, text: msg.text })
        turn++
        if (turn === 1) {
          return [
            '```botark-team',
            JSON.stringify({
              action: 'needs_user',
              question: 'Pick deploy target',
              actionLabel: 'Ship',
              options: ['Staging', 'Production']
            }),
            '```'
          ].join('\n')
        }
        return '[FINAL]\nStaging release plan confirmed as approved.'
      }
    })

    await submitBrief('room_team', '@Dot prepare release')
    const pausedBoard = useRooms.getState().rooms[0]!.board!
    const approval = pausedBoard.pendingApproval!
    expect(approval.ownerBotId).toBe('bot_dot')
    const originalTaskId = pausedBoard.taskId

    // Wrong approvalId returns false and dispatches nothing
    called.length = 0
    expect(await resolveRoomPendingApproval('room_team', { approvalId: 'appr_wrong', approved: true })).toBe(false)
    expect(called).toEqual([])
    expect(useRooms.getState().rooms[0]!.board?.pendingApproval?.id).toBe(approval.id)

    // Offline owner returns false, posts visible notice, does NOT transfer to Muse/Hark
    statuses.acc_dot = 'offline'
    useBotStore.setState((s) => ({
      accounts: { ...s.accounts, acc_dot: { ...s.accounts.acc_dot!, status: 'offline' } }
    }))
    expect(await resolveRoomPendingApproval('room_team', { approvalId: approval.id, approved: true, option: 'Staging' })).toBe(false)
    expect(called).toEqual([])
    expect(useRooms.getState().rooms[0]!.board?.pendingApproval?.id).toBe(approval.id)
    expect(
      useRooms.getState().rooms[0]!.messages.some(
        (m) => m.notice && m.text === 'Cannot apply decision: Dot is offline or unavailable.'
      )
    ).toBe(true)

    // Bring owner back online -> matching approvalId dispatches strictly to ownerBotId on same taskId and clears pendingApproval
    statuses.acc_dot = 'online'
    useBotStore.setState((s) => ({
      accounts: { ...s.accounts, acc_dot: { ...s.accounts.acc_dot!, status: 'online' } }
    }))
    expect(
      await resolveRoomPendingApproval('room_team', {
        approvalId: approval.id,
        approved: true,
        option: 'Staging',
        note: 'after smoke tests'
      })
    ).toBe(true)

    expect(called.map((c) => c.botId)).toEqual(['bot_dot'])
    const finalRoom = useRooms.getState().rooms[0]!
    expect(finalRoom.messages.some((m) => m.author === 'User' && m.text === 'Approved: Staging — after smoke tests')).toBe(true)
    expect(finalRoom.board?.taskId).toBe(originalTaskId)
    expect(finalRoom.board?.pendingApproval).toBeUndefined()
    expect(finalRoom.board?.checkpoint).toBeUndefined()
    expect(finalRoom.board?.phase).toBe('done')
  })

  it('routes free-text follow-ups strictly to pendingApproval.ownerBotId and clears pendingApproval upon dispatch', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const statuses: Record<string, ConnectionStatus> = {
      acc_dot: 'online',
      acc_muse: 'online',
      acc_hark: 'online'
    }
    const called: string[] = []
    let dotTurn = 0
    setupTeamRoom({
      roster,
      statuses,
      handler: async (member) => {
        called.push(member.botId)
        if (member.botId === 'bot_dot') {
          dotTurn++
          if (dotTurn === 1) return '[NEEDS YOU]\nConfirm the account PIN?'
          return '[FINAL]\nPIN applied.'
        }
        return '[FINAL]\nOther bot.'
      }
    })

    await submitBrief('room_team', '@Dot unlock account')
    const taskId = useRooms.getState().rooms[0]!.board!.taskId
    // Even if leadBotId were switched to Muse manually, pendingApproval is still owned by Dot!
    setRoomTaskLead('room_team', 'bot_muse')
    expect(useRooms.getState().rooms[0]!.board?.pendingApproval?.ownerBotId).toBe('bot_dot')

    // When pendingApproval owner is offline, free-text continue keeps needs_user + pendingApproval intact
    statuses.acc_dot = 'offline'
    useBotStore.setState((s) => ({
      accounts: { ...s.accounts, acc_dot: { ...s.accounts.acc_dot!, status: 'offline' } }
    }))
    called.length = 0
    await submitBrief('room_team', 'yes go ahead')
    expect(called).toEqual([])
    expect(useRooms.getState().rooms[0]!.board?.checkpoint?.kind).toBe('needs_user')
    expect(useRooms.getState().rooms[0]!.board?.pendingApproval?.ownerBotId).toBe('bot_dot')

    // Bring Dot back online -> free-text substantive follow-up routes strictly to Dot (not Muse) and clears pendingApproval
    statuses.acc_dot = 'online'
    useBotStore.setState((s) => ({
      accounts: { ...s.accounts, acc_dot: { ...s.accounts.acc_dot!, status: 'online' } }
    }))
    called.length = 0
    await submitBrief('room_team', 'use PIN 4829 for the primary line')
    expect(called).toEqual(['bot_dot'])
    const finalBoard = useRooms.getState().rooms[0]!.board!
    expect(finalBoard.taskId).toBe(taskId)
    expect(finalBoard.pendingApproval).toBeUndefined()
    expect(finalBoard.phase).toBe('done')
  })

  it('supports explicit routingMode (continue, team, new_goal) bypassing prose classification deterministically', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    const called: string[] = []
    setupTeamRoom({
      roster,
      handler: async (member) => {
        called.push(member.botId)
        if (member.botId === 'bot_dot') {
          return '[FINAL]\n[DECISION] Keep SQLite WAL enabled.\nClaim: run migration script'
        }
        return `${member.name} checked this angle.`
      }
    })

    // Seed active goal led by Dot
    await submitBrief('room_team', '@Dot design storage migration')
    const originalTaskId = useRooms.getState().rooms[0]!.board!.taskId
    expect(useRooms.getState().rooms[0]!.board!.decisions).toContain('Keep SQLite WAL enabled.')

    // 1. routingMode: 'continue' with totally unrelated prose stays on Dot & same taskId!
    called.length = 0
    await submitBrief('room_team', 'what should I have for lunch?', { routingMode: 'continue' })
    expect(called).toEqual(['bot_dot'])
    expect(useRooms.getState().rooms[0]!.board!.taskId).toBe(originalTaskId)
    expect(useRooms.getState().rooms[0]!.board!.brief).toBe('@Dot design storage migration')
    expect(useRooms.getState().rooms[0]!.board!.decisions).toContain('Keep SQLite WAL enabled.')

    // 2. routingMode: 'team' runs all healthy peers while keeping the SAME taskId & decisions, then returns to Lead!
    called.length = 0
    await submitBrief('room_team', 'check this angle', { routingMode: 'team' })
    expect(new Set(called)).toEqual(new Set(['bot_dot', 'bot_muse', 'bot_hark']))
    // Dot ran in the parallel peer wave AND again as returning Lead to synthesize [FINAL]
    expect(called.filter((id) => id === 'bot_dot').length).toBeGreaterThanOrEqual(2)
    expect(useRooms.getState().rooms[0]!.board!.taskId).toBe(originalTaskId)
    expect(useRooms.getState().rooms[0]!.board!.decisions).toContain('Keep SQLite WAL enabled.')
    expect(useRooms.getState().rooms[0]!.board!.phase).toBe('done')

    // 3. routingMode: 'new_goal' with short "got it" starts a brand-new taskId + full kickoff (carrying over claims)
    called.length = 0
    await submitBrief('room_team', 'got it', { routingMode: 'new_goal' })
    expect(new Set(called)).toEqual(new Set(['bot_dot', 'bot_muse', 'bot_hark']))
    const newGoalBoard = useRooms.getState().rooms[0]!.board!
    expect(newGoalBoard.taskId).not.toBe(originalTaskId)
    expect(newGoalBoard.brief).toBe('got it')
    expect(newGoalBoard.claims?.[0]?.label).toBe('run migration script')

    // 4. [NEW TASK] prefix wins even when routingMode is 'continue'
    const beforeNewTask = newGoalBoard.taskId
    called.length = 0
    await submitBrief('room_team', '[NEW TASK] audit release notes', { routingMode: 'continue' })
    expect(useRooms.getState().rooms[0]!.board!.taskId).not.toBe(beforeNewTask)
    expect(new Set(called)).toEqual(new Set(['bot_dot', 'bot_muse', 'bot_hark']))
  })

  it('retries a failed/timed-out peer via retryRoomBoardMember and wakes the Lead to produce [FINAL]', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    let dotCalls = 0
    let harkCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) return '[HANDOFF] ["bot_muse", "bot_hark"]\nRun checks.'
          return '[FINAL]\nSynthesized after Hark recovery.'
        }
        if (member.botId === 'bot_hark') {
          harkCalls++
          if (harkCalls === 1) throw new Error('401 Unauthorized')
          return 'Hark recovered and verified the receipt.'
        }
        return 'Muse check passed.'
      }
    })

    await submitBrief('room_team', '@Dot run checks')
    const afterFailure = useRooms.getState().rooms[0]!
    expect(afterFailure.board?.phase).not.toBe('done')
    expect(afterFailure.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('failed')
    expect(dotCalls).toBe(2)

    // Retry Hark -> Hark succeeds, Lead wakes automatically and produces [FINAL]
    const retried = await retryRoomBoardMember('room_team', 'bot_hark')
    expect(retried).toBe(true)
    expect(harkCalls).toBe(2)
    expect(dotCalls).toBe(3)
    const afterRetry = useRooms.getState().rooms[0]!
    expect(afterRetry.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('done')
    expect(afterRetry.board?.phase).toBe('done')
    expect(afterRetry.messages.at(-1)?.final).toBe(true)
  })

  it('skips a stuck background peer via skipRoomBoardMemberAndResume and wakes the Lead to produce [FINAL]', async () => {
    const roster = makeRoster().slice(0, 3) // Dot, Muse, Hark
    let dotCalls = 0
    setupTeamRoom({
      roster,
      handler: async (member) => {
        if (member.botId === 'bot_dot') {
          dotCalls++
          if (dotCalls === 1) return '[HANDOFF] ["bot_muse", "bot_hark"]\nInvestigate in parallel.'
          return '[FINAL]\nProceeding with Muse findings after skipping Hark.'
        }
        if (member.botId === 'bot_hark') {
          throw new AdapterError('no-reply', 'Timed out waiting for Hark')
        }
        return 'Muse findings complete.'
      }
    })

    await submitBrief('room_team', '@Dot investigate issue')
    const afterPark = useRooms.getState().rooms[0]!
    expect(afterPark.board?.phase).not.toBe('done')
    expect(afterPark.board?.items.find((i) => i.ownerBotId === 'bot_hark')?.status).toBe('background')
    expect(dotCalls).toBe(2)

    // User clicks Skip on stuck background peer Hark -> item flips to skipped & Lead wakes to finalize
    const skipped = await skipRoomBoardMemberAndResume('room_team', 'bot_hark')
    expect(skipped).toBe(true)
    expect(dotCalls).toBe(3)
    const afterSkip = useRooms.getState().rooms[0]!
    const harkItem = afterSkip.board?.items.find((i) => i.ownerBotId === 'bot_hark')
    expect(harkItem).toMatchObject({
      status: 'skipped',
      summary: 'Skipped by user'
    })
    expect(harkItem?.expiresAt).toBeUndefined()
    expect(harkItem?.timedOut).toBeUndefined()
    expect(afterSkip.board?.phase).toBe('done')
    expect(afterSkip.messages.at(-1)?.final).toBe(true)
  })
})
