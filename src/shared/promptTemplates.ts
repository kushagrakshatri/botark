/**
 * Shared contract for composer prompt templates & slash commands.
 *
 * Templates are plain text inserted into a composer draft — never HTML, never
 * auto-sent. The main process owns persistence (`botark-prompt-templates.json`,
 * atomic mode `0600`) and validates every payload that crosses IPC.
 */

export const PROMPT_TEMPLATES_CHANNEL = 'botark:prompt-templates'
export const PROMPT_TEMPLATES_CHANGED_CHANNEL = 'botark:prompt-templates:changed'
export const PROMPT_TEMPLATES_FILE = 'botark-prompt-templates.json'

export const PROMPT_TEMPLATE_MAX_COUNT = 200
export const PROMPT_TEMPLATE_TITLE_MAX = 120
export const PROMPT_TEMPLATE_DESCRIPTION_MAX = 500
export const PROMPT_TEMPLATE_BODY_MAX_BYTES = 16 * 1024
export const PROMPT_TEMPLATE_MAX_VARIABLES = 20
export const PROMPT_TEMPLATE_VARIABLE_NAME_MAX = 64
export const PROMPT_TEMPLATE_VARIABLE_VALUE_MAX_BYTES = 64 * 1024
export const PROMPT_TEMPLATE_TRIGGER_MAX = 64
export const PROMPT_TEMPLATE_CATEGORY_MAX = 60
export const PROMPT_TEMPLATE_ID_MAX = 128
export const PROMPT_TEMPLATE_IMPORT_MAX_BYTES = 4 * 1024 * 1024
/** Body prefix scanned during fuzzy matching so 200 max-size templates stay cheap to filter. */
const SEARCH_BODY_SCAN_CHARS = 2_048

/** Auto-filled from composer context; never prompted for in the variable fill form. */
export const PROMPT_CONTEXT_VARIABLES = ['date', 'bot', 'clipboard'] as const
export type PromptContextVariable = (typeof PROMPT_CONTEXT_VARIABLES)[number]
/** Marks where the caret lands after insertion. */
export const PROMPT_CURSOR_VARIABLE = 'cursor'
export const PROMPT_RESERVED_VARIABLES = [...PROMPT_CONTEXT_VARIABLES, PROMPT_CURSOR_VARIABLE] as const

export interface PromptTemplate {
  id: string
  title: string
  description?: string
  body: string
  /** Optional slash alias (without the leading `/`). Templates without one still match by title/body. */
  trigger?: string
  category?: string
  pinned?: boolean
  usageCount?: number
  builtIn?: boolean
  createdAt: number
  updatedAt: number
}

export interface PromptTemplateDraft {
  title: string
  description?: string
  body: string
  trigger?: string
  category?: string
}

export interface PromptTemplatesDocument {
  version: 1
  /** False until starter templates (or a legacy library) have been seeded. */
  seeded: boolean
  templates: PromptTemplate[]
}

export interface PromptTemplatesStateView {
  seeded: boolean
  templates: PromptTemplate[]
}

export type PromptTemplatesRequest =
  | { op: 'list' }
  | { op: 'create'; draft: PromptTemplateDraft }
  | { op: 'update'; id: string; draft: PromptTemplateDraft }
  | { op: 'delete'; id: string }
  | { op: 'togglePin'; id: string }
  | { op: 'recordUse'; id: string }
  | { op: 'import'; templates: PromptTemplateDraft[] }
  | { op: 'replaceAll'; templates: PromptTemplate[] }
  | { op: 'wipe' }

export interface PromptTemplatesBridge {
  request(request: PromptTemplatesRequest): Promise<PromptTemplatesStateView>
  onChanged(listener: (state: PromptTemplatesStateView) => void): () => void
}

export type PromptTemplateValidation<T> = { ok: true; value: T } | { ok: false; error: string }

const encoder = new TextEncoder()
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const TRIGGER_RE = /^[\p{L}\p{M}\p{N}_-]+$/u
const VARIABLE_NAME_RE = /^[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_ .-]*$/u
const WORD_BOUNDARY_RE = /[\s\-_./]/

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw))
}

function codePointLength(text: string): number {
  return Array.from(text).length
}

export function promptUtf8ByteLength(text: string): number {
  return encoder.encode(text).length
}

/** Replace unpaired UTF-16 surrogates with U+FFFD so stored JSON stays well-formed. */
function toWellFormed(text: string): string {
  return text.replace(LONE_SURROGATE_RE, '\uFFFD')
}

/** Truncate on a code-point boundary so the UTF-8 encoding fits within `maxBytes`. */
export function clampPromptTextBytes(text: string, maxBytes: number): string {
  const wellFormed = toWellFormed(text)
  if (promptUtf8ByteLength(wellFormed) <= maxBytes) return wellFormed
  let bytes = 0
  let out = ''
  for (const char of wellFormed) {
    bytes += promptUtf8ByteLength(char)
    if (bytes > maxBytes) break
    out += char
  }
  return out
}

export function normalizePromptTrigger(value: string): string {
  return value.trim().replace(/^\/+/, '').toLowerCase()
}

/**
 * Validate a placeholder name (already stripped of `{{` / `}}`). Allows Unicode
 * letters, marks and digits plus `_`, `-`, `.` and inner spaces; rejects empty,
 * control characters, braces and over-long names.
 */
export function normalizePromptVariableName(raw: string): string {
  const name = raw.trim()
  if (!name || codePointLength(name) > PROMPT_TEMPLATE_VARIABLE_NAME_MAX) return ''
  return VARIABLE_NAME_RE.test(name) ? name : ''
}

export function isPromptContextVariable(name: string): name is PromptContextVariable {
  return (PROMPT_CONTEXT_VARIABLES as readonly string[]).includes(name)
}

export interface PromptTemplateContext {
  date?: string
  botName?: string
  clipboard?: string
}

export interface PromptTemplateFillResult {
  text: string
  /** UTF-16 offset for the textarea caret: the first `{{cursor}}`, else the end of `text`. */
  cursorOffset: number
  /** User variables absent from `values`; their `{{name}}` spans are kept verbatim. */
  missing: string[]
}

type PromptToken =
  | { kind: 'text'; value: string }
  | { kind: 'cursor' }
  | { kind: 'context'; name: PromptContextVariable }
  | { kind: 'variable'; name: string }

/**
 * Single-pass scanner (no backtracking regex). `\{{` emits a literal `{{`;
 * unclosed `{{`, empty `{{ }}` and invalid names stay literal; in nested
 * `{{a{{b}}` the outer `{{` is literal and the inner `{{b}}` is parsed.
 */
function tokenizePromptTemplate(body: string): PromptToken[] {
  const tokens: PromptToken[] = []
  let text = ''
  const flush = (): void => {
    if (!text) return
    tokens.push({ kind: 'text', value: text })
    text = ''
  }
  let pos = 0
  while (pos < body.length) {
    const open = body.indexOf('{{', pos)
    if (open < 0) {
      text += body.slice(pos)
      break
    }
    text += body.slice(pos, open)
    if (text.endsWith('\\')) {
      text = text.slice(0, -1) + '{{'
      pos = open + 2
      continue
    }
    const close = body.indexOf('}}', open + 2)
    if (close < 0) {
      text += body.slice(open)
      break
    }
    const raw = body.slice(open + 2, close)
    if (raw.includes('{{')) {
      text += '{{'
      pos = open + 2
      continue
    }
    const name = normalizePromptVariableName(raw)
    if (!name) {
      text += body.slice(open, close + 2)
      pos = close + 2
      continue
    }
    flush()
    if (name === PROMPT_CURSOR_VARIABLE) tokens.push({ kind: 'cursor' })
    else if (isPromptContextVariable(name)) tokens.push({ kind: 'context', name })
    else tokens.push({ kind: 'variable', name })
    pos = close + 2
  }
  flush()
  return tokens
}

/** Unique user-fillable `{{variable}}` names in first-appearance order (reserved names excluded). */
export function extractPromptTemplateVariables(body: string): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const token of tokenizePromptTemplate(body)) {
    if (token.kind !== 'variable' || seen.has(token.name)) continue
    seen.add(token.name)
    names.push(token.name)
  }
  return names
}

/** True when `body` contains an unescaped `{{clipboard}}` / `{{ clipboard }}` token. */
export function promptTemplateUsesClipboard(body: string): boolean {
  return tokenizePromptTemplate(body).some((token) => token.kind === 'context' && token.name === 'clipboard')
}

/**
 * Build a unique `<trigger>-copy` (then `-copy-2`, …) trigger clamped to
 * `PROMPT_TEMPLATE_TRIGGER_MAX` code points; returns `undefined` if no free slot exists.
 */
export function duplicatePromptTrigger(source: string, taken: ReadonlySet<string>): string | undefined {
  const stem = normalizePromptTrigger(source)
  if (!stem) return undefined
  const withSuffix = (suffix: string): string => {
    const room = Math.max(1, PROMPT_TEMPLATE_TRIGGER_MAX - codePointLength(suffix))
    return Array.from(stem).slice(0, room).join('') + suffix
  }
  const first = withSuffix('-copy')
  if (!taken.has(first)) return first
  for (let n = 2; n <= 999; n++) {
    const candidate = withSuffix(`-copy-${n}`)
    if (!taken.has(candidate)) return candidate
  }
  return undefined
}

/**
 * Substitute variables and context tokens in one pass. Substituted values are
 * never re-scanned, so a value containing `{{cursor}}` or `$&` stays plain text.
 */
export function fillPromptTemplate(
  body: string,
  values: Readonly<Record<string, string>> = {},
  context: PromptTemplateContext = {}
): PromptTemplateFillResult {
  const contextValues: Record<PromptContextVariable, string> = {
    date: context.date ?? '',
    bot: context.botName ?? '',
    clipboard: context.clipboard ?? ''
  }
  let text = ''
  let cursorOffset: number | undefined
  const missing: string[] = []
  for (const token of tokenizePromptTemplate(body)) {
    if (token.kind === 'text') {
      text += token.value
    } else if (token.kind === 'cursor') {
      cursorOffset ??= text.length
    } else if (token.kind === 'context') {
      text += contextValues[token.name]
    } else if (Object.hasOwn(values, token.name)) {
      text += clampPromptTextBytes(values[token.name] ?? '', PROMPT_TEMPLATE_VARIABLE_VALUE_MAX_BYTES)
    } else {
      missing.push(token.name)
      text += `{{${token.name}}}`
    }
  }
  return { text, cursorOffset: cursorOffset ?? text.length, missing }
}

/** Context-only expansion (`{{date}}`, `{{bot}}`, `{{clipboard}}`, `{{cursor}}`) for previews. */
export function expandPromptTemplate(
  body: string,
  context: PromptTemplateContext = {}
): { text: string; cursorOffset: number } {
  const { text, cursorOffset } = fillPromptTemplate(body, {}, context)
  return { text, cursorOffset }
}

export function validatePromptTemplateDraft(raw: unknown): PromptTemplateValidation<PromptTemplateDraft> {
  if (!isRecord(raw)) return { ok: false, error: 'Template must be an object.' }
  const title = typeof raw['title'] === 'string' ? toWellFormed(raw['title']).trim() : ''
  if (!title || codePointLength(title) > PROMPT_TEMPLATE_TITLE_MAX || CONTROL_CHARS_RE.test(title)) {
    return { ok: false, error: `Template title must be 1–${PROMPT_TEMPLATE_TITLE_MAX} characters.` }
  }
  const rawBody = raw['body'] ?? raw['content']
  const body = typeof rawBody === 'string' ? toWellFormed(rawBody) : ''
  if (!body.trim()) return { ok: false, error: 'A title and prompt are required.' }
  if (body.includes('\u0000') || promptUtf8ByteLength(body) > PROMPT_TEMPLATE_BODY_MAX_BYTES) {
    return { ok: false, error: `Prompt text must be at most ${PROMPT_TEMPLATE_BODY_MAX_BYTES / 1024} KiB.` }
  }
  if (extractPromptTemplateVariables(body).length > PROMPT_TEMPLATE_MAX_VARIABLES) {
    return { ok: false, error: `Templates support at most ${PROMPT_TEMPLATE_MAX_VARIABLES} variables.` }
  }

  let description: string | undefined
  if (raw['description'] !== undefined && raw['description'] !== null) {
    if (typeof raw['description'] !== 'string') return { ok: false, error: 'Description must be text.' }
    const trimmed = toWellFormed(raw['description']).trim()
    if (codePointLength(trimmed) > PROMPT_TEMPLATE_DESCRIPTION_MAX || CONTROL_CHARS_RE.test(trimmed)) {
      return { ok: false, error: `Description must be at most ${PROMPT_TEMPLATE_DESCRIPTION_MAX} characters.` }
    }
    description = trimmed || undefined
  }

  let trigger: string | undefined
  if (raw['trigger'] !== undefined && raw['trigger'] !== null && raw['trigger'] !== '') {
    if (typeof raw['trigger'] !== 'string') {
      return { ok: false, error: 'Use letters, numbers, hyphens or underscores for the trigger.' }
    }
    const normalized = normalizePromptTrigger(raw['trigger'])
    if (normalized) {
      if (!TRIGGER_RE.test(normalized) || codePointLength(normalized) > PROMPT_TEMPLATE_TRIGGER_MAX) {
        return { ok: false, error: 'Use letters, numbers, hyphens or underscores for the trigger.' }
      }
      trigger = normalized
    }
  }

  let category: string | undefined
  if (raw['category'] !== undefined && raw['category'] !== null) {
    if (typeof raw['category'] !== 'string') return { ok: false, error: 'Category must be text.' }
    const trimmed = toWellFormed(raw['category']).trim()
    if (codePointLength(trimmed) > PROMPT_TEMPLATE_CATEGORY_MAX || CONTROL_CHARS_RE.test(trimmed)) {
      return { ok: false, error: `Category must be at most ${PROMPT_TEMPLATE_CATEGORY_MAX} characters.` }
    }
    category = trimmed || undefined
  }

  return {
    ok: true,
    value: {
      title,
      body,
      ...(description ? { description } : {}),
      ...(trigger ? { trigger } : {}),
      ...(category ? { category } : {})
    }
  }
}

export function isValidPromptTemplateId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= PROMPT_TEMPLATE_ID_MAX &&
    value.trim() === value &&
    !CONTROL_CHARS_RE.test(value)
  )
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

/**
 * Sanitize one stored/imported template. Returns null when required fields
 * (`id`, `title`, `body`) are missing or out of bounds.
 */
export function sanitizeStoredPromptTemplate(raw: unknown, nowMs = 0): PromptTemplate | null {
  if (!isRecord(raw) || !isValidPromptTemplateId(raw['id'])) return null
  const draft = validatePromptTemplateDraft(raw)
  if (!draft.ok) return null
  const createdAt = nonNegativeInt(raw['createdAt'], nowMs)
  return {
    id: raw['id'],
    ...draft.value,
    pinned: raw['pinned'] === true,
    usageCount: nonNegativeInt(raw['usageCount'], 0),
    ...(raw['builtIn'] === true ? { builtIn: true } : {}),
    createdAt,
    updatedAt: nonNegativeInt(raw['updatedAt'], createdAt)
  }
}

/**
 * Normalize an untrusted on-disk document: invalid entries are dropped,
 * duplicate ids/triggers are skipped, and the list is capped at 200.
 */
export function normalizePromptTemplatesDocument(
  raw: unknown,
  options: { nowMs?: number } = {}
): PromptTemplatesDocument {
  if (!isRecord(raw)) return { version: 1, seeded: false, templates: [] }
  const nowMs = options.nowMs ?? 0
  const list = Array.isArray(raw['templates']) ? raw['templates'] : []
  const ids = new Set<string>()
  const triggers = new Set<string>()
  const templates: PromptTemplate[] = []
  for (const entry of list) {
    if (templates.length >= PROMPT_TEMPLATE_MAX_COUNT) break
    const item = sanitizeStoredPromptTemplate(entry, nowMs)
    if (!item || ids.has(item.id)) continue
    if (item.trigger && triggers.has(item.trigger)) continue
    ids.add(item.id)
    if (item.trigger) triggers.add(item.trigger)
    templates.push(item)
  }
  return { version: 1, seeded: raw['seeded'] === true || templates.length > 0, templates }
}

function clampCodePoints(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

export interface LegacyPromptMigrationResult {
  templates: PromptTemplate[]
  /** True when any entry was dropped, truncated, or had a field omitted, so callers can keep a raw backup. */
  lossy: boolean
}

/**
 * Tolerant per-entry migration for pre-cap libraries (v0.17–v0.26 stored
 * unbounded templates in renderer `localStorage`). Oversized titles, bodies,
 * descriptions, categories and triggers are clamped; unusable triggers are
 * omitted; only entries without a usable title or body are skipped; the result
 * is capped at 200. Sets `lossy` whenever any data was altered or dropped.
 */
export function migrateLegacyPromptTemplates(
  rawList: readonly unknown[],
  options: { nowMs?: number } = {}
): LegacyPromptMigrationResult {
  const nowMs = options.nowMs ?? 0
  const ids = new Set<string>()
  const triggers = new Set<string>()
  const templates: PromptTemplate[] = []
  let lossy = rawList.length > PROMPT_TEMPLATE_MAX_COUNT

  const cleanSingleLine = (value: string, max: number): { text: string; changed: boolean } => {
    const wellFormed = toWellFormed(value)
    const stripped = wellFormed.replace(CONTROL_CHARS_GLOBAL_RE, '').trim()
    const clamped = clampCodePoints(stripped, max)
    return { text: clamped, changed: clamped !== wellFormed }
  }

  for (let index = 0; index < rawList.length && templates.length < PROMPT_TEMPLATE_MAX_COUNT; index++) {
    const entry = rawList[index]
    if (!isRecord(entry)) {
      lossy = true
      continue
    }
    const rawBody = entry['body'] ?? entry['content']
    const wellFormedBody = typeof rawBody === 'string' ? toWellFormed(rawBody).replace(/\u0000/g, '') : ''
    const body = clampPromptTextBytes(wellFormedBody, PROMPT_TEMPLATE_BODY_MAX_BYTES)
    if (!body.trim()) {
      lossy = true
      continue
    }
    if (body !== rawBody) lossy = true
    if (extractPromptTemplateVariables(body).length > PROMPT_TEMPLATE_MAX_VARIABLES) {
      lossy = true
      continue
    }

    let trigger: string | undefined
    if (entry['trigger'] !== undefined && entry['trigger'] !== null && entry['trigger'] !== '') {
      if (typeof entry['trigger'] === 'string') {
        const normalized = clampCodePoints(normalizePromptTrigger(entry['trigger']), PROMPT_TEMPLATE_TRIGGER_MAX)
        if (normalized && TRIGGER_RE.test(normalized) && !triggers.has(normalized)) {
          trigger = normalized
          if (normalized !== entry['trigger']) lossy = true
        } else {
          lossy = true
        }
      } else {
        lossy = true
      }
    }

    const rawTitle = typeof entry['title'] === 'string' ? entry['title'] : ''
    const titleResult = cleanSingleLine(rawTitle, PROMPT_TEMPLATE_TITLE_MAX)
    const title = titleResult.text || trigger || ''
    if (!title) {
      lossy = true
      continue
    }
    if (title !== rawTitle) lossy = true

    let description: string | undefined
    if (entry['description'] !== undefined && entry['description'] !== null) {
      if (typeof entry['description'] === 'string') {
        const cleaned = cleanSingleLine(entry['description'], PROMPT_TEMPLATE_DESCRIPTION_MAX)
        if (cleaned.changed) lossy = true
        description = cleaned.text || undefined
      } else {
        lossy = true
      }
    }

    let category: string | undefined
    if (entry['category'] !== undefined && entry['category'] !== null) {
      if (typeof entry['category'] === 'string') {
        const cleaned = cleanSingleLine(entry['category'], PROMPT_TEMPLATE_CATEGORY_MAX)
        if (cleaned.changed) lossy = true
        category = cleaned.text || undefined
      } else {
        lossy = true
      }
    }

    const baseId = isValidPromptTemplateId(entry['id']) ? entry['id'] : `legacy-${index + 1}`
    let id = baseId
    while (ids.has(id)) id += '-copy'
    ids.add(id)
    if (trigger) triggers.add(trigger)

    const createdAt = nonNegativeInt(entry['createdAt'], nowMs)
    templates.push({
      id,
      title,
      body,
      ...(description ? { description } : {}),
      ...(trigger ? { trigger } : {}),
      ...(category ? { category } : {}),
      pinned: entry['pinned'] === true,
      usageCount: nonNegativeInt(entry['usageCount'], 0),
      ...(entry['builtIn'] === true ? { builtIn: true } : {}),
      createdAt,
      updatedAt: nonNegativeInt(entry['updatedAt'], createdAt)
    })
  }

  return { templates, lossy }
}

export function sanitizePromptTemplatesStateView(raw: unknown): PromptTemplatesStateView | null {
  if (!isRecord(raw) || !Array.isArray(raw['templates'])) return null
  const doc = normalizePromptTemplatesDocument({ ...raw, templates: raw['templates'] })
  return { seeded: raw['seeded'] === true || doc.templates.length > 0, templates: doc.templates }
}

function requireId(raw: Record<string, unknown>): string {
  if (!isValidPromptTemplateId(raw['id'])) throw new TypeError('Invalid template id')
  return raw['id']
}

function requireDraft(raw: unknown): PromptTemplateDraft {
  const parsed = validatePromptTemplateDraft(raw)
  if (!parsed.ok) throw new TypeError(parsed.error)
  return parsed.value
}

/** Strict IPC request parser: throws `TypeError` on unknown ops or malformed payloads. */
export function parsePromptTemplatesRequest(raw: unknown): PromptTemplatesRequest {
  if (!isRecord(raw) || typeof raw['op'] !== 'string') throw new TypeError('Invalid prompt template request')
  switch (raw['op']) {
    case 'list':
    case 'wipe':
      return { op: raw['op'] }
    case 'create':
      return { op: 'create', draft: requireDraft(raw['draft']) }
    case 'update':
      return { op: 'update', id: requireId(raw), draft: requireDraft(raw['draft']) }
    case 'delete':
    case 'togglePin':
    case 'recordUse':
      return { op: raw['op'], id: requireId(raw) }
    case 'import': {
      const list = raw['templates']
      if (!Array.isArray(list)) throw new TypeError('templates must be an array')
      if (list.length > PROMPT_TEMPLATE_MAX_COUNT) {
        throw new TypeError(`At most ${PROMPT_TEMPLATE_MAX_COUNT} templates can be imported at once`)
      }
      return { op: 'import', templates: list.map(requireDraft) }
    }
    case 'replaceAll': {
      const list = raw['templates']
      if (!Array.isArray(list)) throw new TypeError('templates must be an array')
      if (list.length > PROMPT_TEMPLATE_MAX_COUNT) {
        throw new TypeError(`At most ${PROMPT_TEMPLATE_MAX_COUNT} templates are supported`)
      }
      const ids = new Set<string>()
      const triggers = new Set<string>()
      const templates: PromptTemplate[] = []
      for (const entry of list) {
        const item = sanitizeStoredPromptTemplate(entry, 0)
        if (!item) throw new TypeError('Invalid template entry')
        if (ids.has(item.id)) throw new TypeError('Duplicate template id')
        if (item.trigger && triggers.has(item.trigger)) throw new TypeError('This trigger is already in use.')
        ids.add(item.id)
        if (item.trigger) triggers.add(item.trigger)
        templates.push(item)
      }
      return { op: 'replaceAll', templates }
    }
    default:
      throw new TypeError('Unknown prompt template operation')
  }
}

/* -------------------------------------------------------------------------- */
/* Slash trigger parsing & bounded fuzzy matching                             */
/* -------------------------------------------------------------------------- */

export interface SlashQuery {
  query: string
  replaceStart: number
  replaceEnd: number
}

/**
 * Find a `/query` token at the start of the composer or after whitespace that
 * touches `caret`. Ignores URLs (`https://…`), paths (`src/foo`, `./a`) and
 * mid-word slashes (`x/review`).
 */
export function parseSlashQuery(text: string, caret: number): SlashQuery | null {
  if (!Number.isInteger(caret) || caret <= 0 || caret > text.length) return null
  const match = /(?:^|\s)\/([\p{L}\p{M}\p{N}_-]*)$/u.exec(text.slice(0, caret))
  if (!match) return null
  const suffix = /^\S*/u.exec(text.slice(caret))![0]
  if (suffix && !TRIGGER_RE.test(suffix)) return null
  return { query: match[1], replaceStart: caret - match[1].length - 1, replaceEnd: caret + suffix.length }
}

export function normalizePromptSearchQuery(query: string): string {
  return normalizePromptTrigger(query)
}

/** Regex-free subsequence test (safe for any user input, including `.*+?[]()\` and CJK). */
export function isFuzzySubsequence(field: string, query: string): boolean {
  if (!query) return true
  let qi = 0
  for (let i = 0; i < field.length && qi < query.length; i++) {
    if (field[i] === query[qi]) qi++
  }
  return qi === query.length
}

/** Higher is tighter; rewards consecutive runs and word-boundary starts. */
function subsequenceQuality(haystack: string, needle: string): number {
  let qi = 0
  let score = 0
  let previous = -2
  for (let i = 0; i < haystack.length && qi < needle.length; i++) {
    if (haystack[i] !== needle[qi]) continue
    score += i === previous + 1 ? 3 : 1
    if (i === 0 || WORD_BOUNDARY_RE.test(haystack[i - 1]!)) score += 2
    previous = i
    qi++
  }
  return score
}

type SearchableTemplate = Pick<PromptTemplate, 'title' | 'body'> &
  Partial<Pick<PromptTemplate, 'trigger' | 'description' | 'category' | 'pinned' | 'usageCount'>>

/**
 * Rank templates for a slash query. Tiers: exact trigger > trigger prefix >
 * substring (trigger/title/description/category/body) > subsequence. Within a
 * tier: pinned, usage count, then tighter subsequence, then title. Pure string
 * scanning (no user-built RegExp), bounded by `limit` and a 2 KiB body window.
 */
export function filterPromptTemplates<T extends SearchableTemplate>(
  templates: readonly T[],
  query: string,
  limit = PROMPT_TEMPLATE_MAX_COUNT
): T[] {
  const term = normalizePromptSearchQuery(query)
  const max = Math.max(0, Math.min(Math.trunc(limit), PROMPT_TEMPLATE_MAX_COUNT))
  if (max === 0) return []
  const ranked: Array<{ template: T; tier: number; quality: number; index: number }> = []
  for (let index = 0; index < templates.length; index++) {
    const template = templates[index]!
    if (!term) {
      ranked.push({ template, tier: 1, quality: 0, index })
      continue
    }
    const trigger = normalizePromptTrigger(template.trigger ?? '')
    let tier = 0
    let quality = 0
    if (trigger && trigger === term) {
      tier = 5
    } else if (trigger && trigger.startsWith(term)) {
      tier = 4
    } else {
      const fields = [
        trigger,
        template.title.toLowerCase(),
        (template.description ?? '').toLowerCase(),
        (template.category ?? '').toLowerCase(),
        template.body.slice(0, SEARCH_BODY_SCAN_CHARS).toLowerCase()
      ]
      for (const field of fields) {
        if (!field) continue
        if (field.includes(term)) {
          tier = 3
          quality = 0
          break
        }
        if (tier < 2 && isFuzzySubsequence(field, term)) {
          tier = 2
          quality = Math.max(quality, subsequenceQuality(field, term))
        }
      }
    }
    if (tier > 0) ranked.push({ template, tier, quality, index })
  }
  ranked.sort(
    (a, b) =>
      b.tier - a.tier ||
      Number(b.template.pinned === true) - Number(a.template.pinned === true) ||
      (b.template.usageCount ?? 0) - (a.template.usageCount ?? 0) ||
      b.quality - a.quality ||
      a.index - b.index
  )
  return ranked.slice(0, max).map(({ template }) => template)
}
