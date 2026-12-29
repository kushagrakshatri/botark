import type { MuseMediaPartView, MuseToolCallView } from './ipc'
import type { MobileOptionWidgetView, MobileRichWidgetView } from './mobileSync'

export const MAX_MOBILE_RICH_WIDGETS_PER_MESSAGE = 16
export const MAX_MOBILE_OPTION_WIDGETS_PER_MESSAGE = 8
export const MAX_MOBILE_MEDIA_PER_MESSAGE = 16
export const MAX_MOBILE_TOOLS_PER_MESSAGE = 32
export const MAX_MOBILE_WIDGET_HTML_CHARS = 32 * 1024
export const MAX_MOBILE_WIDGET_MARKDOWN_CHARS = 32 * 1024
export const MAX_MOBILE_WIDGET_TEXT_CHARS = 4_000
export const MAX_MOBILE_WIDGET_LIST_ITEMS = 24
export const MAX_MOBILE_OPTION_CHOICES = 32
export const MAX_MOBILE_MEDIA_DATA_URL_CHARS = 12 * 1024 * 1024

const MAX_MOBILE_WIDGET_ID_CHARS = 128
const MAX_MOBILE_WIDGET_TITLE_CHARS = 300
const MAX_MOBILE_WIDGET_SUBTITLE_CHARS = 600
const MAX_MOBILE_WIDGET_LABEL_CHARS = 200
const MAX_MOBILE_WIDGET_URL_CHARS = 2_000

const SENSITIVE_WIDGET_QUERY_PARAM =
  /^(?:(?:access|auth|id|refresh|session|csrf|oauth|api|bearer|security)[_-]?)?(?:token|secret|key|password|passwd|pwd|sig|signature|credential|credentials|authorization|cookie|jwt|apikey|awsaccesskeyid|googleaccessid|key-pair-id|policy|private_key)$|^x-(?:amz|goog)-(?:signature|credential|security-token|algorithm|signedheaders|expires|date)$|^auth$|^session[_-]?id$/i

const UNSAFE_WIDGET_URI_SCHEME = /^\s*(?:javascript|vbscript|data|blob|file):/i
const SAFE_MEDIA_DATA_URL_RE =
  /^data:(?:image\/(?:png|jpe?g|gif|webp|avif|bmp|heic|heif)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf);base64,/i
const ANY_URI_SCHEME_RE = /^\s*([a-zA-Z][a-zA-Z0-9+.-]*):/

function sliceSafe(text: string, start: number, end: number): string {
  let s = Math.max(0, start)
  let e = Math.min(text.length, end)
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s)
    if (code >= 0xdc00 && code <= 0xdfff) s++
  }
  if (e > 0 && e < text.length) {
    const code = text.charCodeAt(e - 1)
    if (code >= 0xd800 && code <= 0xdbff) e--
  }
  return text.slice(s, e)
}

function clampText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return trimmed.length > maxChars ? sliceSafe(trimmed, 0, maxChars) : trimmed
}

function clampOptionalText(raw: unknown, maxChars: number): string | undefined {
  const cleaned = clampText(raw, maxChars)
  return cleaned || undefined
}

function clampRawString(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  return raw.length > maxChars ? sliceSafe(raw, 0, maxChars) : raw
}

export function sanitizeMobileWidgetUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || UNSAFE_WIDGET_URI_SCHEME.test(trimmed)) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  // Strip embedded credentials and signed/credential query parameters.
  parsed.username = ''
  parsed.password = ''
  const toDelete: string[] = []
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_WIDGET_QUERY_PARAM.test(key)) toDelete.push(key)
  }
  for (const key of toDelete) parsed.searchParams.delete(key)
  const serialized = parsed.toString()
  return serialized.length <= MAX_MOBILE_WIDGET_URL_CHARS ? serialized : undefined
}

function sanitizeMobileWidgetPath(raw: unknown, maxChars = 1_000): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || UNSAFE_WIDGET_URI_SCHEME.test(trimmed)) return undefined
  if (/^https?:\/\//i.test(trimmed)) return sanitizeMobileWidgetUrl(trimmed)
  return trimmed.length > maxChars ? sliceSafe(trimmed, 0, maxChars) : trimmed
}

function sanitizeMobileMediaPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^data:/i.test(trimmed)) {
    if (!SAFE_MEDIA_DATA_URL_RE.test(trimmed)) return undefined
    return trimmed.length <= MAX_MOBILE_MEDIA_DATA_URL_CHARS ? trimmed : undefined
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeMobileWidgetUrl(trimmed)
  }
  if (UNSAFE_WIDGET_URI_SCHEME.test(trimmed)) return undefined
  const schemeMatch = ANY_URI_SCHEME_RE.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    if (
      scheme !== 'muse-artifact' &&
      scheme !== 'muse-space' &&
      scheme !== 'harkatt' &&
      scheme !== 'harkfile' &&
      scheme !== 'grokstore' &&
      scheme !== 'grokatt'
    ) {
      return undefined
    }
  }
  return trimmed.length <= MAX_MOBILE_WIDGET_URL_CHARS
    ? trimmed
    : sliceSafe(trimmed, 0, MAX_MOBILE_WIDGET_URL_CHARS)
}

/**
 * Pure sanitizer for Mobile Sync media parts (`MuseMediaPartView`):
 * preserves safe `data:image/...` / `https://` / workspace paths, drops unsafe
 * URI schemes (`javascript:`, `data:text/html`, `file:`, `blob:`), and never calls `String(obj)`.
 */
export function sanitizeMobileMedia(
  media: readonly unknown[] | undefined
): MuseMediaPartView[] | undefined {
  if (!Array.isArray(media) || media.length === 0) return undefined
  const out: MuseMediaPartView[] = []
  for (const raw of media) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const path = sanitizeMobileMediaPath(rec['path'])
    if (!path) continue
    const isImage = rec['kind'] === 'image' || /^data:image\//i.test(path)
    const name = clampOptionalText(rec['name'], 256)
    const imageId = clampOptionalText(rec['imageId'], MAX_MOBILE_WIDGET_ID_CHARS)
    const mimeType = clampOptionalText(rec['mimeType'], 128)
    out.push({
      kind: isImage ? 'image' : 'file',
      path,
      ...(name ? { name } : {}),
      ...(imageId ? { imageId } : {}),
      ...(mimeType ? { mimeType } : {})
    })
    if (out.length >= MAX_MOBILE_MEDIA_PER_MESSAGE) break
  }
  return out.length > 0 ? out : undefined
}

/**
 * Pure sanitizer for Mobile Sync tool call pills (`MuseToolCallView`).
 */
export function sanitizeMobileTools(
  tools: readonly unknown[] | undefined
): MuseToolCallView[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out: MuseToolCallView[] = []
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const name = clampText(rec['name'], MAX_MOBILE_WIDGET_LABEL_CHARS)
    if (!name) continue
    const id = clampText(rec['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `tool_${out.length}`
    const toolType = clampOptionalText(rec['toolType'], 128)
    const summary = clampOptionalText(rec['summary'], 400)
    const rawStatus = typeof rec['status'] === 'string' ? rec['status'].trim().toLowerCase() : ''
    const status: MuseToolCallView['status'] =
      rawStatus === 'running' ||
      rawStatus === 'pending' ||
      rawStatus === 'active' ||
      rawStatus === 'started' ||
      rawStatus === 'in_progress' ||
      rawStatus === 'queued'
        ? 'running'
        : rawStatus === 'errored' || rawStatus === 'error' || rawStatus === 'failed'
          ? 'errored'
          : 'completed'
    out.push({
      id,
      name,
      ...(toolType ? { toolType } : {}),
      status,
      ...(summary ? { summary } : {})
    })
    if (out.length >= MAX_MOBILE_TOOLS_PER_MESSAGE) break
  }
  return out.length > 0 ? out : undefined
}

/**
 * Pure sanitizer for Mobile Sync rich widgets: preserves all 17 rich widget kinds
 * (Muse, Grok, Hark, Dot, Gemini), caps HTML/markdown/list/string sizes, and strips
 * unsafe URLs (`javascript:`, `data:`, etc.) plus embedded credentials / signed query params.
 */
export function sanitizeMobileRichWidgets(
  widgets: readonly unknown[] | undefined
): MobileRichWidgetView[] | undefined {
  if (!Array.isArray(widgets) || widgets.length === 0) return undefined
  const out: MobileRichWidgetView[] = []

  for (const raw of widgets) {
    if (!raw || typeof raw !== 'object') continue
    const w = raw as Record<string, unknown>
    const widgetId = clampText(w['widgetId'], MAX_MOBILE_WIDGET_ID_CHARS) || `w_${out.length}`

    switch (w['kind']) {
      case 'shopping_results':
      case 'shopping_results_v2': {
        const products: Array<{ name: string; url?: string; imageUrl?: string; price?: string; retailer?: string }> = []
        const rawProducts = Array.isArray(w['products']) ? w['products'] : []
        for (const rawProd of rawProducts) {
          if (!rawProd || typeof rawProd !== 'object') continue
          const p = rawProd as Record<string, unknown>
          const name = clampText(p['name'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const url = sanitizeMobileWidgetUrl(p['url'])
          const imageUrl = sanitizeMobileWidgetUrl(p['imageUrl'])
          const price = clampOptionalText(p['price'], 120)
          const retailer = clampOptionalText(p['retailer'], 120)
          products.push({
            name,
            ...(url ? { url } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(price ? { price } : {}),
            ...(retailer ? { retailer } : {})
          })
          if (products.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: w['kind'], widgetId, products })
        break
      }
      case 'shopping_cart': {
        const items: Array<{ id: string; name: string; quantity: number; imageUrl?: string; linePrice?: string }> = []
        const rawItems = Array.isArray(w['items']) ? w['items'] : []
        for (const rawItem of rawItems) {
          if (!rawItem || typeof rawItem !== 'object') continue
          const it = rawItem as Record<string, unknown>
          const name = clampText(it['name'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const id = clampText(it['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `item_${items.length}`
          const quantity = typeof it['quantity'] === 'number' && Number.isFinite(it['quantity']) ? it['quantity'] : 1
          const imageUrl = sanitizeMobileWidgetUrl(it['imageUrl'])
          const linePrice = clampOptionalText(it['linePrice'], 120)
          items.push({
            id,
            name,
            quantity,
            ...(imageUrl ? { imageUrl } : {}),
            ...(linePrice ? { linePrice } : {})
          })
          if (items.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const retailerName = clampOptionalText(w['retailerName'], 120)
        const subtotal = clampOptionalText(w['subtotal'], 120)
        out.push({
          kind: 'shopping_cart',
          widgetId,
          ...(retailerName ? { retailerName } : {}),
          ...(subtotal ? { subtotal } : {}),
          items
        })
        break
      }
      case 'local_map': {
        const places: Array<{ id: string; name: string; latitude: number; longitude: number; category?: string }> = []
        const rawPlaces = Array.isArray(w['places']) ? w['places'] : []
        for (const rawPlace of rawPlaces) {
          if (!rawPlace || typeof rawPlace !== 'object') continue
          const pl = rawPlace as Record<string, unknown>
          const name = clampText(pl['name'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (
            !name ||
            typeof pl['latitude'] !== 'number' ||
            !Number.isFinite(pl['latitude']) ||
            typeof pl['longitude'] !== 'number' ||
            !Number.isFinite(pl['longitude'])
          ) {
            continue
          }
          const id = clampText(pl['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `place_${places.length}`
          const category = clampOptionalText(pl['category'], 120)
          places.push({
            id,
            name,
            latitude: pl['latitude'],
            longitude: pl['longitude'],
            ...(category ? { category } : {})
          })
          if (places.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const html =
          typeof w['html'] === 'string' && w['html'].length > 0
            ? clampRawString(w['html'], MAX_MOBILE_WIDGET_HTML_CHARS)
            : undefined
        out.push({
          kind: 'local_map',
          widgetId,
          ...(html !== undefined ? { html } : {}),
          places
        })
        break
      }
      case 'marketplace_map': {
        const listings: Array<{
          id: string
          name: string
          url?: string
          price?: string
          imageUrl?: string
          latitude?: number
          longitude?: number
        }> = []
        const rawListings = Array.isArray(w['listings']) ? w['listings'] : []
        for (const rawListing of rawListings) {
          if (!rawListing || typeof rawListing !== 'object') continue
          const l = rawListing as Record<string, unknown>
          const name = clampText(l['name'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const id = clampText(l['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `listing_${listings.length}`
          const url = sanitizeMobileWidgetUrl(l['url'])
          const price = clampOptionalText(l['price'], 120)
          const imageUrl = sanitizeMobileWidgetUrl(l['imageUrl'])
          const latitude =
            typeof l['latitude'] === 'number' && Number.isFinite(l['latitude']) ? l['latitude'] : undefined
          const longitude =
            typeof l['longitude'] === 'number' && Number.isFinite(l['longitude']) ? l['longitude'] : undefined
          listings.push({
            id,
            name,
            ...(url ? { url } : {}),
            ...(price ? { price } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(latitude !== undefined ? { latitude } : {}),
            ...(longitude !== undefined ? { longitude } : {})
          })
          if (listings.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: 'marketplace_map', widgetId, listings })
        break
      }
      case 'html': {
        if (typeof w['html'] !== 'string' || !w['html']) continue
        out.push({
          kind: 'html',
          widgetId,
          html: clampRawString(w['html'], MAX_MOBILE_WIDGET_HTML_CHARS),
          ...(w['downloadable'] !== undefined ? { downloadable: Boolean(w['downloadable']) } : {})
        })
        break
      }
      case 'google_search': {
        if (typeof w['html'] !== 'string' || !w['html']) continue
        out.push({
          kind: 'google_search',
          widgetId,
          html: clampRawString(w['html'], MAX_MOBILE_WIDGET_HTML_CHARS)
        })
        break
      }
      case 'slides': {
        const label = clampText(w['label'], MAX_MOBILE_WIDGET_TITLE_CHARS)
        const slug = clampText(w['slug'], 256)
        if (!label && !slug) continue
        const path = sanitizeMobileWidgetPath(w['path'], 512)
        out.push({
          kind: 'slides',
          widgetId,
          label: label || slug,
          ...(path ? { path } : {}),
          slug
        })
        break
      }
      case 'image_options': {
        const images: Array<{ path: string; imageId?: string }> = []
        const rawImages = Array.isArray(w['images']) ? w['images'] : []
        for (const rawImg of rawImages) {
          if (!rawImg || typeof rawImg !== 'object') continue
          const img = rawImg as Record<string, unknown>
          const path = sanitizeMobileWidgetPath(img['path'], 1_000)
          if (!path) continue
          const imageId = clampOptionalText(img['imageId'], MAX_MOBILE_WIDGET_ID_CHARS)
          images.push({ path, ...(imageId ? { imageId } : {}) })
          if (images.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const selectedPath =
          w['selectedPath'] === null
            ? null
            : w['selectedPath'] !== undefined
              ? sanitizeMobileWidgetPath(w['selectedPath'], 1_000)
              : undefined
        const selectedIndices = Array.isArray(w['selectedIndices'])
          ? (w['selectedIndices'] as unknown[])
              .filter((n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)
              .slice(0, MAX_MOBILE_WIDGET_LIST_ITEMS)
          : undefined
        const baseVersion =
          typeof w['baseVersion'] === 'number' && Number.isFinite(w['baseVersion']) ? w['baseVersion'] : 0
        out.push({
          kind: 'image_options',
          widgetId,
          images,
          ...(w['multiSelect'] !== undefined ? { multiSelect: Boolean(w['multiSelect']) } : {}),
          ...(selectedPath !== undefined ? { selectedPath } : {}),
          ...(selectedIndices ? { selectedIndices } : {}),
          baseVersion
        })
        break
      }
      case 'text_with_button': {
        const text = clampText(w['text'], MAX_MOBILE_WIDGET_TEXT_CHARS)
        const buttons: Array<{ label: string; actionText?: string; url?: string; command?: string }> = []
        const rawButtons = Array.isArray(w['buttons']) ? w['buttons'] : []
        for (const rawBtn of rawButtons) {
          if (!rawBtn || typeof rawBtn !== 'object') continue
          const b = rawBtn as Record<string, unknown>
          const label = clampText(b['label'], MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!label) continue
          const actionText = clampOptionalText(b['actionText'], 1_000)
          const url = sanitizeMobileWidgetUrl(b['url'])
          const command = clampOptionalText(b['command'], 256)
          buttons.push({
            label,
            ...(actionText ? { actionText } : {}),
            ...(url ? { url } : {}),
            ...(command ? { command } : {})
          })
          if (buttons.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        if (!text && buttons.length === 0) continue
        out.push({ kind: 'text_with_button', widgetId, text, buttons })
        break
      }
      case 'generic_list': {
        const title = clampOptionalText(w['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
        const items: Array<{ id: string; title: string; subtitle?: string; sendText?: string; url?: string }> = []
        const rawItems = Array.isArray(w['items']) ? w['items'] : []
        for (const rawItem of rawItems) {
          if (!rawItem || typeof rawItem !== 'object') continue
          const it = rawItem as Record<string, unknown>
          const itemTitle = clampText(it['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!itemTitle) continue
          const id = clampText(it['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `list_${items.length}`
          const subtitle = clampOptionalText(it['subtitle'], MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          const sendText = clampOptionalText(it['sendText'], 1_000)
          const url = sanitizeMobileWidgetUrl(it['url'])
          items.push({
            id,
            title: itemTitle,
            ...(subtitle ? { subtitle } : {}),
            ...(sendText ? { sendText } : {}),
            ...(url ? { url } : {})
          })
          if (items.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({
          kind: 'generic_list',
          widgetId,
          ...(title ? { title } : {}),
          items
        })
        break
      }
      case 'voice_options': {
        const voices: Array<{ id: string; name: string; description?: string; selected?: boolean }> = []
        const rawVoices = Array.isArray(w['voices']) ? w['voices'] : []
        for (const rawVoice of rawVoices) {
          if (!rawVoice || typeof rawVoice !== 'object') continue
          const v = rawVoice as Record<string, unknown>
          const name = clampText(v['name'], MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!name) continue
          const id = clampText(v['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `voice_${voices.length}`
          const description = clampOptionalText(v['description'], MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          voices.push({
            id,
            name,
            ...(description ? { description } : {}),
            ...(v['selected'] !== undefined ? { selected: Boolean(v['selected']) } : {})
          })
          if (voices.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: 'voice_options', widgetId, voices })
        break
      }
      case 'markdown': {
        const title = clampOptionalText(w['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
        const markdown = clampRawString(w['markdown'], MAX_MOBILE_WIDGET_MARKDOWN_CHARS)
        const path = sanitizeMobileWidgetPath(w['path'], 512)
        if (!markdown && !title && !path) continue
        out.push({
          kind: 'markdown',
          widgetId,
          ...(title ? { title } : {}),
          markdown,
          ...(path ? { path } : {})
        })
        break
      }
      case 'hotel_results': {
        const hotels: Array<{ name: string; price?: string; rating?: string; url?: string; imageUrl?: string; location?: string }> = []
        const rawHotels = Array.isArray(w['hotels']) ? w['hotels'] : []
        for (const rawHotel of rawHotels) {
          if (!rawHotel || typeof rawHotel !== 'object') continue
          const h = rawHotel as Record<string, unknown>
          const name = clampText(h['name'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const price = clampOptionalText(h['price'], 120)
          const rating = clampOptionalText(h['rating'], 64)
          const url = sanitizeMobileWidgetUrl(h['url'])
          const imageUrl = sanitizeMobileWidgetUrl(h['imageUrl'])
          const location = clampOptionalText(h['location'], 200)
          hotels.push({
            name,
            ...(price ? { price } : {}),
            ...(rating ? { rating } : {}),
            ...(url ? { url } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(location ? { location } : {})
          })
          if (hotels.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: 'hotel_results', widgetId, hotels })
        break
      }
      case 'idea_cards': {
        const cards: Array<{ id: string; title: string; subtitle?: string; prompt?: string }> = []
        const rawCards = Array.isArray(w['cards']) ? w['cards'] : []
        for (const rawCard of rawCards) {
          if (!rawCard || typeof rawCard !== 'object') continue
          const c = rawCard as Record<string, unknown>
          const title = clampText(c['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!title) continue
          const id = clampText(c['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `card_${cards.length}`
          const subtitle = clampOptionalText(c['subtitle'], MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          const prompt = clampOptionalText(c['prompt'], 2_000)
          cards.push({
            id,
            title,
            ...(subtitle ? { subtitle } : {}),
            ...(prompt ? { prompt } : {})
          })
          if (cards.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: 'idea_cards', widgetId, cards })
        break
      }
      case 'grok_form': {
        const formKind =
          w['formKind'] === 'user-form' || w['formKind'] === 'secret-request' || w['formKind'] === 'messaging-card'
            ? w['formKind']
            : 'user-form'
        const entryId = clampText(w['entryId'], MAX_MOBILE_WIDGET_ID_CHARS)
        const cardVersion =
          typeof w['cardVersion'] === 'number' && Number.isFinite(w['cardVersion']) ? w['cardVersion'] : undefined
        const title = clampOptionalText(w['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
        const subtitle = clampOptionalText(w['subtitle'], MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
        const fields: Array<{
          id: string
          label: string
          type?: string
          required?: boolean
          placeholder?: string
          secret?: boolean
          options?: Array<{ id: string; label: string }>
        }> = []
        const rawFields = Array.isArray(w['fields']) ? w['fields'] : []
        for (const rawField of rawFields) {
          if (!rawField || typeof rawField !== 'object') continue
          const f = rawField as Record<string, unknown>
          const id = clampText(f['id'], MAX_MOBILE_WIDGET_ID_CHARS)
          const label = clampText(f['label'], MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!id && !label) continue
          const type = clampOptionalText(f['type'], 64)
          const placeholder = clampOptionalText(f['placeholder'], 200)
          const options = Array.isArray(f['options'])
            ? (f['options'] as unknown[])
                .filter((opt): opt is Record<string, unknown> => Boolean(opt && typeof opt === 'object'))
                .map((opt, idx) => ({
                  id: clampText(opt['id'], MAX_MOBILE_WIDGET_ID_CHARS) || `opt_${idx}`,
                  label: clampText(opt['label'], MAX_MOBILE_WIDGET_LABEL_CHARS)
                }))
                .filter((opt) => Boolean(opt.label))
                .slice(0, MAX_MOBILE_OPTION_CHOICES)
            : undefined
          fields.push({
            id: id || `field_${fields.length}`,
            label: label || id,
            ...(type ? { type } : {}),
            ...(f['required'] !== undefined ? { required: Boolean(f['required']) } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(f['secret'] !== undefined ? { secret: Boolean(f['secret']) } : {}),
            ...(options && options.length > 0 ? { options } : {})
          })
          if (fields.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({
          kind: 'grok_form',
          widgetId,
          formKind,
          entryId,
          ...(cardVersion !== undefined ? { cardVersion } : {}),
          ...(title ? { title } : {}),
          ...(subtitle ? { subtitle } : {}),
          fields,
          ...(w['submitted'] !== undefined ? { submitted: Boolean(w['submitted']) } : {})
        })
        break
      }
      case 'session_card': {
        const cardType =
          w['cardType'] === 'browser' || w['cardType'] === 'computer' || w['cardType'] === 'vault'
            ? w['cardType']
            : 'browser'
        const title = clampText(w['title'], MAX_MOBILE_WIDGET_TITLE_CHARS)
        if (!title) continue
        const subtitle = clampOptionalText(w['subtitle'], MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
        const status = clampOptionalText(w['status'], 120)
        const url = sanitizeMobileWidgetUrl(w['url'])
        const taskId = clampOptionalText(w['taskId'], MAX_MOBILE_WIDGET_ID_CHARS)
        const previewSha256 = clampOptionalText(w['previewSha256'], MAX_MOBILE_WIDGET_ID_CHARS)
        const actionLabel = clampOptionalText(w['actionLabel'], MAX_MOBILE_WIDGET_LABEL_CHARS)
        out.push({
          kind: 'session_card',
          widgetId,
          cardType,
          title,
          ...(subtitle ? { subtitle } : {}),
          ...(status ? { status } : {}),
          ...(url ? { url } : {}),
          ...(taskId ? { taskId } : {}),
          ...(previewSha256 ? { previewSha256 } : {}),
          ...(actionLabel ? { actionLabel } : {})
        })
        break
      }
    }
    if (out.length >= MAX_MOBILE_RICH_WIDGETS_PER_MESSAGE) break
  }

  return out.length > 0 ? out : undefined
}

/** Pure sanitizer for Mobile Sync option widgets (`MuseOptionWidgetView`). */
export function sanitizeMobileOptionWidgets(
  widgets: readonly unknown[] | undefined
): MobileOptionWidgetView[] | undefined {
  if (!Array.isArray(widgets) || widgets.length === 0) return undefined
  const out: MobileOptionWidgetView[] = []

  for (const raw of widgets) {
    if (!raw || typeof raw !== 'object') continue
    const w = raw as Record<string, unknown>
    if (w['kind'] !== 'option') continue
    const widgetId = clampText(w['widgetId'], MAX_MOBILE_WIDGET_ID_CHARS) || `opt_${out.length}`
    const rawOptions = Array.isArray(w['options']) ? w['options'] : []
    const rawOptionValues = Array.isArray(w['optionValues']) ? w['optionValues'] : undefined
    const options: string[] = []
    const optionValues: string[] = []
    for (let i = 0; i < rawOptions.length; i++) {
      const label = clampText(rawOptions[i], MAX_MOBILE_WIDGET_LABEL_CHARS)
      if (!label) continue
      options.push(label)
      if (rawOptionValues) {
        optionValues.push(clampText(rawOptionValues[i] ?? label, 1_000) || label)
      }
      if (options.length >= MAX_MOBILE_OPTION_CHOICES) break
    }
    const customInputPlaceholder = clampOptionalText(w['customInputPlaceholder'], 200)
    if (options.length === 0 && !customInputPlaceholder) continue
    const entryId = clampOptionalText(w['entryId'], MAX_MOBILE_WIDGET_ID_CHARS)
    const cardVersion =
      typeof w['cardVersion'] === 'number' && Number.isFinite(w['cardVersion']) ? w['cardVersion'] : undefined
    const widgetSource =
      w['widgetSource'] === 'muse' || w['widgetSource'] === 'grok-widget' || w['widgetSource'] === 'grok-card'
        ? w['widgetSource']
        : undefined
    const buttonStyle: MobileOptionWidgetView['buttonStyle'] =
      w['buttonStyle'] === 'center_aligned_filled' ? 'center_aligned_filled' : 'dotted_lines'
    const selectedText =
      w['selectedText'] === null
        ? null
        : w['selectedText'] !== undefined
          ? clampOptionalText(w['selectedText'], MAX_MOBILE_WIDGET_LABEL_CHARS)
          : undefined
    const baseVersion =
      typeof w['baseVersion'] === 'number' && Number.isFinite(w['baseVersion']) ? w['baseVersion'] : 0
    out.push({
      kind: 'option',
      widgetId,
      options,
      ...(rawOptionValues ? { optionValues } : {}),
      ...(entryId ? { entryId } : {}),
      ...(cardVersion !== undefined ? { cardVersion } : {}),
      ...(widgetSource ? { widgetSource } : {}),
      buttonStyle,
      ...(customInputPlaceholder ? { customInputPlaceholder } : {}),
      ...(selectedText !== undefined ? { selectedText } : {}),
      baseVersion
    })
    if (out.length >= MAX_MOBILE_OPTION_WIDGETS_PER_MESSAGE) break
  }

  return out.length > 0 ? out : undefined
}
