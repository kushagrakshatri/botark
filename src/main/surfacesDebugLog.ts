import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SURFACES_DEBUG_LOG_MAX_BYTES = 64 * 1024
const SURFACES_DEBUG_LOG_TAIL_BYTES = 32 * 1024
const MAX_KEYS_PER_OBJECT = 20
const MAX_SUMMARY_CHARS = 1_200

export function defaultSurfacesDebugLogPath(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Logs', 'BotArk', 'surfaces-debug.log')
  }
  return join(homedir(), '.botark', 'logs', 'surfaces-debug.log')
}

function summarizeString(value: string): string {
  const trimmed = value.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return `url(${parsed.protocol}//${parsed.hostname})`
    } catch {
      return `str(${value.length})`
    }
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return `relpath(${trimmed.length})`
  }
  return `str(${value.length})`
}

/**
 * Produces a strictly non-secret structural summary of an arbitrary JSON payload:
 * object keys, array lengths, primitive types, string lengths, and URL hostnames only.
 * Never includes string content, tokens, cookies, emails, or user messages.
 */
export function summarizeSurfaceShape(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undef'
  const kind = typeof value
  if (kind === 'boolean') return 'bool'
  if (kind === 'number') return 'num'
  if (kind === 'string') return summarizeString(value as string)
  if (kind !== 'object') return kind

  const obj = value as object
  if (seen.has(obj)) return Array.isArray(obj) ? 'arr(cycle)' : 'obj(cycle)'
  seen.add(obj)

  if (Array.isArray(value)) {
    if (value.length === 0) return 'arr(0)'
    if (depth >= 4) return `arr(${value.length})`
    return `arr(${value.length},[${summarizeSurfaceShape(value[0], depth + 1, seen)}])`
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) return '{}'
  const shown = keys.slice(0, MAX_KEYS_PER_OBJECT)
  const extra = keys.length > MAX_KEYS_PER_OBJECT ? `,+${keys.length - MAX_KEYS_PER_OBJECT}` : ''
  if (depth >= 3) {
    return `{${shown.join(',')}${extra}}`
  }
  const parts = shown.map((key) => `${key}:${summarizeSurfaceShape(record[key], depth + 1, seen)}`)
  return `{${parts.join(',')}${extra}}`
}

function sanitizeToken(raw: string, maxLen: number): string {
  return raw.replace(/[\r\n\t\s]+/g, '_').slice(0, maxLen)
}

export function formatSurfaceShapeLine(
  tag: string,
  payload: unknown,
  meta?: Record<string, string | number | boolean | undefined>
): string {
  const cleanTag = sanitizeToken(tag || 'surface', 64)
  let metaStr = ''
  if (meta) {
    const pairs: string[] = []
    for (const [k, v] of Object.entries(meta)) {
      if (v === undefined) continue
      const safeK = sanitizeToken(k, 32)
      const safeV =
        typeof v === 'string' ? sanitizeToken(v, 64) : String(v)
      pairs.push(`${safeK}=${safeV}`)
    }
    if (pairs.length > 0) metaStr = ` ${pairs.join(' ')}`
  }
  let shape = summarizeSurfaceShape(payload)
  if (shape.length > MAX_SUMMARY_CHARS) {
    shape = `${shape.slice(0, MAX_SUMMARY_CHARS - 3)}...`
  }
  return `${new Date().toISOString()} [${cleanTag}]${metaStr} ${shape}\n`
}

const writeQueues = new Map<string, Promise<void>>()

export function appendSurfaceShapeLine(
  tag: string,
  payload: unknown,
  options: {
    logPath?: string
    meta?: Record<string, string | number | boolean | undefined>
    maxBytes?: number
  } = {}
): Promise<void> {
  if (!options.logPath && (process.env['VITEST'] || process.env['NODE_ENV'] === 'test')) {
    return Promise.resolve()
  }
  const logPath = options.logPath ?? defaultSurfacesDebugLogPath()
  const maxBytes = options.maxBytes ?? SURFACES_DEBUG_LOG_MAX_BYTES
  const line = formatSurfaceShapeLine(tag, payload, options.meta)

  const prev = writeQueues.get(logPath) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      const lineBytes = Buffer.byteLength(line, 'utf8')
      let currentSize = 0
      try {
        currentSize = (await stat(logPath)).size
      } catch {
        currentSize = 0
      }

      if (currentSize + lineBytes > maxBytes) {
        let kept = ''
        if (currentSize > 0 && lineBytes < maxBytes) {
          try {
            const existing = await readFile(logPath)
            const keepBudget = Math.min(SURFACES_DEBUG_LOG_TAIL_BYTES, Math.max(0, maxBytes - lineBytes))
            if (keepBudget > 0 && existing.byteLength > 0) {
              const tailBuf = existing.subarray(Math.max(0, existing.byteLength - keepBudget))
              const tailText = tailBuf.toString('utf8')
              const nlIdx = tailText.indexOf('\n')
              kept = nlIdx >= 0 ? tailText.slice(nlIdx + 1) : ''
            }
          } catch {
            kept = ''
          }
        }
        const combined = kept + line
        const finalContent =
          Buffer.byteLength(combined, 'utf8') <= maxBytes ? combined : line.slice(0, maxBytes)
        await writeFile(logPath, finalContent, 'utf8')
      } else {
        await appendFile(logPath, line, 'utf8')
      }
    })
    .catch(() => undefined)

  writeQueues.set(logPath, next)
  return next
}

export function logSurfaceShape(
  tag: string,
  payload: unknown,
  meta?: Record<string, string | number | boolean | undefined>
): void {
  void appendSurfaceShapeLine(tag, payload, { meta })
}
