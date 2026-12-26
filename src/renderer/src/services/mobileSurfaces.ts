import { harkProjects } from '@shared/harkProjects'
import type { HarkRpcRequest, MuseConnectorView, MuseFileEntryView, MuseSchedule } from '@shared/ipc'
import {
  isMobileSurfaceSection,
  validateMobileExecuteIdeaCardInput,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileSurfaceGroup,
  type MobileSurfaceItem,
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

async function fetchHarkHomeItems(
  surface: ConnectedAgentSurface,
  timeoutMs: number
): Promise<MobileSurfaceItem[]> {
  const raw = await callHarkRpc(
    {
      accountId: surface.accountId,
      op: 'call',
      method: 'GET',
      path: '/home/cards',
      query: { widgetRuntimeVersion: '3.1.0' }
    },
    timeoutMs,
    'Hark home cards'
  )
  const o = asObj(raw) || {}
  const list = Array.isArray(o['cards']) ? o['cards'] : []
  const items: MobileSurfaceItem[] = []
  for (const row of list) {
    const c = asObj(row)
    if (!c) continue
    const id = cleanText(str(c['id']), 128)
    const kind = cleanText(str(c['kind']), MAX_BADGE_CHARS)
    const payload = asObj(c['payload']) || {}
    const action = str(payload['action'])
    const sentence = str(payload['sentence'])
    const rawTitle =
      action && sentence
        ? `${action} ${sentence}`
        : str(payload['title'] ?? payload['headline'] ?? c['dedupKey'] ?? kind)
    const title = cleanText(rawTitle, MAX_TITLE_CHARS)
    if (!id || !title) continue
    const subtitle = cleanOptionalText(str(payload['reason'] ?? payload['description'] ?? ''), MAX_SUBTITLE_CHARS)
    const body = cleanOptionalText(str(payload['task'] ?? ''), MAX_BODY_CHARS)
    const providers = Array.isArray(payload['providers']) ? payload['providers'] : []
    const badge = cleanOptionalText(
      typeof providers[0] === 'string' && providers[0].trim() ? providers[0] : kind,
      MAX_BADGE_CHARS
    )
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      ...(badge ? { badge } : {}),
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
  const projects = harkProjects(raw)
  return projects.map((project): MobileSurfaceItem => ({
    id: cleanText(project.id, 128),
    title: cleanText(project.title, MAX_TITLE_CHARS) || project.id,
    status: project.archived ? 'archived' : project.main ? 'main' : 'active',
    ...(project.main ? { badge: 'Main' } : project.archived ? { badge: 'Archived' } : {}),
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
  const artifacts = collectArtifacts({
    bots: botState.bots,
    messages: botState.messages,
    rooms: roomState.rooms
  })
  const items: MobileSurfaceItem[] = artifacts.slice(0, MAX_SURFACE_ITEMS_PER_GROUP).map((artifact) => {
    const subtitle = cleanOptionalText(
      artifact.language ? `${artifact.authorName} · ${artifact.language}` : artifact.authorName,
      MAX_SUBTITLE_CHARS
    )
    const body = cleanOptionalText(artifact.previewText, MAX_BODY_CHARS)
    const botId = artifact.sourceKind === 'chat' ? artifact.botId : artifact.authorBotId
    return {
      id: cleanText(artifact.id, 128),
      title: cleanText(artifact.title, MAX_TITLE_CHARS) || artifact.id,
      ...(subtitle ? { subtitle } : {}),
      ...(body ? { body } : {}),
      badge: cleanOptionalText(artifact.kind, MAX_BADGE_CHARS),
      provider: 'botark',
      ...(botId ? { botId } : {}),
      ...(artifact.createdAt > 0 ? { updatedAt: artifact.createdAt } : {}),
      ...(artifact.sourceKind === 'chat' ? { actionKind: 'open_bot' as const } : {})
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
    items.push({
      id,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(mimeType ? { badge: mimeType } : {}),
      ...(url ? { url } : {}),
      provider: 'hark',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: url ? 'open_url' : 'open_bot'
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
    return {
      id: cleanText(`${f.source}:${f.id}`, 128),
      title: cleanText(f.name, MAX_TITLE_CHARS) || f.id,
      ...(subtitle ? { subtitle } : {}),
      ...(f.pinned ? { status: 'pinned' } : {}),
      badge: cleanOptionalText(f.source, MAX_BADGE_CHARS),
      ...(typeof f.updatedAtMs === 'number' && Number.isFinite(f.updatedAtMs) ? { updatedAt: f.updatedAtMs } : {}),
      provider: 'muse',
      accountId: surface.accountId,
      botId: surface.botId,
      actionKind: 'open_bot'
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
