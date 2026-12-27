import type { HarkProject } from './harkProjects'
import { asObj, str } from './parse'

export const HARK_WIDGET_HTML_MAX_BYTES = 32 * 1024
export const HARK_PANEL_BODY_MAX_BYTES = 128 * 1024
export const HARK_PANEL_FRAME_SCRIPT_URL = 'https://assets.hark.com/assets/panel-frame-4fa3377066d0.js'

const MAX_HARK_CARD_ACTIONS = 8
const MAX_ACTION_URL_CHARS = 1_000
const MAX_ACTION_PROMPT_CHARS = 4_000
const MAX_ACTION_LABEL_CHARS = 120
const MAX_ASSET_URL_CHARS = 2_048
const HARK_APP_ORIGIN = 'https://app.hark.com'
const HARK_SUBDOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+hark\.com$/

function isAllowedHarkHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'hark.com' || HARK_SUBDOMAIN_RE.test(lower)
}

const CHROME_CARD_KINDS = new Set(['create_panel', 'invite_friends', 'setup'])
const CHROME_TITLES = new Set(['create a new panel'])
const RAW_WIDGET_KEY_RE = /^widget:[A-Za-z0-9_-]+$/i
const MULTI_BOT_SEP_RE = /\s+·\s+/g
const NON_HTML_BODY_START_RE = /^(?:[{[]|(?:import|export|const)\s|function(?:\s|\())/
const JSX_COMPONENT_TAG_RE = /<[A-Z]/
const JSX_ATTR_RE = /\b(?:className|on[A-Z][a-zA-Z]*)\s*=/
const STANDARD_HTML_TAG_RE =
  /<(?:div|p|span|table|thead|tbody|tr|td|th|ul|ol|li|section|article|header|footer|main|nav|aside|h[1-6]|svg|style|html|body|a|img|br|hr|strong|em|b|i|small|pre|code|dl|dt|dd|figure|figcaption|blockquote|button|canvas|meter|progress)(?=[\s/>])/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

const HARK_PANEL_APP_FAILURE_MAP: Readonly<Record<string, string>> = {
  timeout: 'timeout',
  unreachable: 'unreachable',
  not_found: 'crashed',
  crashed: 'crashed',
  misfit: 'misfit',
  walled: 'crashed',
  limited: 'crashed',
  unanswered: 'unreachable'
}

export type HarkHomeCardPlacement = 'footer' | 'inline' | 'row'

export interface HarkWidgetStyleSheet {
  sha: string
  url: string
}

export interface HarkWeatherCard {
  location: string
  temp: string
  condition: string
  feelsLike?: string
  wind?: string
  humidity?: string
  sunset?: string
  icon?: string
  advice?: string
  refreshedAt?: number
}

export type HarkPanelAppResult =
  | { ok: true; data: unknown; savedCopy?: boolean }
  | { ok: false; reason: string; message?: string }

export interface HarkPanelPayload {
  cardId: string
  renderId: string
  body: string
  app: boolean
  runtimeVersion: number
  styleSheet?: HarkWidgetStyleSheet
  frameScriptUrl: string
}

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
  panel?: HarkPanelPayload
  refreshable?: boolean
  actions: ParsedHarkHomeCardAction[]
}

export interface ParsedHarkHomeCardsResponse {
  cards: ParsedHarkHomeCard[]
  widgetStyleSheet?: HarkWidgetStyleSheet
}

/**
 * Validates that a URL points strictly to `hark.com` or any `*.hark.com`
 * subdomain over HTTPS. Single-leading-slash relative paths (e.g. `/api/...`,
 * `/assets/...`) are resolved against `https://app.hark.com`.
 */
export function validateHarkAssetUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ASSET_URL_CHARS || CONTROL_CHARS_RE.test(trimmed)) {
    return undefined
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return undefined
  }
  try {
    const parsed = trimmed.startsWith('/') ? new URL(trimmed, HARK_APP_ORIGIN) : new URL(trimmed)
    if (parsed.protocol !== 'https:') return undefined
    if (!isAllowedHarkHost(parsed.hostname)) return undefined
    if (parsed.port && parsed.port !== '443') return undefined
    if (parsed.username || parsed.password) return undefined
    if (!parsed.pathname || parsed.pathname === '/') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function isPrivateIpv4Literal(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    const n = Number(part)
    if (n < 0 || n > 255) return false
    nums.push(n)
  }
  const [a, b] = nums as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isPrivateIpv6Literal(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!clean.includes(':')) return false
  if (clean === '::' || clean === '::1') return true
  if (clean.startsWith('fc') || clean.startsWith('fd')) return true
  if (/^fe[89ab]/.test(clean)) return true
  if (clean.startsWith('ff')) return true
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice('::ffff:'.length)
    if (mapped.includes('.')) return isPrivateIpv4Literal(mapped)
    // Hex-encoded IPv4 mapped address (e.g. ::ffff:7f00:1)
    const hexParts = mapped.split(':')
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      const lo = Number.parseInt(hexParts[1]!, 16)
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateIpv4Literal(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
      }
    }
    return true
  }
  return false
}

/**
 * Pure synchronous pre-check ensuring an external HTTPS URL is not pointing to
 * localhost, local domains, or private/loopback/link-local IP literals.
 * Server-side fetches additionally resolve DNS and check every resolved IP.
 */
export function isSafeExternalHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ASSET_URL_CHARS || CONTROL_CHARS_RE.test(trimmed)) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
    if (!host) return false
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa')
    ) {
      return false
    }
    if (host.startsWith('[') || host.includes(':')) {
      return !isPrivateIpv6Literal(host)
    }
    if (/^\d+(?:\.\d+)*$/.test(host)) {
      if (isPrivateIpv4Literal(host)) return false
      // Reject integer/octal/shortened numeric IP forms (e.g. 2130706433 or 127.1)
      if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return false
    }
    if (!host.includes('.')) return false
    return true
  } catch {
    return false
  }
}

/** Maps raw Hark `GET`/`POST /panel/:cardId` outcomes to the pinned `panel-frame` `appResult` contract. */
export function mapHarkPanelAppOutcome(raw: unknown): HarkPanelAppResult {
  const res = asObj(raw)
  if (!res) return { ok: false, reason: 'crashed' }
  const outcome = res['outcome']
  if (outcome === 'saved') {
    return {
      ok: true,
      data: res['data'],
      ...(res['copy'] === true ? { savedCopy: true } : {})
    }
  }
  if (outcome === 'refused') {
    const message =
      typeof res['refusal'] === 'string' && res['refusal'].trim()
        ? res['refusal'].trim()
        : undefined
    return {
      ok: false,
      reason: 'refused',
      ...(message !== undefined ? { message } : {})
    }
  }
  if (outcome === 'failed') {
    const rawReason = typeof res['reason'] === 'string' ? res['reason'] : ''
    const mapped = Object.prototype.hasOwnProperty.call(HARK_PANEL_APP_FAILURE_MAP, rawReason)
      ? HARK_PANEL_APP_FAILURE_MAP[rawReason]!
      : 'crashed'
    return { ok: false, reason: mapped }
  }
  return { ok: false, reason: 'crashed' }
}

function parseHarkWidgetStyleSheet(raw: unknown): HarkWidgetStyleSheet | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const sha = str(o['sha']).trim()
  const url = validateHarkAssetUrl(o['url'])
  if (!sha || !url) return undefined
  return { sha, url }
}

function weatherField(raw: unknown, maxChars: number): string {
  if (typeof raw === 'string') return raw.trim().slice(0, maxChars)
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw).slice(0, maxChars)
  return ''
}

/**
 * Parses `GET /api/home/weather?timezone=<IANA tz>` responses into a clean
 * native weather card payload. Requires at least `temp` or `condition`.
 */
export function parseHarkWeather(raw: unknown): HarkWeatherCard | null {
  const root = asObj(raw)
  if (!root) return null
  const o = asObj(root['weather']) ?? root
  const location = weatherField(o['location'] ?? o['city'] ?? o['place'], 160)
  const temp = weatherField(o['temp'] ?? o['temperature'], 64)
  const condition = weatherField(o['condition'] ?? o['summary'] ?? o['description'], 160)
  if (!temp && !condition) return null

  const feelsLike = weatherField(o['feelsLike'] ?? o['feels_like'], 64) || undefined
  const wind = weatherField(o['wind'], 64) || undefined
  const humidity = weatherField(o['humidity'], 64) || undefined
  const sunset = weatherField(o['sunset'], 64) || undefined
  const icon = weatherField(o['icon'], 64) || undefined
  const advice = weatherField(o['advice'], 400) || undefined

  const rawRefreshedAt = o['refreshedAt'] ?? o['refreshed_at']
  let refreshedAt: number | undefined
  if (typeof rawRefreshedAt === 'number' && Number.isFinite(rawRefreshedAt) && rawRefreshedAt > 0) {
    refreshedAt = rawRefreshedAt
  } else if (typeof rawRefreshedAt === 'string' && rawRefreshedAt.trim()) {
    const parsedMs = Date.parse(rawRefreshedAt.trim())
    if (Number.isFinite(parsedMs) && parsedMs > 0) refreshedAt = parsedMs
  }

  return {
    location,
    temp,
    condition,
    ...(feelsLike ? { feelsLike } : {}),
    ...(wind ? { wind } : {}),
    ...(humidity ? { humidity } : {}),
    ...(sunset ? { sunset } : {}),
    ...(icon ? { icon } : {}),
    ...(advice ? { advice } : {}),
    ...(refreshedAt !== undefined ? { refreshedAt } : {})
  }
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
 * structured interactive widget (with `panel` metadata and top-level `widgetStyleSheet`)
 * and proactive suggestion cards, dropping UI-only chrome cards (`create_panel`,
 * `invite_friends`, `setup`, `"Create a new panel"`) and unparsed raw `widget:<uuid>` stubs.
 */
export function parseHarkHomeCardsResponse(raw: unknown): ParsedHarkHomeCardsResponse {
  const root = asObj(raw)
  const list = Array.isArray(raw) ? raw : Array.isArray(root?.['cards']) ? root['cards'] : []
  const widgetStyleSheet = parseHarkWidgetStyleSheet(
    root?.['widgetStyleSheet'] ?? root?.['widget_style_sheet'] ?? root?.['styleSheet']
  )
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
    const isV1 = widgetSource['v'] === 1 || payload['v'] === 1
    const isWidget =
      (isV1 && (header !== null || fallback !== null)) ||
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

      const rawTs = header?.['timestampMs']
      const timestampMs =
        typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0 ? rawTs : undefined

      let panel: HarkPanelPayload | undefined
      if (isV1 && rawBody) {
        const panelBody = capUtf8String(rawBody, HARK_PANEL_BODY_MAX_BYTES).value
        const rawRuntime = widgetSource['requiredRuntimeVersion'] ?? payload['requiredRuntimeVersion']
        const runtimeVersion =
          typeof rawRuntime === 'number' && Number.isFinite(rawRuntime) && rawRuntime > 0
            ? rawRuntime
            : 3
        const isApp = widgetSource['app'] === true || payload['app'] === true
        const explicitRenderId = str(
          widgetSource['renderId'] ?? c['renderId'] ?? payload['renderId']
        ).trim()
        const renderId =
          explicitRenderId || (timestampMs !== undefined ? `${id}:${timestampMs}` : id)
        const cardStyleSheet =
          parseHarkWidgetStyleSheet(
            widgetSource['styleSheet'] ??
              widgetSource['widgetStyleSheet'] ??
              widgetSource['widget_style_sheet']
          ) ?? widgetStyleSheet
        panel = {
          cardId: id,
          renderId,
          body: panelBody,
          app: isApp,
          runtimeVersion,
          ...(cardStyleSheet ? { styleSheet: cardStyleSheet } : {}),
          frameScriptUrl: HARK_PANEL_FRAME_SCRIPT_URL
        }
      }

      // Drop unparsed widget stubs or chrome cards with no real title or content.
      if (!title || isChromeTitle(title) || isRawWidgetKey(title)) continue
      if (!summary && !widgetHtml && !panel && !header) continue

      const rawActions = Array.isArray(widgetSource['actions'])
        ? widgetSource['actions']
        : payload['actions']
      const actions = parseCardActions(rawActions)
      const attribution = extractAttribution(header)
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
        ...(panel ? { panel } : {}),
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

  return {
    cards: out,
    ...(widgetStyleSheet ? { widgetStyleSheet } : {})
  }
}

/** Backwards-compatible wrapper returning only the parsed cards array. */
export function parseHarkHomeCards(raw: unknown): ParsedHarkHomeCard[] {
  return parseHarkHomeCardsResponse(raw).cards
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
