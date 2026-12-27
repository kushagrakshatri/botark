import type { RoomMember } from './model'

export function normalizeMentionName(name: string): string {
  return name.normalize('NFC').replace(/[\p{Zs}\t]+/gu, ' ').replace(/ *[·•・] */g, '·').trim().toLowerCase()
}

export function shortMentionAliases(normalizedName: string): string[] {
  const aliases = new Set<string>()
  const dotIdx = normalizedName.indexOf('·')
  const beforeDot = dotIdx > 0 ? normalizedName.slice(0, dotIdx).trim() : ''
  if (beforeDot) aliases.add(beforeDot)
  for (const base of [normalizedName, beforeDot]) {
    if (!base) continue
    const stripped = base.replace(/ bot$/u, '').trim()
    if (stripped && stripped !== base) aliases.add(stripped)
  }
  aliases.delete(normalizedName)
  return [...aliases]
}

/**
 * Resolves a team target string against `roster` in strict priority order:
 * 1. Exact `member.botId`
 * 2. Normalized full `member.name` (stripping optional leading `@`/`＠`)
 * 3. Unambiguous short alias (prefix before `·`/`•`/`・` or base before trailing ` bot`,
 *    only when unique in `roster`).
 */
export function resolveTeamMemberTarget(
  raw: string,
  roster: ReadonlyArray<RoomMember>
): RoomMember | undefined {
  const trimmed = raw.trim()
  if (!trimmed || !roster.length) return undefined

  // 1. Exact botId match
  for (const member of roster) {
    if (member.botId === trimmed) return member
  }

  // 2. Normalized full display name (optional leading @ / ＠)
  const strippedAt = trimmed.replace(/^[@＠]+/u, '').trim()
  if (!strippedAt) return undefined
  const normalizedTarget = normalizeMentionName(strippedAt)
  if (!normalizedTarget) return undefined

  const fullNames = new Set<string>()
  for (const member of roster) {
    const norm = normalizeMentionName(member.name)
    if (!norm) continue
    fullNames.add(norm)
    if (norm === normalizedTarget) return member
  }

  // 3. Unambiguous short alias
  const aliasCandidates = new Map<string, RoomMember | null>()
  for (const member of roster) {
    const norm = normalizeMentionName(member.name)
    if (!norm) continue
    for (const alias of shortMentionAliases(norm)) {
      if (fullNames.has(alias)) continue
      const existing = aliasCandidates.get(alias)
      if (existing === undefined) aliasCandidates.set(alias, member)
      else if (existing && existing.botId !== member.botId) aliasCandidates.set(alias, null)
    }
  }

  return aliasCandidates.get(normalizedTarget) ?? undefined
}

export interface TeamNeedsUserMetadata {
  question?: string
  actionLabel?: string
  options?: string[]
}

export type StructuredTeamActionKind = 'dispatch' | 'final' | 'needs_user' | 'checkpoint' | 'pass'

export interface ParsedTeamDirectives {
  /** Present when an explicit [HANDOFF] line or structured botark-team dispatch block was found. */
  hasExplicitHandoff: boolean
  handoffBotIds: string[]
  unresolvedTargets: string[]
  /** Optional per-target task overrides from a structured botark-team JSON block. */
  targetTasks?: Record<string, string>
  /** Explicit structured action if emitted via ```botark-team``` or [TEAM_ACTION]. */
  structuredAction?: StructuredTeamActionKind
  /** Optional structured needs_user metadata (question, options, actionLabel). */
  needsUser?: TeamNeedsUserMetadata
  /** Optional checkpoint reason when structuredAction === 'checkpoint'. */
  checkpointReason?: string
  /** True when a peer explicitly emitted [PASS] (or structured pass). */
  passed: boolean
  passReason?: string
  /** Cleaned display text with control-only [HANDOFF] / [TEAM_ACTION] / ```botark-team``` lines removed. */
  displayText: string
}

type ParsedStructuredAction =
  | {
      action: 'dispatch'
      targets: Array<{ raw: string; task?: string }>
    }
  | {
      action: 'final'
      summary?: string
    }
  | {
      action: 'needs_user'
      needsUser: TeamNeedsUserMetadata
    }
  | {
      action: 'checkpoint'
      reason?: string
    }
  | {
      action: 'pass'
      reason?: string
    }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function parseStructuredTeamAction(rawJson: string): ParsedStructuredAction | undefined {
  const trimmed = rawJson.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined
  const action = parsed.action
  if (typeof action !== 'string') return undefined

  switch (action) {
    case 'dispatch': {
      if (!Array.isArray(parsed.targets)) return undefined
      const targets: Array<{ raw: string; task?: string }> = []
      for (const entry of parsed.targets) {
        if (typeof entry === 'string') {
          const raw = entry.trim()
          if (!raw) return undefined
          targets.push({ raw })
        } else if (isPlainObject(entry)) {
          const raw =
            optionalTrimmedString(entry.botId) ??
            optionalTrimmedString(entry.target) ??
            optionalTrimmedString(entry.name)
          if (!raw) return undefined
          const task = optionalTrimmedString(entry.task)
          targets.push(task ? { raw, task } : { raw })
        } else {
          return undefined
        }
      }
      return { action: 'dispatch', targets }
    }
    case 'final': {
      if (parsed.summary !== undefined && typeof parsed.summary !== 'string') return undefined
      const summary = optionalTrimmedString(parsed.summary)
      return summary ? { action: 'final', summary } : { action: 'final' }
    }
    case 'needs_user': {
      if (parsed.question !== undefined && typeof parsed.question !== 'string') return undefined
      if (parsed.actionLabel !== undefined && typeof parsed.actionLabel !== 'string') return undefined
      if (parsed.options !== undefined && !Array.isArray(parsed.options)) return undefined
      const question = optionalTrimmedString(parsed.question)
      const actionLabel = optionalTrimmedString(parsed.actionLabel)
      let options: string[] | undefined
      if (Array.isArray(parsed.options)) {
        if (!parsed.options.every((o): o is string => typeof o === 'string')) return undefined
        const cleaned = parsed.options.map((o) => o.trim()).filter(Boolean)
        if (cleaned.length > 0) options = cleaned
      }
      const needsUser: TeamNeedsUserMetadata = {
        ...(question ? { question } : {}),
        ...(actionLabel ? { actionLabel } : {}),
        ...(options ? { options } : {})
      }
      return { action: 'needs_user', needsUser }
    }
    case 'checkpoint': {
      if (parsed.reason !== undefined && typeof parsed.reason !== 'string') return undefined
      const reason = optionalTrimmedString(parsed.reason)
      return reason ? { action: 'checkpoint', reason } : { action: 'checkpoint' }
    }
    case 'pass': {
      if (parsed.reason !== undefined && typeof parsed.reason !== 'string') return undefined
      const reason = optionalTrimmedString(parsed.reason)
      return reason ? { action: 'pass', reason } : { action: 'pass' }
    }
    default:
      return undefined
  }
}

const FENCE_OPEN_RE = /^[\p{Zs}\t]*((`{3,}|~{3,}))(.*)$/u
const BOTARK_TEAM_INFO_RE = /^(?:json[\p{Zs}\t]+)?botark-team(?:[\p{Zs}\t]+.*)?$/iu
const BLOCKQUOTE_RE = /^[\p{Zs}\t]*>/u
const HANDOFF_LINE_RE = /^[\p{Zs}\t]*\[HANDOFF\][\p{Zs}\t]+(.+?)[\p{Zs}\t]*$/iu
const TEAM_ACTION_LINE_RE = /^[\p{Zs}\t]*\[TEAM_ACTION\][\p{Zs}\t]+(\{.*\})[\p{Zs}\t]*$/iu
const PASS_LINE_RE = /^[\p{Zs}\t]*\[PASS\](?:[\p{Zs}\t:：—–-]+(.*))?$/iu

function hasSameLineBacktickClose(rest: string, run: number): boolean {
  for (let q = 0; q < rest.length; q++) {
    if (rest[q] !== '`') continue
    let r = 0
    while (q + r < rest.length && rest[q + r] === '`') r++
    if (r === run) return true
    q += r - 1
  }
  return false
}

function isClosingFence(line: string, fenceChar: string, minRun: number): boolean {
  const trimmed = line.replace(/^[\p{Zs}\t]+/u, '')
  let run = 0
  while (run < trimmed.length && trimmed[run] === fenceChar) run++
  if (run < minRun) return false
  return trimmed.slice(run).trim() === ''
}

function parseHandoffPayload(
  payload: string,
  roster: ReadonlyArray<RoomMember>
): string[] | undefined {
  const trimmed = payload.trim()
  if (!trimmed) return undefined

  // Form A: JSON array — [HANDOFF] ["bot_1", "bot_2"] or [HANDOFF] ["Grok", "Hark", "Muse"]
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.every((id): id is string => typeof id === 'string' && Boolean(id.trim()))) {
        return parsed.map((id) => id.trim())
      }
    } catch {
      return undefined
    }
    return undefined
  }

  // Form B: Mention / comma list — [HANDOFF] @Grok, @Hark, @Muse or [HANDOFF] @Grok @Hark
  const commaParts = trimmed.split(/[,，;；、]+/u).map((part) => part.trim()).filter(Boolean)
  const tokens: string[] = []
  for (const part of commaParts) {
    const subParts = part.split(/[\p{Zs}\t]+(?=[@＠])/u).map((s) => s.trim()).filter(Boolean)
    for (const tok of subParts) tokens.push(tok)
  }
  if (!tokens.length) return undefined

  const startsWithMention = /^[@＠]/u.test(trimmed)
  const allMentions = tokens.every((tok) => /^[@＠]/u.test(tok))
  if (startsWithMention || allMentions) return tokens

  // Bare comma/name list (no leading @): require at least one resolved roster member and short tokens
  const hasResolved = tokens.some((tok) => Boolean(resolveTeamMemberTarget(tok, roster)))
  const allShort = tokens.every((tok) => tok.split(/\s+/).length <= 5)
  if (hasResolved && allShort) return tokens

  return undefined
}

function rebuildDisplayText(lines: readonly string[], removedLines: ReadonlySet<number>): string {
  const out: string[] = []
  let removedSinceLastKept = false

  for (let i = 0; i < lines.length; i++) {
    if (removedLines.has(i)) {
      removedSinceLastKept = true
      continue
    }
    const line = lines[i]!
    const isBlank = line.trim() === ''
    if (isBlank && removedSinceLastKept) {
      // Drop leading blank lines right after a removed leading directive, and collapse
      // extra blank lines directly bridging a removed mid-message directive.
      if (out.length === 0) continue
      if (out[out.length - 1]!.trim() === '') continue
    }
    if (!isBlank) {
      removedSinceLastKept = false
    }
    out.push(line)
  }

  // If the tail of the message was a removed directive, trim blank lines immediately preceding it.
  if (removedSinceLastKept) {
    while (out.length > 0 && out[out.length - 1]!.trim() === '') {
      out.pop()
    }
  }

  return out.join('\n')
}

export function parseTeamControlDirectives(
  text: string,
  roster: ReadonlyArray<RoomMember>
): ParsedTeamDirectives {
  if (!text) {
    return {
      hasExplicitHandoff: false,
      handoffBotIds: [],
      unresolvedTargets: [],
      passed: false,
      displayText: ''
    }
  }

  const lines = text.split(/\r?\n/)
  const removedLines = new Set<number>()
  let hasExplicitHandoff = false
  const handoffBotIds: string[] = []
  const seenBotIds = new Set<string>()
  const unresolvedTargets: string[] = []
  const seenUnresolved = new Set<string>()
  let targetTasks: Record<string, string> | undefined
  let structuredAction: StructuredTeamActionKind | undefined
  let needsUser: TeamNeedsUserMetadata | undefined
  let checkpointReason: string | undefined
  let finalSummary: string | undefined
  let passed = false
  let passReason: string | undefined

  const addTarget = (raw: string, task?: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    const member = resolveTeamMemberTarget(trimmed, roster)
    if (member) {
      if (!seenBotIds.has(member.botId)) {
        seenBotIds.add(member.botId)
        handoffBotIds.push(member.botId)
      }
      if (task) {
        targetTasks ??= {}
        targetTasks[member.botId] = task
      }
    } else {
      const cleaned = trimmed.replace(/^[@＠]+/u, '').trim() || trimmed
      if (!seenUnresolved.has(cleaned)) {
        seenUnresolved.add(cleaned)
        unresolvedTargets.push(cleaned)
      }
    }
  }

  const applyStructuredAction = (parsed: ParsedStructuredAction) => {
    switch (parsed.action) {
      case 'dispatch':
        hasExplicitHandoff = true
        structuredAction = 'dispatch'
        for (const t of parsed.targets) addTarget(t.raw, t.task)
        break
      case 'final':
        if (structuredAction !== 'dispatch') structuredAction = 'final'
        if (parsed.summary) finalSummary = parsed.summary
        break
      case 'needs_user':
        if (structuredAction !== 'dispatch') structuredAction = 'needs_user'
        needsUser = parsed.needsUser
        break
      case 'checkpoint':
        if (structuredAction !== 'dispatch') structuredAction = 'checkpoint'
        if (parsed.reason) checkpointReason = parsed.reason
        break
      case 'pass':
        if (structuredAction !== 'dispatch') structuredAction = 'pass'
        passed = true
        if (parsed.reason) passReason = parsed.reason
        break
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!

    // Check for fenced code block opening
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      const fenceToken = fenceMatch[1]!
      const fenceChar = fenceToken[0]!
      const fenceRun = fenceToken.length
      const info = fenceMatch[3] ?? ''
      const isInlineBacktick = fenceChar === '`' && hasSameLineBacktickClose(info, fenceRun)

      if (!isInlineBacktick) {
        const isBotarkTeamBlock = BOTARK_TEAM_INFO_RE.test(info.trim())
        let closeIdx = -1
        for (let j = i + 1; j < lines.length; j++) {
          if (isClosingFence(lines[j]!, fenceChar, fenceRun)) {
            closeIdx = j
            break
          }
        }
        if (closeIdx === -1) {
          // Unclosed fence extends to EOF — never parse directives inside
          break
        }
        if (isBotarkTeamBlock) {
          const body = lines.slice(i + 1, closeIdx).join('\n')
          const parsed = parseStructuredTeamAction(body)
          if (parsed) {
            applyStructuredAction(parsed)
            for (let k = i; k <= closeIdx; k++) removedLines.add(k)
          }
        }
        i = closeIdx + 1
        continue
      }
    }

    // Ignore markdown blockquotes
    if (BLOCKQUOTE_RE.test(line)) {
      i++
      continue
    }

    // [HANDOFF] on any non-fenced, non-quoted line
    const handoffMatch = HANDOFF_LINE_RE.exec(line)
    if (handoffMatch) {
      const tokens = parseHandoffPayload(handoffMatch[1]!, roster)
      if (tokens !== undefined) {
        hasExplicitHandoff = true
        for (const tok of tokens) addTarget(tok)
        removedLines.add(i)
        i++
        continue
      }
    }

    // Single-line [TEAM_ACTION] {...}
    const actionMatch = TEAM_ACTION_LINE_RE.exec(line)
    if (actionMatch) {
      const parsed = parseStructuredTeamAction(actionMatch[1]!)
      if (parsed) {
        applyStructuredAction(parsed)
        removedLines.add(i)
        i++
        continue
      }
    }

    // [PASS] line
    const passMatch = PASS_LINE_RE.exec(line)
    if (passMatch) {
      passed = true
      const reason = optionalTrimmedString(passMatch[1])
      if (reason && !passReason) passReason = reason
      i++
      continue
    }

    i++
  }

  let displayText = removedLines.size === 0 ? text : rebuildDisplayText(lines, removedLines)
  if (!displayText.trim() && structuredAction === 'final' && finalSummary) {
    displayText = finalSummary
  }

  return {
    hasExplicitHandoff,
    handoffBotIds,
    unresolvedTargets,
    ...(targetTasks ? { targetTasks } : {}),
    ...(structuredAction ? { structuredAction } : {}),
    ...(needsUser ? { needsUser } : {}),
    ...(checkpointReason ? { checkpointReason } : {}),
    passed,
    ...(passReason ? { passReason } : {}),
    displayText
  }
}
