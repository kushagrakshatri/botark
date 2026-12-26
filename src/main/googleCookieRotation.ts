/**
 * Shared Google session cookie rotation (`accounts.google.com/RotateCookies`)
 * and per-account keepalive timer registry for Electron main-process clients
 * (Antigravity and Gemini Web).
 *
 * Google's first-party web apps embed `accounts.google.com/RotateCookiesPage`,
 * which periodically POSTs to `accounts.google.com/RotateCookies` to refresh
 * short-lived `__Secure-1PSIDTS` / `__Secure-3PSIDTS` timestamp cookies.
 *
 * Security invariant: NEVER log cookie values, Set-Cookie headers, or tokens.
 */

export const GOOGLE_ROTATE_COOKIES_URL = 'https://accounts.google.com/RotateCookies'
export const GOOGLE_ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]'
export const GOOGLE_ACCOUNTS_COOKIE_NAMES = ['__Host-1PLSID', '__Host-3PLSID', 'LSID', '__Host-GAPS'] as const
export const GOOGLE_PSIDTS_COOKIE_NAMES = ['__Secure-1PSIDTS', '__Secure-3PSIDTS'] as const
export const GOOGLE_COOKIE_ROTATION_INTERVAL_MS = 12 * 60_000
export const GOOGLE_COOKIE_ROTATION_COOLDOWN_MS = 60_000

const GOOGLE_ACCOUNTS_ORIGIN = 'https://accounts.google.com'
const GOOGLE_ROTATE_COOKIES_DEFAULT_TIMEOUT_MS = 10_000
const ACCOUNTS_LOGIN_COOKIE_NAMES: ReadonlySet<string> = new Set([
  'LSID',
  '__Host-1PLSID',
  '__Host-3PLSID'
])
const ACCOUNTS_HOST_SCOPED_SESSION_NAMES: ReadonlySet<string> = new Set([
  'SID',
  '__Secure-1PSID'
])

export interface GoogleCookieRecord {
  name: string
  value: string
  domain?: string
  hostOnly?: boolean
}

export interface GoogleCookieRotationSession {
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  cookies: {
    get: (filter: { url?: string; name?: string }) => Promise<GoogleCookieRecord[]>
    flushStore?: () => Promise<void>
  }
}

export interface RotateGoogleSessionCookiesParams {
  ses: GoogleCookieRotationSession
  origin: string
  userAgent: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface GoogleCookieRotationResult {
  attempted: boolean
  rotated: boolean
  httpStatus?: number
  hasAccountsCookie: boolean
  error?: string
}

function hasAccountsLoginCookie(cookies: ReadonlyArray<GoogleCookieRecord>): boolean {
  for (const cookie of cookies) {
    if (!cookie.name || !cookie.value) continue
    if (ACCOUNTS_LOGIN_COOKIE_NAMES.has(cookie.name)) return true
    if (ACCOUNTS_HOST_SCOPED_SESSION_NAMES.has(cookie.name)) {
      const normalizedDomain = cookie.domain?.toLowerCase()
      const isAccountsHost = normalizedDomain === 'accounts.google.com' && cookie.hostOnly !== false
      if (isAccountsHost) return true
    }
  }
  return false
}

export async function hasGoogleAccountsCookies(ses: GoogleCookieRotationSession): Promise<boolean> {
  try {
    const cookies = await ses.cookies.get({ url: GOOGLE_ACCOUNTS_ORIGIN })
    return hasAccountsLoginCookie(cookies)
  } catch {
    return false
  }
}

function extractPsidtsSnapshot(
  cookieGroups: ReadonlyArray<ReadonlyArray<GoogleCookieRecord>>
): Map<string, string> {
  const snapshot = new Map<string, string>()
  for (const group of cookieGroups) {
    for (const cookie of group) {
      if (
        cookie.value &&
        (GOOGLE_PSIDTS_COOKIE_NAMES as readonly string[]).includes(cookie.name)
      ) {
        snapshot.set(cookie.name, cookie.value)
      }
    }
  }
  return snapshot
}

function responseHasSetCookieHeader(headers: Headers): boolean {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().length > 0
  }
  return Boolean(headers.get('set-cookie'))
}

function didPsidtsChange(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): boolean {
  for (const name of GOOGLE_PSIDTS_COOKIE_NAMES) {
    const afterVal = after.get(name)
    if (afterVal && afterVal !== before.get(name)) {
      return true
    }
  }
  return false
}

async function safeFlushCookieStore(ses: GoogleCookieRotationSession): Promise<void> {
  if (typeof ses.cookies?.flushStore !== 'function') return
  try {
    await ses.cookies.flushStore()
  } catch {
    /* best-effort persistence */
  }
}

export async function rotateGoogleSessionCookies(
  params: RotateGoogleSessionCookiesParams
): Promise<GoogleCookieRotationResult> {
  const { ses, origin, userAgent, signal, timeoutMs = GOOGLE_ROTATE_COOKIES_DEFAULT_TIMEOUT_MS } = params

  let accountsCookies: GoogleCookieRecord[] = []
  let originCookies: GoogleCookieRecord[] = []
  try {
    ;[accountsCookies, originCookies] = await Promise.all([
      ses.cookies.get({ url: GOOGLE_ACCOUNTS_ORIGIN }).catch(() => []),
      ses.cookies.get({ url: origin }).catch(() => [])
    ])
  } catch {
    /* treat as empty cookie jars */
  }

  const hasAccountsCookie = hasAccountsLoginCookie(accountsCookies)
  const beforePsidts = extractPsidtsSnapshot([accountsCookies, originCookies])

  if (signal?.aborted) {
    return {
      attempted: false,
      rotated: false,
      hasAccountsCookie,
      error: 'aborted'
    }
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  try {
    const res = await ses.fetch(GOOGLE_ROTATE_COOKIES_URL, {
      method: 'POST',
      credentials: 'include',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        Origin: GOOGLE_ACCOUNTS_ORIGIN,
        Referer: `${GOOGLE_ACCOUNTS_ORIGIN}/RotateCookiesPage?origin=${encodeURIComponent(origin)}`,
        'User-Agent': userAgent
      },
      body: GOOGLE_ROTATE_COOKIES_BODY,
      signal: effectiveSignal
    })

    const httpStatus = res.status
    const hasSetCookie = responseHasSetCookieHeader(res.headers)
    void res.body?.cancel().catch(() => undefined)

    const [afterAccountsCookies, afterOriginCookies] = await Promise.all([
      ses.cookies.get({ url: GOOGLE_ACCOUNTS_ORIGIN }).catch(() => []),
      ses.cookies.get({ url: origin }).catch(() => [])
    ])
    const afterPsidts = extractPsidtsSnapshot([afterAccountsCookies, afterOriginCookies])
    const psidtsChanged = didPsidtsChange(beforePsidts, afterPsidts)

    const rotated = res.ok && (hasSetCookie || psidtsChanged)
    if (rotated) {
      await safeFlushCookieStore(ses)
    }

    return {
      attempted: true,
      rotated,
      httpStatus,
      hasAccountsCookie
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === 'TimeoutError'
          ? 'timeout'
          : error.name === 'AbortError'
            ? 'aborted'
            : error.message
        : String(error)
    return {
      attempted: true,
      rotated: false,
      hasAccountsCookie,
      error: message
    }
  }
}

export interface GoogleCookieKeepaliveRegistry {
  ensureKeepalive: (accountId: string, rotateFn: () => Promise<unknown>) => void
  stopKeepalive: (accountId: string) => void
  stopAll: () => void
  shouldAttemptOnDemandRotation: (accountId: string, now?: number) => boolean
  markRotationAttempted: (accountId: string, now?: number) => void
  clearCooldown: (accountId: string) => void
}

export interface GoogleCookieKeepaliveOptions {
  intervalMs?: number
  cooldownMs?: number
}

export function createGoogleCookieKeepaliveRegistry(
  options?: GoogleCookieKeepaliveOptions
): GoogleCookieKeepaliveRegistry {
  const intervalMs = options?.intervalMs ?? GOOGLE_COOKIE_ROTATION_INTERVAL_MS
  const cooldownMs = options?.cooldownMs ?? GOOGLE_COOKIE_ROTATION_COOLDOWN_MS

  interface KeepaliveEntry {
    timer: ReturnType<typeof setInterval>
    rotateFn: () => Promise<unknown>
    inFlight?: Promise<unknown>
  }

  const entries = new Map<string, KeepaliveEntry>()
  const lastAttemptAt = new Map<string, number>()

  const ensureKeepalive = (accountId: string, rotateFn: () => Promise<unknown>): void => {
    const existing = entries.get(accountId)
    if (existing) {
      existing.rotateFn = rotateFn
      return
    }
    const entry: KeepaliveEntry = {
      rotateFn,
      timer: setInterval(() => {
        if (entry.inFlight) return
        let pending: Promise<unknown>
        try {
          pending = Promise.resolve(entry.rotateFn())
        } catch {
          return
        }
        const run = pending
          .catch(() => undefined)
          .finally(() => {
            if (entry.inFlight === run) entry.inFlight = undefined
          })
        entry.inFlight = run
      }, intervalMs)
    }
    entry.timer.unref?.()
    entries.set(accountId, entry)
  }

  const stopKeepalive = (accountId: string): void => {
    const entry = entries.get(accountId)
    if (!entry) return
    clearInterval(entry.timer)
    entries.delete(accountId)
  }

  const stopAll = (): void => {
    for (const entry of entries.values()) {
      clearInterval(entry.timer)
    }
    entries.clear()
    lastAttemptAt.clear()
  }

  const shouldAttemptOnDemandRotation = (accountId: string, now = Date.now()): boolean => {
    const previous = lastAttemptAt.get(accountId)
    if (previous === undefined) return true
    return now - previous >= cooldownMs
  }

  const markRotationAttempted = (accountId: string, now = Date.now()): void => {
    lastAttemptAt.set(accountId, now)
  }

  const clearCooldown = (accountId: string): void => {
    lastAttemptAt.delete(accountId)
  }

  return {
    ensureKeepalive,
    stopKeepalive,
    stopAll,
    shouldAttemptOnDemandRotation,
    markRotationAttempted,
    clearCooldown
  }
}
