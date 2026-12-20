import { createCipheriv, createHmac, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BitwardenVaultProvider } from './bitwardenProvider'
import type { KeychainSecretAdapter } from './localVaultProvider'

const EMAIL = 'Alice@Example.com'
const MASTER_PASSWORD = 'bitwarden-master-passphrase'
const ITERATIONS = 5_000

function encryptCipherString(plaintext: Buffer, encKey: Buffer, macKey: Buffer): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', encKey, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const mac = createHmac('sha256', macKey).update(Buffer.concat([iv, ct])).digest()
  return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`
}

function buildFixture(opts: { kdfType?: number; tamperCipherMac?: boolean } = {}) {
  const masterKey = pbkdf2Sync(MASTER_PASSWORD, EMAIL.toLowerCase(), ITERATIONS, 32, 'sha256')
  const stretchedEnc = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'enc', 32))
  const stretchedMac = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'mac', 32))
  const userKey = randomBytes(64)
  const userEnc = userKey.subarray(0, 32)
  const userMac = userKey.subarray(32, 64)
  const encStr = (value: string) => encryptCipherString(Buffer.from(value, 'utf8'), userEnc, userMac)

  let passwordCipher = encStr('BW-Secret-Pass!234')
  if (opts.tamperCipherMac) {
    passwordCipher = `${passwordCipher.slice(0, -4)}AAAA`
  }

  return {
    profile: {
      email: EMAIL.toLowerCase(),
      kdfType: opts.kdfType ?? 0,
      kdfIterations: ITERATIONS,
      key: encryptCipherString(userKey, stretchedEnc, stretchedMac)
    },
    ciphers: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        type: 1,
        name: encStr('Acme Login'),
        login: {
          username: encStr('alice@example.com'),
          password: passwordCipher,
          uris: [{ uri: encStr('https://login.example.com/auth') }]
        }
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        type: 2,
        name: encStr('Secure Note')
      }
    ]
  }
}

describe('BitwardenVaultProvider', () => {
  let dir: string
  let server: Server | undefined
  let serverUrl = ''
  let lastTokenBody = ''
  let syncResponse: Record<string, unknown> = {}
  let failAuth = false
  const secrets = new Map<string, string>()

  const keychain: KeychainSecretAdapter = {
    isAvailable: async () => true,
    get: async (key) => secrets.get(key) ?? null,
    set: async (key, value) => { secrets.set(key, value) },
    delete: async (key) => { secrets.delete(key) }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-bw-vault-'))
    secrets.clear()
    lastTokenBody = ''
    failAuth = false
    syncResponse = buildFixture()
    server = createServer((req, res) => {
      if (req.url === '/identity/connect/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
        req.on('end', () => {
          lastTokenBody = body
          if (failAuth) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'bw-access-token-e2e', token_type: 'Bearer', expires_in: 3600 }))
        })
        return
      }
      if (req.url === '/api/sync' && req.method === 'GET') {
        if (req.headers.authorization !== 'Bearer bw-access-token-e2e') {
          res.writeHead(401).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(syncResponse))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No server port')
    serverUrl = `http://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  function makeProvider(): BitwardenVaultProvider {
    return new BitwardenVaultProvider({
      filePath: join(dir, 'botark-credential-bitwarden.json'),
      keychain
    })
  }

  it('authenticates via client credentials, decrypts PBKDF2/HKDF/AES-CBC-HMAC ciphers, and stores no plaintext secrets on disk', async () => {
    const provider = makeProvider()
    await provider.configure({
      serverUrl: `${serverUrl}/`,
      email: EMAIL,
      clientId: 'user.12345678-1234-1234-1234-123456789abc',
      clientSecret: 'bw-client-secret-value'
    })
    const { entries, skippedCount } = await provider.unlockAndSync(MASTER_PASSWORD)
    expect(lastTokenBody).toContain('grant_type=client_credentials')
    expect(lastTokenBody).toContain('scope=api')
    expect(lastTokenBody).toContain(encodeURIComponent('user.12345678-1234-1234-1234-123456789abc'))
    expect(entries).toHaveLength(1)
    expect(skippedCount).toBe(0)
    expect(entries[0]).toMatchObject({
      id: 'bitwarden:11111111-1111-4111-8111-111111111111',
      provider: 'bitwarden',
      name: 'Acme Login',
      username: 'alice@example.com',
      domains: ['login.example.com'],
      readOnly: true
    })
    expect(entries[0]!.password.toString('utf8')).toBe('BW-Secret-Pass!234')

    const diskRaw = readFileSync(join(dir, 'botark-credential-bitwarden.json'), 'utf8')
    expect(diskRaw).not.toContain('bw-client-secret-value')
    expect(diskRaw).not.toContain('BW-Secret-Pass!234')
    expect(diskRaw).not.toContain(MASTER_PASSWORD)
  })

  it('rejects a wrong master password via HMAC verification before decryption', async () => {
    const provider = makeProvider()
    await provider.configure({
      serverUrl,
      email: EMAIL,
      clientId: 'user.1234',
      clientSecret: 'secret'
    })
    await expect(provider.unlockAndSync('wrong-master-password')).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
  })

  it('fails closed with argon2id_unsupported for Argon2id accounts in Phase 1', async () => {
    syncResponse = buildFixture({ kdfType: 1 })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    await expect(provider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
      code: 'argon2id_unsupported'
    })
  })

  it('skips ciphers with invalid MACs instead of returning tampered plaintext', async () => {
    syncResponse = buildFixture({ tamperCipherMac: true })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    const { entries, skippedCount } = await provider.unlockAndSync(MASTER_PASSWORD)
    expect(entries).toEqual([])
    expect(skippedCount).toBe(1)
  })

  it('rejects non-HTTPS remote server URLs and surfaces authentication failures cleanly', async () => {
    const provider = makeProvider()
    await expect(
      provider.configure({ serverUrl: 'http://vault.example.com', email: EMAIL, clientId: 'u', clientSecret: 's' })
    ).rejects.toMatchObject({ code: 'invalid_url' })

    await provider.configure({ serverUrl, email: EMAIL, clientId: 'u', clientSecret: 's' })
    failAuth = true
    await expect(provider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
      code: 'bitwarden_auth_failed'
    })
  })
})
