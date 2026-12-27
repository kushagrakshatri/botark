import type { AttachmentMeta, PlatformId } from '@adapters/types'
import type { MuseMediaPartView } from '@shared/ipc'
import {
  MOBILE_ALL_PLATFORM_IDS,
  MOBILE_ROOM_REFERENCE_MAX_CHARS,
  MOBILE_ROOM_REFERENCE_MAX_ITEMS,
  type MobileOptionWidgetView,
  type MobilePlatformId,
  type MobileRichWidgetView,
  type MobileSyncedAccount,
  type MobileSyncedApproval,
  type MobileSyncedBot,
  type MobileSyncedDecision,
  type MobileSyncedGroup,
  type MobileSyncedLiveRun,
  type MobileSyncedMessage,
  type MobileSyncedRoom,
  type MobileSyncedRoomBoard,
  type MobileSyncedRoomBoardCheckpoint,
  type MobileSyncedRoomBoardItem,
  type MobileSyncedRoomBoardItemStatus,
  type MobileSyncedRoomBoardPhase,
  type MobileSyncedRoomMemory,
  type MobileSyncedRoomMessage,
  type MobileSyncedRoomReference,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { getBridge } from '@/lib/bridge'
import type { CollabRoom, RoomBoard, RoomMember, RoomMessage, RoomReference } from '@/rooms/model'
import { sliceSafe } from '@/rooms/roomMemory'
import type { RoomTurnProgress } from '@/rooms/roomStore'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage, ChatOptionWidget, ChatRichWidget, ChatToolCall } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'

const MAX_MESSAGES_PER_BOT = 60
const MAX_MESSAGES_PER_ROOM = 60
const MAX_TASKS_PER_ROOM = 40
const MAX_ACTIVE_SPEAKERS_PER_ROOM = 12
const MAX_BOARD_ITEMS_PER_ROOM = 32
const MAX_BOARD_ENTRIES_PER_ROOM = 24
const MAX_BOARD_BRIEF_CHARS = 2_000
const MAX_BOARD_ENTRY_CHARS = 300
const MAX_BOARD_ARTIFACT_URL_CHARS = 1_000
const MAX_BOARD_CHECKPOINT_REASONS = 10
const MAX_BOARD_VERIFICATION_NOTES = 10
const MAX_BOARD_NOTE_CHARS = 240
const MAX_MEDIA_CACHE_ENTRIES = 512
const MAX_MOBILE_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_MOBILE_VIDEO_BYTES = 8 * 1024 * 1024

export const MAX_MOBILE_RICH_WIDGETS_PER_MESSAGE = 16
export const MAX_MOBILE_OPTION_WIDGETS_PER_MESSAGE = 8
export const MAX_MOBILE_WIDGET_HTML_CHARS = 32 * 1024
export const MAX_MOBILE_WIDGET_MARKDOWN_CHARS = 32 * 1024
export const MAX_MOBILE_WIDGET_TEXT_CHARS = 4_000
export const MAX_MOBILE_WIDGET_LIST_ITEMS = 24
export const MAX_MOBILE_OPTION_CHOICES = 32
const MAX_MOBILE_WIDGET_ID_CHARS = 128
const MAX_MOBILE_WIDGET_TITLE_CHARS = 300
const MAX_MOBILE_WIDGET_SUBTITLE_CHARS = 600
const MAX_MOBILE_WIDGET_LABEL_CHARS = 200
const MAX_MOBILE_WIDGET_URL_CHARS = 2_000

const SENSITIVE_WIDGET_QUERY_PARAM =
  /^(?:(?:access|auth|id|refresh|session|csrf|oauth|api|bearer|security)[_-]?)?(?:token|secret|key|password|passwd|pwd|sig|signature|credential|credentials|authorization|cookie|jwt|apikey|awsaccesskeyid|googleaccessid|key-pair-id|policy|private_key)$|^x-(?:amz|goog)-(?:signature|credential|security-token|algorithm|signedheaders|expires|date)$|^auth$|^session[_-]?id$/i

const UNSAFE_WIDGET_URI_SCHEME = /^\s*(?:javascript|vbscript|data|blob|file):/i

const VALID_BOARD_PHASES = new Set<MobileSyncedRoomBoardPhase>(['kickoff', 'executing', 'reviewing', 'done'])
const VALID_BOARD_ITEM_STATUSES = new Set<MobileSyncedRoomBoardItemStatus>([
  'pending',
  'running',
  'background',
  'done',
  'failed',
  'skipped'
])

const resolvedMediaCache = new Map<string, MuseMediaPartView>()
const pendingMediaResolves = new Set<string>()
const failedMediaResolves = new Set<string>()
let mediaCacheVersion = 0

export function clearFailedMediaForAccount(accountId: string): void {
  const prefix = `${accountId}::`
  let cleared = false
  for (const key of failedMediaResolves) {
    if (key.startsWith(prefix)) {
      failedMediaResolves.delete(key)
      cleared = true
    }
  }
  if (cleared) mediaCacheVersion++
}

function rememberResolvedMedia(key: string, part: MuseMediaPartView): void {
  if (resolvedMediaCache.has(key)) resolvedMediaCache.delete(key)
  resolvedMediaCache.set(key, part)
  mediaCacheVersion++
  while (resolvedMediaCache.size > MAX_MEDIA_CACHE_ENTRIES) {
    const oldest = resolvedMediaCache.keys().next().value
    if (!oldest) break
    resolvedMediaCache.delete(oldest)
    failedMediaResolves.add(oldest)
  }
}

function mapAttachmentsToMedia(attachments: AttachmentMeta[] | undefined): MuseMediaPartView[] {
  if (!attachments || attachments.length === 0) return []
  const out: MuseMediaPartView[] = []
  for (const att of attachments) {
    if (!att) continue
    const mime = att.mimeType || 'application/octet-stream'
    const dataUrl = att.dataBase64 ? `data:${mime};base64,${att.dataBase64}` : undefined
    const isImg = mime.startsWith('image/')
    if (isImg && dataUrl && dataUrl.length <= MAX_MOBILE_IMAGE_BYTES * 1.4) {
      out.push({
        kind: 'image',
        path: dataUrl,
        name: att.name,
        mimeType: mime
      })
    } else {
      out.push({
        kind: 'file',
        path:
          dataUrl && dataUrl.length <= MAX_MOBILE_VIDEO_BYTES * 1.4
            ? dataUrl
            : att.name || 'attachment',
        name: att.name,
        mimeType: mime
      })
    }
  }
  return out
}

export interface ResolvedMobileMedia {
  media: MuseMediaPartView[] | undefined
  revalidate: boolean
}

export function resolveMobileMedia(
  accountId: string,
  rawMedia: MuseMediaPartView[] | undefined,
  attachments: AttachmentMeta[] | undefined,
  onResolved?: () => void
): ResolvedMobileMedia {
  if (!rawMedia?.length && !attachments?.length) return { media: undefined, revalidate: false }
  const combined: MuseMediaPartView[] = [...mapAttachmentsToMedia(attachments)]
  let revalidate = false

  for (const part of rawMedia ?? []) {
    if (!part || !part.path) continue
    if (part.path.startsWith('data:')) {
      const isImg = part.kind === 'image' || part.path.startsWith('data:image/')
      combined.push({
        ...part,
        kind: isImg ? 'image' : 'file'
      })
      continue
    }

    const cacheKey = `${accountId}::${part.path}`
    const cached = resolvedMediaCache.get(cacheKey)
    if (cached) {
      combined.push(cached)
      continue
    }

    // Keep original placeholder while background fetch resolves `fs.raw` / session media into a `data:` URI.
    combined.push(part)

    const muse = getBridge()?.muse
    const ownerPlatform = accountId ? useBotStore.getState().accounts[accountId]?.platformId : undefined
    const isMuseAccount = !ownerPlatform || ownerPlatform === 'meta-muse'
    if (
      accountId &&
      isMuseAccount &&
      muse?.previewWorkspaceFile &&
      !pendingMediaResolves.has(cacheKey) &&
      !failedMediaResolves.has(cacheKey)
    ) {
      revalidate = true
      pendingMediaResolves.add(cacheKey)
      void muse
        .previewWorkspaceFile(accountId, part.path)
        .then((res) => {
          if (!res?.dataBase64) {
            failedMediaResolves.add(cacheKey)
            return
          }
          const mime = res.mimeType || part.mimeType || 'application/octet-stream'
          if (mime.startsWith('image/') && res.byteLength <= MAX_MOBILE_IMAGE_BYTES) {
            rememberResolvedMedia(cacheKey, {
              kind: 'image',
              path: `data:${mime};base64,${res.dataBase64}`,
              name: part.name || part.path.split('/').pop(),
              imageId: part.imageId,
              mimeType: mime
            })
            onResolved?.()
          } else if (mime.startsWith('video/') && res.byteLength <= MAX_MOBILE_VIDEO_BYTES) {
            rememberResolvedMedia(cacheKey, {
              kind: 'file',
              path: `data:${mime};base64,${res.dataBase64}`,
              name: part.name || part.path.split('/').pop() || 'video.mp4',
              imageId: part.imageId,
              mimeType: mime
            })
            onResolved?.()
          } else {
            failedMediaResolves.add(cacheKey)
          }
        })
        .catch(() => {
          failedMediaResolves.add(cacheKey)
        })
        .finally(() => {
          pendingMediaResolves.delete(cacheKey)
        })
    }
  }

  return { media: combined.length > 0 ? combined : undefined, revalidate }
}

export function resolveMediaForMobile(
  accountId: string,
  rawMedia: MuseMediaPartView[] | undefined,
  attachments: AttachmentMeta[] | undefined,
  onResolved?: () => void
): MuseMediaPartView[] | undefined {
  return resolveMobileMedia(accountId, rawMedia, attachments, onResolved).media
}

/**
 * Every desktop platform is emitted into the full snapshot; the main-process
 * server strips `'orca'` and the five extended platforms per client unless
 * that client advertised `orca-platform-v1` / `extended-platforms-v1`.
 */
const MOBILE_PLATFORM_IDS = new Set<string>(MOBILE_ALL_PLATFORM_IDS)

function toMobilePlatformId(platformId: PlatformId): MobilePlatformId | undefined {
  return MOBILE_PLATFORM_IDS.has(platformId) ? (platformId as MobilePlatformId) : undefined
}

/** Bounds room text attachments for the mobile wire (12 items, 2,000 chars each). */
export function mapRoomReferencesForMobile(
  references: readonly RoomReference[] | undefined
): MobileSyncedRoomReference[] | undefined {
  if (!references?.length) return undefined
  const out: MobileSyncedRoomReference[] = []
  for (const ref of references) {
    if (!ref || typeof ref.text !== 'string') continue
    const text = ref.text.length > MOBILE_ROOM_REFERENCE_MAX_CHARS
      ? sliceSafe(ref.text, 0, MOBILE_ROOM_REFERENCE_MAX_CHARS)
      : ref.text
    if (!text.trim()) continue
    out.push({ label: typeof ref.label === 'string' ? ref.label : '', text })
    if (out.length >= MOBILE_ROOM_REFERENCE_MAX_ITEMS) break
  }
  return out.length > 0 ? out : undefined
}

function clampBoardText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return trimmed.length > maxChars ? sliceSafe(trimmed, 0, maxChars) : trimmed
}

function clampOptionalText(raw: unknown, maxChars: number): string | undefined {
  const cleaned = clampBoardText(raw, maxChars)
  return cleaned || undefined
}

function clampRawString(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  return raw.length > maxChars ? sliceSafe(raw, 0, maxChars) : raw
}

function sanitizeMobileWidgetUrl(raw: unknown): string | undefined {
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

/**
 * Pure sanitizer for Mobile Sync rich widgets: preserves all 17 rich widget kinds
 * (Muse, Grok, Hark, Dot, Gemini), caps HTML/markdown/list/string sizes, and strips
 * unsafe URLs (`javascript:`, `data:`, etc.) plus embedded credentials / signed query params.
 */
export function sanitizeMobileRichWidgets(
  widgets: readonly ChatRichWidget[] | undefined
): MobileRichWidgetView[] | undefined {
  if (!Array.isArray(widgets) || widgets.length === 0) return undefined
  const out: MobileRichWidgetView[] = []

  for (const w of widgets) {
    if (!w || typeof w !== 'object') continue
    const widgetId = clampBoardText(w.widgetId, MAX_MOBILE_WIDGET_ID_CHARS) || `w_${out.length}`

    switch (w.kind) {
      case 'shopping_results':
      case 'shopping_results_v2': {
        const products: Array<{ name: string; url?: string; imageUrl?: string; price?: string; retailer?: string }> = []
        for (const p of w.products ?? []) {
          if (!p || typeof p !== 'object') continue
          const name = clampBoardText(p.name, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const url = sanitizeMobileWidgetUrl(p.url)
          const imageUrl = sanitizeMobileWidgetUrl(p.imageUrl)
          const price = clampOptionalText(p.price, 120)
          const retailer = clampOptionalText(p.retailer, 120)
          products.push({
            name,
            ...(url ? { url } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(price ? { price } : {}),
            ...(retailer ? { retailer } : {})
          })
          if (products.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: w.kind, widgetId, products })
        break
      }
      case 'shopping_cart': {
        const items: Array<{ id: string; name: string; quantity: number; imageUrl?: string; linePrice?: string }> = []
        for (const it of w.items ?? []) {
          if (!it || typeof it !== 'object') continue
          const name = clampBoardText(it.name, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const id = clampBoardText(it.id, MAX_MOBILE_WIDGET_ID_CHARS) || `item_${items.length}`
          const quantity = typeof it.quantity === 'number' && Number.isFinite(it.quantity) ? it.quantity : 1
          const imageUrl = sanitizeMobileWidgetUrl(it.imageUrl)
          const linePrice = clampOptionalText(it.linePrice, 120)
          items.push({
            id,
            name,
            quantity,
            ...(imageUrl ? { imageUrl } : {}),
            ...(linePrice ? { linePrice } : {})
          })
          if (items.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const retailerName = clampOptionalText(w.retailerName, 120)
        const subtotal = clampOptionalText(w.subtotal, 120)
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
        for (const pl of w.places ?? []) {
          if (!pl || typeof pl !== 'object') continue
          const name = clampBoardText(pl.name, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name || typeof pl.latitude !== 'number' || !Number.isFinite(pl.latitude) ||
              typeof pl.longitude !== 'number' || !Number.isFinite(pl.longitude)) {
            continue
          }
          const id = clampBoardText(pl.id, MAX_MOBILE_WIDGET_ID_CHARS) || `place_${places.length}`
          const category = clampOptionalText(pl.category, 120)
          places.push({
            id,
            name,
            latitude: pl.latitude,
            longitude: pl.longitude,
            ...(category ? { category } : {})
          })
          if (places.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const html = typeof w.html === 'string' && w.html.length > 0
          ? clampRawString(w.html, MAX_MOBILE_WIDGET_HTML_CHARS)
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
        for (const l of w.listings ?? []) {
          if (!l || typeof l !== 'object') continue
          const name = clampBoardText(l.name, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const id = clampBoardText(l.id, MAX_MOBILE_WIDGET_ID_CHARS) || `listing_${listings.length}`
          const url = sanitizeMobileWidgetUrl(l.url)
          const price = clampOptionalText(l.price, 120)
          const imageUrl = sanitizeMobileWidgetUrl(l.imageUrl)
          const latitude = typeof l.latitude === 'number' && Number.isFinite(l.latitude) ? l.latitude : undefined
          const longitude = typeof l.longitude === 'number' && Number.isFinite(l.longitude) ? l.longitude : undefined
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
        if (typeof w.html !== 'string' || !w.html) continue
        out.push({
          kind: 'html',
          widgetId,
          html: clampRawString(w.html, MAX_MOBILE_WIDGET_HTML_CHARS),
          ...(w.downloadable !== undefined ? { downloadable: Boolean(w.downloadable) } : {})
        })
        break
      }
      case 'google_search': {
        if (typeof w.html !== 'string' || !w.html) continue
        out.push({
          kind: 'google_search',
          widgetId,
          html: clampRawString(w.html, MAX_MOBILE_WIDGET_HTML_CHARS)
        })
        break
      }
      case 'slides': {
        const label = clampBoardText(w.label, MAX_MOBILE_WIDGET_TITLE_CHARS)
        const slug = clampBoardText(w.slug, 256)
        if (!label && !slug) continue
        const path = sanitizeMobileWidgetPath(w.path, 512)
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
        for (const img of w.images ?? []) {
          if (!img || typeof img !== 'object') continue
          const path = sanitizeMobileWidgetPath(img.path, 1_000)
          if (!path) continue
          const imageId = clampOptionalText(img.imageId, MAX_MOBILE_WIDGET_ID_CHARS)
          images.push({ path, ...(imageId ? { imageId } : {}) })
          if (images.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        const selectedPath = w.selectedPath === null
          ? null
          : w.selectedPath !== undefined
            ? sanitizeMobileWidgetPath(w.selectedPath, 1_000)
            : undefined
        const selectedIndices = Array.isArray(w.selectedIndices)
          ? (w.selectedIndices as unknown[])
              .filter((n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)
              .slice(0, MAX_MOBILE_WIDGET_LIST_ITEMS)
          : undefined
        const baseVersion = typeof w.baseVersion === 'number' && Number.isFinite(w.baseVersion) ? w.baseVersion : 0
        out.push({
          kind: 'image_options',
          widgetId,
          images,
          ...(w.multiSelect !== undefined ? { multiSelect: Boolean(w.multiSelect) } : {}),
          ...(selectedPath !== undefined ? { selectedPath } : {}),
          ...(selectedIndices ? { selectedIndices } : {}),
          baseVersion
        })
        break
      }
      case 'text_with_button': {
        const text = clampBoardText(w.text, MAX_MOBILE_WIDGET_TEXT_CHARS)
        const buttons: Array<{ label: string; actionText?: string; url?: string; command?: string }> = []
        for (const b of w.buttons ?? []) {
          if (!b || typeof b !== 'object') continue
          const label = clampBoardText(b.label, MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!label) continue
          const actionText = clampOptionalText(b.actionText, 1_000)
          const url = sanitizeMobileWidgetUrl(b.url)
          const command = clampOptionalText(b.command, 256)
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
        const title = clampOptionalText(w.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
        const items: Array<{ id: string; title: string; subtitle?: string; sendText?: string; url?: string }> = []
        for (const it of w.items ?? []) {
          if (!it || typeof it !== 'object') continue
          const itemTitle = clampBoardText(it.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!itemTitle) continue
          const id = clampBoardText(it.id, MAX_MOBILE_WIDGET_ID_CHARS) || `list_${items.length}`
          const subtitle = clampOptionalText(it.subtitle, MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          const sendText = clampOptionalText(it.sendText, 1_000)
          const url = sanitizeMobileWidgetUrl(it.url)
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
        for (const v of w.voices ?? []) {
          if (!v || typeof v !== 'object') continue
          const name = clampBoardText(v.name, MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!name) continue
          const id = clampBoardText(v.id, MAX_MOBILE_WIDGET_ID_CHARS) || `voice_${voices.length}`
          const description = clampOptionalText(v.description, MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          voices.push({
            id,
            name,
            ...(description ? { description } : {}),
            ...(v.selected !== undefined ? { selected: Boolean(v.selected) } : {})
          })
          if (voices.length >= MAX_MOBILE_WIDGET_LIST_ITEMS) break
        }
        out.push({ kind: 'voice_options', widgetId, voices })
        break
      }
      case 'markdown': {
        const title = clampOptionalText(w.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
        const markdown = clampRawString(w.markdown, MAX_MOBILE_WIDGET_MARKDOWN_CHARS)
        const path = sanitizeMobileWidgetPath(w.path, 512)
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
        for (const h of w.hotels ?? []) {
          if (!h || typeof h !== 'object') continue
          const name = clampBoardText(h.name, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!name) continue
          const price = clampOptionalText(h.price, 120)
          const rating = clampOptionalText(h.rating, 64)
          const url = sanitizeMobileWidgetUrl(h.url)
          const imageUrl = sanitizeMobileWidgetUrl(h.imageUrl)
          const location = clampOptionalText(h.location, 200)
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
        for (const c of w.cards ?? []) {
          if (!c || typeof c !== 'object') continue
          const title = clampBoardText(c.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
          if (!title) continue
          const id = clampBoardText(c.id, MAX_MOBILE_WIDGET_ID_CHARS) || `card_${cards.length}`
          const subtitle = clampOptionalText(c.subtitle, MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
          const prompt = clampOptionalText(c.prompt, 2_000)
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
          w.formKind === 'user-form' || w.formKind === 'secret-request' || w.formKind === 'messaging-card'
            ? w.formKind
            : 'user-form'
        const entryId = clampBoardText(w.entryId, MAX_MOBILE_WIDGET_ID_CHARS)
        const cardVersion = typeof w.cardVersion === 'number' && Number.isFinite(w.cardVersion) ? w.cardVersion : undefined
        const title = clampOptionalText(w.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
        const subtitle = clampOptionalText(w.subtitle, MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
        const fields: Array<{
          id: string
          label: string
          type?: string
          required?: boolean
          placeholder?: string
          secret?: boolean
          options?: Array<{ id: string; label: string }>
        }> = []
        for (const f of w.fields ?? []) {
          if (!f || typeof f !== 'object') continue
          const id = clampBoardText(f.id, MAX_MOBILE_WIDGET_ID_CHARS)
          const label = clampBoardText(f.label, MAX_MOBILE_WIDGET_LABEL_CHARS)
          if (!id && !label) continue
          const type = clampOptionalText(f.type, 64)
          const placeholder = clampOptionalText(f.placeholder, 200)
          const options = Array.isArray(f.options)
            ? (f.options as unknown[])
                .filter((opt: unknown): opt is { id: string; label: string } => Boolean(opt && typeof opt === 'object'))
                .map((opt: { id: string; label: string }, idx: number) => ({
                  id: clampBoardText(opt.id, MAX_MOBILE_WIDGET_ID_CHARS) || `opt_${idx}`,
                  label: clampBoardText(opt.label, MAX_MOBILE_WIDGET_LABEL_CHARS)
                }))
                .filter((opt: { id: string; label: string }) => Boolean(opt.label))
                .slice(0, MAX_MOBILE_OPTION_CHOICES)
            : undefined
          fields.push({
            id: id || `field_${fields.length}`,
            label: label || id,
            ...(type ? { type } : {}),
            ...(f.required !== undefined ? { required: Boolean(f.required) } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(f.secret !== undefined ? { secret: Boolean(f.secret) } : {}),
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
          ...(w.submitted !== undefined ? { submitted: Boolean(w.submitted) } : {})
        })
        break
      }
      case 'session_card': {
        const cardType =
          w.cardType === 'browser' || w.cardType === 'computer' || w.cardType === 'vault'
            ? w.cardType
            : 'browser'
        const title = clampBoardText(w.title, MAX_MOBILE_WIDGET_TITLE_CHARS)
        if (!title) continue
        const subtitle = clampOptionalText(w.subtitle, MAX_MOBILE_WIDGET_SUBTITLE_CHARS)
        const status = clampOptionalText(w.status, 120)
        const url = sanitizeMobileWidgetUrl(w.url)
        const taskId = clampOptionalText(w.taskId, MAX_MOBILE_WIDGET_ID_CHARS)
        const previewSha256 = clampOptionalText(w.previewSha256, MAX_MOBILE_WIDGET_ID_CHARS)
        const actionLabel = clampOptionalText(w.actionLabel, MAX_MOBILE_WIDGET_LABEL_CHARS)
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
  widgets: readonly ChatOptionWidget[] | undefined
): MobileOptionWidgetView[] | undefined {
  if (!Array.isArray(widgets) || widgets.length === 0) return undefined
  const out: MobileOptionWidgetView[] = []

  for (const w of widgets) {
    if (!w || typeof w !== 'object' || w.kind !== 'option') continue
    const widgetId = clampBoardText(w.widgetId, MAX_MOBILE_WIDGET_ID_CHARS) || `opt_${out.length}`
    const rawOptions = Array.isArray(w.options) ? w.options : []
    const rawOptionValues = Array.isArray(w.optionValues) ? w.optionValues : undefined
    const options: string[] = []
    const optionValues: string[] = []
    for (let i = 0; i < rawOptions.length; i++) {
      const label = clampBoardText(rawOptions[i], MAX_MOBILE_WIDGET_LABEL_CHARS)
      if (!label) continue
      options.push(label)
      if (rawOptionValues) {
        optionValues.push(clampBoardText(rawOptionValues[i] ?? label, 1_000) || label)
      }
      if (options.length >= MAX_MOBILE_OPTION_CHOICES) break
    }
    const customInputPlaceholder = clampOptionalText(w.customInputPlaceholder, 200)
    if (options.length === 0 && !customInputPlaceholder) continue
    const entryId = clampOptionalText(w.entryId, MAX_MOBILE_WIDGET_ID_CHARS)
    const cardVersion = typeof w.cardVersion === 'number' && Number.isFinite(w.cardVersion) ? w.cardVersion : undefined
    const widgetSource =
      w.widgetSource === 'muse' || w.widgetSource === 'grok-widget' || w.widgetSource === 'grok-card'
        ? w.widgetSource
        : undefined
    const buttonStyle: MobileOptionWidgetView['buttonStyle'] =
      w.buttonStyle === 'center_aligned_filled' ? 'center_aligned_filled' : 'dotted_lines'
    const selectedText = w.selectedText === null
      ? null
      : w.selectedText !== undefined
        ? clampOptionalText(w.selectedText, MAX_MOBILE_WIDGET_LABEL_CHARS)
        : undefined
    const baseVersion = typeof w.baseVersion === 'number' && Number.isFinite(w.baseVersion) ? w.baseVersion : 0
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

/** Bounds and clones active parallel speakers for the mobile wire. */
export function mapActiveSpeakersForMobile(
  activeSpeakers: readonly string[] | undefined
): string[] | undefined {
  if (!activeSpeakers?.length) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const speaker of activeSpeakers) {
    if (typeof speaker !== 'string') continue
    const cleaned = clampBoardText(speaker, 120)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= MAX_ACTIVE_SPEAKERS_PER_ROOM) break
  }
  return out.length > 0 ? out : undefined
}

/** Sanitizes and bounds a room's Living Team Board for the mobile wire. */
export function mapRoomBoardForMobile(
  board: RoomBoard | undefined
): MobileSyncedRoomBoard | undefined {
  if (!board || typeof board !== 'object') return undefined
  const phase: MobileSyncedRoomBoardPhase = VALID_BOARD_PHASES.has(board.phase) ? board.phase : 'kickoff'
  const wave = typeof board.wave === 'number' && Number.isFinite(board.wave) && board.wave >= 1
    ? Math.floor(board.wave)
    : 1
  const items: MobileSyncedRoomBoardItem[] = []
  for (const item of board.items ?? []) {
    if (!item || typeof item !== 'object') continue
    const id = clampBoardText(item.id, 128)
    const ownerBotId = clampBoardText(item.ownerBotId, 128)
    const ownerName = clampBoardText(item.ownerName, 120)
    if (!ownerBotId && !ownerName) continue
    const status: MobileSyncedRoomBoardItemStatus = VALID_BOARD_ITEM_STATUSES.has(item.status)
      ? item.status
      : 'pending'
    const artifactUrl = clampBoardText(item.artifactUrl, MAX_BOARD_ARTIFACT_URL_CHARS)
    items.push({
      id: id || `${ownerBotId || ownerName}_${items.length}`,
      ownerBotId,
      ownerName,
      summary: clampBoardText(item.summary, MAX_BOARD_ENTRY_CHARS),
      status,
      ...(artifactUrl ? { artifactUrl } : {}),
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0
    })
    if (items.length >= MAX_BOARD_ITEMS_PER_ROOM) break
  }
  const mapEntries = (
    entries: readonly string[] | undefined,
    maxItems = MAX_BOARD_ENTRIES_PER_ROOM,
    maxChars = MAX_BOARD_ENTRY_CHARS
  ): string[] => {
    const out: string[] = []
    for (const entry of entries ?? []) {
      const cleaned = clampBoardText(entry, maxChars)
      if (!cleaned) continue
      out.push(cleaned)
      if (out.length >= maxItems) break
    }
    return out
  }
  const leadBotId = clampBoardText(board.leadBotId, 128)
  let checkpoint: MobileSyncedRoomBoardCheckpoint | undefined
  if (
    board.checkpoint &&
    typeof board.checkpoint === 'object' &&
    (board.checkpoint.kind === 'checkpoint' || board.checkpoint.kind === 'needs_user')
  ) {
    checkpoint = {
      kind: board.checkpoint.kind,
      ...(board.checkpoint.ownerBotId ? { ownerBotId: clampBoardText(board.checkpoint.ownerBotId, 128) } : {}),
      at:
        typeof board.checkpoint.at === 'number' && Number.isFinite(board.checkpoint.at)
          ? board.checkpoint.at
          : 0,
      reasons: mapEntries(board.checkpoint.reasons, MAX_BOARD_CHECKPOINT_REASONS, MAX_BOARD_NOTE_CHARS)
    }
  }
  const verificationNotes = mapEntries(
    board.verificationNotes,
    MAX_BOARD_VERIFICATION_NOTES,
    MAX_BOARD_NOTE_CHARS
  )
  return {
    taskId: clampBoardText(board.taskId, 128),
    brief: clampBoardText(board.brief, MAX_BOARD_BRIEF_CHARS),
    ...(leadBotId ? { leadBotId } : {}),
    phase,
    wave,
    items,
    decisions: mapEntries(board.decisions),
    openQuestions: mapEntries(board.openQuestions),
    ...(checkpoint ? { checkpoint } : {}),
    ...(verificationNotes.length > 0 ? { verificationNotes } : {}),
    updatedAt: typeof board.updatedAt === 'number' && Number.isFinite(board.updatedAt) ? board.updatedAt : 0
  }
}

interface CachedBotMessage {
  mediaVersion: number
  revalidate: boolean
  mapped: MobileSyncedMessage
}

interface CachedRoomMessage {
  mediaVersion: number
  revalidate: boolean
  mapped: MobileSyncedRoomMessage
}

interface CachedBotTail {
  source: ChatMessage[]
  start: number
  out: MobileSyncedMessage[]
}

interface CachedMobileRoom {
  title: string
  pinned: boolean | undefined
  mode: CollabRoom['mode']
  coordinatorId: string | undefined
  boardLeadBotId: string | undefined
  limit: number
  brief: string
  finalId: string | undefined
  createdAt: number | undefined
  speaker: string | undefined
  activeSpeakersRef: readonly string[] | undefined
  activeSpeakersOut: string[] | undefined
  error: string | undefined
  turnProgress: RoomTurnProgress | undefined
  liveReply: RoomMessage | undefined
  liveReplyText: string | undefined
  liveReplyRichWidgets: readonly ChatRichWidget[] | undefined
  liveReplyWidgets: readonly ChatOptionWidget[] | undefined
  liveReplyTools: readonly ChatToolCall[] | undefined
  onlineBotIds: ReadonlySet<string>
  botsRef: readonly Bot[]
  roomMembersRef: readonly RoomMember[]
  roomMembersById: ReadonlyMap<string, RoomMember>
  messagesRef: readonly RoomMessage[]
  messageCount: number
  lastMessage: RoomMessage | undefined
  taskSnapshot: ReturnType<typeof deriveRoomTasks>
  membersOut: MobileSyncedRoom['members']
  tasksOut: MobileSyncedRoom['tasks']
  messagesOut: MobileSyncedRoomMessage[]
  liveReplyOut: MobileSyncedRoomMessage | undefined
  memoryRef: CollabRoom['memory']
  memoryOut: MobileSyncedRoomMemory | undefined
  promptBudget: CollabRoom['promptBudget']
  promptBudgetOut: MobileSyncedRoom['promptBudget']
  branchOriginRef: CollabRoom['branchOrigin']
  branchOriginParentTitle: string | undefined
  branchOriginOut: MobileSyncedRoom['branchOrigin']
  boardRef: CollabRoom['board']
  boardOut: MobileSyncedRoomBoard | undefined
  mapped: MobileSyncedRoom
}

/**
 * Incremental workspace snapshot builder. Reuses unchanged sections, per-bot
 * message tails, per-message media mappings, and per-room derivations via
 * structural sharing so streaming one bot/room never rebuilds the whole workspace.
 */
export function createMobileSnapshotBuilder(): (
  onMediaResolved?: () => void,
  approvals?: Record<string, MobileSyncedApproval[]>,
  decisions?: readonly MobileSyncedDecision[],
  activeRuns?: readonly MobileSyncedLiveRun[]
) => MobileWorkspaceSnapshot {
  let accountsRef: Record<string, BotAccount> | undefined
  let accountsOut: Record<string, MobileSyncedAccount> = {}

  let botsRef: readonly Bot[] | undefined
  let messagesRef: Record<string, ChatMessage[]> | undefined
  let botPlatformById = new Map<string, PlatformId>()
  let botsOut: MobileSyncedBot[] = []
  const botEntryCache = new WeakMap<Bot, { lastMsgAt: number; mapped: MobileSyncedBot }>()

  let groupsRef: ReturnType<typeof useBotStore.getState>['groups'] | undefined
  let collapsedRef: Record<string, boolean> | undefined
  let groupsOut: MobileSyncedGroup[] = []

  let approvalsSource: Record<string, MobileSyncedApproval[]> | undefined
  let approvalsAccountsRef: Record<string, BotAccount> | undefined
  let approvalsOut: Record<string, MobileSyncedApproval[]> = {}

  let decisionsSource: readonly MobileSyncedDecision[] | undefined
  let decisionsAccountsRef: Record<string, MobileSyncedAccount> | undefined
  let decisionsOut: MobileSyncedDecision[] = []

  let activeRunsSource: readonly MobileSyncedLiveRun[] | undefined
  let activeRunsOut: MobileSyncedLiveRun[] = []

  let onlineBotsRef: readonly Bot[] | undefined
  let onlineAccountsRef: Record<string, BotAccount> | undefined
  let onlineBotIds = new Set<string>()

  const messageCache = new WeakMap<ChatMessage, CachedBotMessage>()
  const roomMessageCache = new WeakMap<RoomMessage, CachedRoomMessage>()
  const botTailCache = new Map<string, CachedBotTail>()
  const roomCache = new WeakMap<CollabRoom, CachedMobileRoom>()
  const lastRoomCacheById = new Map<string, CachedMobileRoom>()
  let messagesOut: Record<string, MobileSyncedMessage[]> = {}
  let roomsOut: MobileSyncedRoom[] = []
  let lastMediaVersion = -1

  const mapBotMessage = (m: ChatMessage, onMediaResolved?: () => void): MobileSyncedMessage => {
    const cached = messageCache.get(m)
    if (cached && (!cached.revalidate || cached.mediaVersion === mediaCacheVersion)) {
      return cached.mapped
    }
    const resolved = resolveMobileMedia(m.accountId, m.media, m.attachments, onMediaResolved)
    const richWidgets = sanitizeMobileRichWidgets(m.richWidgets)
    const widgets = sanitizeMobileOptionWidgets(m.widgets)
    const mapped: MobileSyncedMessage = {
      id: m.id,
      botId: m.botId,
      accountId: m.accountId,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
      delivery: m.delivery,
      error: m.error,
      tools: m.tools,
      media: resolved.media,
      ...(richWidgets ? { richWidgets } : {}),
      ...(widgets ? { widgets } : {})
    }
    messageCache.set(m, { mediaVersion: mediaCacheVersion, revalidate: resolved.revalidate, mapped })
    return mapped
  }

  const mapRoomMessageCached = (m: RoomMessage, onMediaResolved?: () => void): MobileSyncedRoomMessage => {
    const cached = roomMessageCache.get(m)
    if (cached && (!cached.revalidate || cached.mediaVersion === mediaCacheVersion)) {
      return cached.mapped
    }
    const resolved = m.media?.length
      ? resolveMobileMedia(m.mediaSource?.accountId ?? '', m.media, undefined, onMediaResolved)
      : { media: undefined, revalidate: false }
    const richWidgets = sanitizeMobileRichWidgets(m.richWidgets)
    const widgets = sanitizeMobileOptionWidgets(m.widgets)
    const references = mapRoomReferencesForMobile(m.references)
    const mapped: MobileSyncedRoomMessage = {
      id: m.id,
      author: m.author,
      ...(m.authorBotId ? { authorBotId: m.authorBotId } : {}),
      text: m.text,
      ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
      ...(m.notice ? { notice: true } : {}),
      ...(m.final ? { final: true } : {}),
      ...(m.handoffBotIds?.length ? { handoffBotIds: m.handoffBotIds } : {}),
      ...(resolved.media ? { media: resolved.media } : {}),
      ...(richWidgets ? { richWidgets } : {}),
      ...(widgets ? { widgets } : {}),
      ...(m.tools?.length ? { tools: m.tools } : {}),
      ...(references ? { references } : {})
    }
    roomMessageCache.set(m, { mediaVersion: mediaCacheVersion, revalidate: resolved.revalidate, mapped })
    return mapped
  }

  return function buildWorkspaceSnapshot(
    onMediaResolved?: () => void,
    approvals: Record<string, MobileSyncedApproval[]> = {},
    decisions?: readonly MobileSyncedDecision[],
    activeRuns?: readonly MobileSyncedLiveRun[]
  ): MobileWorkspaceSnapshot {
    const s = useBotStore.getState()
    const roomState = useRooms.getState()
    const mediaChanged = lastMediaVersion !== mediaCacheVersion

    if (accountsRef !== s.accounts) {
      const next: Record<string, MobileSyncedAccount> = {}
      for (const [id, acc] of Object.entries(s.accounts)) {
        next[id] = {
          id: acc.id,
          platformId: acc.platformId,
          displayName: acc.displayName,
          handle: acc.handle,
          status: acc.status,
          statusDetail: acc.statusDetail
        }
      }
      accountsRef = s.accounts
      accountsOut = next
    }

    if (botsRef !== s.bots) {
      botPlatformById = new Map<string, PlatformId>()
      for (const b of s.bots) {
        botPlatformById.set(b.id, b.platformId)
      }
    }

    if (botsRef !== s.bots || messagesRef !== s.messages) {
      let same = botsRef === s.bots && botsOut.length > 0
      const nextBots: MobileSyncedBot[] = []
      for (const b of s.bots) {
        const botMsgs = s.messages[b.id] ?? []
        const lastMsgAt = botMsgs.length ? botMsgs[botMsgs.length - 1]!.createdAt : b.createdAt
        const cached = botEntryCache.get(b)
        const mapped = cached && cached.lastMsgAt === lastMsgAt
          ? cached.mapped
          : {
              id: b.id,
              platformId: b.platformId as MobilePlatformId,
              name: b.name,
              avatar: b.avatar,
              avatarShape: b.avatarShape,
              avatarColor: b.avatarColor,
              emoji: b.emoji,
              groupId: b.groupId,
              pinned: b.pinned,
              activeAccountId: b.activeAccountId,
              activeSessionId: b.activeSessionId,
              lastActivityAt: lastMsgAt
            }
        if (mapped !== cached?.mapped) botEntryCache.set(b, { lastMsgAt, mapped })
        if (nextBots.length >= botsOut.length || botsOut[nextBots.length] !== mapped) same = false
        nextBots.push(mapped)
      }
      if (!same || nextBots.length !== botsOut.length) botsOut = nextBots
    }

    if (messagesRef !== s.messages || mediaChanged) {
      let same = messagesRef === s.messages
      const nextMessages: Record<string, MobileSyncedMessage[]> = {}
      const activeBotIds = new Set<string>()
      for (const [botId, list] of Object.entries(s.messages)) {
        activeBotIds.add(botId)
        const start = Math.max(0, list.length - MAX_MESSAGES_PER_BOT)
        const cachedTail = botTailCache.get(botId)
        if (cachedTail && cachedTail.start === start && cachedTail.source.length === list.length) {
          let identical = true
          for (let i = start; i < list.length; i++) {
            const m = list[i]!
            if (cachedTail.source[i] !== m) { identical = false; break }
            const entry = messageCache.get(m)
            if (!entry || (mediaChanged && entry.revalidate && entry.mediaVersion !== mediaCacheVersion)) {
              identical = false
              break
            }
          }
          if (identical) {
            if (!Object.hasOwn(messagesOut, botId) || messagesOut[botId] !== cachedTail.out) same = false
            nextMessages[botId] = cachedTail.out
            continue
          }
        }
        const tail = list.slice(start).map((m) => mapBotMessage(m, onMediaResolved))
        botTailCache.set(botId, { source: list, start, out: tail })
        if (!Object.hasOwn(messagesOut, botId) || messagesOut[botId] !== tail) same = false
        nextMessages[botId] = tail
      }
      for (const botId of botTailCache.keys()) {
        if (!activeBotIds.has(botId)) botTailCache.delete(botId)
      }
      if (!same || Object.keys(nextMessages).length !== Object.keys(messagesOut).length) {
        messagesOut = nextMessages
      }
    }
    messagesRef = s.messages
    botsRef = s.bots

    if (groupsRef !== s.groups || collapsedRef !== s.collapsedGroups) {
      groupsRef = s.groups
      collapsedRef = s.collapsedGroups
      groupsOut = s.groups.map((g): MobileSyncedGroup => ({
        id: g.id,
        name: g.name,
        collapsed: Boolean(s.collapsedGroups[g.id])
      }))
    }

    if (approvalsSource !== approvals || approvalsAccountsRef !== s.accounts) {
      approvalsSource = approvals
      approvalsAccountsRef = s.accounts
      approvalsOut = Object.fromEntries(
        Object.entries(approvals).filter(([accountId]) => Object.hasOwn(accountsOut, accountId))
      )
    }

    if (decisions !== undefined && (decisionsSource !== decisions || decisionsAccountsRef !== accountsOut)) {
      decisionsSource = decisions
      decisionsAccountsRef = accountsOut
      const filtered = decisions.filter(
        (decision) =>
          decision.source === 'internal' ||
          Object.hasOwn(accountsOut, decision.accountId) ||
          (decision.botId !== undefined && botPlatformById.has(decision.botId))
      )
      const same =
        filtered.length === decisionsOut.length && filtered.every((item, index) => item === decisionsOut[index])
      if (!same) decisionsOut = filtered
    }

    if (activeRuns !== undefined && activeRunsSource !== activeRuns) {
      activeRunsSource = activeRuns
      activeRunsOut = activeRuns as MobileSyncedLiveRun[]
    }

    if (onlineBotsRef !== s.bots || onlineAccountsRef !== s.accounts) {
      onlineBotsRef = s.bots
      onlineAccountsRef = s.accounts
      const nextOnline = new Set<string>()
      for (const bot of s.bots) {
        const status = s.accounts[bot.activeAccountId]?.status
        if (status === 'online' || status === 'attention' || status === 'busy') nextOnline.add(bot.id)
      }
      onlineBotIds = nextOnline
    }

    let sameRooms = mediaChanged === false
    const nextRooms: MobileSyncedRoom[] = []
    const roomsById = new Map(roomState.rooms.map((r) => [r.id, r]))
    for (let i = 0; i < roomState.rooms.length; i++) {
      const room = roomState.rooms[i]!
      const speaker = roomState.speakers[room.id]
      const rawActiveSpeakers = roomState.activeSpeakers[room.id]
      const error = roomState.errors[room.id]
      const turnProgress = roomState.turnProgress[room.id]
      const liveReply = roomState.liveReplies[room.id]
      const lastMessage = room.messages.at(-1)
      const cached = roomCache.get(room) ?? lastRoomCacheById.get(room.id)

      const parentRoom = room.branchOrigin ? roomsById.get(room.branchOrigin.parentRoomId) : undefined
      const parentRoomTitle = room.branchOrigin
        ? (parentRoom?.title || room.branchOrigin.parentRoomTitle || undefined)
        : undefined

      const wireMode: MobileSyncedRoom['mode'] = room.mode
      const wireCoordinatorId = room.board?.leadBotId ?? room.coordinatorId

      const roomBaseUnchanged =
        cached &&
        cached.title === room.title &&
        cached.pinned === room.pinned &&
        cached.mode === room.mode &&
        cached.coordinatorId === room.coordinatorId &&
        cached.boardLeadBotId === room.board?.leadBotId &&
        cached.limit === room.limit &&
        cached.brief === room.brief &&
        cached.finalId === room.finalId &&
        cached.createdAt === room.createdAt &&
        cached.speaker === speaker &&
        cached.activeSpeakersRef === rawActiveSpeakers &&
        cached.error === error &&
        cached.onlineBotIds === onlineBotIds &&
        cached.botsRef === s.bots &&
        cached.roomMembersRef === room.members &&
        cached.messagesRef === room.messages &&
        cached.messageCount === room.messages.length &&
        cached.lastMessage === lastMessage &&
        cached.memoryRef === room.memory &&
        cached.promptBudget === room.promptBudget &&
        cached.branchOriginRef === room.branchOrigin &&
        cached.branchOriginParentTitle === parentRoomTitle &&
        cached.boardRef === room.board

      if (
        roomBaseUnchanged &&
        cached.turnProgress === turnProgress &&
        cached.liveReply === liveReply &&
        cached.liveReplyText === liveReply?.text &&
        cached.liveReplyRichWidgets === liveReply?.richWidgets &&
        cached.liveReplyWidgets === liveReply?.widgets &&
        cached.liveReplyTools === liveReply?.tools &&
        (!mediaChanged || (
          !room.messages.slice(-MAX_MESSAGES_PER_ROOM).some((m) => {
            const entry = roomMessageCache.get(m)
            return entry?.revalidate && entry.mediaVersion !== mediaCacheVersion
          }) &&
          !(liveReply && (() => {
            const entry = roomMessageCache.get(liveReply)
            return entry?.revalidate && entry.mediaVersion !== mediaCacheVersion
          })())
        ))
      ) {
        if (roomsOut[i] !== cached.mapped) sameRooms = false
        nextRooms.push(cached.mapped)
        continue
      }

      const roomMetaUnchanged =
        cached &&
        cached.title === room.title &&
        cached.pinned === room.pinned &&
        cached.mode === room.mode &&
        cached.coordinatorId === room.coordinatorId &&
        cached.boardLeadBotId === room.board?.leadBotId &&
        cached.limit === room.limit &&
        cached.brief === room.brief &&
        cached.finalId === room.finalId &&
        cached.createdAt === room.createdAt &&
        cached.speaker === speaker &&
        cached.error === error &&
        cached.botsRef === s.bots &&
        cached.roomMembersRef === room.members &&
        cached.messagesRef === room.messages &&
        cached.messageCount === room.messages.length &&
        cached.lastMessage === lastMessage

      // Task derivation does not depend on room.memory, so memory-only updates reuse it.
      const sameTaskSnapshot = Boolean(
        cached && roomMetaUnchanged && cached.onlineBotIds === onlineBotIds
      )
      const taskSnapshot = sameTaskSnapshot && cached
        ? cached.taskSnapshot
        : deriveRoomTasks(room, { speaker, error, onlineBotIds })
      const roomMembersById = cached?.roomMembersRef === room.members
        ? cached.roomMembersById
        : new Map(room.members.map((m) => [m.botId, m]))

      const membersOut = sameTaskSnapshot && cached
        ? cached.membersOut
        : taskSnapshot.members.map((member) => {
            const platformId = toMobilePlatformId(
              roomMembersById.get(member.botId)?.platform ??
                botPlatformById.get(member.botId) ??
                'meta-muse'
            )
            return {
              botId: member.botId,
              name: member.name,
              ...(platformId ? { platformId } : {}),
              role: member.role,
              state: member.state,
              ...(member.detail ? { detail: member.detail } : {})
            }
          })
      const tasksOut = sameTaskSnapshot && cached
        ? cached.tasksOut
        : taskSnapshot.tasks.slice(-MAX_TASKS_PER_ROOM)

      let reuseMessages = false
      if (cached) {
        const start = Math.max(0, room.messages.length - MAX_MESSAGES_PER_ROOM)
        const prevStart = Math.max(0, cached.messageCount - MAX_MESSAGES_PER_ROOM)
        if (cached.messagesOut.length === room.messages.length - start && room.messages.length - start === cached.messageCount - prevStart) {
          reuseMessages = true
          for (let k = 0; k < cached.messagesOut.length; k++) {
            const msg = room.messages[start + k]!
            const entry = roomMessageCache.get(msg)
            if (!entry || (mediaChanged && entry.revalidate && entry.mediaVersion !== mediaCacheVersion)) {
              reuseMessages = false
              break
            }
          }
        }
      }
      const messagesForRoom = reuseMessages && cached
        ? cached.messagesOut
        : room.messages.slice(-MAX_MESSAGES_PER_ROOM).map((m) => mapRoomMessageCached(m, onMediaResolved))

      let liveReplyOut: MobileSyncedRoomMessage | undefined
      if (liveReply) {
        const prevLive =
          cached?.liveReply === liveReply &&
          cached.liveReplyText === liveReply.text &&
          cached.liveReplyRichWidgets === liveReply.richWidgets &&
          cached.liveReplyWidgets === liveReply.widgets &&
          cached.liveReplyTools === liveReply.tools
            ? roomMessageCache.get(liveReply)
            : undefined
        liveReplyOut = prevLive && (!mediaChanged || !prevLive.revalidate || prevLive.mediaVersion === mediaCacheVersion)
          ? prevLive.mapped
          : mapRoomMessageCached(liveReply, onMediaResolved)
      }

      // Compact memory for `room-memory-v1` clients: decisions, artifacts, and
      // notes only; verbose digest/archivedDecisions stay desktop-only.
      const memoryOut: MobileSyncedRoomMemory | undefined = !room.memory
        ? undefined
        : cached?.memoryRef === room.memory
          ? cached.memoryOut
          : {
              coveredCount: room.memory.coveredCount,
              foldedCount: room.memory.foldedCount,
              decisions: room.memory.decisions.map((d) => `[${d.author}] ${d.text}`),
              artifacts: room.memory.artifacts.map((a) => a.ref),
              ...(room.memory.notes ? { notes: room.memory.notes } : {}),
              updatedAtMs: room.memory.updatedAt
            }

      const promptBudgetOut: MobileSyncedRoom['promptBudget'] = !room.promptBudget
        ? undefined
        : cached?.promptBudget === room.promptBudget
          ? cached.promptBudgetOut
          : { ...room.promptBudget, preset: room.promptBudget.preset ?? 'default' }

      const branchOriginOut: MobileSyncedRoom['branchOrigin'] = !room.branchOrigin
        ? undefined
        : cached?.branchOriginRef === room.branchOrigin && cached.branchOriginParentTitle === parentRoomTitle
          ? cached.branchOriginOut
          : {
              parentRoomId: room.branchOrigin.parentRoomId,
              parentMessageId: room.branchOrigin.parentMessageId,
              ...(parentRoomTitle ? { parentRoomTitle } : {}),
              branchedAt: room.branchOrigin.branchedAt
            }

      const activeSpeakersOut: string[] | undefined = !rawActiveSpeakers?.length
        ? undefined
        : cached?.activeSpeakersRef === rawActiveSpeakers
          ? cached.activeSpeakersOut
          : mapActiveSpeakersForMobile(rawActiveSpeakers)

      const boardOut: MobileSyncedRoomBoard | undefined = !room.board
        ? undefined
        : cached?.boardRef === room.board
          ? cached.boardOut
          : mapRoomBoardForMobile(room.board)

      const sameRoomOutput = Boolean(
        cached &&
        sameTaskSnapshot &&
        cached.activeSpeakersOut === activeSpeakersOut &&
        cached.turnProgress === turnProgress &&
        cached.liveReplyOut === liveReplyOut &&
        cached.messagesOut === messagesForRoom &&
        cached.memoryOut === memoryOut &&
        cached.promptBudgetOut === promptBudgetOut &&
        cached.branchOriginOut === branchOriginOut &&
        cached.boardOut === boardOut
      )
      const mapped: MobileSyncedRoom = sameRoomOutput && cached
        ? cached.mapped
        : {
            id: room.id,
            title: room.title,
            ...(room.pinned ? { pinned: true } : {}),
            mode: wireMode,
            ...(wireCoordinatorId ? { coordinatorId: wireCoordinatorId } : {}),
            goal: taskSnapshot.goal,
            isFinal: taskSnapshot.isFinal,
            running: Boolean(speaker || activeSpeakersOut?.length || liveReply || turnProgress),
            ...(speaker ? { speaker } : {}),
            ...(activeSpeakersOut ? { activeSpeakers: activeSpeakersOut } : {}),
            ...(turnProgress ? { turn: turnProgress.turn } : {}),
            turnLimit: turnProgress?.limit ?? room.limit,
            ...(error ? { error } : {}),
            taskCounts: taskSnapshot.counts,
            members: membersOut,
            tasks: tasksOut,
            messages: messagesForRoom,
            ...(liveReplyOut ? { liveReply: liveReplyOut } : {}),
            ...(memoryOut ? { memory: memoryOut } : {}),
            ...(promptBudgetOut ? { promptBudget: promptBudgetOut } : {}),
            ...(branchOriginOut ? { branchOrigin: branchOriginOut } : {}),
            ...(boardOut ? { board: boardOut } : {}),
            updatedAtMs: lastMessage?.createdAt ?? room.createdAt ?? 0
          }
      const cacheEntry: CachedMobileRoom = {
        title: room.title,
        pinned: room.pinned,
        mode: room.mode,
        coordinatorId: room.coordinatorId,
        boardLeadBotId: room.board?.leadBotId,
        limit: room.limit,
        brief: room.brief,
        finalId: room.finalId,
        createdAt: room.createdAt,
        speaker,
        activeSpeakersRef: rawActiveSpeakers,
        activeSpeakersOut,
        error,
        turnProgress,
        liveReply,
        liveReplyText: liveReply?.text,
        liveReplyRichWidgets: liveReply?.richWidgets,
        liveReplyWidgets: liveReply?.widgets,
        liveReplyTools: liveReply?.tools,
        onlineBotIds,
        botsRef: s.bots,
        roomMembersRef: room.members,
        roomMembersById,
        messagesRef: room.messages,
        messageCount: room.messages.length,
        lastMessage,
        taskSnapshot,
        membersOut,
        tasksOut,
        messagesOut: messagesForRoom,
        liveReplyOut,
        memoryRef: room.memory,
        memoryOut,
        promptBudget: room.promptBudget,
        promptBudgetOut,
        branchOriginRef: room.branchOrigin,
        branchOriginParentTitle: parentRoomTitle,
        branchOriginOut,
        boardRef: room.board,
        boardOut,
        mapped
      }
      roomCache.set(room, cacheEntry)
      lastRoomCacheById.set(room.id, cacheEntry)
      if (roomsOut[i] !== mapped) sameRooms = false
      nextRooms.push(mapped)
    }
    if (lastRoomCacheById.size > roomState.rooms.length) {
      const activeRoomIds = new Set(roomState.rooms.map((r) => r.id))
      for (const id of lastRoomCacheById.keys()) {
        if (!activeRoomIds.has(id)) lastRoomCacheById.delete(id)
      }
    }
    if (!sameRooms || nextRooms.length !== roomsOut.length) roomsOut = nextRooms
    lastMediaVersion = mediaCacheVersion

    return {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: 'BotArk Desktop',
      selectedBotId: s.selectedBotId,
      groups: groupsOut,
      bots: botsOut,
      accounts: accountsOut,
      messages: messagesOut,
      approvals: approvalsOut,
      rooms: roomsOut,
      ...(decisions !== undefined ? { decisions: decisionsOut } : {}),
      ...(activeRuns !== undefined ? { activeRuns: activeRunsOut } : {})
    }
  }
}
