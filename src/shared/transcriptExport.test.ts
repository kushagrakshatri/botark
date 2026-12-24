import { describe, expect, it } from 'vitest'
import {
  MAX_TRANSCRIPT_EXPORT_BYTES,
  TRANSCRIPT_EXPORT_SCHEMA_VERSION,
  closeUnclosedFence,
  ensureExportExtension,
  fencedCodeBlock,
  normalizeTranscriptDocument,
  parseTranscriptExportRequest,
  sanitizeExportFilename,
  serializeTranscriptJson,
  serializeTranscriptMarkdown,
  toWellFormedText,
  utf8ByteLength,
  type TranscriptDocument,
  type TranscriptMarkdownLabels,
  type TranscriptMessage
} from './transcriptExport'

const EXPORTED_AT = Date.UTC(2026, 10, 27, 8, 35, 0)

const EN_LABELS: TranscriptMarkdownLabels = {
  dateLocale: 'en',
  exportedOn: (date) => `Exported on ${date}`,
  participants: (names) => `Participants: ${names}`,
  quote: (text) => `Quote: ${text}`,
  tools: 'Tools',
  attachments: 'Attachments',
  empty: 'No messages yet',
  final: 'Final'
}

function botDoc(messages: TranscriptMessage[]): TranscriptDocument {
  return {
    kind: 'bot',
    title: 'Assistant (Hermes)',
    exportedAt: EXPORTED_AT,
    platform: { id: 'hermes', name: 'Hermes' },
    participants: [
      { name: 'Me', role: 'user' },
      { name: 'Assistant', role: 'bot', platform: 'Hermes' }
    ],
    messages
  }
}

const formatted = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
  new Date(EXPORTED_AT)
)

describe('serializeTranscriptMarkdown', () => {
  it('renders bot chats with title, export date, participants, sender headings, quotes, tools and attachment markers', () => {
    const md = serializeTranscriptMarkdown(
      botDoc([
        {
          sender: 'Me',
          role: 'user',
          timestamp: EXPORTED_AT,
          text: 'Explain **this**.',
          quote: 'First line\nsecond line',
          attachments: [{ kind: 'file', name: 'notes.pdf', mimeType: 'application/pdf', size: 50 }]
        },
        {
          sender: 'Assistant',
          role: 'assistant',
          timestamp: EXPORTED_AT + 1000,
          text: 'Sure.',
          tools: [{ name: 'read_notes', status: 'completed', summary: 'Read 3 pages' }],
          attachments: [{ kind: 'image', name: 'chart.png', mimeType: 'image/png' }]
        }
      ]),
      EN_LABELS
    )

    expect(md.startsWith('# Assistant (Hermes)\n\n')).toBe(true)
    expect(md).toContain(`Exported on ${formatted}`)
    expect(md).toContain('Participants: Me, Assistant')
    expect(md).toContain(`### Me · ${formatted}`)
    expect(md).toContain('> Quote: First line\n> second line\n\nExplain **this**.')
    expect(md).toContain('**Attachments**\n- [Attachment: notes.pdf]')
    expect(md).toContain('**Tools**\n- read_notes (completed) — Read 3 pages')
    expect(md).toContain('**Attachments**\n- [Image]')
    expect(md.endsWith('\n')).toBe(true)
  })

  it('renders multi-member rooms with distinct senders, final marker and fenced references', () => {
    const doc: TranscriptDocument = {
      kind: 'room',
      title: 'Release Review',
      exportedAt: EXPORTED_AT,
      participants: [
        { name: 'Me', role: 'user' },
        { name: 'Ada', role: 'bot', platform: 'Hermes' },
        { name: 'Lin', role: 'bot', platform: 'Dot' }
      ],
      messages: [
        { sender: 'Me', role: 'user', timestamp: EXPORTED_AT, text: '@Ada @Lin please review' },
        { sender: 'Ada', role: 'assistant', timestamp: EXPORTED_AT + 1, text: 'Looks solid overall.' },
        {
          sender: 'Lin',
          role: 'assistant',
          timestamp: EXPORTED_AT + 2,
          text: 'Ship it.',
          final: true,
          references: [{ label: 'Ada draft', text: 'Intro\n```ts\nconst ok = true\n```\nOutro' }]
        }
      ]
    }

    const md = serializeTranscriptMarkdown(doc, EN_LABELS)
    expect(md).toContain('# Release Review')
    expect(md).toContain('Participants: Me, Ada, Lin')
    expect(md).toContain(`### Ada · `)
    expect(md).toContain(`### Lin · `)
    expect(md).toContain('· Final\n\nShip it.')
    // The reference itself holds a triple-backtick block, so the wrapper must use a longer fence.
    expect(md).toContain('[Reference: Ada draft]\n\n````\nIntro\n```ts\nconst ok = true\n```\nOutro\n````')
  })

  it('keeps fenced code blocks intact and closes an unclosed fence before the next speaker heading', () => {
    const md = serializeTranscriptMarkdown(
      botDoc([
        { sender: 'Assistant', role: 'assistant', timestamp: EXPORTED_AT, text: '```py\nprint(1)\n```' },
        { sender: 'Assistant', role: 'assistant', timestamp: EXPORTED_AT + 1, text: '````md\n```js\nnested\n```\n````' },
        { sender: 'Assistant', role: 'assistant', timestamp: EXPORTED_AT + 2, text: '```sh\necho unterminated' },
        { sender: 'Me', role: 'user', timestamp: EXPORTED_AT + 3, text: 'Next turn' }
      ]),
      EN_LABELS
    )

    expect(md).toContain('```py\nprint(1)\n```')
    expect(md).toContain('````md\n```js\nnested\n```\n````')
    expect(md).toContain('```sh\necho unterminated\n```\n\n---\n\n### Me ·')
  })

  it('never inlines base64 blobs or local paths and omits request_secret tool rows', () => {
    const md = serializeTranscriptMarkdown(
      botDoc([
        {
          sender: 'Assistant',
          role: 'assistant',
          timestamp: EXPORTED_AT,
          text: 'Here: data:image/png;base64,aW1hZ2VwYXlsb2Fk',
          tools: [{ name: 'request_secret', status: 'completed', summary: 'OPENAI_API_KEY' }],
          attachments: [{ kind: 'image', name: 'image', mimeType: 'image/png' }]
        }
      ]),
      EN_LABELS
    )

    expect(md).not.toContain('aW1hZ2VwYXlsb2Fk')
    expect(md).toContain('[inline file]')
    expect(md).not.toContain('request_secret')
    expect(md).not.toContain('OPENAI_API_KEY')
    expect(md).toContain('- [Image]')
  })

  it('handles empty transcripts and messages without timestamps', () => {
    const empty = serializeTranscriptMarkdown(botDoc([]), EN_LABELS)
    expect(empty).toBe(
      `# Assistant (Hermes)\n\nExported on ${formatted}\nParticipants: Me, Assistant\n\n---\n\n_No messages yet_\n`
    )

    const undated = serializeTranscriptMarkdown(
      botDoc([{ sender: 'Me', role: 'user', text: 'No timestamp' }]),
      EN_LABELS
    )
    expect(undated).toContain('### Me\n\nNo timestamp')
    expect(undated).not.toContain('Invalid Date')
  })

  it('preserves CJK and RTL text while replacing lone surrogates with U+FFFD', () => {
    const md = serializeTranscriptMarkdown(
      botDoc([
        { sender: 'Me', role: 'user', timestamp: EXPORTED_AT, text: '你好、世界！🎉 مرحبا بالعالم' },
        { sender: 'Assistant', role: 'assistant', timestamp: EXPORTED_AT + 1, text: 'broken \uD800 pair \uDC00 ok \uD83D\uDE00' }
      ]),
      EN_LABELS
    )

    expect(md).toContain('你好、世界！🎉 مرحبا بالعالم')
    expect(md).toContain('broken \uFFFD pair \uFFFD ok \uD83D\uDE00')
    expect(toWellFormedText(md)).toBe(md)
  })

  it('collapses newlines and control characters in headings so sender names cannot break structure', () => {
    const md = serializeTranscriptMarkdown(
      botDoc([{ sender: 'Evil\n### Injected\u0007', role: 'user', timestamp: EXPORTED_AT, text: 'hi' }]),
      EN_LABELS
    )
    expect(md).toContain(`### Evil ### Injected · ${formatted}`)
    expect(md.split('\n').filter((line) => line.startsWith('### '))).toHaveLength(1)
  })

  it('serializes 5,000 messages in order with exact structure', () => {
    const messages: TranscriptMessage[] = Array.from({ length: 5000 }, (_, index) => ({
      sender: index % 2 === 0 ? 'Me' : 'Assistant',
      role: index % 2 === 0 ? 'user' : 'assistant',
      timestamp: EXPORTED_AT + index * 1000,
      text: `Message #${index} — 内容`
    }))
    const md = serializeTranscriptMarkdown(botDoc(messages), EN_LABELS)

    expect(md.match(/^### /gm)).toHaveLength(5000)
    expect(md.indexOf('Message #0 — 内容')).toBeLessThan(md.indexOf('Message #4999 — 内容'))
    expect(md.indexOf('Message #1234 — 内容')).toBeLessThan(md.indexOf('Message #1235 — 内容'))
    expect(md.endsWith('\n')).toBe(true)
  })
})

describe('serializeTranscriptJson', () => {
  it('produces round-trip-parseable JSON with only whitelisted public fields', () => {
    const dirty = {
      ...botDoc([
        {
          sender: 'Me',
          role: 'user',
          timestamp: EXPORTED_AT,
          text: 'Hello',
          attachments: [
            {
              kind: 'file',
              name: 'notes.pdf',
              mimeType: 'application/pdf',
              size: 50,
              id: 'att-internal',
              dataBase64: 'VERY_LARGE_PAYLOAD',
              path: '/Users/private/notes.pdf'
            } as never
          ],
          tools: [
            { name: 'read_notes', status: 'completed', summary: 'ok', id: 'tool-1' } as never,
            { name: 'request_secret', status: 'completed', summary: 'API key' }
          ],
          accountId: 'acc-secret',
          sessionId: 'sess-secret',
          cursor: 42,
          apiKey: 'sk-should-never-export'
        } as never
      ]),
      accountId: 'acc-secret',
      vaultToken: 'vault-secret'
    } as TranscriptDocument

    const raw = serializeTranscriptJson(dirty)
    const parsed = JSON.parse(raw) as Record<string, unknown>

    expect(parsed).toEqual({
      schemaVersion: TRANSCRIPT_EXPORT_SCHEMA_VERSION,
      kind: 'bot',
      title: 'Assistant (Hermes)',
      exportedAt: new Date(EXPORTED_AT).toISOString(),
      platform: { id: 'hermes', name: 'Hermes' },
      participants: [
        { name: 'Me', role: 'user' },
        { name: 'Assistant', role: 'bot', platform: 'Hermes' }
      ],
      messages: [
        {
          sender: 'Me',
          role: 'user',
          timestamp: new Date(EXPORTED_AT).toISOString(),
          text: 'Hello',
          attachments: [{ kind: 'file', name: 'notes.pdf', mimeType: 'application/pdf', size: 50 }],
          tools: [{ name: 'read_notes', status: 'completed', summary: 'ok' }]
        }
      ]
    })

    for (const forbidden of [
      'VERY_LARGE_PAYLOAD',
      'acc-secret',
      'sess-secret',
      'sk-should-never-export',
      'vault-secret',
      'request_secret',
      '/Users/private',
      'att-internal'
    ]) {
      expect(raw).not.toContain(forbidden)
    }
    expect(() => JSON.parse(raw)).not.toThrow()
  })

  it('infers image attachments from mimeType and strips inline data URLs from text', () => {
    const normalized = normalizeTranscriptDocument(
      botDoc([
        {
          sender: 'Assistant',
          role: 'assistant',
          text: 'data:text/plain;base64,SGVsbG8=',
          attachments: [{ kind: 'file', name: 'shot.png', mimeType: 'image/png' }]
        }
      ])
    )
    expect(normalized.messages[0]?.attachments?.[0]?.kind).toBe('image')
    expect(normalized.messages[0]?.text).toBe('[inline file]')
  })
})

describe('fence helpers', () => {
  it('chooses a fence longer than any backtick run and closes dangling fences', () => {
    expect(fencedCodeBlock('plain')).toBe('```\nplain\n```')
    expect(fencedCodeBlock('a ``` b', 'md')).toBe('````md\na ``` b\n````')
    expect(fencedCodeBlock('`````')).toBe('``````\n`````\n``````')
    expect(closeUnclosedFence('```js\nok\n```')).toBe('```js\nok\n```')
    expect(closeUnclosedFence('~~~\nopen')).toBe('~~~\nopen\n~~~')
    expect(closeUnclosedFence('``` `inline` is not a fence')).toBe('``` `inline` is not a fence')
  })
})

describe('sanitizeExportFilename', () => {
  it('strips path traversal, separators, control characters and bidi overrides', () => {
    expect(sanitizeExportFilename('../报告 / Q4:\n?*', '.MD')).toBe('报告-Q4.md')
    expect(sanitizeExportFilename('..\\..\\etc\\passwd', 'json')).toBe('etc-passwd.json')
    expect(sanitizeExportFilename('/absolute/path/name', 'md')).toBe('absolute-path-name.md')
    expect(sanitizeExportFilename('\u0000<>', 'json')).toBe('conversation.json')
    expect(sanitizeExportFilename('invoice\u202Egpj.exe', 'md')).toBe('invoice-gpj-exe.md')
    expect(sanitizeExportFilename('lone\uD800surrogate', 'md')).toBe('lone-surrogate.md')
    expect(sanitizeExportFilename('   ...   ', 'md')).toBe('conversation.md')
  })

  it('prefixes reserved Windows device names case-insensitively', () => {
    for (const reserved of ['con', 'CON', 'prn', 'Aux', 'nul', 'com1', 'COM9', 'lpt1', 'LPT9']) {
      const result = sanitizeExportFilename(reserved, '.json')
      expect(result.startsWith('_')).toBe(true)
      expect(result.endsWith('.json')).toBe(true)
    }
    expect(sanitizeExportFilename('con', '.json')).toBe('_con.json')
    expect(sanitizeExportFilename('com0', 'json')).toBe('com0.json')
    expect(sanitizeExportFilename('console', 'json')).toBe('console.json')
  })

  it('normalizes extensions and caps UTF-8 byte length without splitting code points', () => {
    expect(sanitizeExportFilename('a', '../json')).toBe('a.json')
    expect(sanitizeExportFilename('Hermes-Reviewer-Hermes.md', 'md')).toBe('Hermes-Reviewer-Hermes.md')
    expect(sanitizeExportFilename(sanitizeExportFilename('../报告 / Q4', 'md'), 'md')).toBe('报告-Q4.md')
    expect(sanitizeExportFilename('CON.md', 'md')).toBe('_CON.md')
    expect(utf8ByteLength(sanitizeExportFilename('报'.repeat(300), 'json'))).toBeLessThan(160)
    expect(utf8ByteLength(sanitizeExportFilename('a'.repeat(500), 'md'))).toBeLessThan(160)
    expect(sanitizeExportFilename('😀'.repeat(100), 'md')).toBe('conversation.md')
    const long = sanitizeExportFilename('é'.repeat(200), 'json')
    expect(toWellFormedText(long)).toBe(long)
  })
})

describe('ensureExportExtension', () => {
  it('keeps matching extensions and replaces or appends mismatched ones', () => {
    expect(ensureExportExtension('/tmp/notes.md', 'md')).toBe('/tmp/notes.md')
    expect(ensureExportExtension('/tmp/notes.MD', 'md')).toBe('/tmp/notes.MD')
    expect(ensureExportExtension('/tmp/notes.markdown', 'md')).toBe('/tmp/notes.markdown')
    expect(ensureExportExtension('/tmp/notes', 'md')).toBe('/tmp/notes.md')
    expect(ensureExportExtension('/tmp/notes.txt', 'md')).toBe('/tmp/notes.md')
    expect(ensureExportExtension('/tmp/payload.exe', 'json')).toBe('/tmp/payload.json')
    expect(ensureExportExtension('/tmp/archive.json', 'json')).toBe('/tmp/archive.json')
    expect(ensureExportExtension('/tmp/.hidden', 'json')).toBe('/tmp/.hidden.json')
    expect(ensureExportExtension('C:\\Users\\me\\report', 'json')).toBe('C:\\Users\\me\\report.json')
    expect(ensureExportExtension('C:\\Users\\me\\report.sh', 'md')).toBe('C:\\Users\\me\\report.md')
  })
})

describe('parseTranscriptExportRequest', () => {
  it('accepts valid payloads and sanitizes the default filename', () => {
    const parsed = parseTranscriptExportRequest({ filename: '../CON', format: 'md', content: '# hi\n' })
    expect(parsed).toEqual({ ok: true, value: { filename: '_CON.md', format: 'md', content: '# hi\n' } })
  })

  it('rejects invalid formats, non-string content and oversized payloads', () => {
    expect(parseTranscriptExportRequest(null).ok).toBe(false)
    expect(parseTranscriptExportRequest([]).ok).toBe(false)
    expect(parseTranscriptExportRequest({ filename: 'a', format: 'html', content: 'x' })).toEqual({
      ok: false,
      error: 'Unsupported export format'
    })
    expect(parseTranscriptExportRequest({ filename: 'a', format: 'md', content: 12 }).ok).toBe(false)
    expect(parseTranscriptExportRequest({ filename: 5, format: 'md', content: 'x' }).ok).toBe(false)
    expect(
      parseTranscriptExportRequest({
        filename: 'a',
        format: 'md',
        content: 'x'.repeat(MAX_TRANSCRIPT_EXPORT_BYTES + 1)
      })
    ).toEqual({ ok: false, error: 'Export is too large to save' })
  })
})
