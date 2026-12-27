import {
  capUtf8String,
  filterCleanHarkProjects,
  isSafeExternalHttpsUrl,
  mapHarkPanelAppOutcome,
  parseHarkHomeCardsResponse,
  parseHarkWeather,
  type HarkWeatherCard
} from '@shared/harkHomeCards'
import { harkProjects } from '@shared/harkProjects'
import type { HarkRpcRequest, MuseConnectorView, MuseFileEntryView, MuseSchedule } from '@shared/ipc'
import {
  isMobileSurfaceSection,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES,
  MOBILE_SURFACE_WIDGET_HTML_MAX_BYTES,
  validateMobileExecuteIdeaCardInput,
  validateMobileHarkCardActionInput,
  validateMobileHarkPanelAppInput,
  validateMobileSurfaceFilePreviewInput,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileHarkCardActionCommand,
  type MobileHarkCardActionResult,
  type MobileHarkPanelAppCommand,
  type MobileHarkPanelAppResult,
  type MobileSurfaceFilePreviewCommand,
  type MobileSurfaceFilePreviewKind,
  type MobileSurfaceFilePreviewResult,
  type MobileSurfaceFileRef,
  type MobileSurfaceGroup,
  type MobileSurfaceItem,
  type MobileSurfaceItemAction,
  type MobileSurfaceProvider,
  type MobileSurfaceSection,
  type MobileSurfacesResponse
} from '@shared/mobileSync'
import { asObj, str } from '@shared/parse'
import type { ScheduleItem } from '@shared/schedules'
import { toWellFormedText } from '@shared/transcriptExport'
import { selectConnectedAgentSurfaces, type ConnectedAgentSurface } from '@/components/canvas/canvasView'
import { ideaCardExecuteFailure, parseIdeaCards } from '@/components/muse/IdeaCardsSection'
import { parseMemoryMarkdownToHits } from '@/components/muse/MemorySection'
import { getBridge } from '@/lib/bridge'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { stripFinalPrefix } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useSchedulesStore } from '@/store/schedulesStore'
import { collectArtifacts } from '@/workspace/canvasModel'

export const DEFAULT_MOBILE_SURFACES_TIMEOUT_MS = 8_000

const MAX_SURFACE_ITEMS_PER_GROUP = 40
const MAX_TITLE_CHARS = 180
const MAX_SUBTITLE_CHARS = 240
const MAX_BODY_CHARS = 400
const MAX_STATUS_CHARS = 64
const MAX_BADGE_CHARS = 64
const MAX_ERROR_CHARS = 200
const MAX_URL_CHARS = 1_000
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g
const SENSITIVE_QUERY_KEY_RE =
  /(?:token|sig|signature|x-amz-|auth|secret|key|cookie|password|passwd|credential|session|jwt|bearer)/i
const DEFAULT_MEMORY_URIS = ['memory://MEMORY.md', 'memory://USER.md'] as const

function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const collapsed = toWellFormedText(raw).replace(UNSAFE_TEXT_RE, ' ').replace(/\s+/g, ' ').trim()
  return collapsed ? toWellFormedText(collapsed.slice(0, maxChars)) : ''
}

function cleanOptionalText(raw: unknown, maxChars: number): string | undefined {
  const cleaned = cleanText(raw, maxChars)
  return cleaned || undefined
}

function sanitizePublicUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (parsed.username || parsed.password) return undefined
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) return undefined
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

function formatSurfaceError(err: unknown): string {
  const cleaned = cleanSidebarError(err)
  const message = cleaned || (err instanceof Error ? err.message : String(err ?? 'Request failed'))
  return cleanText(message, MAX_ERROR_CHARS) || 'Request failed'
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out`))
    }, timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function callHarkRpc(
  request: HarkRpcRequest,
  timeoutMs: number,
  label: string
): Promise<unknown> {
  const hark = getBridge()?.hark
  if (!hark?.rpc) throw new Error('Hark IPC unavailable')
  const res = await withTimeout(hark.rpc(request), timeoutMs, label)
  if (!res || typeof res !== 'object' || !res.ok) {
    throw new Error((res as { message?: string } | null)?.message || 'Hark request failed')
  }
  return res.data
}

function formatScheduleSpec(item: ScheduleItem): string {
  const spec = item.schedule
  switch (spec.kind) {
    case 'once':
      return `Once at ${spec.at}`
    case 'interval':
      return `Every ${spec.every} ${spec.unit}`
    case 'daily':
      return `Daily at ${spec.time}`
    case 'weekdays':
      return `Weekdays at ${spec.time}`
    case 'weekly': {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      const day = days[spec.dayOfWeek] ?? `Day ${spec.dayOfWeek}`
      return `Weekly ${day} ${spec.time}`
    }
    case 'cron':
      return `Cron ${spec.expression}`
  }
}

function groupKey(baseKey: string, index: number, accountId: string): string {
  return index === 0 ? baseKey : `${baseKey}:${accountId}`
}

function groupMeta(
  baseKey: string,
  index: number,
  title: string,
  provider: MobileSurfaceProvider,
  surface?: ConnectedAgentSurface
): Omit<MobileSurfaceGroup, 'status' | 'items' | 'error'> {
  return {
    key: surface ? groupKey(baseKey, index, surface.accountId) : baseKey,
    title,
    provider,
    ...(surface
      ? {
          accountId: surface.accountId,
          botId: surface.botId,
          botName: cleanOptionalText(surface.botName, MAX_TITLE_CHARS)
        }
      : {})
  }
}

function resolveSurfaceTargets(
  surfaces: readonly ConnectedAgentSurface[]
): { online: ConnectedAgentSurface[]; fallbackOffline?: ConnectedAgentSurface } {
  const online = surfaces.filter((s) => s.online)
  if (online.length > 0) return { online }
  return { online: [], fallbackOffline: surfaces[0] }
}

function runProviderGroups(
  baseKey: string,
  title: string,
  provider: 'hark' | 'muse',
  surfaces: readonly ConnectedAgentSurface[],
  loader: (surface: ConnectedAgentSurface) => Promise<MobileSurfaceItem[]>
): Promise<MobileSurfaceGroup>[] {
  const { online, fallbackOffline } = resolveSurfaceTargets(surfaces)
  if (online.length === 0) {
    return [
      Promise.resolve({
        ...groupMeta(baseKey, 0, title, provider, fallbackOffline),
        status: 'not_connected',
        items: []
      })
    ]
  }
  return online.map(async (surface, index): Promise<MobileSurfaceGroup> => {
    const meta = groupMeta(baseKey, index, title, provider, surface)
    try {
      const items = await loader(surface)
      return {
        ...meta,
        status: 'ok',
        items: items.slice(0, MAX_SURFACE_ITEMS_PER_GROUP)
      }
    } catch (err) {
      return {
        ...meta,
        status: 'error',
        error: formatSurfaceError(err),
        items: []
      }
    }
  })
}

function sanitizeActionUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'mailto:') return parsed.toString()
    return sanitizePublicUrl(trimmed)
  } catch {
    return undefined
  }
}

function decodeBase64Utf8(b64: string): string {
  try {
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(b64, 'base64').toString('utf8')
    }
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return ''
  }
}

function classifyPreviewKind(mimeType: string, name: string): MobileSurfaceFilePreviewKind {
  const mt = mimeType.toLowerCase()
  const lowerName = name.toLowerCase()
  if (mt.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(lowerName)) {
    return 'image'
  }
  if (mt.includes('html') || /\.(html?|xhtml)$/i.test(lowerName)) {
    return 'html'
  }
  if (mt.includes('markdown') || /\.(md|markdown|mdx)$/i.test(lowerName)) {
    return 'markdown'
  }
  if (
    mt.startsWith('text/') ||
    mt.includes('json') ||
    mt.includes('xml') ||
    mt.includes('javascript') ||
    mt.includes('typescript') ||
    mt.includes('yaml') ||
    mt.includes('csv') ||
    mt.includes('sql') ||
    /\.(txt|json|py|ts|tsx|js|jsx|sh|bash|zsh|yaml|yml|toml|css|csv|log|sql|xml|kt|java|swift|go|rs|c|cpp|h)$/i.test(
      lowerName
    )
  ) {
    return 'text'
  }
  return 'binary'
}

function buildBoundedPreviewResult(input: {
  name: string
  mimeType?: string
  dataBase64?: string
  text?: string
  html?: string
  truncated?: boolean
}): Extract<MobileSurfaceFilePreviewResult, { ok: true }> {
  const name = cleanText(input.name, MAX_TITLE_CHARS) || 'file'
  const mimeType = cleanText(input.mimeType || '', 128) || 'application/octet-stream'
  const kind = classifyPreviewKind(mimeType, name)
  let truncated = input.truncated === true

  if (kind === 'image') {
    const b64 = input.dataBase64
    if (b64 && b64.length <= MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS) {
      return {
        ok: true,
        name,
        mimeType,
        kind: 'image',
        dataBase64: b64,
        ...(truncated ? { truncated: true } : {})
      }
    }
    return {
      ok: true,
      name,
      mimeType,
      kind: 'binary',
      truncated: true
    }
  }

  if (kind === 'html') {
    const rawHtml = input.html ?? input.text ?? (input.dataBase64 ? decodeBase64Utf8(input.dataBase64) : '')
    const capped = capUtf8String(rawHtml, MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
    if (capped.truncated) truncated = true
    return {
      ok: true,
      name,
      mimeType: mimeType === 'application/octet-stream' ? 'text/html' : mimeType,
      kind: 'html',
      html: capped.value,
      ...(truncated ? { truncated: true } : {})
    }
  }

  if (kind === 'markdown' || kind === 'text') {
    const rawText = input.text ?? (input.dataBase64 ? decodeBase64Utf8(input.dataBase64) : '')
    const capped = capUtf8String(rawText, MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
    if (capped.truncated) truncated = true
    return {
      ok: true,
      name,
      mimeType:
        mimeType === 'application/octet-stream'
          ? kind === 'markdown'
            ? 'text/markdown'
            : 'text/plain'
          : mimeType,
      kind,
      text: capped.value,
      ...(truncated ? { truncated: true } : {})
    }
  }

  return {
    ok: true,
    name,
    mimeType,
    kind: 'binary',
    ...(truncated ? { truncated: true } : {})
  }
}

function cleanWeatherCard(weather: HarkWeatherCard): HarkWeatherCard {
  const location = cleanText(weather.location, MAX_TITLE_CHARS)
  const temp = cleanText(weather.temp, 64)
  const condition = cleanText(weather.condition, MAX_SUBTITLE_CHARS)
  const feelsLike = cleanOptionalText(weather.feelsLike, 64)
  const wind = cleanOptionalText(weather.wind, 64)
  const humidity = cleanOptionalText(weather.humidity, 64)
  const sunset = cleanOptionalText(weather.sunset, 64)
  const icon = cleanOptionalText(weather.icon, 64)
  const advice = cleanOptionalText(weather.advice, MAX_BODY_CHARS)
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
    ...(weather.refreshedAt !== undefined ? { refreshedAt: weather.refreshedAt } : {})
  }
}

async function fetchHarkHomeItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const timezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles'
  const [cardsResult, weatherResult] = await Promise.allSettled([
    callHarkRpc(
      {
        accountId: surface.accountId,
        op: 'call',
        method: 'GET',
        path: '/home/cards',
        query: { widgetRuntimeVersion: '3.1.0' }
      },
      timeoutMs,
      'Hark home cards'
    ),
    callHarkRpc(
      {
        accountId: surface.accountId,
        op: 'call',
        method: 'GET',
        path: '/home/weather',
        query: { timezone }
      },
      timeoutMs,
      'Hark home weather'
    )
  ])

  if (cardsResult.status === 'rejected') {
    throw cardsResult.reason
  }

  const { cards: parsedCards } = parseHarkHomeCardsResponse(cardsResult.value)
  const items: MobileSurfaceItem[] = []

  if (weatherResult.status === 'fulfilled') {
    const parsedWeather = parseHarkWeather(weatherResult.value)
    if (parsedWeather) {
      const weather = cleanWeatherCard(parsedWeather)
      const weatherBody = cleanOptionalText(
        [
          weather.temp,
          weather.condition,
          weather.feelsLike ? `Feels like ${weather.feelsLike}` : '',
          weather.sunset ? `Sunset ${weather.sunset}` : ''
        ]
          .filter(Boolean)
          .join(' · '),
        MAX_BODY_CHARS
      )
      items.push({
        id: 'hark_weather',
        title: weather.location || weather.condition || 'Weather',
        ...(weather.condition ? { subtitle: weather.condition } : {}),
        ...(weatherBody ? { body: weatherBody } : {}),
        ...(weather.temp ? { badge: weather.temp } : {}),
        ...(weather.refreshedAt !== undefined ? { updatedAt: weather.refreshedAt } : {}),
        cardKind: 'weather',
        weather,
        provider: 'hark',
        accountId: surface.accountId,
        botId: surface.botId,
        actionKind: 'open_bot'
      })
    }
  }

  for (const card of parsedCards) {
    const id = cleanText(card.id, 128)
    const title = cleanText(card.title, MAX_TITLE_CHARS)
    if (!id || !title) continue
    const subtitle = cleanOptionalText(card.subtitle, MAX_SUBTITLE_CHARS)
    const body = cleanOptionalText(
      card.cardKind === 'widget' ? card.summary : (card.taskPrompt ?? card.summary),
      MAX_BODY_CHARS
    )
    const badge = cleanOptionalText(
      card.attribution ?? card.provider ?? (card.cardKind === 'widget' ? undefined : card.kind),
      MAX_BADGE_CHARS
    )
    const widgetHtml = card.widgetHtml
      ? capUtf8String(card.widgetHtml, MOBILE_SURFACE_WIDGET_HTML_MAX_BYTES).value
      : undefined
    const actions: MobileSurfaceItemAction[] = []
    for (const act of card.actions) {
      const actId = cleanText(act.id, 128)
      const label = cleanText(act.label, 120)
      if (!actId || !label) continue
      if (act.type === 'prompt' && act.prompt) {
        const prompt = cleanText(act.prompt, 4_000)
        if (prompt) actions.push({ id: actId, label, type: 'prompt', prompt })
      } else if (act.type === 'open_url' && act.url) {
        const url = sanitizeActionUrl(act.url)
        if (url) actions.push({ id: actId, label, type: 'open_url', url })
      }
    }

    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      ...(badge ? { badge } : {}),
      ...(card.timestampMs !== undefined ? { updatedAt: card.timestampMs } : {}),
      cardKind: card.cardKind,
      ...(widgetHtml ? { widgetHtml } : {}),
      ...(card.cardKind === 'widget' && card.panel ? { panel: card.panel } : {}),
      ...(card.refreshable ? { refreshable: true } : {}),
      ...(actions.length > 0 ? { actions } : {}),
      provider: 'hark',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    })
  }
  return items
}

async function fetchHarkProjectItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const raw = await callHarkRpc(
    { accountId: surface.accountId, op: 'listConversations' },
    timeoutMs,
    'Hark projects'
  )
  const roomTitles = useRooms.getState().rooms.map((r) => r.title)
  const projects = filterCleanHarkProjects(harkProjects(raw), roomTitles)
  return projects.map((project): MobileSurfaceItem => ({
    id: cleanText(project.id, 128),
    title: cleanText(project.title, MAX_TITLE_CHARS) || project.id,
    status: project.archived ? 'archived' : project.main ? 'main' : 'active',
    ...(project.main ? { badge: 'Main' } : project.archived ? { badge: 'Archived' } : {}),
    cardKind: 'project',
    provider: 'hark',
    accountId: surface.accountId,
    botId: surface.botId,
    actionKind: 'open_bot'
  }))
}

async function fetchMuseIdeaItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) throw new Error('Muse IPC unavailable')
  const raw = await withTimeout(
    muse.rpc({ accountId: surface.accountId, method: 'api.idea-cards.list', params: {} }),
    timeoutMs,
    'Muse idea cards'
  )
  const cards = parseIdeaCards(raw)
  return cards.map((card): MobileSurfaceItem => {
    const subtitle = cleanOptionalText(card.subtitle, MAX_SUBTITLE_CHARS)
    return {
      id: cleanText(card.id, 128),
      title: cleanText(card.title, MAX_TITLE_CHARS) || card.id,
      ...(subtitle ? { subtitle } : {}),
      cardKind: 'suggestion',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'execute_idea_card'
    }
  })
}

async function fetchMuseGoalItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) throw new Error('Muse IPC unavailable')
  const raw = await withTimeout(
    muse.rpc({ accountId: surface.accountId, method: 'goals.list', params: {} }),
    timeoutMs,
    'Muse goals'
  )
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['goals']) && root['goals']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(root['results']) && root['results']) ||
    (Array.isArray(raw) ? raw : [])
  const items: MobileSurfaceItem[] = []
  for (const row of list.slice(0, 30)) {
    const o = asObj(row)
    if (!o) continue
    const id = cleanText(String(o['id'] ?? o['goal_id'] ?? items.length), 128)
    const title = cleanText(String(o['title'] ?? o['name'] ?? o['prompt'] ?? o['summary'] ?? id), MAX_TITLE_CHARS)
    if (!id || !title) continue
    const subtitle = cleanOptionalText(o['description'] ? String(o['description']) : undefined, MAX_SUBTITLE_CHARS)
    const status = cleanOptionalText(o['status'] ? String(o['status']) : undefined, MAX_STATUS_CHARS)
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(status ? { status } : {}),
      cardKind: 'goal',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    })
  }
  return items
}

async function fetchBotArkScheduleGroup(timeoutMs: number): Promise<MobileSurfaceGroup> {
  const schedState = useSchedulesStore.getState()
  if (!schedState.hydrated && getBridge()?.schedules) {
    try {
      await withTimeout(schedState.refresh(), timeoutMs, 'BotArk schedules')
    } catch {
      /* Fall back to current in-memory store schedules */
    }
  }
  const schedules = useSchedulesStore.getState().schedules
  const bots = useBotStore.getState().bots
  const rooms = useRooms.getState().rooms
  const botNameById = new Map(bots.map((b) => [b.id, b.name]))
  const roomTitleById = new Map(rooms.map((r) => [r.id, r.title]))

  const items: MobileSurfaceItem[] = schedules.slice(0, MAX_SURFACE_ITEMS_PER_GROUP).map((item) => {
    const targetName =
      item.target.kind === 'bot'
        ? botNameById.get(item.target.id) ?? item.target.id
        : roomTitleById.get(item.target.id) ?? item.target.id
    const subtitle = cleanOptionalText(`${targetName} · ${formatScheduleSpec(item)}`, MAX_SUBTITLE_CHARS)
    const body = cleanOptionalText(item.prompt, MAX_BODY_CHARS)
    const updatedAtMs = Date.parse(item.updatedAt)
    return {
      id: cleanText(item.id, 128),
      title: cleanText(item.name, MAX_TITLE_CHARS) || item.id,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      status: item.enabled ? 'active' : 'paused',
      badge: cleanOptionalText(item.schedule.kind, MAX_BADGE_CHARS),
      cardKind: 'schedule',
      provider: 'botark',
      ...(item.target.kind === 'bot' ? { botId: item.target.id, actionKind: 'open_bot' as const } : {}),
      ...(Number.isFinite(updatedAtMs) ? { updatedAt: updatedAtMs } : {})
    }
  })

  return {
    key: 'botark_schedules',
    title: 'BotArk Schedules',
    provider: 'botark',
    status: 'ok',
    items
  }
}

async function fetchHarkScheduleItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const raw = await callHarkRpc(
    { accountId: surface.accountId, op: 'call', method: 'GET', path: '/scheduled-tasks' },
    timeoutMs,
    'Hark scheduled tasks'
  )
  const o = asObj(raw) || {}
  const list =
    (Array.isArray(o['tasks']) && o['tasks']) ||
    (Array.isArray(o['scheduledTasks']) && o['scheduledTasks']) ||
    (Array.isArray(o['items']) && o['items']) ||
    (Array.isArray(raw) ? raw : [])
  const items: MobileSurfaceItem[] = []
  for (const row of list) {
    const r = asObj(row)
    if (!r) continue
    const id = cleanText(str(r['id'] ?? r['taskId']), 128)
    if (!id) continue
    const title = cleanText(str(r['title'] ?? r['name'] ?? r['prompt'] ?? 'Task'), MAX_TITLE_CHARS) || 'Task'
    const subtitle = cleanOptionalText(str(r['schedule'] ?? r['cron'] ?? r['cadence'] ?? ''), MAX_SUBTITLE_CHARS)
    const paused = Boolean(r['paused'] ?? r['isPaused'] ?? r['status'] === 'paused')
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      status: paused ? 'paused' : 'active',
      cardKind: 'schedule',
      provider: 'hark',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    })
  }
  return items
}

async function fetchMuseScheduleItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.listSchedules) throw new Error('Muse IPC unavailable')
  const schedules: MuseSchedule[] = await withTimeout(
    muse.listSchedules(surface.accountId),
    timeoutMs,
    'Muse schedules'
  )
  return (Array.isArray(schedules) ? schedules : []).map((s): MobileSurfaceItem => {
    const subtitle = cleanOptionalText(s.cadenceLabel || s.scheduleKey, MAX_SUBTITLE_CHARS)
    const badge = cleanOptionalText(s.isHeartbeat ? 'heartbeat' : (s.mode ?? undefined), MAX_BADGE_CHARS)
    return {
      id: cleanText(s.id, 128),
      title: cleanText(s.title, MAX_TITLE_CHARS) || s.id,
      ...(subtitle ? { subtitle } : {}),
      status: s.enabled ? 'active' : 'paused',
      ...(badge ? { badge } : {}),
      ...(typeof s.nextRunAtUtc === 'number' && Number.isFinite(s.nextRunAtUtc) ? { updatedAt: s.nextRunAtUtc } : {}),
      cardKind: 'schedule',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    }
  })
}

function buildBotArkArtifactsGroup(): MobileSurfaceGroup {
  const botState = useBotStore.getState()
  const roomState = useRooms.getState()
  const botById = new Map(botState.bots.map((b) => [b.id, b]))
  const roomById = new Map(roomState.rooms.map((r) => [r.id, r]))
  const artifacts = collectArtifacts({
    bots: botState.bots,
    messages: botState.messages,
    rooms: roomState.rooms
  })
  const items: MobileSurfaceItem[] = artifacts.slice(0, MAX_SURFACE_ITEMS_PER_GROUP).map((artifact) => {
    const title = cleanText(artifact.title, MAX_TITLE_CHARS) || artifact.id
    const subtitle = cleanOptionalText(
      artifact.language ? `${artifact.authorName} · ${artifact.language}` : artifact.authorName,
      MAX_SUBTITLE_CHARS
    )
    const body = cleanOptionalText(artifact.previewText, MAX_BODY_CHARS)
    const botId = artifact.sourceKind === 'chat' ? artifact.botId : artifact.authorBotId
    const accountId = botId ? botById.get(botId)?.activeAccountId : undefined

    let fileRef: MobileSurfaceFileRef
    if (artifact.kind === 'code') {
      fileRef = {
        artifactId: artifact.id,
        name: title,
        mimeType: 'text/plain',
        inlineText: capUtf8String(artifact.code, MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES).value
      }
    } else if (artifact.kind === 'html') {
      fileRef = {
        artifactId: artifact.id,
        name: title,
        mimeType: 'text/html',
        inlineHtml: capUtf8String(artifact.html, MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES).value
      }
    } else if (artifact.kind === 'document' || artifact.kind === 'final') {
      let fullText = artifact.previewText
      if (artifact.kind === 'final' && artifact.sourceKind === 'room') {
        const roomMsg = roomById.get(artifact.roomId)?.messages.find((m) => m.id === artifact.messageId)
        if (roomMsg?.text) fullText = stripFinalPrefix(roomMsg.text).trim()
      }
      const inlineText = fullText
        ? capUtf8String(fullText, MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES).value
        : undefined
      fileRef = {
        artifactId: artifact.id,
        name: title,
        mimeType: 'text/markdown',
        ...(inlineText ? { inlineText } : {})
      }
    } else {
      const firstMedia = artifact.media?.[0]
      const rawMediaPath = firstMedia?.path?.trim() || ''
      const safePath = /^https?:\/\//i.test(rawMediaPath)
        ? sanitizePublicUrl(rawMediaPath)
        : rawMediaPath && !/^data:/i.test(rawMediaPath)
          ? rawMediaPath
          : undefined
      fileRef = {
        artifactId: firstMedia?.imageId || artifact.id,
        ...(safePath ? { path: safePath } : {}),
        ...(firstMedia?.mimeType ? { mimeType: firstMedia.mimeType } : {}),
        name: cleanText(firstMedia?.name || title, MAX_TITLE_CHARS) || title
      }
    }

    return {
      id: cleanText(artifact.id, 128),
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      badge: cleanOptionalText(artifact.kind, MAX_BADGE_CHARS),
      cardKind: 'artifact',
      provider: 'botark',
      ...(accountId ? { accountId } : {}),
      ...(botId ? { botId } : {}),
      ...(artifact.createdAt > 0 ? { updatedAt: artifact.createdAt } : {}),
      actionKind: 'preview_file',
      fileRef
    }
  })
  return {
    key: 'botark_artifacts',
    title: 'BotArk Artifacts',
    provider: 'botark',
    status: 'ok',
    items
  }
}

async function fetchHarkFileItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const sessionId = useBotStore.getState().bots.find((b) => b.id === surface.botId)?.activeSessionId
  const raw = await callHarkRpc(
    sessionId
      ? { accountId: surface.accountId, op: 'conversationSnapshot', conversationId: sessionId }
      : { accountId: surface.accountId, op: 'mainConversation' },
    timeoutMs,
    'Hark library files'
  )
  const d = asObj(raw) || {}
  const artifacts = Array.isArray(d['artifacts']) ? d['artifacts'] : []
  const items: MobileSurfaceItem[] = []
  for (let i = 0; i < artifacts.length; i++) {
    const a = asObj(artifacts[i])
    if (!a) continue
    const path = str(a['path'])
    const name = str(a['name']) || path.split('/').pop() || ''
    const s3Key = str(a['s3Key'])
    const id = cleanText(s3Key || path || name || String(i), 128)
    const title = cleanText(name || id, MAX_TITLE_CHARS)
    if (!id || !title) continue
    const sizeBytes = typeof a['sizeBytes'] === 'number' ? a['sizeBytes'] : undefined
    const mimeType = cleanOptionalText(str(a['mimeType']), MAX_BADGE_CHARS)
    const subtitle = cleanOptionalText(
      [formatBytes(sizeBytes), mimeType].filter(Boolean).join(' · '),
      MAX_SUBTITLE_CHARS
    )
    const url = sanitizePublicUrl(a['downloadUrl'])
    const refPath = url || path || undefined
    const fileRef: MobileSurfaceFileRef = {
      ...(refPath ? { path: refPath } : {}),
      ...(s3Key ? { artifactId: s3Key } : {}),
      ...(mimeType ? { mimeType } : {}),
      name: title
    }
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(mimeType ? { badge: mimeType } : {}),
      ...(url ? { url } : {}),
      cardKind: 'file',
      provider: 'hark',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'preview_file',
      fileRef
    })
  }
  return items
}

async function fetchMuseFileItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.listFiles) throw new Error('Muse IPC unavailable')
  const files: MuseFileEntryView[] = await withTimeout(
    muse.listFiles(surface.accountId),
    timeoutMs,
    'Muse files'
  )
  return (Array.isArray(files) ? files : []).map((f): MobileSurfaceItem => {
    const subtitle = cleanOptionalText(
      [formatBytes(f.sizeBytes), f.mimeType, f.path].filter(Boolean).join(' · '),
      MAX_SUBTITLE_CHARS
    )
    const fileRef: MobileSurfaceFileRef = {
      ...(f.path ? { path: f.path } : {}),
      ...(f.source === 'artifact' ? { artifactId: f.id } : {}),
      ...(f.mimeType ? { mimeType: f.mimeType } : {}),
      name: f.name
    }
    return {
      id: cleanText(`${f.source}:${f.id}`, 128),
      title: cleanText(f.name, MAX_TITLE_CHARS) || f.id,
      ...(subtitle ? { subtitle } : {}),
      ...(f.pinned ? { status: 'pinned' } : {}),
      badge: cleanOptionalText(f.source, MAX_BADGE_CHARS),
      cardKind: f.source === 'artifact' ? 'artifact' : 'file',
      ...(typeof f.updatedAtMs === 'number' && Number.isFinite(f.updatedAtMs) ? { updatedAt: f.updatedAtMs } : {}),
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'preview_file',
      fileRef
    }
  })
}

function parseMuseMemoryHits(raw: unknown, fallbackTitle = 'MEMORY'): Array<{ id: string; title: string; snippet: string }> {
  if (typeof raw === 'string') return parseMemoryMarkdownToHits(fallbackTitle, raw)
  const root = asObj(raw)
  if (!root) {
    if (!Array.isArray(raw)) return []
  } else {
    const directText = root['content'] ?? root['text'] ?? root['markdown'] ?? root['value']
    if (typeof directText === 'string' && directText.trim()) {
      const uriLabel = String(root['memory_uri'] ?? root['path'] ?? root['title'] ?? fallbackTitle)
        .replace(/^memory:\/\//i, '')
        .replace(/\.md$/i, '')
      return parseMemoryMarkdownToHits(uriLabel || fallbackTitle, directText)
    }
  }
  const candidates = root
    ? [root['results'], root['items'], root['memories'], root['entries'], root['hits']]
    : []
  let arr: unknown[] = []
  for (const c of candidates) {
    if (Array.isArray(c)) {
      arr = c
      break
    }
  }
  if (!arr.length && Array.isArray(raw)) arr = raw
  const out: Array<{ id: string; title: string; snippet: string }> = []
  for (const row of arr) {
    const o = asObj(row)
    if (!o) continue
    const id = String(o['id'] ?? o['memory_id'] ?? o['memory_uri'] ?? o['key'] ?? out.length)
    const title = String(o['title'] ?? o['name'] ?? o['label'] ?? o['memory_uri'] ?? o['kind'] ?? id)
      .replace(/^memory:\/\//i, '')
    const snippet = String(o['snippet'] ?? o['text'] ?? o['content'] ?? o['summary'] ?? o['value'] ?? '')
    out.push({ id, title, snippet })
  }
  return out
}

async function fetchMuseMemoryItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) throw new Error('Muse IPC unavailable')
  let hits: Array<{ id: string; title: string; snippet: string }> = []
  let searchError: unknown
  try {
    const raw = await withTimeout(
      muse.rpc({ accountId: surface.accountId, method: 'memory.search', params: { query: '*', limit: 20 } }),
      timeoutMs,
      'Muse memory'
    )
    hits = parseMuseMemoryHits(raw)
  } catch (err) {
    searchError = err
  }
  if (hits.length === 0) {
    const docs = await Promise.allSettled(
      DEFAULT_MEMORY_URIS.map((memory_uri) =>
        withTimeout(
          muse.rpc({ accountId: surface.accountId, method: 'memory.get', params: { memory_uri } }),
          timeoutMs,
          'Muse memory document'
        )
      )
    )
    const anyDocSucceeded = docs.some((doc) => doc.status === 'fulfilled')
    hits = docs.flatMap((doc, index) =>
      doc.status === 'fulfilled'
        ? parseMuseMemoryHits(
            doc.value,
            DEFAULT_MEMORY_URIS[index]!.replace(/^memory:\/\//, '').replace(/\.md$/, '')
          )
        : []
    )
    if (!anyDocSucceeded && searchError) throw searchError
  }
  return hits.slice(0, MAX_SURFACE_ITEMS_PER_GROUP).map((hit): MobileSurfaceItem => {
    const body = cleanOptionalText(hit.snippet, MAX_BODY_CHARS)
    return {
      id: cleanText(hit.id, 128),
      title: cleanText(hit.title, MAX_TITLE_CHARS) || hit.id,
      ...(body ? { body } : {}),
      cardKind: 'memory',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    }
  })
}

async function fetchMuseSkillItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) throw new Error('Muse IPC unavailable')
  const raw = await withTimeout(
    muse.rpc({ accountId: surface.accountId, method: 'skills.list', params: {} }),
    timeoutMs,
    'Muse skills'
  )
  const root = asObj(raw)
  const candidates = root ? [root['skills'], root['items'], root['results'], root['entries']] : []
  let arr: unknown[] = []
  for (const c of candidates) {
    if (Array.isArray(c)) {
      arr = c
      break
    }
  }
  if (!arr.length && Array.isArray(raw)) arr = raw
  const items: MobileSurfaceItem[] = []
  for (const row of arr) {
    const o = asObj(row)
    if (!o) continue
    const id = cleanText(String(o['id'] ?? o['skill_id'] ?? o['name'] ?? items.length), 128)
    const title = cleanText(String(o['name'] ?? o['title'] ?? o['label'] ?? id), MAX_TITLE_CHARS)
    if (!id || !title) continue
    const disabled = Boolean(o['disabled'] ?? o['is_disabled'] ?? false)
    const subtitle = cleanOptionalText(
      o['description'] ? String(o['description']) : o['summary'] ? String(o['summary']) : undefined,
      MAX_SUBTITLE_CHARS
    )
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      status: disabled ? 'disabled' : 'enabled',
      cardKind: 'skill',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    })
  }
  return items
}

async function fetchMuseConnectorItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const muse = getBridge()?.muse
  if (!muse?.listConnectors) throw new Error('Muse IPC unavailable')
  const connectors: MuseConnectorView[] = await withTimeout(
    muse.listConnectors(surface.accountId),
    timeoutMs,
    'Muse connectors'
  )
  return (Array.isArray(connectors) ? connectors : []).map((c): MobileSurfaceItem => {
    const subtitle = cleanOptionalText(c.description, MAX_SUBTITLE_CHARS)
    return {
      id: cleanText(c.id, 128),
      title: cleanText(c.name, MAX_TITLE_CHARS) || c.id,
      ...(subtitle ? { subtitle } : {}),
      status: c.connected ? 'connected' : 'disconnected',
      cardKind: 'connector',
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    }
  })
}

async function fetchHarkConnectorItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const raw = await callHarkRpc(
    { accountId: surface.accountId, op: 'call', method: 'GET', path: '/connectors' },
    timeoutMs,
    'Hark connectors'
  )
  const o = asObj(raw) || {}
  const list = Array.isArray(o['connectors']) ? o['connectors'] : []
  const items: MobileSurfaceItem[] = []
  for (let idx = 0; idx < list.length; idx++) {
    const r = asObj(list[idx])
    if (!r) continue
    const id = cleanText(str(r['id'] ?? r['provider'] ?? idx), 128)
    const title = cleanText(str(r['displayName'] ?? r['name'] ?? id), MAX_TITLE_CHARS)
    if (!id || !title) continue
    const accs = Array.isArray(r['accounts']) ? r['accounts'] : []
    const connected = Boolean(r['connected']) || accs.length > 0
    const caps = Array.isArray(r['capabilities'])
      ? r['capabilities'].map((c) => cleanText(str(c), 48)).filter(Boolean)
      : []
    const subtitle = cleanOptionalText(caps.slice(0, 3).join(', '), MAX_SUBTITLE_CHARS)
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      status: connected ? 'connected' : 'disconnected',
      cardKind: 'connector',
      provider: 'hark',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
    })
  }
  return items
}

async function settleGroups(tasks: readonly Promise<MobileSurfaceGroup>[]): Promise<MobileSurfaceGroup[]> {
  const settled = await Promise.allSettled(tasks)
  const out: MobileSurfaceGroup[] = []
  for (const entry of settled) {
    if (entry.status === 'fulfilled') out.push(entry.value)
  }
  return out
}

export interface FetchMobileSurfacesOptions {
  timeoutMs?: number
}

/**
 * Collects normalized, secret-free desktop Workspace surface data across
 * BotArk, Hark, and Muse for authenticated mobile companion clients.
 */
export async function fetchMobileSurfaces(
  section: MobileSurfaceSection = 'all',
  options: FetchMobileSurfacesOptions = {}
): Promise<MobileSurfacesResponse> {
  const requested: MobileSurfaceSection = isMobileSurfaceSection(section) ? section : 'all'
  const timeoutMs = options.timeoutMs ?? DEFAULT_MOBILE_SURFACES_TIMEOUT_MS
  const { bots, accounts } = useBotStore.getState()
  const surfaces = selectConnectedAgentSurfaces(bots, accounts)

  const wantHome = requested === 'all' || requested === 'home'
  const wantSchedules = requested === 'all' || requested === 'schedules'
  const wantFiles = requested === 'all' || requested === 'files'
  const wantMemory = requested === 'all' || requested === 'memory'

  const homeTasks: Promise<MobileSurfaceGroup>[] = wantHome
    ? [
        ...runProviderGroups('hark_home', 'Hark Home', 'hark', surfaces.hark, (s) =>
          fetchHarkHomeItems(s, timeoutMs)
        ),
        ...runProviderGroups('hark_projects', 'Hark Projects', 'hark', surfaces.hark, (s) =>
          fetchHarkProjectItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_ideas', 'Muse Ideas', 'muse', surfaces.muse, (s) =>
          fetchMuseIdeaItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_goals', 'Muse Goals', 'muse', surfaces.muse, (s) =>
          fetchMuseGoalItems(s, timeoutMs)
        )
      ]
    : []

  const scheduleTasks: Promise<MobileSurfaceGroup>[] = wantSchedules
    ? [
        fetchBotArkScheduleGroup(timeoutMs),
        ...runProviderGroups('hark_schedules', 'Hark Scheduled Tasks', 'hark', surfaces.hark, (s) =>
          fetchHarkScheduleItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_schedules', 'Muse Schedules', 'muse', surfaces.muse, (s) =>
          fetchMuseScheduleItems(s, timeoutMs)
        )
      ]
    : []

  const fileTasks: Promise<MobileSurfaceGroup>[] = wantFiles
    ? [
        Promise.resolve(buildBotArkArtifactsGroup()),
        ...runProviderGroups('hark_files', 'Hark Library', 'hark', surfaces.hark, (s) =>
          fetchHarkFileItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_files', 'Muse Files', 'muse', surfaces.muse, (s) =>
          fetchMuseFileItems(s, timeoutMs)
        )
      ]
    : []

  const memoryTasks: Promise<MobileSurfaceGroup>[] = wantMemory
    ? [
        ...runProviderGroups('muse_memory', 'Muse Memory', 'muse', surfaces.muse, (s) =>
          fetchMuseMemoryItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_skills', 'Muse Skills', 'muse', surfaces.muse, (s) =>
          fetchMuseSkillItems(s, timeoutMs)
        ),
        ...runProviderGroups('muse_connectors', 'Muse Connectors', 'muse', surfaces.muse, (s) =>
          fetchMuseConnectorItems(s, timeoutMs)
        ),
        ...runProviderGroups('hark_connectors', 'Hark Connectors', 'hark', surfaces.hark, (s) =>
          fetchHarkConnectorItems(s, timeoutMs)
        )
      ]
    : []

  const [home, schedules, files, memory] = await Promise.all([
    settleGroups(homeTasks),
    settleGroups(scheduleTasks),
    settleGroups(fileTasks),
    settleGroups(memoryTasks)
  ])

  return {
    ok: true,
    fetchedAtMs: Date.now(),
    home,
    schedules,
    files,
    memory
  }
}

/**
 * Executes a Muse Idea Card on behalf of an authenticated mobile companion client.
 */
export async function executeMobileIdeaCard(
  command: MobileExecuteIdeaCardCommand,
  options: FetchMobileSurfacesOptions = {}
): Promise<MobileExecuteIdeaCardResult> {
  const validated = validateMobileExecuteIdeaCardInput(command)
  if (!validated.ok) {
    return { ok: false, status: 400, code: 'invalid_request', message: validated.message }
  }
  const { accountId, ideaCardId } = validated.command
  const account = useBotStore.getState().accounts[accountId]
  if (!account || account.platformId !== 'meta-muse') {
    return { ok: false, status: 404, code: 'not_found', message: 'Muse account not found on the desktop' }
  }
  if (account.status === 'offline') {
    return { ok: false, status: 503, code: 'unavailable', message: 'Muse account is not connected' }
  }
  const muse = getBridge()?.muse
  if (!muse?.rpc) {
    return { ok: false, status: 503, code: 'unavailable', message: 'Muse IPC is unavailable' }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_MOBILE_SURFACES_TIMEOUT_MS
  try {
    const raw = await withTimeout(
      muse.rpc({
        accountId,
        method: 'api.idea-cards.execute',
        params: { ideaCardId }
      }),
      timeoutMs,
      'Muse idea card execution'
    )
    const failure = ideaCardExecuteFailure(raw)
    if (failure !== undefined) {
      return {
        ok: false,
        status: 502,
        code: 'failed',
        message: cleanText(failure, MAX_ERROR_CHARS) || 'Muse rejected this idea card'
      }
    }
    return { ok: true, message: 'Suggestion started' }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'failed',
      message: formatSurfaceError(err)
    }
  }
}

/**
 * Resolves a file or artifact preview on the desktop for Muse, Hark, or BotArk
 * companion requests (`GET /api/mobile/v1/surfaces/file-preview`).
 */
export async function previewMobileSurfaceFile(
  command: MobileSurfaceFilePreviewCommand,
  options: FetchMobileSurfacesOptions = {}
): Promise<MobileSurfaceFilePreviewResult> {
  const validated = validateMobileSurfaceFilePreviewInput(command)
  if (!validated.ok) {
    return { ok: false, status: 400, code: 'invalid_request', message: validated.message }
  }
  const req = validated.command
  const timeoutMs = options.timeoutMs ?? DEFAULT_MOBILE_SURFACES_TIMEOUT_MS

  if (req.provider === 'muse') {
    const accountId = req.accountId!
    const account = useBotStore.getState().accounts[accountId]
    if (!account || account.platformId !== 'meta-muse') {
      return { ok: false, status: 404, code: 'not_found', message: 'Muse account not found on the desktop' }
    }
    if (account.status === 'offline') {
      return { ok: false, status: 503, code: 'unavailable', message: 'Muse account is not connected' }
    }
    const muse = getBridge()?.muse
    if (!muse) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Muse IPC is unavailable' }
    }

    const cleanPath = req.path || ''
    const artifactId = req.artifactId
    const name = req.name || cleanPath.split('/').pop() || artifactId || 'file'
    const previewRef =
      cleanPath ||
      (artifactId
        ? `muse-artifact://${encodeURIComponent(artifactId)}`
        : `muse-artifact://by-name/${encodeURIComponent(name)}`)

    let previewError: unknown
    if (muse.previewWorkspaceFile) {
      try {
        const res = await withTimeout(
          muse.previewWorkspaceFile(accountId, previewRef, { artifactId, name }),
          timeoutMs,
          'Muse file preview'
        )
        return buildBoundedPreviewResult({
          name,
          mimeType: res.mimeType || req.mimeType,
          dataBase64: res.dataBase64,
          truncated: res.truncated
        })
      } catch (err) {
        previewError = err
      }
    }

    if (muse.rpc && cleanPath) {
      try {
        const raw = await withTimeout(
          muse.rpc({ accountId, method: 'fs.read', params: { path: cleanPath } }),
          timeoutMs,
          'Muse fs.read preview'
        )
        const o = asObj(raw) || {}
        const content =
          typeof o['content'] === 'string'
            ? o['content']
            : typeof o['text'] === 'string'
              ? o['text']
              : undefined
        const b64 = typeof o['data_base64'] === 'string' ? o['data_base64'] : undefined
        return buildBoundedPreviewResult({
          name,
          mimeType: req.mimeType || (b64 ? 'application/octet-stream' : 'text/plain'),
          text: content,
          dataBase64: b64,
          truncated: o['truncated'] === true
        })
      } catch (err) {
        previewError = err
      }
    }

    return {
      ok: false,
      status: 502,
      code: 'failed',
      message: formatSurfaceError(previewError ?? new Error('Muse preview unavailable'))
    }
  }

  if (req.provider === 'hark') {
    const accountId = req.accountId!
    const account = useBotStore.getState().accounts[accountId]
    if (!account || account.platformId !== 'hark') {
      return { ok: false, status: 404, code: 'not_found', message: 'Hark account not found on the desktop' }
    }
    if (account.status === 'offline') {
      return { ok: false, status: 503, code: 'unavailable', message: 'Hark account is not connected' }
    }
    const hark = getBridge()?.hark
    if (!hark?.rpc) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Hark IPC is unavailable' }
    }

    const isHttp = Boolean(req.path && /^https?:\/\//i.test(req.path))
    const url = isHttp ? req.path : undefined
    const fileId = req.artifactId || (!isHttp ? req.path : undefined)
    const name = req.name || req.path?.split('/').pop() || req.artifactId || 'artifact'

    try {
      const data = await callHarkRpc(
        {
          accountId,
          op: 'downloadArtifact',
          ...(url ? { url } : {}),
          ...(fileId ? { fileId } : {}),
          ...(name ? { name } : {})
        },
        timeoutMs,
        'Hark artifact preview'
      )
      const o = asObj(data) || {}
      return buildBoundedPreviewResult({
        name: str(o['filename']) || name,
        mimeType: str(o['mimeType']) || req.mimeType,
        dataBase64: typeof o['dataBase64'] === 'string' ? o['dataBase64'] : undefined,
        text: typeof o['text'] === 'string' ? o['text'] : undefined
      })
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: 'failed',
        message: formatSurfaceError(err)
      }
    }
  }

  // provider === 'botark'
  const botState = useBotStore.getState()
  const roomState = useRooms.getState()
  const artifacts = collectArtifacts({
    bots: botState.bots,
    messages: botState.messages,
    rooms: roomState.rooms
  })
  const lookupKey = req.artifactId || req.path || ''
  const artifact = artifacts.find(
    (a) =>
      a.id === lookupKey ||
      (a.kind === 'image' || a.kind === 'file'
        ? a.media.some((m) => m.imageId === lookupKey || m.path === lookupKey)
        : false)
  )
  if (!artifact) {
    return { ok: false, status: 404, code: 'not_found', message: 'Artifact not found on the desktop' }
  }

  const name = req.name || artifact.title || 'artifact'
  if (artifact.kind === 'html') {
    return buildBoundedPreviewResult({ name, mimeType: 'text/html', html: artifact.html })
  }
  if (artifact.kind === 'code') {
    return buildBoundedPreviewResult({ name, mimeType: 'text/plain', text: artifact.code })
  }
  if (artifact.kind === 'document' || artifact.kind === 'final') {
    let text = artifact.previewText || ''
    if (artifact.kind === 'final' && artifact.sourceKind === 'room') {
      const roomMsg = roomState.rooms
        .find((r) => r.id === artifact.roomId)
        ?.messages.find((m) => m.id === artifact.messageId)
      if (roomMsg?.text) text = stripFinalPrefix(roomMsg.text).trim()
    }
    return buildBoundedPreviewResult({ name, mimeType: 'text/markdown', text })
  }

  const firstMedia = artifact.media?.[0]
  const rawPath = firstMedia?.path || ''
  const dataUrlMatch = /^data:([^;,]+)?;base64,(.+)$/i.exec(rawPath)
  if (dataUrlMatch) {
    return buildBoundedPreviewResult({
      name: firstMedia?.name || name,
      mimeType: dataUrlMatch[1] || firstMedia?.mimeType || req.mimeType,
      dataBase64: dataUrlMatch[2]
    })
  }
  const botId = artifact.sourceKind === 'chat' ? artifact.botId : artifact.authorBotId
  const bot = botId ? botState.bots.find((b) => b.id === botId) : undefined
  if (bot && (bot.platformId === 'meta-muse' || bot.platformId === 'hark')) {
    return previewMobileSurfaceFile(
      {
        provider: bot.platformId === 'meta-muse' ? 'muse' : 'hark',
        accountId: bot.activeAccountId,
        path: rawPath || undefined,
        artifactId: firstMedia?.imageId || undefined,
        name: firstMedia?.name || name,
        mimeType: firstMedia?.mimeType || req.mimeType
      },
      options
    )
  }

  return buildBoundedPreviewResult({
    name: firstMedia?.name || name,
    mimeType: firstMedia?.mimeType || req.mimeType
  })
}

/**
 * Performs a Hark Home Card action (`dismiss`, `refresh`, or `prompt`) on behalf
 * of an authenticated mobile companion client (`POST /api/mobile/v1/surfaces/hark-card-action`).
 */
export async function runMobileHarkCardAction(
  command: MobileHarkCardActionCommand,
  options: FetchMobileSurfacesOptions = {}
): Promise<MobileHarkCardActionResult> {
  const validated = validateMobileHarkCardActionInput(command)
  if (!validated.ok) {
    return { ok: false, status: 400, code: 'invalid_request', message: validated.message }
  }
  const { accountId, botId, cardId, kind, prompt } = validated.command
  const state = useBotStore.getState()
  const account = state.accounts[accountId]
  if (!account || account.platformId !== 'hark') {
    return { ok: false, status: 404, code: 'not_found', message: 'Hark account not found on the desktop' }
  }
  if (account.status === 'offline') {
    return { ok: false, status: 503, code: 'unavailable', message: 'Hark account is not connected' }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_MOBILE_SURFACES_TIMEOUT_MS

  if (kind === 'prompt') {
    const resolvedBot =
      (botId
        ? state.bots.find(
            (b) =>
              b.id === botId &&
              b.platformId === 'hark' &&
              (b.activeAccountId === accountId || b.accountIds.includes(accountId))
          )
        : undefined) ??
      state.bots.find((b) => b.platformId === 'hark' && b.activeAccountId === accountId) ??
      state.bots.find((b) => b.platformId === 'hark' && b.accountIds.includes(accountId))

    if (!resolvedBot) {
      return { ok: false, status: 404, code: 'not_found', message: 'Hark bot not found on the desktop' }
    }
    try {
      await withTimeout(
        Promise.resolve(state.sendMessage(resolvedBot.id, prompt!)),
        timeoutMs,
        'Hark card prompt'
      )
      return { ok: true, message: 'Prompt sent to Hark' }
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: 'failed',
        message: formatSurfaceError(err)
      }
    }
  }

  const path =
    kind === 'dismiss'
      ? `/home/cards/${encodeURIComponent(cardId)}/dismiss`
      : `/home/cards/${encodeURIComponent(cardId)}/refresh`
  const body = kind === 'dismiss' ? { reason: 'rejected' } : {}

  try {
    await callHarkRpc(
      {
        accountId,
        op: 'call',
        method: 'POST',
        path,
        body
      },
      timeoutMs,
      kind === 'dismiss' ? 'Hark dismiss card' : 'Hark refresh card'
    )
    return {
      ok: true,
      message: kind === 'dismiss' ? 'Card dismissed' : 'Card refreshed'
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'failed',
      message: formatSurfaceError(err)
    }
  }
}

const HARK_PANEL_APP_TIMEOUT_MS = 15_000

/**
 * Loads or invokes an interactive Hark panel app (`GET` / `POST /panel/:cardId`)
 * on behalf of an authenticated mobile companion client (`POST /api/mobile/v1/surfaces/hark-panel-app`).
 */
export async function runMobileHarkPanelApp(
  command: MobileHarkPanelAppCommand,
  options: FetchMobileSurfacesOptions = {}
): Promise<MobileHarkPanelAppResult> {
  const validated = validateMobileHarkPanelAppInput(command)
  if (!validated.ok) {
    return { ok: false, status: 400, code: 'invalid_request', message: validated.message }
  }
  const { accountId, cardId, action, input } = validated.command
  const account = useBotStore.getState().accounts[accountId]
  if (!account || account.platformId !== 'hark') {
    return { ok: false, status: 404, code: 'not_found', message: 'Hark account not found on the desktop' }
  }
  if (account.status === 'offline') {
    return { ok: false, status: 503, code: 'unavailable', message: 'Hark account is not connected' }
  }

  const timeoutMs = options.timeoutMs ?? HARK_PANEL_APP_TIMEOUT_MS
  const path = `/panel/${encodeURIComponent(cardId)}`
  const isLoad = action === undefined

  try {
    let raw = await callHarkRpc(
      isLoad
        ? { accountId, op: 'call', method: 'GET', path }
        : {
            accountId,
            op: 'call',
            method: 'POST',
            path,
            body: { action, ...(input !== undefined ? { input } : {}) }
          },
      timeoutMs,
      isLoad ? 'Hark panel load' : 'Hark panel action'
    )

    if (isLoad) {
      const obj = asObj(raw)
      if (obj && typeof obj['data_url'] === 'string') {
        const dataUrl = obj['data_url'].trim()
        if (!isSafeExternalHttpsUrl(dataUrl)) {
          return {
            ok: false,
            status: 502,
            code: 'failed',
            message: 'Panel data_url must be a public HTTPS address'
          }
        }
        const fetchedData = await callHarkRpc(
          { accountId, op: 'fetchPanelData', url: dataUrl },
          timeoutMs,
          'Hark panel data_url'
        )
        raw = {
          outcome: 'saved',
          data: fetchedData,
          ...(typeof obj['duration_ms'] === 'number' ? { duration_ms: obj['duration_ms'] } : {})
        }
      }
    }

    return {
      ok: true,
      result: mapHarkPanelAppOutcome(raw)
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'failed',
      message: formatSurfaceError(err)
    }
  }
}
