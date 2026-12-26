import { createId } from '@shared/id'

/** Artifact kinds exchanged by collaboration-room teammates. */
export type RoomArtifactKind =
  | 'patch'
  | 'git_ref'
  | 'pr'
  | 'test_result'
  | 'file'
  | 'receipt'
  | 'summary'
  | 'decision'
  | 'other'

export const ROOM_ARTIFACT_KINDS: readonly RoomArtifactKind[] = [
  'patch',
  'git_ref',
  'pr',
  'test_result',
  'file',
  'receipt',
  'summary',
  'decision',
  'other'
]

const ROOM_ARTIFACT_KIND_SET = new Set<string>(ROOM_ARTIFACT_KINDS)

export interface VerificationTestResult {
  passed: number
  failed: number
  total: number
  command: string
}

export interface VerificationRuntimeCheck {
  pid?: number
  timestamp?: number
  detail?: string
}

/**
 * Structured evidence required before a teammate may claim work is done/verified.
 * At least one of commitSha, prUrl, testResult, or runtimeCheck must be present.
 */
export interface VerificationProof {
  commitSha?: string
  branch?: string
  prUrl?: string
  testResult?: VerificationTestResult
  runtimeCheck?: VerificationRuntimeCheck
  verifiedByBotId: string
  verifiedAt: number
  notes?: string
}

export interface ProofValidation {
  ok: boolean
  reasons: string[]
}

/**
 * Durable, correlation-keyed work product stored independently of chat text.
 * `content` / `payload` / `uri` may be combined; at least one identity field is required.
 */
export interface RoomArtifact {
  id: string
  roomId: string
  taskId?: string
  itemId?: string
  attemptId?: string
  kind: RoomArtifactKind
  title: string
  createdByBotId: string
  createdAt: number
  content?: string
  payload?: unknown
  uri?: string
  pinned?: boolean
  supersedesId?: string
  /** Set when a later artifact replaced this one; omitted on current heads. */
  supersededById?: string
  byteLength: number
  contentHash: string
  proof?: VerificationProof
}

export interface RoomArtifactInput {
  id?: string
  roomId: string
  taskId?: string
  itemId?: string
  attemptId?: string
  kind: RoomArtifactKind
  title: string
  createdByBotId: string
  createdAt?: number
  content?: string
  payload?: unknown
  uri?: string
  pinned?: boolean
  supersedesId?: string
  proof?: VerificationProof
}

/**
 * Optional additive refs that a future board-item integration may attach.
 * Kept off `RoomBoardItem` in this slice so desktop ↔ Android sync stays unchanged.
 */
export interface RoomArtifactRefs {
  artifactIds?: string[]
  proof?: VerificationProof
}

export interface RoomArtifactSnapshot {
  version: 1
  artifacts: RoomArtifact[]
}

export interface RoomArtifactListOptions {
  includeSuperseded?: boolean
}

export interface RoomArtifactPruneLimits {
  maxArtifacts?: number
  maxBytes?: number
}

export interface RoomArtifactPruneResult {
  removedIds: string[]
  kept: number
}

export interface RoomArtifactStoreOptions {
  maxArtifactsPerRoom?: number
  maxBytesPerRoom?: number
  now?: () => number
}

export const DEFAULT_MAX_ARTIFACTS_PER_ROOM = 256
export const DEFAULT_MAX_BYTES_PER_ROOM = 2 * 1024 * 1024
export const ROOM_ARTIFACT_SNAPSHOT_VERSION = 1 as const

const MAX_TITLE_CHARS = 240
const MAX_URI_CHARS = 2_000
const MAX_CONTENT_CHARS = 200_000
const MAX_ID_CHARS = 128
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i
const HTTP_URL_RE = /^https?:\/\/\S+$/i

function optionalId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_CHARS) return undefined
  return trimmed
}

function optionalText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Deterministic JSON with sorted object keys so content hashes stay stable. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return null
    if (typeof value === 'bigint') return value.toString()
    if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) return null
    return value
  }
  if (Array.isArray(value)) return value.map(sortJson)
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const next = record[key]
    if (next === undefined) continue
    out[key] = sortJson(next)
  }
  return out
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

/** Pure SHA-256 hex digest; usable in the renderer without Node `crypto`. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const bitLen = bytes.length * 8
  const withPad = bytes.length + 1 + 8
  const blockCount = Math.ceil(withPad / 64)
  const padded = new Uint8Array(blockCount * 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 4, bitLen >>> 0)
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x1_0000_0000))

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('')
}

export function artifactIdentityMaterial(input: {
  kind: RoomArtifactKind
  content?: string
  payload?: unknown
  uri?: string
}): string {
  return canonicalJson({
    kind: input.kind,
    content: input.content ?? null,
    payload: input.payload === undefined ? null : input.payload,
    uri: input.uri ?? null
  })
}

export function computeArtifactContentHash(input: {
  kind: RoomArtifactKind
  content?: string
  payload?: unknown
  uri?: string
}): string {
  return sha256Hex(artifactIdentityMaterial(input))
}

export function computeArtifactByteLength(input: {
  content?: string
  payload?: unknown
  uri?: string
}): number {
  let bytes = 0
  if (input.content) bytes += utf8ByteLength(input.content)
  if (input.uri) bytes += utf8ByteLength(input.uri)
  if (input.payload !== undefined) bytes += utf8ByteLength(canonicalJson(input.payload))
  return bytes
}

function normalizeKind(value: unknown): RoomArtifactKind {
  return typeof value === 'string' && ROOM_ARTIFACT_KIND_SET.has(value) ? (value as RoomArtifactKind) : 'other'
}

function normalizeTestResult(raw: unknown): VerificationTestResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const command = optionalText(rec.command, 500)
  if (!command) return undefined
  if (!isNonNegativeInt(rec.passed) || !isNonNegativeInt(rec.failed) || !isNonNegativeInt(rec.total)) return undefined
  return { passed: rec.passed, failed: rec.failed, total: rec.total, command }
}

function normalizeRuntimeCheck(raw: unknown): VerificationRuntimeCheck | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const pid = isFiniteNumber(rec.pid) && rec.pid > 0 ? Math.floor(rec.pid) : undefined
  const timestamp = isFiniteNumber(rec.timestamp) ? rec.timestamp : undefined
  const detail = optionalText(rec.detail, 500)
  if (pid === undefined && timestamp === undefined && !detail) return undefined
  return {
    ...(pid !== undefined ? { pid } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(detail ? { detail } : {})
  }
}

/** Best-effort parse of a persisted or inbound proof object. */
export function normalizeVerificationProof(raw: unknown): VerificationProof | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const verifiedByBotId = optionalId(rec.verifiedByBotId)
  const verifiedAt = isFiniteNumber(rec.verifiedAt) ? rec.verifiedAt : undefined
  if (!verifiedByBotId || verifiedAt === undefined) return undefined
  const commitSha = optionalText(rec.commitSha, 40)
  const branch = optionalText(rec.branch, 240)
  const prUrl = optionalText(rec.prUrl, MAX_URI_CHARS)
  const testResult = normalizeTestResult(rec.testResult)
  const runtimeCheck = normalizeRuntimeCheck(rec.runtimeCheck)
  const notes = optionalText(rec.notes, 1_000)
  return {
    ...(commitSha ? { commitSha } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(testResult ? { testResult } : {}),
    ...(runtimeCheck ? { runtimeCheck } : {}),
    verifiedByBotId,
    verifiedAt,
    ...(notes ? { notes } : {})
  }
}

/**
 * True when a proof carries the minimum evidence needed to support a
 * "done/verified" claim: verifier identity plus at least one of commit SHA,
 * PR URL, test result, or runtime check.
 */
export function hasMinimumProof(proof: unknown): boolean {
  return validateVerificationProof(proof).ok
}

/** Flags unsupported or malformed "verified" evidence. */
export function validateVerificationProof(proof: unknown): ProofValidation {
  const reasons: string[] = []
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    return { ok: false, reasons: ['missing-proof'] }
  }
  const rec = proof as Record<string, unknown>
  const verifiedByBotId = optionalId(rec.verifiedByBotId)
  if (!verifiedByBotId) reasons.push('missing-verifiedByBotId')
  if (!isFiniteNumber(rec.verifiedAt)) reasons.push('missing-verifiedAt')

  const commitSha = typeof rec.commitSha === 'string' ? rec.commitSha.trim() : ''
  const prUrl = typeof rec.prUrl === 'string' ? rec.prUrl.trim() : ''
  const hasCommit = Boolean(commitSha)
  const hasPr = Boolean(prUrl)
  if (hasCommit && !COMMIT_SHA_RE.test(commitSha)) reasons.push('invalid-commitSha')
  if (hasPr && !HTTP_URL_RE.test(prUrl)) reasons.push('invalid-prUrl')

  let hasTests = false
  if (rec.testResult !== undefined) {
    const tests = normalizeTestResult(rec.testResult)
    if (!tests) {
      reasons.push('invalid-testResult')
    } else {
      hasTests = true
      if (tests.passed + tests.failed > tests.total) reasons.push('testResult-counts-exceed-total')
    }
  }

  let hasRuntime = false
  if (rec.runtimeCheck !== undefined) {
    const runtime = normalizeRuntimeCheck(rec.runtimeCheck)
    if (!runtime) {
      reasons.push('invalid-runtimeCheck')
    } else if (runtime.pid === undefined && runtime.timestamp === undefined) {
      reasons.push('runtimeCheck-missing-pid-or-timestamp')
    } else {
      hasRuntime = true
    }
  }

  if (!hasCommit && !hasPr && !hasTests && !hasRuntime) reasons.push('missing-evidence')
  return { ok: reasons.length === 0, reasons }
}

/**
 * Flags a claimed "verified/done" assertion that lacks minimum structured proof.
 * Unclaimed (`verified` falsy) assertions are treated as supported.
 */
export function flagUnsupportedVerifiedClaim(claim: {
  verified?: boolean
  proof?: unknown
}): ProofValidation {
  if (!claim.verified) return { ok: true, reasons: [] }
  const result = validateVerificationProof(claim.proof)
  if (result.ok) return result
  return { ok: false, reasons: ['unsupported-verified-claim', ...result.reasons] }
}

function cloneProof(proof: VerificationProof | undefined): VerificationProof | undefined {
  if (!proof) return undefined
  return {
    ...proof,
    ...(proof.testResult ? { testResult: { ...proof.testResult } } : {}),
    ...(proof.runtimeCheck ? { runtimeCheck: { ...proof.runtimeCheck } } : {})
  }
}

function cloneArtifact(artifact: RoomArtifact): RoomArtifact {
  return {
    ...artifact,
    ...(artifact.proof ? { proof: cloneProof(artifact.proof) } : {}),
    ...(artifact.payload !== undefined ? { payload: structuredCloneSafe(artifact.payload) } : {})
  }
}

function structuredCloneSafe(value: unknown): unknown {
  try {
    return JSON.parse(canonicalJson(value)) as unknown
  } catch {
    return value
  }
}

function compareArtifacts(a: RoomArtifact, b: RoomArtifact): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function correlationPart(value: string | undefined): string {
  return value ?? ''
}

/** Content-hash identity is scoped to room + task/item/attempt provenance. */
export function artifactDedupeKey(artifact: {
  roomId: string
  taskId?: string
  itemId?: string
  attemptId?: string
  contentHash: string
}): string {
  return [
    artifact.roomId,
    correlationPart(artifact.taskId),
    correlationPart(artifact.itemId),
    correlationPart(artifact.attemptId),
    artifact.contentHash
  ].join('\0')
}

/** Pinned records and verification-proof evidence are never auto-pruned. */
function isPruneProtected(artifact: RoomArtifact): boolean {
  return Boolean(artifact.pinned) || Boolean(artifact.proof)
}

/**
 * Normalize a persisted or inbound artifact. Returns undefined when required
 * identity fields are missing. Recomputes hash/length when absent or invalid.
 */
export function normalizeRoomArtifact(raw: unknown, now = Date.now()): RoomArtifact | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const roomId = optionalId(rec.roomId)
  const createdByBotId = optionalId(rec.createdByBotId)
  const title = optionalText(rec.title, MAX_TITLE_CHARS)
  if (!roomId || !createdByBotId || !title) return undefined
  const kind = normalizeKind(rec.kind)
  const content = typeof rec.content === 'string' ? rec.content.slice(0, MAX_CONTENT_CHARS) : undefined
  const uri = optionalText(rec.uri, MAX_URI_CHARS)
  const payload = rec.payload === undefined ? undefined : rec.payload
  if (!content && payload === undefined && !uri) return undefined
  const id = optionalId(rec.id) ?? createId('artifact')
  const createdAt = isFiniteNumber(rec.createdAt) ? rec.createdAt : now
  const computedHash = computeArtifactContentHash({ kind, content, payload, uri })
  const contentHash =
    typeof rec.contentHash === 'string' && SHA256_HEX_RE.test(rec.contentHash) ? rec.contentHash.toLowerCase() : computedHash
  const byteLength =
    isNonNegativeInt(rec.byteLength) ? rec.byteLength : computeArtifactByteLength({ content, payload, uri })
  const proof = normalizeVerificationProof(rec.proof)
  const taskId = optionalId(rec.taskId)
  const itemId = optionalId(rec.itemId)
  const attemptId = optionalId(rec.attemptId)
  const supersedesId = optionalId(rec.supersedesId)
  const supersededById = optionalId(rec.supersededById)
  return {
    id,
    roomId,
    ...(taskId ? { taskId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(attemptId ? { attemptId } : {}),
    kind,
    title,
    createdByBotId,
    createdAt,
    ...(content ? { content } : {}),
    ...(payload !== undefined ? { payload: structuredCloneSafe(payload) } : {}),
    ...(uri ? { uri } : {}),
    ...(rec.pinned === true ? { pinned: true } : {}),
    ...(supersedesId ? { supersedesId } : {}),
    ...(supersededById ? { supersededById } : {}),
    byteLength,
    contentHash,
    ...(proof ? { proof } : {})
  }
}

function materializeInput(input: RoomArtifactInput, now: number): RoomArtifact {
  const normalized = normalizeRoomArtifact(
    {
      ...input,
      id: optionalId(input.id) ?? createId('artifact'),
      createdAt: isFiniteNumber(input.createdAt) ? input.createdAt : now
    },
    now
  )
  if (!normalized) {
    throw new Error('RoomArtifact requires roomId, createdByBotId, title, and content, payload, or uri')
  }
  // Always recompute hash/length from the live payload so callers cannot spoof identity.
  const contentHash = computeArtifactContentHash(normalized)
  const byteLength = computeArtifactByteLength(normalized)
  return { ...normalized, contentHash, byteLength, supersededById: undefined }
}

/**
 * Persistence-agnostic in-memory artifact store. Snapshot helpers are
 * deterministic JSON so `roomStore.ts` can wire persistence later with thin glue.
 */
export class RoomArtifactStore {
  private readonly artifacts = new Map<string, RoomArtifact>()
  private readonly byRoom = new Map<string, Set<string>>()
  private readonly byHash = new Map<string, string[]>()
  private readonly maxArtifactsPerRoom: number
  private readonly maxBytesPerRoom: number
  private readonly now: () => number

  constructor(options: RoomArtifactStoreOptions = {}) {
    this.maxArtifactsPerRoom = options.maxArtifactsPerRoom ?? DEFAULT_MAX_ARTIFACTS_PER_ROOM
    this.maxBytesPerRoom = options.maxBytesPerRoom ?? DEFAULT_MAX_BYTES_PER_ROOM
    this.now = options.now ?? Date.now
  }

  /**
   * Insert an artifact. Idempotent on the same id, or on the same content hash
   * within the same `{ taskId, itemId, attemptId }` correlation scope. Distinct
   * provenance keeps separate records even when the bytes match.
   */
  put(input: RoomArtifactInput): RoomArtifact {
    const next = materializeInput(input, this.now())
    const existingById = this.artifacts.get(next.id)
    if (existingById) {
      if (existingById.contentHash === next.contentHash && existingById.roomId === next.roomId) {
        return cloneArtifact(existingById)
      }
      throw new Error(`RoomArtifact id ${next.id} already exists with different content; use upsert`)
    }
    const existingByHash = this.lookupCurrentByScopedHash(next)
    if (existingByHash) return cloneArtifact(existingByHash)
    this.index(next)
    return cloneArtifact(next)
  }

  /**
   * Insert or replace by id. A different id with the same scoped content hash
   * returns the existing current artifact instead of duplicating it.
   */
  upsert(input: RoomArtifactInput): RoomArtifact {
    const next = materializeInput(input, this.now())
    const existingById = this.artifacts.get(next.id)
    if (existingById) {
      if (existingById.roomId !== next.roomId) {
        throw new Error(`RoomArtifact id ${next.id} belongs to another room`)
      }
      this.unindex(existingById)
      const replacement: RoomArtifact = {
        ...next,
        createdAt: existingById.createdAt,
        ...(existingById.supersededById ? { supersededById: existingById.supersededById } : {}),
        ...(next.supersedesId || existingById.supersedesId
          ? { supersedesId: next.supersedesId ?? existingById.supersedesId }
          : {})
      }
      const hashOwner = this.lookupCurrentByScopedHash(replacement)
      if (hashOwner && hashOwner.id !== replacement.id) {
        this.index(existingById)
        return cloneArtifact(hashOwner)
      }
      this.index(replacement)
      return cloneArtifact(replacement)
    }
    const existingByHash = this.lookupCurrentByScopedHash(next)
    if (existingByHash) return cloneArtifact(existingByHash)
    this.index(next)
    return cloneArtifact(next)
  }

  get(id: string): RoomArtifact | undefined {
    const artifact = this.artifacts.get(id)
    return artifact ? cloneArtifact(artifact) : undefined
  }

  listByRoom(roomId: string, options: RoomArtifactListOptions = {}): RoomArtifact[] {
    return this.listFiltered(roomId, () => true, options)
  }

  listByTask(roomId: string, taskId: string, options: RoomArtifactListOptions = {}): RoomArtifact[] {
    return this.listFiltered(roomId, (artifact) => artifact.taskId === taskId, options)
  }

  listByItem(roomId: string, itemId: string, options: RoomArtifactListOptions = {}): RoomArtifact[] {
    return this.listFiltered(roomId, (artifact) => artifact.itemId === itemId, options)
  }

  listByKind(roomId: string, kind: RoomArtifactKind, options: RoomArtifactListOptions = {}): RoomArtifact[] {
    return this.listFiltered(roomId, (artifact) => artifact.kind === kind, options)
  }

  /** Walk a supersede chain from the oldest ancestor through the current head. */
  listSupersedeChain(id: string): RoomArtifact[] {
    const start = this.artifacts.get(id)
    if (!start) return []
    let oldest = start
    const seen = new Set<string>([oldest.id])
    while (oldest.supersedesId) {
      const prev = this.artifacts.get(oldest.supersedesId)
      if (!prev || seen.has(prev.id)) break
      seen.add(prev.id)
      oldest = prev
    }
    const chain: RoomArtifact[] = [cloneArtifact(oldest)]
    let current = oldest
    const forward = new Set<string>([current.id])
    while (current.supersededById) {
      const next = this.artifacts.get(current.supersededById)
      if (!next || forward.has(next.id)) break
      forward.add(next.id)
      chain.push(cloneArtifact(next))
      current = next
    }
    return chain
  }

  /**
   * Replace `oldId` with a new artifact. The previous record stays in the
   * store, marked superseded, so proof history is retained.
   */
  supersede(oldId: string, input: RoomArtifactInput): RoomArtifact {
    const previous = this.artifacts.get(oldId)
    if (!previous) throw new Error(`RoomArtifact ${oldId} not found`)
    if (previous.supersededById) throw new Error(`RoomArtifact ${oldId} is already superseded`)
    if (input.roomId !== previous.roomId) throw new Error('supersede cannot move an artifact across rooms')
    const created = materializeInput(
      {
        ...input,
        roomId: previous.roomId,
        taskId: input.taskId ?? previous.taskId,
        itemId: input.itemId ?? previous.itemId,
        attemptId: input.attemptId ?? previous.attemptId,
        supersedesId: previous.id
      },
      this.now()
    )
    if (created.id === previous.id) throw new Error('supersede requires a new artifact id')
    const hashOwner = this.lookupCurrentByScopedHash(created)
    if (hashOwner && hashOwner.id !== previous.id) {
      throw new Error('supersede content hash already belongs to another artifact')
    }
    if (this.artifacts.has(created.id)) throw new Error(`RoomArtifact id ${created.id} already exists`)
    this.unindex(previous)
    const retired: RoomArtifact = { ...previous, supersededById: created.id }
    this.index(retired)
    this.index(created)
    return cloneArtifact(created)
  }

  remove(id: string): boolean {
    const existing = this.artifacts.get(id)
    if (!existing) return false
    this.unindex(existing)
    const predecessor = existing.supersedesId ? this.artifacts.get(existing.supersedesId) : undefined
    const successor = existing.supersededById ? this.artifacts.get(existing.supersededById) : undefined
    if (predecessor && predecessor.supersededById === existing.id) {
      this.unindex(predecessor)
      const relinkedPrev = { ...predecessor }
      if (successor && successor.supersedesId === existing.id) relinkedPrev.supersededById = successor.id
      else delete relinkedPrev.supersededById
      this.index(relinkedPrev)
    }
    if (successor && successor.supersedesId === existing.id) {
      this.unindex(successor)
      const relinkedNext = { ...successor }
      if (predecessor && predecessor.supersededById === existing.id) relinkedNext.supersedesId = predecessor.id
      else if (existing.supersedesId) relinkedNext.supersedesId = existing.supersedesId
      else delete relinkedNext.supersedesId
      this.index(relinkedNext)
    }
    return true
  }

  /**
   * Bound a room to max artifact count / bytes. Evicts only unpinned artifacts
   * that carry no verification proof. Pinned and proof records stay even when
   * the retained set temporarily exceeds the soft cap.
   */
  prune(roomId: string, limits: RoomArtifactPruneLimits = {}): RoomArtifactPruneResult {
    const maxArtifacts = limits.maxArtifacts ?? this.maxArtifactsPerRoom
    const maxBytes = limits.maxBytes ?? this.maxBytesPerRoom
    const roomArtifacts = this.listByRoom(roomId, { includeSuperseded: true })
    const removedIds: string[] = []

    const overBudget = (): boolean => {
      const remaining = this.listByRoom(roomId, { includeSuperseded: true })
      const bytes = remaining.reduce((sum, artifact) => sum + artifact.byteLength, 0)
      return remaining.length > maxArtifacts || bytes > maxBytes
    }

    const evict = (candidates: RoomArtifact[]) => {
      for (const artifact of candidates) {
        if (!overBudget()) break
        if (isPruneProtected(artifact)) continue
        if (this.remove(artifact.id)) removedIds.push(artifact.id)
      }
    }

    const ranked = [...roomArtifacts].sort(compareArtifacts)
    evict(ranked.filter((artifact) => artifact.supersededById && !isPruneProtected(artifact)))
    evict(ranked.filter((artifact) => !artifact.supersededById && !isPruneProtected(artifact)))

    return { removedIds, kept: this.listByRoom(roomId, { includeSuperseded: true }).length }
  }

  toSnapshot(): RoomArtifactSnapshot {
    const artifacts = [...this.artifacts.values()].sort(compareArtifacts).map(cloneArtifact)
    return { version: ROOM_ARTIFACT_SNAPSHOT_VERSION, artifacts }
  }

  serialize(): string {
    return canonicalJson(this.toSnapshot())
  }

  fromSnapshot(raw: unknown): void {
    this.artifacts.clear()
    this.byRoom.clear()
    this.byHash.clear()
    const parsed = parseSnapshot(raw)
    for (const artifact of parsed) this.index(artifact)
  }

  hydrate(raw: unknown): void {
    this.fromSnapshot(raw)
  }

  static fromSnapshot(raw: unknown, options?: RoomArtifactStoreOptions): RoomArtifactStore {
    const store = new RoomArtifactStore(options)
    store.fromSnapshot(raw)
    return store
  }

  static hydrate(raw: unknown, options?: RoomArtifactStoreOptions): RoomArtifactStore {
    return RoomArtifactStore.fromSnapshot(raw, options)
  }

  private listFiltered(
    roomId: string,
    predicate: (artifact: RoomArtifact) => boolean,
    options: RoomArtifactListOptions
  ): RoomArtifact[] {
    const ids = this.byRoom.get(roomId)
    if (!ids) return []
    const out: RoomArtifact[] = []
    for (const id of ids) {
      const artifact = this.artifacts.get(id)
      if (!artifact) continue
      if (!options.includeSuperseded && artifact.supersededById) continue
      if (!predicate(artifact)) continue
      out.push(cloneArtifact(artifact))
    }
    return out.sort(compareArtifacts)
  }

  private lookupCurrentByScopedHash(artifact: {
    roomId: string
    taskId?: string
    itemId?: string
    attemptId?: string
    contentHash: string
  }): RoomArtifact | undefined {
    const ids = this.byHash.get(artifactDedupeKey(artifact)) ?? []
    let fallback: RoomArtifact | undefined
    for (const id of ids) {
      const match = this.artifacts.get(id)
      if (!match) continue
      if (!match.supersededById) return match
      fallback ??= match
    }
    return fallback
  }

  private index(artifact: RoomArtifact): void {
    this.artifacts.set(artifact.id, artifact)
    let room = this.byRoom.get(artifact.roomId)
    if (!room) {
      room = new Set()
      this.byRoom.set(artifact.roomId, room)
    }
    room.add(artifact.id)
    const key = artifactDedupeKey(artifact)
    const ids = this.byHash.get(key)
    if (!ids) this.byHash.set(key, [artifact.id])
    else if (!ids.includes(artifact.id)) ids.push(artifact.id)
  }

  private unindex(artifact: RoomArtifact): void {
    this.artifacts.delete(artifact.id)
    const room = this.byRoom.get(artifact.roomId)
    if (room) {
      room.delete(artifact.id)
      if (room.size === 0) this.byRoom.delete(artifact.roomId)
    }
    const key = artifactDedupeKey(artifact)
    const ids = this.byHash.get(key)
    if (!ids) return
    const next = ids.filter((id) => id !== artifact.id)
    if (next.length === 0) this.byHash.delete(key)
    else this.byHash.set(key, next)
  }
}

function parseSnapshot(raw: unknown): RoomArtifact[] {
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  const entries = extractSnapshotEntries(value)
  const seenIds = new Set<string>()
  const seenUnlinkedScopedHashes = new Set<string>()
  const out: RoomArtifact[] = []
  for (const entry of entries) {
    const artifact = normalizeRoomArtifact(entry)
    if (!artifact) continue
    const next: RoomArtifact = {
      ...artifact,
      contentHash: computeArtifactContentHash(artifact),
      byteLength: computeArtifactByteLength(artifact)
    }
    if (seenIds.has(next.id)) continue
    const linked = Boolean(next.supersedesId) || Boolean(next.supersededById)
    const key = artifactDedupeKey(next)
    // Preserve supersede-chain versions even when bytes match. Collapse only
    // unlinked duplicates that share room + task/item/attempt provenance.
    if (!linked && seenUnlinkedScopedHashes.has(key)) continue
    seenIds.add(next.id)
    if (!linked) seenUnlinkedScopedHashes.add(key)
    out.push(next)
  }
  return out.sort(compareArtifacts)
}

function extractSnapshotEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') return []
  const rec = value as Record<string, unknown>
  if (Array.isArray(rec.artifacts)) return rec.artifacts
  if (rec.state && typeof rec.state === 'object' && !Array.isArray(rec.state)) {
    const state = rec.state as Record<string, unknown>
    if (Array.isArray(state.artifacts)) return state.artifacts
  }
  return []
}
