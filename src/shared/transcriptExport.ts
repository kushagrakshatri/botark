export const TRANSCRIPT_EXPORT_CHANNEL = 'botark:transcript-export:save'

export const TRANSCRIPT_EXPORT_FORMATS = ['md', 'json'] as const
export type TranscriptExportFormat = (typeof TRANSCRIPT_EXPORT_FORMATS)[number]

/** Upper bound on a single export payload accepted over IPC (64 MiB of UTF-8 text). */
export const MAX_TRANSCRIPT_EXPORT_BYTES = 64 * 1024 * 1024

export const TRANSCRIPT_EXPORT_SCHEMA_VERSION = 2

export interface TranscriptExportSaveRequest {
  /** Desired file name; the main process sanitizes it and enforces the format extension. */
  filename: string
  format: TranscriptExportFormat
  content: string
}

export type TranscriptExportSaveResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled: false; filePath: string; filename: string; byteLength: number }
  | { ok: false; canceled: false; error: string }

export interface TranscriptExportBridge {
  save(request: TranscriptExportSaveRequest): Promise<TranscriptExportSaveResult>
}

export type TranscriptKind = 'bot' | 'room' | 'peer-room'
export type TranscriptMessageRole = 'user' | 'assistant' | 'member' | 'system'
export type TranscriptParticipantRole = 'user' | 'bot' | 'member'

/** Public, whitelisted transcript shapes. Internal ids, cursors, tokens and local paths never enter these. */
export interface TranscriptParticipant {
  name: string
  role: TranscriptParticipantRole
  platform?: string
}

export interface TranscriptAttachment {
  kind: 'image' | 'file'
  name: string
  mimeType?: string
  size?: number
}

export interface TranscriptToolCall {
  name: string
  status: string
  summary?: string
}

export interface TranscriptReference {
  label: string
  text: string
}

export interface TranscriptMessage {
  sender: string
  role: TranscriptMessageRole
  /** Epoch milliseconds; omitted when the source message carries no usable timestamp. */
  timestamp?: number
  text: string
  quote?: string
  attachments?: TranscriptAttachment[]
  tools?: TranscriptToolCall[]
  references?: TranscriptReference[]
  final?: boolean
}

export interface TranscriptDocument {
  kind: TranscriptKind
  title: string
  /** Epoch milliseconds. */
  exportedAt: number
  platform?: { id: string; name: string }
  participants: TranscriptParticipant[]
  messages: TranscriptMessage[]
}

export interface TranscriptMarkdownLabels {
  /** BCP-47 tag used for heading and export timestamps. */
  dateLocale: string
  exportedOn: (date: string) => string
  participants: (names: string) => string
  quote: (text: string) => string
  tools: string
  attachments: string
  empty: string
  final: string
}

const encoder = new TextEncoder()

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const INLINE_DATA_URL_RE = /data:[\w.+/-]*(?:;[\w.+-]+=[\w.+-]+)*;base64,[a-z\d+/=_-]+/gi
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const LINE_BREAKS_RE = /[\r\n\u2028\u2029]+/g
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const FENCE_LINE_RE = /^[\t ]{0,3}(`{3,}|~{3,})(.*)$/
const MAX_STEM_BYTES = 120

/** Tool calls that solicit credentials; their values never enter a message, and the rows stay out of exports. */
const REDACTED_TOOL_NAMES = new Set(['request_secret'])

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length
}

/** Replace unpaired UTF-16 surrogates with U+FFFD so exported UTF-8 and JSON stay well-formed. */
export function toWellFormedText(text: string): string {
  return text.replace(LONE_SURROGATE_RE, '\uFFFD')
}

const TRANSCRIPT_EXPORT_MIME_TYPES: Record<TranscriptExportFormat, string> = {
  md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8'
}

export function transcriptExportMimeType(format: TranscriptExportFormat): string {
  return TRANSCRIPT_EXPORT_MIME_TYPES[format]
}

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

/**
 * Clip exported text so its UTF-8 encoding fits within `maxBytes`, cutting only on a code-point
 * boundary after replacing lone surrogates, so the result is always well-formed UTF-8.
 */
export function clampTranscriptContentBytes(
  text: string,
  maxBytes: number
): { content: string; truncated: boolean } {
  const wellFormed = toWellFormedText(text)
  if (utf8ByteLength(wellFormed) <= maxBytes) return { content: wellFormed, truncated: false }
  const limit = Math.max(0, Math.floor(maxBytes))
  let bytes = 0
  let end = 0
  for (const char of wellFormed) {
    const size = utf8CodePointBytes(char.codePointAt(0)!)
    if (bytes + size > limit) break
    bytes += size
    end += char.length
  }
  return { content: wellFormed.slice(0, end), truncated: true }
}

/** Strip inline base64 data URLs so exports never embed multi-megabyte blobs. */
export function stripInlineDataUrls(text: string): string {
  return text.replace(INLINE_DATA_URL_RE, '[inline file]')
}

function cleanBody(text: string): string {
  return stripInlineDataUrls(toWellFormedText(text)).replace(CONTROL_CHARS_RE, '')
}

function cleanInline(text: string): string {
  return cleanBody(text).replace(LINE_BREAKS_RE, ' ').trim()
}

function optionalInline(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined
  const cleaned = cleanInline(text)
  return cleaned ? cleaned : undefined
}

function optionalBody(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined
  const cleaned = cleanBody(text).replace(/\r\n?/g, '\n')
  return cleaned.trim() ? cleaned : undefined
}

function validTimestamp(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(new Date(value).getTime())
    ? value
    : undefined
}

/**
 * Pick a backtick fence strictly longer than any backtick run inside `text`, so wrapping
 * content that itself contains ``` blocks keeps the inner fences intact.
 */
export function fencedCodeBlock(text: string, lang = ''): string {
  let longest = 0
  const runs = text.match(/`+/g)
  if (runs) {
    for (const run of runs) {
      if (run.length > longest) longest = run.length
    }
  }
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const info = lang.replace(/[`\r\n]/g, '')
  const body = text.endsWith('\n') ? text : `${text}\n`
  return `${fence}${info}\n${body}${fence}`
}

/**
 * Close a fenced code block left open at the end of a message so the transcript's own
 * separators and speaker headings are never swallowed into a code block.
 */
export function closeUnclosedFence(text: string): string {
  let openChar = ''
  let openLength = 0
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = FENCE_LINE_RE.exec(lines[i]!)
    if (!match) continue
    const marker = match[1]!
    const rest = match[2]!
    if (openLength === 0) {
      // CommonMark: a backtick fence's info string cannot contain backticks.
      if (marker.charCodeAt(0) === 96 && rest.includes('`')) continue
      openChar = marker[0]!
      openLength = marker.length
    } else if (marker[0] === openChar && marker.length >= openLength && rest.trim() === '') {
      openChar = ''
      openLength = 0
    }
  }
  return openLength === 0 ? text : `${text}\n${openChar.repeat(openLength)}`
}

/**
 * Rebuild a document with only whitelisted public fields. Extra properties on caller-supplied
 * objects (account/session ids, cursors, tokens, base64 payloads, local paths) are dropped
 * structurally rather than filtered by name.
 */
export function normalizeTranscriptDocument(doc: TranscriptDocument): TranscriptDocument {
  const participants: TranscriptParticipant[] = []
  const seenParticipants = new Set<string>()
  for (const participant of doc.participants) {
    const name = cleanInline(participant.name)
    if (!name) continue
    const platform = optionalInline(participant.platform)
    const key = `${participant.role}\u0000${name}\u0000${platform ?? ''}`
    if (seenParticipants.has(key)) continue
    seenParticipants.add(key)
    participants.push(platform ? { name, role: participant.role, platform } : { name, role: participant.role })
  }

  const messages: TranscriptMessage[] = []
  for (const message of doc.messages) {
    const attachments: TranscriptAttachment[] = []
    for (const file of message.attachments ?? []) {
      const mimeType = optionalInline(file.mimeType)
      const kind: TranscriptAttachment['kind'] =
        file.kind === 'image' || (mimeType?.toLowerCase().startsWith('image/') ?? false) ? 'image' : 'file'
      const name = cleanInline(file.name) || (kind === 'image' ? 'image' : 'attachment')
      const size = typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0 ? file.size : undefined
      attachments.push({
        kind,
        name,
        ...(mimeType ? { mimeType } : {}),
        ...(size !== undefined ? { size } : {})
      })
    }

    const tools: TranscriptToolCall[] = []
    for (const tool of message.tools ?? []) {
      const name = cleanInline(tool.name)
      if (!name || REDACTED_TOOL_NAMES.has(name)) continue
      const summary = optionalInline(tool.summary)
      tools.push({
        name,
        status: cleanInline(tool.status) || 'completed',
        ...(summary ? { summary } : {})
      })
    }

    const references: TranscriptReference[] = []
    for (const reference of message.references ?? []) {
      const text = optionalBody(reference.text)
      if (!text) continue
      references.push({ label: cleanInline(reference.label) || 'reference', text })
    }

    const quote = optionalBody(message.quote)
    const timestamp = validTimestamp(message.timestamp)
    messages.push({
      sender: cleanInline(message.sender) || 'Unknown',
      role: message.role,
      ...(timestamp !== undefined ? { timestamp } : {}),
      text: cleanBody(message.text).replace(/\r\n?/g, '\n'),
      ...(quote ? { quote } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(tools.length ? { tools } : {}),
      ...(references.length ? { references } : {}),
      ...(message.final ? { final: true } : {})
    })
  }

  const platformId = optionalInline(doc.platform?.id)
  const platformName = optionalInline(doc.platform?.name)
  return {
    kind: doc.kind,
    title: cleanInline(doc.title) || 'Conversation',
    exportedAt: validTimestamp(doc.exportedAt) ?? 0,
    ...(platformId || platformName ? { platform: { id: platformId ?? '', name: platformName ?? platformId ?? '' } } : {}),
    participants,
    messages
  }
}

/** Single-pass Markdown rendering: chunks are appended to one array and joined once. */
export function serializeTranscriptMarkdown(input: TranscriptDocument, labels: TranscriptMarkdownLabels): string {
  const doc = normalizeTranscriptDocument(input)
  const dateFormat = new Intl.DateTimeFormat(labels.dateLocale, { dateStyle: 'medium', timeStyle: 'short' })
  const out: string[] = []

  out.push('# ', doc.title, '\n\n', labels.exportedOn(dateFormat.format(new Date(doc.exportedAt))))
  if (doc.participants.length > 0) {
    out.push('\n', labels.participants(doc.participants.map((participant) => participant.name).join(', ')))
  }

  if (doc.messages.length === 0) {
    out.push('\n\n---\n\n_', labels.empty, '_\n')
    return out.join('')
  }

  for (let i = 0; i < doc.messages.length; i++) {
    const message = doc.messages[i]!
    out.push('\n\n---\n\n### ', message.sender)
    if (message.timestamp !== undefined) {
      out.push(' · ', dateFormat.format(new Date(message.timestamp)))
    }
    if (message.final) out.push(' · ', labels.final)

    if (message.quote) {
      const quoted = labels.quote(message.quote).split('\n')
      out.push('\n\n')
      for (let j = 0; j < quoted.length; j++) {
        if (j > 0) out.push('\n')
        out.push('> ', quoted[j]!)
      }
    }

    if (message.text.trim()) {
      out.push('\n\n', closeUnclosedFence(message.text))
    }

    if (message.references?.length) {
      for (const reference of message.references) {
        out.push('\n\n[Reference: ', reference.label, ']\n\n', fencedCodeBlock(reference.text))
      }
    }

    if (message.tools?.length) {
      out.push('\n\n**', labels.tools, '**\n')
      for (let j = 0; j < message.tools.length; j++) {
        const tool = message.tools[j]!
        out.push(j > 0 ? '\n- ' : '- ', tool.name, ' (', tool.status, ')')
        if (tool.summary) out.push(' — ', tool.summary)
      }
    }

    if (message.attachments?.length) {
      out.push('\n\n**', labels.attachments, '**\n')
      for (let j = 0; j < message.attachments.length; j++) {
        const file = message.attachments[j]!
        out.push(j > 0 ? '\n- ' : '- ', file.kind === 'image' ? '[Image]' : `[Attachment: ${file.name}]`)
      }
    }
  }

  out.push('\n')
  return out.join('')
}

/** Whitelisted, round-trip-parseable JSON export. */
export function serializeTranscriptJson(input: TranscriptDocument): string {
  const doc = normalizeTranscriptDocument(input)
  return JSON.stringify(
    {
      schemaVersion: TRANSCRIPT_EXPORT_SCHEMA_VERSION,
      kind: doc.kind,
      title: doc.title,
      exportedAt: new Date(doc.exportedAt).toISOString(),
      ...(doc.platform ? { platform: doc.platform } : {}),
      participants: doc.participants,
      messages: doc.messages.map((message) => ({
        sender: message.sender,
        role: message.role,
        ...(message.timestamp !== undefined ? { timestamp: new Date(message.timestamp).toISOString() } : {}),
        text: message.text,
        ...(message.quote ? { quote: message.quote } : {}),
        ...(message.attachments ? { attachments: message.attachments } : {}),
        ...(message.tools ? { tools: message.tools } : {}),
        ...(message.references ? { references: message.references } : {}),
        ...(message.final ? { final: true } : {})
      }))
    },
    null,
    2
  )
}

/**
 * Build a safe default file name: NFC, well-formed, no path separators, control or bidi
 * format characters, no Windows reserved device names, and capped in UTF-8 bytes.
 */
export function sanitizeExportFilename(name: string, ext: string): string {
  const suffix = toWellFormedText(String(ext ?? ''))
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()
    .slice(0, 12)
  let raw = toWellFormedText(String(name ?? ''))
  // Keep the sanitizer idempotent when the renderer already appended the same extension.
  if (suffix && raw.toLowerCase().endsWith(`.${suffix}`)) {
    raw = raw.slice(0, -(suffix.length + 1))
  }
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')

  let stem = ''
  let bytes = 0
  for (const char of cleaned) {
    const size = utf8ByteLength(char)
    if (bytes + size > MAX_STEM_BYTES) break
    stem += char
    bytes += size
  }
  stem = stem.replace(/-+$/, '')
  if (!stem) stem = 'conversation'
  if (WINDOWS_RESERVED_RE.test(stem)) stem = `_${stem}`
  return suffix ? `${stem}.${suffix}` : stem
}

const ACCEPTED_EXTENSIONS: Record<TranscriptExportFormat, readonly string[]> = {
  md: ['md', 'markdown'],
  json: ['json']
}

/**
 * Force the user-picked save path to carry the export's own extension so a Markdown or JSON
 * transcript is never written under an unrelated extension such as `.exe` or `.sh`.
 */
export function ensureExportExtension(filePath: string, format: TranscriptExportFormat): string {
  const separator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const base = filePath.slice(separator + 1)
  const dot = base.lastIndexOf('.')
  const hasExtension = dot > 0 && dot < base.length - 1
  if (hasExtension && ACCEPTED_EXTENSIONS[format].includes(base.slice(dot + 1).toLowerCase())) {
    return filePath
  }
  const stem = hasExtension ? filePath.slice(0, separator + 1 + dot) : filePath
  return `${stem}.${format}`
}

export function isTranscriptExportFormat(value: unknown): value is TranscriptExportFormat {
  return value === 'md' || value === 'json'
}

export type ParsedTranscriptExportRequest =
  | { ok: true; value: TranscriptExportSaveRequest }
  | { ok: false; error: string }

/** Validate an untrusted IPC payload before opening a save dialog or touching disk. */
export function parseTranscriptExportRequest(raw: unknown): ParsedTranscriptExportRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid export request' }
  }
  const record = raw as Record<string, unknown>
  if (!isTranscriptExportFormat(record['format'])) {
    return { ok: false, error: 'Unsupported export format' }
  }
  if (typeof record['content'] !== 'string') {
    return { ok: false, error: 'Export content must be text' }
  }
  // UTF-8 is always at least one byte per UTF-16 code unit, so this rejects oversized
  // payloads without allocating an encoded copy first.
  if (
    record['content'].length > MAX_TRANSCRIPT_EXPORT_BYTES ||
    utf8ByteLength(record['content']) > MAX_TRANSCRIPT_EXPORT_BYTES
  ) {
    return { ok: false, error: 'Export is too large to save' }
  }
  if (record['filename'] !== undefined && typeof record['filename'] !== 'string') {
    return { ok: false, error: 'Export filename must be text' }
  }
  const filename = typeof record['filename'] === 'string' ? record['filename'].slice(0, 1024) : ''
  return {
    ok: true,
    value: {
      filename: sanitizeExportFilename(filename, record['format']),
      format: record['format'],
      content: record['content']
    }
  }
}
