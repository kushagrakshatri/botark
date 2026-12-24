import { MINI_APP_VALUE_MAX_DEPTH } from './jsonSchema'

// Matches lone UTF-16 surrogates, C0 control chars (except \t, \n, \r), DEL, and all Unicode bidi marks.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

export function sanitizeUntrustedText(text: string): string {
  return text.replace(UNSAFE_TEXT_RE, (match) => {
    const code = match.charCodeAt(0)
    return code >= 0xd800 && code <= 0xdfff ? '\ufffd' : ''
  })
}

/**
 * Deeply sanitizes untrusted mini-app output before returning it to an MCP
 * caller: replaces lone UTF-16 surrogates with U+FFFD and strips non-whitespace
 * control characters and bidi override/isolate marks. Returns a fresh plain
 * JSON structure.
 */
export function sanitizeUntrustedJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MINI_APP_VALUE_MAX_DEPTH) return null
  if (typeof value === 'string') return sanitizeUntrustedText(value)
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUntrustedJsonValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(src)) {
      const cleanKey = sanitizeUntrustedText(key)
      out[cleanKey] = sanitizeUntrustedJsonValue(src[key], depth + 1)
    }
    return out
  }
  return null
}
