import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isSafeExternalHttpsUrl, validateHarkAssetUrl } from '@shared/harkHomeCards'

export const HARK_PANEL_DATA_MAX_BYTES = 1024 * 1024 // 1 MB
export const HARK_PANEL_DATA_TIMEOUT_MS = 15_000
export const HARK_STYLESHEET_MAX_BYTES = 512 * 1024 // 512 KB
export const HARK_STYLESHEET_TIMEOUT_MS = 15_000

const MAX_STYLESHEET_CACHE_ENTRIES = 32
const styleSheetCache = new Map<string, string>()

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>

export class HarkPanelFetchError extends Error {
  readonly code: 'invalid_url' | 'ssrf_blocked' | 'too_large' | 'upstream_error' | 'invalid_json'

  constructor(
    code: 'invalid_url' | 'ssrf_blocked' | 'too_large' | 'upstream_error' | 'invalid_json',
    message: string
  ) {
    super(message)
    this.name = 'HarkPanelFetchError'
    this.code = code
  }
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!ip) return true
  const version = isIP(ip)
  if (version === 4) {
    const [a, b, c] = ip.split('.').map(Number) as [number, number, number, number]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
    if (a === 169 && b === 254) return true // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
    if (a === 192 && b === 168) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a === 198 && b === 51 && c === 100) return true
    if (a === 203 && b === 0 && c === 113) return true
    if (a >= 224) return true // multicast / reserved / broadcast
    return false
  }
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true // unique local
    if (/^fe[89ab]/.test(ip)) return true // link-local
    if (ip.startsWith('ff')) return true // multicast
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length)
      if (isIP(mapped) === 4) return isPrivateOrReservedIp(mapped)
      const hexParts = mapped.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0]!, 16)
        const lo = Number.parseInt(hexParts[1]!, 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateOrReservedIp(
            `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
          )
        }
      }
      return true
    }
    return false
  }
  return true
}

async function assertSafePublicHttpsUrl(
  rawUrl: string,
  lookupImpl: DnsLookupFn = (hostname, opts) => lookup(hostname, opts)
): Promise<string> {
  if (!isSafeExternalHttpsUrl(rawUrl)) {
    throw new HarkPanelFetchError('ssrf_blocked', 'URL must be a public HTTPS address')
  }
  const parsed = new URL(rawUrl.trim())
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) {
      throw new HarkPanelFetchError('ssrf_blocked', 'Private or loopback IP addresses are blocked')
    }
    return parsed.toString()
  }
  let records: Array<{ address: string; family: number }>
  try {
    records = await lookupImpl(bareHost, { all: true })
  } catch {
    throw new HarkPanelFetchError('upstream_error', 'Failed to resolve host')
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new HarkPanelFetchError('upstream_error', 'Host resolved to no addresses')
  }
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      throw new HarkPanelFetchError('ssrf_blocked', 'Resolved IP is private or loopback')
    }
  }
  return parsed.toString()
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const clHeader = res.headers.get('content-length')
  if (clHeader) {
    const declared = Number(clHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      throw new HarkPanelFetchError('too_large', `Response exceeds ${maxBytes} bytes`)
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new HarkPanelFetchError('too_large', `Response exceeds ${maxBytes} bytes`)
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(merged)
  }

  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > maxBytes) {
    throw new HarkPanelFetchError('too_large', `Response exceeds ${maxBytes} bytes`)
  }
  return buf.toString('utf8')
}

export interface FetchPanelDataOptions {
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
  lookupImpl?: DnsLookupFn
}

/**
 * Safely fetches a Hark panel `data_url` JSON payload (HTTPS only, blocks private/loopback
 * hosts and resolved IPs, disallows redirects, enforces timeout and 1MB size cap).
 */
export async function fetchSafePanelDataJson(
  rawUrl: string,
  options: FetchPanelDataOptions = {}
): Promise<unknown> {
  const safeUrl = await assertSafePublicHttpsUrl(rawUrl, options.lookupImpl)
  const timeoutMs = options.timeoutMs ?? HARK_PANEL_DATA_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? HARK_PANEL_DATA_MAX_BYTES
  const doFetch = options.fetchImpl ?? globalThis.fetch

  const res = await doFetch(safeUrl, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new HarkPanelFetchError('upstream_error', `Panel data fetch failed (HTTP ${res.status})`)
  }
  const text = await readBoundedText(res, maxBytes)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new HarkPanelFetchError('invalid_json', 'Panel data response was not valid JSON')
  }
}

export type HarkFetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export interface FetchHarkStyleSheetOptions {
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: HarkFetchImpl
  bypassCache?: boolean
}

export function clearHarkStyleSheetCache(): void {
  styleSheetCache.clear()
}

export const HARK_STYLESHEET_ACCEPT_HEADER =
  'application/json, text/css;q=0.9, text/plain;q=0.8, */*;q=0.1'
const MAX_STYLESHEET_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export function isAuthenticatedHarkStyleHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'hark.com' || host === 'app.hark.com' || host === 'api.hark.com'
}

/**
 * Fetches and caches a Hark widget stylesheet (JSON manifest or CSS) from
 * `https://hark.com` or any `https://*.hark.com` subdomain (relative `/` paths
 * resolve against `https://app.hark.com`). Enforces 512KB max size, 15s timeout,
 * and allows up to 3 validated redirects within `https://*.hark.com`.
 */
export async function fetchHarkStyleSheet(
  rawUrl: string,
  options: FetchHarkStyleSheetOptions = {}
): Promise<string> {
  const validUrl = validateHarkAssetUrl(rawUrl)
  if (!validUrl) {
    throw new HarkPanelFetchError(
      'invalid_url',
      'Stylesheet URL must be an HTTPS URL on hark.com'
    )
  }
  if (!options.bypassCache) {
    const cached = styleSheetCache.get(validUrl)
    if (cached !== undefined) return cached
  }

  const timeoutMs = options.timeoutMs ?? HARK_STYLESHEET_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? HARK_STYLESHEET_MAX_BYTES
  const doFetch = options.fetchImpl ?? globalThis.fetch

  let currentUrl = validUrl
  let res: Response | undefined
  for (let hop = 0; hop <= MAX_STYLESHEET_REDIRECTS; hop++) {
    const host = new URL(currentUrl).hostname.toLowerCase()
    const isAuthenticatedHost = isAuthenticatedHarkStyleHost(host)

    res = await doFetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      credentials: isAuthenticatedHost ? 'include' : 'omit',
      headers: { Accept: HARK_STYLESHEET_ACCEPT_HEADER },
      signal: AbortSignal.timeout(timeoutMs)
    })

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')?.trim() ?? ''
      await res.body?.cancel().catch(() => undefined)
      if (!location || hop === MAX_STYLESHEET_REDIRECTS) {
        throw new HarkPanelFetchError(
          'upstream_error',
          `Stylesheet fetch redirect failed (HTTP ${res.status})`
        )
      }
      if (location.startsWith('//') || location.startsWith('/\\')) {
        throw new HarkPanelFetchError('invalid_url', 'Stylesheet redirect target is not allowed')
      }
      let resolved: string
      try {
        resolved = location.startsWith('/') ? new URL(location, currentUrl).toString() : location
      } catch {
        throw new HarkPanelFetchError('invalid_url', 'Stylesheet redirect target is invalid')
      }
      const nextValidUrl = validateHarkAssetUrl(resolved)
      if (!nextValidUrl) {
        throw new HarkPanelFetchError('invalid_url', 'Stylesheet redirect target must stay on hark.com')
      }
      currentUrl = nextValidUrl
      continue
    }
    break
  }

  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => undefined)
    throw new HarkPanelFetchError(
      'upstream_error',
      `Stylesheet fetch failed (HTTP ${res?.status ?? 0})`
    )
  }
  const text = await readBoundedText(res, maxBytes)
  if (styleSheetCache.size >= MAX_STYLESHEET_CACHE_ENTRIES) {
    const oldest = styleSheetCache.keys().next().value
    if (oldest !== undefined) styleSheetCache.delete(oldest)
  }
  styleSheetCache.set(validUrl, text)
  return text
}
