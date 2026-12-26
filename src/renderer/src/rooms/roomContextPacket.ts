import type { CollabRoom, RoomBoardItem } from './model'
import { sliceSafe } from './roomMemory'
import {
  hasMinimumProof,
  type RoomArtifact,
  type RoomArtifactStore,
  type VerificationProof
} from './roomArtifacts'

export const DEFAULT_CONTEXT_PACKET_CHARS = 4_000
export const MIN_CONTEXT_PACKET_CHARS = 320
export const MAX_CONTEXT_PACKET_CHARS = 24_000

export interface ContextPacketBoardItem {
  id: string
  ownerBotId: string
  ownerName: string
  summary: string
  status: string
  artifactUrl?: string
  taskId?: string
  itemId?: string
}

export interface ContextPacketManifestEntry {
  id: string
  kind: RoomArtifact['kind']
  title: string
  uri?: string
  contentHash: string
  byteLength: number
  taskId?: string
  itemId?: string
  attemptId?: string
  pinned?: boolean
  supersedesId?: string
  commitSha?: string
  branch?: string
  prUrl?: string
  testPassed?: number
  testFailed?: number
  testTotal?: number
  testCommand?: string
}

export interface ContextPacketExcerpt {
  artifactId: string
  title: string
  text: string
}

export interface ContextPacketProof {
  artifactId?: string
  proof: VerificationProof
  valid: boolean
}

export interface ContextPacket {
  roomId: string
  botId?: string
  goal: string
  decisions: string[]
  openQuestions: string[]
  boardItems: ContextPacketBoardItem[]
  proofs: ContextPacketProof[]
  artifacts: ContextPacketManifestEntry[]
  excerpts: ContextPacketExcerpt[]
  omittedExcerptCount: number
  charBudget: number
}

export interface BuildContextPacketInput {
  roomId: string
  botId?: string
  goal?: string
  brief?: string
  decisions?: readonly string[]
  openQuestions?: readonly string[]
  boardItems?: readonly RoomBoardItem[] | readonly ContextPacketBoardItem[]
  artifacts?: readonly RoomArtifact[]
  store?: RoomArtifactStore
  maxChars?: number
}

export interface FormatContextPacketOptions {
  plainAssistant?: boolean
  maxChars?: number
}

function clampBudget(maxChars: number | undefined, min = MIN_CONTEXT_PACKET_CHARS): number {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars)) return DEFAULT_CONTEXT_PACKET_CHARS
  return Math.max(min, Math.min(MAX_CONTEXT_PACKET_CHARS, Math.round(maxChars)))
}

function clip(text: string, maxChars: number): string {
  const collapsed = text.replace(/[\p{Zs}\t\r\n]+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${sliceSafe(collapsed, 0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function toBoardItem(item: RoomBoardItem | ContextPacketBoardItem): ContextPacketBoardItem | undefined {
  if (!item || typeof item !== 'object') return undefined
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  const ownerBotId = typeof item.ownerBotId === 'string' ? item.ownerBotId.trim() : ''
  const ownerName = typeof item.ownerName === 'string' ? item.ownerName.trim() : ''
  if (!id || (!ownerBotId && !ownerName)) return undefined
  const artifactUrl = typeof item.artifactUrl === 'string' && item.artifactUrl.trim() ? item.artifactUrl.trim() : undefined
  const taskId = 'taskId' in item && typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim() : undefined
  return {
    id,
    ownerBotId,
    ownerName,
    summary: typeof item.summary === 'string' ? item.summary.trim() : '',
    status: typeof item.status === 'string' ? item.status : 'pending',
    ...(artifactUrl ? { artifactUrl } : {}),
    ...(taskId ? { taskId } : {}),
    itemId: id
  }
}

function proofFromArtifact(artifact: RoomArtifact): VerificationProof | undefined {
  if (artifact.proof) return artifact.proof
  if (artifact.kind !== 'test_result' && artifact.kind !== 'receipt' && artifact.kind !== 'pr' && artifact.kind !== 'git_ref') {
    return undefined
  }
  const payload = artifact.payload && typeof artifact.payload === 'object' && !Array.isArray(artifact.payload)
    ? (artifact.payload as Record<string, unknown>)
    : undefined
  if (!payload) return undefined
  const nested = payload.proof ?? payload
  if (!nested || typeof nested !== 'object') return undefined
  return hasMinimumProof(nested) ? (nested as VerificationProof) : undefined
}

function manifestEntry(artifact: RoomArtifact): ContextPacketManifestEntry {
  const proof = artifact.proof
  const payload = artifact.payload && typeof artifact.payload === 'object' && !Array.isArray(artifact.payload)
    ? (artifact.payload as Record<string, unknown>)
    : undefined
  const commitSha =
    proof?.commitSha ??
    (typeof payload?.commitSha === 'string' ? payload.commitSha : undefined) ??
    (typeof payload?.sha === 'string' ? payload.sha : undefined)
  const branch = proof?.branch ?? (typeof payload?.branch === 'string' ? payload.branch : undefined)
  const prUrl =
    proof?.prUrl ??
    (artifact.kind === 'pr' ? artifact.uri : undefined) ??
    (typeof payload?.prUrl === 'string' ? payload.prUrl : undefined)
  const tests = proof?.testResult
  const payloadTests =
    payload?.testResult && typeof payload.testResult === 'object' && !Array.isArray(payload.testResult)
      ? (payload.testResult as Record<string, unknown>)
      : payload
  const testPassed = tests?.passed ?? (typeof payloadTests?.passed === 'number' ? payloadTests.passed : undefined)
  const testFailed = tests?.failed ?? (typeof payloadTests?.failed === 'number' ? payloadTests.failed : undefined)
  const testTotal = tests?.total ?? (typeof payloadTests?.total === 'number' ? payloadTests.total : undefined)
  const testCommand =
    tests?.command ?? (typeof payloadTests?.command === 'string' ? payloadTests.command : undefined)
  return {
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    ...(artifact.uri ? { uri: artifact.uri } : {}),
    contentHash: artifact.contentHash,
    byteLength: artifact.byteLength,
    ...(artifact.taskId ? { taskId: artifact.taskId } : {}),
    ...(artifact.itemId ? { itemId: artifact.itemId } : {}),
    ...(artifact.attemptId ? { attemptId: artifact.attemptId } : {}),
    ...(artifact.pinned ? { pinned: true } : {}),
    ...(artifact.supersedesId ? { supersedesId: artifact.supersedesId } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(typeof testPassed === 'number' ? { testPassed } : {}),
    ...(typeof testFailed === 'number' ? { testFailed } : {}),
    ...(typeof testTotal === 'number' ? { testTotal } : {}),
    ...(testCommand ? { testCommand } : {})
  }
}

function excerptText(artifact: RoomArtifact): string | undefined {
  if (artifact.content?.trim()) return artifact.content.trim()
  if (artifact.payload !== undefined) {
    try {
      return JSON.stringify(artifact.payload)
    } catch {
      return undefined
    }
  }
  return undefined
}

function collectArtifacts(input: BuildContextPacketInput): RoomArtifact[] {
  if (input.artifacts) return [...input.artifacts]
  if (input.store) return input.store.listByRoom(input.roomId, { includeSuperseded: false })
  return []
}

function artifactPriority(artifact: RoomArtifact): number {
  if (artifact.pinned) return 0
  if (artifact.kind === 'decision') return 1
  if (artifact.proof || artifact.kind === 'pr' || artifact.kind === 'git_ref' || artifact.kind === 'test_result') return 2
  if (artifact.kind === 'patch' || artifact.kind === 'receipt' || artifact.kind === 'file') return 3
  return 4
}

function compareForPacket(a: RoomArtifact, b: RoomArtifact): number {
  const pa = artifactPriority(a)
  const pb = artifactPriority(b)
  if (pa !== pb) return pa - pb
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Builds a bounded, deterministic context packet from goal, decisions, board
 * items, and stored artifacts. Manifest identifiers (URIs, SHAs, PR URLs, test
 * counts) are retained even when inline excerpts must shrink.
 */
export function buildContextPacket(input: BuildContextPacketInput): ContextPacket {
  const charBudget = clampBudget(input.maxChars)
  const goal = (input.goal ?? input.brief ?? '').trim()
  const artifacts = collectArtifacts(input)
    .filter((artifact) => artifact.roomId === input.roomId && !artifact.supersededById)
    .sort(compareForPacket)

  const proofs: ContextPacketProof[] = []
  const seenProofs = new Set<string>()
  for (const artifact of artifacts) {
    const proof = proofFromArtifact(artifact)
    if (!proof) continue
    const key = `${proof.verifiedByBotId}:${proof.verifiedAt}:${proof.commitSha ?? ''}:${proof.prUrl ?? ''}`
    if (seenProofs.has(key)) continue
    seenProofs.add(key)
    proofs.push({ artifactId: artifact.id, proof, valid: hasMinimumProof(proof) })
  }

  const manifest = artifacts.map(manifestEntry)
  const excerptCandidates: ContextPacketExcerpt[] = []
  for (const artifact of artifacts) {
    const text = excerptText(artifact)
    if (!text) continue
    excerptCandidates.push({ artifactId: artifact.id, title: artifact.title, text })
  }

  const packet: ContextPacket = {
    roomId: input.roomId,
    ...(input.botId ? { botId: input.botId } : {}),
    goal,
    decisions: uniqueStrings(input.decisions),
    openQuestions: uniqueStrings(input.openQuestions),
    boardItems: (input.boardItems ?? []).map(toBoardItem).filter((item): item is ContextPacketBoardItem => Boolean(item)),
    proofs,
    artifacts: manifest,
    excerpts: excerptCandidates,
    omittedExcerptCount: 0,
    charBudget
  }

  return fitContextPacket(packet, charBudget)
}

/** Convenience wrapper that reads goal, board, and store artifacts from a room. */
export function buildContextPacketFromRoom(
  room: CollabRoom,
  store: RoomArtifactStore,
  options: { botId?: string; maxChars?: number } = {}
): ContextPacket {
  return buildContextPacket({
    roomId: room.id,
    botId: options.botId,
    goal: room.board?.brief || room.brief,
    brief: room.brief,
    decisions: room.board?.decisions,
    openQuestions: room.board?.openQuestions,
    boardItems: room.board?.items,
    store,
    maxChars: options.maxChars
  })
}

function formatManifestLine(entry: ContextPacketManifestEntry): string {
  const parts = [`- [${entry.kind}] ${entry.title}`, `id=${entry.id}`, `hash=${entry.contentHash.slice(0, 12)}`]
  if (entry.uri) parts.push(`uri=${entry.uri}`)
  if (entry.prUrl && entry.prUrl !== entry.uri) parts.push(`pr=${entry.prUrl}`)
  if (entry.commitSha) parts.push(`commit=${entry.commitSha}`)
  if (entry.branch) parts.push(`branch=${entry.branch}`)
  if (typeof entry.testTotal === 'number') {
    const passed = typeof entry.testPassed === 'number' ? entry.testPassed : '?'
    const failed = typeof entry.testFailed === 'number' ? entry.testFailed : '?'
    parts.push(`tests=${passed}/${entry.testTotal} failed=${failed}`)
  }
  if (entry.testCommand) parts.push(`cmd=${entry.testCommand}`)
  if (entry.taskId) parts.push(`task=${entry.taskId}`)
  if (entry.itemId) parts.push(`item=${entry.itemId}`)
  if (entry.pinned) parts.push('pinned')
  return parts.join(' · ')
}

function formatProofLine(entry: ContextPacketProof): string {
  const proof = entry.proof
  const parts = [`- verifiedBy=${proof.verifiedByBotId}`, `at=${proof.verifiedAt}`]
  if (proof.commitSha) parts.push(`commit=${proof.commitSha}`)
  if (proof.branch) parts.push(`branch=${proof.branch}`)
  if (proof.prUrl) parts.push(`pr=${proof.prUrl}`)
  if (proof.testResult) {
    parts.push(`tests=${proof.testResult.passed}/${proof.testResult.total} failed=${proof.testResult.failed}`)
    parts.push(`cmd=${proof.testResult.command}`)
  }
  if (proof.runtimeCheck?.pid) parts.push(`pid=${proof.runtimeCheck.pid}`)
  if (proof.runtimeCheck?.timestamp) parts.push(`runtimeAt=${proof.runtimeCheck.timestamp}`)
  if (!entry.valid) parts.push('INVALID')
  if (proof.notes) parts.push(proof.notes)
  return parts.join(' · ')
}

function renderPacket(packet: ContextPacket, plainAssistant: boolean): string {
  const lines: string[] = []
  lines.push(plainAssistant ? 'Shared work context:' : 'Context packet:')
  lines.push(`${plainAssistant ? 'Goal' : 'Human brief / goal'}: ${packet.goal || '(none)'}`)

  if (packet.decisions.length > 0) {
    lines.push(plainAssistant ? 'Decisions so far:' : 'Pinned decisions:')
    for (const decision of packet.decisions) lines.push(`- ${decision}`)
  }
  if (packet.openQuestions.length > 0) {
    lines.push(plainAssistant ? 'Open questions:' : 'Open questions:')
    for (const question of packet.openQuestions) lines.push(`- ${question}`)
  }
  if (packet.boardItems.length > 0) {
    lines.push(plainAssistant ? 'Current tasks:' : 'Board items:')
    for (const item of packet.boardItems) {
      const artifact = item.artifactUrl ? ` · ${item.artifactUrl}` : ''
      const owner = plainAssistant ? item.ownerName : `@${item.ownerName}`
      lines.push(`- ${owner} [${item.status}]: ${item.summary}${artifact}`)
    }
  }
  if (packet.proofs.length > 0) {
    lines.push('Verification proof:')
    for (const proof of packet.proofs) lines.push(formatProofLine(proof))
  }
  if (packet.artifacts.length > 0) {
    lines.push('Artifact manifest:')
    for (const entry of packet.artifacts) lines.push(formatManifestLine(entry))
  }
  if (packet.excerpts.length > 0) {
    lines.push('Artifact excerpts:')
    for (const excerpt of packet.excerpts) {
      lines.push(`- ${excerpt.title} (${excerpt.artifactId}): ${excerpt.text}`)
    }
  }
  if (packet.omittedExcerptCount > 0) {
    lines.push(`(${packet.omittedExcerptCount} excerpt${packet.omittedExcerptCount === 1 ? '' : 's'} omitted to stay within budget)`)
  }
  return lines.join('\n')
}

/**
 * Shrink excerpts first, then board summaries / decision wording. Goal,
 * manifest URIs, commit SHAs, PR URLs, and test counts stay present.
 */
export function fitContextPacket(packet: ContextPacket, maxChars = packet.charBudget): ContextPacket {
  const budget = clampBudget(maxChars, 64)
  let next: ContextPacket = {
    ...packet,
    decisions: [...packet.decisions],
    openQuestions: [...packet.openQuestions],
    boardItems: packet.boardItems.map((item) => ({ ...item })),
    proofs: packet.proofs.map((entry) => ({ ...entry, proof: { ...entry.proof } })),
    artifacts: packet.artifacts.map((entry) => ({ ...entry })),
    excerpts: packet.excerpts.map((excerpt) => ({ ...excerpt })),
    charBudget: budget
  }

  const lengthOf = (value: ContextPacket) => renderPacket(value, false).length

  while (lengthOf(next) > budget && next.excerpts.length > 0) {
    const last = next.excerpts[next.excerpts.length - 1]!
    if (last.text.length > 48) {
      const overflow = lengthOf(next) - budget
      const keep = Math.max(24, last.text.length - overflow - 1)
      next = {
        ...next,
        excerpts: [
          ...next.excerpts.slice(0, -1),
          { ...last, text: `${sliceSafe(last.text, 0, keep).trimEnd()}…` }
        ]
      }
      if (lengthOf(next) <= budget) break
    }
    next = {
      ...next,
      excerpts: next.excerpts.slice(0, -1),
      omittedExcerptCount: next.omittedExcerptCount + 1
    }
  }

  if (lengthOf(next) > budget) {
    next = {
      ...next,
      boardItems: next.boardItems.map((item) => ({ ...item, summary: clip(item.summary, 80) })),
      decisions: next.decisions.map((decision) => clip(decision, 120)),
      openQuestions: next.openQuestions.map((question) => clip(question, 120))
    }
  }

  if (lengthOf(next) > budget && next.goal.length > 80) {
    const overflow = lengthOf(next) - budget
    next = { ...next, goal: clip(next.goal, Math.max(80, next.goal.length - overflow)) }
  }

  return next
}

/** Renders a concise prompt block for bot adapters. */
export function formatContextPacketForPrompt(
  packet: ContextPacket,
  options: FormatContextPacketOptions = {}
): string {
  const budget = clampBudget(options.maxChars ?? packet.charBudget, 64)
  const fitted = fitContextPacket(packet, budget)
  const rendered = renderPacket(fitted, Boolean(options.plainAssistant))
  if (rendered.length <= budget) return rendered

  // Last-resort: keep the priority prefix (goal, decisions, proof, manifest)
  // and drop any leftover excerpt section rather than slicing through a URI.
  const withoutExcerpts = renderPacket({ ...fitted, excerpts: [], omittedExcerptCount: fitted.omittedExcerptCount + fitted.excerpts.length }, Boolean(options.plainAssistant))
  if (withoutExcerpts.length <= budget) return withoutExcerpts
  return withoutExcerpts
}
