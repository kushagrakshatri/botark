import { createId } from '@shared/id'
import {
  mentions,
  normalizeMentionName,
  refusesRoomFrame,
  type CollabRoom,
  type RoomBoard,
  type RoomBoardCheckpoint,
  type RoomBoardDispatchReceipt,
  type RoomBoardItem,
  type RoomBoardItemStatus,
  type RoomBoardPendingApproval,
  type RoomBoardPhase,
  type RoomMember
} from './model'
import { sanitizeArtifactPath, sanitizeArtifactUrl, sliceSafe } from './roomMemory'
import { applyClaims, normalizeClaims } from './teamCoordination'
import { roomWorkScope } from './roomWorkScope'

export const MAX_LEAD_HISTORY = 32
export const BACKGROUND_ITEM_TTL_MS = 15 * 60 * 1000
const MAX_BOARD_ITEMS = 32
const MAX_BOARD_DECISIONS = 24
const MAX_BOARD_QUESTIONS = 24
const MAX_BOARD_ENTRY_CHARS = 220
const MAX_BOARD_SUMMARY_CHARS = 180

const FENCED_BLOCK_RE =
  /^[\p{Zs}\t]*(?<fence>(?<fenceChar>`|~)\k<fenceChar>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^[\p{Zs}\t]*\k<fence>\k<fenceChar>*[\p{Zs}\t]*\r?$|(?![\s\S]))/gimu
const LEAD_LINE_RE = /^[\p{Zs}\t]*\[LEAD\][\p{Zs}\t]*:?[\p{Zs}\t]*(.+)$/iu
const DECISION_LINE_RE = /^[\p{Zs}\t]*\[DECISION\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*(.+)$/iu
const QUESTION_LINE_RE = /^[\p{Zs}\t]*\[QUESTION\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*(.+)$/iu
const ARTIFACT_LINE_RE = /^[\p{Zs}\t]*\[ARTIFACT\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*(.+)$/iu
const PROSE_URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu

const VALID_BOARD_STATUSES = new Set<RoomBoardItemStatus>([
  'pending',
  'running',
  'background',
  'done',
  'failed',
  'skipped'
])
const VALID_BOARD_PHASES = new Set<RoomBoardPhase>(['kickoff', 'executing', 'reviewing', 'done'])

function stripFences(text: string): string {
  return text.replace(FENCED_BLOCK_RE, '\n')
}

function cleanEntry(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/[\p{Zs}\t\r\n]+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${sliceSafe(collapsed, 0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function cleanTrailingPunct(raw: string): string {
  return raw.trim().replace(/[.,;:!?，。；：！？、]+$/u, '')
}

export function recordLeadHistory(history: readonly string[] | undefined, botId: string): string[] {
  if (!botId) return history ? [...history].slice(-MAX_LEAD_HISTORY) : []
  const next = [...(history ?? []), botId]
  return next.length > MAX_LEAD_HISTORY ? next.slice(-MAX_LEAD_HISTORY) : next
}

/**
 * Parses an optional `[LEAD] @ExactName` or `[LEAD] ["<botId>"]` nomination line
 * from a kickoff pitch, returning the nominated member's `botId`.
 */
export function parseLeadNomination(
  text: string,
  members: ReadonlyArray<RoomMember>
): string | undefined {
  if (!text || !members.length) return undefined
  const memberById = new Map(members.map((m) => [m.botId, m]))
  const memberByName = new Map(members.map((m) => [normalizeMentionName(m.name), m]))
  const prose = stripFences(text)
  for (const rawLine of prose.split(/\r?\n/)) {
    const match = LEAD_LINE_RE.exec(rawLine)
    if (!match) continue
    const payload = match[1]!.trim()
    if (!payload) continue

    // 1. JSON array form: [LEAD] ["bot_id"]
    if (payload.startsWith('[')) {
      const endBracket = payload.indexOf(']')
      const jsonSlice = endBracket >= 0 ? payload.slice(0, endBracket + 1) : payload
      try {
        const parsed: unknown = JSON.parse(jsonSlice)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && memberById.has(item)) return item
          }
        }
      } catch {
        /* fall through to mention/name parsing */
      }
    }

    // 2. @ExactName mention form: [LEAD] @ExactName (optionally followed by rationale)
    const mentioned = mentions(payload, members)
    if (mentioned.length > 0) return mentioned[0]!.botId

    // 3. Bare botId or bare member name
    const firstToken = cleanTrailingPunct(payload.replace(/^[@＠]/u, '').split(/[\s—–-]+/u, 1)[0] ?? '')
    if (firstToken && memberById.has(firstToken)) return firstToken
    const normalizedWhole = normalizeMentionName(cleanTrailingPunct(payload.replace(/^[@＠]/u, '')))
    const wholeMatch = memberByName.get(normalizedWhole)
    if (wholeMatch) return wholeMatch.botId
    const tokenMatch = memberByName.get(normalizeMentionName(firstToken))
    if (tokenMatch) return tokenMatch.botId
  }
  return undefined
}

export interface LeadPitch {
  botId: string
  text: string
}

/**
 * Elects the peer Lead for a task from eligible online members:
 * - Counts valid `[LEAD]` nominations from Wave 1 pitches.
 * - Ignores self-only nominations when peers nominated someone else; self-nomination
 *   counts normally if no peer nominated anyone.
 * - On tie (or zero nominations), picks the least-recently-led candidate (never-led first).
 * - Only when vote count and recency are still tied, gently prefers non-`refusesRoomFrame`
 *   members so Hark can still be elected whenever explicitly nominated or mentioned.
 */
export function electTaskLead(
  members: ReadonlyArray<RoomMember>,
  pitches: ReadonlyArray<LeadPitch>,
  onlineBotIds?: ReadonlySet<string> | ReadonlyArray<string>,
  leadHistory?: ReadonlyArray<string>
): RoomMember | undefined {
  if (!members.length) return undefined
  const onlineSet =
    onlineBotIds === undefined
      ? undefined
      : onlineBotIds instanceof Set
        ? onlineBotIds
        : new Set(onlineBotIds)
  const eligible =
    onlineSet && onlineSet.size > 0
      ? members.filter((m) => onlineSet.has(m.botId))
      : [...members]
  const pool = eligible.length > 0 ? eligible : [...members]
  const poolIds = new Set(pool.map((m) => m.botId))

  const peerVotes = new Map<string, number>()
  const selfVotes = new Map<string, number>()
  let totalPeerVotes = 0

  for (const pitch of pitches) {
    const nominatedId = parseLeadNomination(pitch.text, members)
    if (!nominatedId || !poolIds.has(nominatedId)) continue
    if (nominatedId === pitch.botId) {
      selfVotes.set(nominatedId, (selfVotes.get(nominatedId) ?? 0) + 1)
    } else {
      peerVotes.set(nominatedId, (peerVotes.get(nominatedId) ?? 0) + 1)
      totalPeerVotes++
    }
  }

  const effectiveVotes = (botId: string): number =>
    totalPeerVotes > 0 ? (peerVotes.get(botId) ?? 0) : (selfVotes.get(botId) ?? 0)

  const history = leadHistory ?? []
  const recencyIndex = (botId: string): number => history.lastIndexOf(botId)

  const ranked = pool.map((member, index) => ({
    member,
    index,
    votes: effectiveVotes(member.botId),
    recency: recencyIndex(member.botId),
    plainOnly: refusesRoomFrame(member.platform) ? 1 : 0
  }))

  ranked.sort((a, b) => {
    if (b.votes !== a.votes) return b.votes - a.votes
    if (a.recency !== b.recency) return a.recency - b.recency
    if (a.plainOnly !== b.plainOnly) return a.plainOnly - b.plainOnly
    return a.index - b.index
  })

  return ranked[0]?.member
}

export interface ExtractedBoardUpdates {
  decisions: string[]
  openQuestions: string[]
  artifactUrls: string[]
}

/**
 * Extracts structured `[DECISION]`, `[QUESTION]`, `[ARTIFACT]` lines and real
 * `https://` / `http://` URLs from a member reply outside code fences.
 */
export function extractBoardUpdates(text: string): ExtractedBoardUpdates {
  if (!text) return { decisions: [], openQuestions: [], artifactUrls: [] }
  const prose = stripFences(text)
  const decisions: string[] = []
  const openQuestions: string[] = []
  const artifactUrls: string[] = []
  const seenDecisions = new Set<string>()
  const seenQuestions = new Set<string>()
  const seenArtifacts = new Set<string>()

  const pushUnique = (list: string[], seen: Set<string>, value: string) => {
    const key = value.toLowerCase()
    if (!value || seen.has(key)) return
    seen.add(key)
    list.push(value)
  }

  for (const rawLine of prose.split(/\r?\n/)) {
    const line = rawLine.replace(/^[\p{Zs}\t]*(?:[-*+•]|\d+[.)])[\p{Zs}\t]+/u, '').trim()
    if (!line) continue

    const dec = DECISION_LINE_RE.exec(line)
    if (dec) {
      const cleaned = cleanEntry(dec[1]!, MAX_BOARD_ENTRY_CHARS)
      if (cleaned.length >= 2) pushUnique(decisions, seenDecisions, cleaned)
      continue
    }

    const q = QUESTION_LINE_RE.exec(line)
    if (q) {
      const cleaned = cleanEntry(q[1]!, MAX_BOARD_ENTRY_CHARS)
      if (cleaned.length >= 2) pushUnique(openQuestions, seenQuestions, cleaned)
      continue
    }

    const art = ARTIFACT_LINE_RE.exec(line)
    if (art) {
      const rawRef = art[1]!.trim()
      const urlMatch = PROSE_URL_RE.exec(rawRef)
      PROSE_URL_RE.lastIndex = 0
      if (urlMatch) {
        const sanitized = sanitizeArtifactUrl(cleanTrailingPunct(urlMatch[0]))
        if (sanitized) pushUnique(artifactUrls, seenArtifacts, sanitized)
      } else {
        const token = cleanTrailingPunct(rawRef.replace(/^`|`$/g, '').split(/\s+/, 1)[0] ?? '')
        const sanitizedPath = sanitizeArtifactPath(token)
        if (sanitizedPath) pushUnique(artifactUrls, seenArtifacts, sanitizedPath)
      }
      continue
    }

    for (const urlMatch of line.matchAll(PROSE_URL_RE)) {
      const sanitized = sanitizeArtifactUrl(cleanTrailingPunct(urlMatch[0]))
      if (sanitized) pushUnique(artifactUrls, seenArtifacts, sanitized)
    }
  }

  return { decisions, openQuestions, artifactUrls }
}

/**
 * Strips team control lines (`[LEAD]`, `[DECISION]`, `[QUESTION]`, `[ARTIFACT]`)
 * for plain-assistant prompts or compact summaries.
 */
export function stripTeamControlLines(text: string): string {
  if (!text) return ''
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      return !(
        LEAD_LINE_RE.test(trimmed) ||
        DECISION_LINE_RE.test(trimmed) ||
        QUESTION_LINE_RE.test(trimmed) ||
        ARTIFACT_LINE_RE.test(trimmed)
      )
    })
    .join('\n')
    .trim()
}

export function summarizeReplyForBoard(text: string, fallback = 'Completed turn'): string {
  const cleaned = stripFences(stripTeamControlLines(text))
    .replace(/^[\p{Zs}\t]*\[(?:HANDOFF|FINAL)\][^\r\n]*(?:\r?\n|$)/gimu, '')
    .replace(/^[\p{Zs}\t]*\[(?:CHECKPOINT|STATUS|NEEDS[ _-]?YOU|WAITING(?:[ _-]ON[ _-]YOU)?)\][\p{Zs}\t:：—–-]*/gimu, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*+•]\s+/, '').trim())
    .find((line) => line.length > 0)
  return cleaned ? cleanEntry(cleaned, MAX_BOARD_SUMMARY_CHARS) : fallback
}

function mergeUniqueStrings(
  existing: readonly string[],
  incoming: readonly string[],
  maxItems: number
): string[] {
  if (!incoming.length) return [...existing].slice(-maxItems)
  const map = new Map<string, string>()
  for (const item of existing) map.set(item.toLowerCase(), item)
  for (const item of incoming) {
    const key = item.toLowerCase()
    map.delete(key)
    map.set(key, item)
  }
  const values = [...map.values()]
  return values.length > maxItems ? values.slice(-maxItems) : values
}

export interface BoardItemCorrelation {
  taskId?: string
  itemId?: string
  attemptId?: string
  /** Session the late reply arrived on, when the platform reports one. */
  sessionId?: string
}

const TERMINAL_BOARD_STATUSES = new Set<RoomBoardItemStatus>(['done', 'failed', 'skipped'])

export function isTerminalBoardStatus(status: RoomBoardItemStatus): boolean {
  return TERMINAL_BOARD_STATUSES.has(status)
}

function optionalId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function correlationFields(
  board: RoomBoard,
  existing: RoomBoardItem | undefined,
  patch: { status: RoomBoardItemStatus; taskId?: string; attemptId?: string }
): Pick<RoomBoardItem, 'taskId' | 'attemptId'> {
  const taskId = optionalId(patch.taskId) ?? existing?.taskId ?? optionalId(board.taskId)
  if (patch.status === 'background') {
    const attemptId =
      optionalId(patch.attemptId) ??
      (existing?.status === 'background' ? existing.attemptId : undefined) ??
      createId('attempt')
    return { ...(taskId ? { taskId } : {}), attemptId }
  }
  const attemptId = optionalId(patch.attemptId)
  return {
    ...(taskId ? { taskId } : {}),
    ...(attemptId ? { attemptId } : {})
  }
}

export function boardItemMatchesCorrelation(
  item: RoomBoardItem,
  board: RoomBoard,
  correlation?: BoardItemCorrelation
): boolean {
  // A reply from a different session than the parked turn is unrelated, even with no other correlation.
  // When the parked turn recorded its session, only a reply on that same session may complete it.
  if (item.sessionId && correlation?.sessionId !== item.sessionId) return false
  if (!correlation) return true
  if (correlation.itemId && item.id !== correlation.itemId) return false
  if (correlation.attemptId && item.attemptId !== correlation.attemptId) return false
  if (correlation.taskId) {
    const taskId = item.taskId ?? board.taskId
    if (taskId !== correlation.taskId) return false
  }
  return true
}

export function findBackgroundBoardItems(
  board: RoomBoard,
  ownerBotId: string,
  correlation?: BoardItemCorrelation
): RoomBoardItem[] {
  return board.items.filter(
    (item) =>
      item.ownerBotId === ownerBotId &&
      item.status === 'background' &&
      boardItemMatchesCorrelation(item, board, correlation)
  )
}

/**
 * Transitions expired `background` items to `failed` with `timedOut: true`.
 * When `options.requireSessionId` is true (e.g. on persistence rehydration),
 * any `background` item missing `sessionId` is also reaped because it can never
 * correlate after a restart. Returns the original `board` reference if nothing changed.
 */
export function reapExpiredBackgroundItems(
  board: RoomBoard,
  now = Date.now(),
  options?: { requireSessionId?: boolean }
): RoomBoard {
  let changed = false
  const nextItems = board.items.map((item) => {
    if (item.status !== 'background') return item
    const deadline = item.expiresAt ?? item.updatedAt + BACKGROUND_ITEM_TTL_MS
    const missingSession = Boolean(options?.requireSessionId && !item.sessionId)
    if (deadline > now && !missingSession) return item
    changed = true
    const { expiresAt: _dropExpiry, ...rest } = item
    return {
      ...rest,
      status: 'failed' as const,
      timedOut: true,
      summary: 'Timed out in background (no reply received)',
      updatedAt: now
    }
  })
  if (!changed) return board
  return { ...board, items: nextItems, updatedAt: now }
}

export function upsertBoardItem(
  board: RoomBoard,
  patch: {
    ownerBotId: string
    ownerName: string
    summary: string
    status: RoomBoardItemStatus
    artifactUrl?: string
    updatedAt?: number
    taskId?: string
    attemptId?: string
    sessionId?: string
    itemId?: string
    required?: boolean
    wave?: number
    startedAt?: number
    expiresAt?: number
    timedOut?: boolean
    passed?: boolean
  }
): RoomBoard {
  const now = patch.updatedAt ?? Date.now()
  // Without an item id, prefer the owner's latest foreground item so a reply never overwrites a
  // background item that is still waiting for its own correlated completion.
  const ownerForegroundIdx = patch.itemId
    ? -1
    : board.items.findLastIndex((item) => item.ownerBotId === patch.ownerBotId && item.status !== 'background')
  // An owner whose only items are background gets a distinct foreground item; only a `background`
  // patch may update an existing background item by owner.
  const existingIdx = patch.itemId
    ? board.items.findIndex((item) => item.id === patch.itemId)
    : ownerForegroundIdx >= 0
      ? ownerForegroundIdx
      : patch.status === 'background'
        ? board.items.findLastIndex((item) => item.ownerBotId === patch.ownerBotId)
        : -1
  const existing = existingIdx >= 0 ? board.items[existingIdx] : undefined
  const ids = correlationFields(board, existing, patch)
  const resolvedRequired =
    patch.required === false || patch.passed === true
      ? false
      : Boolean(patch.required || existing?.required)
  const resolvedSessionId = optionalId(patch.sessionId) ?? existing?.sessionId
  const resolvedWave =
    typeof patch.wave === 'number' && Number.isFinite(patch.wave)
      ? Math.floor(patch.wave)
      : existing?.wave
  const resolvedStartedAt =
    typeof patch.startedAt === 'number' && Number.isFinite(patch.startedAt)
      ? patch.startedAt
      : existing?.startedAt
  const resolvedExpiresAt =
    patch.status === 'background'
      ? (typeof patch.expiresAt === 'number' && Number.isFinite(patch.expiresAt)
          ? patch.expiresAt
          : existing?.expiresAt)
      : undefined
  const resolvedTimedOut =
    patch.timedOut === true ? true : patch.timedOut === false ? undefined : patch.status === 'failed' ? existing?.timedOut : undefined
  const resolvedPassed =
    patch.passed === true ? true : patch.passed === false ? undefined : patch.status === 'skipped' ? existing?.passed : undefined

  const nextItem: RoomBoardItem =
    existing
      ? {
          id: existing.id,
          ownerBotId: existing.ownerBotId,
          ownerName: patch.ownerName,
          summary: cleanEntry(patch.summary, MAX_BOARD_SUMMARY_CHARS),
          status: patch.status,
          ...(patch.artifactUrl
            ? { artifactUrl: patch.artifactUrl }
            : existing.artifactUrl
              ? { artifactUrl: existing.artifactUrl }
              : {}),
          ...(ids.taskId ? { taskId: ids.taskId } : {}),
          ...(ids.attemptId ? { attemptId: ids.attemptId } : {}),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          ...(resolvedRequired ? { required: true } : {}),
          ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
          ...(resolvedStartedAt !== undefined ? { startedAt: resolvedStartedAt } : {}),
          ...(resolvedExpiresAt !== undefined ? { expiresAt: resolvedExpiresAt } : {}),
          ...(resolvedTimedOut ? { timedOut: true } : {}),
          ...(resolvedPassed ? { passed: true } : {}),
          updatedAt: now
        }
      : {
          id: optionalId(patch.itemId) ?? createId('item'),
          ownerBotId: patch.ownerBotId,
          ownerName: patch.ownerName,
          summary: cleanEntry(patch.summary, MAX_BOARD_SUMMARY_CHARS),
          status: patch.status,
          ...(patch.artifactUrl ? { artifactUrl: patch.artifactUrl } : {}),
          ...ids,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          ...(resolvedRequired ? { required: true } : {}),
          ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
          ...(resolvedStartedAt !== undefined ? { startedAt: resolvedStartedAt } : {}),
          ...(resolvedExpiresAt !== undefined ? { expiresAt: resolvedExpiresAt } : {}),
          ...(resolvedTimedOut ? { timedOut: true } : {}),
          ...(resolvedPassed ? { passed: true } : {}),
          updatedAt: now
        }
  const items =
    existingIdx >= 0
      ? board.items.map((item, idx) => (idx === existingIdx ? nextItem : item))
      : [...board.items, nextItem].slice(-MAX_BOARD_ITEMS)
  return { ...board, items, updatedAt: now }
}

/**
 * Completes exactly one correlated background item. Duplicate or late callbacks
 * that miss the in-flight attempt, or that arrive after a terminal status, are no-ops.
 */
export function completeBackgroundBoardItem(
  board: RoomBoard,
  ownerBotId: string,
  ownerName: string,
  replyText: string,
  correlation?: BoardItemCorrelation,
  now = Date.now()
): RoomBoard {
  const matches = findBackgroundBoardItems(board, ownerBotId, correlation)
  if (matches.length !== 1) return board
  const target = matches[0]!
  if (isTerminalBoardStatus(target.status) || target.status !== 'background') return board
  const extracted = extractBoardUpdates(replyText)
  const summary = summarizeReplyForBoard(replyText, 'Completed')
  const artifactUrl = extracted.artifactUrls[0]
  const withItem = upsertBoardItem(board, {
    ownerBotId,
    ownerName,
    summary,
    status: 'done',
    itemId: target.id,
    ...(target.taskId ? { taskId: target.taskId } : {}),
    ...(artifactUrl ? { artifactUrl } : {}),
    updatedAt: now
  })
  const claimed = applyClaims(withItem.claims, ownerBotId, ownerName, replyText, now)
  return {
    ...withItem,
    decisions: mergeUniqueStrings(withItem.decisions, extracted.decisions, MAX_BOARD_DECISIONS),
    openQuestions: mergeUniqueStrings(
      withItem.openQuestions,
      [...extracted.openQuestions, ...claimed.conflicts.map((c) => cleanEntry(c, MAX_BOARD_ENTRY_CHARS))],
      MAX_BOARD_QUESTIONS
    ),
    ...(claimed.claims.length ? { claims: claimed.claims } : withItem.claims ? { claims: [] } : {}),
    updatedAt: now
  }
}

export function applyReplyUpdatesToBoard(
  board: RoomBoard,
  ownerBotId: string,
  ownerName: string,
  replyText: string,
  status: RoomBoardItemStatus = 'done',
  now = Date.now()
): RoomBoard {
  const extracted = extractBoardUpdates(replyText)
  const summary = summarizeReplyForBoard(replyText, status === 'done' ? 'Completed' : status)
  const artifactUrl = extracted.artifactUrls[0]
  const withItem = upsertBoardItem(board, {
    ownerBotId,
    ownerName,
    summary,
    status,
    ...(artifactUrl ? { artifactUrl } : {}),
    updatedAt: now
  })
  const claimed = applyClaims(withItem.claims, ownerBotId, ownerName, replyText, now)
  return {
    ...withItem,
    decisions: mergeUniqueStrings(withItem.decisions, extracted.decisions, MAX_BOARD_DECISIONS),
    openQuestions: mergeUniqueStrings(
      withItem.openQuestions,
      [...extracted.openQuestions, ...claimed.conflicts.map((c) => cleanEntry(c, MAX_BOARD_ENTRY_CHARS))],
      MAX_BOARD_QUESTIONS
    ),
    ...(claimed.claims.length ? { claims: claimed.claims } : withItem.claims ? { claims: [] } : {}),
    updatedAt: now
  }
}

const PLAIN_PHASE_LABELS: Record<RoomBoardPhase, string> = {
  kickoff: 'Initial pitches',
  executing: 'In progress',
  reviewing: 'Peer review',
  done: 'Complete'
}

const PLAIN_STATUS_LABELS: Record<RoomBoardItemStatus, string> = {
  pending: 'pending',
  running: 'working',
  background: 'still working in background',
  done: 'done',
  failed: 'unavailable (failed)',
  skipped: 'skipped (offline)'
}

/**
 * Formats the Living Team Board for injection into `turnPrompt`.
 * Uses plain natural language (zero protocol jargon) for `plainAssistant` platforms (e.g. Hark).
 */
export function formatTeamBoardBlock(
  room: CollabRoom,
  plainAssistant: boolean,
  maxChars = 1_800
): string {
  const board = room.board
  if (!board) return ''
  const lead = board.leadBotId ? room.members.find((m) => m.botId === board.leadBotId) : undefined
  const lines: string[] = []

  if (plainAssistant) {
    lines.push(`Team status (Round ${board.wave} · ${board.checkpoint ? (board.checkpoint.kind === 'needs_user' ? 'Waiting for the user' : 'Round ended, work continues') : PLAIN_PHASE_LABELS[board.phase]}):`)
    if (board.checkpoint?.reasons.length) lines.push(`Still open: ${board.checkpoint.reasons.join('; ')}`)
    lines.push(`Goal: ${cleanEntry(board.brief || room.brief || room.title, 220)}`)
    if (room.id) lines.push(`BotArk work scope (pass as scope to claim_resource): ${roomWorkScope(room.id, board.taskId)}`)
    lines.push(
      lead
        ? `Task lead: ${lead.name}`
        : 'Task lead: Pending selection after initial responses'
    )
    if (board.items.length > 0) {
      lines.push('Current tasks:')
      for (const item of board.items) {
        const artifact = item.artifactUrl ? ` (${item.artifactUrl})` : ''
        const statusLabel = item.status === 'skipped' && item.passed ? 'passed' : PLAIN_STATUS_LABELS[item.status]
        lines.push(`- ${item.ownerName} (${statusLabel}): ${item.summary}${artifact}`)
      }
    }
    if (board.claims?.length) {
      lines.push('Claimed actions (advisory; only the claimer does these, others review):')
      for (const c of board.claims.slice(-8)) lines.push(`- ${c.label} — ${c.ownerName}`)
    }
    if (board.decisions.length > 0) {
      lines.push('Decisions so far:')
      for (const d of board.decisions.slice(-8)) lines.push(`- ${d}`)
    }
    if (board.openQuestions.length > 0) {
      lines.push('Open questions:')
      for (const q of board.openQuestions.slice(-6)) lines.push(`- ${q}`)
    }
  } else {
    lines.push(`Team Board (Wave ${board.wave} · Phase: ${board.checkpoint ? `${board.phase}, ${board.checkpoint.kind}` : board.phase}):`)
    if (board.checkpoint?.reasons.length) lines.push(`Still open: ${board.checkpoint.reasons.join('; ')}`)
    lines.push(`Goal: ${cleanEntry(board.brief || room.brief || room.title, 220)}`)
    if (room.id) lines.push(`Work scope: ${roomWorkScope(room.id, board.taskId)}`)
    lines.push(lead ? `Elected Lead: @${lead.name}` : 'Elected Lead: Pending kickoff election')
    if (board.items.length > 0) {
      lines.push('Active Tasks & Statuses:')
      for (const item of board.items) {
        const artifact = item.artifactUrl ? ` · Artifact: ${item.artifactUrl}` : ''
        lines.push(`- @${item.ownerName} [${item.status}]: ${item.summary}${artifact}`)
      }
    }
    if (board.claims?.length) {
      lines.push('Claims (advisory, not a lock; do not duplicate, review instead):')
      for (const c of board.claims.slice(-8)) lines.push(`- ${c.label} — @${c.ownerName}`)
    }
    if (board.decisions.length > 0) {
      lines.push('Decisions:')
      for (const d of board.decisions.slice(-8)) lines.push(`- ${d}`)
    }
    if (board.openQuestions.length > 0) {
      lines.push('Open Questions:')
      for (const q of board.openQuestions.slice(-6)) lines.push(`- ${q}`)
    }
  }

  const joined = lines.join('\n')
  if (joined.length <= maxChars) return joined
  return `${sliceSafe(joined, 0, Math.max(32, maxChars - 1)).trimEnd()}…`
}

export function normalizeRoomBoard(raw: unknown): RoomBoard | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const taskId = typeof rec.taskId === 'string' && rec.taskId.trim() ? rec.taskId.trim() : ''
  if (!taskId) return undefined
  const phase: RoomBoardPhase =
    typeof rec.phase === 'string' && VALID_BOARD_PHASES.has(rec.phase as RoomBoardPhase)
      ? (rec.phase as RoomBoardPhase)
      : 'executing'
  const wave =
    typeof rec.wave === 'number' && Number.isFinite(rec.wave) && rec.wave >= 1
      ? Math.floor(rec.wave)
      : 1
  const brief = typeof rec.brief === 'string' ? rec.brief : ''
  const leadBotId = typeof rec.leadBotId === 'string' && rec.leadBotId.trim() ? rec.leadBotId.trim() : undefined
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now()
  const items: RoomBoardItem[] = Array.isArray(rec.items)
    ? rec.items
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .map((item): RoomBoardItem | undefined => {
          const ownerBotId = typeof item.ownerBotId === 'string' ? item.ownerBotId.trim() : ''
          const ownerName = typeof item.ownerName === 'string' ? item.ownerName.trim() : ''
          if (!ownerBotId || !ownerName) return undefined
          const status: RoomBoardItemStatus =
            typeof item.status === 'string' && VALID_BOARD_STATUSES.has(item.status as RoomBoardItemStatus)
              ? (item.status as RoomBoardItemStatus)
              : 'pending'
          const artifactUrl =
            typeof item.artifactUrl === 'string' && item.artifactUrl.trim()
              ? item.artifactUrl.trim()
              : undefined
          const itemTaskId = optionalId(item.taskId)
          const attemptId = optionalId(item.attemptId)
          const itemSessionId = optionalId(item.sessionId)
          const itemWave =
            typeof item.wave === 'number' && Number.isFinite(item.wave) && item.wave >= 1
              ? Math.floor(item.wave)
              : undefined
          const startedAt =
            typeof item.startedAt === 'number' && Number.isFinite(item.startedAt)
              ? item.startedAt
              : undefined
          const expiresAt =
            typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)
              ? item.expiresAt
              : undefined
          return {
            id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : createId('item'),
            ownerBotId,
            ownerName,
            summary: typeof item.summary === 'string' ? cleanEntry(item.summary, MAX_BOARD_SUMMARY_CHARS) : '',
            status,
            ...(artifactUrl ? { artifactUrl } : {}),
            ...(itemTaskId ? { taskId: itemTaskId } : {}),
            ...(attemptId ? { attemptId } : {}),
            ...(itemSessionId ? { sessionId: itemSessionId } : {}),
            ...(item.required === true ? { required: true } : {}),
            ...(itemWave !== undefined ? { wave: itemWave } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(item.timedOut === true ? { timedOut: true } : {}),
            ...(item.passed === true ? { passed: true } : {}),
            updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : updatedAt
          }
        })
        .filter((item): item is RoomBoardItem => Boolean(item))
        .slice(-MAX_BOARD_ITEMS)
    : []
  const decisions = Array.isArray(rec.decisions)
    ? rec.decisions
        .filter((d): d is string => typeof d === 'string' && Boolean(d.trim()))
        .map((d) => cleanEntry(d, MAX_BOARD_ENTRY_CHARS))
        .slice(-MAX_BOARD_DECISIONS)
    : []
  const openQuestions = Array.isArray(rec.openQuestions)
    ? rec.openQuestions
        .filter((q): q is string => typeof q === 'string' && Boolean(q.trim()))
        .map((q) => cleanEntry(q, MAX_BOARD_ENTRY_CHARS))
        .slice(-MAX_BOARD_QUESTIONS)
    : []

  const claims = normalizeClaims(rec.claims)
  const checkpoint = normalizeCheckpoint(rec.checkpoint)
  const pendingApproval = normalizePendingApproval(rec.pendingApproval, taskId)
  const intent = rec.resumeDispatch as Record<string, unknown> | undefined
  const resumeDispatch = intent && intent.taskId === taskId && typeof intent.triggerId === 'string' &&
    typeof intent.leadBotId === 'string' && typeof intent.round === 'number' && Number.isSafeInteger(intent.round) && intent.round >= 0
      ? { taskId, triggerId: intent.triggerId, leadBotId: intent.leadBotId, round: intent.round } : undefined
  const verificationNotes = Array.isArray(rec.verificationNotes)
    ? rec.verificationNotes
        .filter((n): n is string => typeof n === 'string' && Boolean(n.trim()))
        .map((n) => cleanEntry(n, MAX_BOARD_ENTRY_CHARS))
        .slice(0, 8)
    : undefined
  const lastDispatch = normalizeDispatchReceipt(rec.lastDispatch)

  return {
    taskId,
    brief,
    ...(leadBotId ? { leadBotId } : {}),
    phase,
    wave,
    items,
    decisions,
    openQuestions,
    ...(claims ? { claims } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(resumeDispatch ? { resumeDispatch } : {}),
    ...(verificationNotes && verificationNotes.length > 0 ? { verificationNotes } : {}),
    ...(lastDispatch ? { lastDispatch } : {}),
    updatedAt
  }
}

function normalizePendingApproval(
  raw: unknown,
  boardTaskId: string
): RoomBoardPendingApproval | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  const taskId = typeof rec.taskId === 'string' ? rec.taskId.trim() : ''
  const ownerBotId = typeof rec.ownerBotId === 'string' ? rec.ownerBotId.trim() : ''
  const ownerName = typeof rec.ownerName === 'string' ? rec.ownerName.trim() : ''
  const rawSummary = typeof rec.summary === 'string' ? cleanEntry(rec.summary, MAX_BOARD_ENTRY_CHARS) : ''
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : undefined
  if (!id || taskId !== boardTaskId || !ownerBotId || !ownerName || !rawSummary || createdAt === undefined) {
    return undefined
  }
  const actionLabel =
    typeof rec.actionLabel === 'string' && rec.actionLabel.trim()
      ? cleanEntry(rec.actionLabel, 80)
      : undefined
  const options = Array.isArray(rec.options)
    ? rec.options
        .filter((o): o is string => typeof o === 'string' && Boolean(o.trim()))
        .map((o) => cleanEntry(o, 120))
        .slice(0, 8)
    : undefined
  return {
    id,
    taskId,
    ownerBotId,
    ownerName,
    summary: rawSummary,
    ...(actionLabel ? { actionLabel } : {}),
    ...(options && options.length > 0 ? { options } : {}),
    createdAt
  }
}

function normalizeDispatchReceipt(raw: unknown): RoomBoardDispatchReceipt | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const wave =
    typeof rec.wave === 'number' && Number.isFinite(rec.wave) && rec.wave >= 1
      ? Math.floor(rec.wave)
      : undefined
  const at = typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : undefined
  if (wave === undefined || at === undefined) return undefined
  const dispatched = Array.isArray(rec.dispatched)
    ? rec.dispatched
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && !Array.isArray(d)))
        .map((d) => ({
          botId: typeof d.botId === 'string' ? d.botId.trim() : '',
          name: typeof d.name === 'string' ? d.name.trim() : ''
        }))
        .filter((d) => Boolean(d.botId && d.name))
        .slice(0, 16)
    : []
  const skipped = Array.isArray(rec.skipped)
    ? rec.skipped
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
        .map((s) => ({
          botId: typeof s.botId === 'string' ? s.botId.trim() : '',
          name: typeof s.name === 'string' ? s.name.trim() : '',
          reason: typeof s.reason === 'string' ? cleanEntry(s.reason, MAX_BOARD_ENTRY_CHARS) : ''
        }))
        .filter((s) => Boolean(s.botId && s.name && s.reason))
        .slice(0, 16)
    : []
  const unresolved = Array.isArray(rec.unresolved)
    ? rec.unresolved
        .filter((u): u is string => typeof u === 'string' && Boolean(u.trim()))
        .map((u) => cleanEntry(u, MAX_BOARD_ENTRY_CHARS))
        .slice(0, 16)
    : undefined
  return {
    wave,
    at,
    dispatched,
    skipped,
    ...(unresolved && unresolved.length > 0 ? { unresolved } : {})
  }
}

function normalizeCheckpoint(raw: unknown): RoomBoardCheckpoint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const kind = rec.kind === 'needs_user' ? 'needs_user' : rec.kind === 'checkpoint' ? 'checkpoint' : undefined
  if (!kind) return undefined
  const at = typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : Date.now()
  const reasons = Array.isArray(rec.reasons)
    ? rec.reasons.filter((r): r is string => typeof r === 'string' && Boolean(r.trim())).map((r) => cleanEntry(r, MAX_BOARD_ENTRY_CHARS)).slice(0, 8)
    : []
  return { kind, at, reasons, ...(kind === 'checkpoint' && typeof rec.resumeRound === 'number' && Number.isSafeInteger(rec.resumeRound) && rec.resumeRound >= 0 ? { resumeRound: rec.resumeRound } : {}), ...(kind === 'checkpoint' && typeof rec.resumeTriggerId === 'string' ? { resumeTriggerId: rec.resumeTriggerId } : {}) }
}

const CHECKPOINT_MARKER_RE = /^\s*\[(CHECKPOINT|STATUS|NEEDS[ _-]?YOU|WAITING(?:[ _-]ON[ _-]YOU)?)\](?:\s|$)/i

/** `[CHECKPOINT]`/`[STATUS]` → round ends, goal open; `[NEEDS YOU]`/`[WAITING]` → waiting on the user. */
export function checkpointMarker(text: string): RoomBoardCheckpoint['kind'] | undefined {
  const m = CHECKPOINT_MARKER_RE.exec(text)
  if (!m) return undefined
  return /^(?:STATUS|CHECKPOINT)$/i.test(m[1]!) ? 'checkpoint' : 'needs_user'
}

const DONE_CLAIM_RE = /\b(?:verified|deployed|merged|pushed|committed|swapped|shipped|(?:tests?|suite) (?:pass|passed|passing|green)|all (?:\d[\d,]*\s+)?tests pass)\b/i

export interface FinalGate {
  ok: boolean
  kind: RoomBoardCheckpoint['kind']
  reasons: string[]
}

export interface FinalGateContext {
  /** Things only the user can clear: approval cards waiting in BotArk. */
  waitingOnUser?: readonly string[]
  /** Work in flight outside the board: held locks, approved actions not yet carried out. */
  inFlight?: readonly string[]
  /**
   * Evidence recorded before this final, for this task (a teammate's PR/commit artifact or a board
   * item link). Links or counts written only in the final text don't count.
   */
  hasRecordedEvidence?: boolean
  /** BotArk's connector could not be read, so open approvals and locks are unknown. */
  connectorUnavailable?: boolean
}

/**
 * A team [FINAL] closes the goal only when no required work is open: nothing running (besides the
 * lead's own turn), in the background, pending, failed, or assigned to a member who was offline; no
 * open questions or approvals waiting on the user; no held locks or unused approvals; and any
 * done/verified/merged claim is backed by evidence recorded earlier in the task.
 */
export function evaluateFinalGate(board: RoomBoard, leadBotId: string, finalText: string, ctx: FinalGateContext = {}): FinalGate {
  const reasons: string[] = []
  let userReasons = 0
  for (const item of board.items) {
    if (item.status === 'done') continue
    if (item.status === 'skipped') {
      if (item.required && !item.passed) reasons.push(`${item.ownerName} was assigned work but was offline`)
      continue
    }
    if (item.status === 'running' && item.ownerBotId === leadBotId) continue
    const what =
      item.status === 'background'
        ? 'working in background'
        : item.status === 'failed'
          ? 'failed a required step'
          : item.status === 'pending'
            ? 'has pending work'
            : 'still working'
    reasons.push(`${item.ownerName} ${what}`)
  }
  if (board.openQuestions.length > 0) {
    reasons.push(`${board.openQuestions.length} open question(s) for you`)
    userReasons++
  }
  for (const w of ctx.waitingOnUser ?? []) {
    reasons.push(`Waiting for your approval: ${cleanEntry(w, 160)}`)
    userReasons++
  }
  for (const f of ctx.inFlight ?? []) reasons.push(cleanEntry(f, 160))
  if (ctx.connectorUnavailable) reasons.push("Couldn't check BotArk approvals and locks")
  if (DONE_CLAIM_RE.test(finalText) && !ctx.hasRecordedEvidence) reasons.push('done claim without recorded evidence')
  return { ok: reasons.length === 0, kind: userReasons > 0 && userReasons === reasons.length ? 'needs_user' : 'checkpoint', reasons }
}

export function normalizeLeadHistory(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const cleaned = raw
    .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
    .map((id) => id.trim())
    .slice(-MAX_LEAD_HISTORY)
  return cleaned.length > 0 ? cleaned : undefined
}
