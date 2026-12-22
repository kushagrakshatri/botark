import type {
  DsBotSecretDelivery,
  DsBotSecretMetadataView,
  DsBotSecretRequestKind,
  DsBotSecretRequestStatus,
  DsBotSecretRequestView,
  DsBotSecretsView,
  DsBotSecretWriteResponse
} from '@shared/ipc'

export const DS_BOT_SECRET_MIN_VALUE = 4
export const DS_BOT_SECRET_MAX_VALUE = 16_384
export const DS_BOT_MAX_OP_REF_LENGTH = 512

const OP_REF_RE = /^op:\/\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+(?:\/[A-Za-z0-9._:@+-]+)?$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseScope(value: unknown): 'all' | string[] | undefined {
  if (value === 'all') return 'all'
  if (Array.isArray(value)) return [...new Set(value.filter((id): id is string => typeof id === 'string' && id !== ''))]
  return undefined
}

export function emptyDsBotSecretsView(accountId: string, supported = false): DsBotSecretsView {
  return {
    accountId,
    supported,
    readOnly: false,
    locked: false,
    secretShellMode: 'env',
    requests: [],
    secrets: [],
    updatedAtMs: Date.now()
  }
}

/** Picks only whitelisted metadata fields; never copies `value` or unknown keys. */
export function sanitizeDsBotSecretMetadata(raw: unknown): DsBotSecretMetadataView | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const name = nonEmptyStr(rec['name'])
  if (!name) return null
  const out: DsBotSecretMetadataView = {
    name,
    scope: parseScope(rec['scope']) ?? 'all'
  }
  const purpose = str(rec['purpose'])
  if (purpose) out.purpose = purpose
  if (rec['kind'] === 'external') out.kind = 'external'
  const providerId = str(rec['providerId'])
  if (providerId) out.providerId = providerId
  const reference = str(rec['reference'])
  if (reference) out.reference = reference
  const externalStatus = rec['externalStatus']
  if (externalStatus === 'pending' || externalStatus === 'ready' || externalStatus === 'error') {
    out.externalStatus = externalStatus
  }
  const externalError = str(rec['externalError'])
  if (externalError) out.externalError = externalError.slice(0, 200)
  const createdAt = finiteNumber(rec['createdAt'])
  if (createdAt !== undefined) out.createdAt = createdAt
  const updatedAt = finiteNumber(rec['updatedAt'])
  if (updatedAt !== undefined) out.updatedAt = updatedAt
  const lastUsedAt = finiteNumber(rec['lastUsedAt'])
  if (lastUsedAt !== undefined) out.lastUsedAt = lastUsedAt
  return out
}

function sanitizeSecretRequest(
  accountId: string,
  botId: string,
  botName: string,
  roomNameById: ReadonlyMap<string, string>,
  raw: unknown,
  now: number
): DsBotSecretRequestView | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = nonEmptyStr(rec['id'])
  const name = nonEmptyStr(rec['name'])
  if (!id || !name) return null
  const rawDelivery = rec['delivery']
  const delivery: DsBotSecretDelivery =
    rawDelivery === 'ref' || rawDelivery === 'file' ? rawDelivery : 'vault'
  const kind: DsBotSecretRequestKind = rec['kind'] === 'allow' ? 'allow' : 'fill'
  const expiresAt = finiteNumber(rec['expiresAt'])
  const rawStatus = rec['status']
  let status: DsBotSecretRequestStatus = 'pending'
  if (rawStatus === 'saved' || rawStatus === 'allowed' || rawStatus === 'canceled' || rawStatus === 'expired') {
    status = rawStatus
  } else if (expiresAt !== undefined && expiresAt > 0 && expiresAt <= now) {
    status = 'expired'
  }

  const out: DsBotSecretRequestView = {
    id,
    accountId,
    botId,
    agentId: `bot:${botId}`,
    botName,
    name,
    kind,
    delivery,
    status
  }
  const callId = str(rec['callId'])
  if (callId) out.callId = callId
  const rootCallId = str(rec['rootCallId'])
  if (rootCallId) out.rootCallId = rootCallId
  const sessionId = str(rec['sessionId'])
  if (sessionId) out.sessionId = sessionId
  const roomId = str(rec['roomId'])
  if (roomId) {
    out.roomId = roomId
    const roomName = roomNameById.get(roomId)
    if (roomName) out.roomName = roomName
  }
  const purpose = str(rec['purpose'])
  if (purpose) out.purpose = purpose
  const scope = parseScope(rec['scope'])
  if (scope !== undefined) out.scope = scope
  const askedAt = finiteNumber(rec['askedAt'])
  if (askedAt !== undefined) out.askedAt = askedAt
  const settledAt = finiteNumber(rec['settledAt'])
  if (settledAt !== undefined) out.settledAt = settledAt
  if (expiresAt !== undefined) out.expiresAt = expiresAt
  return out
}

export function mapDsBotSecretsState(
  accountId: string,
  state: Record<string, unknown>,
  now = Date.now()
): DsBotSecretsView {
  const botNameById = new Map<string, string>()
  for (const raw of Array.isArray(state['bots']) ? state['bots'] : []) {
    const rec = asRecord(raw)
    if (!rec) continue
    const id = str(rec['id'])
    if (!id || rec['hidden'] === true) continue
    botNameById.set(id, nonEmptyStr(rec['name']) ?? id)
  }
  const roomNameById = new Map<string, string>()
  for (const raw of Array.isArray(state['rooms']) ? state['rooms'] : []) {
    const rec = asRecord(raw)
    if (!rec) continue
    const id = str(rec['id'])
    if (!id || rec['hidden'] === true) continue
    roomNameById.set(id, nonEmptyStr(rec['name']) ?? id)
  }

  const secrets: DsBotSecretMetadataView[] = []
  for (const raw of Array.isArray(state['secrets']) ? state['secrets'] : []) {
    const meta = sanitizeDsBotSecretMetadata(raw)
    if (meta) secrets.push(meta)
  }

  const requests: DsBotSecretRequestView[] = []
  const rawRequests = asRecord(state['secretRequests']) ?? {}
  for (const [botId, list] of Object.entries(rawRequests)) {
    const botName = botNameById.get(botId)
    if (!botName || !Array.isArray(list)) continue
    for (const raw of list) {
      const mapped = sanitizeSecretRequest(accountId, botId, botName, roomNameById, raw, now)
      if (mapped) requests.push(mapped)
    }
  }

  const prefs = asRecord(state['prefs'])
  const store = asRecord(state['secretStore'])
  const rawReadOnly = state['readOnly']
  const readOnly = rawReadOnly === true || (typeof rawReadOnly === 'string' && rawReadOnly.trim() !== '')

  const view: DsBotSecretsView = {
    accountId,
    supported: true,
    readOnly,
    locked: store?.['locked'] === true,
    secretShellMode: prefs?.['secretShellMode'] === 'file' ? 'file' : 'env',
    requests,
    secrets,
    updatedAtMs: now
  }
  const lockReason = str(store?.['reason'])
  if (lockReason) view.lockReason = lockReason
  return view
}

export function validateDsBotSecretValue(
  raw: unknown
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, message: 'Type the key first' }
  }
  if (raw.includes('\0')) {
    return { ok: false, message: 'A key cannot contain null bytes' }
  }
  if (raw.trim().length < DS_BOT_SECRET_MIN_VALUE) {
    return { ok: false, message: `A key must have at least ${DS_BOT_SECRET_MIN_VALUE} characters` }
  }
  if (raw.length > DS_BOT_SECRET_MAX_VALUE) {
    return { ok: false, message: `A key can have at most ${DS_BOT_SECRET_MAX_VALUE} characters` }
  }
  return { ok: true, value: raw }
}

export function validateDsBotSecretReference(
  raw: unknown
): { ok: true; reference: string } | { ok: false; message: string } {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (
    !trimmed ||
    trimmed.length > DS_BOT_MAX_OP_REF_LENGTH ||
    !OP_REF_RE.test(trimmed) ||
    trimmed.slice(5).split('/').some((seg) => seg === '.' || seg === '..')
  ) {
    return { ok: false, message: 'Enter a valid 1Password reference like op://vault/item/field' }
  }
  return { ok: true, reference: trimmed }
}

export function toWellFormedSafe(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

function addEncodedVariants(needles: Set<string>, rawCandidate: string): void {
  const candidate = toWellFormedSafe(rawCandidate)
  if (candidate.length < 3) return
  needles.add(candidate)
  needles.add(candidate.replace(/\n/g, '\r\n'))
  needles.add(candidate.replace(/\s*\r?\n\s*/g, ' '))
  needles.add(JSON.stringify(candidate).slice(1, -1))
  needles.add(JSON.stringify(JSON.stringify(candidate).slice(1, -1)).slice(1, -1))
  const b64 = Buffer.from(candidate, 'utf8').toString('base64')
  needles.add(b64)
  needles.add(b64.replace(/=+$/, ''))
  needles.add(Buffer.from(candidate, 'utf8').toString('base64url'))
  try {
    needles.add(encodeURIComponent(candidate))
    needles.add(encodeURI(candidate))
    needles.add(new URLSearchParams({ s: candidate }).toString().slice(2))
  } catch {
    /* never throw on malformed Unicode */
  }
}

/**
 * Scans `text` for partial reflections of `secret` using a fixed-size rolling hash window.
 * Never materializes substrings of the secret: O(|secret|) hash entries and O(|secret| + |text|) time.
 */
function redactPartialSecretReflections(text: string, secret: string): string {
  if (secret.length < 8 || text.length < 8) return text
  const windowLen = Math.min(12, secret.length)
  const BASE = 131
  let basePow = 1
  for (let i = 1; i < windowLen; i += 1) basePow = Math.imul(basePow, BASE)

  const hashes = new Set<number>()
  let secretHash = 0
  for (let i = 0; i < windowLen; i += 1) secretHash = Math.imul(secretHash, BASE) + secret.charCodeAt(i)
  hashes.add(secretHash)
  for (let i = windowLen; i < secret.length; i += 1) {
    secretHash =
      Math.imul(secretHash - Math.imul(secret.charCodeAt(i - windowLen), basePow), BASE) +
      secret.charCodeAt(i)
    hashes.add(secretHash)
  }

  if (text.length < windowLen) return text
  let out = ''
  let copiedUpTo = 0
  let textHash = 0
  for (let i = 0; i < windowLen; i += 1) textHash = Math.imul(textHash, BASE) + text.charCodeAt(i)

  let pos = 0
  let hashReady = true
  while (pos + windowLen <= text.length) {
    if (!hashReady) {
      textHash = 0
      for (let k = pos; k < pos + windowLen; k += 1) textHash = Math.imul(textHash, BASE) + text.charCodeAt(k)
      hashReady = true
    } else if (pos > 0) {
      textHash =
        Math.imul(textHash - Math.imul(text.charCodeAt(pos - 1), basePow), BASE) +
        text.charCodeAt(pos + windowLen - 1)
    }
    if (hashes.has(textHash)) {
      const candidate = text.slice(pos, pos + windowLen)
      const secretIdx = secret.indexOf(candidate)
      if (secretIdx >= 0) {
        let start = pos
        let sLeft = secretIdx
        while (start > copiedUpTo && sLeft > 0 && text.charCodeAt(start - 1) === secret.charCodeAt(sLeft - 1)) {
          start -= 1
          sLeft -= 1
        }
        let end = pos + windowLen
        let sRight = secretIdx + windowLen
        while (end < text.length && sRight < secret.length && text.charCodeAt(end) === secret.charCodeAt(sRight)) {
          end += 1
          sRight += 1
        }
        out += `${text.slice(copiedUpTo, start)}[secret]`
        copiedUpTo = end
        pos = end
        hashReady = false
        continue
      }
    }
    pos += 1
  }
  return copiedUpTo === 0 ? text : out + text.slice(copiedUpTo)
}

/** Replaces every variant of a submitted secret so upstream errors cannot echo it back. */
export function redactDsBotSecretText(text: string, secrets: readonly (string | undefined)[]): string {
  const needles = new Set<string>()
  const partialSources: string[] = []
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < 3) continue
    const lf = raw.replace(/\r\n?/g, '\n')
    const trimmed = lf.trim()
    const withoutTrailing = lf.replace(/\n+$/, '')
    for (const candidate of [raw, lf, trimmed, withoutTrailing]) {
      if (candidate.length < 3) continue
      addEncodedVariants(needles, candidate)
    }
    const cleanTrimmed = toWellFormedSafe(trimmed)
    if (cleanTrimmed.length >= 8) partialSources.push(cleanTrimmed)
  }
  const ordered = [...needles].filter(Boolean).sort((a, b) => b.length - a.length)
  let out = toWellFormedSafe(text).slice(0, 4_096)
  for (const needle of ordered) {
    if (out.includes(needle)) out = out.split(needle).join('[secret]')
  }
  for (const secret of partialSources) {
    out = redactPartialSecretReflections(out, secret)
  }
  return out
}

const GENERIC_SECRET_WRITE_ERROR = 'DS Bot could not complete the secret request.'

export function mapDsBotSecretWriteError(
  error: unknown,
  secrets: readonly (string | undefined)[] = []
): Extract<DsBotSecretWriteResponse, { ok: false }> {
  const rec = asRecord(error)
  const rawMessage = error instanceof Error ? error.message : str(rec?.['message']) ?? String(error ?? 'Secret request failed')
  const message = redactDsBotSecretText(rawMessage, secrets).slice(0, 300)
  const status = finiteNumber(rec?.['status'])
  const rawCode = str(rec?.['code']) ?? ''
  if (rawCode === 'mcp_mode_readonly' || rawCode === 'unsupported') {
    return { ok: false, code: 'unsupported', message: 'Secret cards require a DSH Web or encrypted relay connection' }
  }
  if (status === 401 || status === 403 || rawCode === 'not_configured' || rawCode === 'incomplete_relay') {
    const safe = message.includes('[secret]') ? message : 'DS Bot authorization failed. Reconnect the account and try again.'
    return { ok: false, code: 'unavailable', message: safe }
  }
  if (/already answered|already_settled|already resolved/i.test(message)) {
    return { ok: false, code: 'already_settled', message: 'This request was already answered' }
  }
  if (/request is gone|unknown.*request/i.test(message)) {
    return { ok: false, code: 'unknown_request', message: 'This request is gone' }
  }
  if (/expired|timed.?out/i.test(message)) {
    return { ok: false, code: 'expired', message: 'This request has expired' }
  }
  if (/locked/i.test(message)) {
    return { ok: false, code: 'locked', message: 'The secrets store is locked. Unlock it in DS Bot Settings → Secrets first.' }
  }
  if (rawCode === 'bot/read-only' || /read-only|readonly|write lock/i.test(rawMessage)) {
    return {
      ok: false,
      code: 'unavailable',
      message: 'DS Bot is currently read-only in this window. Answer the card in the DS Bot native client.'
    }
  }
  if (/at least (\d+) characters/i.test(message)) {
    const count = /at least (\d+) characters/i.exec(message)?.[1] ?? String(DS_BOT_SECRET_MIN_VALUE)
    return { ok: false, code: 'invalid_value', message: `A key must have at least ${count} characters` }
  }
  if (/at most (\d+) characters/i.test(message)) {
    const count = /at most (\d+) characters/i.exec(message)?.[1] ?? String(DS_BOT_SECRET_MAX_VALUE)
    return { ok: false, code: 'invalid_value', message: `A key can have at most ${count} characters` }
  }
  if (/null bytes/i.test(message)) {
    return { ok: false, code: 'invalid_value', message: 'A key cannot contain null bytes' }
  }
  if (/Type the key/i.test(message)) {
    return { ok: false, code: 'invalid_value', message: 'Type the key first' }
  }
  if (/valid 1Password|op:\/\//i.test(message)) {
    return { ok: false, code: 'invalid_value', message: 'Enter a valid 1Password reference like op://vault/item/field' }
  }
  // Never reflect arbitrary host error text on secret writes; only redacted messages are returned.
  return {
    ok: false,
    code: 'failed',
    message: message.includes('[secret]') ? message : GENERIC_SECRET_WRITE_ERROR
  }
}
