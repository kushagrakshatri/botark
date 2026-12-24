import { createHash } from 'node:crypto'
import type { MiniAppJsonSchema } from '@shared/miniApps'
import { MINI_APP_VALUE_MAX_DEPTH } from './jsonSchema'

/**
 * Deterministic canonical JSON serialization: object keys are sorted
 * lexicographically at every depth, with no insignificant whitespace.
 */
export function canonicalJsonStringify(value: unknown, depth = 0): string {
  if (depth > MINI_APP_VALUE_MAX_DEPTH) {
    throw new RangeError('JSON value exceeds maximum canonicalization depth')
  }
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite numbers are not valid JSON')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item, depth + 1)).join(',')}]`
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(obj[key], depth + 1)}`)
    return `{${entries.join(',')}}`
  }
  throw new TypeError(`Unsupported JSON value type: ${typeof value}`)
}

export interface MiniAppDigestPayload {
  name: string
  description: string
  code: string
  inputSchema: MiniAppJsonSchema
  outputSchema: MiniAppJsonSchema
  permissions: readonly string[]
}

/**
 * Canonical SHA-256 digest binding approval to every executable and descriptive
 * field of a mini app. Any edit to name, description, code, schemas, or
 * permissions produces a different digest and invalidates prior approval.
 */
export function computeMiniAppDigest(payload: MiniAppDigestPayload): string {
  const canonical = canonicalJsonStringify({
    name: payload.name,
    description: payload.description,
    code: payload.code,
    inputSchema: payload.inputSchema,
    outputSchema: payload.outputSchema,
    permissions: [...payload.permissions]
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}
