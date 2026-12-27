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

const CONTINUE_RE =
  /^(?:yes|yep|yup|yeah|ya|ok(?:ay)?|sure|cool|great|nice|perfect|go|go ahead|do it|do that|sounds good|ship it|lgtm|approved?|push it|merge it|proceed|continue|please do)\b/i
const QUICK_STATUS_RE =
  /\b(?:done|status|where|link|links|ready|finished|working|running|merged|pushed|live|up yet|landed|deployed|swapped|eta|progress|stuck)\b/i
const WHOLE_TEAM_RE = /(?:@all\b|\beveryone\b|\ball of you\b|\byou all\b|\bwhole team\b|\beach of you\b)/i

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

/**
 * Decides whether a human brief needs a full parallel kickoff.
 * Short go-aheads continue the previous task; short status questions get one answer.
 * Only applies when the room already has a task in progress or just finished.
 */
const FRESH_GOAL_RE = /^(?:\[NEW TASK\]|\[NEW GOAL\]|(?:new|different|unrelated|separate) (?:task|goal|topic|question)|(?:switch|change) (?:topics?|subjects?)|(?:start|move on to) (?:a |another )?(?:new|different|unrelated) (?:task|goal|topic))/i
const REFERENTIAL_RE = /\b(?:that(?:'s| is) (?:what|exactly|why)|(?:this|that|the same|previous|earlier|last) (?:task|goal|discussion|conversation|answer|proposal|plan|decision|approach|issue|problem|gap|step)|(?:fix|resolve|retry|finish|implement|continue|revisit|do|check|explain|clarify|verify|correct) (?:it|that|this|those|the same)|(?:as|like) (?:you|we) (?:said|discussed|agreed|planned)|(?:refer|look|go) (?:back|to) (?:the |our |my )?(?:earlier|previous|last|chats?|conversation)|(?:why|how) did (?:you|we) (?:get|stop|miss|forget))\b/i
const STATUS_PREFIX_RE = /^(?:so[ ,]+)?what(?:'s| is) (?:the|our) (?:decision|conclusion|next step)\b|^why did (?:you|we|the team) get stu(?:ck|c)\b/i
const TOPIC_STOP = new Set('about actually after also and any are been before but can could did does doing for from get got have here how into just less like make more much now only other our please should some than that the their them then there these they thing things this those through too use want was were what when where which who why will with would you your'.split(' '))
function topicTerms(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []).filter((term) => !TOPIC_STOP.has(term)))
}
/** Route explicit continuations and context-dependent corrections, while keeping unrelated
 * requests and explicit fresh goals separate. Topic overlap is conservative: two
 * distinctive words or an exact quoted entity are needed, and only while the goal is open.
 * This is deterministic routing, not action authorization. */
export function classifyTeamBrief(text: string, prior: boolean | RoomBoard | undefined): TeamBriefKind {
  if (!prior) return 'full'
  const trimmed = text.trim()
  if (!trimmed || FRESH_GOAL_RE.test(trimmed)) return 'full'
  const words = wordCount(trimmed)
  const referential = REFERENTIAL_RE.test(trimmed)
  const wholeTeam = WHOLE_TEAM_RE.test(trimmed)
  if (!wholeTeam && (STATUS_PREFIX_RE.test(trimmed))) return 'quick'
  if (!wholeTeam && words <= 8 && CONTINUE_RE.test(trimmed) && !trimmed.endsWith('?')) return 'continue'
  const asksSomething = trimmed.endsWith('?') || /^(?:where|is|are|did|has|have|was|any)\b/i.test(trimmed)
  if (!wholeTeam && words <= 10 && asksSomething && QUICK_STATUS_RE.test(trimmed)) return 'quick'
  if (referential) return 'followup'
  if (typeof prior === 'object' && prior.phase !== 'done') {
    const terms = topicTerms(trimmed)
    const previousTerms = topicTerms(prior.brief)
    const shared = [...terms].filter((term) => previousTerms.has(term))
    if (shared.length >= 2) return 'followup'
  }
  return 'full'
}

/**
 * Picks the one member who should answer a routed brief.
 * continue: the previous lead, else whoever spoke last (they most likely asked the question).
 * quick: whoever most recently finished work on the board, else the previous lead, else the last speaker.
 */
export type TeamCapability = 'github'

/** The capability a follow-up needs, read from the proposal it answers. Only kinds BotArk can verify. */
export function requiredCapability(proposal: string): TeamCapability | undefined {
  return /\b(?:merg(?:e|ed|ing)|push(?:ed|ing)?|pull requests?|PRs?|branch(?:es)?|commit(?:s|ted)?|github)\b/i.test(proposal) ? 'github' : undefined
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
  evidence?: ReadonlyMap<string, ReadonlySet<TeamCapability>>,
  briefText = ''
): RoomMember | undefined {
  const picked = pickByRecency(kind, healthy, priorBoard, messages)
  // A go-ahead authorizes whoever proposed the action; it never moves to someone else. Capability
  // evidence (past GitHub work = familiarity, not proof of write access) only steers status questions.
  if (kind !== 'quick' || priorBoard?.checkpoint?.kind === 'needs_user' || !evidence || !picked) return picked
  const need = requiredCapability(briefText)
  if (!need || evidence.get(picked.botId)?.has(need)) return picked
  const capable = healthy.find((m) => evidence.get(m.botId)?.has(need))
  return capable ?? picked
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

const CLAIM_LINE_RE = /^[\p{Zs}\t]*(?:\[CLAIM\]|claim(?:ing)?\s*:)[\p{Zs}\t]*[:：-]?[\p{Zs}\t]*(.+)$/iu
const RELEASE_LINE_RE = /^[\p{Zs}\t]*(?:\[RELEASE\]|release(?:d)?\s*:)[\p{Zs}\t]*[:：-]?[\p{Zs}\t]*(.+)$/iu
const STOP_WORDS = new Set(['the', 'a', 'an', 'to', 'of', 'and', 'on', 'in', 'for', 'my', 'your', 'i', 'will', 'now', 'it', 'this'])

/** Normalizes a claim label so "Swap the app" and "swap app now" share one key. */
export function claimKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[`'"“”‘’.,;:!?()[\]{}]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP_WORDS.has(w))
    .slice(0, 6)
    .join(' ')
}

export interface ExtractedClaims {
  claims: string[]
  releases: string[]
}

/** Reads `[CLAIM] <action>` / `Claim: <action>` and `[RELEASE] <action>` lines outside code fences. */
export function extractClaims(text: string): ExtractedClaims {
  const claims: string[] = []
  const releases: string[] = []
  if (!text) return { claims, releases }
  let inFence = false
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^[\p{Zs}\t]*(?:```|~~~)/u.test(rawLine)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const line = rawLine.replace(/^[\p{Zs}\t]*(?:[-*+•]|\d+[.)])[\p{Zs}\t]+/u, '').replace(/^\*\*|\*\*$/g, '')
    const claim = CLAIM_LINE_RE.exec(line)
    if (claim) {
      const label = claim[1]!.trim().slice(0, MAX_CLAIM_LABEL_CHARS)
      if (claimKey(label)) claims.push(label)
      continue
    }
    const release = RELEASE_LINE_RE.exec(line)
    if (release) {
      const label = release[1]!.trim().slice(0, MAX_CLAIM_LABEL_CHARS)
      if (claimKey(label)) releases.push(label)
    }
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
  'Team rules: before you act (push, merge, build, deploy, swap, buy, send), call BotArk\'s claim_resource tool if you have it and stop if it is not granted (for anything that needs the user\'s OK, get it with request_action_approval and call use_action_approval right before acting); either way write a line "Claim: <action>". If the team status shows someone else already claimed it, review their work instead of redoing it. When you say something is done or verified, name the proof (commit, PR link, test count, process ID). Hand off code as a pushed branch or PR link, never a pasted patch. Keep replies to a few lines.'

export const TEAM_WORKING_RULES_PROTOCOL =
  'Team rules: if you have BotArk\'s claim_resource tool, take the lease before acting and do not act unless granted; for user-approved actions use request_action_approval, then use_action_approval immediately before acting. Also emit [CLAIM] <action> before acting (push, merge, build, deploy, swap, buy, send) and [RELEASE] <action> if you drop it. Never perform an action another member has claimed; review it instead. Back every "done"/"verified" with proof (SHA, PR URL, test count, PID). Hand off code as a pushed branch or PR via [ARTIFACT], never a pasted patch. Keep replies short; put detail in artifacts.'
