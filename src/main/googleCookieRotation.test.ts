import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createGoogleCookieKeepaliveRegistry,
  GOOGLE_COOKIE_ROTATION_COOLDOWN_MS,
  GOOGLE_COOKIE_ROTATION_INTERVAL_MS,
  GOOGLE_ROTATE_COOKIES_BODY,
  GOOGLE_ROTATE_COOKIES_URL,
  hasGoogleAccountsCookies,
  rotateGoogleSessionCookies,
  type GoogleCookieRecord,
  type GoogleCookieRotationSession
} from './googleCookieRotation'

function createMockSession(opts?: {
  cookiesByUrl?: (url: string) => GoogleCookieRecord[]
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
}) {
  const flushStore = vi.fn(async () => undefined)
  const fetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
    opts?.fetchImpl ?? (async () => new Response('["1"]', { status: 200 }))
  )
  const get = vi.fn(async (filter: { url?: string; name?: string }) =>
    opts?.cookiesByUrl ? opts.cookiesByUrl(filter.url ?? '') : []
  )
  const ses: GoogleCookieRotationSession = {
    fetch,
    cookies: { get, flushStore }
  }
  return { ses, fetch, get, flushStore }
}

describe('hasGoogleAccountsCookies', () => {
  it('returns true when LSID, __Host-1PLSID, or __Host-3PLSID is present on accounts.google.com', async () => {
    for (const name of ['LSID', '__Host-1PLSID', '__Host-3PLSID']) {
      const { ses } = createMockSession({
        cookiesByUrl: (url) => (url === 'https://accounts.google.com' ? [{ name, value: 'SECRET_VAL' }] : [])
      })
      await expect(hasGoogleAccountsCookies(ses)).resolves.toBe(true)
    }
  })

  it('returns false for cURL-only .google.com SID / __Secure-1PSID cookies without accounts host cookies', async () => {
    const { ses } = createMockSession({
      cookiesByUrl: () => [
        { name: 'SID', value: 'SECRET_SID', domain: '.google.com', hostOnly: false },
        { name: '__Secure-1PSID', value: 'SECRET_1PSID', domain: '.google.com', hostOnly: false },
        { name: '__Host-GAPS', value: 'SECRET_GAPS', domain: 'accounts.google.com', hostOnly: true }
      ]
    })
    await expect(hasGoogleAccountsCookies(ses)).resolves.toBe(false)
  })

  it('returns true for host-scoped SID / __Secure-1PSID specifically on accounts.google.com', async () => {
    const { ses } = createMockSession({
      cookiesByUrl: () => [
        { name: '__Secure-1PSID', value: 'SECRET_1PSID', domain: 'accounts.google.com', hostOnly: true }
      ]
    })
    await expect(hasGoogleAccountsCookies(ses)).resolves.toBe(true)
  })

  it('returns false without throwing when cookie lookup rejects', async () => {
    const { ses, get } = createMockSession()
    get.mockRejectedValueOnce(new Error('cookie store locked'))
    await expect(hasGoogleAccountsCookies(ses)).resolves.toBe(false)
  })
})

describe('rotateGoogleSessionCookies', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('sends POST RotateCookies with expected headers/origin/referer/body, detects Set-Cookie, flushes store, and logs zero secrets', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const { ses, fetch, flushStore } = createMockSession({
      cookiesByUrl: (url) =>
        url === 'https://accounts.google.com'
          ? [{ name: '__Host-1PLSID', value: 'SECRET_1PLSID_VALUE' }]
          : [{ name: '__Secure-1PSIDTS', value: 'SECRET_PSIDTS_OLD' }],
      fetchImpl: async () =>
        new Response('["1"]', {
          status: 200,
          headers: { 'set-cookie': '__Secure-1PSIDTS=SECRET_PSIDTS_NEW; Domain=.google.com; Path=/; Secure; HttpOnly' }
        })
    })

    const result = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://antigravity.google.com',
      userAgent: 'Mozilla/5.0 Chrome/147.0.0.0 Safari/537.36'
    })

    expect(result).toEqual({
      attempted: true,
      rotated: true,
      httpStatus: 200,
      hasAccountsCookie: true
    })
    expect(flushStore).toHaveBeenCalledOnce()

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(GOOGLE_ROTATE_COOKIES_URL)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('include')
    expect(init?.body).toBe(GOOGLE_ROTATE_COOKIES_BODY)
    const headers = new Headers(init?.headers)
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(headers.get('Accept')).toBe('*/*')
    expect(headers.get('Origin')).toBe('https://accounts.google.com')
    expect(headers.get('Referer')).toBe(
      'https://accounts.google.com/RotateCookiesPage?origin=https%3A%2F%2Fantigravity.google.com'
    )
    expect(headers.get('User-Agent')).toBe('Mozilla/5.0 Chrome/147.0.0.0 Safari/537.36')

    const allLogs = [...logSpy.mock.calls, ...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map(String)
      .join('\n')
    expect(allLogs).not.toContain('SECRET_')
  })

  it('detects rotation when __Secure-1PSIDTS changes in ses.cookies even if Set-Cookie is hidden by Fetch API', async () => {
    let psidts = 'SECRET_PSIDTS_V1'
    const { ses, flushStore } = createMockSession({
      cookiesByUrl: (url) =>
        url === 'https://accounts.google.com'
          ? [{ name: 'LSID', value: 'SECRET_LSID' }]
          : [{ name: '__Secure-1PSIDTS', value: psidts }],
      fetchImpl: async () => {
        psidts = 'SECRET_PSIDTS_V2'
        return new Response('["1"]', { status: 200 })
      }
    })

    const result = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://gemini.google.com',
      userAgent: 'Mozilla/5.0 Chrome/147.0.0.0'
    })

    expect(result).toEqual({
      attempted: true,
      rotated: true,
      httpStatus: 200,
      hasAccountsCookie: true
    })
    expect(flushStore).toHaveBeenCalledOnce()
  })

  it('returns rotated=false and skips flushStore on HTTP 401 or unchanged HTTP 200 without throwing', async () => {
    const { ses, flushStore, fetch } = createMockSession({
      cookiesByUrl: () => [{ name: '__Secure-1PSIDTS', value: 'SECRET_STATIC' }],
      fetchImpl: async () => new Response('Unauthorized', { status: 401 })
    })

    const failed = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://antigravity.google.com',
      userAgent: 'Mozilla/5.0'
    })
    expect(failed).toEqual({
      attempted: true,
      rotated: false,
      httpStatus: 401,
      hasAccountsCookie: false
    })
    expect(flushStore).not.toHaveBeenCalled()

    fetch.mockResolvedValueOnce(new Response('["0"]', { status: 200 }))
    const unchanged = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://antigravity.google.com',
      userAgent: 'Mozilla/5.0'
    })
    expect(unchanged).toEqual({
      attempted: true,
      rotated: false,
      httpStatus: 200,
      hasAccountsCookie: false
    })
    expect(flushStore).not.toHaveBeenCalled()
  })

  it('handles network errors and pre-aborted signals gracefully without throwing', async () => {
    const { ses, fetch } = createMockSession({
      fetchImpl: async () => {
        throw new Error('net::ERR_CONNECTION_RESET')
      }
    })

    const netErr = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://antigravity.google.com',
      userAgent: 'Mozilla/5.0'
    })
    expect(netErr).toEqual({
      attempted: true,
      rotated: false,
      hasAccountsCookie: false,
      error: 'net::ERR_CONNECTION_RESET'
    })

    fetch.mockClear()
    const controller = new AbortController()
    controller.abort()
    const aborted = await rotateGoogleSessionCookies({
      ses,
      origin: 'https://antigravity.google.com',
      userAgent: 'Mozilla/5.0',
      signal: controller.signal
    })
    expect(aborted).toEqual({
      attempted: false,
      rotated: false,
      hasAccountsCookie: false,
      error: 'aborted'
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('createGoogleCookieKeepaliveRegistry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs keepalive on the 12-minute interval, deduplicates timers and overlapping runs, and tears down cleanly', async () => {
    const registry = createGoogleCookieKeepaliveRegistry()
    let resolveInFlight!: () => void
    let calls = 0
    const rotateFn = vi.fn(() => {
      calls++
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveInFlight = resolve
        })
      }
      return Promise.resolve()
    })

    registry.ensureKeepalive('acct-1', rotateFn)
    registry.ensureKeepalive('acct-1', rotateFn) // must not schedule a second interval

    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_INTERVAL_MS)
    expect(rotateFn).toHaveBeenCalledTimes(1)

    // Still in-flight: next tick must be deduplicated.
    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_INTERVAL_MS)
    expect(rotateFn).toHaveBeenCalledTimes(1)

    resolveInFlight()
    await Promise.resolve()
    await Promise.resolve()

    // Next tick runs normally once previous finished.
    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_INTERVAL_MS)
    expect(rotateFn).toHaveBeenCalledTimes(2)

    registry.stopKeepalive('acct-1')
    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_INTERVAL_MS * 3)
    expect(rotateFn).toHaveBeenCalledTimes(2)
  })

  it('enforces the 60s on-demand rotation cooldown and clears via clearCooldown / stopAll', () => {
    const registry = createGoogleCookieKeepaliveRegistry()
    const t0 = Date.now()

    expect(registry.shouldAttemptOnDemandRotation('acct-1', t0)).toBe(true)
    registry.markRotationAttempted('acct-1', t0)
    expect(registry.shouldAttemptOnDemandRotation('acct-1', t0 + 10_000)).toBe(false)
    expect(registry.shouldAttemptOnDemandRotation('acct-1', t0 + GOOGLE_COOKIE_ROTATION_COOLDOWN_MS - 1)).toBe(false)
    expect(registry.shouldAttemptOnDemandRotation('acct-1', t0 + GOOGLE_COOKIE_ROTATION_COOLDOWN_MS)).toBe(true)
    expect(registry.shouldAttemptOnDemandRotation('acct-2', t0 + 1_000)).toBe(true)

    registry.clearCooldown('acct-1')
    expect(registry.shouldAttemptOnDemandRotation('acct-1', t0 + 1_000)).toBe(true)

    const fn1 = vi.fn(async () => undefined)
    const fn2 = vi.fn(async () => undefined)
    registry.ensureKeepalive('acct-1', fn1)
    registry.ensureKeepalive('acct-2', fn2)
    registry.markRotationAttempted('acct-2', t0)

    registry.stopAll()
    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_INTERVAL_MS * 2)
    expect(fn1).not.toHaveBeenCalled()
    expect(fn2).not.toHaveBeenCalled()
    expect(registry.shouldAttemptOnDemandRotation('acct-2', t0 + 1_000)).toBe(true)
  })
})
