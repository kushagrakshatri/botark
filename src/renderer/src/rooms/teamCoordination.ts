import type { RoomBoard, RoomBoardClaim, RoomMember, RoomMessage } from './model'

/**
 * Team-mode coordination helpers:
 * - routing short follow-ups to one member instead of a full kickoff wave
 * - claim-before-act: advisory claims parsed from replies and shown on the board.
 *   They are NOT an atomic lock: two members replying in the same wave can both act
 *   before either claim is recorded. A pre-action lease tool is the follow-up.
 */

export type TeamBriefKind = 'continue' | 'quick' | 'followup' | 'full'

/** Claims older than this are dropped when a new brief starts. */
export const CLAIM_TTL_MS = 2 * 60 * 60 * 1000
const MAX_CLAIMS = 16
const MAX_CLAIM_LABEL_CHARS = 120

import { teamBriefIntent, type TeamBriefIntent } from '@shared/teamControl'

/** Default to conversation continuity. Only explicit intent starts a new goal or acts on a checkpoint. */
export function classifyTeamBrief(text: string, prior: boolean | RoomBoard | undefined, _recent?: ReadonlyArray<Pick<RoomMessage, 'text' | 'authorBotId'>>, intent?: TeamBriefIntent): TeamBriefKind {
  if (!prior) return 'full'
  switch (teamBriefIntent(text, intent)) {
    case 'new': return 'full'
    case 'continue': return 'continue'
    case 'status': return 'quick'
    case 'reply': return 'followup'
  }
}

/**
 * Picks the one member who should answer a routed brief.
 * continue: the previous lead, else whoever spoke last (they most likely asked the question).
 * quick: whoever most recently finished work on the board, else the previous lead, else the last speaker.
 */
export type TeamCapability = 'github'

/** The capability a follow-up needs, read from the proposal it answers. Only kinds BotArk can verify. */
export function requiredCapability(_proposal: string): TeamCapability | undefined {
  return undefined // Legacy public helper: prose is not proof of capability.
}

/**
 * Evidence of reach, from what each member actually produced: a GitHub PR/commit/branch link on a board
 * item or a stored artifact. Claims in chat are not evidence.
 */
export function capabilityEvidence(
  board: RoomBoard | undefined,
  artifacts: ReadonlyArray<{ createdByBotId: string; kind: string; uri?: string }>
): Map<string, Set<TeamCapability>> {
  const out = new Map<string, Set<TeamCapability>>()
  const add = (botId: string) => {
    const set = out.get(botId) ?? new Set<TeamCapability>()
    set.add('github')
    out.set(botId, set)
  }
  const isGithubWork = (uri: string | undefined) => Boolean(uri && /github\.com\/[^/]+\/[^/]+\/(?:pull|commit|tree)\//i.test(uri))
  for (const item of board?.items ?? []) if (isGithubWork(item.artifactUrl)) add(item.ownerBotId)
  for (const a of artifacts) if ((a.kind === 'pr' || a.kind === 'git_ref') && isGithubWork(a.uri)) add(a.createdByBotId)
  return out
}

export function pickRoutedResponder(
  kind: Exclude<TeamBriefKind, 'full'>,
  healthy: ReadonlyArray<RoomMember>,
  priorBoard: RoomBoard | undefined,
  messages: ReadonlyArray<RoomMessage>,
  _evidence?: ReadonlyMap<string, ReadonlySet<TeamCapability>>,
  _briefText = ''
): RoomMember | undefined {
  return pickByRecency(kind, healthy, priorBoard, messages)
}

function pickByRecency(
  kind: Exclude<TeamBriefKind, 'full'>,
  healthy: ReadonlyArray<RoomMember>,
  priorBoard: RoomBoard | undefined,
  messages: ReadonlyArray<RoomMessage>
): RoomMember | undefined {
  const byId = new Map(healthy.map((m) => [m.botId, m]))
  const lastSpeaker = (): RoomMember | undefined => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const authorBotId = messages[i]?.authorBotId
      if (authorBotId && byId.has(authorBotId)) return byId.get(authorBotId)
    }
    return undefined
  }
  const priorLead = priorBoard?.leadBotId ? byId.get(priorBoard.leadBotId) : undefined
  if (kind === 'continue' || kind === 'followup') return priorBoard?.leadBotId ? priorLead : lastSpeaker()
  if (priorBoard?.checkpoint?.kind === 'needs_user') return priorLead
  const recentFinisher = [...(priorBoard?.items ?? [])]
    .filter((item) => item.status === 'done' && byId.has(item.ownerBotId))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return (recentFinisher ? byId.get(recentFinisher.ownerBotId) : undefined) ?? priorLead ?? lastSpeaker()
}

/** Advisory resource IDs are exact opaque strings, not inferred from action wording. */
export function claimKey(label: string): string {
  const key = label.trim()
  return key.length <= MAX_CLAIM_LABEL_CHARS ? key : ''
}

export interface ExtractedClaims {
  claims: string[]
  releases: string[]
}

/** Accept only explicit JSON string IDs. Names, task descriptions and prose are not claims. */
export function extractClaims(text: string): ExtractedClaims {
  const claims: string[] = []
  const releases: string[] = []
  let inFence = false
  for (const line of text.split(/\r?\n/).map(l => l.trim())) {
    if (line.startsWith('```') || line.startsWith('~~~')) { inFence = !inFence; continue }
    if (inFence) continue
    const claim = line.startsWith('[CLAIM] ')
    const release = line.startsWith('[RELEASE] ')
    if (!claim && !release) continue
    try {
      const value: unknown = JSON.parse(line.slice(claim ? 8 : 10))
      if (typeof value !== 'string' || !claimKey(value)) continue
      ;(claim ? claims : releases).push(value)
    } catch { /* Invalid protocol, no claim. */ }
  }
  return { claims, releases }
}

export interface ClaimResult {
  claims: RoomBoardClaim[]
  /** Human-readable conflicts: someone tried to claim work another member already holds. */
  conflicts: string[]
}

/** Applies a member's claim and release lines. The first live claim on an action wins. */
export function applyClaims(
  existing: ReadonlyArray<RoomBoardClaim> | undefined,
  ownerBotId: string,
  ownerName: string,
  text: string,
  now = Date.now()
): ClaimResult {
  const { claims, releases } = extractClaims(text)
  let next = [...(existing ?? [])]
  const conflicts: string[] = []
  for (const label of releases) {
    const key = claimKey(label)
    next = next.filter((c) => !(c.key === key && c.ownerBotId === ownerBotId))
  }
  for (const label of claims) {
    const key = claimKey(label)
    const held = next.find((c) => c.key === key)
    if (held && held.ownerBotId !== ownerBotId) {
      conflicts.push(`${ownerName} tried to claim "${label}", already claimed by ${held.ownerName}`)
      continue
    }
    if (held) continue
    next.push({ key, label, ownerBotId, ownerName, claimedAt: now })
  }
  return { claims: next.slice(-MAX_CLAIMS), conflicts }
}

/** Keeps live claims across briefs, so a follow-up message can't trigger a second copy of the same action. */
export function carryOverClaims(
  prior: ReadonlyArray<RoomBoardClaim> | undefined,
  now = Date.now(),
  ttlMs = CLAIM_TTL_MS
): RoomBoardClaim[] {
  return (prior ?? []).filter((c) => now - c.claimedAt < ttlMs).slice(-MAX_CLAIMS)
}

export function normalizeClaims(raw: unknown): RoomBoardClaim[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: RoomBoardClaim[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, MAX_CLAIM_LABEL_CHARS) : ''
    const ownerBotId = typeof rec.ownerBotId === 'string' ? rec.ownerBotId.trim() : ''
    const ownerName = typeof rec.ownerName === 'string' ? rec.ownerName.trim() : ''
    const claimedAt = typeof rec.claimedAt === 'number' && Number.isFinite(rec.claimedAt) ? rec.claimedAt : 0
    const key = typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim() : claimKey(label)
    if (!label || !ownerBotId || !ownerName || !key) continue
    out.push({ key, label, ownerBotId, ownerName, claimedAt })
  }
  return out.length ? out.slice(-MAX_CLAIMS) : undefined
}

/** Shared working agreements, added to every team-mode prompt. Kept short on purpose. */
export const TEAM_WORKING_RULES_PLAIN =
  'Team rules: before you act (push, merge, build, deploy, swap, buy, send), call BotArk\'s claim_resource tool if you have it and stop if it is not granted (for anything that needs the user\'s OK, get it with request_action_approval and call use_action_approval right before acting; chat replies are not approval cards; if a required approval tool is unavailable, stop and ask the user to perform the action directly); either way write [CLAIM] "<exact resource ID>" (JSON string). If the team status shows someone else already claimed it, review their work instead of redoing it. When you say something is done or verified, name the proof (commit, PR link, test count, process ID). Hand off code as a pushed branch or PR link, never a pasted patch. Keep replies to a few lines.'

export const TEAM_WORKING_RULES_PROTOCOL =
  'Team rules: if you have BotArk\'s claim_resource tool, take the lease before acting and do not act unless granted; for user-approved actions use request_action_approval, then use_action_approval immediately before acting. Chat replies are not approval cards. If a required approval tool is unavailable, stop and ask for the user to perform the action directly. Also emit [CLAIM] "<exact resource ID>" (JSON string) before acting (push, merge, build, deploy, swap, buy, send) and [RELEASE] "<same exact resource ID>" if you drop it. Never perform an action another member has claimed; review it instead. Back every "done"/"verified" with proof (SHA, PR URL, test count, PID). Hand off code as a pushed branch or PR via [ARTIFACT], never a pasted patch. Keep replies short; put detail in artifacts.'
