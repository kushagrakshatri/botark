import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GOOGLE_COOKIE_ROTATION_COOLDOWN_MS,
  GOOGLE_COOKIE_ROTATION_INTERVAL_MS,
  GOOGLE_ROTATE_COOKIES_URL
} from '../googleCookieRotation'
import {
  ANTIGRAVITY_API_ORIGIN,
  ANTIGRAVITY_ORIGIN
} from './antigravityProtocol'

type CookieEntry = { name: string; value: string; domain?: string; hostOnly?: boolean }

const {
  fetchMock,
  getCookiesMock,
  flushStoreMock,
  browserWindowEvents,
  webContentsEvents,
  cookieListeners,
  createdWindows
} = vi.hoisted(() => {
  const browserWindowEvents = new Map<string, Array<(...args: unknown[]) => void>>()
  const webContentsEvents = new Map<string, Array<(...args: unknown[]) => void>>()
  const cookieListeners = new Set<(...args: unknown[]) => void>()
  const createdWindows: Array<{
    destroy: ReturnType<typeof vi.fn>
    isDestroyed: ReturnType<typeof vi.fn>
    loadURL: ReturnType<typeof vi.fn>
  }> = []
  return {
    fetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
    getCookiesMock: vi.fn<(filter: { url?: string }) => Promise<CookieEntry[]>>(),
    flushStoreMock: vi.fn(async () => undefined),
    browserWindowEvents,
    webContentsEvents,
    cookieListeners,
    createdWindows
  }
})

vi.mock('electron', () => {
  class MockBrowserWindow {
    private destroyed = false
    destroy = vi.fn(() => {
      this.destroyed = true
      for (const listener of browserWindowEvents.get('closed') ?? []) listener()
    })
    isDestroyed = vi.fn(() => this.destroyed)
    show = vi.fn()
    focus = vi.fn()
    close = vi.fn(() => this.destroy())
    loadURL = vi.fn(async () => undefined)
    webContents = {
      isDestroyed: () => this.destroyed,
      setUserAgent: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => ANTIGRAVITY_ORIGIN),
      executeJavaScript: vi.fn(async () => false),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const list = webContentsEvents.get(event) ?? []
        list.push(cb)
        webContentsEvents.set(event, list)
      }),
      session: {}
    }
    on = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      const list = browserWindowEvents.get(event) ?? []
      list.push(cb)
      browserWindowEvents.set(event, list)
    })
    constructor() {
      createdWindows.push(this)
    }
  }
  return {
    BrowserWindow: MockBrowserWindow,
    shell: { openExternal: vi.fn(async () => undefined) },
    session: {
      fromPartition: () => ({
        fetch: fetchMock,
        getUserAgent: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/147.0.0.0 Safari/537.36',
        webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
        cookies: {
          get: async (filter: { url?: string }) =>
            filter.url?.includes('.invalid') ? [] : getCookiesMock(filter),
          set: async () => undefined,
          remove: async () => undefined,
          flushStore: flushStoreMock,
          on: (_ev: string, cb: (...args: unknown[]) => void) => cookieListeners.add(cb),
          off: (_ev: string, cb: (...args: unknown[]) => void) => cookieListeners.delete(cb)
        }
      })
    }
  }
})
vi.mock('../muse/accountProxy', () => ({
  applyProxyToPartition: async () => undefined,
  loadProxyConfig: async () => ({ mode: 'direct' })
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../appIcon', () => ({ getAppWindowIcon: () => undefined }))
vi.mock('../googleOAuthUaGuard', () => ({
  attachGoogleOAuthWebContentsGuard: vi.fn(),
  buildGoogleFallbackBannerScript: vi.fn(() => ''),
  buildGoogleFirefoxCompatUa: vi.fn(() => 'Mozilla/5.0 Firefox/140.0'),
  cleanChromeUserAgentForGoogle: vi.fn((ua: string) => ua),
  GOOGLE_BLOCK_CHECK_SCRIPT: '',
  installGoogleOAuthHeaderGuard: vi.fn(),
  isGoogleAuthHostUrl: vi.fn(() => false),
  isGoogleBlockedOrPasskeyText: vi.fn(() => false),
  isGoogleFirefoxCompatMode: vi.fn(() => false),
  setGoogleFirefoxCompatMode: vi.fn()
}))

import {
  callAntigravityRpc,
  cancelAllAntigravityRuns,
  clearAntigravityAccountState,
  probeAntigravitySession
} from './antigravityClient'
import {
  closeAntigravityLoginWindow,
  onAntigravityLoginEvent,
  openAntigravityLoginWindow
} from './antigravityLogin'

function sessionInvalid401(): Response {
  return Response.json(
    [
      16,
      'Request had invalid authentication credentials.',
      [['type.googleapis.com/google.rpc.ErrorInfo', ['SESSION_COOKIE_INVALID', 'googleapis.com', []]]]
    ],
    { status: 401 }
  )
}

function userProfile200(email = 'alice@example.com'): Response {
  return Response.json([email, 'pro', 'Google AI Pro'])
}

describe('Antigravity cookie rotation & 401 auto-recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'))
    fetchMock.mockReset()
    getCookiesMock.mockReset()
    flushStoreMock.mockClear()
    browserWindowEvents.clear()
    webContentsEvents.clear()
    cookieListeners.clear()
    createdWindows.length = 0
    clearAntigravityAccountState('ag-acct')
    clearAntigravityAccountState('ag-login')
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    cancelAllAntigravityRuns('*')
    closeAntigravityLoginWindow('ag-login')
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('rotates cookies on 401 SESSION_COOKIE_INVALID, rebuilds SAPISIDHASH, and retries ONCE to succeed', async () => {
    let sapisid = 'SAPISID_V1'
    let psidts = 'PSIDTS_V1'
    getCookiesMock.mockImplementation(async (filter) => {
      if (filter.url === 'https://accounts.google.com') {
        return [{ name: '__Host-1PLSID', value: 'LSID_VAL', domain: 'accounts.google.com', hostOnly: true }]
      }
      return [
        { name: 'SAPISID', value: sapisid, domain: '.google.com', hostOnly: false },
        { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false },
        { name: '__Secure-1PSIDTS', value: psidts, domain: '.google.com', hostOnly: false }
      ]
    })

    let rpcAttempt = 0
    const seenAuthHeaders: string[] = []
    fetchMock.mockImplementation(async (url, init) => {
      if (url === GOOGLE_ROTATE_COOKIES_URL) {
        sapisid = 'SAPISID_V2'
        psidts = 'PSIDTS_V2'
        return new Response('["1"]', {
          status: 200,
          headers: { 'set-cookie': '__Secure-1PSIDTS=PSIDTS_V2; Domain=.google.com; Path=/; Secure' }
        })
      }
      seenAuthHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      rpcAttempt++
      if (rpcAttempt === 1) return sessionInvalid401()
      return Response.json([['model-1']])
    })

    const result = await callAntigravityRpc('ag-acct', 'StartCascade', ['hello'])
    expect(result).toEqual([['model-1']])
    expect(rpcAttempt).toBe(2)
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([
      `${ANTIGRAVITY_API_ORIGIN}/$rpc/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StartCascade`,
      GOOGLE_ROTATE_COOKIES_URL,
      `${ANTIGRAVITY_API_ORIGIN}/$rpc/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StartCascade`
    ])
    // Authorization header was rebuilt from fresh partition cookies after rotation.
    expect(seenAuthHeaders).toHaveLength(2)
    expect(seenAuthHeaders[0]).not.toBe(seenAuthHeaders[1])
    expect(flushStoreMock).toHaveBeenCalledOnce()
  })

  it('never retries StartCascade on 503 errors', async () => {
    getCookiesMock.mockResolvedValue([
      { name: 'SAPISID', value: 'SAPISID_V1' },
      { name: '__Secure-1PSID', value: 'PSID_VAL' }
    ])
    fetchMock.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }))

    await expect(callAntigravityRpc('ag-acct', 'StartCascade', ['hello'])).rejects.toMatchObject({ status: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('prevents infinite retry loops via cooldown when RotateCookies fails or returns 401', async () => {
    getCookiesMock.mockResolvedValue([
      { name: 'SAPISID', value: 'SAPISID_V1' },
      { name: '__Secure-1PSID', value: 'PSID_VAL' }
    ])
    fetchMock.mockImplementation(async (url) => {
      if (url === GOOGLE_ROTATE_COOKIES_URL) {
        return new Response('Unauthorized', { status: 401 })
      }
      return sessionInvalid401()
    })

    // First call attempts RotateCookies once and fails without retrying RPC.
    await expect(callAntigravityRpc('ag-acct', 'ListAvailableModels')).rejects.toMatchObject({ status: 401 })
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(1)

    // Second call within 60s cooldown must NOT call RotateCookies again.
    vi.advanceTimersByTime(10_000)
    await expect(callAntigravityRpc('ag-acct', 'ListAvailableModels')).rejects.toMatchObject({ status: 401 })
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(1)

    // After 60s cooldown expires, on-demand rotation is permitted again.
    vi.advanceTimersByTime(GOOGLE_COOKIE_ROTATION_COOLDOWN_MS)
    await expect(callAntigravityRpc('ag-acct', 'ListAvailableModels')).rejects.toMatchObject({ status: 401 })
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(2)
  })

  it('starts background 12-minute keepalive on successful probe and stops it on clearAntigravityAccountState', async () => {
    getCookiesMock.mockImplementation(async (filter) =>
      filter.url === 'https://accounts.google.com'
        ? [{ name: '__Host-1PLSID', value: 'LSID_VAL', domain: 'accounts.google.com', hostOnly: true }]
        : [
            { name: 'SAPISID', value: 'SAPISID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false }
          ]
    )
    fetchMock.mockImplementation(async (url) => {
      if (url === GOOGLE_ROTATE_COOKIES_URL) {
        return new Response('["1"]', {
          status: 200,
          headers: { 'set-cookie': '__Secure-1PSIDTS=NEW_VAL; Path=/; Secure' }
        })
      }
      return userProfile200()
    })

    const probe = await probeAntigravitySession('ag-acct')
    expect(probe.signedIn).toBe(true)
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(GOOGLE_COOKIE_ROTATION_INTERVAL_MS)
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(1)

    clearAntigravityAccountState('ag-acct')
    await vi.advanceTimersByTimeAsync(GOOGLE_COOKIE_ROTATION_INTERVAL_MS * 2)
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(1)
  })

  it('surfaces missing accounts.google.com rotation-cookie hint on 401 when hasAccountsCookie is false', async () => {
    getCookiesMock.mockImplementation(async () => [
      { name: 'SAPISID', value: 'SAPISID_VAL', domain: '.google.com', hostOnly: false },
      { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false }
    ])
    fetchMock.mockImplementation(async (url) => {
      if (url === GOOGLE_ROTATE_COOKIES_URL) return new Response('Unauthorized', { status: 401 })
      return sessionInvalid401()
    })

    const probe = await probeAntigravitySession('ag-acct')
    expect(probe.signedIn).toBe(false)
    if (!probe.signedIn) {
      expect(probe.reason).toBe('unauthorized')
      expect(probe.message).toContain('accounts.google.com')
      expect(probe.message).toContain('__Host-1PLSID')
      expect(probe.message).toContain('LSID')
    }
  })

  it('recovers probeAntigravitySession after RotateCookies refreshes stale cookies', async () => {
    let rotated = false
    getCookiesMock.mockImplementation(async (filter) =>
      filter.url === 'https://accounts.google.com'
        ? [{ name: '__Host-1PLSID', value: 'LSID_VAL', domain: 'accounts.google.com', hostOnly: true }]
        : [
            { name: 'SAPISID', value: 'SAPISID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Secure-1PSIDTS', value: rotated ? 'PSIDTS_FRESH' : 'PSIDTS_STALE', domain: '.google.com', hostOnly: false }
          ]
    )
    fetchMock.mockImplementation(async (url) => {
      if (url === GOOGLE_ROTATE_COOKIES_URL) {
        rotated = true
        return new Response('["1"]', { status: 200 })
      }
      return rotated ? userProfile200('recovered@example.com') : sessionInvalid401()
    })

    const probe = await probeAntigravitySession('ag-acct')
    expect(probe).toEqual({
      signedIn: true,
      profile: { email: 'recovered@example.com' }
    })
    expect(fetchMock.mock.calls.filter(([u]) => u === GOOGLE_ROTATE_COOKIES_URL)).toHaveLength(1)
  })

  it('flushes cookie store before destroying the login window on successful interactive sign-in', async () => {
    const events: unknown[] = []
    const unsubscribe = onAntigravityLoginEvent((ev) => events.push(ev))

    let signedIn = false
    getCookiesMock.mockImplementation(async () =>
      signedIn
        ? [
            { name: 'SAPISID', value: 'SAPISID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Host-1PLSID', value: 'LSID_VAL', domain: 'accounts.google.com', hostOnly: true }
          ]
        : []
    )
    const callOrder: string[] = []
    flushStoreMock.mockImplementation(async () => {
      callOrder.push('flushStore')
    })
    fetchMock.mockImplementation(async () => (signedIn ? userProfile200('dev@example.com') : sessionInvalid401()))

    await openAntigravityLoginWindow('ag-login')
    expect(createdWindows).toHaveLength(1)
    const win = createdWindows[0]!
    const origDestroy = win.destroy.getMockImplementation() as (() => void) | undefined
    win.destroy.mockImplementation(() => {
      callOrder.push('destroy')
      origDestroy?.()
    })

    // Simulate Google sign-in completing and triggering the cookie change event.
    signedIn = true
    for (const cb of cookieListeners) {
      cb({}, { name: 'SAPISID' }, 'explicit', false)
    }

    await vi.waitFor(() => {
      expect(events).toHaveLength(1)
    })

    expect(flushStoreMock).toHaveBeenCalledOnce()
    expect(win.destroy).toHaveBeenCalledOnce()
    expect(callOrder).toEqual(['flushStore', 'destroy'])
    expect(events[0]).toMatchObject({ accountId: 'ag-login', signedIn: true, handle: 'dev@example.com' })
    unsubscribe()
  })

  it('flushes cookie store inside the closed fallback handler when user closes the window after signing in', async () => {
    const events: unknown[] = []
    const unsubscribe = onAntigravityLoginEvent((ev) => events.push(ev))

    let signedIn = false
    getCookiesMock.mockImplementation(async () =>
      signedIn
        ? [
            { name: 'SAPISID', value: 'SAPISID_VAL', domain: '.google.com', hostOnly: false },
            { name: '__Secure-1PSID', value: 'PSID_VAL', domain: '.google.com', hostOnly: false },
            { name: 'LSID', value: 'LSID_VAL', domain: 'accounts.google.com', hostOnly: true }
          ]
        : []
    )
    fetchMock.mockImplementation(async () => (signedIn ? userProfile200('closed@example.com') : sessionInvalid401()))

    await openAntigravityLoginWindow('ag-login')
    expect(createdWindows).toHaveLength(1)

    // User completes login and manually closes window before poll/cookie trigger settles.
    signedIn = true
    for (const listener of browserWindowEvents.get('closed') ?? []) listener()

    await vi.waitFor(() => {
      expect(events).toHaveLength(1)
    })

    expect(flushStoreMock).toHaveBeenCalledOnce()
    expect(events[0]).toMatchObject({ accountId: 'ag-login', signedIn: true, handle: 'closed@example.com' })
    unsubscribe()
  })
})
