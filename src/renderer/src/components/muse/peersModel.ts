import { asObj, str } from '@shared/parse'
import { desktopCopy } from '@/lib/desktopCopy'
import { cleanSidebarError } from '@/lib/sidebarCompat'

export type PeerContact = {
  museId: string
  displayName: string
  trustPreset?: string
  allowedOperations?: string[]
  relationshipGenerationId?: string
  relationshipRevision?: number
  relationshipStartedAtMs?: number
  requestExpiresAtMs?: number
}

export type PeerInvite = {
  inviteId: string
  fragment?: string
  expiresAtMs?: number
  inviteB64?: string
}

export type PeerInbox = {
  deliveryId: string
  senderDisplayName?: string
  inviteB64?: string
}

export type PeerRequest = {
  relationshipGenerationId: string
  direction?: string
  status?: string
  displayName?: string
}

export type PeerActivityItem = {
  id: string
  text: string
  createdAtMs?: number
}

export type PeerRule = {
  id: string
  ruleText: string
  mode?: string
}

export type PeerGrant = {
  id: string
  label: string
}

export type PeersStatus = {
  supported?: boolean
  availability?: string
  chatPairing?: boolean
  allowedOperations: string[]
  trustPresets: string[]
  raw: Record<string, unknown>
}

export const DEFAULT_TRUST_PRESETS = ['restricted', 'collaborator', 'trusted']

const KNOWN_PEER_OPERATIONS = new Set([
  'list_contacts',
  'list_invitations',
  'list_issued_access',
  'list_requests',
  'create_invitation',
  'accept_invitation',
  'revoke_invitation',
  'read_safety_code',
  'confirm_safety_code',
  'change_trust_preset',
  'disconnect',
  'share_peer_space'
])

const IPC_PREFIX_RE = /^Error invoking remote method ['"][^'"]+['"]:\s*(?:\w*Error:\s*)?/i
const ACL_FORBIDDEN_RE = /\bHTTP\s*403\b|\(\s*403\s*\)|matched route missing from endpoint ACL|"code"\s*:\s*"forbidden"/i

function parseStringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map((x) => str(x).trim()).filter(Boolean) : undefined
}

export function parseStatus(raw: unknown): PeersStatus {
  const root = asObj(raw) || {}
  const nested = asObj(root['status']) || asObj(root['result']) || root
  const availability = str(nested['availability'])
  const allowedOperations = parseStringList(nested['allowed_operations'] ?? nested['allowedOperations']) ?? []
  const presetsRaw = nested['trust_presets'] ?? nested['trustPresets']
  const trustPresets = Array.isArray(presetsRaw)
    ? presetsRaw.map((x) => (typeof x === 'string' ? x : str(asObj(x)?.['id'] ?? asObj(x)?.['name']))).filter(Boolean)
    : DEFAULT_TRUST_PRESETS
  return {
    supported: typeof nested['supported'] === 'boolean' ? nested['supported'] :
      !/disabled|unavailable|unsupported/i.test(availability) && Object.keys(nested).length > 0,
    availability: availability || undefined,
    chatPairing: Boolean(nested['chat_pairing'] ?? nested['chatPairing']),
    allowedOperations,
    trustPresets: trustPresets.length ? trustPresets : DEFAULT_TRUST_PRESETS,
    raw: nested
  }
}

export function parseContacts(raw: unknown): PeerContact[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['peers']) && root['peers']) ||
    (Array.isArray(root['contacts']) && root['contacts']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerContact[] = []
  for (const row of list) {
    const o = asObj(row)
    if (!o) continue
    const museId = str(o['muse_id'] || o['museId'] || o['id'])
    if (!museId) continue
    const ownOps = parseStringList(o['allowed_operations'] ?? o['allowedOperations'])
    out.push({
      museId,
      displayName: str(o['display_name'] || o['displayName'] || o['name'] || museId),
      trustPreset: str(o['trust_preset'] || o['trustPreset']) || undefined,
      allowedOperations: ownOps,
      relationshipGenerationId: str(o['relationship_generation_id'] || o['relationshipGenerationId']) || undefined,
      relationshipRevision:
        typeof o['relationship_revision'] === 'number'
          ? o['relationship_revision']
          : typeof o['relationshipRevision'] === 'number'
            ? (o['relationshipRevision'] as number)
            : undefined,
      relationshipStartedAtMs:
        typeof o['relationship_started_at_ms'] === 'number'
          ? (o['relationship_started_at_ms'] as number)
          : typeof o['relationshipStartedAtMs'] === 'number'
            ? (o['relationshipStartedAtMs'] as number)
            : undefined,
      requestExpiresAtMs:
        typeof o['request_expires_at_ms'] === 'number'
          ? (o['request_expires_at_ms'] as number)
          : typeof o['requestExpiresAtMs'] === 'number'
            ? (o['requestExpiresAtMs'] as number)
            : undefined
    })
  }
  return out
}

export function parseInvites(raw: unknown): PeerInvite[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['invites']) && root['invites']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerInvite[] = []
  for (const row of list) {
    const o = asObj(row)
    if (!o) continue
    const inviteId = str(o['invite_id_b64'] || o['invite_id'] || o['inviteId'] || o['id'])
    if (!inviteId) continue
    out.push({
      inviteId,
      fragment: str(o['fragment']) || undefined,
      inviteB64: str(o['invite_b64'] || o['inviteB64']) || undefined,
      expiresAtMs:
        typeof o['expires_at_ms'] === 'number'
          ? (o['expires_at_ms'] as number)
          : typeof o['expiresAtMs'] === 'number'
            ? (o['expiresAtMs'] as number)
            : undefined
    })
  }
  return out
}

export function parseInbox(raw: unknown): PeerInbox[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['deliveries']) && root['deliveries']) ||
    (Array.isArray(root['inbox']) && root['inbox']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerInbox[] = []
  for (const row of list) {
    const o = asObj(row)
    if (!o) continue
    const deliveryId = str(o['delivery_id'] || o['deliveryId'] || o['id'])
    if (!deliveryId) continue
    out.push({
      deliveryId,
      senderDisplayName: str(o['sender_display_name'] || o['senderDisplayName'] || o['from']) || undefined,
      inviteB64: str(o['invite_b64'] || o['inviteB64']) || undefined
    })
  }
  return out
}

export function parseRequests(raw: unknown): PeerRequest[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['requests']) && root['requests']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerRequest[] = []
  for (const row of list) {
    const o = asObj(row)
    if (!o) continue
    const relationshipGenerationId = str(
      o['relationship_generation_id'] || o['relationshipGenerationId'] || o['id']
    )
    if (!relationshipGenerationId) continue
    out.push({
      relationshipGenerationId,
      direction: str(o['direction']) || undefined,
      status: str(o['status']) || undefined,
      displayName: str(o['display_name'] || o['displayName'] || o['name']) || undefined
    })
  }
  return out
}

export function parseActivities(raw: unknown): PeerActivityItem[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['activities']) && root['activities']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerActivityItem[] = []
  for (const row of list.slice(0, 20)) {
    const o = asObj(row)
    if (!o) continue
    const id = str(o['activity_id'] || o['id'] || out.length)
    const text = str(o['summary'] || o['title'] || o['description'] || o['text'] || id)
    out.push({ id, text })
  }
  return out
}

export function parseGrants(raw: unknown): PeerGrant[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['grants']) && root['grants']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerGrant[] = []
  for (const row of list.slice(0, 20)) {
    const o = asObj(row)
    if (!o) continue
    const id = str(o['grant_id'] || o['id'] || out.length)
    const label = str(o['title'] || o['scope'] || o['peer_muse_id'] || o['muse_id'] || id)
    out.push({ id, label })
  }
  return out
}

export function parseRules(raw: unknown): PeerRule[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['rules']) && root['rules']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(raw) ? raw : [])
  const out: PeerRule[] = []
  for (const row of list.slice(0, 25)) {
    const o = asObj(row)
    if (!o) continue
    const id = str(o['rule_id'] || o['id'] || out.length)
    const ruleText = str(o['instruction'] || o['rule'] || o['text'] || o['description'] || id)
    out.push({ id, ruleText, mode: str(o['mode'] || o['effect']) || undefined })
  }
  return out
}

export function can(ops: readonly string[], name: string): boolean {
  if (!ops.length) return true
  if (!ops.some((op) => KNOWN_PEER_OPERATIONS.has(op))) return true
  return ops.includes(name)
}

export function canPeerChangeTrust(peer: PeerContact, accountOps: readonly string[]): boolean {
  if (peer.allowedOperations !== undefined) {
    if (peer.allowedOperations.length === 0) return false
    return can(peer.allowedOperations, 'change_trust_preset')
  }
  return can(accountOps, 'change_trust_preset')
}

export function stripIpcErrorPrefix(raw: string): string {
  return raw.trim().replace(IPC_PREFIX_RE, '').trim()
}

export function isTrustPresetAclError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  if (status === 403) return true
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '')
  return ACL_FORBIDDEN_RE.test(stripIpcErrorPrefix(raw))
}

export type PeerErrorContext = 'trust' | 'action' | 'refresh'

function extractMuseErrorPayload(cleaned: string): { code?: string; message?: string } | undefined {
  const jsonStart = cleaned.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = asObj(JSON.parse(cleaned.slice(jsonStart)))
      const errObj = asObj(parsed?.['error']) ?? parsed
      if (errObj) {
        const code = str(errObj['code']).trim()
        const message = str(errObj['message']).trim()
        if (code || message) return { code: code || undefined, message: message || undefined }
      }
    } catch {
      /* not a JSON payload */
    }
  }
  const quoted = /^Muse:\s*"([^"]+)"\s*$/.exec(cleaned)
  if (quoted?.[1]) return { message: quoted[1] }
  if (/^Muse:\s*/.test(cleaned)) {
    const message = cleaned.replace(/^Muse:\s*/, '').trim()
    if (message) return { message }
  }
  return undefined
}

export function describePeerActionError(err: unknown, context: PeerErrorContext = 'action'): string | undefined {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '')
  const cleaned = stripIpcErrorPrefix(raw)
  if (!cleaned && (err as { status?: unknown } | null)?.status === undefined) return undefined
  if (isTrustPresetAclError(err)) {
    if (context === 'trust' || /\bpeers\.update\b/i.test(cleaned)) {
      return desktopCopy(
        'Muse 拒绝了修改信任级别请求（HTTP 403）：当前账号或客户端未获此接口权限，请前往 Muse 网页端调整或检查权限',
        "Muse denied changing the trust level (HTTP 403): this account or client isn't permitted to use that endpoint. Adjust it in Muse web or check permissions."
      )
    }
    return desktopCopy(
      'Muse 拒绝了该可信网络操作（HTTP 403）：当前账号或客户端未获此接口权限，请前往 Muse 网页端检查权限',
      "Muse denied this Trusted Network action (HTTP 403): this account or client isn't permitted to use that endpoint. Check permissions in Muse web."
    )
  }

  const statusMatch = /\bHTTP\s*(\d{3})\b|\(\s*(\d{3})\s*\)/i.exec(cleaned)
  const status =
    (err as { status?: unknown } | null)?.status ??
    (statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : undefined)
  const payload = extractMuseErrorPayload(cleaned)
  const isAuthError =
    status === 401 ||
    /\b(?:unauthorized|unauthenticated|signed_out)\b/i.test(payload?.code ?? '') ||
    /not signed in|sign in to .* first|session (?:token )?expired|token expired|login required|authentication required/i.test(
      payload?.message ?? (!payload ? cleaned : '')
    )
  if (isAuthError) {
    const suffix = status === 401 ? desktopCopy('（HTTP 401）', ' (HTTP 401)') : ''
    return desktopCopy('Muse 登录状态已失效{0}，请重新登录后重试', 'Muse session expired{0}. Sign in again and retry.', [suffix])
  }

  const detail = payload?.message || payload?.code
  if (detail) {
    const singleLine = detail.replace(/\s+/g, ' ').trim()
    if (singleLine) return singleLine.length > 140 ? `${singleLine.slice(0, 140)}…` : singleLine
  }

  const fallback = cleanSidebarError(cleaned)
  if (fallback) return fallback
  if (context === 'refresh') return undefined
  const singleLine = cleaned.replace(/\s+/g, ' ').trim()
  return singleLine ? (singleLine.length > 140 ? `${singleLine.slice(0, 140)}…` : singleLine) : undefined
}

export function trustChangeUnavailableHint(): string {
  return desktopCopy(
    '当前账号或该联系人未开放修改信任级别权限，请在 Muse 网页端检查可信网络设置',
    "Changing trust level isn't permitted for this account or contact. Check Trusted Network settings in Muse web."
  )
}

export function trustPresetLabel(preset: string): string {
  switch (preset) {
    case 'restricted':
      return desktopCopy('受限', 'Restricted')
    case 'collaborator':
      return desktopCopy('协作者', 'Collaborator')
    case 'trusted':
      return desktopCopy('可信', 'Trusted')
    default:
      return preset
  }
}
