import { createDecipheriv, createHmac, hkdfSync, pbkdf2, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { BitwardenConnectionView } from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { domainFromLoginUrl } from './domainPolicy'
import { CredentialVaultError } from './errors'
import {
  defaultKeychainAdapter,
  zeroizeEntries,
  type DecryptedCredentialEntry,
  type KeychainSecretAdapter
} from './localVaultProvider'

export const BITWARDEN_CONFIG_FILE = 'botark-credential-bitwarden.json'
export const BITWARDEN_CLIENT_SECRET_KEY = 'internal.credentials.bitwarden.client-secret'
const BITWARDEN_REQUEST_TIMEOUT_MS = 15_000
const MAX_SYNC_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_CIPHERS = 2_000

interface StoredBitwardenConfig {
  version: 1
  serverUrl: string
  email: string
  clientId: string
  lastSyncedAtMs?: number
}

export interface BitwardenUnlockResult {
  entries: DecryptedCredentialEntry[]
  skippedCount: number
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function asString(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

function pickString(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(rec[key])
    if (value) return value
  }
  return undefined
}

function pickNumber(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

export function normalizeBitwardenServerUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1024) {
    throw new CredentialVaultError('invalid_url', 'Enter your Bitwarden or Vaultwarden HTTPS server URL.')
  }
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new CredentialVaultError('invalid_url', 'Enter a valid Bitwarden or Vaultwarden server URL.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CredentialVaultError('invalid_url', 'Server URL must not contain credentials, query parameters, or fragments.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const isLoopback = host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new CredentialVaultError('invalid_url', 'Bitwarden / Vaultwarden server URL must use HTTPS.')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '/' ? '' : path}`
}

function pbkdf2Async(password: Buffer, salt: Buffer, iterations: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, iterations, 32, 'sha256', (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

/**
 * Decrypts a Bitwarden `2.<iv>|<ct>|<mac>` (AES-256-CBC + HMAC-SHA256) CipherString.
 * Verifies the HMAC in constant time BEFORE attempting decryption.
 */
export function decryptBitwardenCipherString(raw: unknown, encKey: Buffer, macKey: Buffer): Buffer {
  if (typeof raw !== 'string' || !raw.startsWith('2.')) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Unsupported or unauthenticated Bitwarden cipher format.')
  }
  const parts = raw.slice(2).split('|')
  if (parts.length !== 3) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Malformed Bitwarden cipher string.')
  }
  const iv = Buffer.from(parts[0]!, 'base64')
  const ciphertext = Buffer.from(parts[1]!, 'base64')
  const suppliedMac = Buffer.from(parts[2]!, 'base64')
  if (iv.length !== 16 || suppliedMac.length !== 32 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Malformed Bitwarden cipher payload.')
  }
  const expectedMac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest()
  if (!timingSafeEqual(suppliedMac, expectedMac)) {
    throw new CredentialVaultError('invalid_master_password', 'Cipher authentication failed.')
  }
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function decryptUtf8(raw: unknown, encKey: Buffer, macKey: Buffer): string {
  if (raw === undefined || raw === null || raw === '') return ''
  const plain = decryptBitwardenCipherString(raw, encKey, macKey)
  try {
    return plain.toString('utf8')
  } finally {
    plain.fill(0)
  }
}

function deriveUserKeys(masterKey: Buffer): { encKey: Buffer; macKey: Buffer } {
  return {
    encKey: Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'enc', 32)),
    macKey: Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'mac', 32))
  }
}

export function defaultBitwardenConfigPath(): string {
  return join(app.getPath('userData'), BITWARDEN_CONFIG_FILE)
}

function isStoredConfig(raw: unknown): raw is StoredBitwardenConfig {
  return (
    isRecord(raw) &&
    raw['version'] === 1 &&
    typeof raw['serverUrl'] === 'string' &&
    typeof raw['email'] === 'string' &&
    typeof raw['clientId'] === 'string'
  )
}

export class BitwardenVaultProvider {
  private readonly filePath: string
  private readonly keychain: KeychainSecretAdapter
  private readonly fetchImpl: typeof fetch

  constructor(opts: {
    filePath?: string
    keychain?: KeychainSecretAdapter
    fetchImpl?: typeof fetch
  } = {}) {
    this.filePath = opts.filePath ?? defaultBitwardenConfigPath()
    this.keychain = opts.keychain ?? defaultKeychainAdapter
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private readConfig(): StoredBitwardenConfig | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readJsonFile<unknown>(this.filePath, null, (v) => v === null || isRecord(v))
    return isStoredConfig(raw) ? raw : undefined
  }

  private writeConfig(cfg: StoredBitwardenConfig): void {
    writeJsonAtomic(this.filePath, cfg, 0o600)
  }

  getConnectionView(hasClientSecret: boolean): BitwardenConnectionView {
    const cfg = this.readConfig()
    if (!cfg) {
      return { configured: false, serverUrl: 'https://vault.bitwarden.com', email: '' }
    }
    const suffix = cfg.clientId.length > 6 ? cfg.clientId.slice(-6) : ''
    return {
      configured: hasClientSecret,
      serverUrl: cfg.serverUrl,
      email: cfg.email,
      ...(suffix ? { clientIdMasked: `…${suffix}` } : {}),
      ...(cfg.lastSyncedAtMs !== undefined ? { lastSyncedAtMs: cfg.lastSyncedAtMs } : {})
    }
  }

  async configure(input: {
    serverUrl: string
    email: string
    clientId: string
    clientSecret: string
  }): Promise<void> {
    const serverUrl = normalizeBitwardenServerUrl(input.serverUrl)
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
    const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : ''
    if (!email || email.length > 320 || !email.includes('@')) {
      throw new CredentialVaultError('invalid_request', 'Enter the email address for your Bitwarden account.')
    }
    if (!clientId || clientId.length > 160 || !clientSecret || clientSecret.length > 256) {
      throw new CredentialVaultError('invalid_request', 'Personal API key client_id and client_secret are required.')
    }
    const previous = this.readConfig()
    await this.keychain.set(BITWARDEN_CLIENT_SECRET_KEY, clientSecret)
    this.writeConfig({
      version: 1,
      serverUrl,
      email,
      clientId,
      ...(previous?.serverUrl === serverUrl && previous.email === email && previous.clientId === clientId && previous.lastSyncedAtMs
        ? { lastSyncedAtMs: previous.lastSyncedAtMs }
        : {})
    })
  }

  async hasClientSecret(): Promise<boolean> {
    return Boolean(await this.keychain.get(BITWARDEN_CLIENT_SECRET_KEY))
  }

  async clear(): Promise<void> {
    await this.keychain.delete(BITWARDEN_CLIENT_SECRET_KEY).catch(() => undefined)
    this.writeConfig({
      version: 1,
      serverUrl: 'https://vault.bitwarden.com',
      email: '',
      clientId: ''
    })
  }

  private async requestJson(url: string, init: RequestInit): Promise<unknown> {
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(BITWARDEN_REQUEST_TIMEOUT_MS)
      })
    } catch {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Could not reach the Bitwarden / Vaultwarden server.')
    }
    const lengthHeader = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_SYNC_RESPONSE_BYTES) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Vault sync response is too large.')
    }
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_SYNC_RESPONSE_BYTES) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Vault sync response is too large.')
    }
    if (!response.ok) {
      throw new CredentialVaultError(
        init.method === 'POST' ? 'bitwarden_auth_failed' : 'bitwarden_sync_failed',
        response.status === 400 || response.status === 401 || response.status === 403
          ? 'Bitwarden rejected the API credentials or session.'
          : `Bitwarden server returned HTTP ${response.status}.`
      )
    }
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden server returned invalid JSON.')
    }
  }

  async unlockAndSync(masterPassword: string): Promise<BitwardenUnlockResult> {
    const cfg = this.readConfig()
    if (!cfg?.clientId || !cfg.email) {
      throw new CredentialVaultError('bitwarden_not_configured', 'Connect a Bitwarden or Vaultwarden account first.')
    }
    if (typeof masterPassword !== 'string' || !masterPassword) {
      throw new CredentialVaultError('invalid_master_password', 'Bitwarden master password is required.')
    }
    const clientSecret = await this.keychain.get(BITWARDEN_CLIENT_SECRET_KEY)
    if (!clientSecret) {
      throw new CredentialVaultError('bitwarden_not_configured', 'Saved Bitwarden API secret is unavailable.')
    }

    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'api',
      client_id: cfg.clientId,
      client_secret: clientSecret,
      device_identifier: randomUUID(),
      device_type: process.platform === 'darwin' ? '8' : process.platform === 'win32' ? '7' : '9',
      device_name: 'BotArk'
    })
    const tokenRaw = await this.requestJson(`${cfg.serverUrl}/identity/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString()
    })
    if (!isRecord(tokenRaw)) {
      throw new CredentialVaultError('bitwarden_auth_failed', 'Unexpected Bitwarden token response.')
    }
    const accessToken = pickString(tokenRaw, 'access_token', 'accessToken')
    if (!accessToken) {
      throw new CredentialVaultError('bitwarden_auth_failed', 'Bitwarden did not return an access token.')
    }

    let syncRaw: unknown
    try {
      syncRaw = await this.requestJson(`${cfg.serverUrl}/api/sync`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
      })
    } finally {
      form.set('client_secret', '0')
    }
    if (!isRecord(syncRaw)) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Unexpected Bitwarden sync response.')
    }
    const profileRaw = syncRaw['profile'] ?? syncRaw['Profile']
    if (!isRecord(profileRaw)) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden profile is missing from sync response.')
    }
    const kdfType = pickNumber(profileRaw, 'kdfType', 'kdf', 'Kdf', 'KdfType') ?? 0
    if (kdfType !== 0) {
      throw new CredentialVaultError(
        'argon2id_unsupported',
        'Phase 1 supports Bitwarden accounts using PBKDF2-SHA256. Argon2id KDF accounts will be supported in Phase 2.'
      )
    }
    const iterations = Math.floor(pickNumber(profileRaw, 'kdfIterations', 'KdfIterations') ?? 600_000)
    if (iterations < 5_000 || iterations > 10_000_000) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden KDF iteration count is out of range.')
    }
    const encryptedUserKey = pickString(profileRaw, 'key', 'Key')
    const profileEmail = (pickString(profileRaw, 'email', 'Email') ?? cfg.email).trim().toLowerCase()
    if (!encryptedUserKey) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden profile key is missing.')
    }

    const passwordBuf = Buffer.from(masterPassword, 'utf8')
    let masterKey: Buffer | undefined
    let stretchedEnc: Buffer | undefined
    let stretchedMac: Buffer | undefined
    let userKey: Buffer | undefined
    try {
      masterKey = await pbkdf2Async(passwordBuf, Buffer.from(profileEmail, 'utf8'), iterations)
      const stretched = deriveUserKeys(masterKey)
      stretchedEnc = stretched.encKey
      stretchedMac = stretched.macKey
      masterKey.fill(0)
      masterKey = undefined

      try {
        userKey = decryptBitwardenCipherString(encryptedUserKey, stretchedEnc, stretchedMac)
      } catch {
        throw new CredentialVaultError('invalid_master_password', 'Incorrect Bitwarden master password.')
      }
      if (userKey.length !== 64) {
        throw new CredentialVaultError('bitwarden_sync_failed', 'Unsupported Bitwarden symmetric key length.')
      }
    } finally {
      passwordBuf.fill(0)
      masterKey?.fill(0)
      stretchedEnc?.fill(0)
      stretchedMac?.fill(0)
    }

    const entries: DecryptedCredentialEntry[] = []
    let skippedCount = 0
    try {
      const userEnc = userKey.subarray(0, 32)
      const userMac = userKey.subarray(32, 64)
      const ciphersRaw = syncRaw['ciphers'] ?? syncRaw['Ciphers']
      const ciphers = Array.isArray(ciphersRaw) ? ciphersRaw.slice(0, MAX_CIPHERS) : []
      for (const rawCipher of ciphers) {
        if (!isRecord(rawCipher)) continue
        const type = pickNumber(rawCipher, 'type', 'Type')
        const id = pickString(rawCipher, 'id', 'Id')
        const orgId = pickString(rawCipher, 'organizationId', 'OrganizationId')
        const deleted = pickString(rawCipher, 'deletedDate', 'DeletedDate')
        if (type !== 1 || !id || orgId || deleted) continue
        try {
          const name = decryptUtf8(rawCipher['name'] ?? rawCipher['Name'], userEnc, userMac).slice(0, 160)
          const loginRaw = rawCipher['login'] ?? rawCipher['Login']
          const login = isRecord(loginRaw) ? loginRaw : {}
          const username = decryptUtf8(login['username'] ?? login['Username'], userEnc, userMac).slice(0, 320)
          const passwordBufOut = decryptBitwardenCipherString(login['password'] ?? login['Password'], userEnc, userMac)
          const totpRaw = login['totp'] ?? login['Totp']
          const totp = totpRaw ? decryptBitwardenCipherString(totpRaw, userEnc, userMac) : undefined

          const urisRaw = login['uris'] ?? login['Uris']
          const domains: string[] = []
          let loginUrl: string | undefined
          if (Array.isArray(urisRaw)) {
            for (const rawUri of urisRaw.slice(0, 16)) {
              if (!isRecord(rawUri)) continue
              const decryptedUri = decryptUtf8(rawUri['uri'] ?? rawUri['Uri'], userEnc, userMac).trim()
              const domain = domainFromLoginUrl(decryptedUri)
              if (!domain) continue
              if (!domains.includes(domain)) domains.push(domain)
              if (!loginUrl && /^https?:\/\//i.test(decryptedUri)) loginUrl = decryptedUri.slice(0, 2048)
            }
          }
          entries.push({
            id: `bitwarden:${id}`,
            provider: 'bitwarden',
            name: name || domains[0] || 'Bitwarden Login',
            username,
            domains,
            matchMode: 'exact',
            ...(loginUrl ? { loginUrl } : {}),
            hasTotp: Boolean(totp),
            scope: { botIds: [], accountIds: [], roomIds: [] },
            password: passwordBufOut,
            ...(totp ? { totp } : {}),
            readOnly: true,
            updatedAtMs: Date.now()
          })
        } catch {
          skippedCount += 1
        }
      }
      this.writeConfig({ ...cfg, lastSyncedAtMs: Date.now() })
      return { entries, skippedCount }
    } catch (error) {
      zeroizeEntries(entries)
      throw error
    } finally {
      userKey.fill(0)
    }
  }
}
