import { protocol, type CustomScheme } from 'electron'
import { HARK_PANEL_FRAME_SCRIPT_URL } from '@shared/harkHomeCards'

export const HARK_PANEL_SCHEME = 'hark-panel'
export const HARK_PANEL_FRAME_URL = 'hark-panel://frame'
export const HARK_PANEL_CSP =
  "default-src 'none'; script-src https://assets.hark.com 'unsafe-eval'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"

export const HARK_PANEL_SCHEME_PRIVILEGE: CustomScheme = {
  scheme: HARK_PANEL_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: false
  }
}

export const HARK_PANEL_FRAME_HTML = `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><style>html,body{margin:0;padding:0;background:transparent;overflow-x:hidden;}</style></head><body><div id="root"></div><script src="${HARK_PANEL_FRAME_SCRIPT_URL}"></script></body></html>`

export function isHarkPanelFrameRequestUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== `${HARK_PANEL_SCHEME}:`) return false
    if (parsed.hostname.toLowerCase() !== 'frame') return false
    if (parsed.port || parsed.username || parsed.password) return false
    if (parsed.search) return false
    return parsed.pathname === '' || parsed.pathname === '/'
  } catch {
    return false
  }
}

export function handleHarkPanelRequest(req: Pick<Request, 'url' | 'method'>): Response {
  const method = (req.method || 'GET').toUpperCase()
  if ((method !== 'GET' && method !== 'HEAD') || !isHarkPanelFrameRequestUrl(req.url)) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'",
        'Cache-Control': 'no-store'
      }
    })
  }
  return new Response(method === 'HEAD' ? null : HARK_PANEL_FRAME_HTML, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': HARK_PANEL_CSP,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer'
    }
  })
}

export function registerHarkPanelScheme(
  proto: Pick<typeof protocol, 'registerSchemesAsPrivileged'> | undefined = protocol
): void {
  try {
    proto?.registerSchemesAsPrivileged?.([HARK_PANEL_SCHEME_PRIVILEGE])
  } catch {
    /* ignore in unit test environments */
  }
}

export function registerHarkPanelProtocol(
  proto: Pick<typeof protocol, 'handle'> | undefined = protocol
): void {
  proto?.handle?.(HARK_PANEL_SCHEME, (req) => handleHarkPanelRequest(req))
}
