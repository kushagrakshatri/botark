import { describe, expect, it } from 'vitest'
import {
  classifyRoomReply,
  parseTeamControlDirectives,
  resolveTeamMemberTarget,
  type CollabRoom,
  type RoomMember
} from './model'

const arkBotRoster: RoomMember[] = [
  {
    botId: 'bot_dot_lead',
    accountId: 'acc_dot',
    platform: 'dot',
    name: 'Dot · kushagrakshatri16@gmail.com',
    cursor: 0
  },
  {
    botId: 'bot_my2qtin85m0t4uo',
    accountId: 'acc_grok',
    platform: 'grok',
    name: 'Grok Bot',
    cursor: 0
  },
  {
    botId: 'bot_acc_hark_my2vl7ks3i81ok6b',
    accountId: 'acc_hark',
    platform: 'hark',
    name: 'Hark · Kush',
    cursor: 0
  },
  {
    botId: 'bot_my2stlxlb4mttck',
    accountId: 'acc_muse',
    platform: 'meta-muse',
    name: 'Muse · Muse',
    cursor: 0
  }
]

function makeTeamRoom(leadBotId = 'bot_dot_lead', members = arkBotRoster): CollabRoom {
  return {
    id: 'room_improv',
    title: 'ArkBot Improv',
    brief: 'Coordinate checks across accounts',
    members,
    mode: 'team',
    limit: 8,
    messages: [],
    board: {
      taskId: 'task_improv_1',
      brief: 'Coordinate checks across accounts',
      leadBotId,
      phase: 'executing',
      wave: 2,
      items: [],
      decisions: [],
      openQuestions: [],
      updatedAt: Date.now()
    }
  }
}

describe('resolveTeamMemberTarget', () => {
  it('resolves exact botId, normalized full display name, and unambiguous short aliases', () => {
    // 1. Exact botId
    expect(resolveTeamMemberTarget('bot_my2qtin85m0t4uo', arkBotRoster)?.botId).toBe('bot_my2qtin85m0t4uo')

    // 2. Normalized full name (with or without leading @ / ＠ and variant middle dots)
    expect(resolveTeamMemberTarget('Grok Bot', arkBotRoster)?.botId).toBe('bot_my2qtin85m0t4uo')
    expect(resolveTeamMemberTarget('@Hark • Kush', arkBotRoster)?.botId).toBe('bot_acc_hark_my2vl7ks3i81ok6b')
    expect(resolveTeamMemberTarget('＠Muse・Muse', arkBotRoster)?.botId).toBe('bot_my2stlxlb4mttck')

    // 3. Unambiguous short aliases
    expect(resolveTeamMemberTarget('Grok', arkBotRoster)?.botId).toBe('bot_my2qtin85m0t4uo')
    expect(resolveTeamMemberTarget('@Grok', arkBotRoster)?.botId).toBe('bot_my2qtin85m0t4uo')
    expect(resolveTeamMemberTarget('Hark', arkBotRoster)?.botId).toBe('bot_acc_hark_my2vl7ks3i81ok6b')
    expect(resolveTeamMemberTarget('Muse', arkBotRoster)?.botId).toBe('bot_my2stlxlb4mttck')
    expect(resolveTeamMemberTarget('Dot', arkBotRoster)?.botId).toBe('bot_dot_lead')
  })

  it('refuses ambiguous short aliases when two members share the same prefix', () => {
    const ambiguousRoster: RoomMember[] = [
      { botId: 'm1', accountId: 'a1', platform: 'meta-muse', name: 'Muse · Admin', cursor: 0 },
      { botId: 'm2', accountId: 'a2', platform: 'meta-muse', name: 'Muse · Worker', cursor: 0 },
      { botId: 'd1', accountId: 'a3', platform: 'dot', name: 'Dot · Primary', cursor: 0 }
    ]
    expect(resolveTeamMemberTarget('Muse', ambiguousRoster)).toBeUndefined()
    expect(resolveTeamMemberTarget('Muse · Admin', ambiguousRoster)?.botId).toBe('m1')
    expect(resolveTeamMemberTarget('Dot', ambiguousRoster)?.botId).toBe('d1')
  })
})

describe('parseTeamControlDirectives & classifyRoomReply', () => {
  it('replays exact ArkBot Improv msg 22 ([CHECKPOINT] + mid-message [HANDOFF]) and dispatches all 3 peers', () => {
    const msg22 = [
      'I have the bill context ready; splitting the checks across the team now.',
      '',
      '[CHECKPOINT]',
      '[HANDOFF] ["bot_my2qtin85m0t4uo","bot_acc_hark_my2vl7ks3i81ok6b","bot_my2stlxlb4mttck"]',
      'Grok: verify the AT&T installment credits.',
      'Hark: check the email receipts.',
      'Muse: draft the comparison table.'
    ].join('\n')

    const parsed = parseTeamControlDirectives(msg22, arkBotRoster)
    expect(parsed.hasExplicitHandoff).toBe(true)
    expect(parsed.handoffBotIds).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_hark_my2vl7ks3i81ok6b',
      'bot_my2stlxlb4mttck'
    ])
    expect(parsed.unresolvedTargets).toEqual([])
    expect(parsed.displayText).toBe([
      'I have the bill context ready; splitting the checks across the team now.',
      '',
      '[CHECKPOINT]',
      'Grok: verify the AT&T installment credits.',
      'Hark: check the email receipts.',
      'Muse: draft the comparison table.'
    ].join('\n'))

    const classified = classifyRoomReply(msg22, 'bot_dot_lead', arkBotRoster, makeTeamRoom())
    expect(classified).toMatchObject({
      kind: 'post',
      explicitHandoff: true,
      botIds: ['bot_my2qtin85m0t4uo', 'bot_acc_hark_my2vl7ks3i81ok6b', 'bot_my2stlxlb4mttck']
    })
  })

  it('replays exact ArkBot Improv msg 24 (intro + mid-message [HANDOFF] + blank line + instructions)', () => {
    const msg24 = [
      'Kickoff wave summary is in; dispatching the parallel execution wave.',
      '',
      '[HANDOFF] ["bot_my2qtin85m0t4uo","bot_acc_hark_my2vl7ks3i81ok6b","bot_my2stlxlb4mttck"]',
      '',
      'Grok: check payoff.',
      'Hark: verify Gmail.',
      'Muse: summarize options.'
    ].join('\n')

    const parsed = parseTeamControlDirectives(msg24, arkBotRoster)
    expect(parsed.hasExplicitHandoff).toBe(true)
    expect(parsed.handoffBotIds).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_hark_my2vl7ks3i81ok6b',
      'bot_my2stlxlb4mttck'
    ])
    // Collapses excess blank lines around the removed [HANDOFF] line cleanly
    expect(parsed.displayText).toBe([
      'Kickoff wave summary is in; dispatching the parallel execution wave.',
      '',
      'Grok: check payoff.',
      'Hark: verify Gmail.',
      'Muse: summarize options.'
    ].join('\n'))
  })

  it('parses [HANDOFF] with botIds, display names, short aliases, @mention lists, and unresolved targets', () => {
    const byShortNames = parseTeamControlDirectives('[HANDOFF] ["Grok", "Hark", "Muse", "Ghost"]', arkBotRoster)
    expect(byShortNames.hasExplicitHandoff).toBe(true)
    expect(byShortNames.handoffBotIds).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_hark_my2vl7ks3i81ok6b',
      'bot_my2stlxlb4mttck'
    ])
    expect(byShortNames.unresolvedTargets).toEqual(['Ghost'])

    const byCommaMentions = parseTeamControlDirectives(
      'Splitting work:\n[HANDOFF] @Grok, @Hark, @Muse\nGo!',
      arkBotRoster
    )
    expect(byCommaMentions.hasExplicitHandoff).toBe(true)
    expect(byCommaMentions.handoffBotIds).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_hark_my2vl7ks3i81ok6b',
      'bot_my2stlxlb4mttck'
    ])
    expect(byCommaMentions.displayText).toBe('Splitting work:\nGo!')

    const bySpaceMentions = parseTeamControlDirectives(
      '[HANDOFF] @Grok @Hark @UnknownPeer\nPlease check.',
      arkBotRoster
    )
    expect(bySpaceMentions.hasExplicitHandoff).toBe(true)
    expect(bySpaceMentions.handoffBotIds).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_hark_my2vl7ks3i81ok6b'
    ])
    expect(bySpaceMentions.unresolvedTargets).toEqual(['UnknownPeer'])
  })

  it('parses structured ```botark-team``` and [TEAM_ACTION] JSON blocks and ignores malformed JSON', () => {
    const dispatchMsg = [
      'Dispatching structured tasks.',
      '',
      '```botark-team',
      JSON.stringify({
        action: 'dispatch',
        targets: [
          'Grok',
          { botId: 'Hark', task: 'Audit Gmail receipts' },
          { botId: 'missing_bot', task: 'Should be unresolved' }
        ]
      }),
      '```'
    ].join('\n')

    const parsedDispatch = parseTeamControlDirectives(dispatchMsg, arkBotRoster)
    expect(parsedDispatch.hasExplicitHandoff).toBe(true)
    expect(parsedDispatch.structuredAction).toBe('dispatch')
    expect(parsedDispatch.handoffBotIds).toEqual(['bot_my2qtin85m0t4uo', 'bot_acc_hark_my2vl7ks3i81ok6b'])
    expect(parsedDispatch.unresolvedTargets).toEqual(['missing_bot'])
    expect(parsedDispatch.targetTasks).toEqual({
      bot_acc_hark_my2vl7ks3i81ok6b: 'Audit Gmail receipts'
    })
    expect(parsedDispatch.displayText).toBe('Dispatching structured tasks.')

    const finalMsg = [
      '```json botark-team',
      '{"action":"final","summary":"All findings verified."}',
      '```'
    ].join('\n')
    const classifiedFinal = classifyRoomReply(finalMsg, 'bot_dot_lead', arkBotRoster, makeTeamRoom())
    expect(classifiedFinal).toEqual({
      kind: 'final',
      text: 'All findings verified.'
    })

    const needsUserMsg = [
      'Waiting on user approval before @Grok acts.',
      '[TEAM_ACTION] {"action":"needs_user","question":"Proceed with unlock?","actionLabel":"Approve","options":["Yes","No"]}'
    ].join('\n')
    const classifiedNeedsUser = classifyRoomReply(needsUserMsg, 'bot_dot_lead', arkBotRoster, makeTeamRoom())
    expect(classifiedNeedsUser).toEqual({
      kind: 'post',
      text: 'Waiting on user approval before @Grok acts.',
      botIds: [],
      needsUser: {
        question: 'Proceed with unlock?',
        actionLabel: 'Approve',
        options: ['Yes', 'No']
      }
    })

    const passMsg = '```botark-team\n{"action":"pass","reason":"No billing access"}\n```'
    const parsedPass = parseTeamControlDirectives(passMsg, arkBotRoster)
    expect(parsedPass.passed).toBe(true)
    expect(parsedPass.passReason).toBe('No billing access')
    expect(parsedPass.structuredAction).toBe('pass')

    const malformed = 'Here is broken JSON:\n```botark-team\n{not valid json\n```\nStill visible.'
    const parsedMalformed = parseTeamControlDirectives(malformed, arkBotRoster)
    expect(parsedMalformed.hasExplicitHandoff).toBe(false)
    expect(parsedMalformed.structuredAction).toBeUndefined()
    expect(parsedMalformed.displayText).toBe(malformed)
  })

  it('recognizes [PASS] lines and ignores fenced or blockquoted directives', () => {
    const pass = parseTeamControlDirectives('[PASS] No AT&T or Gmail access', arkBotRoster)
    expect(pass.passed).toBe(true)
    expect(pass.passReason).toBe('No AT&T or Gmail access')

    const barePass = parseTeamControlDirectives('[PASS]', arkBotRoster)
    expect(barePass.passed).toBe(true)
    expect(barePass.passReason).toBeUndefined()

    const fencedAndQuoted = [
      '> [HANDOFF] ["Grok", "Hark"]',
      '> [PASS] quoted example',
      '```ts',
      '[HANDOFF] ["Grok"]',
      '[PASS] inside ts fence',
      '```',
      '~~~',
      '[TEAM_ACTION] {"action":"dispatch","targets":["Muse"]}',
      '~~~',
      'Ordinary reply only.'
    ].join('\n')
    const parsedIgnored = parseTeamControlDirectives(fencedAndQuoted, arkBotRoster)
    expect(parsedIgnored.hasExplicitHandoff).toBe(false)
    expect(parsedIgnored.handoffBotIds).toEqual([])
    expect(parsedIgnored.passed).toBe(false)
    expect(parsedIgnored.structuredAction).toBeUndefined()
    expect(parsedIgnored.displayText).toBe(fencedAndQuoted)
  })
})
