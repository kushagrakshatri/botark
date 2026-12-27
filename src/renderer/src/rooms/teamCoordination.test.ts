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
  it('routes solely on explicit intent, independent of prose and prior phase', () => {
    for (const prior of [board({ phase: 'executing' }), board({ phase: 'done' })]) {
      for (const text of ['yes go ahead', 'done?', 'what should we eat?', '继续', '@all weigh in']) {
        expect(classifyTeamBrief(text, prior)).toBe('followup')
        expect(classifyTeamBrief(text, prior, [], 'new')).toBe('full')
        expect(classifyTeamBrief(text, prior, [], 'status')).toBe('quick')
        expect(classifyTeamBrief(text, prior, [], 'continue')).toBe('continue')
      }
      expect(classifyTeamBrief('[NEW TASK] eat lunch', prior)).toBe('full')
    }
    expect(classifyTeamBrief('anything', false)).toBe('full')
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
  it('accepts exact JSON resource IDs only, ignoring prose and fenced examples', () => {
    const text = ['Claim: swap app', '[CLAIM] "git:feat/x"', '```', '[CLAIM] "ignored"', '```', '[RELEASE] "old"'].join('\n')
    expect(extractClaims(text)).toEqual({ claims: ['git:feat/x'], releases: ['old'] })
    expect(claimKey('Swap app')).not.toBe(claimKey('swap app'))
  })
  it('keeps the first claim and permits release only by the actual speaker ID', () => {
    const first = applyClaims([], 'bot_hark', 'Hark', '[CLAIM] "git:feat/x"', 10)
    const second = applyClaims(first.claims, 'bot_dot', 'Dot', '[CLAIM] "git:feat/x"', 11)
    expect(second.claims).toHaveLength(1)
    expect(second.conflicts[0]).toContain('already claimed by Hark')
    expect(applyClaims(first.claims, 'bot_dot', 'Dot', '[RELEASE] "git:feat/x"', 11).claims).toHaveLength(1)
    expect(applyClaims(first.claims, 'bot_hark', 'Hark', '[RELEASE] "git:feat/x"', 11).claims).toHaveLength(0)
  })

  it('carries live claims to the next brief and drops expired ones', () => {
    const claims = [
      { key: 'a', label: 'a', ownerBotId: 'x', ownerName: 'X', claimedAt: 0 },
      { key: 'b', label: 'b', ownerBotId: 'x', ownerName: 'X', claimedAt: CLAIM_TTL_MS }
    ]
    expect(carryOverClaims(claims, CLAIM_TTL_MS + 1).map((c) => c.key)).toEqual(['b'])
  })

  it('records claims and conflicts on the board, shows them, and survives a reload', () => {
    let b = applyReplyUpdatesToBoard(board(), 'bot_hark', 'Hark', '[CLAIM] "swap the BotArk app"\nSwapping now.', 'done', 20)
    b = applyReplyUpdatesToBoard(b, 'bot_dot', 'Dot', '[CLAIM] "swap the BotArk app"', 'done', 21)
    expect(b.claims).toHaveLength(1)
    expect(b.openQuestions.some((q) => q.includes('already claimed by Hark'))).toBe(true)
    const room = { title: 'Room', brief: '', members: [hark, dot], board: b } as never
    expect(formatTeamBoardBlock(room, true)).toContain('swap the BotArk app — Hark')
    expect(normalizeRoomBoard(JSON.parse(JSON.stringify(b)))?.claims).toEqual(b.claims)
  })

  it('leaves boards without claims unchanged on reload (older clients)', () => {
    expect(normalizeRoomBoard(board())).not.toHaveProperty('claims')
  })

  it('never derives claims or owners from descriptions or attributed prose', () => {
    expect(extractClaims('Claim: none\n[CLAIM] action by @Hark\n[CLAIM] {"owner":"Hark","target":"app"}')).toEqual({ claims: [], releases: [] })
    expect(applyClaims([], 'bot_muse', 'Muse', '[CLAIM] "app:release"', 10).claims[0]?.ownerBotId).toBe('bot_muse')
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
    expect(requiredCapability('Want me to merge PR #4?')).toBeUndefined()
    expect(requiredCapability('Want me to push the branch?')).toBeUndefined()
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
    expect(pickRoutedResponder('quick', [hark, dot, grok], prior, [], evidence, 'is the PR merged?')?.botId).toBe('bot_dot')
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
    expect(evaluateFinalGate(board(), 'bot_dot', '[FINAL] {"evidence":["https://github.com/a/b/pull/4"]}\nMerged.').reasons).toEqual(['done claim without recorded evidence'])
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
