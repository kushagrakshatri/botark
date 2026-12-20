import { join } from 'node:path'
import { app } from 'electron'
import type { DispatchAgentTarget, DispatchCategoryPolicies } from '@shared/dispatchMcp'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { sanitizeDispatchCategoryPolicies } from './dispatchPolicy'

const STORE_FILE = 'botark-dispatch-mcp.json'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
export const DISPATCH_MAX_STORED_TOKENS = 50

export interface StoredDispatchToken {
  id: string
  label: string
  kind: 'default' | 'named'
  /** SHA-256 hex digest of the Bearer token. Plaintext tokens are never written to disk. */
  tokenSha256: string
  createdAtMs: number
  allowedTargets: DispatchAgentTarget[]
  revokedAtMs?: number
  lastUsedAtMs?: number
}

export interface StoredDispatchMcpConfig {
  allowedTargets: DispatchAgentTarget[]
  categoryPolicies: DispatchCategoryPolicies
  tokens: StoredDispatchToken[]
}

/** Accepted when writing so legacy callers migrate cleanly onto the multi-token schema. */
export type DispatchMcpConfigInput = Partial<StoredDispatchMcpConfig> & {
  tokenSha256?: string
  tokenCreatedAtMs?: number
  confirmEachTask?: boolean
}

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

export function sanitizeDispatchTargets(raw: unknown): DispatchAgentTarget[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DispatchAgentTarget[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'].trim() : ''
    const agentId = typeof rec['agentId'] === 'string' ? rec['agentId'].trim() : ''
    if (!accountId || !agentId || accountId.length > 256 || agentId.length > 256) continue
    if (accountId.includes(':') || agentId.includes(':')) continue
    const key = `${accountId}:${agentId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ accountId, agentId })
  }
  return out
}

function sanitizeTokenLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80)
  return clean || fallback
}

function sanitizeStoredTokens(raw: unknown): StoredDispatchToken[] {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const seenHashes = new Set<string>()
  const out: StoredDispatchToken[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' ? rec['id'].trim().slice(0, 80) : ''
    const hash = typeof rec['tokenSha256'] === 'string' ? rec['tokenSha256'].trim().toLowerCase() : ''
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !SHA256_HEX_RE.test(hash)) continue
    if (seenIds.has(id) || seenHashes.has(hash)) continue
    seenIds.add(id)
    seenHashes.add(hash)
    const kind = rec['kind'] === 'default' || id === 'default' ? 'default' : 'named'
    const createdAtMs =
      typeof rec['createdAtMs'] === 'number' && Number.isFinite(rec['createdAtMs']) && rec['createdAtMs'] > 0
        ? rec['createdAtMs']
        : Date.now()
    const revokedAtMs =
      typeof rec['revokedAtMs'] === 'number' && Number.isFinite(rec['revokedAtMs']) && rec['revokedAtMs'] > 0
        ? rec['revokedAtMs']
        : undefined
    const lastUsedAtMs =
      typeof rec['lastUsedAtMs'] === 'number' && Number.isFinite(rec['lastUsedAtMs']) && rec['lastUsedAtMs'] > 0
        ? rec['lastUsedAtMs']
        : undefined
    out.push({
      id,
      label: sanitizeTokenLabel(rec['label'], kind === 'default' ? 'Default' : id),
      kind,
      tokenSha256: hash,
      createdAtMs,
      allowedTargets: sanitizeDispatchTargets(rec['allowedTargets']),
      ...(revokedAtMs !== undefined ? { revokedAtMs } : {}),
      ...(lastUsedAtMs !== undefined ? { lastUsedAtMs } : {})
    })
  }
  if (out.length <= DISPATCH_MAX_STORED_TOKENS) return out
  const active = out.filter((t) => t.revokedAtMs === undefined)
  const revoked = out.filter((t) => t.revokedAtMs !== undefined)
  const keepRevoked = Math.max(0, DISPATCH_MAX_STORED_TOKENS - active.length)
  return [...revoked.slice(-keepRevoked), ...active.slice(-DISPATCH_MAX_STORED_TOKENS)]
}

function isValidConfig(raw: unknown): boolean {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function normalizeConfig(raw: Record<string, unknown>): StoredDispatchMcpConfig {
  const allowedTargets = sanitizeDispatchTargets(raw['allowedTargets'])
  const legacyConfirm = typeof raw['confirmEachTask'] === 'boolean' ? raw['confirmEachTask'] : undefined
  const categoryPolicies = sanitizeDispatchCategoryPolicies(raw['categoryPolicies'], legacyConfirm)
  const tokens = sanitizeStoredTokens(raw['tokens'])

  const legacyHash = typeof raw['tokenSha256'] === 'string' ? raw['tokenSha256'].trim().toLowerCase() : ''
  if (SHA256_HEX_RE.test(legacyHash) && !tokens.some((t) => t.tokenSha256 === legacyHash)) {
    const createdAtMs =
      typeof raw['tokenCreatedAtMs'] === 'number' && Number.isFinite(raw['tokenCreatedAtMs']) && raw['tokenCreatedAtMs'] > 0
        ? raw['tokenCreatedAtMs']
        : Date.now()
    tokens.unshift({
      id: 'default',
      label: 'Default',
      kind: 'default',
      tokenSha256: legacyHash,
      createdAtMs,
      allowedTargets
    })
  }

  return { allowedTargets, categoryPolicies, tokens }
}

export function loadDispatchMcpConfig(): StoredDispatchMcpConfig {
  const raw = readJsonFile<Record<string, unknown>>(storePath(), {}, isValidConfig)
  return normalizeConfig(raw)
}

export function saveDispatchMcpConfig(config: DispatchMcpConfigInput): StoredDispatchMcpConfig {
  const normalized = normalizeConfig(config as Record<string, unknown>)
  writeJsonAtomic(storePath(), normalized, 0o600)
  return normalized
}
