import type { HarkProject } from './harkProjects'
import { asObj, str } from './parse'

export const HARK_WIDGET_HTML_MAX_BYTES = 32 * 1024
const MAX_HARK_CARD_ACTIONS = 8
const MAX_ACTION_URL_CHARS = 1_000
const MAX_ACTION_PROMPT_CHARS = 4_000
const MAX_ACTION_LABEL_CHARS = 120

const CHROME_CARD_KINDS = new Set(['create_panel', 'invite_friends', 'setup'])
const CHROME_TITLES = new Set(['create a new panel'])
const RAW_WIDGET_KEY_RE = /^widget:[A-Za-z0-9_-]+$/i
const MULTI_BOT_SEP_RE = /\s+·\s+/g
const NON_HTML_BODY_START_RE = /^(?:[{[]|(?:import|export|const)\s|function(?:\s|\())/
const JSX_COMPONENT_TAG_RE = /<[A-Z]/
const JSX_ATTR_RE = /\b(?:className|on[A-Z][a-zA-Z]*)\s*=/
const STANDARD_HTML_TAG_RE =
  /<(?:div|p|span|table|thead|tbody|tr|td|th|ul|ol|li|section|article|header|footer|main|nav|aside|h[1-6]|svg|style|html|body|a|img|br|hr|strong|em|b|i|small|pre|code|dl|dt|dd|figure|figcaption|blockquote|button|canvas|meter|progress)(?=[\s/>])/

export type HarkHomeCardPlacement = 'footer' | 'inline' | 'row'

export interface ParsedHarkHomeCardAction {
  id: string
  label: string
  type: 'prompt' | 'open_url'
  placement?: HarkHomeCardPlacement
  prompt?: string
  compose?: boolean
  url?: string
}

export interface ParsedHarkHomeCard {
  id: string
  kind: string
  cardKind: 'widget' | 'suggestion'
  title: string
  subtitle?: string
  summary?: string
  taskPrompt?: string
  provider?: string
  attribution?: string
  timestampMs?: number
  widgetHtml?: string
  refreshable?: boolean
  actions: ParsedHarkHomeCardAction[]
}

const utf8Encoder = new TextEncoder()

/** Caps a string so its UTF-8 byte length never exceeds `maxBytes` without splitting surrogate pairs. */
export function capUtf8String(input: string, maxBytes: number): { value: string; truncated: boolean } {
  if (!input || maxBytes <= 0) return { value: '', truncated: input.length > 0 }
  if (utf8Encoder.encode(input).byteLength <= maxBytes) {
    return { value: input, truncated: false }
  }
  let bytes = 0
  let endIndex = 0
  for (let i = 0; i < input.length; ) {
    const codePoint = input.codePointAt(i)!
    const charLen = codePoint > 0xffff ? 2 : 1
    const byteLen =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (bytes + byteLen > maxBytes) break
    bytes += byteLen
    i += charLen
    endIndex = i
  }
  return { value: input.slice(0, endIndex), truncated: true }
}

function isRawWidgetKey(value: string): boolean {
  return RAW_WIDGET_KEY_RE.test(value.trim())
}

function isChromeTitle(title: string): boolean {
  return CHROME_TITLES.has(title.trim().toLowerCase())
}

/**
 * Returns true only when `rawBody` looks like genuine renderable HTML markup
 * rather than uncompiled JS/JSX/React component code, JSON, or plain text.
 */
export function isRenderableWidgetHtml(rawBody: string): boolean {
  const trimmed = rawBody.trim()
  if (!trimmed) return false
  if (NON_HTML_BODY_START_RE.test(trimmed)) return false
  if (JSX_COMPONENT_TAG_RE.test(trimmed)) return false
  if (JSX_ATTR_RE.test(trimmed)) return false
  return STANDARD_HTML_TAG_RE.test(trimmed)
}

function sanitizeCardActionUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ACTION_URL_CHARS) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'mailto:') {
      return parsed.toString()
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined
    }
    if (parsed.username || parsed.password) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function parsePlacement(raw: unknown): HarkHomeCardPlacement | undefined {
  return raw === 'footer' || raw === 'inline' || raw === 'row' ? raw : undefined
}

function parseCardActions(rawActions: unknown): ParsedHarkHomeCardAction[] {
  if (!Array.isArray(rawActions)) return []
  const actions: ParsedHarkHomeCardAction[] = []
  for (let i = 0; i < rawActions.length && actions.length < MAX_HARK_CARD_ACTIONS; i++) {
    const a = asObj(rawActions[i])
    if (!a) continue
    const type = str(a['type']).trim()
    const label = str(a['label']).trim().slice(0, MAX_ACTION_LABEL_CHARS)
    if (!label) continue
    const id = str(a['id']).trim() || `action_${i}`
    const placement = parsePlacement(a['placement'])

    if (type === 'prompt') {
      const prompt = str(a['prompt']).trim().slice(0, MAX_ACTION_PROMPT_CHARS)
      if (!prompt) continue
      actions.push({
        id,
        label,
        type: 'prompt',
        ...(placement ? { placement } : {}),
        prompt,
        ...(a['compose'] === true ? { compose: true } : {})
      })
    } else if (type === 'open_url') {
      const url = sanitizeCardActionUrl(a['url'])
      if (!url) continue
      actions.push({
        id,
        label,
        type: 'open_url',
        ...(placement ? { placement } : {}),
        url
      })
    }
  }
  return actions
}

function parseSuggestionButtons(rawButtons: unknown): ParsedHarkHomeCardAction[] {
  if (!Array.isArray(rawButtons)) return []
  const actions: ParsedHarkHomeCardAction[] = []
  for (let i = 0; i < rawButtons.length && actions.length < MAX_HARK_CARD_ACTIONS; i++) {
    const b = asObj(rawButtons[i])
    if (!b) continue
    const type = str(b['type']).trim()
    if (type && type !== 'task' && type !== 'prompt') continue
    const label = str(b['label']).trim().slice(0, MAX_ACTION_LABEL_CHARS)
    const prompt = str(b['prompt'] ?? b['sentence'] ?? b['task']).trim().slice(0, MAX_ACTION_PROMPT_CHARS)
    if (!label || !prompt) continue
    actions.push({
      id: str(b['id']).trim() || `btn_${i}`,
      label,
      type: 'prompt',
      prompt
    })
  }
  return actions
}

function extractAttribution(header: Record<string, unknown> | null): string | undefined {
  const attrs = header?.['attributions']
  if (!Array.isArray(attrs)) return undefined
  for (const entry of attrs) {
    const o = asObj(entry)
    if (!o) continue
    const brand = str(o['brand']).trim()
    if (brand) return brand
  }
  return undefined
}

/**
 * Parses `GET /api/home/cards?widgetRuntimeVersion=3.1.0` payloads into clean,
 * structured interactive widget and proactive suggestion cards, dropping UI-only
 * chrome cards (`create_panel`, `invite_friends`, `setup`, `"Create a new panel"`)
 * and unparsed raw `widget:<uuid>` stubs.
 */
export function parseHarkHomeCards(raw: unknown): ParsedHarkHomeCard[] {
  const root = asObj(raw)
  const list = Array.isArray(raw) ? raw : Array.isArray(root?.['cards']) ? root['cards'] : []
  const out: ParsedHarkHomeCard[] = []

  for (const item of list) {
    const c = asObj(item)
    if (!c) continue

    const id = str(c['id']).trim()
    if (!id) continue

    const kind = str(c['kind']).trim()
    if (CHROME_CARD_KINDS.has(kind.toLowerCase())) continue

    const dedupKey = str(c['dedupKey']).trim()
    const payload = asObj(c['payload']) || {}
    const widgetSource = asObj(c['presentation']) ?? asObj(payload['presentation']) ?? payload
    const header = asObj(widgetSource['header']) ?? asObj(payload['header'])
    const fallback = asObj(widgetSource['fallback']) ?? asObj(payload['fallback'])
    const isWidget =
      (widgetSource['v'] === 1 && (header !== null || fallback !== null)) ||
      dedupKey.toLowerCase().startsWith('widget:')

    if (isWidget) {
      const title = (str(header?.['title']).trim() || str(fallback?.['title']).trim()).trim()
      const summary = str(fallback?.['text']).trim() || undefined
      const rawBody =
        (typeof widgetSource['body'] === 'string' ? widgetSource['body'].trim() : '') ||
        (typeof payload['body'] === 'string' ? payload['body'].trim() : '')
      const widgetHtml =
        rawBody && isRenderableWidgetHtml(rawBody)
          ? capUtf8String(rawBody, HARK_WIDGET_HTML_MAX_BYTES).value
          : undefined

      // Drop unparsed widget stubs or chrome cards with no real title or content.
      if (!title || isChromeTitle(title) || isRawWidgetKey(title)) continue
      if (!summary && !widgetHtml && !header) continue

      const rawActions = Array.isArray(widgetSource['actions'])
        ? widgetSource['actions']
        : payload['actions']
      const actions = parseCardActions(rawActions)
      const attribution = extractAttribution(header)
      const rawTs = header?.['timestampMs']
      const timestampMs =
        typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0 ? rawTs : undefined
      const refreshable =
        typeof widgetSource['refreshable'] === 'boolean'
          ? widgetSource['refreshable']
          : payload['refreshable'] === true

      out.push({
        id,
        kind: kind || 'widget',
        cardKind: 'widget',
        title,
        ...(summary ? { summary } : {}),
        ...(attribution ? { attribution } : {}),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
        ...(widgetHtml ? { widgetHtml } : {}),
        ...(refreshable ? { refreshable: true } : {}),
        actions
      })
      continue
    }

    // Proactive action / suggestion cards
    const action = str(payload['action']).trim()
    const sentence = str(payload['sentence']).trim()
    const rawTitle =
      action && sentence
        ? `${action} ${sentence}`
        : str(payload['title'] ?? payload['headline']).trim()

    if (!rawTitle || isChromeTitle(rawTitle) || isRawWidgetKey(rawTitle)) continue

    const subtitle = str(payload['reason'] ?? payload['description']).trim() || undefined
    const explicitActions = [
      ...parseCardActions(payload['actions']),
      ...parseSuggestionButtons(payload['buttons'])
    ].slice(0, MAX_HARK_CARD_ACTIONS)

    const firstButtonPrompt = explicitActions.find((a) => a.type === 'prompt' && a.prompt)?.prompt
    const taskPrompt =
      str(payload['task']).trim() ||
      (action && sentence ? `${action} ${sentence}` : undefined) ||
      firstButtonPrompt

    const providers = Array.isArray(payload['providers']) ? payload['providers'] : []
    const provider =
      typeof providers[0] === 'string' && providers[0].trim() ? providers[0].trim() : undefined

    const actions: ParsedHarkHomeCardAction[] =
      explicitActions.length > 0
        ? explicitActions
        : taskPrompt
          ? [{ id: 'run', label: 'Run', type: 'prompt', prompt: taskPrompt }]
          : []

    out.push({
      id,
      kind: kind || 'suggestion',
      cardKind: 'suggestion',
      title: rawTitle,
      ...(subtitle ? { subtitle } : {}),
      ...(taskPrompt ? { taskPrompt } : {}),
      ...(provider ? { provider } : {}),
      actions
    })
  }

  return out
}

function normalizeProjectTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Filters out BotArk-synced group-room threads from Hark's project list so Home
 * shows only the user's real Hark Projects (keeping `Main` and normal projects intact).
 */
export function filterCleanHarkProjects<T extends Pick<HarkProject, 'id' | 'title' | 'main'>>(
  projects: readonly T[],
  roomTitles: Iterable<string> = []
): T[] {
  const normalizedRoomTitles = new Set<string>()
  for (const title of roomTitles) {
    const norm = normalizeProjectTitle(title)
    if (norm) normalizedRoomTitles.add(norm)
  }

  return projects.filter((project) => {
    if (project.main) return true
    const norm = normalizeProjectTitle(project.title)
    if (norm && normalizedRoomTitles.has(norm)) return false
    const separatorMatches = project.title.match(MULTI_BOT_SEP_RE)
    if (separatorMatches && separatorMatches.length >= 2) return false
    return true
  })
}
