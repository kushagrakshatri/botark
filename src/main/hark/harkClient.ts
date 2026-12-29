/**
 * Hark Go REST + Real-time Sync (`/api/sync/conversation` SSE + `/api/sync/poll` fallback)
 * bound to an Electron session partition.
 *
 * Reverse-engineered from Hark.app (0.1.21) & frontend chunks `DD3Rh-3z.js`,
 * `j8yWSo31.js`, and `worker-Ce4znvdx.js`.
 * Never logs cookie values or tokens.
 */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { session as electronSession, type Cookie, type Session } from 'electron'
import { HARK_PREVIEW_MAX_BYTES, HARK_PREVIEW_TIMEOUT_MS, harkScreenshotReference } from '@shared/harkBrowserPreview'
import { harkProjectId } from '@shared/harkProjects'
import { hasRunningHarkTools } from '@shared/harkTools'
import { createMutex } from '@shared/proxyPool'
import { applyProxyToPartition } from '../muse/accountProxy'
import { guessMediaMimeFromName, inferMediaMime } from '../mediaMime'
import { SseParser } from '../sseParser'
import { partitionForAccount } from '../webContentsViewManager'
import { HarkWatchRegistry } from './watchRegistry'
import { harkTraceEnabled, traceHark } from './harkWatchTrace'

export const HARK_ORIGIN = 'https://app.hark.com'
export const HARK_API_BASE = `${HARK_ORIGIN}/api`
export const HARK_LOGIN_URL = `${HARK_ORIGIN}/login`
export const HARK_CLIENT_VERSION = '0.1.21'
const DEFAULT_HARK_CHROME_VERSION = '147.0.0.0'
const DEFAULT_HARK_ELECTRON_VERSION = '45.2.1'

export function buildHarkPlatformStrings(platform: NodeJS.Platform = process.platform): {
  osToken: string
  secChUaPlatform: '"Windows"' | '"macOS"' | '"Linux"'
} {
  if (platform === 'win32') {
    return { osToken: 'Windows NT 10.0; Win64; x64', secChUaPlatform: '"Windows"' }
  }
  if (platform === 'darwin') {
    return { osToken: 'Macintosh; Intel Mac OS X 10_15_7', secChUaPlatform: '"macOS"' }
  }
  return { osToken: 'X11; Linux x86_64', secChUaPlatform: '"Linux"' }
}

export function buildHarkUserAgent(
  opts: { platform?: NodeJS.Platform; chromeVersion?: string; electronVersion?: string } = {}
): string {
  const { osToken } = buildHarkPlatformStrings(opts.platform)
  const rawChrome = opts.chromeVersion ?? process.versions?.chrome
  const chromeVer =
    rawChrome && /^\d+(\.\d+)*$/.test(rawChrome) ? rawChrome : DEFAULT_HARK_CHROME_VERSION
  const rawElectron = opts.electronVersion ?? process.versions?.electron
  const electronVer =
    rawElectron && /^\d+(\.\d+)*$/.test(rawElectron) ? rawElectron : DEFAULT_HARK_ELECTRON_VERSION
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Hark/${HARK_CLIENT_VERSION} Chrome/${chromeVer} Electron/${electronVer} Safari/537.36`
}

export function buildHarkSecChUa(chromeVersion = process.versions?.chrome): string {
  const full =
    chromeVersion && /^\d+(\.\d+)*$/.test(chromeVersion)
      ? chromeVersion
      : DEFAULT_HARK_CHROME_VERSION
  const major = full.split('.')[0] || '147'
  return `"Chromium";v="${major}", "Not:A-Brand";v="24"`
}

export const HARK_USER_AGENT = buildHarkUserAgent()

export class HarkApiError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, bodyText: string) {
    let parsed: unknown = bodyText
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      /* keep text */
    }
    const message =
      typeof parsed === 'object' &&
      parsed &&
      typeof (parsed as { message?: unknown }).message === 'string'
        ? (parsed as { message: string }).message
        : typeof parsed === 'object' &&
            parsed &&
            typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Hark API error ${status}`
    super(message)
    this.name = 'HarkApiError'
    this.status = status
    this.body = parsed
  }
}

export type HarkSessionUser = {
  id?: string
  email?: string | null
  name?: string | null
  image?: string | null
}

export type HarkAuthSession = {
  user?: HarkSessionUser | null
  session?: { id?: string; token?: string; expiresAt?: string } | null
} | null

function localeHeader(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en'
  } catch {
    return 'en'
  }
}

export function timezoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function sessionForAccount(accountId: string): Session {
  return electronSession.fromPartition(partitionForAccount(accountId))
}

/**
 * Resolve the account's Electron session ONLY after enforcing per-account proxy
 * rules (fails closed with `ProxyConfigUnreadableError` + blackhole proxy if
 * `safeStorage` cannot decrypt a configured proxy).
 */
export async function preparedSessionForAccount(accountId: string): Promise<Session> {
  await applyProxyToPartition(accountId)
  return sessionForAccount(accountId)
}

export function buildHarkClientHeaders(
  extra?: Record<string, string>,
  opts: {
    platform?: NodeJS.Platform
    chromeVersion?: string
    electronVersion?: string
    locale?: string
    timezone?: string
  } = {}
): Record<string, string> {
  const { secChUaPlatform } = buildHarkPlatformStrings(opts.platform)
  return {
    Accept: 'application/json',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    Origin: HARK_ORIGIN,
    Referer: `${HARK_ORIGIN}/`,
    'User-Agent': buildHarkUserAgent({
      platform: opts.platform,
      chromeVersion: opts.chromeVersion,
      electronVersion: opts.electronVersion
    }),
    'X-Hark-Locale': opts.locale ?? localeHeader(),
    'X-Hark-Timezone': opts.timezone ?? timezoneName(),
    'X-Hark-Client-Version': HARK_CLIENT_VERSION,
    'Sec-Ch-Ua': buildHarkSecChUa(opts.chromeVersion),
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': secChUaPlatform,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    ...(extra ?? {})
  }
}

function harkClientHeaders(extra?: Record<string, string>): Record<string, string> {
  return buildHarkClientHeaders(extra)
}

const HARK_REQUEST_TIMEOUT_MS = 30_000

export class HarkRequestTimeout extends Error {
  constructor(readonly method: string, readonly pathname: string) {
    super(`Hark ${method} ${pathname} timed out`)
  }
}

async function harkFetch(
  ses: Session,
  path: string,
  init: {
    method?: string
    query?: Record<string, string | undefined>
    body?: unknown
    signal?: AbortSignal
    interactive?: boolean
  } = {}
): Promise<unknown> {
  const url = new URL(path.startsWith('http') ? path : `${HARK_API_BASE}${path}`)
  if (init.query) {
    for (const [key, value] of Object.entries(init.query)) {
      if (value != null && value !== '') url.searchParams.set(key, value)
    }
  }

  const headers = harkClientHeaders(
    init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined
  )
  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET')
  const maxAttempts = method === 'GET' ? (init.interactive ? 2 : 3) : 1
  let lastErr: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      await delay(350 * attempt, undefined, { signal: init.signal })
    }
    init.signal?.throwIfAborted()
    // Every attempt gets its own deadline; a stalled request used to leave
    // the bubble on "Sending" and the account `pending` until restart.
    const deadline = AbortSignal.timeout(init.interactive ? 12_000 : HARK_REQUEST_TIMEOUT_MS)
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
    try {
      const response = await ses.fetch(url.toString(), {
        method,
        credentials: 'include',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        // API JSON must always be fresh: never let Chromium's HTTP cache
        // answer a re-fetch (e.g. `GET /conversations` for the project list).
        cache: 'no-store',
        signal
      })

      const text = await response.text()
      if (!response.ok) {
        const err = new HarkApiError(response.status, text || response.statusText)
        if (
          (response.status === 429 ||
            response.status === 502 ||
            response.status === 503 ||
            response.status === 504) &&
          attempt + 1 < maxAttempts
        ) {
          lastErr = err
          continue
        }
        throw err
      }
      if (!text) return null
      try {
        return JSON.parse(text) as unknown
      } catch {
        return text
      }
    } catch (err) {
      lastErr = err
      if (init.signal?.aborted || err instanceof HarkApiError) throw err
      // A write that timed out may already have landed: don't send it twice.
      if (deadline.aborted && method !== 'GET') throw new HarkRequestTimeout(method, url.pathname)
      if (attempt + 1 >= maxAttempts) throw err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Hark request failed')
}

export async function callHarkApi(
  accountId: string,
  opts: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
    path: string
    query?: Record<string, string | undefined>
    body?: unknown
  }
): Promise<unknown> {
  const cleanPath = opts.path.startsWith('/') ? opts.path : `/${opts.path}`
  const ses = await preparedSessionForAccount(accountId)
  return harkFetch(ses, cleanPath, {
    method: opts.method,
    query: opts.query,
    body: opts.body
  })
}

export async function getAuthSession(accountId: string): Promise<HarkAuthSession> {
  const ses = await preparedSessionForAccount(accountId)
  const data = await harkFetch(ses, '/auth/get-session', { interactive: true })
  if (data == null) return null
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Hark returned an invalid session response')
  }
  const rec = data as Record<string, unknown>
  if (rec['user'] || rec['session']) {
    return data as HarkAuthSession
  }
  if (rec['data'] && typeof rec['data'] === 'object') {
    const inner = rec['data'] as Record<string, unknown>
    if (inner['user'] || inner['session']) {
      return inner as unknown as HarkAuthSession
    }
  }
  return data as HarkAuthSession
}

export function extractHandle(session: HarkAuthSession): {
  handle?: string
  displayName?: string
  userId?: string
} {
  const user = session && typeof session === 'object' ? session.user : null
  if (!user || typeof user !== 'object') return {}
  const email = typeof user.email === 'string' ? user.email : undefined
  const name = typeof user.name === 'string' ? user.name : undefined
  const userId = typeof user.id === 'string' ? user.id : undefined
  return { handle: email ?? name, displayName: name ?? email, userId }
}

/** Cookie names that indicate a signed-in Hark better-auth session. */
export function looksLikeSessionCookie(name: string): boolean {
  if (name === '__Secure-hark.state' || name === '__Secure-hark.region_flow') return false
  if (name.startsWith('__Secure-hark.')) return true
  if (/^(?:(?:__Secure|__Host)-)?better-auth\.session/i.test(name)) return true
  if (/hark.*session/i.test(name) && !/state|region/i.test(name)) return true
  return false
}

export async function listSessionCookieNames(accountId: string): Promise<string[]> {
  const ses = sessionForAccount(accountId)
  const cookies = await ses.cookies.get({})
  const names = new Set<string>()
  for (const c of cookies) {
    if (looksLikeSessionCookie(c.name)) names.add(c.name)
  }
  return [...names]
}

/**
 * Import Hark session cookies from a standard Cookie header string,
 * JSON cookie array, or raw `__Secure-hark.session_token` value.
 */
export async function importHarkCredentials(
  accountId: string, rawInput: string, verify: () => Promise<HarkAuthSession>
): Promise<HarkAuthSession> {
  const trimmed = rawInput.trim().replace(/^Cookie:\s*/i, '')
  if (!trimmed) return null
  const ses = await preparedSessionForAccount(accountId)
  const exp = Math.floor(Date.now() / 1000) + 86400 * 30
  const pairs: Array<{ name: string; value: string; domain?: string; path?: string }> = []

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const list = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.name === 'string' && typeof rec.value === 'string') {
          pairs.push({
            name: rec.name,
            value: rec.value,
            domain: typeof rec.domain === 'string' ? rec.domain : 'app.hark.com',
            path: typeof rec.path === 'string' ? rec.path : '/'
          })
        } else if (typeof rec.token === 'string' && rec.token.trim()) {
          pairs.push({ name: '__Secure-hark.session_token', value: rec.token.trim() })
          pairs.push({ name: '__Secure-better-auth.session_token', value: rec.token.trim() })
        }
      }
    } catch {
      /* fall through to key=value parsing */
    }
  }

  if (pairs.length === 0) {
    if (trimmed.includes('=')) {
      for (const segment of trimmed.split(/[;\n]+/)) {
        const idx = segment.indexOf('=')
        if (idx <= 0) continue
        const name = segment.slice(0, idx).trim()
        const value = segment.slice(idx + 1).trim()
        if (name && value) pairs.push({ name, value })
      }
    } else {
      pairs.push({ name: '__Secure-hark.session_token', value: trimmed })
      pairs.push({ name: '__Secure-better-auth.session_token', value: trimmed })
    }
  }

  if (pairs.length === 0) return null
  const harkCookies = async () => (await ses.cookies.get({})).filter((c) => isHarkCookieDomain(c.domain))
  const before = await harkCookies()
  let verified: HarkAuthSession = null
  try {
    // Verify the staged credentials independently of any previously signed-in session.
    for (const cookie of before) {
      if (looksLikeSessionCookie(cookie.name)) await setHarkCookie(ses, cookie, 1)
    }
    let staged = false
    for (const c of pairs) {
      const domain = c.domain || 'app.hark.com'
      if (!isHarkCookieDomain(domain)) continue
      try {
        await setHarkCookie(ses, {
          ...c, domain, hostOnly: c.name.startsWith('__Host-'),
          path: c.path?.startsWith('/') ? c.path : '/',
          secure: true, httpOnly: true, sameSite: 'lax', expirationDate: exp
        })
        staged = true
      } catch {
        /* Other entries in a browser export may still be usable. */
      }
    }
    if (staged) verified = await verify()
    return verified
  } finally {
    if (!verified) {
      const after = await harkCookies()
      const original = new Map(before.map((cookie) => [harkCookieKey(cookie), cookie]))
      const current = new Map(after.map((cookie) => [harkCookieKey(cookie), cookie]))
      for (const [key, cookie] of current) {
        if (!original.has(key)) await setHarkCookie(ses, cookie, 1)
      }
      for (const [key, cookie] of original) {
        if (JSON.stringify(cookie) !== JSON.stringify(current.get(key))) await setHarkCookie(ses, cookie)
      }
    }
    await ses.cookies.flushStore().catch(() => undefined)
  }
}

function isHarkCookieDomain(domain?: string): boolean {
  return /^(?:[\w-]+\.)*hark\.com$/i.test(domain?.replace(/^\./, '') ?? '')
}

function harkCookieKey(cookie: Cookie): string {
  return JSON.stringify([cookie.domain, cookie.path, cookie.name])
}

function setHarkCookie(ses: Session, cookie: Cookie, expirationDate = cookie.expirationDate): Promise<void> {
  const host = cookie.domain?.replace(/^\./, '') || 'app.hark.com'
  const path = cookie.path || '/'
  const url = new URL(`https://${host}`)
  url.pathname = path
  return ses.cookies.set({
    url: url.href, path, name: cookie.name, value: cookie.value,
    domain: cookie.hostOnly ? undefined : cookie.domain,
    secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, expirationDate
  })
}

const credentialLocks = new Map<string, { run: ReturnType<typeof createMutex>; pending: number }>()

export function withHarkCredentials<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  let lock = credentialLocks.get(accountId)
  if (!lock) credentialLocks.set(accountId, (lock = { run: createMutex(), pending: 0 }))
  lock.pending++
  return lock.run(async () => {
    try { return await fn() }
    finally { if (--lock.pending === 0) credentialLocks.delete(accountId) }
  })
}

export async function clearHarkAccount(accountId: string): Promise<void> {
  cancelHarkWatch(accountId)
  const ses = sessionForAccount(accountId)
  await ses
    .clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
    })
    .catch(() => undefined)
  await ses.cookies.flushStore().catch(() => undefined)
}

/**
 * Fetch the full conversation transcript via `/api/sync/poll?first=1`
 * (since `/conversations/main` only returns `{ conversationId }` metadata).
 */
export async function pollHarkConversation(
  ses: Session,
  conversationId: string,
  manager: string,
  options: { first: boolean; cursor?: string; floor?: string; signal?: AbortSignal }
): Promise<{ frames?: string[]; cursor?: string; floor?: string } | null> {
  return await harkFetch(ses, '/sync/poll', {
    method: 'GET',
    query: {
      conversationId, manager, v: '2', mode: 'in_tab', dial: 'initial',
      first: options.first ? '1' : undefined,
      cursor: options.cursor, floor: options.floor
    },
    signal: options.signal
  }) as { frames?: string[]; cursor?: string; floor?: string } | null
}

export async function fetchConversationSnapshotSummary(
  accountId: string,
  conversationId: string,
  signal?: AbortSignal
): Promise<HarkConversationSnapshotSummary> {
  const ses = await preparedSessionForAccount(accountId)
  const managerId = randomUUID()
  const syncState = new HarkConversationSyncState()
  const pollRes = await pollHarkConversation(ses, conversationId, managerId, { first: true, signal })
  if (pollRes && Array.isArray(pollRes.frames)) {
    for (const frame of pollRes.frames) {
      syncState.applyFrame(frame)
    }
  }
  return {
    conversationId,
    messages: syncState.orderedMessages(),
    panels: syncState.extractPanels(),
    asks: syncState.extractAsks(),
    artifacts: syncState.extractArtifacts(),
    activeActivity: syncState.activeActivity,
    narration: syncState.narration
  }
}

export async function fetchConversationSnapshotMessages(
  accountId: string,
  conversationId: string
): Promise<HarkChatMessage[]> {
  const snap = await fetchConversationSnapshotSummary(accountId, conversationId)
  return snap.messages
}

export async function getProfile(accountId: string, interactive = false): Promise<unknown> {
  return harkFetch(await preparedSessionForAccount(accountId), '/profile', { interactive })
}

export async function listConversations(accountId: string): Promise<unknown> {
  return harkFetch(await preparedSessionForAccount(accountId), '/conversations')
}

export async function getMainConversation(
  accountId: string,
  timezone = timezoneName(),
  signal?: AbortSignal
): Promise<unknown> {
  return harkFetch(await preparedSessionForAccount(accountId), '/conversations/main', {
    query: { timezone },
    signal
  })
}

export async function getConversationStatuses(accountId: string): Promise<unknown> {
  return harkFetch(await preparedSessionForAccount(accountId), '/conversations/status')
}

export interface HarkUploadedAttachment {
  attachment_id: string
  name: string
  media_type: string
  size: number
  path: string
  s3_key: string
  kind: 'file'
  text?: string
}

/**
 * 3-step file upload from `DD3Rh-3z.js`:
 * 1. `POST /api/files/upload/${conversationId}/presign` `{ filename, content_type, size }`
 * 2. `PUT <upload_url>` raw bytes
 * 3. `POST /api/files/${conversationId}/${attachment_id}/finalize` `{ s3_key, path }`
 */
export async function uploadHarkAttachment(
  accountId: string,
  conversationId: string,
  file: { name: string; mimeType: string; dataBase64: string }
): Promise<HarkUploadedAttachment> {
  const ses = await preparedSessionForAccount(accountId)
  const bytes = Buffer.from(file.dataBase64, 'base64')
  const contentType = file.mimeType || 'application/octet-stream'

  const presign = (await harkFetch(ses, `/files/upload/${encodeURIComponent(conversationId)}/presign`, {
    method: 'POST',
    body: {
      filename: file.name,
      content_type: contentType,
      size: bytes.byteLength
    }
  })) as Record<string, unknown>

  const uploadUrl = String(presign?.['upload_url'] ?? '')
  const attachmentId = String(presign?.['attachment_id'] ?? '')
  const s3Key = String(presign?.['s3_key'] ?? '')
  const path = String(presign?.['path'] ?? file.name)
  if (!uploadUrl || !attachmentId || !s3Key) {
    throw new Error('Hark presign returned incomplete metadata')
  }

  const putRes = await ses.fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': String(presign?.['content_type'] ?? contentType) },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(HARK_REQUEST_TIMEOUT_MS)
  })
  if (!putRes.ok) {
    throw new Error(`Hark S3 upload failed (${putRes.status})`)
  }

  const finalized = (await harkFetch(
    ses,
    `/files/${encodeURIComponent(conversationId)}/${encodeURIComponent(attachmentId)}/finalize`,
    {
      method: 'POST',
      body: { s3_key: s3Key, path }
    }
  )) as Record<string, unknown>

  const finalPath = String(finalized?.['path'] ?? path)
  return {
    attachment_id: String(finalized?.['attachment_id'] ?? attachmentId),
    name: String(finalized?.['name'] ?? file.name),
    media_type: String(finalized?.['media_type'] ?? contentType),
    size: Number(finalized?.['size'] ?? bytes.byteLength),
    path: finalPath,
    s3_key: String(finalized?.['s3_key'] ?? s3Key),
    kind: 'file',
    text: `Path: ${finalPath}`
  }
}

function extractPresignedUrl(presigned: unknown, key: string): string {
  if (!presigned || typeof presigned !== 'object') return ''
  const rec = presigned as Record<string, unknown>
  for (const direct of ['url', 'download_url', 'downloadUrl', 'signedUrl', 'signed_url']) {
    if (typeof rec[direct] === 'string' && /^https?:\/\//i.test(rec[direct] as string)) {
      return rec[direct] as string
    }
  }
  const container = (rec['urls'] ?? rec['data'] ?? rec) as unknown
  if (Array.isArray(container)) {
    const first = container.find((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
    if (typeof first === 'string') return first
  } else if (container && typeof container === 'object') {
    const map = container as Record<string, unknown>
    if (typeof map[key] === 'string' && /^https?:\/\//i.test(map[key] as string)) {
      return map[key] as string
    }
    const firstVal = Object.values(map).find((v) => typeof v === 'string' && /^https?:\/\//i.test(v))
    if (typeof firstVal === 'string') return firstVal
  }
  return ''
}

export async function downloadHarkArtifact(
  accountId: string,
  opts: { url?: string; fileId?: string; name?: string; signal?: AbortSignal; preview?: boolean }
): Promise<{
  dataBase64: string
  mimeType: string
  filename: string
  text?: string
}> {
  const timeout = opts.preview ? AbortSignal.timeout(HARK_PREVIEW_TIMEOUT_MS) : undefined
  const signal = timeout && opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout ?? opts.signal
  const ses = await preparedSessionForAccount(accountId)
  signal?.throwIfAborted()
  const preview = opts.preview ? harkScreenshotReference(opts.fileId, opts.url) : undefined
  const fileId = preview ? preview.screenshotKey : opts.fileId
  const reference = (preview ? preview.screenshotUrl : opts.url)?.trim() || fileId?.replace(/^(harkatt|harkfile):\/\//i, '').trim() || ''
  let targetUrl = reference.startsWith('/') ? new URL(reference, HARK_ORIGIN).toString() : reference
  if (!/^https?:\/\//i.test(targetUrl)) targetUrl = ''

  if (!targetUrl && fileId) {
    const key = fileId.replace(/^(harkatt|harkfile):\/\//i, '').trim()
    if (!/^https?:\/\//i.test(key)) {
      for (const endpoint of ['/images/presign', '/files/presign']) {
        if (targetUrl) break
        try {
          const presigned = await harkFetch(ses, endpoint, {
            method: 'POST',
            body: { keys: [key] },
            signal
          })
          const resolved = extractPresignedUrl(presigned, key)
          if (resolved) targetUrl = resolved
        } catch {
          signal?.throwIfAborted()
        }
      }
      if (!targetUrl) {
        try {
          const presigned = await harkFetch(ses, '/files/download', {
            method: 'GET',
            query: { key },
            signal
          })
          const resolved = extractPresignedUrl(presigned, key)
          if (resolved) targetUrl = resolved
        } catch {
          signal?.throwIfAborted()
        }
      }
    }
  }

  if (!targetUrl) {
    throw new Error('Hark artifact URL or S3 key could not be resolved')
  }

  const res = signal ? await ses.fetch(targetUrl, { signal }) : await ses.fetch(targetUrl)
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Hark artifact download failed (${res.status})`)
  }
  const buf = opts.preview ? await readHarkPreview(res, signal!) : Buffer.from(await res.arrayBuffer())
  const filename = opts.name || targetUrl.split('?')[0]?.split('/').pop() || 'artifact'
  const contentType = inferMediaMime({
    headerMime: res.headers.get('content-type') ?? undefined,
    nameOrPath: filename,
    bytes: buf
  })
  const isText = /^(text\/|application\/(json|javascript|xml|x-yaml|csv|sql))/i.test(contentType) ||
    /\.(md|markdown|txt|json|csv|html|htm|py|ts|tsx|js|sh|yaml|yml|sql)$/i.test(filename)
  if (opts.preview && (!buf.length || !contentType.startsWith('image/'))) throw new Error('Hark screenshot unavailable')

  return {
    dataBase64: buf.toString('base64'),
    mimeType: contentType,
    filename,
    ...(isText ? { text: buf.toString('utf8') } : {})
  }
}

async function readHarkPreview(response: Response, signal: AbortSignal): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (Number(response.headers.get('content-length')) > HARK_PREVIEW_MAX_BYTES) {
      throw new Error('Hark screenshot exceeds 8 MiB')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return Buffer.concat(chunks, size)
      size += value.byteLength
      if (size > HARK_PREVIEW_MAX_BYTES) throw new Error('Hark screenshot exceeds 8 MiB')
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * Exact `wl.messages.sendMessage.mutate` payload from `DD3Rh-3z.js` (@97725):
 * `POST /api/messages/send?cid=<conversationId>`
 * `{ timezone, conversationId, message, idempotencyKey, responseMessageId, attachments? }`
 */
const activeHarkSends = new Set<{ accountId: string; conversationId: string }>()

export async function sendMessage(
  accountId: string,
  conversationId: string,
  text: string,
  timezone = timezoneName(),
  attachments?: HarkUploadedAttachment[]
): Promise<{
  result: unknown
  idempotencyKey: string
  responseMessageId: string
  /** Our user message id, as Hark reports it. */
  userMessageId?: string
  /** Hark routed the message into a job that was already running; the reply will not use responseMessageId. */
  redirected?: boolean
}> {
  const sendRecord = { accountId, conversationId }
  activeHarkSends.add(sendRecord)
  try {
    const ses = await preparedSessionForAccount(accountId)
    const idempotencyKey = randomUUID()
    const responseMessageId = randomUUID()
    const body: Record<string, unknown> = {
      timezone,
      conversationId,
      message: text,
      idempotencyKey,
      responseMessageId,
      ...(attachments && attachments.length > 0 ? { attachments } : {})
    }
    const result = await harkFetch(ses, '/messages/send', {
      method: 'POST',
      query: { cid: conversationId },
      body
    })
    if (harkTraceEnabled()) {
      const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
      const shape: Record<string, string> = {}
      for (const [k, v] of Object.entries(r)) {
        if (typeof v === 'string') shape[k] = v.length > 12 ? v.slice(0, 8) : v
        else if (v && typeof v === 'object') shape[k] = Array.isArray(v) ? `arr${v.length}` : `obj:${Object.keys(v).slice(0, 12).join(',')}`
        else shape[k] = String(v)
      }
      traceHark({ ev: 'hark_send_result', response: responseMessageId.slice(0, 8), shape })
    }
    const sendResult = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const userMessageId = typeof sendResult['messageId'] === 'string' && sendResult['messageId'] ? sendResult['messageId'] : undefined
    return {
      result,
      idempotencyKey,
      responseMessageId,
      ...(userMessageId ? { userMessageId } : {}),
      ...(sendResult['redirected'] === true ? { redirected: true } : {})
    }
  } finally {
    activeHarkSends.delete(sendRecord)
  }
}

export type HarkChatMessage = {
  id: string
  role: string
  content: string
  isStreaming?: boolean
  jobStatus?: string
  error?: string
  thought?: string
  narration?: string
  createdAt?: string | number | null
  /** The user message this assistant message answers (Hark sync field). */
  triggeredByMessageId?: string
  /** True when Hark explicitly marks a bubble as awaiting user input (`inputNeeded` / `input_needed`). */
  inputNeeded?: boolean
  toolCalls?: Array<{
    dispatchId: string
    name: string
    status: string
    url?: string
    screenshotKey?: string
    screenshotUrl?: string
    command?: string
    result?: string
  }>
  actions?: Array<{
    kind: string
    connector?: string
    label: string
    scopes?: string
  }>
  artifacts?: Array<{
    name?: string
    path: string
    s3Key?: string
    downloadUrl?: string
    mimeType?: string
    sizeBytes?: number
  }>
}

export interface HarkActivityPanel {
  dispatchId: string
  kind: string
  status: string
  title?: string
  url?: string
  liveViewUrl?: string
  screenshotKey?: string
  screenshotUrl?: string
  command?: string
}

export interface HarkPendingAsk {
  id: string
  dispatchId?: string
  requestId?: string
  displayHint?: string
  prompt?: string
  domain?: string
  status: string
  raw: Record<string, unknown>
}

export interface HarkConversationSnapshotSummary {
  conversationId: string
  messages: HarkChatMessage[]
  panels: HarkActivityPanel[]
  asks: HarkPendingAsk[]
  artifacts: Array<{
    name: string
    path: string
    s3Key?: string
    downloadUrl?: string
    mimeType?: string
    sizeBytes?: number
  }>
  activeActivity?: string | null
  narration?: string | null
}

/**
 * Real-time conversation state reducer (`worker-Ce4znvdx.js`).
 * Consumes `snapshot` and `patches` (`entry_add` / `message_add`, `message_update`,
 * `tool_add`, `tool_update`, `narration_update`, `active_activity_set`).
 */
export class HarkConversationSyncState {
  readonly messages = new Map<string, HarkChatMessage>()
  readonly asks = new Map<string, Record<string, unknown>>()
  readonly order: string[] = []
  private readonly panelsByWindow = new Map<string, Map<string | symbol, Record<string, unknown>>>()
  private readonly presentationsByMessage = new Map<string, string>()
  historyRevision = 0
  activeActivity: string | null = null
  narration: string | null = null

  private setMessageFromRaw(id: string, raw: Record<string, unknown>): void {
    const presMarkdown = extractPresentationMarkdownFromRaw(raw)
    if (presMarkdown) this.presentationsByMessage.set(id, presMarkdown)
    else this.presentationsByMessage.delete(id)
    this.messages.set(id, normalizeSyncMessage(id, raw))
  }

  private setWindowPanels(id: string, raw: unknown): void {
    const panels = new Map<string | symbol, Record<string, unknown>>()
    for (const panel of Array.isArray(raw) ? raw : []) {
      if (!panel || typeof panel !== 'object') continue
      panels.set(panel.dispatchId ? String(panel.dispatchId) : Symbol(), panel)
    }
    this.panelsByWindow.set(id, panels)
  }

  applyFrame(rawFrame: string): boolean {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawFrame) as Record<string, unknown>
    } catch {
      return false
    }
    if (!parsed || typeof parsed !== 'object') return false
    const type = parsed['type']
    if (type !== 'snapshot' && type !== 'patches') return false

    if (type === 'snapshot') {
      const data = (parsed['data'] ?? {}) as Record<string, unknown>
      this.messages.clear()
      this.presentationsByMessage.clear()
      this.panelsByWindow.clear()
      this.asks.clear()
      this.order.length = 0
      this.activeActivity = typeof data['activeActivity'] === 'string' ? data['activeActivity'] : null
      this.narration = typeof data['narration'] === 'string' ? data['narration'] : null

      if (data['windows'] && typeof data['windows'] === 'object') {
        for (const [wid, wval] of Object.entries(data['windows'] as Record<string, unknown>)) {
          if (wval && typeof wval === 'object') {
            this.setWindowPanels(wid, (wval as Record<string, unknown>)['panels'])
          }
        }
      }
      if (data['asks'] && typeof data['asks'] === 'object') {
        for (const [aid, aval] of Object.entries(data['asks'] as Record<string, unknown>)) {
          if (aval && typeof aval === 'object') {
            this.asks.set(aid, aval as Record<string, unknown>)
          }
        }
      }

      if (parsed['shape'] === 'records' && data['messages'] && typeof data['messages'] === 'object' && !Array.isArray(data['messages'])) {
        const msgMap = data['messages'] as Record<string, Record<string, unknown>>
        const log = Array.isArray(data['log']) ? (data['log'] as Array<Record<string, unknown>>) : []
        for (const entry of log) {
          const id = String(entry['id'] ?? '')
          if (!id) continue
          const m = msgMap[id]
          if (m) {
            this.setMessageFromRaw(id, m)
            this.order.push(id)
          }
        }
        for (const [id, m] of Object.entries(msgMap)) {
          if (!this.messages.has(id)) {
            this.setMessageFromRaw(id, m)
            this.order.push(id)
          }
        }
      } else {
        for (const [id, raw] of extractRawMessageEntries(data)) {
          this.setMessageFromRaw(id, raw)
          this.order.push(id)
        }
      }
      this.historyRevision++
      return true
    }

    // type === 'patches'
    const patches = Array.isArray(parsed['data']) ? (parsed['data'] as Array<Record<string, unknown>>) : []
    let changed = false
    let activityChanged = false
    for (const p of patches) {
      const op = String(p['op'] ?? '')
      if (op === 'entry_add' || op === 'message_add') {
        const entryKind = String(p['entry'] ?? 'message')
        const id = String(p['id'] ?? p['messageId'] ?? '')
        const val = (p['value'] ?? {}) as Record<string, unknown>
        if (!id) continue
        if (entryKind === 'window') {
          this.setWindowPanels(id, val['panels'])
          changed = true
          continue
        }
        if (entryKind === 'ask') {
          this.asks.set(id, val)
          changed = true
          continue
        }
        this.setMessageFromRaw(id, val)
        if (!this.order.includes(id)) this.order.push(id)
        changed = true
      } else if (op === 'window_update') {
        const id = String(p['id'] ?? '')
        const fields = (p['fields'] ?? {}) as Record<string, unknown>
        if (id && ('panels' in fields || !this.panelsByWindow.has(id))) {
          this.setWindowPanels(id, fields['panels'])
          changed = true
        }
      } else if (op === 'ask_update') {
        const id = String(p['id'] ?? '')
        const fields = (p['fields'] ?? {}) as Record<string, unknown>
        const prev = this.asks.get(id) ?? {}
        if (id) {
          this.asks.set(id, { ...prev, ...fields })
          changed = true
        }
      } else if (op === 'panel_add' || op === 'panel_update') {
        const id = String(p['id'] ?? p['messageId'] ?? '')
        const panels = this.panelsByWindow.get(id)
        if (panels) {
          if (op === 'panel_add' && p['value'] && typeof p['value'] === 'object') {
            const panel = p['value'] as Record<string, unknown>
            panels.set(panel['dispatchId'] ? String(panel['dispatchId']) : Symbol(), panel)
            changed = true
          } else if (op === 'panel_update') {
            const did = String(p['dispatchId'] ?? '')
            const fields = (p['fields'] ?? {}) as Record<string, unknown>
            const panel = panels.get(did)
            if (panel) {
              panels.set(did, { ...panel, ...fields })
              changed = true
            }
          }
        }
      } else if (op === 'message_update') {
        const id = String(p['id'] ?? p['messageId'] ?? '')
        const fields = (p['fields'] ?? {}) as Record<string, unknown>
        const existing = this.messages.get(id)
        if (existing) {
          const patched = normalizeSyncMessage(id, fields)
          const incomingText =
            (typeof fields['content'] === 'string' && fields['content']) ||
            (typeof fields['text'] === 'string' && fields['text']) ||
            ''
          const hasPresField =
            'presentation' in fields || 'presentations' in fields || 'draft' in fields
          const incomingPres = hasPresField ? extractPresentationMarkdownFromRaw(fields) : ''
          const prevPres = this.presentationsByMessage.get(id) ?? ''
          const clearedPres =
            hasPresField &&
            !incomingPres &&
            (fields['presentation'] === null || fields['presentations'] === null)
          if (incomingPres) {
            this.presentationsByMessage.set(id, incomingPres)
          } else if (clearedPres) {
            this.presentationsByMessage.delete(id)
          }
          const effectivePres = incomingPres || (clearedPres ? '' : prevPres)
          let nextContent: string | undefined
          if (incomingText || incomingPres) {
            let baseText = incomingText || existing.content
            if (
              !incomingText &&
              prevPres &&
              incomingPres &&
              incomingPres !== prevPres &&
              baseText.endsWith(prevPres)
            ) {
              baseText = baseText.slice(0, baseText.length - prevPres.length).trimEnd()
            }
            nextContent = combineHarkContent(baseText, effectivePres)
          }
          const terminalJob = harkJobOutcome(fields['jobStatus'])
          const nextStreaming =
            typeof fields['isStreaming'] === 'boolean'
              ? fields['isStreaming']
              : terminalJob
                ? false
                : existing.isStreaming
          const nextInputNeeded =
            typeof fields['inputNeeded'] === 'boolean'
              ? fields['inputNeeded']
              : typeof fields['input_needed'] === 'boolean'
                ? fields['input_needed']
                : undefined
          const updated: HarkChatMessage = {
            ...existing,
            ...(nextContent !== undefined && (nextContent || !existing.content)
              ? { content: nextContent }
              : {}),
            ...(nextStreaming !== undefined ? { isStreaming: nextStreaming } : {}),
            ...(nextInputNeeded !== undefined ? { inputNeeded: nextInputNeeded } : {}),
            ...(typeof fields['error'] === 'string' ? { error: fields['error'] } : {}),
            ...(typeof fields['thought'] === 'string' ? { thought: fields['thought'] } : {}),
            ...(typeof fields['narration'] === 'string' ? { narration: fields['narration'] } : {}),
            ...(patched.actions?.length ? { actions: patched.actions } : {}),
            ...(patched.artifacts?.length
              ? {
                  artifacts: [
                    ...(existing.artifacts ?? []),
                    ...patched.artifacts.filter(
                      (a) => !(existing.artifacts ?? []).some((e) => (e.s3Key || e.path) === (a.s3Key || a.path))
                    )
                  ]
                }
              : {}),
            ...(patched.toolCalls?.length ? { toolCalls: patched.toolCalls } : {})
          }
          if ('jobStatus' in fields) {
            const nextJobStatus = fields['jobStatus']
            if (nextJobStatus === null || nextJobStatus === '') {
              delete updated.jobStatus
            } else if (typeof nextJobStatus === 'string') {
              updated.jobStatus = nextJobStatus
            }
          }
          if (nextStreaming === false) {
            delete updated.thought
            delete updated.narration
          }
          this.messages.set(id, updated)
          if (Object.keys(fields).some((key) => key !== 'narration' && key !== 'thought')) changed = true
          else activityChanged = true
        } else if (id) {
          this.setMessageFromRaw(id, fields)
          if (!this.order.includes(id)) this.order.push(id)
          changed = true
        }
      } else if (op === 'tool_add') {
        const id = String(p['id'] ?? p['messageId'] ?? '')
        const val = (p['value'] ?? {}) as Record<string, unknown>
        const existing = this.messages.get(id)
        if (existing) {
          const dispatchId = String(val['dispatchId'] ?? val['dispatch_id'] ?? '')
          const name = String(val['toolName'] ?? val['tool_name'] ?? val['type'] ?? 'tool')
          const status = String(val['status'] ?? 'running')
          const input = (val['input'] ?? {}) as Record<string, unknown>
          const progressMeta = ((val['progress'] as Record<string, unknown> | undefined)?.['metadata'] ?? {}) as Record<string, unknown>
          const prevTools = existing.toolCalls ?? []
          const extraArts = extractHarkArtifactsFromRaw(val)
          const nextArts = mergeHarkArtifacts(existing.artifacts, extraArts)
          if (dispatchId && !prevTools.some((t) => t.dispatchId === dispatchId)) {
            this.messages.set(id, {
              ...existing,
              ...(nextArts ? { artifacts: nextArts } : {}),
              toolCalls: [
                ...prevTools,
                {
                  dispatchId,
                  name,
                  status,
                  url: String(input['url'] ?? progressMeta['url'] ?? '') || undefined,
                  screenshotKey: String(val['screenshotKey'] ?? progressMeta['screenshot_key'] ?? '') || undefined,
                  screenshotUrl: String(val['screenshotUrl'] ?? progressMeta['screenshot_url'] ?? '') || undefined,
                  command: String(input['command'] ?? progressMeta['command'] ?? '') || undefined
                }
              ]
            })
            changed = true
          } else if (nextArts && nextArts !== existing.artifacts) {
            this.messages.set(id, { ...existing, artifacts: nextArts })
            changed = true
          }
        }
      } else if (op === 'tool_update') {
        const id = String(p['id'] ?? p['messageId'] ?? '')
        const dispatchId = String(p['dispatchId'] ?? '')
        const fields = (p['fields'] ?? {}) as Record<string, unknown>
        const existing = this.messages.get(id)
        if (existing) {
          const extraArts = extractHarkArtifactsFromRaw(fields)
          const nextArts = mergeHarkArtifacts(existing.artifacts, extraArts)
          const hasToolMatch = Boolean(existing.toolCalls?.some((tc) => tc.dispatchId === dispatchId))
          if (hasToolMatch || (nextArts && nextArts !== existing.artifacts)) {
            this.messages.set(id, {
              ...existing,
              ...(nextArts ? { artifacts: nextArts } : {}),
              ...(existing.toolCalls
                ? {
                    toolCalls: existing.toolCalls.map((tc) =>
                      tc.dispatchId === dispatchId
                        ? {
                            ...tc,
                            status: String(fields['status'] ?? tc.status),
                            screenshotKey: String(fields['screenshotKey'] ?? tc.screenshotKey ?? '') || undefined,
                            screenshotUrl: String(fields['screenshotUrl'] ?? tc.screenshotUrl ?? '') || undefined
                          }
                        : tc
                    )
                  }
                : {})
            })
            changed = true
          }
        }
      } else if (op === 'narration_update') {
        this.narration = typeof p['value'] === 'string' ? p['value'] : null
        activityChanged = true
      } else if (op === 'active_activity_set') {
        const v = p['value']
        this.activeActivity =
          typeof v === 'string'
            ? v
            : v && typeof v === 'object'
              ? String((v as Record<string, unknown>)['label'] ?? (v as Record<string, unknown>)['type'] ?? '')
              : null
        activityChanged = true
      }
    }
    if (changed) this.historyRevision++
    return changed || activityChanged
  }

  orderedMessages(): HarkChatMessage[] {
    return this.order.map((id) => this.messages.get(id)!).filter(Boolean)
  }

  extractPanels(): HarkActivityPanel[] {
    const out = new Map<string, HarkActivityPanel>()
    const pushPanel = (raw: Record<string, unknown>) => {
      const dispatchId = String(raw['dispatchId'] ?? raw['id'] ?? `panel_${out.size}`)
      if (out.has(dispatchId)) return
      const screenshot = (raw['screenshot'] ?? {}) as Record<string, unknown>
      out.set(dispatchId, {
        dispatchId,
        kind: String(raw['kind'] ?? raw['type'] ?? 'browser'),
        status: String(raw['status'] ?? 'active'),
        title: String(raw['title'] ?? raw['label'] ?? raw['objective'] ?? '') || undefined,
        url: String(raw['url'] ?? '') || undefined,
        liveViewUrl: String(raw['liveViewUrl'] ?? '') || undefined,
        screenshotKey: String(screenshot['key'] ?? raw['screenshotKey'] ?? '') || undefined,
        screenshotUrl: String(screenshot['downloadUrl'] ?? raw['screenshotUrl'] ?? raw['previewUrl'] ?? '') || undefined,
        command: String(raw['command'] ?? '') || undefined
      })
    }
    for (const panels of this.panelsByWindow.values()) {
      for (const panel of panels.values()) pushPanel(panel)
    }
    for (const m of this.messages.values()) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.screenshotKey || tc.screenshotUrl || tc.url || tc.command || /browser|computer|shell|coding/i.test(tc.name)) {
          const panel = out.get(tc.dispatchId)
          if (panel) {
            if (!panel.screenshotKey && !panel.screenshotUrl) {
              panel.screenshotKey = tc.screenshotKey
              panel.screenshotUrl = tc.screenshotUrl
            }
            continue
          }
          out.set(tc.dispatchId, {
            dispatchId: tc.dispatchId,
            kind: tc.name,
            status: tc.status,
            url: tc.url,
            screenshotKey: tc.screenshotKey,
            screenshotUrl: tc.screenshotUrl,
            command: tc.command
          })
        }
      }
    }
    return [...out.values()]
  }

  extractAsks(): HarkPendingAsk[] {
    const out: HarkPendingAsk[] = []
    for (const [id, raw] of this.asks.entries()) {
      const req = (raw['request'] ?? raw['userInputRequest'] ?? raw) as Record<string, unknown>
      const status = String(raw['status'] ?? 'pending')
      out.push({
        id,
        dispatchId: String(raw['dispatchId'] ?? '') || undefined,
        requestId: String(req['requestId'] ?? id) || undefined,
        displayHint: String(req['displayHint'] ?? '') || undefined,
        prompt: String(req['prompt'] ?? req['title'] ?? req['message'] ?? '') || undefined,
        domain: String(req['domain'] ?? '') || undefined,
        status,
        raw
      })
    }
    return out
  }

  extractArtifacts(): HarkConversationSnapshotSummary['artifacts'] {
    const out: HarkConversationSnapshotSummary['artifacts'] = []
    const seen = new Set<string>()
    for (const m of this.messages.values()) {
      for (const a of m.artifacts ?? []) {
        const key = a.s3Key || a.path
        if (!key || seen.has(key)) continue
        seen.add(key)
        out.push({
          name: a.name || a.path.split('/').pop() || a.path,
          path: a.path,
          s3Key: a.s3Key,
          downloadUrl: a.downloadUrl,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes
        })
      }
    }
    return out
  }
}

const MEDIA_PRESENTATION_KIND_RE =
  /^(image|images|image_stack|gallery|video|videos|audio|media|file|files|artifact|artifacts)$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function extractLinesFromArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const lines: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed) lines.push(trimmed)
    } else if (isRecord(item)) {
      const line = firstNonEmptyString(
        item['body'],
        item['text'],
        item['content'],
        item['markdown'],
        item['message']
      )
      if (line) lines.push(line)
    }
  }
  return lines
}

function extractPresentationBody(obj: Record<string, unknown>, includeSource = false): string {
  const textBody = firstNonEmptyString(
    obj['body'],
    obj['text'],
    obj['content'],
    obj['markdown'],
    obj['message'],
    ...(includeSource ? [obj['source']] : [])
  )
  if (textBody) return textBody
  const lines = extractLinesFromArray(obj['messages'] ?? obj['lines'])
  if (lines.length > 0) return lines.join('\n')
  return ''
}

function formatDraftHeader(primary: Record<string, unknown>, fallback?: Record<string, unknown>): string {
  const title = firstNonEmptyString(
    primary['title'],
    primary['label'],
    fallback?.['title'],
    fallback?.['label']
  )
  const recipient = firstNonEmptyString(
    primary['recipient'],
    primary['to'],
    fallback?.['recipient'],
    fallback?.['to']
  )
  const subject = firstNonEmptyString(primary['subject'], fallback?.['subject'])

  const lines: string[] = []
  if (title) {
    if (recipient && !title.toLowerCase().includes(recipient.toLowerCase())) {
      lines.push(`**${title}** (To: ${recipient})`)
    } else {
      lines.push(`**${title}**`)
    }
  } else if (recipient) {
    lines.push(`**To: ${recipient}**`)
  }
  if (subject) {
    if (lines.length === 0) lines.push(`**${subject}**`)
    else if (!lines[0]!.toLowerCase().includes(subject.toLowerCase())) lines.push(`Subject: ${subject}`)
  }
  return lines.join('\n')
}

export function combineHarkContent(baseText: string, presMarkdown: string): string {
  const pres = presMarkdown.trim()
  if (!pres) return baseText
  if (!baseText.trim()) return pres
  if (baseText.includes(pres)) return baseText
  return `${baseText.trimEnd()}\n\n${pres}`
}

export function formatPresentationMarkdown(presRaw: unknown): string {
  if (Array.isArray(presRaw)) {
    return presRaw
      .map((item) => formatPresentationMarkdown(item))
      .filter((chunk) => chunk.trim().length > 0)
      .join('\n\n')
  }
  if (!isRecord(presRaw)) return ''
  const pres = presRaw
  const kindRaw = typeof pres['kind'] === 'string' ? pres['kind'].trim() : ''
  const kind = kindRaw.toLowerCase()

  if (kind && MEDIA_PRESENTATION_KIND_RE.test(kind)) {
    return ''
  }

  if (kind === 'summary') {
    const s = isRecord(pres['summary']) ? pres['summary'] : pres
    const title = firstNonEmptyString(s['title'], pres['title'])
    const md =
      firstNonEmptyString(s['markdown'], s['body'], s['text'], s['content']) ||
      extractPresentationBody(s)
    if (!md) return ''
    return title ? `### ${title}\n\n${md}` : md
  }

  if (kind === 'document' || kind === 'markdown' || kind === 'article' || kind === 'report') {
    const d = isRecord(pres[kindRaw])
      ? (pres[kindRaw] as Record<string, unknown>)
      : isRecord(pres[kind])
        ? (pres[kind] as Record<string, unknown>)
        : isRecord(pres['document'])
          ? (pres['document'] as Record<string, unknown>)
          : pres
    const title = firstNonEmptyString(d['title'], pres['title'])
    const md =
      firstNonEmptyString(d['markdown'], d['content'], d['body'], d['text']) ||
      extractPresentationBody(d)
    if (!md) return ''
    return title ? `# ${title}\n\n${md}` : md
  }

  if (kind === 'code') {
    const c = isRecord(pres['code']) ? pres['code'] : pres
    const lang = typeof c['language'] === 'string' ? c['language'].trim() : ''
    const src =
      typeof c['source'] === 'string'
        ? c['source']
        : typeof c['code'] === 'string'
          ? c['code']
          : typeof c['body'] === 'string'
            ? c['body']
            : ''
    return src ? `\`\`\`${lang}\n${src}\n\`\`\`` : ''
  }

  if (
    kind === 'text_template' ||
    kind === 'draft' ||
    kind === 'message' ||
    kind === 'message_draft' ||
    kind === 'whatsapp' ||
    kind === 'email' ||
    kind === 'sms' ||
    kind === 'reply' ||
    kind === 'copyable'
  ) {
    const nested = isRecord(pres[kindRaw])
      ? (pres[kindRaw] as Record<string, unknown>)
      : isRecord(pres[kind])
        ? (pres[kind] as Record<string, unknown>)
        : isRecord(pres['text_template'])
          ? (pres['text_template'] as Record<string, unknown>)
          : isRecord(pres['draft'])
            ? (pres['draft'] as Record<string, unknown>)
            : pres
    const header = formatDraftHeader(nested, pres)
    const body = extractPresentationBody(nested)
    if (!body) return ''
    return header ? `${header}\n\n${body}` : body
  }

  if (kind === 'links') {
    const rawLinks = Array.isArray(pres['links'])
      ? pres['links']
      : isRecord(pres['links']) && Array.isArray(pres['links']['items'])
        ? (pres['links']['items'] as unknown[])
        : Array.isArray(pres['items'])
          ? pres['items']
          : []
    const lines: string[] = []
    for (const item of rawLinks) {
      if (!isRecord(item)) continue
      const url = typeof item['url'] === 'string' ? item['url'].trim() : ''
      if (!url) continue
      const label = firstNonEmptyString(item['title'], item['label']) || url
      lines.push(`- [${label}](${url})`)
    }
    return lines.join('\n')
  }

  if (kind === 'table') {
    const tbl = isRecord(pres['table']) ? pres['table'] : pres
    const cols = Array.isArray(tbl['columns']) ? (tbl['columns'] as unknown[]).map((c) => String(c ?? '')) : []
    const rows = Array.isArray(tbl['rows']) ? (tbl['rows'] as unknown[][]) : []
    if (cols.length > 0) {
      const title = firstNonEmptyString(tbl['title'], pres['title'])
      const header = `| ${cols.join(' | ')} |`
      const sep = `| ${cols.map(() => '---').join(' | ')} |`
      const body = rows
        .map((r) => `| ${(Array.isArray(r) ? r : []).map((cell) => String(cell ?? '').replace(/\|/g, '\\|')).join(' | ')} |`)
        .join('\n')
      return `${title ? `### ${title}\n\n` : ''}${header}\n${sep}${body ? `\n${body}` : ''}`
    }
  }

  if (kind === 'cards' || kind === 'list' || kind === 'items' || kind === 'multi' || kind === 'sections') {
    const nested = pres[kindRaw] ?? pres[kind]
    const nestedObj = isRecord(nested) ? nested : undefined
    const rawItems = Array.isArray(nested)
      ? nested
      : Array.isArray(nestedObj?.['items'])
        ? (nestedObj['items'] as unknown[])
        : Array.isArray(nestedObj?.[kind])
          ? (nestedObj[kind] as unknown[])
          : Array.isArray(pres['items'])
            ? (pres['items'] as unknown[])
            : Array.isArray(pres['presentations'])
              ? (pres['presentations'] as unknown[])
              : Array.isArray(pres['cards'])
                ? (pres['cards'] as unknown[])
                : Array.isArray(pres['sections'])
                  ? (pres['sections'] as unknown[])
                  : []
    const containerTitle = firstNonEmptyString(nestedObj?.['title'], pres['title'])
    const formattedItems: string[] = []
    for (const item of rawItems) {
      if (typeof item === 'string') {
        const s = item.trim()
        if (s) formattedItems.push(`- ${s}`)
        continue
      }
      if (!isRecord(item)) continue
      if (typeof item['kind'] === 'string' && item['kind'].trim()) {
        const sub = formatPresentationMarkdown(item)
        if (sub) formattedItems.push(sub)
        continue
      }
      const itemTitle = firstNonEmptyString(item['title'], item['heading'], item['label'], item['name'])
      const itemBody = extractPresentationBody(item)
      const itemUrl = typeof item['url'] === 'string' ? item['url'].trim() : ''
      if (itemTitle && itemBody) {
        formattedItems.push(`**${itemTitle}**\n${itemBody}`)
      } else if (itemTitle && itemUrl) {
        formattedItems.push(`- [${itemTitle}](${itemUrl})`)
      } else if (itemBody) {
        formattedItems.push(itemBody)
      } else if (itemTitle) {
        formattedItems.push(`- ${itemTitle}`)
      }
    }
    if (formattedItems.length === 0) return ''
    const allSingleBullets = formattedItems.every((s) => s.startsWith('- ') && !s.includes('\n'))
    const joined = formattedItems.join(allSingleBullets ? '\n' : '\n\n')
    return containerTitle ? `### ${containerTitle}\n\n${joined}` : joined
  }

  // Safe generic fallback for any other non-media presentation object
  const nestedByKind = kindRaw ? pres[kindRaw] ?? pres[kind] : undefined
  if (Array.isArray(nestedByKind)) {
    const fromArray = formatPresentationMarkdown(nestedByKind)
    if (fromArray) return fromArray
  }
  const target = isRecord(nestedByKind) ? nestedByKind : pres
  const fallbackBody =
    extractPresentationBody(target, true) ||
    (target !== pres ? extractPresentationBody(pres, true) : '') ||
    (typeof nestedByKind === 'string' && nestedByKind.trim() ? nestedByKind.trim() : '')
  if (!fallbackBody) return ''
  const fallbackHeader = formatDraftHeader(target, pres)
  return fallbackHeader ? `${fallbackHeader}\n\n${fallbackBody}` : fallbackBody
}

function extractPresentationMarkdownFromRaw(raw: Record<string, unknown>): string {
  let out = ''
  for (const key of ['presentation', 'presentations', 'draft'] as const) {
    const candidate = raw[key]
    if (candidate === undefined || candidate === null) continue
    const formatted =
      key === 'draft' && typeof candidate === 'string'
        ? candidate.trim()
        : formatPresentationMarkdown(candidate)
    if (formatted) out = combineHarkContent(out, formatted)
  }
  return out
}

type HarkArtifactItem = NonNullable<HarkChatMessage['artifacts']>[number]

function mergeHarkArtifacts(
  existing: HarkArtifactItem[] | undefined,
  incoming: HarkArtifactItem[]
): HarkArtifactItem[] | undefined {
  if (incoming.length === 0) return existing
  const out = [...(existing ?? [])]
  const seen = new Set(out.map((a) => a.s3Key || a.downloadUrl || a.path))
  let changed = false
  for (const item of incoming) {
    const key = item.s3Key || item.downloadUrl || item.path
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(item)
    changed = true
  }
  return changed ? out : existing
}

function extractHarkArtifactsFromRaw(raw: Record<string, unknown>): HarkArtifactItem[] {
  const out: HarkArtifactItem[] = []
  const seen = new Set<string>()
  const push = (item: HarkArtifactItem) => {
    const key = item.s3Key || item.downloadUrl || item.path
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(item)
  }

  const pushEntry = (entry: unknown, defaultKindMime?: string) => {
    if (!entry) return
    if (typeof entry === 'string') {
      const s = entry.trim()
      if (!s) return
      const isHttp = /^https?:\/\//i.test(s)
      const name = s.split(/[?#]/, 1)[0]?.split('/').pop() || s
      push({
        name,
        path: s,
        s3Key: isHttp ? undefined : s,
        downloadUrl: isHttp ? s : undefined,
        mimeType: guessMediaMimeFromName(name) || defaultKindMime
      })
      return
    }
    if (typeof entry !== 'object' || Array.isArray(entry)) return
    const o = entry as Record<string, unknown>
    const s3Key =
      (typeof o['s3Key'] === 'string' && o['s3Key']) ||
      (typeof o['s3_key'] === 'string' && o['s3_key']) ||
      (typeof o['key'] === 'string' && o['key']) ||
      (typeof o['imageKey'] === 'string' && o['imageKey']) ||
      (typeof o['videoKey'] === 'string' && o['videoKey']) ||
      undefined
    const downloadUrl =
      (typeof o['downloadUrl'] === 'string' && o['downloadUrl']) ||
      (typeof o['download_url'] === 'string' && o['download_url']) ||
      (typeof o['previewUrl'] === 'string' && o['previewUrl']) ||
      (typeof o['preview_url'] === 'string' && o['preview_url']) ||
      (typeof o['imageUrl'] === 'string' && o['imageUrl']) ||
      (typeof o['image_url'] === 'string' && o['image_url']) ||
      (typeof o['videoUrl'] === 'string' && o['videoUrl']) ||
      (typeof o['video_url'] === 'string' && o['video_url']) ||
      (typeof o['mediaUrl'] === 'string' && o['mediaUrl']) ||
      (typeof o['media_url'] === 'string' && o['media_url']) ||
      (typeof o['url'] === 'string' && /^https?:\/\//i.test(o['url']) ? o['url'] : undefined) ||
      undefined
    const rawPath =
      (typeof o['path'] === 'string' && o['path']) ||
      (typeof o['filePath'] === 'string' && o['filePath']) ||
      (typeof o['file_path'] === 'string' && o['file_path']) ||
      (typeof o['name'] === 'string' && o['name']) ||
      downloadUrl ||
      s3Key ||
      ''
    if (!rawPath && !s3Key && !downloadUrl) return
    const name =
      (typeof o['name'] === 'string' && o['name']) ||
      (typeof o['filename'] === 'string' && o['filename']) ||
      (typeof o['title'] === 'string' && o['title']) ||
      rawPath.split(/[?#]/, 1)[0]?.split('/').pop() ||
      'artifact'
    const rawMime =
      (typeof o['mediaType'] === 'string' && o['mediaType']) ||
      (typeof o['media_type'] === 'string' && o['media_type']) ||
      (typeof o['mimeType'] === 'string' && o['mimeType']) ||
      (typeof o['mime_type'] === 'string' && o['mime_type']) ||
      (typeof o['contentType'] === 'string' && o['contentType']) ||
      (typeof o['content_type'] === 'string' && o['content_type']) ||
      undefined
    const mimeType = rawMime || guessMediaMimeFromName(name || rawPath) || defaultKindMime
    const sizeBytes =
      typeof o['size'] === 'number'
        ? o['size']
        : typeof o['sizeBytes'] === 'number'
          ? o['sizeBytes']
          : typeof o['size_bytes'] === 'number'
            ? o['size_bytes']
            : undefined
    push({
      name,
      path: rawPath || s3Key || downloadUrl!,
      s3Key,
      downloadUrl,
      mimeType,
      sizeBytes
    })
  }

  const listKeys: Array<[string, string | undefined]> = [
    ['artifactKeys', undefined],
    ['artifact_keys', undefined],
    ['artifacts', undefined],
    ['attachments', undefined],
    ['files', undefined],
    ['media', undefined],
    ['imageStack', 'image/png'],
    ['image_stack', 'image/png'],
    ['images', 'image/png'],
    ['videos', 'video/mp4']
  ]
  for (const [k, defMime] of listKeys) {
    const val = raw[k]
    if (Array.isArray(val)) {
      for (const item of val) pushEntry(item, defMime)
    } else if (val && typeof val === 'object') {
      const objVal = val as Record<string, unknown>
      if (Array.isArray(objVal['items'])) {
        for (const item of objVal['items']) pushEntry(item, defMime)
      } else if (Array.isArray(objVal['images'])) {
        for (const item of objVal['images']) pushEntry(item, 'image/png')
      } else {
        pushEntry(objVal, defMime)
      }
    }
  }

  // Presentation media payloads (image / gallery / image_stack / video / audio / file / artifact)
  const pres = raw['presentation']
  if (pres && typeof pres === 'object' && !Array.isArray(pres)) {
    const p = pres as Record<string, unknown>
    const kind = String(p['kind'] ?? '').toLowerCase()
    const isMediaKind = /^(image|images|image_stack|gallery|video|audio|media|file|artifact)$/i.test(kind)
    const nested = p[kind] ?? (isMediaKind ? p : undefined)
    if (nested && typeof nested === 'object') {
      const defMime =
        kind.includes('image') || kind === 'gallery'
          ? 'image/png'
          : kind === 'video'
            ? 'video/mp4'
            : kind === 'audio'
              ? 'audio/mpeg'
              : undefined
      if (Array.isArray(nested)) {
        for (const item of nested) pushEntry(item, defMime)
      } else {
        const no = nested as Record<string, unknown>
        for (const sub of ['items', 'images', 'videos', 'files', 'media', 'artifacts']) {
          if (Array.isArray(no[sub])) {
            for (const item of no[sub] as unknown[]) {
              pushEntry(item, sub === 'videos' ? 'video/mp4' : sub === 'images' ? 'image/png' : defMime)
            }
          }
        }
        pushEntry(no, defMime)
      }
    }
  }

  return out
}

const tracedMsgShapes = new Set<string>()
/** Trace only: raw sync message shape (keys, short id-like scalars; never content). */
function traceHarkMessageShape(id: string, raw: Record<string, unknown>): void {
  if (!harkTraceEnabled()) return
  const keys = Object.keys(raw).sort()
  const sig = id + '|' + keys.join(',')
  if (tracedMsgShapes.has(sig)) return
  if (tracedMsgShapes.size > 2000) tracedMsgShapes.clear()
  tracedMsgShapes.add(sig)
  const ids: Record<string, string> = {}
  for (const k of keys) {
    const v = raw[k]
    if (k === 'content' || k === 'text' || k === 'message') continue
    if (typeof v === 'string' && v.length <= 64) ids[k] = v.length > 12 ? v.slice(0, 8) : v
    else if (typeof v === 'number' || typeof v === 'boolean') ids[k] = String(v)
  }
  traceHark({ ev: 'hark_msg_shape', id: id.slice(0, 8), keys, ids })
}

function normalizeSyncMessage(id: string, raw: Record<string, unknown>): HarkChatMessage {
  traceHarkMessageShape(id, raw)
  const rawContent =
    (typeof raw['content'] === 'string' && raw['content']) ||
    (typeof raw['text'] === 'string' && raw['text']) ||
    (typeof raw['message'] === 'string' && raw['message']) ||
    ''
  const presMarkdown = extractPresentationMarkdownFromRaw(raw)
  const content = combineHarkContent(rawContent, presMarkdown)

  const actionsRaw = Array.isArray(raw['actions']) ? (raw['actions'] as Record<string, unknown>[]) : []
  const actions = actionsRaw
    .map((a) => ({
      kind: String(a['kind'] ?? ''),
      connector: typeof a['connector'] === 'string' ? a['connector'] : undefined,
      label: String(a['label'] ?? a['connector'] ?? 'Connect'),
      scopes: typeof a['scopes'] === 'string' ? a['scopes'] : undefined
    }))
    .filter((a) => a.kind)

  const toolCallsRaw = Array.isArray(raw['toolCalls']) ? (raw['toolCalls'] as Record<string, unknown>[]) : []
  const toolCalls: NonNullable<HarkChatMessage['toolCalls']> = []
  let artifacts: HarkArtifactItem[] = []

  for (const tc of toolCallsRaw) {
    if (!tc || typeof tc !== 'object') continue
    const dispatchId = String(tc['dispatchId'] ?? tc['dispatch_id'] ?? '')
    const name = String(tc['toolName'] ?? tc['tool_name'] ?? tc['type'] ?? 'tool')
    const status = String(tc['status'] ?? 'completed')
    const input = (tc['input'] ?? {}) as Record<string, unknown>
    const progressMeta = ((tc['progress'] as Record<string, unknown> | undefined)?.['metadata'] ?? {}) as Record<
      string,
      unknown
    >
    toolCalls.push({
      dispatchId: dispatchId || `tc_${toolCalls.length}`,
      name,
      status,
      url: String(input['url'] ?? progressMeta['url'] ?? '') || undefined,
      screenshotKey: String(tc['screenshotKey'] ?? progressMeta['screenshot_key'] ?? '') || undefined,
      screenshotUrl: String(tc['screenshotUrl'] ?? progressMeta['screenshot_url'] ?? '') || undefined,
      command: String(input['command'] ?? progressMeta['command'] ?? '') || undefined,
      result: typeof tc['result'] === 'string' ? tc['result'].slice(0, 500) : undefined
    })

    artifacts = mergeHarkArtifacts(artifacts, extractHarkArtifactsFromRaw(tc)) ?? artifacts
  }

  // Message-level attachments, imageStack, images, videos, files, artifacts, presentation media
  artifacts = mergeHarkArtifacts(artifacts, extractHarkArtifactsFromRaw(raw)) ?? artifacts

  const aawRaw = Array.isArray(raw['agentActivityWindow']) ? (raw['agentActivityWindow'] as Record<string, unknown>[]) : []
  for (const p of aawRaw) {
    if (!p || typeof p !== 'object') continue
    const screenshot = (p['screenshot'] ?? {}) as Record<string, unknown>
    toolCalls.push({
      dispatchId: String(p['dispatchId'] ?? `aaw_${toolCalls.length}`),
      name: String(p['kind'] ?? 'browser'),
      status: String(p['status'] ?? 'completed'),
      url: typeof p['url'] === 'string' ? p['url'] : typeof p['liveViewUrl'] === 'string' ? p['liveViewUrl'] : undefined,
      screenshotKey: typeof screenshot['key'] === 'string' ? screenshot['key'] : undefined,
      screenshotUrl: typeof screenshot['downloadUrl'] === 'string' ? screenshot['downloadUrl'] : undefined,
      command: typeof p['command'] === 'string' ? p['command'] : undefined
    })
  }

  const jobStatus = typeof raw['jobStatus'] === 'string' ? raw['jobStatus'] : undefined
  const errorText = typeof raw['error'] === 'string' ? raw['error'] : undefined
  const inputNeeded =
    raw['inputNeeded'] === true || raw['input_needed'] === true
      ? true
      : raw['inputNeeded'] === false || raw['input_needed'] === false
        ? false
        : undefined

  return {
    id,
    role: String(raw['role'] ?? raw['author'] ?? 'assistant'),
    content: content || (errorText ? `⚠️ ${errorText}` : ''),
    isStreaming: typeof raw['isStreaming'] === 'boolean' ? raw['isStreaming'] : undefined,
    ...(jobStatus ? { jobStatus } : {}),
    ...(errorText ? { error: errorText } : {}),
    ...(inputNeeded !== undefined ? { inputNeeded } : {}),
    thought: typeof raw['thought'] === 'string' ? raw['thought'] : undefined,
    narration: typeof raw['narration'] === 'string' ? raw['narration'] : undefined,
    ...(typeof raw['triggeredByMessageId'] === 'string' && raw['triggeredByMessageId']
      ? { triggeredByMessageId: raw['triggeredByMessageId'] }
      : {}),
    createdAt: (raw['timestamp'] ?? raw['createdAt'] ?? raw['created_at'] ?? raw['createdAtMs'] ?? null) as
      | string
      | number
      | null,
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(actions.length ? { actions } : {}),
    ...(artifacts.length ? { artifacts } : {})
  }
}

type HarkReplyOutcome = 'completed' | 'cancelled' | 'failed' | 'timed-out'

function harkJobOutcome(status: unknown): Exclude<HarkReplyOutcome, 'timed-out'> | undefined {
  if (typeof status !== 'string') return undefined
  if (/^(completed|succeeded)$/i.test(status)) return 'completed'
  if (/^(cancelled|canceled|interrupted)$/i.test(status)) return 'cancelled'
  if (/^(failed|error|errored|cost_capped)$/i.test(status)) return 'failed'
  return undefined
}

function hasHarkReplyPayload(msg: HarkChatMessage): boolean {
  return Boolean(
    msg.content.trim() ||
    msg.actions?.length ||
    msg.artifacts?.length ||
    msg.toolCalls?.length
  )
}

function isHarkMessageRunning(msg: HarkChatMessage): boolean {
  return Boolean(
    msg.isStreaming === true ||
    (msg.jobStatus && !harkJobOutcome(msg.jobStatus)) ||
    hasRunningHarkTools(msg.toolCalls)
  )
}

function harkReplyOutcome(msg: HarkChatMessage): ReturnType<typeof harkJobOutcome> {
  const jobOutcome = msg.jobStatus ? harkJobOutcome(msg.jobStatus) : undefined
  if (jobOutcome === 'cancelled' || jobOutcome === 'failed') return jobOutcome
  // Never treat a message as completed while any tool call on it is still running/pending.
  if (hasRunningHarkTools(msg.toolCalls)) return undefined
  if (msg.jobStatus) return jobOutcome
  if (msg.isStreaming === true) return undefined
  if (msg.error) return 'failed'
  if (
    Boolean(msg.content.trim()) ||
    Boolean(msg.actions?.length) ||
    Boolean(msg.artifacts?.length)
  ) return 'completed'
  return undefined
}

/** True only for Hark's structured terminal signal: a terminal-success jobStatus and not streaming. */
function isHarkTerminalCompleted(msg: HarkChatMessage): boolean {
  return harkJobOutcome(msg.jobStatus) === 'completed' && msg.isStreaming !== true
}

/**
 * Quiet window applied to tool-using Hark turns that reached a terminal-looking state
 * without a final assistant message (or without a terminal jobStatus). Mirrors
 * `DEFAULT_ADAPTER_SETTLE_WINDOW_MS`: any structural progress in the turn re-arms it.
 */
export const HARK_TOOL_TURN_SETTLE_MS = 8_000
/**
 * Longer quiet window for a tool-using turn that has no assistant text after its last tool yet.
 * Hark often thinks silently for several seconds between a tool finishing and the final answer
 * starting to stream, so an 8 s window would emit an empty completion (seen in the Dec 27 smoke test).
 */
export const HARK_TOOL_TURN_NO_TEXT_SETTLE_MS = 45_000

const HARK_STREAM_IDLE_MS = 15_000

export async function readHarkStream(
  ses: Session, conversationId: string, manager: string, dial: string, signal: AbortSignal,
  onFrame: (data: string) => void,
  idleMs = HARK_STREAM_IDLE_MS,
  keepAliveOnHeartbeat = false
): Promise<void> {
  const idle = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const resetIdle = () => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), idleMs)
  }
  const streamSignal = AbortSignal.any([signal, idle.signal])
  const url = new URL(HARK_API_BASE + '/sync/conversation')
  url.search = new URLSearchParams({ conversationId, manager, dial, v: '2', mode: 'in_tab', ids: '1', beat: '5' }).toString()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const cancel = () => { void reader?.cancel().catch(() => undefined) }
  streamSignal.addEventListener('abort', cancel, { once: true })
  resetIdle()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  try {
    streamSignal.throwIfAborted()
    const response = await ses.fetch(url.toString(), { credentials: 'include', signal: streamSignal, headers: harkClientHeaders({
      Accept: 'text/event-stream', 'Cache-Control': 'no-cache'
    }) })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new HarkApiError(response.status, text || response.statusText)
    }
    reader = response.body?.getReader()
    if (!reader || !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('Hark project stream unavailable')
    }
    while (!streamSignal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      if (keepAliveOnHeartbeat) resetIdle()
      for (const frame of parser.frames(decoder.decode(value, { stream: true }))) {
        if (frame.event === 'message' && frame.data) {
          resetIdle()
          onFrame(frame.data)
        }
      }
    }
    streamSignal.throwIfAborted()
  } finally {
    clearTimeout(timer)
    streamSignal.removeEventListener('abort', cancel)
    await reader?.cancel().catch(() => undefined)
    reader?.releaseLock()
  }
}

const activeHarkWatches = new HarkWatchRegistry()

export function isHarkMemberBusy(accountId: string, sessionId?: string): boolean {
  if (activeHarkWatches.hasActiveReply(accountId, sessionId)) return true
  for (const send of activeHarkSends) {
    if (send.accountId !== accountId) continue
    if (sessionId && send.conversationId && send.conversationId !== sessionId) continue
    return true
  }
  return false
}

export function registerHarkViewStop(accountId: string, stop: () => void): () => void {
  const token = activeHarkWatches.add(accountId, stop, undefined, undefined, 'view')
  return () => activeHarkWatches.remove(accountId, token)
}

/** Stop reply watches on pause or sign-out. */
export function cancelHarkWatch(accountId: string, conversationId?: string): void {
  if (conversationId) activeHarkWatches.cancelConversation(accountId, conversationId)
  else activeHarkWatches.cancelAll(accountId)
}

/**
 * Stream `/api/sync/conversation` SSE (or fallback `/api/sync/poll`) until the
 * assistant reply for `responseMessageId` (or any new assistant message) completes!
 */
export async function watchHarkConversationSync(
  accountId: string,
  conversationId: string,
  opts: {
    responseMessageId?: string
    /**
     * Follow the assistant messages whose triggeredByMessageId is this user message instead of a
     * response id (a send Hark redirected into an already running job answers with send bubbles).
     */
    triggeredByMessageId?: string
    /**
     * Re-watch of a turn after an earlier watch timed out: `responseMessageId` is the message that
     * watch was following (the continuation chain), not necessarily the send's response. A fresh
     * snapshot drops jobStatus from settled messages, so this target reading empty and not running
     * means it settled with nothing of its own.
     */
    resumed?: boolean
    /** The send's own response message: replies are never taken from messages before it. */
    turnStartMessageId?: string
    afterMessageIds?: Set<string>
    timeoutMs?: number
    idleTimeoutMs?: number
    resyncAfterIdlePolls?: number
    /** Settle window for tool-using turns without terminal signal + final text (default 8 s). */
    settleWindowMs?: number
    /** Settle window for tool-using turns with no assistant text after the last tool (default 45 s). */
    noTextSettleWindowMs?: number
    signal?: AbortSignal
    onUpdate?: (msg: HarkChatMessage, state: HarkConversationSyncState, done: boolean) => void
  } = {}
): Promise<{ outcome: HarkReplyOutcome; reply: HarkChatMessage | null; error?: string; target?: string }> {
  const managerId = randomUUID()
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), opts.timeoutMs ?? 90_000)
  const ac = new AbortController()
  const signal = AbortSignal.any([ac.signal, timeout.signal, ...(opts.signal ? [opts.signal] : [])])
  const syncState = new HarkConversationSyncState()
  const hasAfterIds = opts.afterMessageIds !== undefined
  const afterIds = new Set(opts.afterMessageIds ?? [])
  const resyncAfterIdlePolls = Math.max(1, opts.resyncAfterIdlePolls ?? 5)
  let targetId = opts.responseMessageId
  let lastText = ''
  let usingPoll = false
  const result: { outcome?: HarkReplyOutcome; reply: HarkChatMessage | null; error?: string } = { reply: null }

  const watchToken = activeHarkWatches.add(accountId, () => ac.abort(), targetId, conversationId)
  traceHark({ ev: 'watch_start', watch: watchToken, conversationId, target: targetId ?? null, hasAfterIds })
  let lastTraceSig = ''

  // --- Tool-turn completion gate -------------------------------------------------------
  // A Hark turn that used tools is NOT complete when its last tool reaches `completed`:
  // tool completion is not terminal. It completes only on the structured terminal signal
  // (terminal jobStatus, !isStreaming) AND a final assistant message with text. When the
  // terminal signal arrives without that output, wait a settle window (re-armed by any
  // structural progress in the turn) instead of emitting an empty completion.
  const settleWindowMs = Math.max(0, opts.settleWindowMs ?? HARK_TOOL_TURN_SETTLE_MS)
  const noTextSettleWindowMs = Math.max(settleWindowMs, opts.noTextSettleWindowMs ?? HARK_TOOL_TURN_NO_TEXT_SETTLE_MS)
  let turnUsedTools = false
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let settleSignature: string | undefined
  let settleExpiredSignature: string | undefined
  const clearSettle = (): void => {
    clearTimeout(settleTimer)
    settleTimer = undefined
    settleSignature = undefined
    settleExpiredSignature = undefined
  }
  const ASSISTANT_ROLES = new Set(['assistant', 'bot', 'hark'])
  const isAssistantRole = (m: HarkChatMessage): boolean => ASSISTANT_ROLES.has(String(m.role).toLowerCase())
  /** False for messages before the send's own response (older turns), when that response is known. */
  const inTurn = (id: string): boolean => {
    if (!opts.turnStartMessageId) return true
    const floorIdx = syncState.order.indexOf(opts.turnStartMessageId)
    return floorIdx < 0 || syncState.order.indexOf(id) >= floorIdx
  }
  const resumeTargetId = opts.resumed ? opts.responseMessageId : undefined
  const currentTurnMessages = (): HarkChatMessage[] => {
    const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
    let startIdx = syncState.order.length
    if (hasAfterIds) {
      let lastAfterIdx = -1
      for (let i = 0; i < syncState.order.length; i++) {
        if (opts.afterMessageIds?.has(syncState.order[i]!)) lastAfterIdx = i
      }
      startIdx = lastAfterIdx + 1
    } else if (targetId !== undefined) {
      const idx = syncState.order.indexOf(targetId)
      if (idx >= 0) startIdx = idx
    }
    const out: HarkChatMessage[] = []
    for (let i = startIdx; i < syncState.order.length; i++) {
      const id = syncState.order[i]!
      if (opts.afterMessageIds?.has(id) || claimed.has(id)) continue
      const msg = syncState.messages.get(id)
      if (msg && isAssistantRole(msg)) out.push(msg)
    }
    return out
  }
  const turnProgressSignature = (turn: HarkChatMessage[]): string =>
    JSON.stringify([
      turn.map((m) => [
        m.id,
        m.content.length,
        m.jobStatus ?? null,
        m.isStreaming ?? null,
        m.inputNeeded ?? null,
        m.error ?? null,
        m.toolCalls?.map((t) => [t.dispatchId, t.status]) ?? null,
        m.artifacts?.length ?? 0,
        m.actions?.length ?? 0
      ]),
      syncState.narration,
      syncState.activeActivity
    ])
  const publishIntermediateBubbles = (fromId: string, toId: string, includeFrom = false): void => {
    const fromIdx = syncState.order.indexOf(fromId)
    const toIdx = syncState.order.indexOf(toId)
    if (fromIdx < 0 || toIdx <= fromIdx) return
    const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
    const start = includeFrom ? fromIdx : fromIdx + 1
    for (let i = start; i < toIdx; i++) {
      const id = syncState.order[i]!
      const bubble = syncState.messages.get(id)
      if (!bubble || afterIds.has(id) || claimed.has(id) || !isAssistantRole(bubble)) continue
      if (!bubble.content.trim() && !bubble.toolCalls?.length && !bubble.artifacts?.length) continue
      opts.onUpdate?.(bubble, syncState, false)
    }
  }
  /**
   * Returns the message to publish as the completed reply, or `undefined` to keep waiting.
   * Turns that never used tools keep the existing terminal rule unchanged.
   */
  const gateCompletion = (candidate: HarkChatMessage): HarkChatMessage | undefined => {
    const turn = currentTurnMessages()
    if (candidate.toolCalls?.length || turn.some((m) => m.toolCalls?.length)) turnUsedTools = true
    // Turns that never used tools keep the existing terminal rule unchanged.
    if (!turnUsedTools) {
      clearSettle()
      return candidate
    }
    // Anything in the turn still running/streaming means the turn is not over.
    // Tool completion is not terminal.
    if (turn.some((m) => isHarkMessageRunning(m))) {
      clearSettle()
      return undefined
    }
    // The final reply is assistant text that comes at or after the last tool call in the turn.
    let lastToolIdx = -1
    turn.forEach((m, i) => { if (m.toolCalls?.length) lastToolIdx = i })
    let finalIdx = -1
    for (let i = turn.length - 1; i >= Math.max(0, lastToolIdx); i--) {
      if (turn[i]!.content.trim()) { finalIdx = i; break }
    }
    const finalMsg = finalIdx >= 0 ? turn[finalIdx] : undefined
    if (
      finalMsg &&
      (isHarkTerminalCompleted(finalMsg) ||
        (finalMsg.inputNeeded === true && finalMsg.isStreaming !== true && !syncState.activeActivity))
    ) {
      clearSettle()
      return finalMsg
    }
    const signature = turnProgressSignature(turn)
    if (settleExpiredSignature === signature) {
      // Quiet window elapsed with zero structural progress: the turn is over.
      // Never prefer a tool-only message when any text reply exists.
      return finalMsg ?? [...turn].reverse().find((m) => m.content.trim()) ?? candidate
    }
    // Short window only when a text reply after the last tool exists and Hark reports no
    // active activity; otherwise the long window (Hark may still be composing its answer).
    const windowMs = finalMsg && !syncState.activeActivity ? settleWindowMs : noTextSettleWindowMs
    if (settleTimer === undefined || settleSignature !== signature) {
      clearTimeout(settleTimer)
      settleSignature = signature
      settleExpiredSignature = undefined
      settleTimer = setTimeout(() => {
        settleTimer = undefined
        if (signal.aborted) return
        settleExpiredSignature = signature
        evaluate()
      }, windowMs)
      settleTimer.unref?.()
    }
    return undefined
  }

  const hasPayloadOrActivity = (m?: HarkChatMessage): m is HarkChatMessage =>
    Boolean(
      m &&
        (m.jobStatus ||
          m.content.trim() ||
          m.isStreaming ||
          m.thought ||
          m.narration ||
          m.toolCalls?.length ||
          m.actions?.length ||
          m.artifacts?.length ||
          m.error)
    )

  const onFrame = (frame: string): void => {
    if (signal.aborted || !syncState.applyFrame(frame)) return
    evaluate()
  }

  /**
   * Redirected send: the turn is the assistant messages triggered by our user message. It is over
   * when one of them carries a reply, none is running, and nothing changed for the settle window.
   */
  let lastTriggeredSig = ''
  function evaluateTriggered(trigger: string): void {
    const mine: HarkChatMessage[] = []
    for (const id of syncState.order) {
      const msg = syncState.messages.get(id)
      if (msg && isAssistantRole(msg) && msg.triggeredByMessageId === trigger) mine.push(msg)
    }
    if (!mine.length) return
    const signature = turnProgressSignature(mine)
    const last = mine[mine.length - 1]!
    if (signature !== lastTriggeredSig) {
      lastTriggeredSig = signature
      opts.onUpdate?.(last, syncState, false)
    }
    if (mine.some((m) => isHarkMessageRunning(m))) {
      clearSettle()
      return
    }
    const withReply = mine.filter((m) => m.content.trim() || m.artifacts?.length)
    if (!withReply.length) return
    const latestReply = withReply[withReply.length - 1]!
    if (
      settleExpiredSignature === signature ||
      (latestReply.inputNeeded === true && latestReply.isStreaming !== true && !syncState.activeActivity)
    ) {
      clearSettle()
      const final = latestReply
      for (const m of withReply) if (m !== final) opts.onUpdate?.(m, syncState, false)
      targetId = final.id
      result.outcome = 'completed'
      result.reply = final
      opts.onUpdate?.(final, syncState, true)
      ac.abort()
      return
    }
    if (settleTimer === undefined || settleSignature !== signature) {
      clearTimeout(settleTimer)
      settleSignature = signature
      settleExpiredSignature = undefined
      settleTimer = setTimeout(() => {
        settleTimer = undefined
        if (signal.aborted) return
        settleExpiredSignature = signature
        evaluate()
      }, settleWindowMs)
      settleTimer.unref?.()
    }
  }

  function evaluate(): void {
    if (signal.aborted) return
    if (opts.triggeredByMessageId) {
      evaluateTriggered(opts.triggeredByMessageId)
      return
    }
    if (harkTraceEnabled()) {
      const tail = syncState.order.slice(-12).map((id) => {
        const m = syncState.messages.get(id)
        return m ? [id.slice(0, 8), m.role, m.jobStatus ?? null, m.isStreaming ?? null, m.content.length, m.toolCalls?.map((t) => t.status) ?? null] : [id.slice(0, 8), null]
      })
      const claimedIds = [...activeHarkWatches.claimedByOthers(accountId, watchToken)].map((id) => id.slice(0, 8))
      const sig = JSON.stringify([targetId, tail, claimedIds, Boolean(syncState.narration), Boolean(syncState.activeActivity), [...afterIds].map((id) => id.slice(0, 8))])
      if (sig !== lastTraceSig) {
        lastTraceSig = sig
        traceHark({ ev: 'evaluate', watch: watchToken, target: targetId ?? null, targetPresent: targetId !== undefined && syncState.messages.has(targetId), tail, claimed: claimedIds, after: [...afterIds].map((id) => id.slice(0, 8)), narration: Boolean(syncState.narration), activity: Boolean(syncState.activeActivity), usingPoll })
      }
    }
    if (targetId === undefined) {
      const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
      const id = syncState.order.findLast((id) => {
        const message = syncState.messages.get(id)
        return !afterIds.has(id) && !claimed.has(id) && hasPayloadOrActivity(message) &&
          /^(assistant|bot|hark)$/i.test(message.role)
      })
      if (id) {
        targetId = id
        activeHarkWatches.claim(accountId, watchToken, id)
      }
    }
    let candidate: HarkChatMessage | undefined = targetId === undefined ? undefined : syncState.messages.get(targetId)
    let runningTurnMessage: HarkChatMessage | undefined
    const findRunningTurnMessage = (excludeCompletedCandidateId?: string): HarkChatMessage | undefined => {
      const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
      let startIdx = 0
      if (hasAfterIds) {
        let lastAfterIdx = -1
        for (let i = 0; i < syncState.order.length; i++) {
          if (afterIds.has(syncState.order[i]!)) lastAfterIdx = i
        }
        startIdx = lastAfterIdx + 1
      } else if (targetId !== undefined) {
        const targetIdx = syncState.order.indexOf(targetId)
        startIdx = targetIdx >= 0 ? targetIdx : syncState.order.length
      }
      for (let i = startIdx; i < syncState.order.length; i++) {
        const id = syncState.order[i]!
        if (afterIds.has(id) || claimed.has(id)) continue
        const msg = syncState.messages.get(id)
        if (!msg || !/^(assistant|bot|hark)$/i.test(msg.role)) continue
        if (msg.id === excludeCompletedCandidateId && !hasRunningHarkTools(msg.toolCalls) && msg.jobStatus && harkJobOutcome(msg.jobStatus) === 'completed') {
          continue
        }
        if (isHarkMessageRunning(msg)) return msg
      }
      return undefined
    }
    for (let guard = 0; guard < 8; guard++) {
      if (!candidate || !/^(assistant|bot|hark)$/i.test(candidate.role)) break
      // Resumed watch: the followed target reads empty and not running in a fresh snapshot (settled
      // jobs lose jobStatus there), so it is a settled placeholder; move on to the turn's reply.
      const resumedSettledBlank = candidate.id === resumeTargetId && !hasPayloadOrActivity(candidate) && !isHarkMessageRunning(candidate)
      if (!resumedSettledBlank && !hasPayloadOrActivity(candidate)) break
      let outcome = resumedSettledBlank ? 'completed' as const : harkReplyOutcome(candidate)
      // A tool-only message with no jobStatus and nothing running is a tool turn that may be
      // over; route it through the tool-turn completion gate instead of stalling on it.
      if (!outcome && candidate.toolCalls?.length && !candidate.error && !isHarkMessageRunning(candidate)) {
        outcome = 'completed'
      }
      if (!outcome) break
      // Hark sometimes completes an empty placeholder assistant message first and
      // delivers the actual text in a following assistant message (same turn).
      const blankCompleted = outcome === 'completed' && !candidate.content.trim() &&
        !candidate.toolCalls?.length && !candidate.actions?.length && !candidate.artifacts?.length
      if (blankCompleted) {
        afterIds.add(candidate.id)
        targetId = undefined
        const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
        const nextId = syncState.order.findLast((id) => {
          const message = syncState.messages.get(id)
          return !afterIds.has(id) && !claimed.has(id) && inTurn(id) && hasPayloadOrActivity(message) &&
            /^(assistant|bot|hark)$/i.test(message.role)
        })
        if (nextId) {
          // Hark streams a multi-bubble reply as separate assistant messages after the
          // placeholder. Publish every earlier bubble of this turn before switching to the
          // last one, so the turn's answer is all of its bubbles, not only the final one.
          publishIntermediateBubbles(candidate.id, nextId, false)
          targetId = nextId
          activeHarkWatches.claim(accountId, watchToken, nextId)
          candidate = syncState.messages.get(nextId)
          continue
        }
        candidate = undefined
        break
      }
      let completedReply: HarkChatMessage | undefined
      if (outcome === 'completed') {
        const stillRunning = findRunningTurnMessage(candidate.id)
        if (stillRunning) {
          clearSettle()
          if (candidate.toolCalls?.length) turnUsedTools = true
          runningTurnMessage = stillRunning
          if (stillRunning.id !== candidate.id) {
            publishIntermediateBubbles(candidate.id, stillRunning.id, true)
            targetId = stillRunning.id
            activeHarkWatches.claim(accountId, watchToken, stillRunning.id)
          }
          break
        }
        completedReply = gateCompletion(candidate)
        if (!completedReply) break
      }
      result.outcome = outcome
      if (outcome === 'completed' && completedReply) {
        if (completedReply.id !== candidate.id) {
          publishIntermediateBubbles(candidate.id, completedReply.id, true)
          targetId = completedReply.id
          activeHarkWatches.claim(accountId, watchToken, completedReply.id)
        }
        result.reply = completedReply
        opts.onUpdate?.(completedReply, syncState, true)
      } else {
        result.error = candidate.error ?? candidate.jobStatus
      }
      ac.abort()
      return
    }
    if (hasAfterIds && targetId !== undefined) {
      const claimed = activeHarkWatches.claimedByOthers(accountId, watchToken)
      let lastAfterIdx = -1
      for (let i = 0; i < syncState.order.length; i++) {
        if (afterIds.has(syncState.order[i]!)) lastAfterIdx = i
      }
      const targetIdx = syncState.order.indexOf(targetId)
      const newerStartIdx = Math.max(targetIdx, lastAfterIdx) + 1
      const isEligibleAssistant = (id: string): HarkChatMessage | undefined => {
        if (afterIds.has(id) || claimed.has(id)) return undefined
        const msg = syncState.messages.get(id)
        return msg && /^(assistant|bot|hark)$/i.test(msg.role) ? msg : undefined
      }
      const newer: HarkChatMessage[] = []
      for (let i = newerStartIdx; i < syncState.order.length; i++) {
        const msg = isEligibleAssistant(syncState.order[i]!)
        if (msg) newer.push(msg)
      }
      if (newer.length > 0) {
        const postAfterStartIdx = lastAfterIdx + 1
        let anyRunning = newer.some((m) => isHarkMessageRunning(m))
        if (!anyRunning) {
          for (let i = postAfterStartIdx; i < syncState.order.length; i++) {
            const msg = isEligibleAssistant(syncState.order[i]!)
            if (!msg) continue
            if (
              msg.id === targetId &&
              !hasRunningHarkTools(msg.toolCalls) &&
              (msg.isStreaming !== true || !hasHarkReplyPayload(msg))
            ) continue
            if (isHarkMessageRunning(msg)) {
              anyRunning = true
              break
            }
          }
        }
        const latest = newer[newer.length - 1]
        const gatedLatest = !anyRunning && latest && harkReplyOutcome(latest) === 'completed' && hasHarkReplyPayload(latest)
          ? gateCompletion(latest)
          : undefined
        if (gatedLatest) {
          if (gatedLatest.id !== targetId) {
            publishIntermediateBubbles(targetId, gatedLatest.id, true)
          }
          targetId = gatedLatest.id
          activeHarkWatches.claim(accountId, watchToken, gatedLatest.id)
          result.outcome = 'completed'
          result.reply = gatedLatest
          opts.onUpdate?.(gatedLatest, syncState, true)
          ac.abort()
          return
        }
      }
    }
    const progressCandidate = runningTurnMessage ?? candidate
    if (progressCandidate && hasPayloadOrActivity(progressCandidate) && /^(assistant|bot|hark)$/i.test(progressCandidate.role)) {
      // A first poll snapshot can lag behind the last SSE patch.
      if (
        usingPoll &&
        progressCandidate === candidate &&
        progressCandidate.content.length < lastText.length &&
        lastText.startsWith(progressCandidate.content)
      ) {
        opts.onUpdate?.({ ...progressCandidate, content: lastText }, syncState, false)
        return
      }
      if (progressCandidate === candidate) lastText = progressCandidate.content
      opts.onUpdate?.(progressCandidate, syncState, false)
    } else if (syncState.narration || syncState.activeActivity) {
      opts.onUpdate?.(
        { id: targetId ?? 'hark_thinking', role: 'assistant', content: '', isStreaming: true },
        syncState,
        false
      )
    }
  }

  const runPollLoop = async (ses: Session): Promise<void> => {
    let cursor: string | undefined
    let floor: string | undefined
    let first = true
    let failures = 0
    let idlePolls = 0
    let pollMgr = randomUUID()
    while (!signal.aborted) {
      let waitMs = 1200
      try {
        const wasFirst = first
        const pollRes = await pollHarkConversation(ses, conversationId, pollMgr, { first, cursor, floor, signal })
        if (pollRes && typeof pollRes === 'object') {
          failures = 0
          first = false
          if (pollRes.cursor) cursor = pollRes.cursor
          if (pollRes.floor) floor = pollRes.floor
          const revBefore = syncState.historyRevision
          for (const frame of Array.isArray(pollRes.frames) ? pollRes.frames : []) {
            onFrame(frame)
            if (signal.aborted) return
          }
          if (wasFirst || syncState.historyRevision !== revBefore) {
            idlePolls = 0
          } else if (++idlePolls >= resyncAfterIdlePolls) {
            first = true
            cursor = undefined
            floor = undefined
            pollMgr = randomUUID()
            idlePolls = 0
          }
        } else if (!wasFirst && ++idlePolls >= resyncAfterIdlePolls) {
          first = true
          cursor = undefined
          floor = undefined
          pollMgr = randomUUID()
          idlePolls = 0
        }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof HarkApiError && error.status === 401) throw error
        waitMs = Math.min(10_000, 1200 * Math.pow(2, Math.min(failures++, 4)))
      }
      if (!signal.aborted) await delay(waitMs, undefined, { signal })
    }
  }

  try {
    signal.throwIfAborted()
    const ses = await preparedSessionForAccount(accountId)
    try {
      await readHarkStream(ses, conversationId, managerId, 'initial', signal, onFrame, opts.idleTimeoutMs)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof HarkApiError && error.status === 401) throw error
      // The SSE reader is closed before the poller can take over the reducer.
    }
    if (!signal.aborted) {
      usingPoll = true
      await runPollLoop(ses)
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    clearTimeout(timer)
    clearSettle()
    ac.abort()
    if (result.reply) activeHarkWatches.markTaken(accountId, result.reply.id)
    traceHark({ ev: 'watch_end', watch: watchToken, outcome: result.outcome ?? (timeout.signal.aborted ? 'timed-out' : 'cancelled'), reply: result.reply?.id ?? null, target: targetId ?? null })
    activeHarkWatches.remove(accountId, watchToken)
  }

  return { ...result, outcome: result.outcome ?? (timeout.signal.aborted ? 'timed-out' : 'cancelled'), ...(targetId !== undefined ? { target: targetId } : {}) }
}

export function conversationIdFromPayload(payload: unknown, allowMain = true): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const root = payload as Record<string, unknown>
  const conv = root['conversation']
  if (!allowMain && (Object.hasOwn(root, 'conversationId') || Object.hasOwn(root, 'conversation_id') || Object.hasOwn(root, 'conversation'))) {
    return harkProjectId(root['conversationId'] ?? root['conversation_id'] ?? (conv as { id?: unknown } | undefined)?.id)
  }
  const projectId = harkProjectId(root['conversationId']) ?? harkProjectId(root['conversation_id']) ??
    harkProjectId((conv as { id?: unknown } | undefined)?.id) ?? harkProjectId(root['id'])
  if (projectId) return projectId
  const main = root['main']
  if (allowMain && main && typeof main === 'object') {
    return harkProjectId((main as { id?: unknown }).id)
  }
  return undefined
}

function extractRawMessageEntries(payload: unknown): Array<[string, Record<string, unknown>]> {
  if (!payload || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  let list: unknown[] = []
  if (Array.isArray(root['messages'])) list = root['messages'] as unknown[]
  else if (Array.isArray(root['items'])) list = root['items'] as unknown[]
  else if (root['conversation'] && typeof root['conversation'] === 'object') {
    const msgs = (root['conversation'] as { messages?: unknown }).messages
    if (Array.isArray(msgs)) list = msgs
  }
  const out: Array<[string, Record<string, unknown>]> = []
  for (const item of list) {
    const raw = (item ?? {}) as Record<string, unknown>
    const id = String(raw['id'] ?? raw['messageId'] ?? raw['message_id'] ?? `${out.length}`)
    out.push([id, raw])
  }
  return out
}

export function extractMessages(payload: unknown): HarkChatMessage[] {
  return extractRawMessageEntries(payload).map(([id, raw]) => normalizeSyncMessage(id, raw))
}
