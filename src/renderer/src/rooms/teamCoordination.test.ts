import { describe, expect, it } from 'vitest'
import type { RoomBoard, RoomMember, RoomMessage } from './model'
import { applyReplyUpdatesToBoard, findBackgroundBoardItems, formatTeamBoardBlock, normalizeRoomBoard } from './teamBoard'
import {
  applyClaims,
  CLAIM_TTL_MS,
  carryOverClaims,
  claimKey,
  classifyTeamBrief,
  extractClaims,
  capabilityEvidence,
  pickRoutedResponder,
  requiredCapability
} from './teamCoordination'
import { checkpointMarker, evaluateFinalGate, upsertBoardItem } from './teamBoard'

const member = (botId: string, name: string): RoomMember => ({ botId, name } as RoomMember)
const hark = member('bot_hark', 'Hark')
const dot = member('bot_dot', 'Dot')
const grok = member('bot_grok', 'Grok Bot')

const board = (patch: Partial<RoomBoard> = {}): RoomBoard => ({
  taskId: 'task-1',
  brief: 'ship the fix',
  phase: 'executing',
  wave: 1,
  items: [],
  decisions: [],
  openQuestions: [],
  updatedAt: 1,
  ...patch
})

describe('classifyTeamBrief', () => {
  it.each([
    ['yup go ahead', 'continue'],
    ['go ahead and do the steps', 'continue'],
    ['yes go ahead and push', 'continue'],
    ['app swap done?', 'quick'],
    ['where is fhe link', 'quick'],
    ['the link is broken, fix the app', 'full'],
    ['where is the link?', 'quick'],
    ['working in background?', 'quick'],
    ["so what's the decision here? i think I have credits I mean that's the reason I got the phone", 'followup'],
    ['why did you get stuc', 'quick'],
    ["but that's exactly I want y'all to do : find a hack/strategize how to go about this", 'followup'],
    ['fix it, refer to the chats i have had so far and fix the gaps', 'followup'],
    ['[NEW TASK] fix this other app', 'full'],
    ['what should I have for lunch?', 'full'],
    ['actually, what should we have for lunch?', 'full'],
    ['anything else to improve? specifically in terms of collaboration?', 'full'],
    ['what do you all think about the platform?', 'full'],
    ['yes, everyone weigh in', 'full']
  ])('%s -> %s', (text, kind) => {
    expect(classifyTeamBrief(text, true)).toBe(kind)
  })

  it('always runs a full kickoff for the first brief in a room', () => {
    expect(classifyTeamBrief('yup go ahead', false)).toBe('full')
    expect(classifyTeamBrief('done?', false)).toBe('full')
  })

  it('defaults open-goal conversational replies to followup while preserving continue, quick, and explicit fresh goals', () => {
    const open = board({
      brief: 'Unlock Harsh AT&T phone 669-340-9846 and settle SplitWise',
      phase: 'executing',
      leadBotId: 'bot_dot',
      checkpoint: { kind: 'needs_user', at: 1, reasons: ['Which app should I check?'] }
    })
    const openFollowups = [
      'Whatsapp',
      'there. you go: 123456',
      'try 1234 or 5678',
      'got the SplitWise settled with him',
      "just received the code, that code went to Panya's number",
      "he's asking for wireless code now, what is that?",
      "so what's the decision here? i think I have credits I mean that's the reason I got the phone",
      'yes retry the unlock and draft a message for Harsh, check his recent Whatsapp',
      "even his old number didn't work",
      'still the same AT&T error',
      'also my passcode is 4321',
      "it's asking for a 6-digit PIN now",
      "that's the wrong number",
      'send it to Harsh',
      'text him the draft',
      'retry it now',
      'check his recent Whatsapp messages'
    ]
    for (const msg of openFollowups) {
      expect(classifyTeamBrief(msg, open), msg).toBe('followup')
    }
    expect(classifyTeamBrief('yup go ahead', open)).toBe('continue')
    expect(classifyTeamBrief('done yet?', open)).toBe('quick')
    expect(classifyTeamBrief("what's the decision?", open)).toBe('quick')
    expect(classifyTeamBrief("so what's the next step?", open)).toBe('quick')
    expect(classifyTeamBrief('why did you get stuc', open)).toBe('quick')
    expect(classifyTeamBrief('[NEW TASK] plan a trip to Japan', open)).toBe('full')
    expect(classifyTeamBrief('@all weigh in on this', open)).toBe('full')
    expect(classifyTeamBrief('what should we improve next for collaboration?', open)).toBe('full')
  })

  it('routes post-done referential and topic-overlapping follow-ups while keeping unrelated questions as full kickoffs', () => {
    const doneBoard = board({
      brief: 'Unlock Harsh AT&T phone 669-340-9846 and settle SplitWise',
      phase: 'done',
      leadBotId: 'bot_dot',
      items: [
        { id: 'i1', ownerBotId: 'bot_grok', ownerName: 'Grok Bot', summary: 'Submitted AT&T unlock request and checked Panya code', status: 'done', updatedAt: 2 }
      ]
    })
    const recentMessages: Array<Pick<RoomMessage, 'text' | 'authorBotId'>> = [
      { authorBotId: 'bot_dot', text: 'Drafted the WhatsApp message for Harsh about SplitWise and the 6-digit wireless passcode.' },
      { authorBotId: 'bot_grok', text: 'The verification code went to Panya number on AT&T.' }
    ]

    const postDoneFollowups = [
      'got the SplitWise settled with him',
      "just received the code, that code went to Panya's number",
      "he's asking for wireless code now, what is that?",
      'yes retry the unlock and draft a message for Harsh, check his recent Whatsapp',
      "so what's the decision here? i think I have credits I mean that's the reason I got the phone",
      "even his old number didn't work",
      'still his account is locked',
      'also the WhatsApp draft needs updating',
      "it's asking for a PIN now",
      "that's the wrong phone number",
      "they're asking for a port-out PIN",
      'send it to Harsh',
      'forward that to him',
      'unlock it with the 6-digit passcode',
      'check his recent Whatsapp'
    ]
    for (const msg of postDoneFollowups) {
      expect(classifyTeamBrief(msg, doneBoard, recentMessages), msg).toBe('followup')
    }

    const unrelatedAfterDone = [
      'what should I have for lunch?',
      'actually, what should we have for lunch?',
      'what should we improve next for collaboration?',
      'anything else to improve? specifically in terms of collaboration?',
      'what do you all think about the platform?',
      '[NEW TASK] unlock a different phone'
    ]
    for (const msg of unrelatedAfterDone) {
      expect(classifyTeamBrief(msg, doneBoard, recentMessages), msg).toBe('full')
    }
    expect(classifyTeamBrief('the link is broken, fix the app', true)).toBe('full')
  })
})

describe('pickRoutedResponder', () => {
  const messages = [{ id: 'm1', authorBotId: 'bot_grok' }] as RoomMessage[]

  it('sends a go-ahead to the previous lead', () => {
    expect(pickRoutedResponder('continue', [hark, dot, grok], board({ leadBotId: 'bot_dot' }), messages)).toBe(dot)
  })

  it('falls back to the last speaker when there was no lead', () => {
    expect(pickRoutedResponder('continue', [hark, dot, grok], board(), messages)).toBe(grok)
  })

  it('sends a status question to whoever most recently finished work', () => {
    const b = board({
      leadBotId: 'bot_dot',
      items: [
        { id: 'a', ownerBotId: 'bot_dot', ownerName: 'Dot', summary: 'x', status: 'done', updatedAt: 5 },
        { id: 'b', ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'swapped app', status: 'done', updatedAt: 9 }
      ]
    })
    expect(pickRoutedResponder('quick', [hark, dot, grok], b, messages)).toBe(hark)
  })

  it('does not move approval to another member when prior lead is offline', () => {
    expect(pickRoutedResponder('continue', [hark, grok], board({ leadBotId: 'bot_dot' }), messages)).toBeUndefined()
  })
})

describe('claims', () => {
  it('reads claim and release lines in both styles, ignoring code fences', () => {
    const text = ['Claim: swap the BotArk app', '[CLAIM] push branch feat/x', '```', 'Claim: not this', '```', '[RELEASE] old task'].join('\n')
    expect(extractClaims(text)).toEqual({ claims: ['swap the BotArk app', 'push branch feat/x'], releases: ['old task'] })
  })

  it('normalizes labels so near-duplicates collide', () => {
    expect(claimKey('Swap the BotArk app')).toBe(claimKey('swap BotArk app.'))
  })

  it('keeps the first claim and reports a conflict for the second claimer', () => {
    const first = applyClaims([], 'bot_hark', 'Hark', 'Claim: swap the BotArk app', 10)
    const second = applyClaims(first.claims, 'bot_dot', 'Dot', 'Claim: swap BotArk app', 11)
    expect(second.claims).toHaveLength(1)
    expect(second.claims[0]).toMatchObject({ ownerBotId: 'bot_hark' })
    expect(second.conflicts[0]).toContain('already claimed by Hark')
  })

  it('lets only the owner release a claim', () => {
    const first = applyClaims([], 'bot_hark', 'Hark', 'Claim: merge PR 2', 10)
    expect(applyClaims(first.claims, 'bot_dot', 'Dot', '[RELEASE] merge PR 2', 11).claims).toHaveLength(1)
    expect(applyClaims(first.claims, 'bot_hark', 'Hark', '[RELEASE] merge PR 2', 11).claims).toHaveLength(0)
  })

  it('carries live claims to the next brief and drops expired ones', () => {
    const claims = [
      { key: 'a', label: 'a', ownerBotId: 'x', ownerName: 'X', claimedAt: 0 },
      { key: 'b', label: 'b', ownerBotId: 'x', ownerName: 'X', claimedAt: CLAIM_TTL_MS }
    ]
    expect(carryOverClaims(claims, CLAIM_TTL_MS + 1).map((c) => c.key)).toEqual(['b'])
  })

  it('records claims and conflicts on the board, shows them, and survives a reload', () => {
    let b = applyReplyUpdatesToBoard(board(), 'bot_hark', 'Hark', 'Claim: swap the BotArk app\nSwapping now.', 'done', 20)
    b = applyReplyUpdatesToBoard(b, 'bot_dot', 'Dot', 'Claim: swap BotArk app', 'done', 21)
    expect(b.claims).toHaveLength(1)
    expect(b.openQuestions.some((q) => q.includes('already claimed by Hark'))).toBe(true)
    const room = { title: 'Room', brief: '', members: [hark, dot], board: b } as never
    expect(formatTeamBoardBlock(room, true)).toContain('swap the BotArk app — Hark')
    expect(normalizeRoomBoard(JSON.parse(JSON.stringify(b)))?.claims).toEqual(b.claims)
  })

  it('leaves boards without claims unchanged on reload (older clients)', () => {
    expect(normalizeRoomBoard(board())).not.toHaveProperty('claims')
  })

  it('skips non-claims and completed-status echoes in extractClaims', () => {
    const text = [
      'Claim: none',
      'Claim: none needed (read-only analysis)',
      'Claim: n/a',
      'Claim: N/A — just reviewing',
      'Claim: swap the BotArk app, done',
      'Claim: swap the BotArk app (done)',
      '[CLAIM] audit auth — done',
      'Claim: push branch feat/continuity'
    ].join('\n')
    expect(extractClaims(text)).toEqual({
      claims: ['push branch feat/continuity'],
      releases: []
    })
  })

  it('does not let one peer record a claim explicitly attributed to another member', () => {
    const museAttribution = applyClaims(
      [],
      'bot_muse',
      'Muse · Muse',
      [
        '[CLAIM] WhatsApp send to Harsh — @Hark · Kush',
        'Claim: AT&T unlock retry - @Grok Bot',
        'Claim: review bill for @Dot'
      ].join('\n'),
      10
    )
    expect(museAttribution.claims).toEqual([])
    expect(museAttribution.conflicts).toEqual([])

    // Self-attribution (full or short name) still records under the speaker.
    const harkSelf = applyClaims(
      [],
      'bot_hark',
      'Hark · Kush',
      [
        '[CLAIM] WhatsApp send to Harsh — @Hark · Kush',
        'Claim: follow up on SplitWise - @Hark'
      ].join('\n'),
      11
    )
    expect(harkSelf.claims.map((c) => c.ownerBotId)).toEqual(['bot_hark', 'bot_hark'])
  })
})

describe('late reply session correlation', () => {
  const parked = board({
    items: [
      { id: 'i1', ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'bg', status: 'background', updatedAt: 1, sessionId: 'sess_room' }
    ]
  })

  it('never completes a parked turn from a reply on a different session', () => {
    expect(findBackgroundBoardItems(parked, 'bot_hark', { sessionId: 'sess_other_chat' })).toHaveLength(0)
  })

  it('completes it only from a reply on the same session', () => {
    expect(findBackgroundBoardItems(parked, 'bot_hark', { sessionId: 'sess_room' })).toHaveLength(1)
  })

  it('does not complete a session-bound turn from a reply with no session info', () => {
    expect(findBackgroundBoardItems(parked, 'bot_hark')).toHaveLength(0)
    expect(findBackgroundBoardItems(parked, 'bot_hark', { taskId: 'task-1' })).toHaveLength(0)
  })

  it('keeps the old unique-match rule for turns parked without a session', () => {
    const legacy = board({ items: [{ ...parked.items[0]!, sessionId: undefined }] })
    expect(findBackgroundBoardItems(legacy, 'bot_hark')).toHaveLength(1)
  })

  it('keeps the session through a reload', () => {
    expect(normalizeRoomBoard(JSON.parse(JSON.stringify(parked)))?.items[0]?.sessionId).toBe('sess_room')
  })
})

describe('capability-aware routing', () => {
  const msg = (authorBotId: string | undefined, text: string): RoomMessage => ({ id: text, author: authorBotId ?? 'Kush', ...(authorBotId ? { authorBotId } : {}), text, createdAt: 1 } as RoomMessage)

  it('needs github only for repo actions', () => {
    expect(requiredCapability('Want me to merge PR #4?')).toBe('github')
    expect(requiredCapability('Want me to push the branch?')).toBe('github')
    expect(requiredCapability('Want me to book the table?')).toBeUndefined()
  })

  it('counts only produced GitHub work as evidence, not words', () => {
    const ev = capabilityEvidence(
      board({ items: [{ id: 'i1', ownerBotId: 'bot_grok', ownerName: 'Grok Bot', summary: 'x', status: 'done', updatedAt: 1, artifactUrl: 'https://github.com/a/b/pull/3' }] }),
      [
        { createdByBotId: 'bot_hark', kind: 'pr', uri: 'https://github.com/a/b/pull/4' },
        { createdByBotId: 'bot_dot', kind: 'summary' }
      ]
    )
    expect([...ev.keys()].sort()).toEqual(['bot_grok', 'bot_hark'])
  })

  it('never moves a go-ahead to another member, whatever the evidence', () => {
    const prior = board({ leadBotId: 'bot_dot' })
    const messages = [msg('bot_dot', 'Ready. Want me to merge PR #4?')]
    const evidence = new Map([['bot_hark', new Set(['github' as const])]])
    expect(pickRoutedResponder('continue', [hark, dot, grok], prior, messages, evidence, 'yup go ahead')?.botId).toBe('bot_dot')
  })

  it('uses evidence only to steer a status question, falling back to recency', () => {
    const prior = board({
      leadBotId: 'bot_dot',
      items: [{ id: 'i', ownerBotId: 'bot_dot', ownerName: 'Dot', summary: 'x', status: 'done', updatedAt: 5 }]
    })
    const evidence = new Map([['bot_hark', new Set(['github' as const])]])
    expect(pickRoutedResponder('quick', [hark, dot, grok], prior, [], evidence, 'is the PR merged?')?.botId).toBe('bot_hark')
    expect(pickRoutedResponder('quick', [hark, dot, grok], prior, [], new Map(), 'is the PR merged?')?.botId).toBe('bot_dot')
    expect(pickRoutedResponder('quick', [hark, dot, grok], prior, [], evidence, 'app swap done?')?.botId).toBe('bot_dot')
  })
})

describe('upsertBoardItem with background work', () => {
  it('updates the owner\'s foreground item and leaves a pending background item alone', () => {
    const b = board({
      items: [
        { id: 'bg', ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'long build', status: 'background', updatedAt: 1, sessionId: 's1' } as never,
        { id: 'fg', ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'go-ahead', status: 'running', updatedAt: 2 }
      ]
    })
    const next = upsertBoardItem(b, { ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'done', status: 'done', updatedAt: 3 })
    expect(next.items.find((i) => i.id === 'bg')?.status).toBe('background')
    expect(next.items.find((i) => i.id === 'fg')?.status).toBe('done')
  })
})

describe('same-agent background and foreground', () => {
  it('gives an owner whose only item is background a distinct foreground item', () => {
    const b = board({
      items: [{ id: 'bg', ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'long build', status: 'background', updatedAt: 1, sessionId: 's1' } as never]
    })
    const running = upsertBoardItem(b, { ownerBotId: 'bot_hark', ownerName: 'Hark', summary: 'go-ahead', status: 'running', updatedAt: 2 })
    expect(running.items).toHaveLength(2)
    expect(running.items.find((i) => i.id === 'bg')).toMatchObject({ status: 'background', sessionId: 's1' })
    const done = applyReplyUpdatesToBoard(running, 'bot_hark', 'Hark', 'Merged.', 'done', 3)
    expect(done.items.find((i) => i.id === 'bg')?.status).toBe('background')
    expect(done.items.filter((i) => i.ownerBotId === 'bot_hark' && i.status === 'done')).toHaveLength(1)
  })
})

describe('final gate', () => {
  const item = (ownerBotId: string, ownerName: string, status: RoomBoard['items'][number]['status'], extra: Record<string, unknown> = {}) =>
    ({ id: `${ownerBotId}-${status}`, ownerBotId, ownerName, summary: 's', status, updatedAt: 1, ...extra })

  it('accepts a final when everything is done or optionally skipped and claims have recorded evidence', () => {
    const b = board({ items: [item('bot_dot', 'Dot', 'running'), item('bot_hark', 'Hark', 'done'), item('bot_ag', 'Antigravity', 'skipped')] })
    expect(evaluateFinalGate(b, 'bot_dot', 'Merged in 4ec7d51; 3301 tests passed.', { hasRecordedEvidence: true })).toEqual({ ok: true, kind: 'checkpoint', reasons: [] })
    expect(evaluateFinalGate(b, 'bot_dot', 'Here is the answer to your question.').ok).toBe(true)
  })

  it('does not accept links or counts written only in the final as evidence', () => {
    expect(evaluateFinalGate(board(), 'bot_dot', 'Merged https://github.com/a/b/pull/4, 3301 tests passed.').reasons).toEqual(['done claim without recorded evidence'])
  })

  it('refuses a final with background, pending, failed, or required-but-skipped work', () => {
    const b = board({
      items: [
        item('bot_grok', 'Grok Bot', 'background'),
        item('bot_muse', 'Muse', 'failed'),
        item('bot_hark', 'Hark', 'pending'),
        item('bot_ag', 'Antigravity', 'skipped', { required: true })
      ]
    })
    expect(evaluateFinalGate(b, 'bot_dot', 'x').reasons).toEqual([
      'Grok Bot working in background',
      'Muse failed a required step',
      'Hark has pending work',
      'Antigravity was assigned work but was offline'
    ])
  })

  it('treats approvals waiting in BotArk as waiting on the user, and held locks or unused approvals as work in flight', () => {
    expect(evaluateFinalGate(board(), 'bot_dot', 'x', { waitingOnUser: ['Hark wants to: swap app'] })).toEqual({
      ok: false,
      kind: 'needs_user',
      reasons: ['Waiting for your approval: Hark wants to: swap app']
    })
    expect(evaluateFinalGate(board({ openQuestions: ['Merge PR #4?'] }), 'bot_dot', 'x').kind).toBe('needs_user')
    const inFlight = evaluateFinalGate(board(), 'bot_dot', 'x', { inFlight: ['Approved, not yet done: swap app'] })
    expect(inFlight).toMatchObject({ ok: false, kind: 'checkpoint' })
  })

  it('reads checkpoint markers', () => {
    expect(checkpointMarker('[CHECKPOINT]\nProgress…')).toBe('checkpoint')
    expect(checkpointMarker('[STATUS] wave done')).toBe('checkpoint')
    expect(checkpointMarker('[NEEDS YOU]\nApprove the swap?')).toBe('needs_user')
    expect(checkpointMarker('[FINAL]\nDone.')).toBeUndefined()
  })
})
