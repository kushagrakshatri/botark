import { isToolRequest } from './toolRequests'
import type { CollabRoom, RoomMember, RoomMessage } from './model'

export const DEFAULT_PROMPT_MAX_CHARS = 12_000
export const MIN_PROMPT_MAX_CHARS = 1_200
export const MAX_PROMPT_MAX_CHARS = 32_000
export const DEFAULT_MESSAGE_MAX_CHARS = 1_200
export const MAX_MESSAGE_MAX_CHARS = 4_000
export const DEFAULT_RECENT_WINDOW = 8
export const MAX_RECENT_WINDOW = 20
export const DEFAULT_MEMORY_MAX_CHARS = 4_000
export const MAX_MEMORY_MAX_CHARS = 8_000
export const DEFAULT_MEMORY_PROMPT_CHARS = 2_200
export const MAX_MEMORY_NOTES_CHARS = 800

const MAX_DECISION_ENTRY_CHARS = 220
const MAX_DIGEST_ENTRY_CHARS = 150
const MAX_ARTIFACT_REF_CHARS = 180
const MAX_ARTIFACT_LABEL_CHARS = 80
const MAX_DECISIONS = 24
const MAX_ARTIFACTS = 32
const MAX_DIGEST_ITEMS = 32

export interface RoomMemoryDigestItem {
  /** 1-based transcript position when the entry was folded. */
  index: number
  messageId: string
  author: string
  text: string
}

export interface RoomMemoryDecision {
  messageId: string
  author: string
  kind: 'decision' | 'constraint'
  text: string
}

export interface RoomMemoryArtifact {
  ref: string
  kind: 'file' | 'url' | 'media' | 'reference'
  label?: string
  author: string
  messageId: string
}

export interface RoomMemory {
  version: 1
  /** Number of leading `room.messages` entries scanned into this memory. */
  coveredCount: number
  /** Total substantive messages folded over the room's lifetime (survives shard trimming). */
  foldedCount: number
  digest: RoomMemoryDigestItem[]
  decisions: RoomMemoryDecision[]
  artifacts: RoomMemoryArtifact[]
  notes?: string
  updatedAt: number
}

export interface RoomMemoryOptions {
  maxChars?: number
  now?: number
}

export interface TurnPromptOptions {
  /** Hard cap on the assembled turn prompt length in UTF-16 code units. */
  maxChars?: number
  /** Per-message truncation cap inside the recent window (routing lines preserved). */
  maxMessageChars?: number
  /** Maximum number of raw recent messages considered before falling back to memory. */
  recentWindow?: number
  /** Character cap for the injected room memory block. */
  memoryMaxChars?: number
  /** Override delta-minimal framing (defaults to true once `member.cursor > 0`). */
  compactFrame?: boolean
}

export interface NormalizedTurnPromptOptions {
  maxChars: number
  maxMessageChars: number
  recentWindow: number
  memoryMaxChars: number
  compactFrame?: boolean
}

const FENCED_BLOCK_RE = /^[\p{Zs}\t]*(?<fence>(?<fenceChar>`|~)\k<fenceChar>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^[\p{Zs}\t]*\k<fence>\k<fenceChar>*[\p{Zs}\t]*\r?$|(?![\s\S]))/gimu
const INLINE_FENCE_RE = /(`{3,}|~{3,})[^\r\n]*\1/g
const LEADING_HANDOFF_RE = /^\s*\[HANDOFF\][\p{Zs}\t]*\[[^\r\n]*\][\p{Zs}\t]*(?:\r?\n|$)/iu
const TRAILING_HANDOFF_RE = /(?:^|\r?\n)[\p{Zs}\t]*\[HANDOFF\][\p{Zs}\t]*\[[^\r\n]*\][\p{Zs}\t]*$/iu
const LEADING_FINAL_RE = /^\s*\[FINAL\](?:[\p{Zs}\t]*\r?\n|[\p{Zs}\t]+|$)/iu
const DECISION_PREFIX_RE = /^(?:\[(?:DECISION|DECIDED|AGREED|决定|决策)\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*|(?:Decision|Decided|Agreed|Conclusion|决定|决策|结论)[\p{Zs}\t]*[:：][\p{Zs}\t]*)/iu
const CONSTRAINT_PREFIX_RE = /^(?:\[(?:CONSTRAINT|REQUIREMENT|RULE|INVARIANT|约束|限制|要求)\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*|(?:Constraint|Requirement|Rule|Invariant|约束|限制|要求)[\p{Zs}\t]*[:：][\p{Zs}\t]*)/iu
const HUMAN_CONSTRAINT_RE = /^(?:Must\b|Do not\b|Don't\b|Never\b|Always\b|Keep\b|Preserve\b|Required\b|必须|不要|禁止|务必|保持)/iu
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const MEDIA_SCHEME_RE = /\b(?:grokatt|grokstore|grokdoc|muse-file):\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const BACKTICK_SPAN_RE = /(?<!`)`([^`\r\n]{2,180})`(?!`)/g
const BARE_PATH_RE = /(?:^|(?<=[\s(（「『"'>]))((?:\.{0,2}\/)?(?:[\w.@~-]+\/)+[\w.@~-]+(?:\.\w+)?(?::\d+(?:-\d+)?)?|[\w.@~-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|md|mdx|yml|yaml|toml|css|scss|html|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|sh|sql|pdf|png|jpg|jpeg|webp|svg)(?::\d+(?:-\d+)?)?)(?=$|[\s)）」』"`,，。.:：;；])/gu
const FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|md|mdx|yml|yaml|toml|css|scss|html|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|sh|sql|pdf|png|jpg|jpeg|webp|svg|txt|lock)(?::\d+(?:-\d+)?)?$/i

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function normalizeMemoryMaxChars(maxChars?: number): number {
  return clampInt(maxChars, 256, MAX_MEMORY_MAX_CHARS, DEFAULT_MEMORY_MAX_CHARS)
}

export function normalizeTurnPromptOptions(options?: TurnPromptOptions): NormalizedTurnPromptOptions {
  const maxChars = clampInt(options?.maxChars, MIN_PROMPT_MAX_CHARS, MAX_PROMPT_MAX_CHARS, DEFAULT_PROMPT_MAX_CHARS)
  return {
    maxChars,
    maxMessageChars: clampInt(options?.maxMessageChars, 160, MAX_MESSAGE_MAX_CHARS, DEFAULT_MESSAGE_MAX_CHARS),
    recentWindow: clampInt(options?.recentWindow, 1, MAX_RECENT_WINDOW, DEFAULT_RECENT_WINDOW),
    memoryMaxChars: clampInt(options?.memoryMaxChars, 0, MAX_MEMORY_MAX_CHARS, DEFAULT_MEMORY_PROMPT_CHARS),
    compactFrame: options?.compactFrame
  }
}

function sliceSafe(text: string, start: number, end: number): string {
  let s = Math.max(0, start)
  let e = Math.min(text.length, end)
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s)
    if (code >= 0xdc00 && code <= 0xdfff) s++
  }
  if (e > 0 && e < text.length) {
    const code = text.charCodeAt(e - 1)
    if (code >= 0xd800 && code <= 0xdbff) e--
  }
  return text.slice(s, Math.max(s, e))
}

function clipText(raw: string, maxChars: number): string {
  const text = raw.replace(/[\p{Zs}\t\r\n]+/gu, ' ').trim()
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return sliceSafe(text, 0, maxChars - 1).trimEnd() + '…'
}

function clipMultiline(raw: string, maxChars: number): string {
  const text = raw.trim()
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return sliceSafe(text, 0, maxChars - 1).trimEnd() + '…'
}

function stripProtocolMarkers(text: string): string {
  return text
    .replace(/^\s*\[HANDOFF\][^\r\n]*(?:\r?\n|$)/gimu, '')
    .replace(/^\s*\[FINAL\][\p{Zs}\t]*/gimu, '')
    .trim()
}

function isHumanAuthor(message: Pick<RoomMessage, 'author' | 'authorBotId'>): boolean {
  return !message.authorBotId && (message.author === 'User' || message.author.startsWith('Slack '))
}

function isMemoryEligibleMessage(message: RoomMessage): boolean {
  if (!message || typeof message !== 'object' || message.notice) return false
  if (typeof message.text === 'string' && isToolRequest(message.text)) return false
  return Boolean((typeof message.text === 'string' && message.text.trim()) || message.media?.length || message.references?.length)
}

function proseOutsideFences(text: string): string {
  return text.replace(FENCED_BLOCK_RE, '\n').replace(INLINE_FENCE_RE, ' ')
}

export function extractMessageDecisions(message: RoomMessage): RoomMemoryDecision[] {
  if (typeof message.text !== 'string' || !message.text) return []
  const prose = proseOutsideFences(stripProtocolMarkers(message.text))
  if (!prose) return []
  const human = isHumanAuthor(message)
  const out: RoomMemoryDecision[] = []
  for (const rawLine of prose.split(/\r?\n/)) {
    const line = rawLine.replace(/^[\p{Zs}\t]*(?:[-*+•]|\d+[.)])[\p{Zs}\t]+/u, '').trim()
    if (!line || line.startsWith('```') || line.startsWith('|')) continue
    let kind: RoomMemoryDecision['kind'] | undefined
    let body = ''
    const constraint = CONSTRAINT_PREFIX_RE.exec(line)
    const decision = constraint ? null : DECISION_PREFIX_RE.exec(line)
    if (constraint) {
      kind = 'constraint'
      body = line.slice(constraint[0].length)
    } else if (decision) {
      kind = 'decision'
      body = line.slice(decision[0].length)
    } else if (human && HUMAN_CONSTRAINT_RE.test(line)) {
      kind = 'constraint'
      body = line
    }
    if (!kind) continue
    const cleaned = clipText(body, MAX_DECISION_ENTRY_CHARS)
    if (cleaned.length < 2) continue
    out.push({ messageId: message.id, author: message.author, kind, text: cleaned })
  }
  return out
}

function looksLikeFilePath(candidate: string): boolean {
  if (!candidate || /\s/.test(candidate) || candidate.includes('://') || candidate.startsWith('@')) return false
  if (candidate.includes('/') || candidate.includes('\\')) return /[\w.@~-]/.test(candidate)
  return FILE_EXT_RE.test(candidate)
}

function cleanRef(raw: string): string {
  return raw.trim().replace(/[.,;:!?，。；：！？、]+$/u, '')
}

export function extractMessageArtifacts(message: RoomMessage): RoomMemoryArtifact[] {
  const out: RoomMemoryArtifact[] = []
  const push = (rawRef: string, kind: RoomMemoryArtifact['kind'], label?: string) => {
    const ref = clipText(cleanRef(rawRef), MAX_ARTIFACT_REF_CHARS)
    if (!ref || ref.startsWith('data:')) return
    const clippedLabel = label ? clipText(label, MAX_ARTIFACT_LABEL_CHARS) : undefined
    out.push({
      ref,
      kind,
      ...(clippedLabel && clippedLabel !== ref ? { label: clippedLabel } : {}),
      author: message.author,
      messageId: message.id
    })
  }

  for (const ref of message.references ?? []) {
    if (!ref || typeof ref.label !== 'string') continue
    const fromFileTag = /^@file\s+(.+)$/i.exec(ref.label.trim())?.[1]
    const candidate = cleanRef(fromFileTag ?? ref.label)
    if (looksLikeFilePath(candidate)) push(candidate, 'reference', ref.label)
    else if (/^https?:\/\//i.test(candidate)) push(candidate, 'url', ref.label)
  }

  for (const part of message.media ?? []) {
    if (!part || typeof part.path !== 'string' || !part.path || part.path.startsWith('data:')) continue
    push(part.path, part.path.includes('://') ? 'media' : 'file', part.name || undefined)
  }

  if (typeof message.text !== 'string' || !message.text) return out
  const text = stripProtocolMarkers(message.text)
  const prose = proseOutsideFences(text)

  for (const match of text.matchAll(URL_RE)) push(match[0], 'url')
  for (const match of text.matchAll(MEDIA_SCHEME_RE)) push(match[0], 'media')
  for (const match of prose.matchAll(BACKTICK_SPAN_RE)) {
    const candidate = cleanRef(match[1]!)
    if (looksLikeFilePath(candidate)) push(candidate, 'file')
  }
  for (const match of prose.matchAll(BARE_PATH_RE)) {
    const candidate = cleanRef(match[1]!)
    if (looksLikeFilePath(candidate)) push(candidate, 'file')
  }
  return out
}

function isTrivialStatusMessage(message: RoomMessage): boolean {
  if (message.handoffBotIds?.length || message.final || message.media?.length || message.references?.length) return false
  if (isHumanAuthor(message)) return false
  const body = stripProtocolMarkers(typeof message.text === 'string' ? message.text : '').trim()
  if (!body || body.length > 40 || /[\r\n?？`#|[\]/:]/u.test(body) || /[@＠]/u.test(body)) return false
  if (extractMessageDecisions(message).length || extractMessageArtifacts(message).length) return false
  return true
}

function appendDigestItem(digest: RoomMemoryDigestItem[], item: RoomMemoryDigestItem, trivial: boolean): void {
  const prev = digest.at(-1)
  if (trivial) {
    const coalesced = prev ? /^(\d+) brief status updates \(through #(\d+)\)$/u.exec(prev.text) : null
    if (coalesced && prev!.author === item.author) {
      prev!.text = clipText(`${Number(coalesced[1]) + 1} brief status updates (through #${item.index})`, MAX_DIGEST_ENTRY_CHARS)
      return
    }
    const single = prev ? /^(.*) \(brief status update\)$/u.exec(prev.text) : null
    if (single && prev!.author === item.author) {
      prev!.text = clipText(`2 brief status updates (through #${item.index})`, MAX_DIGEST_ENTRY_CHARS)
      return
    }
    digest.push({
      ...item,
      text: clipText(`${item.text} (brief status update)`, MAX_DIGEST_ENTRY_CHARS)
    })
    return
  }
  digest.push(item)
}

function summarizeMessage(message: RoomMessage, index: number): RoomMemoryDigestItem | undefined {
  if (!isMemoryEligibleMessage(message)) return undefined
  const raw = typeof message.text === 'string' ? message.text : ''
  let fenceCount = 0
  const withoutCode = stripProtocolMarkers(raw).replace(FENCED_BLOCK_RE, () => {
    fenceCount++
    return fenceCount === 1 ? ' [code block]' : ' '
  }).replace(INLINE_FENCE_RE, ' [code] ')
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').trim())
    .filter((line) => line && !/^\|?[\s:-]+\|[\s|:-]*$/.test(line))
  let gist = clipText(lines.slice(0, 2).join(' — '), MAX_DIGEST_ENTRY_CHARS - 24)
  if (!gist && message.media?.length) {
    gist = `[shared ${message.media.length} attachment${message.media.length > 1 ? 's' : ''}]`
  }
  if (!gist) return undefined
  if (fenceCount > 0 && !gist.includes('[code block]') && gist.length < MAX_DIGEST_ENTRY_CHARS - 16) {
    gist = clipText(`${gist} [+code]`, MAX_DIGEST_ENTRY_CHARS - 24)
  }
  const targets = message.handoffBotIds?.length ? ` → ${message.handoffBotIds.length} handoff${message.handoffBotIds.length > 1 ? 's' : ''}` : ''
  return {
    index,
    messageId: message.id,
    author: clipText(message.author || 'Bot', 48),
    text: clipText(`${gist}${targets}`, MAX_DIGEST_ENTRY_CHARS)
  }
}

const trustedMemory = new WeakSet<RoomMemory>()

export function createEmptyRoomMemory(now = Date.now()): RoomMemory {
  const memory: RoomMemory = { version: 1, coveredCount: 0, foldedCount: 0, digest: [], decisions: [], artifacts: [], updatedAt: now }
  trustedMemory.add(memory)
  return memory
}

function mergeDecisions(existing: readonly RoomMemoryDecision[], incoming: readonly RoomMemoryDecision[]): RoomMemoryDecision[] {
  const map = new Map<string, RoomMemoryDecision>()
  for (const item of [...existing, ...incoming]) {
    const key = item.text.replace(/\s+/gu, ' ').trim().toLowerCase()
    map.delete(key)
    map.set(key, item)
  }
  return [...map.values()]
}

function mergeArtifacts(existing: readonly RoomMemoryArtifact[], incoming: readonly RoomMemoryArtifact[]): RoomMemoryArtifact[] {
  const map = new Map<string, RoomMemoryArtifact>()
  for (const item of [...existing, ...incoming]) {
    map.delete(item.ref)
    map.set(item.ref, item)
  }
  return [...map.values()]
}

function takeNewestWithinBudget<T>(items: readonly T[], maxItems: number, budget: number, cost: (item: T) => number): T[] {
  const kept: T[] = []
  let used = 0
  for (let i = items.length - 1; i >= 0 && kept.length < maxItems; i--) {
    const item = items[i]!
    const c = cost(item)
    if (used + c > budget) continue
    kept.push(item)
    used += c
  }
  return kept.reverse()
}

const decisionCost = (d: RoomMemoryDecision) => d.text.length + d.author.length + 10
const artifactCost = (a: RoomMemoryArtifact) => a.ref.length + (a.label?.length ?? 0) + a.author.length + 10
const digestCost = (d: RoomMemoryDigestItem) => d.text.length + d.author.length + 16

export function compactRoomMemory(memory: RoomMemory, maxChars = DEFAULT_MEMORY_MAX_CHARS): RoomMemory {
  const cap = normalizeMemoryMaxChars(maxChars)
  const notesBudget = Math.min(MAX_MEMORY_NOTES_CHARS, Math.floor(cap * 0.35))
  const notes = memory.notes ? clipMultiline(memory.notes, notesBudget) : undefined
  const afterHeader = Math.max(0, cap - 64 - (notes ? notes.length + 16 : 0))

  let decisions = takeNewestWithinBudget(
    mergeDecisions([], memory.decisions).map((d) => ({ ...d, text: clipText(d.text, MAX_DECISION_ENTRY_CHARS) })),
    MAX_DECISIONS,
    Math.floor(afterHeader * 0.45),
    decisionCost
  )
  let artifacts = takeNewestWithinBudget(
    mergeArtifacts([], memory.artifacts).map((a) => ({
      ...a,
      ref: clipText(a.ref, MAX_ARTIFACT_REF_CHARS),
      ...(a.label ? { label: clipText(a.label, MAX_ARTIFACT_LABEL_CHARS) } : {})
    })),
    MAX_ARTIFACTS,
    Math.floor(afterHeader * 0.3),
    artifactCost
  )
  let digest = takeNewestWithinBudget(
    memory.digest.map((d) => ({ ...d, text: clipText(d.text, MAX_DIGEST_ENTRY_CHARS) })),
    MAX_DIGEST_ITEMS,
    Math.max(0, afterHeader - decisions.reduce((s, d) => s + decisionCost(d), 0) - artifacts.reduce((s, a) => s + artifactCost(a), 0)),
    digestCost
  )

  let candidate: RoomMemory = {
    version: 1,
    coveredCount: Math.max(0, Math.floor(memory.coveredCount)),
    foldedCount: Math.max(0, Math.floor(memory.foldedCount)),
    digest,
    decisions,
    artifacts,
    ...(notes ? { notes } : {}),
    updatedAt: memory.updatedAt
  }

  while (roomMemoryBlock(candidate, { maxChars: MAX_MEMORY_MAX_CHARS * 4 }).length > cap && (digest.length || artifacts.length || decisions.length)) {
    if (digest.length) digest = digest.slice(1)
    else if (artifacts.length) artifacts = artifacts.slice(1)
    else decisions = decisions.slice(1)
    candidate = { ...candidate, digest, artifacts, decisions }
  }
  trustedMemory.add(candidate)
  return candidate
}

export function normalizeRoomMemory(raw: unknown, maxChars = DEFAULT_MEMORY_MAX_CHARS): RoomMemory | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (trustedMemory.has(raw as RoomMemory)) {
    const trusted = raw as RoomMemory
    return normalizeMemoryMaxChars(maxChars) >= DEFAULT_MEMORY_MAX_CHARS ? trusted : compactRoomMemory(trusted, maxChars)
  }
  const record = raw as Record<string, unknown>
  const digest: RoomMemoryDigestItem[] = []
  if (Array.isArray(record.digest)) {
    for (const item of record.digest) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      if (typeof d.messageId !== 'string' || typeof d.author !== 'string' || typeof d.text !== 'string' || !d.text.trim()) continue
      digest.push({
        index: typeof d.index === 'number' && Number.isFinite(d.index) ? Math.max(1, Math.floor(d.index)) : digest.length + 1,
        messageId: d.messageId,
        author: clipText(d.author, 48),
        text: clipText(d.text, MAX_DIGEST_ENTRY_CHARS)
      })
    }
  }
  const decisions: RoomMemoryDecision[] = []
  if (Array.isArray(record.decisions)) {
    for (const item of record.decisions) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      if (typeof d.text !== 'string' || !d.text.trim()) continue
      decisions.push({
        messageId: typeof d.messageId === 'string' ? d.messageId : '',
        author: typeof d.author === 'string' ? clipText(d.author, 48) : 'Room',
        kind: d.kind === 'constraint' ? 'constraint' : 'decision',
        text: clipText(d.text, MAX_DECISION_ENTRY_CHARS)
      })
    }
  }
  const artifacts: RoomMemoryArtifact[] = []
  if (Array.isArray(record.artifacts)) {
    for (const item of record.artifacts) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      if (typeof a.ref !== 'string' || !a.ref.trim() || a.ref.startsWith('data:')) continue
      const kind: RoomMemoryArtifact['kind'] =
        a.kind === 'url' || a.kind === 'media' || a.kind === 'reference' ? a.kind : 'file'
      artifacts.push({
        ref: clipText(a.ref, MAX_ARTIFACT_REF_CHARS),
        kind,
        ...(typeof a.label === 'string' && a.label.trim() ? { label: clipText(a.label, MAX_ARTIFACT_LABEL_CHARS) } : {}),
        author: typeof a.author === 'string' ? clipText(a.author, 48) : 'Room',
        messageId: typeof a.messageId === 'string' ? a.messageId : ''
      })
    }
  }
  return compactRoomMemory({
    version: 1,
    coveredCount: typeof record.coveredCount === 'number' && Number.isFinite(record.coveredCount) ? Math.max(0, Math.floor(record.coveredCount)) : 0,
    foldedCount: typeof record.foldedCount === 'number' && Number.isFinite(record.foldedCount) ? Math.max(0, Math.floor(record.foldedCount)) : 0,
    digest,
    decisions,
    artifacts,
    ...(typeof record.notes === 'string' && record.notes.trim() ? { notes: record.notes } : {}),
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0
  }, maxChars)
}

/**
 * Incrementally folds newly appended room messages into bounded local memory.
 * Returns the exact same `room` reference when there is nothing new to fold,
 * preserving Zustand structural sharing and sharded-persistence skip checks.
 */
export function advanceRoomMemory(room: CollabRoom, options?: RoomMemoryOptions): CollabRoom {
  const messages = Array.isArray(room.messages) ? room.messages : []
  const maxChars = normalizeMemoryMaxChars(options?.maxChars)
  if (
    room.memory &&
    trustedMemory.has(room.memory) &&
    room.memory.coveredCount === messages.length &&
    maxChars >= DEFAULT_MEMORY_MAX_CHARS
  ) {
    return room
  }
  const existing = normalizeRoomMemory(room.memory, maxChars)
  if (existing && existing.coveredCount === messages.length) return room
  // Shard quota compaction may trim older messages from the front; rescan the retained
  // tail while deduping by message ID so previously folded decisions/artifacts survive.
  const trimmedTail = Boolean(existing && messages.length < existing.coveredCount)
  const covered = trimmedTail ? 0 : existing ? existing.coveredCount : 0

  const base = existing ?? createEmptyRoomMemory(options?.now ?? Date.now())
  const knownIds = trimmedTail
    ? new Set([...base.digest, ...base.decisions, ...base.artifacts].map((item) => item.messageId))
    : undefined
  const digest = [...base.digest]
  const decisions = [...base.decisions]
  const artifacts = [...base.artifacts]
  let foldedCount = Math.max(base.foldedCount, base.digest.length)
  let foldedNew = 0

  for (let i = covered; i < messages.length; i++) {
    const message = messages[i]!
    if (!isMemoryEligibleMessage(message)) continue
    if (knownIds?.has(message.id)) continue
    foldedCount++
    foldedNew++
    const summary = summarizeMessage(message, foldedCount)
    if (summary) appendDigestItem(digest, summary, isTrivialStatusMessage(message))
    decisions.push(...extractMessageDecisions(message))
    artifacts.push(...extractMessageArtifacts(message))
  }

  if (foldedNew === 0 && existing) {
    return existing.coveredCount === messages.length ? room : { ...room, memory: { ...existing, coveredCount: messages.length } }
  }

  const compacted = compactRoomMemory({
    ...base,
    coveredCount: messages.length,
    foldedCount,
    digest,
    decisions: mergeDecisions([], decisions),
    artifacts: mergeArtifacts([], artifacts),
    updatedAt: options?.now ?? Date.now()
  }, maxChars)
  return { ...room, memory: compacted }
}

/** Rebuilds room memory deterministically from the retained transcript (drops stale compacted items and notes). */
export function rebuildRoomMemory(room: CollabRoom, options?: RoomMemoryOptions): CollabRoom {
  const { memory: _previous, ...rest } = room
  if (!room.messages.length) return { ...rest }
  return advanceRoomMemory({ ...rest }, options)
}

export function setRoomMemoryNotes(
  memory: RoomMemory | undefined,
  notes: string,
  options?: RoomMemoryOptions
): RoomMemory | undefined {
  const maxChars = normalizeMemoryMaxChars(options?.maxChars)
  const trimmed = notes.trim()
  if (!memory && !trimmed) return undefined
  const base = normalizeRoomMemory(memory, maxChars) ?? createEmptyRoomMemory(options?.now ?? Date.now())
  const next = compactRoomMemory({
    ...base,
    notes: trimmed || undefined,
    updatedAt: options?.now ?? Date.now()
  }, maxChars)
  if (!next.notes && !next.coveredCount && !next.digest.length && !next.decisions.length && !next.artifacts.length) {
    return undefined
  }
  return next
}

export interface RoomMemoryRenderOptions {
  maxChars?: number
  /** Message IDs already shown verbatim in the recent window or trigger/brief sections. */
  excludeMessageIds?: ReadonlySet<string>
  /**
   * When set (continuing upstream session), only surface extracted items from these
   * missed message IDs; earlier turns already live in the provider-side session.
   */
  onlyMessageIds?: ReadonlySet<string>
  /** Hark plain-assistant frames must never contain `[FINAL]` or `[HANDOFF]` tokens. */
  plainAssistant?: boolean
}

/** Formats the bounded room memory block for prompt injection or inspection. */
export function roomMemoryBlock(memory: RoomMemory | undefined, options: RoomMemoryRenderOptions = {}): string {
  if (!memory) return ''
  const maxChars = clampInt(options.maxChars, 0, MAX_MEMORY_MAX_CHARS * 4, DEFAULT_MEMORY_PROMPT_CHARS)
  if (maxChars < 64) return ''
  const sanitize = (text: string) => options.plainAssistant ? stripProtocolMarkers(text) : text
  const header = options.plainAssistant ? 'Earlier context & references:' : 'Room memory (earlier context):'
  const sections: string[] = [header]
  const inScope = (messageId: string) => !options.onlyMessageIds || options.onlyMessageIds.has(messageId)

  const notes = memory.notes ? sanitize(memory.notes).trim() : ''
  if (notes) sections.push(`Pinned notes:\n${notes}`)

  const scopedDecisions = options.onlyMessageIds
    ? memory.decisions.filter((d) => inScope(d.messageId))
    : memory.decisions
  if (scopedDecisions.length) {
    const lines = scopedDecisions
      .map((d) => `- [${d.author}] ${sanitize(d.text)}`)
      .filter((line) => line.trim().length > 4)
    if (lines.length) sections.push(`Decisions & constraints:\n${lines.join('\n')}`)
  }

  const scopedArtifacts = options.onlyMessageIds
    ? memory.artifacts.filter((a) => inScope(a.messageId))
    : memory.artifacts
  if (scopedArtifacts.length) {
    const lines = scopedArtifacts.map((a) => `- ${a.ref}${a.label && a.label !== a.ref ? ` (${a.label})` : ''} · ${a.author}`)
    sections.push(`Artifacts & references:\n${lines.join('\n')}`)
  }

  const digestItems = memory.digest.filter((d) =>
    inScope(d.messageId) && (!options.excludeMessageIds || !options.excludeMessageIds.has(d.messageId))
  )
  if (digestItems.length) {
    const foldedPrefix = memory.foldedCount > digestItems.length ? ` (${memory.foldedCount} turns folded)` : ''
    sections.push(`Earlier turns${foldedPrefix}:\n${digestItems.map((d) => `- #${d.index} ${d.author}: ${sanitize(d.text)}`).join('\n')}`)
  }

  if (sections.length === 1) return ''
  let block = sections.join('\n\n')
  if (block.length <= maxChars) return block

  // Drop oldest digest lines first, then oldest artifacts, keeping durable decisions & notes intact.
  const trimmed = compactRoomMemory(memory, maxChars)
  if (trimmed !== memory) return roomMemoryBlock(trimmed, { ...options, maxChars })
  block = sliceSafe(block, 0, maxChars - 1).trimEnd() + '…'
  return block
}

interface CachedDerivedMemory {
  messagesRef: readonly RoomMessage[]
  storedMemory: RoomMemory | undefined
  upToIndex: number
  memory: RoomMemory | undefined
}

const derivedMemoryCache = new WeakMap<CollabRoom, CachedDerivedMemory>()

/**
 * Resolves room memory covering `messages[0..upToIndex-1]`. Uses the stored
 * incremental memory when current; otherwise derives older context on the fly
 * (cached per room/messages reference) so legacy rooms retain >20-message history.
 */
export function resolveTurnMemory(room: CollabRoom, upToIndex: number, maxChars = DEFAULT_MEMORY_MAX_CHARS): RoomMemory | undefined {
  if (upToIndex <= 0 && !room.memory?.notes && !room.memory?.decisions.length && !room.memory?.artifacts.length) {
    return room.memory
  }
  const stored = room.memory
  if (stored && stored.coveredCount >= upToIndex) return stored
  const cached = derivedMemoryCache.get(room)
  if (cached && cached.messagesRef === room.messages && cached.storedMemory === stored && cached.upToIndex === upToIndex) {
    return cached.memory
  }
  const subset: CollabRoom = { ...room, messages: room.messages.slice(0, Math.min(upToIndex, room.messages.length)) }
  const memory = stored ? advanceRoomMemory(subset, { maxChars }).memory : advanceRoomMemory({ ...subset, memory: undefined }, { maxChars }).memory
  derivedMemoryCache.set(room, { messagesRef: room.messages, storedMemory: stored, upToIndex, memory })
  return memory
}

function findRosterMentions(text: string, members: readonly RoomMember[]): string[] {
  if (!text.includes('@') && !text.includes('＠')) return []
  const found: string[] = []
  for (const member of members) {
    if (!member.name) continue
    const escaped = member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\p{Zs}\\t]+')
    const re = new RegExp(`(?:^|[^\\p{Script=Latin}\\p{N}_.+@-])[@＠]${escaped}(?![\\p{Script=Latin}\\p{M}\\p{N}_])`, 'iu')
    if (re.test(text)) found.push(`@${member.name}`)
  }
  return found
}

/**
 * Truncates an oversized message to `maxChars` while keeping `[HANDOFF]` headers,
 * trailing `[HANDOFF]` lines, `[FINAL]` markers, and opening `@mention` routing
 * lines intact so room coordination never breaks under tight budgets.
 */
export function truncateRoomMessage(text: string, maxChars: number, members: readonly RoomMember[] = []): string {
  if (text.length <= maxChars) return text

  let rest = text
  let prefix = ''
  const handoffHead = LEADING_HANDOFF_RE.exec(rest)
  if (handoffHead) {
    prefix += handoffHead[0]
    rest = rest.slice(handoffHead[0].length)
  }
  const finalHead = LEADING_FINAL_RE.exec(rest)
  if (finalHead) {
    prefix += finalHead[0]
    rest = rest.slice(finalHead[0].length)
  }
  const firstLineEnd = rest.indexOf('\n')
  const firstLine = firstLineEnd === -1 ? rest : rest.slice(0, firstLineEnd)
  if (/^(?:\*\*|__)?[\p{Zs}\t]*[@＠]/u.test(firstLine) && firstLine.length <= 320) {
    prefix += firstLineEnd === -1 ? firstLine : rest.slice(0, firstLineEnd + 1)
    rest = firstLineEnd === -1 ? '' : rest.slice(firstLineEnd + 1)
  }

  let suffix = ''
  const handoffTail = TRAILING_HANDOFF_RE.exec(rest)
  if (handoffTail && handoffTail.index > 0) {
    suffix = rest.slice(handoffTail.index)
    rest = rest.slice(0, handoffTail.index)
  }

  const reserve = Math.min(96, Math.max(24, Math.floor(maxChars * 0.25)))
  const bodyBudget = maxChars - prefix.length - suffix.length - reserve
  if (bodyBudget < 24) {
    const marker = '… [truncated] …'
    if (prefix.length + suffix.length + marker.length + 2 <= maxChars) {
      return `${prefix.trimEnd()}\n${marker}\n${suffix.trimStart()}`.trim()
    }
    // Routing control lines take precedence over body truncation when the caller's cap is tiny.
    return [prefix.trimEnd(), suffix.trim()].filter(Boolean).join('\n')
  }

  const headLen = Math.ceil(bodyBudget * 0.65)
  const tailLen = Math.floor(bodyBudget * 0.35)
  const head = sliceSafe(rest, 0, headLen).trimEnd()
  const tail = tailLen > 0 ? sliceSafe(rest, rest.length - tailLen, rest.length).trimStart() : ''
  const omittedStart = head.length
  const omittedEnd = Math.max(omittedStart, rest.length - tail.length)
  const omitted = rest.slice(omittedStart, omittedEnd)
  const omittedMentions = findRosterMentions(omitted, members).filter(
    (tag) => !prefix.includes(tag) && !suffix.includes(tag) && !head.includes(tag) && !tail.includes(tag)
  )
  const mentionNote = omittedMentions.length ? `; mentions: ${omittedMentions.slice(0, 4).join(', ')}` : ''
  const marker = `\n… [truncated ${omitted.length} chars${mentionNote}] …\n`

  let assembled = `${prefix}${head}${marker}${tail}${suffix}`
  if (assembled.length > maxChars) {
    const overflow = assembled.length - maxChars
    const trimmedHead = sliceSafe(head, 0, Math.max(0, head.length - overflow)).trimEnd()
    assembled = `${prefix}${trimmedHead}${marker}${tail}${suffix}`
    if (assembled.length > maxChars) {
      assembled = sliceSafe(`${prefix}${head}${marker}${tail}${suffix}`, 0, maxChars)
    }
  }
  return assembled
}
