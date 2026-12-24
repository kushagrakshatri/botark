import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MINI_APP_MAX_CODE_BYTES } from '@shared/miniApps'
import { MiniAppStore } from './store'

const AUTHOR = { tokenId: 'tok_author', tokenLabel: 'Claude Desktop' }

function sampleSubmission(overrides: Record<string, unknown> = {}) {
  return {
    id: 'word-count',
    name: 'Word Counter',
    description: 'Counts words in text',
    code: 'function run(input) { return { count: input.text.trim().split(/\\s+/).filter(Boolean).length }; }',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false
    },
    outputSchema: {
      type: 'object',
      properties: { count: { type: 'integer', minimum: 0 } },
      required: ['count'],
      additionalProperties: false
    },
    ...overrides
  }
}

describe('MiniAppStore persistence & digest binding', () => {
  let dir: string
  let filePath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-miniapps-store-'))
    filePath = join(dir, 'botark-mini-apps.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('persists mini apps atomically with 0600 permissions and binds approval to the canonical digest', async () => {
    const store = new MiniAppStore({ filePath })
    const submitted = store.submit(sampleSubmission(), AUTHOR)
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return
    expect(submitted.app.status).toBe('pending')
    expect(store.getExecutable('word-count')).toBeUndefined()

    const mode = (await stat(filePath)).mode
    if (process.platform !== 'win32') expect(mode & 0o777).toBe(0o600)

    const approved = store.approve('word-count', submitted.app.digest)
    expect(approved?.status).toBe('approved')
    expect(approved?.approvedDigest).toBe(submitted.app.digest)
    expect(store.getExecutable('word-count')?.id).toBe('word-count')

    // Reloading from disk preserves the approved state.
    const reloaded = new MiniAppStore({ filePath })
    expect(reloaded.get('word-count')?.status).toBe('approved')
    expect(reloaded.getExecutable('word-count')?.digest).toBe(submitted.app.digest)
  })

  it('resets status to pending and blocks execution when code or schema is edited after approval', () => {
    const store = new MiniAppStore({ filePath })
    const first = store.submit(sampleSubmission(), AUTHOR)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    store.approve('word-count', first.app.digest)
    expect(store.getExecutable('word-count')).toBeDefined()

    // Edit code -> digest changes -> status resets to pending -> execution blocked.
    const editedCode = store.submit(
      sampleSubmission({ code: 'function run(input) { return { count: 999 }; }' }),
      AUTHOR
    )
    expect(editedCode.ok).toBe(true)
    if (!editedCode.ok) return
    expect(editedCode.needsApproval).toBe(true)
    expect(editedCode.app.status).toBe('pending')
    expect(editedCode.app.approvedDigest).toBeUndefined()
    expect(editedCode.app.digest).not.toBe(first.app.digest)
    expect(store.getExecutable('word-count')).toBeUndefined()

    // Approving with the stale old digest fails.
    expect(store.approve('word-count', first.app.digest)).toBeUndefined()
    store.approve('word-count', editedCode.app.digest)
    expect(store.getExecutable('word-count')).toBeDefined()

    // Edit schema -> also resets to pending.
    const editedSchema = store.submit(
      sampleSubmission({
        code: 'function run(input) { return { count: 999 }; }',
        outputSchema: {
          type: 'object',
          properties: { count: { type: 'integer', minimum: 1 } },
          required: ['count'],
          additionalProperties: false
        }
      }),
      AUTHOR
    )
    expect(editedSchema.ok).toBe(true)
    expect(store.get('word-count')?.status).toBe('pending')
    expect(store.getExecutable('word-count')).toBeUndefined()
  })

  it('fails closed when an approved store file on disk is tampered with', async () => {
    const store = new MiniAppStore({ filePath })
    const sub = store.submit(sampleSubmission(), AUTHOR)
    if (!sub.ok) throw new Error('submit failed')
    store.approve('word-count', sub.app.digest)

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Array<Record<string, unknown>>
    raw[0]!['code'] = 'function run() { return { count: 1337 }; }'
    await writeFile(filePath, JSON.stringify(raw), 'utf8')

    const reloaded = new MiniAppStore({ filePath })
    expect(reloaded.get('word-count')?.status).toBe('pending')
    expect(reloaded.getExecutable('word-count')).toBeUndefined()
  })

  it('rejects non-empty permissions, oversized code, and enforces max app count', () => {
    const store = new MiniAppStore({ filePath, maxApps: 2 })
    expect(store.submit(sampleSubmission({ permissions: ['network'] }), AUTHOR)).toMatchObject({
      ok: false,
      errorCode: 'permissions_not_supported'
    })
    expect(store.submit(sampleSubmission({ code: 'x'.repeat(MINI_APP_MAX_CODE_BYTES + 1) }), AUTHOR)).toMatchObject({
      ok: false,
      errorCode: 'code_too_large'
    })

    expect(store.submit(sampleSubmission({ id: 'app-1' }), AUTHOR).ok).toBe(true)
    expect(store.submit(sampleSubmission({ id: 'app-2' }), AUTHOR).ok).toBe(true)
    expect(store.submit(sampleSubmission({ id: 'app-3' }), AUTHOR)).toMatchObject({
      ok: false,
      errorCode: 'store_full'
    })
  })

  it('revokes, deletes, and clears the store cleanly', () => {
    const store = new MiniAppStore({ filePath })
    const sub = store.submit(sampleSubmission(), AUTHOR)
    if (!sub.ok) throw new Error('submit failed')
    store.approve('word-count', sub.app.digest)

    const revoked = store.revoke('word-count')
    expect(revoked?.status).toBe('revoked')
    expect(revoked?.approvedDigest).toBeUndefined()
    expect(store.getExecutable('word-count')).toBeUndefined()

    store.clear()
    expect(store.list()).toEqual([])
    expect(new MiniAppStore({ filePath }).list()).toEqual([])
  })

  it('rejects Unicode bidi controls in code, name, and description at submission', () => {
    const store = new MiniAppStore({ filePath })
    expect(
      store.submit(sampleSubmission({ code: 'function run(i) { /* \u202E */ return { count: 1 }; }' }), AUTHOR)
    ).toMatchObject({ ok: false, errorCode: 'invalid_code' })
    expect(store.submit(sampleSubmission({ name: 'Counter\u2066' }), AUTHOR)).toMatchObject({
      ok: false,
      errorCode: 'invalid_name'
    })
    expect(store.submit(sampleSubmission({ description: 'Counts\u200Fwords' }), AUTHOR)).toMatchObject({
      ok: false,
      errorCode: 'invalid_description'
    })
  })

  it('fails closed when disk persistence fails during approve (never leaves unapproved app executable)', async () => {
    const blockerFile = join(dir, 'not-a-dir')
    await writeFile(blockerFile, 'blocker', 'utf8')
    const store = new MiniAppStore({ filePath })
    const sub = store.submit(sampleSubmission(), AUTHOR)
    if (!sub.ok) throw new Error('submit failed')

    // Point persistence at an unwritable path (parent is a regular file -> ENOTDIR) to simulate I/O failure.
    const failingStore = new MiniAppStore({ filePath })
    ;(failingStore as unknown as { filePath: string }).filePath = join(blockerFile, 'apps.json')
    expect(() => failingStore.approve('word-count', sub.app.digest)).toThrow()
    expect(failingStore.get('word-count')?.status).toBe('pending')
    expect(failingStore.get('word-count')?.approvedDigest).toBeUndefined()
    expect(failingStore.getExecutable('word-count')).toBeUndefined()
  })
})
