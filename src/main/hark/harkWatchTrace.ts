import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Debug trace for Hark reply watches. Off unless BOTARK_HARK_TRACE=1.
 * Writes one JSON object per line with structural fields only (ids, roles, statuses, lengths),
 * never message text, so it is safe to keep on during smoke tests.
 */
const dir = join(homedir(), 'Library', 'Logs', 'BotArk')
const file = join(dir, 'hark-watch-trace.jsonl')
let ready = false

export function harkTraceEnabled(): boolean {
  return process.env['BOTARK_HARK_TRACE'] === '1'
}

export function traceHark(entry: Record<string, unknown>): void {
  if (!harkTraceEnabled()) return
  try {
    if (!ready) {
      mkdirSync(dir, { recursive: true })
      ready = true
    }
    appendFileSync(file, JSON.stringify({ t: Date.now(), ...entry }) + '\n')
  } catch {
    // tracing must never affect the watch
  }
}
