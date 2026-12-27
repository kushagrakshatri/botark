import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn()
  }
}))

import { HARK_PANEL_FRAME_SCRIPT_URL } from '@shared/harkHomeCards'
import {
  HARK_PANEL_CSP,
  HARK_PANEL_FRAME_HTML,
  HARK_PANEL_FRAME_URL,
  HARK_PANEL_SCHEME,
  HARK_PANEL_SCHEME_PRIVILEGE,
  handleHarkPanelRequest,
  registerHarkPanelProtocol,
  registerHarkPanelScheme
} from './harkPanelProtocol'
import {
  clearHarkStyleSheetCache,
  fetchHarkStyleSheet,
  HARK_STYLESHEET_ACCEPT_HEADER
} from './harkPanelFetch'
import {
  appendSurfaceShapeLine,
  summarizeSurfaceShape
} from '../surfacesDebugLog'

describe('harkPanelProtocol', () => {
  afterEach(() => {
    clearHarkStyleSheetCache()
    vi.restoreAllMocks()
  })

  it('registers hark-panel as a privileged standard secure scheme without fetch API', () => {
    const registerSchemesAsPrivileged = vi.fn()
    registerHarkPanelScheme({ registerSchemesAsPrivileged })
    expect(registerSchemesAsPrivileged).toHaveBeenCalledWith([
      {
        scheme: 'hark-panel',
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: false
        }
      }
    ])
    expect(HARK_PANEL_SCHEME_PRIVILEGE.scheme).toBe(HARK_PANEL_SCHEME)
  })

  it('registers protocol handler for hark-panel and serves 200 with strict CSP only on hark-panel://frame', async () => {
    const handle = vi.fn()
    registerHarkPanelProtocol({ handle })
    expect(handle).toHaveBeenCalledWith('hark-panel', expect.any(Function))

    for (const url of [HARK_PANEL_FRAME_URL, `${HARK_PANEL_FRAME_URL}/`]) {
      const res = handleHarkPanelRequest(new Request(url))
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(res.headers.get('content-security-policy')).toBe(HARK_PANEL_CSP)
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'none'; script-src https://assets.hark.com 'unsafe-eval'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"
      )
      const body = await res.text()
      expect(body).toBe(HARK_PANEL_FRAME_HTML)
      expect(body).toContain(`<script src="${HARK_PANEL_FRAME_SCRIPT_URL}"></script>`)
    }
  })

  it('returns 404 for any non-frame path, query, host, or non-GET/HEAD method', async () => {
    const badRequests = [
      new Request('hark-panel://frame/other'),
      new Request('hark-panel://frame/index.html'),
      new Request('hark-panel://frame?debug=1'),
      new Request('hark-panel://other'),
      new Request('hark-panel://other/frame'),
      new Request('hark-panel://frame', { method: 'POST' }),
      new Request('https://assets.hark.com/assets/panel-frame.js')
    ]
    for (const req of badRequests) {
      const res = handleHarkPanelRequest(req)
      expect(res.status, `expected 404 for ${req.method} ${req.url}`).toBe(404)
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'")
    }
  })
})

describe('fetchHarkStyleSheet JSON Accept, subdomains & validated redirects', () => {
  afterEach(() => {
    clearHarkStyleSheetCache()
  })

  it('sends JSON-first Accept header and follows redirects staying within *.hark.com', async () => {
    const seenHeaders: string[] = []
    const seenUrls: string[] = []
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      seenUrls.push(input)
      seenHeaders.push((init?.headers as Record<string, string>)?.['Accept'] ?? '')
      if (input === 'https://cdn.hark.com/styles/manifest.json') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://assets.hark.com/styles/v3.json' }
        })
      }
      return new Response(JSON.stringify({ version: 3, tokens: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const text = await fetchHarkStyleSheet('https://cdn.hark.com/styles/manifest.json', {
      fetchImpl,
      bypassCache: true
    })
    expect(JSON.parse(text)).toEqual({ version: 3, tokens: {} })
    expect(seenUrls).toEqual([
      'https://cdn.hark.com/styles/manifest.json',
      'https://assets.hark.com/styles/v3.json'
    ])
    expect(seenHeaders).toEqual([HARK_STYLESHEET_ACCEPT_HEADER, HARK_STYLESHEET_ACCEPT_HEADER])
  })

  it('rejects redirects leaving hark.com', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/styles.json' }
      })
    )
    await expect(
      fetchHarkStyleSheet('https://cdn.hark.com/styles/redirect.json', {
        fetchImpl,
        bypassCache: true
      })
    ).rejects.toThrow(/hark\.com/i)
  })
})

describe('surfacesDebugLog non-secret structural summary & 64KB cap', () => {
  it('summarizes only structure and hostnames without leaking tokens, emails, or text', () => {
    const summary = summarizeSurfaceShape({
      cards: [
        {
          id: 'secret-id-123',
          email: 'alice@example.com',
          token: 'Bearer super-secret-token',
          url: 'https://assets.hark.com/private/path?X-Amz-Signature=topsecret',
          text: 'Personal diary message content'
        }
      ],
      widgetStyleSheet: {
        sha: 'abc123',
        url: '/api/widget-styles/v3.json'
      }
    })
    expect(summary).toContain('cards:arr(1,[{id:str(13),email:str(17),token:str(25),url:url(https://assets.hark.com),text:str(30)}])')
    expect(summary).toContain('widgetStyleSheet:{sha:str(6),url:relpath(26)}')
    expect(summary).not.toContain('alice@example.com')
    expect(summary).not.toContain('super-secret-token')
    expect(summary).not.toContain('topsecret')
    expect(summary).not.toContain('Personal diary')
  })

  it('caps surfaces-debug.log size on rotation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'botark-surfaces-log-'))
    const logPath = join(dir, 'surfaces-debug.log')
    try {
      const cap = 512
      for (let i = 0; i < 20; i++) {
        await appendSurfaceShapeLine('muse:feed.list', { idx: i, sections: [{ units: [{ title: 'hello' }] }] }, {
          logPath,
          maxBytes: cap
        })
      }
      const info = await stat(logPath)
      expect(info.size).toBeLessThanOrEqual(cap)
      const content = await readFile(logPath, 'utf8')
      expect(content).toContain('[muse:feed.list]')
      expect(content).not.toContain('hello')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
