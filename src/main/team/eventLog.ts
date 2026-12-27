import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import type { TeamEvent } from '@shared/teamEngine'

export interface TeamEventLog {
  append(roomId: string, event: TeamEvent): void
  readAll(roomId: string): TeamEvent[]
  listRoomIds(): string[]
  clear?(roomId: string): void
}

const SAFE_ROOM_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

function sanitizeRoomFileName(roomId: string): string {
  const trimmed = roomId.trim()
  if (!trimmed) throw new Error('roomId must be non-empty')
  if (SAFE_ROOM_ID_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return `${trimmed}.jsonl`
  }
  const encoded = Buffer.from(trimmed, 'utf8').toString('base64url')
  return `b64_${encoded}.jsonl`
}

function decodeRoomIdFromFileName(fileName: string): string | null {
  if (!fileName.endsWith('.jsonl')) return null
  const stem = fileName.slice(0, -'.jsonl'.length)
  if (!stem) return null
  if (stem.startsWith('b64_')) {
    try {
      return Buffer.from(stem.slice(4), 'base64url').toString('utf8')
    } catch {
      return null
    }
  }
  return stem
}

/**
 * Append-only per-room JSONL event log persisted with fsync on every write.
 * Tolerates a truncated trailing line caused by a crash mid-write.
 */
export class JsonlEventLog implements TeamEventLog {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = dir
    mkdirSync(this.dir, { recursive: true })
  }

  private filePath(roomId: string): string {
    return join(this.dir, sanitizeRoomFileName(roomId))
  }

  append(roomId: string, event: TeamEvent): void {
    mkdirSync(this.dir, { recursive: true })
    const file = this.filePath(roomId)
    const line = `${JSON.stringify(event)}\n`
    const fd = openSync(file, 'a', 0o600)
    try {
      writeSync(fd, line, undefined, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  readAll(roomId: string): TeamEvent[] {
    const file = this.filePath(roomId)
    if (!existsSync(file)) return []
    const raw = readFileSync(file, 'utf8')
    if (!raw.trim()) return []
    const lines = raw.split('\n')
    const events: TeamEvent[] = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as TeamEvent
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          events.push(parsed)
        }
      } catch {
        // Only tolerate a corrupt/truncated trailing line (power loss mid-write).
        const isLastNonEmpty = lines.slice(i + 1).every((rest) => !rest.trim())
        if (isLastNonEmpty) {
          console.warn(`[team-log] ignoring truncated trailing line in ${file}`)
          break
        }
        console.warn(`[team-log] skipping malformed event line ${i + 1} in ${file}`)
      }
    }
    return events
  }

  listRoomIds(): string[] {
    if (!existsSync(this.dir)) return []
    const ids: string[] = []
    for (const entry of readdirSync(this.dir)) {
      const id = decodeRoomIdFromFileName(entry)
      if (id) ids.push(id)
    }
    return ids
  }

  clear(roomId: string): void {
    const file = this.filePath(roomId)
    if (existsSync(file)) {
      unlinkSync(file)
    }
  }
}

/** In-memory append-only event log for unit tests, simulator, and non-Electron environments. */
export class MemoryEventLog implements TeamEventLog {
  private readonly logs = new Map<string, TeamEvent[]>()

  append(roomId: string, event: TeamEvent): void {
    const list = this.logs.get(roomId) ?? []
    list.push(structuredClone(event))
    this.logs.set(roomId, list)
  }

  readAll(roomId: string): TeamEvent[] {
    return (this.logs.get(roomId) ?? []).map((e) => structuredClone(e))
  }

  listRoomIds(): string[] {
    return [...this.logs.keys()]
  }

  clear(roomId: string): void {
    this.logs.delete(roomId)
  }
}
