import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import {
  containsMiniAppBidiControl,
  MINI_APP_ID_RE,
  MINI_APP_MAX_APPS,
  MINI_APP_MAX_CODE_BYTES,
  MINI_APP_MAX_DESCRIPTION_CHARS,
  MINI_APP_MAX_NAME_CHARS,
  type MiniAppJsonSchema,
  type MiniAppStatus,
  type MiniAppSummaryView,
  type MiniAppView
} from '@shared/miniApps'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { computeMiniAppDigest } from './digest'
import { checkMiniAppSchemaDefinition, isPlainJsonObject } from './jsonSchema'
import { sanitizeUntrustedText } from './sanitize'

export const MINI_APP_STORE_FILE = 'botark-mini-apps.json'
export { MINI_APP_ID_RE }
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const VALID_STATUSES = new Set<MiniAppStatus>(['pending', 'approved', 'rejected', 'revoked'])

export interface StoredMiniApp {
  id: string
  name: string
  description: string
  code: string
  inputSchema: MiniAppJsonSchema
  outputSchema: MiniAppJsonSchema
  permissions: string[]
  digest: string
  approvedDigest?: string
  status: MiniAppStatus
  authorTokenId: string
  authorTokenLabel: string
  createdAtMs: number
  updatedAtMs: number
  approvedAtMs?: number
  revokedAtMs?: number
  callCount: number
  lastUsedAtMs?: number
}

export interface MiniAppSubmissionInput {
  id?: unknown
  name?: unknown
  description?: unknown
  code?: unknown
  inputSchema?: unknown
  outputSchema?: unknown
  permissions?: unknown
}

export type MiniAppSubmitErrorCode =
  | 'invalid_id'
  | 'invalid_name'
  | 'invalid_description'
  | 'invalid_code'
  | 'code_too_large'
  | 'invalid_input_schema'
  | 'invalid_output_schema'
  | 'permissions_not_supported'
  | 'store_full'

export type MiniAppSubmitStoreResult =
  | { ok: true; app: StoredMiniApp; created: boolean; changed: boolean; needsApproval: boolean }
  | { ok: false; errorCode: MiniAppSubmitErrorCode; message: string }

export function defaultMiniAppStorePath(): string {
  return join(app.getPath('userData'), MINI_APP_STORE_FILE)
}

export function sanitizeMiniAppId(raw: unknown, fallbackName?: string): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    const clean = raw.trim().toLowerCase()
    return MINI_APP_ID_RE.test(clean) ? clean : undefined
  }
  if (typeof fallbackName === 'string' && fallbackName.trim()) {
    const slug = fallbackName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
    if (slug && MINI_APP_ID_RE.test(slug)) return slug
  }
  return `app_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

function toView(app: StoredMiniApp): MiniAppView {
  return {
    id: app.id,
    name: app.name,
    description: app.description,
    code: app.code,
    inputSchema: structuredClone(app.inputSchema),
    outputSchema: structuredClone(app.outputSchema),
    permissions: [...app.permissions],
    digest: app.digest,
    ...(app.approvedDigest ? { approvedDigest: app.approvedDigest } : {}),
    status: app.status,
    authorTokenId: app.authorTokenId,
    authorTokenLabel: app.authorTokenLabel,
    createdAtMs: app.createdAtMs,
    updatedAtMs: app.updatedAtMs,
    ...(app.approvedAtMs !== undefined ? { approvedAtMs: app.approvedAtMs } : {}),
    ...(app.revokedAtMs !== undefined ? { revokedAtMs: app.revokedAtMs } : {}),
    callCount: app.callCount,
    ...(app.lastUsedAtMs !== undefined ? { lastUsedAtMs: app.lastUsedAtMs } : {})
  }
}

export function toMiniAppSummary(app: StoredMiniApp | MiniAppView): MiniAppSummaryView {
  return {
    id: app.id,
    name: app.name,
    description: app.description,
    status: app.status,
    inputSchema: structuredClone(app.inputSchema),
    outputSchema: structuredClone(app.outputSchema),
    digestPrefix: app.digest.slice(0, 12),
    permissions: [...app.permissions],
    callCount: app.callCount,
    ...(app.lastUsedAtMs !== undefined ? { lastUsedAtMs: app.lastUsedAtMs } : {})
  }
}

function recomputeDigest(app: Pick<StoredMiniApp, 'name' | 'description' | 'code' | 'inputSchema' | 'outputSchema' | 'permissions'>): string {
  return computeMiniAppDigest({
    name: app.name,
    description: app.description,
    code: app.code,
    inputSchema: app.inputSchema,
    outputSchema: app.outputSchema,
    permissions: app.permissions
  })
}

function sanitizeStoredMiniApp(raw: unknown): StoredMiniApp | undefined {
  if (!isPlainJsonObject(raw)) return undefined
  const id = typeof raw['id'] === 'string' ? raw['id'].trim().toLowerCase() : ''
  if (!MINI_APP_ID_RE.test(id)) return undefined
  const name = typeof raw['name'] === 'string' ? sanitizeUntrustedText(raw['name']).trim().slice(0, MINI_APP_MAX_NAME_CHARS) : ''
  if (!name) return undefined
  const description =
    typeof raw['description'] === 'string'
      ? sanitizeUntrustedText(raw['description']).trim().slice(0, MINI_APP_MAX_DESCRIPTION_CHARS)
      : ''
  const code = typeof raw['code'] === 'string' ? raw['code'] : ''
  if (!code.trim() || Buffer.byteLength(code, 'utf8') > MINI_APP_MAX_CODE_BYTES) return undefined
  if (!checkMiniAppSchemaDefinition(raw['inputSchema']).ok) return undefined
  if (!checkMiniAppSchemaDefinition(raw['outputSchema']).ok) return undefined
  // Compute-only v1: drop any record that carries non-empty permissions.
  if (Array.isArray(raw['permissions']) && raw['permissions'].length > 0) return undefined

  const inputSchema = raw['inputSchema'] as MiniAppJsonSchema
  const outputSchema = raw['outputSchema'] as MiniAppJsonSchema
  const permissions: string[] = []
  const digest = recomputeDigest({ name, description, code, inputSchema, outputSchema, permissions })
  const storedDigest = typeof raw['digest'] === 'string' && SHA256_HEX_RE.test(raw['digest']) ? raw['digest'] : ''
  const storedApproved =
    typeof raw['approvedDigest'] === 'string' && SHA256_HEX_RE.test(raw['approvedDigest']) ? raw['approvedDigest'] : undefined
  const rawStatus = VALID_STATUSES.has(raw['status'] as MiniAppStatus) ? (raw['status'] as MiniAppStatus) : 'pending'

  // Fail closed if on-disk contents were edited after approval or digest does not match.
  const approvalValid = storedDigest === digest && storedApproved === digest && rawStatus === 'approved'
  const status: MiniAppStatus = approvalValid
    ? 'approved'
    : rawStatus === 'revoked'
      ? 'revoked'
      : rawStatus === 'rejected'
        ? 'rejected'
        : 'pending'

  const now = Date.now()
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined

  return {
    id,
    name,
    description,
    code,
    inputSchema,
    outputSchema,
    permissions,
    digest,
    ...(approvalValid ? { approvedDigest: digest } : {}),
    status,
    authorTokenId: typeof raw['authorTokenId'] === 'string' ? raw['authorTokenId'].slice(0, 80) : 'unknown',
    authorTokenLabel:
      typeof raw['authorTokenLabel'] === 'string'
        ? sanitizeUntrustedText(raw['authorTokenLabel']).slice(0, 80)
        : 'Unknown token',
    createdAtMs: num(raw['createdAtMs']) ?? now,
    updatedAtMs: num(raw['updatedAtMs']) ?? now,
    ...(approvalValid && num(raw['approvedAtMs']) !== undefined ? { approvedAtMs: num(raw['approvedAtMs']) } : {}),
    ...(status === 'revoked' && num(raw['revokedAtMs']) !== undefined ? { revokedAtMs: num(raw['revokedAtMs']) } : {}),
    callCount: typeof raw['callCount'] === 'number' && Number.isSafeInteger(raw['callCount']) && raw['callCount'] >= 0 ? raw['callCount'] : 0,
    ...(num(raw['lastUsedAtMs']) !== undefined ? { lastUsedAtMs: num(raw['lastUsedAtMs']) } : {})
  }
}

/**
 * Bounded, atomic `0600` JSON persistence for agent-built mini apps (#298).
 * Approvals are strictly bound to the canonical SHA-256 digest of
 * `{ name, description, code, inputSchema, outputSchema, permissions }`.
 */
export class MiniAppStore {
  private readonly filePath: string
  private readonly maxApps: number
  private readonly now: () => number
  private apps: StoredMiniApp[] = []

  constructor(opts: { filePath?: string; maxApps?: number; now?: () => number } = {}) {
    this.filePath = opts.filePath ?? defaultMiniAppStorePath()
    this.maxApps = Math.max(1, opts.maxApps ?? MINI_APP_MAX_APPS)
    this.now = opts.now ?? Date.now
    this.load()
  }

  private load(): void {
    const raw = readJsonFile<unknown>(
      this.filePath,
      [],
      (value): boolean => Array.isArray(value) || (isPlainJsonObject(value) && Array.isArray(value['apps']))
    )
    const list = Array.isArray(raw) ? raw : isPlainJsonObject(raw) && Array.isArray(raw['apps']) ? raw['apps'] : []
    const seen = new Set<string>()
    const out: StoredMiniApp[] = []
    for (const item of list) {
      const app = sanitizeStoredMiniApp(item)
      if (!app || seen.has(app.id)) continue
      seen.add(app.id)
      out.push(app)
      if (out.length >= this.maxApps) break
    }
    this.apps = out
  }

  /** Persists to disk atomically before committing in-memory state so I/O failures fail closed. */
  private commit(nextApps: StoredMiniApp[]): void {
    writeJsonAtomic(this.filePath, nextApps, 0o600)
    this.apps = nextApps
  }

  private replaceAt(index: number, next: StoredMiniApp): void {
    const copy = this.apps.slice()
    copy[index] = next
    this.commit(copy)
  }

  list(): MiniAppView[] {
    return this.apps.map(toView)
  }

  listStored(): StoredMiniApp[] {
    return this.apps.map((app) => ({ ...app, permissions: [...app.permissions] }))
  }

  get(id: string): MiniAppView | undefined {
    const found = this.apps.find((app) => app.id === id)
    return found ? toView(found) : undefined
  }

  getStored(id: string): StoredMiniApp | undefined {
    return this.apps.find((app) => app.id === id)
  }

  /** Returns the app only when status is `approved` and the approved digest matches the live recomputed digest. */
  getExecutable(id: string): StoredMiniApp | undefined {
    const app = this.apps.find((entry) => entry.id === id)
    if (!app || app.status !== 'approved' || !app.approvedDigest) return undefined
    if (app.permissions.length !== 0) return undefined
    const liveDigest = recomputeDigest(app)
    if (liveDigest !== app.digest || app.approvedDigest !== liveDigest) return undefined
    return app
  }

  submit(input: MiniAppSubmissionInput, author: { tokenId: string; tokenLabel: string }): MiniAppSubmitStoreResult {
    if (typeof input.name === 'string' && containsMiniAppBidiControl(input.name)) {
      return {
        ok: false,
        errorCode: 'invalid_name',
        message: 'name cannot contain Unicode bidirectional control characters.'
      }
    }
    const rawName = typeof input.name === 'string' ? sanitizeUntrustedText(input.name).trim() : ''
    if (!rawName || rawName.length > MINI_APP_MAX_NAME_CHARS) {
      return {
        ok: false,
        errorCode: 'invalid_name',
        message: `name must be a non-empty string up to ${MINI_APP_MAX_NAME_CHARS} characters.`
      }
    }
    if (typeof input.description === 'string' && containsMiniAppBidiControl(input.description)) {
      return {
        ok: false,
        errorCode: 'invalid_description',
        message: 'description cannot contain Unicode bidirectional control characters.'
      }
    }
    const rawDesc = typeof input.description === 'string' ? sanitizeUntrustedText(input.description).trim() : ''
    if (rawDesc.length > MINI_APP_MAX_DESCRIPTION_CHARS) {
      return {
        ok: false,
        errorCode: 'invalid_description',
        message: `description must be up to ${MINI_APP_MAX_DESCRIPTION_CHARS} characters.`
      }
    }
    if (input.permissions !== undefined) {
      if (!Array.isArray(input.permissions) || input.permissions.length > 0) {
        return {
          ok: false,
          errorCode: 'permissions_not_supported',
          message: 'Mini apps are compute-only in v1; permissions must be omitted or an empty array [].'
        }
      }
    }
    const code = typeof input.code === 'string' ? input.code : ''
    if (!code.trim()) {
      return { ok: false, errorCode: 'invalid_code', message: 'code must be a non-empty JavaScript source string.' }
    }
    if (Buffer.byteLength(code, 'utf8') > MINI_APP_MAX_CODE_BYTES) {
      return {
        ok: false,
        errorCode: 'code_too_large',
        message: `code exceeds the ${MINI_APP_MAX_CODE_BYTES}-byte source limit.`
      }
    }
    if (containsMiniAppBidiControl(code)) {
      return {
        ok: false,
        errorCode: 'invalid_code',
        message: 'code cannot contain Unicode bidirectional control characters (Trojan Source protection).'
      }
    }
    const inputCheck = checkMiniAppSchemaDefinition(input.inputSchema)
    if (!inputCheck.ok) {
      return {
        ok: false,
        errorCode: 'invalid_input_schema',
        message: `Invalid inputSchema at ${inputCheck.path}: ${inputCheck.message}`
      }
    }
    const outputCheck = checkMiniAppSchemaDefinition(input.outputSchema)
    if (!outputCheck.ok) {
      return {
        ok: false,
        errorCode: 'invalid_output_schema',
        message: `Invalid outputSchema at ${outputCheck.path}: ${outputCheck.message}`
      }
    }

    const id = sanitizeMiniAppId(input.id, rawName)
    if (!id) {
      return {
        ok: false,
        errorCode: 'invalid_id',
        message: 'id must match ^[a-z0-9][a-z0-9_-]{0,63}$.'
      }
    }

    const inputSchema = structuredClone(input.inputSchema) as MiniAppJsonSchema
    const outputSchema = structuredClone(input.outputSchema) as MiniAppJsonSchema
    const permissions: string[] = []
    const digest = computeMiniAppDigest({
      name: rawName,
      description: rawDesc,
      code,
      inputSchema,
      outputSchema,
      permissions
    })
    const now = this.now()
    const existingIndex = this.apps.findIndex((app) => app.id === id)

    if (existingIndex >= 0) {
      const prev = this.apps[existingIndex]!
      if (prev.digest === digest && prev.status === 'approved' && prev.approvedDigest === digest) {
        return { ok: true, app: { ...prev }, created: false, changed: false, needsApproval: false }
      }
      const updated: StoredMiniApp = {
        ...prev,
        name: rawName,
        description: rawDesc,
        code,
        inputSchema,
        outputSchema,
        permissions,
        digest,
        approvedDigest: undefined,
        status: 'pending',
        authorTokenId: author.tokenId.slice(0, 80),
        authorTokenLabel: sanitizeUntrustedText(author.tokenLabel).slice(0, 80),
        updatedAtMs: now,
        approvedAtMs: undefined,
        revokedAtMs: undefined
      }
      this.replaceAt(existingIndex, updated)
      return { ok: true, app: { ...updated }, created: false, changed: true, needsApproval: true }
    }

    if (this.apps.length >= this.maxApps) {
      return {
        ok: false,
        errorCode: 'store_full',
        message: `Mini app registry is full (maximum ${this.maxApps} apps). Delete an unused app in Settings first.`
      }
    }

    const created: StoredMiniApp = {
      id,
      name: rawName,
      description: rawDesc,
      code,
      inputSchema,
      outputSchema,
      permissions,
      digest,
      status: 'pending',
      authorTokenId: author.tokenId.slice(0, 80),
      authorTokenLabel: sanitizeUntrustedText(author.tokenLabel).slice(0, 80),
      createdAtMs: now,
      updatedAtMs: now,
      callCount: 0
    }
    this.commit([...this.apps, created])
    return { ok: true, app: { ...created }, created: true, changed: true, needsApproval: true }
  }

  approve(id: string, expectedDigest?: string): MiniAppView | undefined {
    const index = this.apps.findIndex((entry) => entry.id === id)
    if (index < 0) return undefined
    const app = this.apps[index]!
    if (app.permissions.length !== 0) return undefined
    const liveDigest = recomputeDigest(app)
    if (liveDigest !== app.digest) {
      this.replaceAt(index, {
        ...app,
        digest: liveDigest,
        approvedDigest: undefined,
        status: 'pending'
      })
      return undefined
    }
    if (expectedDigest && expectedDigest !== liveDigest) return undefined
    const now = this.now()
    const updated: StoredMiniApp = {
      ...app,
      status: 'approved',
      approvedDigest: liveDigest,
      approvedAtMs: now,
      revokedAtMs: undefined,
      updatedAtMs: now
    }
    this.replaceAt(index, updated)
    return toView(updated)
  }

  reject(id: string, expectedDigest?: string): MiniAppView | undefined {
    const index = this.apps.findIndex((entry) => entry.id === id)
    if (index < 0) return undefined
    const app = this.apps[index]!
    if (expectedDigest && expectedDigest !== app.digest) return undefined
    const updated: StoredMiniApp = {
      ...app,
      status: 'rejected',
      approvedDigest: undefined,
      updatedAtMs: this.now()
    }
    this.replaceAt(index, updated)
    return toView(updated)
  }

  revoke(id: string): MiniAppView | undefined {
    const index = this.apps.findIndex((entry) => entry.id === id)
    if (index < 0) return undefined
    const app = this.apps[index]!
    const now = this.now()
    const updated: StoredMiniApp = {
      ...app,
      status: 'revoked',
      approvedDigest: undefined,
      revokedAtMs: now,
      updatedAtMs: now
    }
    this.replaceAt(index, updated)
    return toView(updated)
  }

  delete(id: string): boolean {
    const idx = this.apps.findIndex((entry) => entry.id === id)
    if (idx < 0) return false
    this.commit(this.apps.filter((_, i) => i !== idx))
    return true
  }

  recordCall(id: string, digest: string): void {
    const index = this.apps.findIndex((entry) => entry.id === id)
    if (index < 0) return
    const app = this.apps[index]!
    if (app.digest !== digest) return
    try {
      this.replaceAt(index, {
        ...app,
        callCount: app.callCount + 1,
        lastUsedAtMs: this.now()
      })
    } catch {
      /* telemetry persistence failure must not fail an already-completed call */
    }
  }

  clear(): void {
    this.commit([])
  }
}
