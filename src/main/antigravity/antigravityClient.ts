/**
 * Electron main-process client for Google Antigravity Cloud Agents (`antigravity.google.com`).
 *
 * Calls `https://aicode.clients6.google.com/$rpc/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/*`
 * through the account's isolated Electron session partition (`ses.fetch`), so per-account
 * proxies and Google session cookies are always honored automatically.
 *
 * Never logs cookie or auth-header values.
 */

import { session as electronSession } from 'electron'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  createGoogleCookieKeepaliveRegistry,
  hasGoogleAccountsCookies,
  rotateGoogleSessionCookies,
  type GoogleCookieRotationResult
} from '../googleCookieRotation'
import { isGoogleFirefoxCompatMode } from '../googleOAuthUaGuard'
import { applyProxyToPartition } from '../muse/accountProxy'
import { partitionForAccount } from '../webContentsViewManager'
import {
  getAntigravityProxyModeForDiagnostics,
  logAntigravityAuthDiagnostic,
  summarizeAntigravityCookies,
  type AntigravityAuthStage,
  type AntigravityCookiePresence
} from './antigravityDiagnostics'
import {
  ANTIGRAVITY_API_KEY,
  ANTIGRAVITY_API_ORIGIN,
  ANTIGRAVITY_COOKIE_ORIGINS,
  ANTIGRAVITY_ORIGIN,
  ANTIGRAVITY_RPC_PREFIX,
  buildAntigravityAuthUserCandidates,
  buildCancelCascadeReq,
  buildDeleteConversationReq,
  buildGetConversationReq,
  buildListConversationsReq,
  buildSapisidAuthHeader,
  buildSendUserCascadeMessageReq,
  buildStartCascadeReq,
  buildStreamAgentStateUpdatesReq,
  CASCADE_RUN_STATUS,
  cleanAntigravityChromeUserAgent,
  extractTranscriptFromSteps,
  extractTurnProgress,
  findAntigravityTurn,
  isAntigravitySigningCookie,
  JspbStreamBodyParser,
  MESSAGE_DELIVERY_STRATEGY,
  mergeAntigravityCookies,
  mergeTrajectorySteps,
  parseAgents,
  parseAntigravityAuthUser,
  parseAvailableModels,
  parseConversationsList,
  parseEnvironments,
  parseGetConversationResponse,
  parseJspbRpcError,
  parseStartCascadeResponse,
  parseStreamUpdateResponse,
  parseUserProfile,
  parseWorkspaces,
  type AntigravityAgentInfo,
  type AntigravityConversationSummary,
  type AntigravityEnvironmentInfo,
  type AntigravityModelInfo,
  type AntigravityParsedStep,
  type AntigravityTranscriptMessage,
  type AntigravityTurnEvent,
  type AntigravityUserProfile,
  type AntigravityWorkspaceInfo
} from './antigravityProtocol'

export interface AntigravityAccountPrefs {
  modelEnum?: number
  modelDisplayName?: string
  capsuleId?: string
  agentPath?: string
}

interface ActiveRun {
  controller: AbortController
  cascadeId?: string
  cancel: () => void
}

const accountPrefs = new Map<string, AntigravityAccountPrefs>()
const activeRuns = new Map<string, ActiveRun>()
const pendingCancellations = new Map<string, Promise<unknown>>()
const cookieKeepalive = createGoogleCookieKeepaliveRegistry()

export function isAntigravityAccountBusy(accountId: string): boolean {
  return activeRuns.has(accountId)
}

// Store the verified index with the partition so it follows the Google cookies
// across restarts and sign-outs. This reserved origin is only used for storage.
export const ANTIGRAVITY_AUTH_USER_HOST = 'antigravity.botark.invalid'
const AUTH_USER_COOKIE_URL = `https://${ANTIGRAVITY_AUTH_USER_HOST}/`
const AUTH_USER_COOKIE_NAME = 'botark-antigravity-authuser'
const AUTH_USER_COOKIE_LIFETIME_SECONDS = 400 * 86400

export async function getAntigravityAuthUser(accountId: string): Promise<string | undefined> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const cookies = await ses.cookies.get({ url: AUTH_USER_COOKIE_URL, name: AUTH_USER_COOKIE_NAME })
  return parseAntigravityAuthUser(cookies.find((cookie) => cookie.name === AUTH_USER_COOKIE_NAME)?.value)
}

async function setAntigravityAuthUser(accountId: string, authUser: string): Promise<void> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  await ses.cookies.set({
    url: AUTH_USER_COOKIE_URL,
    name: AUTH_USER_COOKIE_NAME,
    value: authUser,
    secure: true,
    httpOnly: true,
    sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + AUTH_USER_COOKIE_LIFETIME_SECONDS
  })
}

export function getAntigravityAccountPrefs(accountId: string): AntigravityAccountPrefs {
  return accountPrefs.get(accountId) ?? {}
}

export function setAntigravityAccountPrefs(
  accountId: string,
  patch: Partial<AntigravityAccountPrefs>
): AntigravityAccountPrefs {
  const next: AntigravityAccountPrefs = { ...getAntigravityAccountPrefs(accountId), ...patch }
  accountPrefs.set(accountId, next)
  return next
}

export function clearAntigravityAccountState(accountId: string): void {
  cancelAntigravityRun(accountId)
  cookieKeepalive.stopKeepalive(accountId)
  cookieKeepalive.clearCooldown(accountId)
  accountPrefs.delete(accountId)
}

export function cancelAntigravityRun(accountId: string): void {
  const run = activeRuns.get(accountId)
  if (!run) return
  activeRuns.delete(accountId)
  run.controller.abort()
  if (run.cascadeId) {
    const signal = AbortSignal.timeout(ANTIGRAVITY_RPC_TIMEOUT_MS)
    const cancellation = withAntigravityDeadline(
      callAntigravityRpc(accountId, 'CancelCascade', buildCancelCascadeReq(run.cascadeId), signal), signal
    ).catch(() => undefined)
    pendingCancellations.set(accountId, cancellation)
    void cancellation.then(() => {
      if (pendingCancellations.get(accountId) === cancellation) pendingCancellations.delete(accountId)
    })
  }
  run.cancel()
}

export function cancelAllAntigravityRuns(target: string): void {
  if (target === '*') {
    for (const id of [...activeRuns.keys()]) cancelAntigravityRun(id)
    cookieKeepalive.stopAll()
  } else {
    cancelAntigravityRun(target)
  }
}

export async function rotateAntigravityCookies(
  accountId: string,
  signal?: AbortSignal
): Promise<GoogleCookieRotationResult> {
  try {
    await applyProxyToPartition(accountId)
  } catch (error) {
    return {
      attempted: false,
      rotated: false,
      hasAccountsCookie: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const userAgent = cleanAntigravityChromeUserAgent(ses.getUserAgent())
  return rotateGoogleSessionCookies({
    ses,
    origin: ANTIGRAVITY_ORIGIN,
    userAgent,
    signal
  })
}

// Google validates the timestamp inside SAPISIDHASH against its server clock.
// Track the offset from Google's HTTP `Date` header so minor local clock drift
// does not cause persistent HTTP 401s.
let serverClockOffsetMs = 0

function observeServerClock(headers: Headers): void {
  const rawDate = headers.get('date')
  if (!rawDate) return
  const serverMs = Date.parse(rawDate)
  if (!Number.isFinite(serverMs)) return
  const offset = serverMs - Date.now()
  if (Math.abs(offset) <= 24 * 3600 * 1000) serverClockOffsetMs = offset
}

export function getAntigravityServerClockOffsetMs(): number {
  return serverClockOffsetMs
}

function statusForGrpcCode(grpcCode: number, fallbackStatus: number): number {
  return grpcCode === 16 ? 401 : grpcCode === 7 ? 403 : fallbackStatus
}

async function getPartitionCookies(accountId: string): Promise<Array<{ name: string; value: string }>> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const cookieGroups = await Promise.all(ANTIGRAVITY_COOKIE_ORIGINS.map((origin) =>
    ses.cookies.get({ url: origin }).catch(() => [])
  ))
  return mergeAntigravityCookies(cookieGroups)
}

async function getPartitionCookieDiagnostics(accountId: string): Promise<{
  cookiePresence: AntigravityCookiePresence
  cookieSource: 'api-origin' | 'web-origin' | 'none'
}> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const [apiCookies, mergedCookies, hasAccounts] = await Promise.all([
    ses.cookies.get({ url: ANTIGRAVITY_API_ORIGIN }).catch(() => []),
    getPartitionCookies(accountId),
    hasGoogleAccountsCookies(ses)
  ])
  const apiHasSigning = apiCookies.some((c) => c.value && isAntigravitySigningCookie(c.name))
  const summarized = summarizeAntigravityCookies(mergedCookies)
  const cookiePresence: AntigravityCookiePresence = {
    ...summarized,
    hasAccountsCookie: Boolean(summarized.hasAccountsCookie || hasAccounts)
  }
  return {
    cookiePresence,
    cookieSource: apiHasSigning ? 'api-origin' : cookiePresence.hasSigningCookie ? 'web-origin' : 'none'
  }
}

export async function listAntigravityCookieNames(accountId: string): Promise<string[]> {
  const cookies = await getPartitionCookies(accountId)
  return cookies.map((c) => c.name)
}

async function buildRequestHeaders(accountId: string, authUser?: string): Promise<{
  ses: Electron.Session
  headers: Record<string, string>
} | null> {
  await applyProxyToPartition(accountId)
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const cleanUa = cleanAntigravityChromeUserAgent(ses.getUserAgent())

  const cookies = await getPartitionCookies(accountId)
  const nowSec = Math.floor((Date.now() + serverClockOffsetMs) / 1000)
  const authHeader = buildSapisidAuthHeader(cookies, ANTIGRAVITY_ORIGIN, nowSec)
  if (!authHeader) return null
  const selectedAuthUser = parseAntigravityAuthUser(authUser) ?? await getAntigravityAuthUser(accountId) ?? '0'

  return {
    ses,
    headers: {
      'Content-Type': 'application/json+protobuf',
      Accept: '*/*',
      'X-User-Agent': 'grpc-web-javascript/0.1',
      'X-Goog-Api-Key': ANTIGRAVITY_API_KEY,
      'X-Goog-AuthUser': selectedAuthUser,
      Authorization: authHeader,
      Origin: ANTIGRAVITY_ORIGIN,
      Referer: `${ANTIGRAVITY_ORIGIN}/`,
      'User-Agent': cleanUa
    }
  }
}

async function logRpcDiagnostic(
  accountId: string,
  stage: AntigravityAuthStage,
  method: string,
  outcome: 'unauthorized' | 'forbidden' | 'network' | 'error',
  error: AntigravityRpcError,
  authUser?: string,
  cookiesRotated?: boolean
): Promise<void> {
  try {
    const ses = electronSession.fromPartition(partitionForAccount(accountId))
    const [{ cookiePresence, cookieSource }, proxyMode] = await Promise.all([
      getPartitionCookieDiagnostics(accountId),
      getAntigravityProxyModeForDiagnostics(accountId)
    ])
    logAntigravityAuthDiagnostic({
      stage,
      method,
      outcome,
      httpStatus: error.status,
      grpcCode: error.grpcCode,
      errorReason: error.errorReason,
      authUser,
      cookiePresence,
      cookieSource,
      hasAuthHeader: cookiePresence.hasSigningCookie,
      cookiesRotated,
      clockSkewMs: serverClockOffsetMs,
      proxyMode,
      firefoxCompat: isGoogleFirefoxCompatMode(ses)
    })
  } catch {
    /* diagnostics must never break the RPC flow */
  }
}

export class AntigravityRpcError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly grpcCode?: number,
    readonly errorReason?: string
  ) {
    super(message)
    this.name = 'AntigravityRpcError'
  }
}

function parseRpcErrorPayload(status: number, bodyText: string): AntigravityRpcError {
  try {
    const jspbError = parseJspbRpcError(JSON.parse(bodyText))
    if (jspbError) {
      return new AntigravityRpcError(
        statusForGrpcCode(jspbError.grpcCode, status),
        jspbError.message,
        jspbError.grpcCode,
        jspbError.errorReason
      )
    }
  } catch {
    /* fall through */
  }
  return new AntigravityRpcError(status, `Antigravity RPC HTTP ${status}`)
}

const ANTIGRAVITY_RPC_TIMEOUT_MS = 25_000

export async function callAntigravityRpc(
  accountId: string,
  method: string,
  bodyArray: unknown[] = [],
  signal?: AbortSignal,
  authUser?: string,
  stage: AntigravityAuthStage = 'rpc',
  allowRotationRetry = true
): Promise<unknown> {
  return callAntigravityRpcInternal(accountId, method, bodyArray, signal, authUser, stage, allowRotationRetry, false)
}

async function callAntigravityRpcInternal(
  accountId: string,
  method: string,
  bodyArray: unknown[],
  signal: AbortSignal | undefined,
  authUser: string | undefined,
  stage: AntigravityAuthStage,
  allowRotationRetry: boolean,
  cookiesRotated: boolean
): Promise<unknown> {
  signal?.throwIfAborted()
  const setupDeadline = AbortSignal.timeout(ANTIGRAVITY_RPC_TIMEOUT_MS)
  const prepared = await withAntigravityDeadline(buildRequestHeaders(accountId, authUser),
    signal ? AbortSignal.any([signal, setupDeadline]) : setupDeadline)
  signal?.throwIfAborted()
  if (!prepared) {
    const error = new AntigravityRpcError(401, 'Not signed in to Google Antigravity (missing SAPISID cookies)', 16, 'CREDENTIALS_MISSING')
    if (stage !== 'rpc') await logRpcDiagnostic(accountId, stage, method, 'unauthorized', error, authUser, cookiesRotated || undefined)
    throw error
  }
  const url = `${ANTIGRAVITY_API_ORIGIN}${ANTIGRAVITY_RPC_PREFIX}/${method}`
  const maxAttempts = method === 'StartCascade' || method === 'SendUserCascadeMessage' ? 1 : 2
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      await sleep(400 * attempt, undefined, { signal })
    }
    const deadline = AbortSignal.timeout(ANTIGRAVITY_RPC_TIMEOUT_MS)
    const effectiveSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      const res = await prepared.ses.fetch(url, {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: prepared.headers,
        body: JSON.stringify(bodyArray),
        signal: effectiveSignal
      })
      observeServerClock(res.headers)
      const status = Number(res.headers.get('grpc-status') || 0)
      if (status) {
        void res.body?.cancel().catch(() => undefined)
        throw new AntigravityStreamStatusError(status, res.headers.get('grpc-message') || '')
      }
      const text = await res.text()
      effectiveSignal.throwIfAborted()
      if (!res.ok) {
        const err = parseRpcErrorPayload(res.status, text)
        if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt + 1 < maxAttempts) {
          lastError = err
          continue
        }
        throw err
      }
      if (!text.trim()) return []
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new AntigravityRpcError(502, `Invalid JSON response from Antigravity ${method}`)
      }
      const jspbError = parseJspbRpcError(parsed)
      if (jspbError) {
        throw new AntigravityRpcError(
          statusForGrpcCode(jspbError.grpcCode, 502),
          jspbError.message,
          jspbError.grpcCode,
          jspbError.errorReason
        )
      }
      return parsed
    } catch (error) {
      if (error instanceof AntigravityRpcError) {
        const isAuthError = error.status === 401 || error.grpcCode === 16
        let rotatedOnDemand: boolean | undefined = cookiesRotated ? true : undefined
        if (
          isAuthError &&
          allowRotationRetry &&
          !signal?.aborted &&
          cookieKeepalive.shouldAttemptOnDemandRotation(accountId)
        ) {
          cookieKeepalive.markRotationAttempted(accountId)
          const rotation = await rotateAntigravityCookies(accountId, signal)
          signal?.throwIfAborted()
          rotatedOnDemand = rotation.rotated
          if (rotation.rotated || rotation.httpStatus === 200) {
            return await callAntigravityRpcInternal(
              accountId,
              method,
              bodyArray,
              signal,
              authUser,
              stage,
              false,
              true
            )
          }
        }
        if (stage !== 'rpc' && !signal?.aborted) {
          const outcome = error.status === 401 ? 'unauthorized' : error.status === 403 ? 'forbidden' : 'error'
          await logRpcDiagnostic(
            accountId,
            stage,
            method,
            outcome,
            error,
            prepared.headers['X-Goog-AuthUser'],
            rotatedOnDemand
          )
        }
        throw error
      }
      lastError = error
      if (signal?.aborted || attempt + 1 >= maxAttempts) {
        const msg =
          error instanceof Error && error.name === 'TimeoutError'
            ? `Antigravity ${method} timed out`
            : error instanceof Error
              ? error.message
              : String(error)
        const wrapped = new AntigravityRpcError(504, msg)
        if (stage !== 'rpc' && !signal?.aborted) {
          await logRpcDiagnostic(accountId, stage, method, 'network', wrapped, prepared.headers['X-Goog-AuthUser'], cookiesRotated || undefined)
        }
        throw wrapped
      }
    }
  }
  throw lastError instanceof Error ? lastError : new AntigravityRpcError(502, `Antigravity ${method} failed`)
}

export type AntigravitySessionProbe =
  | { signedIn: true; profile: AntigravityUserProfile }
  | { signedIn: false; reason: 'no-cookies' | 'unauthorized' | 'network'; message: string }

export async function probeAntigravitySession(
  accountId: string,
  preferredAuthUser?: string,
  stage: AntigravityAuthStage = 'auth-status'
): Promise<AntigravitySessionProbe> {
  let savedAuthUser: string | undefined
  try {
    savedAuthUser = await getAntigravityAuthUser(accountId)
  } catch {
    return { signedIn: false, reason: 'network', message: '无法读取 Antigravity 的 Google 账号索引。请重试。' }
  }
  const authUserIndices = buildAntigravityAuthUserCandidates(preferredAuthUser, savedAuthUser)
  const attemptedAuthUsers: string[] = []
  let lastAuthError: AntigravityRpcError | undefined
  let cookiesRotated: boolean | undefined

  const tryCandidates = async (): Promise<AntigravitySessionProbe | null> => {
    for (const authUser of authUserIndices) {
      if (!attemptedAuthUsers.includes(authUser)) attemptedAuthUsers.push(authUser)
      try {
        const raw = await callAntigravityRpc(accountId, 'GetUserProfile', [], undefined, authUser, stage, false)
        const profile = parseUserProfile(raw)
        if (!profile) {
          // HTTP 200 means this Google account IS authenticated, but has no
          // Antigravity profile yet. Do not fall through to a different account.
          return {
            signedIn: false,
            reason: 'unauthorized',
            message: 'Antigravity 未返回可验证的用户资料。请先在浏览器中打开 antigravity.google.com 完成账号开通/条款确认后重试。'
          }
        }
        if (authUser !== savedAuthUser) {
          try {
            await setAntigravityAuthUser(accountId, authUser)
          } catch {
            return { signedIn: false, reason: 'network', message: '无法保存 Antigravity 的 Google 账号索引。请重试。' }
          }
        }
        try {
          const [{ cookiePresence, cookieSource }, proxyMode] = await Promise.all([
            getPartitionCookieDiagnostics(accountId),
            getAntigravityProxyModeForDiagnostics(accountId)
          ])
          logAntigravityAuthDiagnostic({
            stage,
            method: 'GetUserProfile',
            outcome: 'ok',
            httpStatus: 200,
            authUser,
            attemptedAuthUsers,
            cookiePresence,
            cookieSource,
            hasAuthHeader: true,
            cookiesRotated,
            clockSkewMs: serverClockOffsetMs,
            proxyMode
          })
        } catch {
          /* ignore diagnostic failures */
        }
        cookieKeepalive.ensureKeepalive(accountId, () => rotateAntigravityCookies(accountId))
        return { signedIn: true, profile }
      } catch (error) {
        if (error instanceof AntigravityRpcError) {
          if (error.grpcCode === 16 && error.message.includes('missing SAPISID cookies')) {
            return { signedIn: false, reason: 'no-cookies', message: '未找到 Google 登录 Cookie（SAPISID）。' }
          }
          if (error.status === 401 || error.status === 403) {
            lastAuthError = error
            continue
          }
          return { signedIn: false, reason: 'network', message: `Antigravity 会话验证失败（HTTP ${error.status}）。请检查网络或账号代理后重试。` }
        }
        return { signedIn: false, reason: 'network', message: '无法连接 Antigravity 验证 Google 会话。请检查网络或账号代理后重试。' }
      }
    }
    return null
  }

  const firstPass = await tryCandidates()
  if (firstPass) return firstPass

  if (
    (lastAuthError?.status === 401 || lastAuthError?.grpcCode === 16) &&
    cookieKeepalive.shouldAttemptOnDemandRotation(accountId)
  ) {
    cookieKeepalive.markRotationAttempted(accountId)
    const rotation = await rotateAntigravityCookies(accountId)
    cookiesRotated = rotation.rotated
    if (rotation.rotated || rotation.httpStatus === 200) {
      const secondPass = await tryCandidates()
      if (secondPass) return secondPass
    }
  }

  const status = lastAuthError?.status ?? 401
  let message = `Antigravity 拒绝验证 Google 会话（HTTP ${status}）。`
  try {
    const { cookiePresence } = await getPartitionCookieDiagnostics(accountId)
    if (status === 401 && cookiePresence.hasSigningCookie && !cookiePresence.hasSessionCookie) {
      message += ' 当前缺少 SID / __Secure-1PSID 会话 Cookie：如果使用粘贴导入，请在浏览器开发者工具 Network 面板复制请求的 Cookie 标头或「Copy as cURL」（不要只复制 document.cookie）。'
    } else if (
      status === 401 &&
      cookiePresence.hasSigningCookie &&
      cookiePresence.hasSessionCookie &&
      !cookiePresence.hasAccountsCookie
    ) {
      message += ' 当前缺少 accounts.google.com 的会话轮换 Cookie（__Host-1PLSID / LSID）：仅通过 Copy as cURL 从 antigravity.google.com 导入的 Cookie 无法自动刷新，通常数小时后会过期。建议直接通过 Antigravity 登录窗口重新登录，或导出包含 accounts.google.com 的完整 Cookie JSON 导入。'
    }
    logAntigravityAuthDiagnostic({
      stage,
      method: 'GetUserProfile',
      outcome: status === 403 ? 'forbidden' : 'unauthorized',
      httpStatus: status,
      grpcCode: lastAuthError?.grpcCode,
      errorReason: lastAuthError?.errorReason,
      attemptedAuthUsers,
      cookiePresence,
      cookiesRotated,
      clockSkewMs: serverClockOffsetMs
    })
  } catch {
    /* ignore diagnostic failures */
  }
  return { signedIn: false, reason: 'unauthorized', message }
}

export async function fetchAntigravityProfile(accountId: string): Promise<AntigravityUserProfile | null> {
  const raw = await callAntigravityRpc(accountId, 'GetUserProfile', [])
  return parseUserProfile(raw)
}

export async function fetchAntigravityModels(accountId: string): Promise<AntigravityModelInfo[]> {
  const raw = await callAntigravityRpc(accountId, 'ListAvailableModels', [])
  return parseAvailableModels(raw)
}

export async function fetchAntigravityAgents(accountId: string): Promise<AntigravityAgentInfo[]> {
  const raw = await callAntigravityRpc(accountId, 'ListAgents', [])
  return parseAgents(raw)
}

export async function fetchAntigravityEnvironments(accountId: string): Promise<AntigravityEnvironmentInfo[]> {
  const raw = await callAntigravityRpc(accountId, 'ListEnvironments', [])
  return parseEnvironments(raw)
}

export async function fetchAntigravityWorkspaces(accountId: string): Promise<AntigravityWorkspaceInfo[]> {
  const raw = await callAntigravityRpc(accountId, 'ListWorkspaces', [])
  return parseWorkspaces(raw)
}

export async function fetchAntigravityConversations(
  accountId: string,
  pageSize = 30
): Promise<AntigravityConversationSummary[]> {
  const raw = await callAntigravityRpc(accountId, 'ListConversations', buildListConversationsReq(pageSize))
  return parseConversationsList(raw).conversations
}

export async function fetchAntigravityTranscript(
  accountId: string,
  conversationId: string
): Promise<{
  messages: AntigravityTranscriptMessage[]
  runStatus: number
  fullyIdle: boolean
}> {
  const raw = await callAntigravityRpc(
    accountId,
    'GetConversation',
    buildGetConversationReq(conversationId, 2)
  )
  const update = parseGetConversationResponse(raw)
  if (!update) return { messages: [], runStatus: CASCADE_RUN_STATUS.IDLE, fullyIdle: true }
  const map = new Map<number, AntigravityParsedStep>()
  mergeTrajectorySteps(map, update)
  return {
    messages: extractTranscriptFromSteps(map, conversationId),
    runStatus: update.runStatus,
    fullyIdle: update.fullyIdle
  }
}

export async function deleteAntigravityConversation(
  accountId: string,
  conversationId: string
): Promise<void> {
  await callAntigravityRpc(accountId, 'DeleteConversation', buildDeleteConversationReq(conversationId))
}

const STREAM_IDLE_TIMEOUT_MS = 15_000
const TURN_IDLE_TIMEOUT_MS = 150_000

class AntigravityStreamStatusError extends AntigravityRpcError {
  constructor(code: number, message: string) {
    super(code === 16 ? 401 : code === 7 ? 403 : 502, message || `Antigravity gRPC error ${code}`, code)
  }
}

async function withAntigravityDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    return await Promise.race([operation, deadline])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export interface SendAntigravityMessageParams {
  accountId: string
  conversationId: string
  sessionId?: string
  text: string
  clientMessageId?: string
  onEvent: (event: AntigravityTurnEvent) => void
}

export async function sendAndStreamAntigravityMessage(
  params: SendAntigravityMessageParams
): Promise<{ cascadeId: string; messageId: string }> {
  const { accountId, conversationId, text } = params
  const messageId = params.clientMessageId || randomUUID()
  cancelAntigravityRun(accountId)

  const controller = new AbortController()
  const run: ActiveRun = {
    controller,
    cancel: () => params.onEvent({
      type: 'stream', accountId, conversationId, sessionId: run.cascadeId, messageId,
      text: '', done: true, error: { status: 499, message: 'Antigravity turn cancelled' }
    })
  }
  activeRuns.set(accountId, run)
  const ownsRun = () => activeRuns.get(accountId) === run && !controller.signal.aborted
  const onEvent: SendAntigravityMessageParams['onEvent'] = (event) => {
    if (ownsRun()) params.onEvent(event)
  }

  const prefs = getAntigravityAccountPrefs(accountId)
  let cascadeId = params.sessionId?.trim() || ''

  try {
    const cancellation = pendingCancellations.get(accountId)
    if (cancellation) await withAntigravityDeadline(cancellation, controller.signal)
    controller.signal.throwIfAborted()
    // Cancel can arrive while a continuation is still waiting for its acknowledgment.
    if (cascadeId) run.cascadeId = cascadeId
    onEvent({
      type: 'activity',
      accountId,
      messageId,
      activityCode: 'thinking',
      activityText: cascadeId ? 'Sending to Antigravity…' : 'Starting Antigravity cloud agent…',
      busy: true
    })

    const method = cascadeId ? 'SendUserCascadeMessage' : 'StartCascade'
    const payload = cascadeId
      ? buildSendUserCascadeMessageReq({
          cascadeId,
          text,
          modelEnum: prefs.modelEnum,
          deliveryStrategy: MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION,
          continueExecution: !text.trim(),
          clientMessageId: messageId
        })
      : buildStartCascadeReq({
          text, modelEnum: prefs.modelEnum, capsuleId: prefs.capsuleId, agentPath: prefs.agentPath,
          clientMessageId: messageId
        })
    const response = await callAntigravityRpc(accountId, method, payload, controller.signal)
    controller.signal.throwIfAborted()
    cascadeId = parseStartCascadeResponse(response).cascadeId || cascadeId
    if (!cascadeId) throw new AntigravityRpcError(502, 'Antigravity StartCascade returned an empty cascadeId')

    run.cascadeId = cascadeId
    void streamCascadeUntilDone({
      accountId, conversationId, cascadeId, messageId, signal: controller.signal, onEvent
    }).catch((error: unknown) => {
      if (!ownsRun()) return
      const status = error instanceof AntigravityRpcError ? error.status
        : (error instanceof Error && error.name === 'TimeoutError' ? 504 : 502)
      const message = status === 504 ? 'Antigravity timed out while waiting for its response'
        : error instanceof Error ? error.message : String(error)
      onEvent({
        type: 'stream', accountId, conversationId, sessionId: cascadeId, messageId,
        text: '', done: true, error: { status, message }
      })
    }).finally(() => {
      if (activeRuns.get(accountId) === run) activeRuns.delete(accountId)
    })

    return { cascadeId, messageId }
  } catch (error) {
    onEvent({ type: 'activity', accountId, messageId, activityCode: 'idle', activityText: null, busy: false })
    if (activeRuns.get(accountId) === run) activeRuns.delete(accountId)
    throw error
  }
}

async function streamCascadeUntilDone(opts: {
  accountId: string
  conversationId: string
  cascadeId: string
  messageId: string
  signal: AbortSignal
  onEvent: (event: AntigravityTurnEvent) => void
}): Promise<void> {
  const { accountId, conversationId, cascadeId, messageId, signal, onEvent } = opts
  const steps = new Map<number, AntigravityParsedStep>()
  const streamEvent = { type: 'stream' as const, accountId, conversationId, sessionId: cascadeId, messageId }
  let progress: ReturnType<typeof extractTurnProgress> | undefined
  let lastSentText = ''
  let lastToolSig = ''
  let lastActivity = ''
  let finished = false
  let waiting = false
  let idleWithoutTurn = 0
  let resumeToken: string | undefined
  const idleDeadline = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdleDeadline = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (idleDeadline.signal.aborted || signal.aborted) return
    idleTimer = setTimeout(() => {
      idleDeadline.abort(new DOMException('Antigravity turn idle timeout', 'TimeoutError'))
    }, TURN_IDLE_TIMEOUT_MS)
    idleTimer.unref?.()
  }
  const clearIdleDeadline = () => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }
  resetIdleDeadline()
  const deadline = idleDeadline.signal

  const emitActivity = (code: string, activityText: string, busy = true) => {
    const signature = `${code}:${activityText}`
    if (signature === lastActivity) return
    lastActivity = signature
    onEvent({ type: 'activity', accountId, messageId, activityCode: code, activityText, busy })
  }
  const publishProgress = () => {
    if (!progress) return
    const signature = JSON.stringify(progress.tools)
    if (progress.text === lastSentText && signature === lastToolSig) return
    lastSentText = progress.text
    lastToolSig = signature
    onEvent({ ...streamEvent, text: progress.text, tools: progress.tools, done: false })
  }

  const applyUpdate = (update: ReturnType<typeof parseStreamUpdateResponse>) => {
    if (!update || (update.conversationId && update.conversationId !== cascadeId)) return
    resumeToken = update.resumeToken ?? resumeToken
    mergeTrajectorySteps(steps, update)
    const turn = findAntigravityTurn(steps, messageId)
    if (!turn) {
      if (update.fullyIdle || update.runStatus === CASCADE_RUN_STATUS.IDLE) idleWithoutTurn++
      else idleWithoutTurn = 0
      return
    }
    idleWithoutTurn = 0
    const { userStepIndex, nextUserStepIndex } = turn
    if (update.steps.length || !progress) {
      progress = extractTurnProgress(steps, userStepIndex, nextUserStepIndex)
      resetIdleDeadline()
    }
    const hasApproval = update.waitingStepIndices.some((index) => index > userStepIndex && index < nextUserStepIndex)
    if (hasApproval) {
      const enteringApproval = !waiting
      finished = false
      waiting = true
      clearIdleDeadline()
      if (enteringApproval) {
        emitActivity('needs_approval', 'Waiting for confirmation in Antigravity Web', false)
        onEvent({
          ...streamEvent, text: progress.text, tools: progress.tools, done: false, waitingForApproval: true
        })
      } else {
        publishProgress()
      }
      return
    }
    if (waiting) {
      waiting = false
      resetIdleDeadline()
    }
    const hasRunningTools = progress.tools.some((tool) => tool.status === 'running')
    finished =
      nextUserStepIndex < Infinity ||
      (!hasRunningTools && (update.fullyIdle || update.runStatus === CASCADE_RUN_STATUS.IDLE))
    if (!finished) {
      if (hasRunningTools || update.runStatus !== CASCADE_RUN_STATUS.IDLE) {
        resetIdleDeadline()
      }
      emitActivity(
        progress.tools.some((tool) => tool.status === 'running') ? 'tool' : 'thinking',
        progress.activityText || (progress.text ? 'Responding…' : 'Thinking…')
      )
      publishProgress()
    }
  }

  // A reconnectable stream attempt and its idle deadline include the response headers.
  const readStream = async (overall: AbortSignal) => {
    const transport = new AbortController()
    const streamSignal = AbortSignal.any([overall, transport.signal])
    const withIdleDeadline = <T>(operation: Promise<T>) =>
      withAntigravityDeadline(operation, AbortSignal.any([streamSignal, AbortSignal.timeout(STREAM_IDLE_TIMEOUT_MS)]))
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let body: ReadableStream<Uint8Array> | null = null
    try {
      const prepared = await withIdleDeadline(buildRequestHeaders(accountId))
      if (!prepared) throw new AntigravityRpcError(401, 'Not signed in to Antigravity')
      streamSignal.throwIfAborted()
      const url = `${ANTIGRAVITY_API_ORIGIN}${ANTIGRAVITY_RPC_PREFIX}/StreamAgentStateUpdates`
      const response = await withIdleDeadline(prepared.ses.fetch(url, {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: prepared.headers,
        body: JSON.stringify(buildStreamAgentStateUpdatesReq(cascadeId, resumeToken, 2)),
        signal: streamSignal
      }))
      observeServerClock(response.headers)
      body = response.body
      if (!response.ok) throw parseRpcErrorPayload(response.status, await withIdleDeadline(response.text()))
      const headerStatus = Number(response.headers.get('grpc-status') || 0)
      if (headerStatus) throw new AntigravityStreamStatusError(headerStatus, response.headers.get('grpc-message') || '')
      if (!body) throw new AntigravityRpcError(502, 'Antigravity stream has no response body')
      reader = body.getReader()
      const decoder = new TextDecoder()
      const parser = new JspbStreamBodyParser()
      const handleChunk = (chunk: string) => {
        for (const event of parser.push(chunk)) {
          if (event.kind === 'status') {
            if (event.code !== 0) throw new AntigravityStreamStatusError(event.code, event.message)
          } else {
            applyUpdate(parseStreamUpdateResponse(event.payload))
          }
        }
      }
      for (;;) {
        const { value, done } = await withIdleDeadline(reader.read())
        if (done) {
          handleChunk(decoder.decode())
          parser.finish()
          return
        }
        if (value) handleChunk(decoder.decode(value, { stream: true }))
      }
    } finally {
      transport.abort()
      if (reader) {
        try {
          void reader.cancel().catch(() => undefined)
        } finally {
          reader.releaseLock()
        }
      } else if (body && !body.locked) {
        void body.cancel().catch(() => undefined)
      }
    }
  }

  try {
    try {
      await readStream(AbortSignal.any([signal, deadline]))
    } catch (error) {
      if (error instanceof AntigravityStreamStatusError ||
          (error instanceof AntigravityRpcError && (error.grpcCode || error.status === 401 || error.status === 403))) {
        if (error instanceof AntigravityRpcError && !signal.aborted) {
          const outcome = error.status === 401 ? 'unauthorized' : error.status === 403 ? 'forbidden' : 'error'
          await logRpcDiagnostic(accountId, 'stream', 'StreamAgentStateUpdates', outcome, error).catch(() => undefined)
        }
        throw error
      }
      // Verify completion with GetConversation if the streaming transport ended early.
      finished = false
    }

    let pollFailures = 0
    while (!finished) {
      signal.throwIfAborted()
      const pollSignal = waiting
        ? AbortSignal.any([signal, AbortSignal.timeout(35_000)])
        : AbortSignal.any([signal, deadline])
      pollSignal.throwIfAborted()
      await sleep(waiting ? 5_000 : 1_200, undefined, { signal: pollSignal })
      try {
        const snapshot = await withAntigravityDeadline(
          callAntigravityRpc(accountId, 'GetConversation', buildGetConversationReq(cascadeId, 2), pollSignal),
          pollSignal
        )
        applyUpdate(parseGetConversationResponse(snapshot))
        pollFailures = 0
      } catch (error) {
        if (signal.aborted || (error instanceof AntigravityRpcError &&
            (error.grpcCode || error.status === 401 || error.status === 403))) throw error
        if (!waiting && (++pollFailures >= 5 || deadline.aborted)) throw deadline.reason ?? error
      }
      if (idleWithoutTurn >= 4) {
        throw new AntigravityRpcError(502, 'Antigravity did not return the submitted user step')
      }
    }
    signal.throwIfAborted()
    onEvent({ ...streamEvent, text: progress?.text ?? '', tools: progress?.tools, done: true })
  } finally {
    clearIdleDeadline()
  }
}
