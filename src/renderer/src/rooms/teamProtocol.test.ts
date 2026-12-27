import { describe, expect, it } from 'vitest'
import {
  classifyRoomReply,
  isFinal,
  normalizeMentionName,
  resolveTeamMemberTarget,
  stripFinalPrefix,
  type CollabRoom,
  type RoomMember
} from './model'

const arkBotRoster: RoomMember[] = [
  { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok Bot', cursor: 0 },
  { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', cursor: 0 },
  { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse · Muse', cursor: 0 },
  { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot · kushagrakshatri', cursor: 0 }
]

const teamRoom: CollabRoom = {
  id: 'room_ark',
  title: 'ArkBot Improv',
  brief: 'Team v3 orchestration',
  members: arkBotRoster,
  messages: [],
  mode: 'team',
  limit: 8
}

describe('resolveTeamMemberTarget (display / mention resolution)', () => {
  it('resolves exact botId, full display name, and unambiguous short aliases', () => {
    expect(resolveTeamMemberTarget('bot_grok', arkBotRoster)?.botId).toBe('bot_grok')
    expect(resolveTeamMemberTarget('@Grok Bot', arkBotRoster)?.botId).toBe('bot_grok')
    expect(resolveTeamMemberTarget('Grok', arkBotRoster)?.botId).toBe('bot_grok')
    expect(resolveTeamMemberTarget('@Muse', arkBotRoster)?.botId).toBe('bot_muse')
    expect(resolveTeamMemberTarget('Dot', arkBotRoster)?.botId).toBe('bot_dot')
    expect(resolveTeamMemberTarget('Hark', arkBotRoster)?.botId).toBe('bot_hark')
    expect(resolveTeamMemberTarget('Ghost', arkBotRoster)).toBeUndefined()
  })

  it('rejects ambiguous short aliases', () => {
    const ambiguousRoster: RoomMember[] = [
      { botId: 'bot_a', accountId: 'a', platform: 'meta-muse', name: 'Muse · Alpha', cursor: 0 },
      { botId: 'bot_b', accountId: 'b', platform: 'meta-muse', name: 'Muse · Beta', cursor: 0 }
    ]
    expect(resolveTeamMemberTarget('Muse', ambiguousRoster)).toBeUndefined()
    expect(resolveTeamMemberTarget('Muse · Alpha', ambiguousRoster)?.botId).toBe('bot_a')
  })

  it('normalizes mention names consistently (including full-width @ and variant middle dots)', () => {
    expect(normalizeMentionName('  Muse  ·  Alpha ')).toBe('muse·alpha')
    expect(resolveTeamMemberTarget('@Muse • Muse', arkBotRoster)?.botId).toBe('bot_muse')
    expect(resolveTeamMemberTarget('＠Muse・Muse', arkBotRoster)?.botId).toBe('bot_muse')
  })
})

describe('Non-team (auto) room reply classification still live', () => {
  const autoRoom: CollabRoom = {
    id: 'room_auto',
    title: 'Auto Room',
    brief: 'Audit both files',
    members: arkBotRoster,
    messages: [],
    mode: 'auto',
    limit: 8
  }

  it('recognizes [FINAL] on its own line after a short intro sentence while ignoring fenced and quoted examples', () => {
    const introFinal = "I'll audit both files alone.\n\n[FINAL]\nBoth modules are clean and consistent."
    expect(isFinal(introFinal)).toBe(true)
    expect(stripFinalPrefix(introFinal)).toBe("I'll audit both files alone.\n\nBoth modules are clean and consistent.")
    expect(classifyRoomReply(introFinal, 'bot_dot', arkBotRoster, autoRoom)).toEqual({
      kind: 'final',
      text: introFinal
    })

    const fencedFinal = 'Here is the protocol format:\n```\n[FINAL]\nDone.\n```'
    expect(isFinal(fencedFinal)).toBe(false)
    expect(stripFinalPrefix(fencedFinal)).toBe(fencedFinal)

    const quotedFinal = '> [FINAL]\n> Quoted example only.'
    expect(isFinal(quotedFinal)).toBe(false)

    const handoffThenFinal = '[HANDOFF] ["bot_muse"]\n[FINAL]\n@Muse please review.'
    expect(isFinal(handoffThenFinal)).toBe(false)
    expect(classifyRoomReply(handoffThenFinal, 'bot_dot', arkBotRoster, autoRoom)).toEqual({
      kind: 'post',
      text: '[FINAL]\n@Muse please review.',
      botIds: ['bot_muse']
    })
  })
})

describe('Team v3: prose control tags never drive control flow', () => {
  it('treats [HANDOFF], [FINAL], [CHECKPOINT], [LEAD], [PASS], and botark-team blocks as plain content in Team rooms', () => {
    const samples = [
      '[HANDOFF] ["bot_grok", "bot_hark"]\nPlease review this branch.',
      'Intro line first.\n\n[HANDOFF] @Grok, @Hark, @Muse',
      '[FINAL]\nShip it right now.',
      '[CHECKPOINT]\nWaiting on background work.',
      '[LEAD] @Dot\nI nominate Dot.',
      '[PASS] No access.',
      '```botark-team\n{"action":"dispatch","targets":["bot_hark"]}\n```'
    ]

    for (const sample of samples) {
      const classified = classifyRoomReply(sample, 'bot_dot', arkBotRoster, teamRoom)
      expect(classified).toEqual({
        kind: 'post',
        text: sample,
        botIds: []
      })
    }
  })
})
