import {
  getTeamEngine,
  setTeamEngineMobileDeletedObserver,
  setTeamEngineMobileObserver
} from '../team/teamIpc'
import type { TeamEngine } from '../team/engine'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import {
  MOBILE_HARK_STYLESHEET_MAX_BYTES,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES,
  MOBILE_SURFACE_PANEL_BODY_MAX_BYTES,
  MOBILE_SURFACE_WIDGET_HTML_MAX_BYTES,
  MOBILE_SYNC_CHANNELS,
  type DirectHermesCredential,
  type MobileBridgeLiveEvent,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileDotGoalCommand,
  type MobileDotGoalResult,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileGrokScheduleToggleCommand,
  type MobileGrokScheduleToggleResult,
  type MobileHarkCardActionCommand,
  type MobileHarkCardActionResult,
  type MobileHarkPanelAppCommand,
  type MobileHarkPanelAppResult,
  type MobileHarkPanelPayload,
  type MobileHarkStyleSheetCommand,
  type MobileHarkStyleSheetResult,
  type MobileHarkWeather,
  type MobileManageCommand,
  type MobileManageResult,
  type MobileMuseFeedActionCommand,
  type MobileMuseFeedActionResult,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSurfaceFeedMeta,
  type MobileSurfaceFilePreviewCommand,
  type MobileSurfaceFilePreviewKind,
  type MobileSurfaceFilePreviewResult,
  type MobileSurfaceFileRef,
  type MobileSurfaceGroup,
  type MobileSurfaceItem,
  type MobileSurfaceItemAction,
  type MobileSurfaceScheduleMeta,
  type MobileSurfacesCommand,
  type MobileSurfacesResult,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { capUtf8String, validateHarkAssetUrl } from '@shared/harkHomeCards'
import type { TranscriptExportFormat } from '@shared/transcriptExport'
import { preparedSessionForAccount } from '../hark/harkClient'
import {
  fetchHarkStyleSheet,
  HarkPanelFetchError,
  isAuthenticatedHarkStyleHost,
  type HarkFetchImpl
} from '../hark/harkPanelFetch'
import { getHermesAccount, listHermesAccountRecords } from '../hermes/hermesStore'
import { stopMobileLiveRun } from '../mcp/liveRunsIpc'
import { getPromptTemplateStoreForMobile } from '../promptTemplates/promptTemplatesIpc'
import { logSurfaceShape } from '../surfacesDebugLog'
import { toMobilePromptTemplates } from './mobilePromptTemplates'
import {
  defaultMobileSyncDevicesPath,
  MOBILE_DECISION_DECIDE_UNCONFIRMED,
  MOBILE_DOT_GOAL_UNCONFIRMED,
  MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED,
  MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED,
  MOBILE_HARK_CARD_ACTION_UNCONFIRMED,
  MOBILE_HARK_PANEL_APP_UNCONFIRMED,
  MOBILE_MANAGE_UNCONFIRMED,
  MOBILE_MUSE_FEED_ACTION_UNCONFIRMED,
  MOBILE_ROOM_CREATE_UNCONFIRMED,
  MOBILE_SEND_UNCONFIRMED,
  MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED,
  MOBILE_SURFACES_UNCONFIRMED,
  MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED,
  MobileSyncServer,
  SEND_RETRY_TTL_MS
} from './mobileSyncServer'

let syncServer: MobileSyncServer | null = null
let registered = false
let primaryRendererContents: WebContents | null = null
const knownHarkAccountIds = new Set<string>()
const pendingSends = new Map<string, { contents: WebContents; finish: (result: MobileSendResult) => void }>()
const pendingConclusions = new Map<string, { contents: WebContents; finish: (result: MobileRoomSendConclusionResult) => void }>()
const pendingRoomCreates = new Map<string, { contents: WebContents; finish: (result: MobileRoomCreateResult) => void }>()
const pendingDecisionDecides = new Map<
  string,
  { contents: WebContents; decisionId: string; optionId: string; finish: (result: MobileDecisionDecideResult) => void }
>()
const pendingTranscriptExports = new Map<
  string,
  { contents: WebContents; format: TranscriptExportFormat; finish: (result: MobileTranscriptExportResult) => void }
>()
const pendingSurfaces = new Map<
  string,
  { contents: WebContents; finish: (result: MobileSurfacesResult) => void }
>()
const pendingExecuteIdeaCards = new Map<
  string,
  { contents: WebContents; finish: (result: MobileExecuteIdeaCardResult) => void }
>()
const pendingSurfaceFilePreviews = new Map<
  string,
  { contents: WebContents; finish: (result: MobileSurfaceFilePreviewResult) => void }
>()
const pendingHarkCardActions = new Map<
  string,
  { contents: WebContents; finish: (result: MobileHarkCardActionResult) => void }
>()
const pendingHarkPanelApps = new Map<
  string,
  { contents: WebContents; finish: (result: MobileHarkPanelAppResult) => void }
>()
const pendingMuseFeedActions = new Map<
  string,
  { contents: WebContents; finish: (result: MobileMuseFeedActionResult) => void }
>()
const pendingGrokScheduleToggles = new Map<
  string,
  { contents: WebContents; finish: (result: MobileGrokScheduleToggleResult) => void }
>()
const pendingDotGoals = new Map<
  string,
  { contents: WebContents; finish: (result: MobileDotGoalResult) => void }
>()
const pendingManages = new Map<
  string,
  { contents: WebContents; command: MobileManageCommand; finish: (result: MobileManageResult) => void }
>()

const ALLOWED_DECISION_ERROR_STATUSES = new Set([400, 401, 404, 409, 410, 503])
const ALLOWED_DECISION_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_option',
  'unknown_decision',
  'already_resolved',
  'decision_expired',
  'duplicate_request',
  'unavailable',
  'failed'
])

export function validateDecisionDecideCommandResult(
  raw: unknown,
  expected: { decisionId: string; optionId: string }
): MobileDecisionDecideResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (
      rec['decisionId'] !== expected.decisionId ||
      rec['optionId'] !== expected.optionId ||
      rec['status'] !== 'resolved' ||
      (rec['alreadyResolved'] !== undefined && typeof rec['alreadyResolved'] !== 'boolean')
    ) {
      return null
    }
    return {
      ok: true,
      decisionId: expected.decisionId,
      optionId: expected.optionId,
      status: 'resolved',
      ...(rec['alreadyResolved'] === true ? { alreadyResolved: true } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_DECISION_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_DECISION_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 401 | 404 | 409 | 410 | 503,
    code: code as Extract<MobileDecisionDecideResult, { ok: false }>['code'],
    message
  }
}

const ALLOWED_EXPORT_ERROR_STATUSES = new Set([400, 404, 503])
const ALLOWED_EXPORT_ERROR_CODES = new Set(['invalid_request', 'not_found', 'unavailable'])

/** Strict validator for untrusted renderer replies to a transcript export request. */
export function validateTranscriptExportCommandResult(
  raw: unknown,
  expectedFormat: TranscriptExportFormat
): MobileTranscriptExportResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (
      rec['format'] !== expectedFormat ||
      typeof rec['filename'] !== 'string' ||
      typeof rec['mimeType'] !== 'string' ||
      typeof rec['content'] !== 'string' ||
      typeof rec['truncated'] !== 'boolean'
    ) {
      return null
    }
    return {
      ok: true,
      format: expectedFormat,
      filename: rec['filename'],
      mimeType: rec['mimeType'],
      content: rec['content'],
      truncated: rec['truncated']
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXPORT_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXPORT_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 503,
    code: code as Extract<MobileTranscriptExportResult, { ok: false }>['code'],
    message
  }
}

const ALLOWED_SURFACE_PROVIDERS = new Set(['hark', 'muse', 'grok', 'dot', 'antigravity', 'botark'])
const ALLOWED_SURFACE_GROUP_STATUSES = new Set(['ok', 'error', 'not_connected'])
const ALLOWED_SURFACE_ACTION_KINDS = new Set(['execute_idea_card', 'open_bot', 'open_url', 'preview_file'])
const ALLOWED_SURFACE_CARD_KINDS = new Set([
  'weather',
  'widget',
  'suggestion',
  'project',
  'goal',
  'artifact',
  'file',
  'schedule',
  'memory',
  'skill',
  'connector',
  'feed_unit',
  'space',
  'page'
])
const ALLOWED_FILE_PREVIEW_KINDS = new Set(['html', 'markdown', 'text', 'image', 'binary'])
const ALLOWED_SURFACES_ERROR_STATUSES = new Set([400, 500, 503])
const ALLOWED_SURFACES_ERROR_CODES = new Set(['invalid_request', 'unavailable', 'failed'])
const ALLOWED_EXECUTE_IDEA_ERROR_STATUSES = new Set([400, 404, 500, 502, 503])
const ALLOWED_EXECUTE_IDEA_ERROR_CODES = new Set(['invalid_request', 'not_found', 'unavailable', 'failed'])

function validateSurfaceActions(raw: unknown): MobileSurfaceItemAction[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: MobileSurfaceItemAction[] = []
  for (const entry of raw.slice(0, 8)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const a = entry as Record<string, unknown>
    const id = typeof a['id'] === 'string' ? a['id'].trim() : ''
    const label = typeof a['label'] === 'string' ? a['label'].trim() : ''
    const type = a['type']
    if (!id || !label || (type !== 'prompt' && type !== 'open_url')) continue
    if (type === 'prompt') {
      const prompt = typeof a['prompt'] === 'string' ? a['prompt'].trim() : ''
      if (!prompt) continue
      out.push({ id, label, type, prompt })
    } else {
      const url = typeof a['url'] === 'string' ? a['url'].trim() : ''
      if (!url) continue
      out.push({ id, label, type, url })
    }
  }
  return out.length > 0 ? out : undefined
}

function validateSurfaceFileRef(raw: unknown): MobileSurfaceFileRef | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const out: MobileSurfaceFileRef = {}
  if (typeof r['path'] === 'string' && r['path']) out.path = r['path']
  if (typeof r['artifactId'] === 'string' && r['artifactId']) out.artifactId = r['artifactId']
  if (typeof r['agentId'] === 'string' && r['agentId']) out.agentId = r['agentId']
  if (typeof r['mimeType'] === 'string' && r['mimeType']) out.mimeType = r['mimeType']
  if (typeof r['name'] === 'string' && r['name']) out.name = r['name']
  if (typeof r['inlineText'] === 'string' && r['inlineText']) {
    out.inlineText = capUtf8String(r['inlineText'], MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES).value
  }
  if (typeof r['inlineHtml'] === 'string' && r['inlineHtml']) {
    out.inlineHtml = capUtf8String(r['inlineHtml'], MOBILE_SURFACE_INLINE_TEXT_MAX_BYTES).value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function validateSurfaceFeedMeta(raw: unknown): MobileSurfaceFeedMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const unitId = typeof r['unitId'] === 'string' ? r['unitId'].trim() : ''
  if (!unitId) return undefined
  const out: MobileSurfaceFeedMeta = { unitId }
  if (typeof r['source'] === 'string' && r['source']) out.source = r['source']
  if (typeof r['mediaHandle'] === 'string' && r['mediaHandle']) out.mediaHandle = r['mediaHandle']
  if (typeof r['reaction'] === 'string' && r['reaction']) out.reaction = r['reaction']
  if (typeof r['prompt'] === 'string' && r['prompt']) out.prompt = r['prompt']
  return out
}

function validateSurfaceScheduleMeta(raw: unknown): MobileSurfaceScheduleMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const out: MobileSurfaceScheduleMeta = {}
  if (typeof r['agentId'] === 'string' && r['agentId']) out.agentId = r['agentId']
  if (typeof r['automationId'] === 'string' && r['automationId']) out.automationId = r['automationId']
  if (typeof r['isRoutine'] === 'boolean') out.isRoutine = r['isRoutine']
  return Object.keys(out).length > 0 ? out : undefined
}

function validateSurfacePanel(raw: unknown): MobileHarkPanelPayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const cardId = typeof r['cardId'] === 'string' ? r['cardId'].trim() : ''
  const renderId = typeof r['renderId'] === 'string' ? r['renderId'].trim() : ''
  const rawBody = typeof r['body'] === 'string' ? r['body'] : ''
  const runtimeVersion =
    typeof r['runtimeVersion'] === 'number' &&
    Number.isFinite(r['runtimeVersion']) &&
    r['runtimeVersion'] > 0
      ? r['runtimeVersion']
      : undefined
  const frameScriptUrl = validateHarkAssetUrl(r['frameScriptUrl'])
  if (!cardId || !renderId || !rawBody || runtimeVersion === undefined || !frameScriptUrl) {
    return undefined
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MOBILE_SURFACE_PANEL_BODY_MAX_BYTES) {
    return undefined
  }
  const body = rawBody
  let styleSheet: MobileHarkPanelPayload['styleSheet']
  if (r['styleSheet'] && typeof r['styleSheet'] === 'object' && !Array.isArray(r['styleSheet'])) {
    const ss = r['styleSheet'] as Record<string, unknown>
    const sha = typeof ss['sha'] === 'string' ? ss['sha'].trim() : ''
    const url = validateHarkAssetUrl(ss['url'])
    if (sha && url) styleSheet = { sha, url }
  }
  return {
    cardId,
    renderId,
    body,
    app: r['app'] === true,
    runtimeVersion,
    ...(styleSheet ? { styleSheet } : {}),
    frameScriptUrl
  }
}

function validateSurfaceWeather(raw: unknown): MobileHarkWeather | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const location = typeof r['location'] === 'string' ? r['location'] : ''
  const temp = typeof r['temp'] === 'string' ? r['temp'] : ''
  const condition = typeof r['condition'] === 'string' ? r['condition'] : ''
  if (!temp && !condition) return undefined
  return {
    location,
    temp,
    condition,
    ...(typeof r['feelsLike'] === 'string' && r['feelsLike'] ? { feelsLike: r['feelsLike'] } : {}),
    ...(typeof r['wind'] === 'string' && r['wind'] ? { wind: r['wind'] } : {}),
    ...(typeof r['humidity'] === 'string' && r['humidity'] ? { humidity: r['humidity'] } : {}),
    ...(typeof r['sunset'] === 'string' && r['sunset'] ? { sunset: r['sunset'] } : {}),
    ...(typeof r['icon'] === 'string' && r['icon'] ? { icon: r['icon'] } : {}),
    ...(typeof r['advice'] === 'string' && r['advice'] ? { advice: r['advice'] } : {}),
    ...(typeof r['refreshedAt'] === 'number' && Number.isFinite(r['refreshedAt'])
      ? { refreshedAt: r['refreshedAt'] }
      : {})
  }
}

function validateSurfaceItem(raw: unknown): MobileSurfaceItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    typeof r['id'] !== 'string' ||
    typeof r['title'] !== 'string' ||
    typeof r['provider'] !== 'string' ||
    !ALLOWED_SURFACE_PROVIDERS.has(r['provider'])
  ) {
    return null
  }
  const out: MobileSurfaceItem = {
    id: r['id'],
    title: r['title'],
    provider: r['provider'] as MobileSurfaceItem['provider']
  }
  if (typeof r['subtitle'] === 'string') out.subtitle = r['subtitle']
  if (typeof r['body'] === 'string') out.body = r['body']
  if (typeof r['status'] === 'string') out.status = r['status']
  if (typeof r['badge'] === 'string') out.badge = r['badge']
  if (typeof r['accountId'] === 'string') out.accountId = r['accountId']
  if (typeof r['botId'] === 'string') out.botId = r['botId']
  if (typeof r['url'] === 'string') out.url = r['url']
  if (typeof r['updatedAt'] === 'number' && Number.isFinite(r['updatedAt'])) out.updatedAt = r['updatedAt']
  if (typeof r['actionKind'] === 'string' && ALLOWED_SURFACE_ACTION_KINDS.has(r['actionKind'])) {
    out.actionKind = r['actionKind'] as MobileSurfaceItem['actionKind']
  }
  if (typeof r['cardKind'] === 'string' && ALLOWED_SURFACE_CARD_KINDS.has(r['cardKind'])) {
    out.cardKind = r['cardKind'] as MobileSurfaceItem['cardKind']
  }
  if (typeof r['widgetHtml'] === 'string' && r['widgetHtml']) {
    out.widgetHtml = capUtf8String(r['widgetHtml'], MOBILE_SURFACE_WIDGET_HTML_MAX_BYTES).value
  }
  const panel = validateSurfacePanel(r['panel'])
  if (panel) out.panel = panel
  const weather = validateSurfaceWeather(r['weather'])
  if (weather) out.weather = weather
  if (typeof r['refreshable'] === 'boolean') out.refreshable = r['refreshable']
  const actions = validateSurfaceActions(r['actions'])
  if (actions) out.actions = actions
  const fileRef = validateSurfaceFileRef(r['fileRef'])
  if (fileRef) out.fileRef = fileRef
  const feedMeta = validateSurfaceFeedMeta(r['feedMeta'])
  if (feedMeta) out.feedMeta = feedMeta
  const scheduleMeta = validateSurfaceScheduleMeta(r['scheduleMeta'])
  if (scheduleMeta) out.scheduleMeta = scheduleMeta
  return out
}

function validateSurfaceGroupList(raw: unknown): MobileSurfaceGroup[] | null {
  if (!Array.isArray(raw)) return null
  const out: MobileSurfaceGroup[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null
    const r = row as Record<string, unknown>
    if (
      typeof r['key'] !== 'string' ||
      typeof r['title'] !== 'string' ||
      typeof r['provider'] !== 'string' ||
      !ALLOWED_SURFACE_PROVIDERS.has(r['provider']) ||
      typeof r['status'] !== 'string' ||
      !ALLOWED_SURFACE_GROUP_STATUSES.has(r['status']) ||
      !Array.isArray(r['items'])
    ) {
      return null
    }
    const items: MobileSurfaceItem[] = []
    for (const item of r['items']) {
      const validItem = validateSurfaceItem(item)
      if (!validItem) return null
      items.push(validItem)
    }
    const group: MobileSurfaceGroup = {
      key: r['key'],
      title: r['title'],
      provider: r['provider'] as MobileSurfaceGroup['provider'],
      status: r['status'] as MobileSurfaceGroup['status'],
      items
    }
    if (typeof r['accountId'] === 'string') group.accountId = r['accountId']
    if (typeof r['botId'] === 'string') group.botId = r['botId']
    if (typeof r['botName'] === 'string') group.botName = r['botName']
    if (typeof r['error'] === 'string') group.error = r['error']
    out.push(group)
  }
  return out
}

/** Strict validator for untrusted renderer replies to a surfaces request. */
export function validateSurfacesCommandResult(raw: unknown): MobileSurfacesResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    const fetchedAtMs = rec['fetchedAtMs']
    const home = validateSurfaceGroupList(rec['home'])
    const feed = rec['feed'] === undefined ? undefined : validateSurfaceGroupList(rec['feed'])
    const schedules = validateSurfaceGroupList(rec['schedules'])
    const files = validateSurfaceGroupList(rec['files'])
    const memory = validateSurfaceGroupList(rec['memory'])
    if (
      typeof fetchedAtMs !== 'number' ||
      !Number.isFinite(fetchedAtMs) ||
      !home ||
      (rec['feed'] !== undefined && !feed) ||
      !schedules ||
      !files ||
      !memory
    ) {
      return null
    }
    return { ok: true, fetchedAtMs, home, ...(feed ? { feed } : {}), schedules, files, memory }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_SURFACES_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_SURFACES_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 500 | 503,
    code: code as Extract<MobileSurfacesResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to an idea-card execute request. */
export function validateExecuteIdeaCardCommandResult(raw: unknown): MobileExecuteIdeaCardResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (rec['message'] !== undefined && typeof rec['message'] !== 'string') return null
    return {
      ok: true,
      ...(typeof rec['message'] === 'string' ? { message: rec['message'] } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileExecuteIdeaCardResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a surface file-preview request. */
export function validateSurfaceFilePreviewCommandResult(
  raw: unknown
): MobileSurfaceFilePreviewResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (
      typeof rec['name'] !== 'string' ||
      typeof rec['mimeType'] !== 'string' ||
      typeof rec['kind'] !== 'string' ||
      !ALLOWED_FILE_PREVIEW_KINDS.has(rec['kind'])
    ) {
      return null
    }
    if (rec['text'] !== undefined && typeof rec['text'] !== 'string') return null
    if (rec['html'] !== undefined && typeof rec['html'] !== 'string') return null
    if (rec['dataBase64'] !== undefined && typeof rec['dataBase64'] !== 'string') return null
    if (rec['truncated'] !== undefined && typeof rec['truncated'] !== 'boolean') return null

    let kind = rec['kind'] as MobileSurfaceFilePreviewKind
    let text: string | undefined
    let html: string | undefined
    let dataBase64: string | undefined
    let truncated = rec['truncated'] === true

    if (typeof rec['text'] === 'string') {
      const capped = capUtf8String(rec['text'], MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
      text = capped.value
      if (capped.truncated) truncated = true
    }
    if (typeof rec['html'] === 'string') {
      const capped = capUtf8String(rec['html'], MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
      html = capped.value
      if (capped.truncated) truncated = true
    }
    if (typeof rec['dataBase64'] === 'string') {
      if (rec['dataBase64'].length > MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS) {
        if (kind === 'image') kind = 'binary'
        truncated = true
      } else {
        dataBase64 = rec['dataBase64']
      }
    }

    return {
      ok: true,
      name: rec['name'],
      mimeType: rec['mimeType'],
      kind,
      ...(text !== undefined ? { text } : {}),
      ...(html !== undefined ? { html } : {}),
      ...(dataBase64 !== undefined ? { dataBase64 } : {}),
      ...(truncated ? { truncated: true } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileSurfaceFilePreviewResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a Hark card action request. */
export function validateHarkCardActionCommandResult(
  raw: unknown
): MobileHarkCardActionResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (rec['message'] !== undefined && typeof rec['message'] !== 'string') return null
    return {
      ok: true,
      ...(typeof rec['message'] === 'string' ? { message: rec['message'] } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileHarkCardActionResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a Hark panel-app request. */
export function validateHarkPanelAppCommandResult(
  raw: unknown
): MobileHarkPanelAppResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    const inner = rec['result']
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null
    const r = inner as Record<string, unknown>
    if (r['ok'] === true) {
      if (r['savedCopy'] !== undefined && typeof r['savedCopy'] !== 'boolean') return null
      return {
        ok: true,
        result: {
          ok: true,
          data: r['data'],
          ...(r['savedCopy'] === true ? { savedCopy: true } : {})
        }
      }
    }
    if (r['ok'] === false && typeof r['reason'] === 'string' && r['reason']) {
      if (r['message'] !== undefined && typeof r['message'] !== 'string') return null
      return {
        ok: true,
        result: {
          ok: false,
          reason: r['reason'],
          ...(typeof r['message'] === 'string' ? { message: r['message'] } : {})
        }
      }
    }
    return null
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileHarkPanelAppResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a Muse feed action request. */
export function validateMuseFeedActionCommandResult(
  raw: unknown
): MobileMuseFeedActionResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (rec['message'] !== undefined && typeof rec['message'] !== 'string') return null
    if (rec['prompt'] !== undefined && typeof rec['prompt'] !== 'string') return null
    return {
      ok: true,
      ...(typeof rec['prompt'] === 'string' ? { prompt: rec['prompt'] } : {}),
      ...(typeof rec['message'] === 'string' ? { message: rec['message'] } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileMuseFeedActionResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a Grok schedule toggle request. */
export function validateGrokScheduleToggleCommandResult(
  raw: unknown
): MobileGrokScheduleToggleResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (typeof rec['isEnabled'] !== 'boolean') return null
    if (rec['message'] !== undefined && typeof rec['message'] !== 'string') return null
    return {
      ok: true,
      isEnabled: rec['isEnabled'],
      ...(typeof rec['message'] === 'string' ? { message: rec['message'] } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileGrokScheduleToggleResult, { ok: false }>['code'],
    message
  }
}

/** Strict validator for untrusted renderer replies to a Dot goal request. */
export function validateDotGoalCommandResult(
  raw: unknown
): MobileDotGoalResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (typeof rec['goal'] !== 'string') return null
    if (rec['message'] !== undefined && typeof rec['message'] !== 'string') return null
    return {
      ok: true,
      goal: rec['goal'],
      ...(typeof rec['message'] === 'string' ? { message: rec['message'] } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXECUTE_IDEA_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 502 | 503,
    code: code as Extract<MobileDotGoalResult, { ok: false }>['code'],
    message
  }
}
const ALLOWED_MANAGE_ERROR_STATUSES = new Set([400, 404, 500, 503])
const ALLOWED_MANAGE_ERROR_CODES = new Set(['invalid_request', 'not_found', 'unavailable', 'failed'])

/** Strict validator for untrusted renderer replies to room/bot management commands. */
export function validateManageCommandResult(
  raw: unknown,
  expected: MobileManageCommand
): MobileManageResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (rec['kind'] !== expected.kind) return null
    switch (expected.kind) {
      case 'pinRoom':
        if (rec['roomId'] !== expected.roomId || typeof rec['pinned'] !== 'boolean') return null
        return { ok: true, kind: 'pinRoom', roomId: expected.roomId, pinned: rec['pinned'] }
      case 'renameRoom':
        if (rec['roomId'] !== expected.roomId || typeof rec['title'] !== 'string' || !rec['title'].trim()) {
          return null
        }
        return { ok: true, kind: 'renameRoom', roomId: expected.roomId, title: rec['title'].trim() }
      case 'deleteRoom':
        if (rec['roomId'] !== expected.roomId) return null
        return { ok: true, kind: 'deleteRoom', roomId: expected.roomId }
      case 'deleteBot':
        if (rec['botId'] !== expected.botId) return null
        return { ok: true, kind: 'deleteBot', botId: expected.botId }
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_MANAGE_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_MANAGE_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 500 | 503,
    code: code as Extract<MobileManageResult, { ok: false }>['code'],
    message
  }
}

const pendingSnapshots = new Map<WebContents, { id: string; promise: Promise<void>; finish: () => void }>()

function isLocalRendererUrl(url: string | undefined): boolean {
  if (!url) return false
  return /^(?:file:|https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$))/i.test(url)
}

function getWindowUrl(win: BrowserWindow): string | undefined {
  try {
    return typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : undefined
  } catch {
    return undefined
  }
}

function rememberPrimaryRenderer(contents: WebContents | undefined): void {
  if (!contents || contents.isDestroyed()) return
  if (primaryRendererContents === contents) return
  primaryRendererContents = contents
  if (typeof contents.once === 'function') {
    contents.once('destroyed', () => {
      if (primaryRendererContents === contents) primaryRendererContents = null
    })
  }
}

/**
 * Resolves the primary desktop renderer BrowserWindow for mobile-sync commands.
 * Prefers the WebContents that registered/pushed mobile snapshots (via IPC sender),
 * falling back to a non-destroyed window loading a local URL (`file:` / `localhost`)
 * over external `https://` auth popups (e.g., Muse sign-in window).
 */
export function getPrimaryRendererWindow(): BrowserWindow | undefined {
  const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  if (primaryRendererContents && !primaryRendererContents.isDestroyed()) {
    const fromContents = BrowserWindow.fromWebContents(primaryRendererContents)
    if (fromContents && !fromContents.isDestroyed() && !fromContents.webContents.isDestroyed()) {
      return fromContents
    }
    const matched = windows.find((w) => w.webContents === primaryRendererContents)
    if (matched) return matched
  }
  if (windows.length === 0) return undefined
  const localWin = windows.find((w) => isLocalRendererUrl(getWindowUrl(w)))
  if (localWin) return localWin
  const nonExternalWin = windows.find((w) => {
    const url = getWindowUrl(w)
    return !url || !/^https?:\/\//i.test(url)
  })
  return nonExternalWin ?? windows[0]
}

function broadcastState(state: MobileSyncStateView): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(MOBILE_SYNC_CHANNELS.stateChanged, state)
    } catch {
      /* The renderer can disappear during a sync state change. */
    }
  }
}

function dispatchCommandToRenderer(command: MobileRelayCommand): void {
  const win = getPrimaryRendererWindow()
  if (!win) return
  win.webContents.send(MOBILE_SYNC_CHANNELS.command, command)
}

function dispatchSendToRenderer(
  channel: string,
  command: MobileSendCommand | MobileRoomSendCommand
): Promise<MobileSendResult> {
  const win = getPrimaryRendererWindow()
  const unavailable = { ok: false, status: 503, message: 'Desktop renderer is unavailable' } as const
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    // HTTP can time out while the renderer is still handling this request. Keep its
    // acknowledgment listener so the next request with the same ID can reconcile it.
    const onDestroyed = () => finish(MOBILE_SEND_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileSendResult) => {
      clearTimeout(timer)
      pendingSends.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingSends.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(channel, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchSendConclusionToRenderer(
  command: MobileRoomSendConclusionCommand
): Promise<MobileRoomSendConclusionResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileRoomSendConclusionResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(unavailable)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileRoomSendConclusionResult) => {
      clearTimeout(timer)
      pendingConclusions.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingConclusions.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.sendConclusionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchCreateRoomToRenderer(command: MobileRoomCreateCommand): Promise<MobileRoomCreateResult> {
  const win = getPrimaryRendererWindow()
  const unavailable = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  } as const
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_ROOM_CREATE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileRoomCreateResult) => {
      clearTimeout(timer)
      pendingRoomCreates.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingRoomCreates.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.createRoomCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchDecideDecisionToRenderer(command: MobileDecisionDecideCommand): Promise<MobileDecisionDecideResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileDecisionDecideResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_DECISION_DECIDE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileDecisionDecideResult) => {
      clearTimeout(timer)
      pendingDecisionDecides.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingDecisionDecides.set(id, {
      contents,
      decisionId: command.decisionId,
      optionId: command.optionId,
      finish
    })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.decideDecisionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchExportTranscriptToRenderer(
  command: MobileTranscriptExportCommand
): Promise<MobileTranscriptExportResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileTranscriptExportResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileTranscriptExportResult) => {
      clearTimeout(timer)
      pendingTranscriptExports.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingTranscriptExports.set(id, { contents, format: command.format, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.exportTranscriptCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchSurfacesToRenderer(command: MobileSurfacesCommand): Promise<MobileSurfacesResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileSurfacesResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_SURFACES_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileSurfacesResult) => {
      clearTimeout(timer)
      pendingSurfaces.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingSurfaces.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.surfacesCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchExecuteIdeaCardToRenderer(
  command: MobileExecuteIdeaCardCommand
): Promise<MobileExecuteIdeaCardResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileExecuteIdeaCardResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileExecuteIdeaCardResult) => {
      clearTimeout(timer)
      pendingExecuteIdeaCards.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingExecuteIdeaCards.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.executeIdeaCardCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchSurfaceFilePreviewToRenderer(
  command: MobileSurfaceFilePreviewCommand
): Promise<MobileSurfaceFilePreviewResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileSurfaceFilePreviewResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileSurfaceFilePreviewResult) => {
      clearTimeout(timer)
      pendingSurfaceFilePreviews.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingSurfaceFilePreviews.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.surfaceFilePreviewCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function rememberHarkAccountId(accountId: string | undefined): void {
  const trimmed = accountId?.trim()
  if (!trimmed) return
  knownHarkAccountIds.add(trimmed)
}

function rememberHarkAccountsFromSurfaces(result: MobileSurfacesResult | null): void {
  if (!result || !result.ok) return
  const groups = [
    ...result.home,
    ...(result.feed ?? []),
    ...result.schedules,
    ...result.files,
    ...result.memory
  ]
  for (const group of groups) {
    if (group.provider === 'hark') {
      rememberHarkAccountId(group.accountId)
    }
    for (const item of group.items) {
      if (item.provider === 'hark') {
        rememberHarkAccountId(item.accountId)
      }
    }
  }
}

function collectHarkAccountIds(): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (id: string | undefined) => {
    const trimmed = id?.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      ordered.push(trimmed)
    }
  }
  for (const id of syncServer?.listSnapshotAccountIds('hark') ?? []) {
    push(id)
  }
  for (const id of knownHarkAccountIds) {
    push(id)
  }
  return ordered
}

async function fetchHarkStyleSheetForMobile(
  command: MobileHarkStyleSheetCommand
): Promise<MobileHarkStyleSheetResult> {
  const validUrl = validateHarkAssetUrl(command.url)
  if (!validUrl) {
    logSurfaceShape('mobileSync:hark-stylesheet', { ok: false }, { status: 400, reason: 'invalid_url' })
    return {
      ok: false,
      status: 400,
      code: 'invalid_request',
      message: 'Stylesheet URL must be an HTTPS URL on hark.com'
    }
  }
  const host = new URL(validUrl).hostname.toLowerCase()
  let fetchImpl: HarkFetchImpl | undefined
  let usedAuthenticatedSession = false
  if (isAuthenticatedHarkStyleHost(host)) {
    const candidateAccountIds = collectHarkAccountIds()
    for (const accountId of candidateAccountIds) {
      try {
        const ses = await preparedSessionForAccount(accountId)
        if (ses && typeof ses.fetch === 'function') {
          fetchImpl = ses.fetch.bind(ses)
          usedAuthenticatedSession = true
          break
        }
      } catch {
        /* Try next Hark account or fall back cleanly to plain fetch. */
      }
    }
  }
  try {
    const text = await fetchHarkStyleSheet(validUrl, {
      maxBytes: MOBILE_HARK_STYLESHEET_MAX_BYTES,
      ...(fetchImpl ? { fetchImpl } : {})
    })
    const trimmed = text.trimStart()
    const kind = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'text'
    logSurfaceShape('mobileSync:hark-stylesheet', { ok: true, kind }, {
      host,
      bytes: Buffer.byteLength(text, 'utf8'),
      authenticated: usedAuthenticatedSession
    })
    return { ok: true, text }
  } catch (error) {
    logSurfaceShape('mobileSync:hark-stylesheet', { ok: false }, {
      host,
      authenticated: usedAuthenticatedSession,
      error: error instanceof HarkPanelFetchError ? error.code : error instanceof Error ? error.name : 'error'
    })
    if (error instanceof HarkPanelFetchError && error.code === 'invalid_url') {
      return { ok: false, status: 400, code: 'invalid_request', message: error.message }
    }
    return {
      ok: false,
      status: 502,
      code: 'failed',
      message: error instanceof Error ? error.message : 'Failed to fetch Hark stylesheet'
    }
  }
}

function dispatchHarkCardActionToRenderer(
  command: MobileHarkCardActionCommand
): Promise<MobileHarkCardActionResult> {
  rememberHarkAccountId(command.accountId)
  const win = getPrimaryRendererWindow()
  const unavailable: MobileHarkCardActionResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_HARK_CARD_ACTION_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileHarkCardActionResult) => {
      clearTimeout(timer)
      pendingHarkCardActions.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingHarkCardActions.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.harkCardActionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchHarkPanelAppToRenderer(
  command: MobileHarkPanelAppCommand
): Promise<MobileHarkPanelAppResult> {
  rememberHarkAccountId(command.accountId)
  const win = getPrimaryRendererWindow()
  const unavailable: MobileHarkPanelAppResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_HARK_PANEL_APP_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileHarkPanelAppResult) => {
      clearTimeout(timer)
      pendingHarkPanelApps.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingHarkPanelApps.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.harkPanelAppCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchMuseFeedActionToRenderer(
  command: MobileMuseFeedActionCommand
): Promise<MobileMuseFeedActionResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileMuseFeedActionResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_MUSE_FEED_ACTION_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileMuseFeedActionResult) => {
      clearTimeout(timer)
      pendingMuseFeedActions.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingMuseFeedActions.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.museFeedActionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchGrokScheduleToggleToRenderer(
  command: MobileGrokScheduleToggleCommand
): Promise<MobileGrokScheduleToggleResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileGrokScheduleToggleResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileGrokScheduleToggleResult) => {
      clearTimeout(timer)
      pendingGrokScheduleToggles.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingGrokScheduleToggles.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.grokScheduleToggleCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchDotGoalToRenderer(
  command: MobileDotGoalCommand
): Promise<MobileDotGoalResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileDotGoalResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_DOT_GOAL_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileDotGoalResult) => {
      clearTimeout(timer)
      pendingDotGoals.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingDotGoals.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.dotGoalCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchManageToRenderer(command: MobileManageCommand): Promise<MobileManageResult> {
  const win = getPrimaryRendererWindow()
  const unavailable: MobileManageResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_MANAGE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileManageResult) => {
      clearTimeout(timer)
      pendingManages.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingManages.set(id, { contents, command, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.manageCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function listPromptTemplatesForMobile() {
  const store = getPromptTemplateStoreForMobile()
  return store ? toMobilePromptTemplates(store.templates) : []
}

function requestRendererSnapshot(preferred?: WebContents): Promise<void> {
  const contents = preferred ?? getPrimaryRendererWindow()?.webContents
  if (!contents || contents.isDestroyed()) return Promise.resolve()
  const pending = pendingSnapshots.get(contents)
  if (pending) return pending.promise

  const id = randomUUID()
  let complete!: () => void
  const promise = new Promise<void>((resolve) => { complete = resolve })
  const finish = () => {
    clearTimeout(timer)
    pendingSnapshots.delete(contents)
    contents.removeListener('destroyed', finish)
    complete()
  }
  const timer = setTimeout(finish, 3_000)
  pendingSnapshots.set(contents, { id, promise, finish })
  contents.once('destroyed', finish)
  try {
    contents.send(MOBILE_SYNC_CHANNELS.stateChanged, { ...ensureServer().getState(), snapshotRequestId: id })
  } catch {
    finish()
  }
  return promise
}

async function stopServer(): Promise<MobileSyncStateView> {
  for (const pending of pendingSnapshots.values()) pending.finish()
  return ensureServer().stop()
}

function collectDirectHermesCredentials(): DirectHermesCredential[] {
  const out: DirectHermesCredential[] = []
  try {
    for (const rec of listHermesAccountRecords()) {
      const full = getHermesAccount(rec.accountId)
      if (!full?.baseUrl) continue
      out.push({
        accountId: full.accountId,
        baseUrl: full.baseUrl,
        apiKey: full.apiKey,
        model: full.model,
        displayName: full.displayName
      })
    }
  } catch {
    /* keychain locked or empty */
  }
  return out
}

/**
 * Routes mobile relay room commands to TeamEngine ONCE when the room is owned by TeamEngine,
 * without double-firing by also forwarding to the renderer.
 */
export function dispatchMobileCommand(
  command: MobileRelayCommand,
  team: Pick<TeamEngine, 'getState' | 'handleIntent' | 'isRoomDeleted'> | null,
  forwardToRenderer: (cmd: MobileRelayCommand) => void
): void {
  if (team && 'roomId' in command && typeof command.roomId === 'string') {
    if (team.isRoomDeleted(command.roomId)) {
      return
    }
    const teamState = team.getState(command.roomId)
    if (teamState) {
      if (command.kind === 'stopRoom') {
        void team.handleIntent({
          type: 'freeze_room',
          roomId: command.roomId,
          reason: 'Stopped from mobile'
        })
        return
      }
      if (command.kind === 'markRoomGoalDone') {
        void team.handleIntent({
          type: 'mark_done',
          roomId: command.roomId,
          reason: 'Marked done from mobile'
        })
        return
      }
      if (command.kind === 'continueRoomGoal') {
        void team.handleIntent({
          type: 'continue_goal',
          roomId: command.roomId
        })
        return
      }
      if (command.kind === 'retryRoomPeer') {
        void team.handleIntent({
          type: 'retry_peer',
          roomId: command.roomId,
          botId: command.botId
        })
        return
      }
      if (command.kind === 'skipRoomPeer') {
        void team.handleIntent({
          type: 'skip_peer',
          roomId: command.roomId,
          botId: command.botId
        })
        return
      }
      if (command.kind === 'resolveRoomApproval') {
        void team.handleIntent(
          command.approved
            ? {
                type: 'approve',
                roomId: command.roomId,
                approvalId: command.approvalId,
                ...(command.option ? { option: command.option } : {}),
                ...(command.note ? { note: command.note } : {})
              }
            : {
                type: 'deny',
                roomId: command.roomId,
                approvalId: command.approvalId,
                ...(command.note ? { note: command.note } : {})
              }
        )
        return
      }
    }
  }
  forwardToRenderer(command)
}

/**
 * Routes mobile room messages directly to TeamEngine for active team rooms,
 * rejects messages to deleted rooms with 404, and forwards non-team rooms to the renderer.
 */
export async function handleMobileSendRoomMessage(
  command: MobileRoomSendCommand,
  team: Pick<TeamEngine, 'getState' | 'handleIntent' | 'isRoomDeleted'> | null,
  forwardToRenderer: (cmd: MobileRoomSendCommand) => Promise<MobileSendResult>
): Promise<MobileSendResult> {
  if (team?.isRoomDeleted(command.roomId)) {
    return { ok: false, status: 404, message: 'Room has been deleted' }
  }
  const teamState = team?.getState(command.roomId)
  if (team && teamState) {
    const text = command.text.trim()
    if (!text) return { ok: false, status: 400, message: 'Message text is required' }
    void team.handleIntent({
      type: 'user_message',
      roomId: command.roomId,
      messageId: command.clientMessageId,
      author: 'User',
      text,
      ...(command.routingMode ? { routingMode: command.routingMode } : {})
    })
    return { ok: true, messageId: command.clientMessageId }
  }
  return forwardToRenderer(command)
}

function ensureServer(): MobileSyncServer {
  if (!syncServer) {
    syncServer = new MobileSyncServer({
      storePath: defaultMobileSyncDevicesPath(app.getPath('userData')),
      appVersion: app.getVersion(),
      getDirectCredentials: collectDirectHermesCredentials,
      getTeamRoomState: (roomId) => getTeamEngine()?.getState(roomId) ?? null,
      onCommand: (command) => {
        dispatchMobileCommand(command, getTeamEngine(), dispatchCommandToRenderer)
      },
      onSendMessage: (command) => dispatchSendToRenderer(MOBILE_SYNC_CHANNELS.sendCommand, command),
      onSendRoomMessage: (command) =>
        handleMobileSendRoomMessage(command, getTeamEngine(), (cmd) =>
          dispatchSendToRenderer(MOBILE_SYNC_CHANNELS.sendRoomCommand, cmd)
        ),
      onSendConclusion: dispatchSendConclusionToRenderer,
      onCreateRoom: dispatchCreateRoomToRenderer,
      onDecideDecision: dispatchDecideDecisionToRenderer,
      onStopLiveRun: (runId) => stopMobileLiveRun(runId),
      listPromptTemplates: listPromptTemplatesForMobile,
      onExportTranscript: dispatchExportTranscriptToRenderer,
      onGetSurfaces: dispatchSurfacesToRenderer,
      onExecuteIdeaCard: dispatchExecuteIdeaCardToRenderer,
      onSurfaceFilePreview: dispatchSurfaceFilePreviewToRenderer,
      onHarkCardAction: dispatchHarkCardActionToRenderer,
      onHarkPanelApp: dispatchHarkPanelAppToRenderer,
      onHarkStyleSheet: fetchHarkStyleSheetForMobile,
      onMuseFeedAction: dispatchMuseFeedActionToRenderer,
      onGrokScheduleToggle: dispatchGrokScheduleToggleToRenderer,
      onDotGoal: dispatchDotGoalToRenderer,
      onManage: dispatchManageToRenderer,
      refreshSnapshot: requestRendererSnapshot,
      onStateChange: broadcastState
    })
    setTeamEngineMobileObserver((state) => {
      syncServer?.syncTeamRoomState(state)
    })
    setTeamEngineMobileDeletedObserver((roomId) => {
      syncServer?.removeTeamRoom(roomId)
    })
  }
  return syncServer
}


const MOBILE_SYNC_ENABLED_FILE = 'mobile-sync-enabled.json'

function rememberEnabled(enabled: boolean): void {
  try {
    writeFileSync(join(app.getPath('userData'), MOBILE_SYNC_ENABLED_FILE), `${JSON.stringify({ enabled })}\n`, { mode: 0o600 })
  } catch {
    /* best effort */
  }
}

function rememberedEnabled(): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(app.getPath('userData'), MOBILE_SYNC_ENABLED_FILE), 'utf8'))
    return Boolean(raw && typeof raw === 'object' && (raw as { enabled?: boolean }).enabled)
  } catch {
    return false
  }
}

/** Restart the mobile sync server the user left running before the app quit. */
export async function autoStartMobileSyncServer(): Promise<void> {
  if (!rememberedEnabled()) return
  try {
    await ensureServer().start()
  } catch (error) {
    console.error('[mobile-sync] auto start failed', error)
  }
}

export async function stopMobileSyncServer(): Promise<void> {
  if (syncServer) {
    await stopServer().catch(() => undefined)
  }
}

export function registerMobileSyncIpc(): void {
  if (registered) return
  registered = true

  ipcMain.on(MOBILE_SYNC_CHANNELS.sendCommandResult, (event, requestId: string, result: MobileSendResult) => {
    const pending = pendingSends.get(requestId)
    if (pending?.contents === event.sender) pending.finish(result)
  })

  ipcMain.on(
    MOBILE_SYNC_CHANNELS.sendConclusionCommandResult,
    (event, requestId: string, result: MobileRoomSendConclusionResult) => {
      const pending = pendingConclusions.get(requestId)
      if (pending?.contents === event.sender) pending.finish(result)
    }
  )

  ipcMain.on(MOBILE_SYNC_CHANNELS.createRoomCommandResult, (event, requestId: string, result: MobileRoomCreateResult) => {
    const pending = pendingRoomCreates.get(requestId)
    if (pending?.contents === event.sender) pending.finish(result)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.decideDecisionCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingDecisionDecides.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateDecisionDecideCommandResult(result, {
      decisionId: pending.decisionId,
      optionId: pending.optionId
    })
    pending.finish(validated ?? MOBILE_DECISION_DECIDE_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.exportTranscriptCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingTranscriptExports.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateTranscriptExportCommandResult(result, pending.format)
    pending.finish(validated ?? MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.surfacesCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingSurfaces.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateSurfacesCommandResult(result)
    rememberHarkAccountsFromSurfaces(validated)
    pending.finish(validated ?? MOBILE_SURFACES_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.executeIdeaCardCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingExecuteIdeaCards.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateExecuteIdeaCardCommandResult(result)
    pending.finish(validated ?? MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.surfaceFilePreviewCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingSurfaceFilePreviews.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateSurfaceFilePreviewCommandResult(result)
    pending.finish(validated ?? MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.harkCardActionCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingHarkCardActions.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateHarkCardActionCommandResult(result)
    pending.finish(validated ?? MOBILE_HARK_CARD_ACTION_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.harkPanelAppCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingHarkPanelApps.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateHarkPanelAppCommandResult(result)
    pending.finish(validated ?? MOBILE_HARK_PANEL_APP_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.museFeedActionCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingMuseFeedActions.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateMuseFeedActionCommandResult(result)
    pending.finish(validated ?? MOBILE_MUSE_FEED_ACTION_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.grokScheduleToggleCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingGrokScheduleToggles.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateGrokScheduleToggleCommandResult(result)
    pending.finish(validated ?? MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.dotGoalCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingDotGoals.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateDotGoalCommandResult(result)
    pending.finish(validated ?? MOBILE_DOT_GOAL_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.manageCommandResult, (event, requestId: string, result: unknown) => {
    if (typeof requestId !== 'string') return
    const pending = pendingManages.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateManageCommandResult(result, pending.command)
    pending.finish(validated ?? MOBILE_MANAGE_UNCONFIRMED)
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.getState, (event) => {
    rememberPrimaryRenderer(event?.sender)
    return ensureServer().getState()
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.start, async (event) => {
    rememberPrimaryRenderer(event?.sender)
    const next = await ensureServer().start()
    rememberEnabled(true)
    return next
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.stop, async (event) => {
    rememberPrimaryRenderer(event?.sender)
    rememberEnabled(false)
    return stopServer()
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.rotatePairing, () => ensureServer().rotatePairing())

  ipcMain.handle(MOBILE_SYNC_CHANNELS.setIncludeDirectCredentials, (_event, enabled: unknown) => {
    return ensureServer().setIncludeDirectCredentials(Boolean(enabled))
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.revokeDevice, (_event, deviceId: unknown) => {
    if (typeof deviceId !== 'string') throw new TypeError('deviceId must be a string')
    return ensureServer().revokeDevice(deviceId)
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.exportOfflineBundle, async (event) => {
    const srv = ensureServer()
    await requestRendererSnapshot(event.sender)
    const { bundleJson, transferKey, fingerprint } = srv.createOfflineEncryptedBundle()
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const defaultName = `BotArk-Sync-${fingerprint}.botark-sync`
    const result = win
      ? await dialog.showSaveDialog(win, {
          title: nativeDisplayCopy("导出加密同步包（可通过隔空投送发送到 iPhone）", "Export encrypted sync package (can AirDrop to iPhone)"),
          defaultPath: defaultName,
          filters: [{ name: 'BotArk Sync Bundle', extensions: ['botark-sync', 'json'] }]
        })
      : await dialog.showSaveDialog({
          title: nativeDisplayCopy("导出加密同步包（可通过隔空投送发送到 iPhone）", "Export encrypted sync package (can AirDrop to iPhone)"),
          defaultPath: defaultName,
          filters: [{ name: 'BotArk Sync Bundle', extensions: ['botark-sync', 'json'] }]
        })
    if (result.canceled || !result.filePath) {
      return { canceled: true as const }
    }
    writeFileSync(result.filePath, bundleJson, { encoding: 'utf8', mode: 0o600 })
    return {
      canceled: false as const,
      filePath: result.filePath,
      transferKey,
      fingerprint
    }
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushSnapshot, (event, snapshot: unknown) => {
    if (!snapshot || typeof snapshot !== 'object') return
    const { snapshotRequestId, publishSnapshot, syncEpoch, syncRevision, ...workspace } = snapshot as MobileWorkspaceSnapshotUpdate
    const sync = {
      epoch: typeof syncEpoch === 'string' ? syncEpoch : undefined,
      revision: typeof syncRevision === 'number' ? syncRevision : undefined
    }
    if (snapshotRequestId) {
      const pending = pendingSnapshots.get(event.sender)
      if (pending && pending.id !== snapshotRequestId) return
      if (pending || pendingSnapshots.size === 0) rememberPrimaryRenderer(event?.sender)
      ensureServer().updateSnapshot(workspace, pending ? Boolean(publishSnapshot) : true, sync)
      pending?.finish()
    } else {
      rememberPrimaryRenderer(event?.sender)
      ensureServer().updateSnapshot(workspace, true, sync)
    }
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushSnapshotPatch, (event, patch: unknown) => {
    if (!patch || typeof patch !== 'object') return
    rememberPrimaryRenderer(event?.sender)
    ensureServer().applySnapshotPatch(patch as MobileWorkspaceSnapshotPatch)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushEvent, (event, payload: unknown) => {
    rememberPrimaryRenderer(event?.sender)
    if (!syncServer || !payload || typeof payload !== 'object') return
    syncServer.broadcastLiveEvent(payload as MobileBridgeLiveEvent)
  })
}
