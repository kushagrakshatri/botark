import type {
  MuseMediaPartView,
  MuseOptionWidgetView,
  MuseRichWidgetView,
  MuseToolCallView
} from '@shared/ipc'
import type { TeamMemberInfo, TeamPlatformId, TeamRoomState } from '@shared/teamEngine'
import { getInFlightItems, normalizeClaimKey } from './reducer'

export interface IncomingAsyncPeerMessage {
  platform: TeamPlatformId
  accountId: string
  agentId?: string
  sessionId?: string
  messageId: string
  text: string
  /** True only when the provider confirmed no new user prompt triggered this assistant run (required for shared-session bots like Grok). */
  unsolicited: boolean
  media?: MuseMediaPartView[]
  widgets?: MuseOptionWidgetView[]
  richWidgets?: MuseRichWidgetView[]
  tools?: MuseToolCallView[]
}

export interface AsyncPeerRouteMatch {
  roomId: string
  member: TeamMemberInfo
  matchReason: string
}

interface EligibleCandidate {
  state: TeamRoomState
  member: TeamMemberInfo
}

interface CorrelationTokenSet {
  jobIds: Set<string>
  ghPrs: Set<string>
  repos: Set<string>
  branches: Set<string>
  prNums: Set<string>
  commits: Set<string>
  urls: Set<string>
}

const MIN_CORRELATION_SCORE = 6

const WEIGHT_JOB_ID = 10
const WEIGHT_GH_PR = 8
const WEIGHT_BRANCH = 7
const WEIGHT_COMMIT = 6
const WEIGHT_URL = 6
const WEIGHT_CLAIM = 6
const WEIGHT_REPO = 5
const WEIGHT_PR_NUM = 4

const CURSOR_JOB_ID_RE = /\bbc-[0-9a-f]{8,}(?:-[0-9a-f]{4,}){0,4}\b/gi
const CURSOR_AGENT_URL_RE = /\bcursor\.com\/agents\/([a-z0-9][a-z0-9._-]{5,})\b/gi
const GITHUB_PR_URL_RE = /\bgithub\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull\/(\d{1,6})\b/gi
const GITHUB_SLUG_PR_RE = /(?<![a-z0-9_./-])([a-z0-9][a-z0-9_.-]*)\/([a-z0-9][a-z0-9_.-]*)#(\d{1,6})\b/gi
const GITHUB_REPO_URL_RE = /\bgithub\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)(?:[/?#)\s"'`]|$)/gi
const GITHUB_COMPARE_RE = /\bgithub\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/compare\/([a-z0-9._/-]+?)\.\.\.([a-z0-9._/-]+?)(?:[/?#)\s"'`]|$)/gi
const BARE_PR_NUM_RE = /(?:\b(?:pr|pull(?:\s+request)?)\s*#?(\d{1,6})\b|\bpull\/(\d{1,6})\b)/gi
const HTTP_URL_RE = /\bhttps?:\/\/[^\s<>()[\]"'`]+/gi
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const COMMIT_SHA_RE = /(?<![#a-z0-9_/-])([0-9a-f]{7,40})\b/gi
const BRANCH_CANDIDATE_RE = /(?:^|[\s`"'([:,;])([a-z0-9][a-z0-9._-]*\/[a-z0-9._/-]{3,})(?=$|[\s`"')\].,;:!?])/gi

const GITHUB_NON_REPO_OWNERS = new Set([
  'settings',
  'orgs',
  'organizations',
  'login',
  'logout',
  'sessions',
  'features',
  'marketplace',
  'topics',
  'explore',
  'notifications',
  'pulls',
  'issues',
  'sponsors',
  'pricing',
  'enterprise',
  'about',
  'site',
  'apps',
  'new',
  'search',
  'trending',
  'collections',
  'events',
  'account',
  'users'
])

const MIME_PREFIXES = new Set([
  'application',
  'audio',
  'font',
  'image',
  'message',
  'model',
  'multipart',
  'text',
  'video'
])

const GENERIC_SLASH_PAIRS = new Set([
  'and/or',
  'yes/no',
  'true/false',
  'on/off',
  'read/write',
  'input/output',
  'pass/fail',
  'retry/skip',
  'start/stop',
  'left/right',
  'up/down',
  'min/max',
  'http/https',
  'client/server',
  'user/pass',
  'pros/cons',
  'before/after',
  'open/close',
  'sync/async',
  'day/night',
  'ios/android',
  'mac/win',
  'macos/windows',
  'get/post',
  'push/pull',
  'build/test',
  'dev/prod',
  'staging/prod',
  'light/dark',
  'enable/disable',
  'allow/deny',
  'approve/deny',
  'accept/reject',
  'success/failure',
  'error/warning'
])

const COMMON_BRANCH_PREFIXES = new Set([
  'arch',
  'feat',
  'feature',
  'fix',
  'bugfix',
  'hotfix',
  'chore',
  'docs',
  'refactor',
  'test',
  'tests',
  'ci',
  'build',
  'perf',
  'style',
  'release',
  'rel',
  'cursor',
  'codex',
  'claude',
  'grok',
  'dev',
  'exp',
  'experiment',
  'wip',
  'topic',
  'users',
  'user',
  'dependabot',
  'renovate',
  'revert'
])

const GENERIC_URL_PATHS = new Set([
  '',
  '/',
  '/home',
  '/index',
  '/index.html',
  '/login',
  '/signin',
  '/signup',
  '/settings',
  '/about',
  '/pricing',
  '/docs',
  '/help',
  '/support'
])

/**
 * Checks whether a roster member matches an incoming provider async message identity.
 */
export function memberMatchesIncoming(
  member: TeamMemberInfo,
  incoming: Pick<IncomingAsyncPeerMessage, 'platform' | 'accountId' | 'agentId'>
): boolean {
  if (member.platform !== incoming.platform) return false
  if (member.accountId !== incoming.accountId) return false
  const memberAgent = member.agentId?.trim()
  const incomingAgent = incoming.agentId?.trim()
  if (memberAgent && incomingAgent && memberAgent !== incomingAgent) {
    return false
  }
  return true
}

function cleanTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)'"`\]>]+$/, '')
}

function isValidBranchName(raw: string, repos: ReadonlySet<string>): boolean {
  const lower = raw.toLowerCase().replace(/\/+$/, '')
  if (!lower.includes('/')) return false
  if (lower.startsWith('/') || lower.includes('//')) return false
  if (GENERIC_SLASH_PAIRS.has(lower)) return false
  if (repos.has(lower)) return false
  const segments = lower.split('/')
  if (segments.some((s) => !s)) return false
  const prefix = segments[0]!
  if (MIME_PREFIXES.has(prefix)) return false
  // Reject pure date / fraction patterns (e.g. 2026/12/28 or 12/28/2026)
  if (segments.every((s) => /^\d+$/.test(s))) return false
  if (!/[a-z]/.test(lower)) return false
  // Reject file paths with common code/asset extensions in the final segment
  const tail = segments[segments.length - 1]!
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|py|go|rs|java|kt|swift|cpp|c|h|hpp|css|scss|html|xml|yml|yaml|toml|png|jpg|jpeg|gif|webp|svg|pdf|zip|tar|gz)$/i.test(tail)) {
    return false
  }
  // Require either a known git branch prefix, 2+ slashes, or a hyphen/underscore/digit in the rest
  if (COMMON_BRANCH_PREFIXES.has(prefix)) return true
  if (segments.length >= 3) return true
  const rest = segments.slice(1).join('/')
  return /[-_0-9]/.test(rest)
}

function normalizeHttpUrl(raw: string): string | null {
  const cleaned = cleanTrailingPunctuation(raw)
  try {
    const parsed = new URL(cleaned)
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    const path = parsed.pathname.replace(/\/+$/, '')
    if (!host || GENERIC_URL_PATHS.has(path.toLowerCase())) return null
    // Exclude URLs already represented as dedicated job_id or GitHub PR tokens
    if (host === 'cursor.com' && /^\/agents\/[a-z0-9][a-z0-9._-]{5,}$/i.test(path)) return null
    if (host === 'github.com' && /^\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/\d+$/i.test(path)) return null
    return `${host}${path.toLowerCase()}`
  } catch {
    return null
  }
}

export function extractCorrelationTokens(text: string): CorrelationTokenSet {
  const jobIds = new Set<string>()
  const ghPrs = new Set<string>()
  const repos = new Set<string>()
  const branches = new Set<string>()
  const prNums = new Set<string>()
  const commits = new Set<string>()
  const urls = new Set<string>()

  if (!text || !text.trim()) {
    return { jobIds, ghPrs, repos, branches, prNums, commits, urls }
  }

  // 1. External agent / job IDs
  for (const m of text.matchAll(CURSOR_JOB_ID_RE)) {
    jobIds.add(m[0].toLowerCase())
  }
  for (const m of text.matchAll(CURSOR_AGENT_URL_RE)) {
    const id = cleanTrailingPunctuation(m[1]!).toLowerCase()
    if (id.length >= 6) jobIds.add(id)
  }

  // 2. GitHub PRs, repos, and compare branches
  for (const m of text.matchAll(GITHUB_PR_URL_RE)) {
    const owner = m[1]!.toLowerCase()
    const repo = m[2]!.toLowerCase()
    const num = m[3]!
    if (GITHUB_NON_REPO_OWNERS.has(owner)) continue
    ghPrs.add(`${owner}/${repo}#${num}`)
    repos.add(`${owner}/${repo}`)
    prNums.add(num)
  }
  for (const m of text.matchAll(GITHUB_SLUG_PR_RE)) {
    const owner = m[1]!.toLowerCase()
    const repo = m[2]!.toLowerCase()
    const num = m[3]!
    if (GITHUB_NON_REPO_OWNERS.has(owner) || MIME_PREFIXES.has(owner)) continue
    ghPrs.add(`${owner}/${repo}#${num}`)
    repos.add(`${owner}/${repo}`)
    prNums.add(num)
  }
  for (const m of text.matchAll(GITHUB_REPO_URL_RE)) {
    const owner = m[1]!.toLowerCase()
    const repo = cleanTrailingPunctuation(m[2]!).toLowerCase()
    if (!repo || GITHUB_NON_REPO_OWNERS.has(owner)) continue
    repos.add(`${owner}/${repo}`)
  }
  for (const m of text.matchAll(GITHUB_COMPARE_RE)) {
    const base = cleanTrailingPunctuation(m[1]!).toLowerCase()
    const head = cleanTrailingPunctuation(m[2]!).toLowerCase()
    if (isValidBranchName(base, repos)) branches.add(base)
    if (isValidBranchName(head, repos)) branches.add(head)
  }

  // 3. Normalized HTTP(S) URLs
  for (const m of text.matchAll(HTTP_URL_RE)) {
    const norm = normalizeHttpUrl(m[0])
    if (norm) urls.add(norm)
  }

  // 4. Bare PR numbers
  for (const m of text.matchAll(BARE_PR_NUM_RE)) {
    const num = m[1] ?? m[2]
    if (num) prNums.add(num)
  }

  // Strip URLs before scanning standalone branch names so URL path segments aren't misread as branches
  const textWithoutUrls = text.replace(HTTP_URL_RE, ' ')
  for (const m of textWithoutUrls.matchAll(BRANCH_CANDIDATE_RE)) {
    const candidate = cleanTrailingPunctuation(m[1]!).toLowerCase()
    if (isValidBranchName(candidate, repos)) {
      branches.add(candidate)
    }
  }

  // 5. Git commit SHAs (7-40 hex chars, at least one letter AND one digit, excluding UUIDs / job IDs)
  const textWithoutIds = textWithoutUrls
    .replace(CURSOR_JOB_ID_RE, ' ')
    .replace(UUID_RE, ' ')
  for (const m of textWithoutIds.matchAll(COMMIT_SHA_RE)) {
    const sha = m[1]!.toLowerCase()
    if (/[a-f]/.test(sha) && /[0-9]/.test(sha)) {
      commits.add(sha)
    }
  }

  return { jobIds, ghPrs, repos, branches, prNums, commits, urls }
}

function collectCurrentEpochContext(
  state: TeamRoomState,
  botId: string
): { corpus: string; claims: Array<{ raw: string; normalized: string }> } {
  const parts: string[] = []
  if (state.brief) parts.push(state.brief)
  if (state.waitingUserReason) parts.push(state.waitingUserReason)
  if (state.lastDecision?.decision.flag) parts.push(state.lastDecision.decision.flag)
  for (const artifact of state.artifacts) {
    if (artifact) parts.push(artifact)
  }

  const claims: Array<{ raw: string; normalized: string }> = []
  const seenClaims = new Set<string>()
  const addClaim = (raw: string | undefined) => {
    const trimmed = raw?.trim()
    if (!trimmed || trimmed.length < 6) return
    const normalized = normalizeClaimKey(trimmed)
    if (normalized.length < 6 || seenClaims.has(normalized)) return
    seenClaims.add(normalized)
    claims.push({ raw: trimmed.toLowerCase(), normalized })
  }

  for (const item of state.items) {
    if (item.epoch !== state.epoch) continue
    if (item.ask) parts.push(item.ask)
    if (item.claimKey) {
      parts.push(item.claimKey)
      addClaim(item.claimKey)
    }
    if (item.claimLabel) {
      parts.push(item.claimLabel)
      addClaim(item.claimLabel)
    }
    for (const url of item.artifactUrls) {
      if (url) parts.push(url)
    }
  }

  // Include current-epoch messages authored by this bot or user.
  // UserMessage entries omit `epoch` on TeamRoomMessage, so any user message after the
  // last prior-epoch message belongs to the current epoch.
  let lastPriorEpochIdx = -1
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i]!
    if (m.epoch !== undefined && m.epoch < state.epoch) {
      lastPriorEpochIdx = i
      break
    }
  }

  for (let i = 0; i < state.messages.length; i++) {
    const msg = state.messages[i]!
    if (msg.notice || msg.staleNote) continue
    if (msg.authorBotId) {
      if (msg.authorBotId === botId && msg.epoch === state.epoch) {
        parts.push(msg.text)
      }
    } else if (
      msg.epoch === state.epoch ||
      (msg.epoch === undefined && i > lastPriorEpochIdx)
    ) {
      parts.push(msg.text)
    }
  }

  return { corpus: parts.join('\n'), claims }
}

function commitsMatch(a: string, b: string): boolean {
  if (a === b) return true
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  return shorter.length >= 7 && longer.startsWith(shorter)
}

function containsTokenBoundary(haystack: string, needle: string): boolean {
  const idx = haystack.indexOf(needle)
  if (idx < 0) return false
  const before = idx > 0 ? haystack[idx - 1]! : ' '
  const after = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : ' '
  return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)
}

function scoreCandidate(
  candidate: EligibleCandidate,
  incomingTokens: CorrelationTokenSet,
  incomingLower: string,
  incomingNormalized: string
): { score: number; matchReason: string } | null {
  const { corpus, claims } = collectCurrentEpochContext(candidate.state, candidate.member.botId)
  const roomTokens = extractCorrelationTokens(corpus)

  let score = 0
  let nonPrMatches = 0
  let bestWeight = -1
  let bestReason = ''

  const recordMatch = (weight: number, reason: string, isBarePr = false) => {
    score += weight
    if (!isBarePr) nonPrMatches++
    if (weight > bestWeight) {
      bestWeight = weight
      bestReason = reason
    }
  }

  // External agent / job IDs (weight 10)
  for (const jobId of incomingTokens.jobIds) {
    if (roomTokens.jobIds.has(jobId)) {
      recordMatch(WEIGHT_JOB_ID, `job_id:${jobId}`)
    }
  }

  // GitHub PR full ref (weight 8)
  for (const pr of incomingTokens.ghPrs) {
    if (roomTokens.ghPrs.has(pr)) {
      recordMatch(WEIGHT_GH_PR, `pr:${pr}`)
    }
  }

  // Branch names (weight 7)
  for (const branch of incomingTokens.branches) {
    if (roomTokens.branches.has(branch)) {
      recordMatch(WEIGHT_BRANCH, `branch:${branch}`)
    }
  }

  // Exact or prefix-matching git commit SHAs (weight 6)
  const matchedCommitKeys = new Set<string>()
  for (const inSha of incomingTokens.commits) {
    for (const roomSha of roomTokens.commits) {
      if (commitsMatch(inSha, roomSha)) {
        const shortSha = (inSha.length <= roomSha.length ? inSha : roomSha).slice(0, 7)
        if (!matchedCommitKeys.has(shortSha)) {
          matchedCommitKeys.add(shortSha)
          recordMatch(WEIGHT_COMMIT, `commit:${shortSha}`)
        }
        break
      }
    }
  }

  // Normalized HTTP(S) URLs (weight 6)
  for (const url of incomingTokens.urls) {
    if (roomTokens.urls.has(url)) {
      recordMatch(WEIGHT_URL, `url:${url}`)
    }
  }

  // Exact claim keys / labels from current-epoch items (weight 6)
  for (const claim of claims) {
    if (
      containsTokenBoundary(incomingLower, claim.raw) ||
      containsTokenBoundary(incomingNormalized, claim.normalized)
    ) {
      recordMatch(WEIGHT_CLAIM, `claim:${claim.raw}`)
    }
  }

  // Repo slugs (weight 5)
  for (const repo of incomingTokens.repos) {
    if (roomTokens.repos.has(repo)) {
      recordMatch(WEIGHT_REPO, `repo:${repo}`)
    }
  }

  // Bare PR numbers (weight 4): ONLY counted if room also shares a non-PR token
  // so coincidental "#5" matches across unrelated repos can never reach the threshold.
  if (nonPrMatches > 0) {
    for (const num of incomingTokens.prNums) {
      if (roomTokens.prNums.has(num)) {
        recordMatch(WEIGHT_PR_NUM, `pr_num:#${num}`, true)
      }
    }
  }

  if (score < MIN_CORRELATION_SCORE || !bestReason) {
    return null
  }
  return { score, matchReason: bestReason }
}

function routeTier2(
  candidates: readonly EligibleCandidate[],
  incoming: IncomingAsyncPeerMessage
): AsyncPeerRouteMatch | null {
  // Hard gate 1: shared-session bots MUST be explicitly unsolicited (no user prompt)
  if (!incoming.unsolicited) return null

  // Hard gate 2: bot must have participated in the current epoch of the candidate room
  const activeEpochCandidates = candidates.filter(({ state, member }) =>
    state.items.some((item) => item.epoch === state.epoch && item.ownerBotId === member.botId)
  )
  if (activeEpochCandidates.length === 0) return null

  // Hard gate 3: concrete correlation token matching
  const incomingTokens = extractCorrelationTokens(incoming.text)
  const incomingLower = incoming.text.toLowerCase()
  const incomingNormalized = normalizeClaimKey(incoming.text)

  const scored: Array<{ candidate: EligibleCandidate; score: number; matchReason: string }> = []
  for (const candidate of activeEpochCandidates) {
    const res = scoreCandidate(
      candidate,
      incomingTokens,
      incomingLower,
      incomingNormalized
    )
    if (res) {
      scored.push({ candidate, score: res.score, matchReason: res.matchReason })
    }
  }

  if (scored.length === 0) return null
  scored.sort((a, b) => b.score - a.score)

  // Strict winner required — fail closed on ties!
  if (scored.length > 1 && scored[0]!.score === scored[1]!.score) {
    return null
  }

  const best = scored[0]!
  return {
    roomId: best.candidate.state.roomId,
    member: best.candidate.member,
    matchReason: best.matchReason
  }
}

/**
 * Pure, fail-closed two-tier relevance router for unsolicited async peer updates.
 *
 * - Tier 1 (dedicated per-room sessionId): routes ONLY if exact `member.sessionId === incoming.sessionId`
 *   matches uniquely (or via Tier 2 tie-breaker if multiple rooms share the sessionId); 0 matches -> drop.
 * - Tier 2 (shared-session bot, empty sessionId): requires `incoming.unsolicited === true`,
 *   current-epoch participation by the bot, concrete correlation score >= 6, and a strict
 *   top-score winner (ties -> drop).
 */
export function routeAsyncPeerMessage(
  states: readonly TeamRoomState[],
  incoming: IncomingAsyncPeerMessage
): AsyncPeerRouteMatch | null {
  if (!incoming.messageId?.trim()) return null

  // Eligible rooms filter
  const eligible: EligibleCandidate[] = []
  for (const state of states) {
    if (state.frozen) continue
    if (!state.taskId?.trim()) continue
    if (state.phase !== 'executing' && state.phase !== 'waiting_user') continue
    if (state.messages.some((m) => m.id === incoming.messageId)) continue
    const member = state.members.find((m) => memberMatchesIncoming(m, incoming))
    if (!member) continue
    if (getInFlightItems(state).some((i) => i.ownerBotId === member.botId)) continue
    eligible.push({ state, member })
  }

  if (eligible.length === 0) return null

  const incomingSession = incoming.sessionId?.trim() ?? ''

  // Tier 1: Dedicated per-room session
  if (incomingSession) {
    const sessionMatches = eligible.filter(
      ({ member }) => (member.sessionId?.trim() ?? '') === incomingSession
    )
    if (sessionMatches.length === 1) {
      const winner = sessionMatches[0]!
      return {
        roomId: winner.state.roomId,
        member: winner.member,
        matchReason: 'session_bound'
      }
    }
    if (sessionMatches.length === 0) {
      return null
    }
    return routeTier2(sessionMatches, incoming)
  }

  // Tier 2: Shared-session bot (e.g. Grok Bot)
  return routeTier2(eligible, incoming)
}
