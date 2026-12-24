import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import type { CollabRoom } from '@/rooms/model'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import {
  buildConversationJson,
  buildConversationMarkdown,
  buildPeerRoomJson,
  buildPeerRoomMarkdown,
  buildRoomFinalTranscript,
  buildRoomJson,
  buildRoomMarkdown,
  sanitizeExportFilename
} from './conversationExport'
import { serializeTranscriptMarkdown } from '@shared/transcriptExport'
import { transcriptMarkdownLabels } from './conversationExport'

const date = new Date('2026-11-27T08:35:00Z')
const bot = { id: 'b', name: 'Assistant', platformId: 'hermes' } as const
const base = { botId: 'b', accountId: 'account', createdAt: date.getTime() }
const messages: ChatMessage[] = [
  {
    ...base,
    id: '1',
    role: 'user',
    text: 'Explain **this**.',
    replyQuote: 'First line\nsecond line',
    attachments: [{ id: 'f', name: 'notes.pdf', size: 50, mimeType: 'application/pdf', dataBase64: 'VERY_LARGE_PAYLOAD' }]
  },
  {
    ...base,
    id: '2',
    role: 'bot',
    text: '',
    media: [{ kind: 'file', path: '/work/report.txt' }, { kind: 'image', path: '/work/secret/chart.png' }],
    tools: [
      { id: 't', name: 'read_notes', status: 'completed', summary: 'Read 3 pages' },
      { id: 's', name: 'request_secret', status: 'completed', summary: 'OPENAI_API_KEY' }
    ]
  }
]

describe('conversation exports', () => {
  it('formats the title, dates, speaker turns, multiline quotes, tool summaries and attachment markers', () => {
    const md = buildConversationMarkdown(bot, 'Hermes', messages, 'en', date)
    const formatted = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    expect(md).toContain('# Assistant (Hermes)')
    expect(md).toContain(`Exported on ${formatted}`)
    expect(md).toContain('Participants: Me, Assistant')
    expect(md).toContain(`### Me · ${formatted}`)
    expect(md).toContain(`### Assistant · ${formatted}`)
    expect(md).toContain('> Quote: First line\n> second line\n\nExplain **this**.')
    expect(md).toContain('- read_notes (completed) — Read 3 pages')
    expect(md).toContain('- [Attachment: notes.pdf]')
    expect(md).toContain('- [Attachment: report.txt]')
    expect(md).toContain('- [Image]')
    expect(md).not.toContain('VERY_LARGE_PAYLOAD')
    expect(md).not.toContain('/work/secret')
    expect(md).not.toContain('request_secret')
    expect(buildConversationMarkdown(bot, 'Hermes', messages.slice(1), 'en', date)).not.toContain('notes.pdf')
  })

  it('exports whitelisted public fields only and never mutates source attachments', () => {
    const output = buildConversationJson(bot, 'Hermes', messages, date)
    const parsed = JSON.parse(output) as Record<string, unknown>

    expect(parsed).toEqual({
      schemaVersion: 2,
      kind: 'bot',
      title: 'Assistant (Hermes)',
      exportedAt: date.toISOString(),
      platform: { id: 'hermes', name: 'Hermes' },
      participants: [
        { name: 'Me', role: 'user' },
        { name: 'Assistant', role: 'bot', platform: 'Hermes' }
      ],
      messages: [
        {
          sender: 'Me',
          role: 'user',
          timestamp: date.toISOString(),
          text: 'Explain **this**.',
          quote: 'First line\nsecond line',
          attachments: [{ kind: 'file', name: 'notes.pdf', mimeType: 'application/pdf', size: 50 }]
        },
        {
          sender: 'Assistant',
          role: 'assistant',
          timestamp: date.toISOString(),
          text: '',
          attachments: [
            { kind: 'file', name: 'report.txt' },
            { kind: 'image', name: 'chart.png' }
          ],
          tools: [{ name: 'read_notes', status: 'completed', summary: 'Read 3 pages' }]
        }
      ]
    })
    expect(messages[0]?.attachments?.[0]?.dataBase64).toBe('VERY_LARGE_PAYLOAD')
    for (const secret of ['account', 'VERY_LARGE_PAYLOAD', '/work/', 'request_secret']) {
      expect(output).not.toContain(secret)
    }
  })

  it('drops rich widgets, internal ids and inline data URLs from JSON and Markdown', () => {
    const msg: ChatMessage = {
      ...messages[1]!,
      agentId: 'agent-internal',
      scheduleId: 'sched-internal',
      text: 'see data:image/png;base64,aW1hZ2U=',
      richWidgets: [
        { kind: 'session_card', widgetId: 'w', cardType: 'vault', title: 'Vault', taskId: 'task-secret', previewSha256: 'sha' }
      ],
      media: [{ kind: 'image', path: 'data:image/png;base64,aW1hZ2U=' }]
    }
    const exported = JSON.parse(buildConversationJson(bot, 'Hermes', [msg], date)).messages[0]
    expect(exported.text).toBe('see [inline file]')
    expect(exported.richWidgets).toBeUndefined()
    expect(exported.agentId).toBeUndefined()
    expect(exported.attachments).toEqual([{ kind: 'image', name: 'image' }])
    expect(buildConversationMarkdown(bot, 'Hermes', [msg], 'en', date)).not.toContain('aW1hZ2U=')
  })

  it('exports room members, timestamps and final answers without session identifiers or cursors', () => {
    const room: CollabRoom = {
      id: 'r',
      title: 'Team',
      mode: 'auto',
      limit: 3,
      brief: 'Review',
      finalId: 'final',
      members: [
        { botId: 'b', name: 'Assistant', platform: 'hermes', accountId: 'account', cursor: 22, sessionId: 'private-session' }
      ],
      messages: [
        { id: 'u1', author: 'User', text: 'Please review', createdAt: date.getTime() },
        {
          id: 'final',
          author: 'Assistant',
          authorBotId: 'b',
          text: '[FINAL] Done',
          final: true,
          createdAt: date.getTime() + 1000,
          references: [{ label: 'draft', text: 'text' }],
          mediaSource: { accountId: 'account', platform: 'hermes', sessionId: 'private-session' }
        }
      ]
    }

    const json = buildRoomJson(room, date)
    const parsed = JSON.parse(json)
    expect(parsed.room).toBeUndefined()
    expect(parsed.kind).toBe('room')
    expect(parsed.title).toBe('Team')
    expect(parsed.participants).toEqual([
      { name: 'Me', role: 'user' },
      { name: 'Assistant', role: 'bot', platform: 'Hermes' }
    ])
    expect(parsed.messages[1]).toMatchObject({
      sender: 'Assistant',
      role: 'assistant',
      text: 'Done',
      final: true,
      references: [{ label: 'draft', text: 'text' }]
    })
    for (const forbidden of ['private-session', 'mediaSource', 'cursor', 'accountId', 'botId']) {
      expect(json).not.toContain(forbidden)
    }

    const md = buildRoomMarkdown(room, 'en', date)
    expect(md).toContain('# Team')
    expect(md).toContain('Participants: Me, Assistant')
    expect(md).toContain('· Final\n\nDone')
    expect(md).toContain('[Reference: draft]\n\n```\ntext\n```')
  })

  it('reduces paths and URIs in media.name to safe basenames for both bot and room exports', () => {
    const leakyMedia: ChatMessage['media'] = [
      { kind: 'file', name: '/home/vm/work/out.csv', path: '/home/vm/work/out.csv' },
      { kind: 'file', name: 'C:\\Users\\alice\\secret\\report.pdf', path: 'C:\\Users\\alice\\secret\\report.pdf' },
      { kind: 'image', name: 'file:///Users/alice/Pictures/private.png', path: 'file:///Users/alice/Pictures/private.png' },
      { kind: 'file', name: 'harkatt://bucket/opaque', path: 'harkatt://bucket/opaque' }
    ]
    const forbidden = [
      '/home/vm',
      'vm/work',
      'C:\\Users',
      'Users\\alice',
      'alice/secret',
      'file://',
      '/Users/alice',
      'Pictures/',
      'harkatt://',
      'bucket/opaque'
    ]

    const botMsg: ChatMessage = { ...base, id: 'leak', role: 'bot', text: 'files', media: leakyMedia }
    const botMd = buildConversationMarkdown(bot, 'Hermes', [botMsg], 'en', date)
    const botJson = buildConversationJson(bot, 'Hermes', [botMsg], date)
    const room: CollabRoom = {
      id: 'r-leak',
      title: 'Leak check',
      mode: 'auto',
      limit: 2,
      brief: '',
      members: [{ botId: 'b', name: 'Assistant', platform: 'hermes', accountId: 'account', cursor: 0 }],
      messages: [{ id: 'rm-leak', author: 'Assistant', authorBotId: 'b', text: 'files', createdAt: date.getTime(), media: leakyMedia }]
    }
    const roomMd = buildRoomMarkdown(room, 'en', date)
    const roomJson = buildRoomJson(room, date)

    for (const output of [botMd, roomMd]) {
      expect(output).toContain('- [Attachment: out.csv]')
      expect(output).toContain('- [Attachment: report.pdf]')
      expect(output).toContain('- [Image]')
      expect(output).toContain('- [Attachment: attachment]')
    }
    for (const output of [botJson, roomJson]) {
      const names = JSON.parse(output).messages[0].attachments.map((file: { name: string }) => file.name)
      expect(names).toEqual(['out.csv', 'report.pdf', 'private.png', 'attachment'])
    }
    for (const output of [botMd, botJson, roomMd, roomJson]) {
      for (const secret of forbidden) expect(output, secret).not.toContain(secret)
    }
  })

  it('sanitizes single-final-message room exports through the shared pipeline', () => {
    const room: CollabRoom = {
      id: 'r-final',
      title: 'Team',
      mode: 'auto',
      limit: 2,
      brief: '',
      finalId: 'fin',
      members: [{ botId: 'b', name: 'Assistant', platform: 'hermes', accountId: 'account', cursor: 0 }],
      messages: [
        { id: 'u1', author: 'User', text: 'go', createdAt: date.getTime() },
        {
          id: 'fin',
          author: 'Assistant',
          authorBotId: 'b',
          text: '[FINAL] pic data:image/png;base64,aW1hZ2U= bell\u0007 lone\uD800\n```sh\nunterminated',
          final: true,
          createdAt: date.getTime() + 1000
        }
      ]
    }
    const doc = buildRoomFinalTranscript(room, 'fin', 'en', date)
    expect(doc.messages).toHaveLength(1)
    const md = serializeTranscriptMarkdown(doc, transcriptMarkdownLabels('en'))
    expect(md).not.toContain('aW1hZ2U=')
    expect(md).toContain('[inline file]')
    expect(md).not.toContain('\u0007')
    expect(md).toContain('lone\uFFFD')
    expect(md.endsWith('```sh\nunterminated\n```\n')).toBe(true)
  })

  it('exports locally displayed PeerSync room transcripts read-only without peer fingerprints or cert ids', () => {
    const room: Pick<PeerRoomView, 'title' | 'members' | 'bots'> = {
      title: '设计评审群',
      members: [
        { peerId: 'abcdef1234567890', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true },
        { peerId: '9988776655443322', role: 'member', joinedEpoch: 1, label: null, linked: false }
      ],
      bots: [{ botRef: 'botref-secret', ownerPeerId: 'abcdef1234567890', certId: 'cert-secret', displayName: 'Gemini 纪要员' }]
    }
    const transcript: PeerRoomMessageView[] = [
      { id: 'm1', roomId: 'r1', epoch: 1, lamport: 1, from: 'abcdef1234567890', body: '大家好', at: date.getTime(), direction: 'out' },
      {
        id: 'm2',
        roomId: 'r1',
        epoch: 1,
        lamport: 2,
        from: '9988776655443322',
        botName: 'Gemini 纪要员',
        body: '已记录要点',
        at: date.getTime() + 1000,
        direction: 'in',
        certId: 'cert-secret'
      },
      { id: 'm3', roomId: 'r1', epoch: 1, lamport: 3, from: '9988776655443322', body: '收到', at: date.getTime() + 2000, direction: 'in' }
    ]

    const md = buildPeerRoomMarkdown(room, transcript, 'en', date)
    expect(md).toContain('# 设计评审群')
    expect(md).toContain('Participants: Me, Ada, 99887766, Gemini 纪要员')
    expect(md).toContain('### Me ·')
    expect(md).toContain('### Gemini 纪要员 ·')
    expect(md).toContain('### 99887766 ·')
    expect(md).toContain('大家好')
    expect(md).not.toContain('cert-secret')

    const json = buildPeerRoomJson(room, transcript, date)
    expect(JSON.parse(json).kind).toBe('peer-room')
    for (const forbidden of ['cert-secret', 'botref-secret', 'lamport', 'epoch', 'roomId']) {
      expect(json).not.toContain(forbidden)
    }
  })
})

describe('sanitizeExportFilename', () => {
  it('preserves readable Unicode names, strips path and control characters and normalizes extensions', () => {
    expect(sanitizeExportFilename('../报告 / Q4:\n?*', '.MD')).toBe('报告-Q4.md')
    expect(sanitizeExportFilename('\u0000<>', 'json')).toBe('conversation.json')
    expect(sanitizeExportFilename('con', '.json')).toBe('_con.json')
    expect(sanitizeExportFilename('a', '../json')).toBe('a.json')
    expect(Buffer.byteLength(sanitizeExportFilename('报'.repeat(300), 'json'))).toBeLessThan(256)
  })
})
