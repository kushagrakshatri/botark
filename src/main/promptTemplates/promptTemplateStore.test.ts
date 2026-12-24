import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PROMPT_TEMPLATE_BODY_MAX_BYTES,
  PROMPT_TEMPLATE_MAX_COUNT,
  PROMPT_TEMPLATE_TITLE_MAX
} from '@shared/promptTemplates'
import { PromptTemplateStore } from './promptTemplateStore'

const NOW = Date.parse('2026-06-15T08:00:00.000Z')

describe('PromptTemplateStore', () => {
  let dir: string
  let filePath: string
  let now: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-prompt-store-'))
    filePath = join(dir, 'botark-prompt-templates.json')
    now = NOW
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts empty and unseeded, then supports full CRUD with atomic 0600 persistence', () => {
    const store = new PromptTemplateStore({ filePath, now: () => now })
    expect(store.snapshot()).toEqual({ seeded: false, templates: [] })
    expect(existsSync(filePath)).toBe(false)

    const created = store.create({ title: 'Review', description: 'Check a diff', body: 'Review {{file}}', trigger: '/Rev' })
    expect(created).toMatchObject({
      title: 'Review',
      description: 'Check a diff',
      body: 'Review {{file}}',
      trigger: 'rev',
      pinned: false,
      usageCount: 0,
      createdAt: NOW,
      updatedAt: NOW
    })
    expect(store.snapshot().seeded).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({ version: 1, seeded: true })

    now += 1_000
    const updated = store.update(created.id, { title: 'Review v2', body: 'Review {{repo}}' })
    expect(updated).toMatchObject({ title: 'Review v2', body: 'Review {{repo}}', createdAt: NOW, updatedAt: NOW + 1_000 })
    expect(updated.description).toBeUndefined()
    expect(updated.trigger).toBeUndefined()

    expect(store.togglePin(created.id).pinned).toBe(true)
    expect(store.recordUse(created.id)?.usageCount).toBe(1)
    expect(store.recordUse('missing')).toBeNull()

    const reloaded = new PromptTemplateStore({ filePath, now: () => now })
    expect(reloaded.get(created.id)).toMatchObject({ title: 'Review v2', pinned: true, usageCount: 1 })

    expect(reloaded.delete(created.id)).toBe(true)
    expect(reloaded.delete(created.id)).toBe(false)
    expect(new PromptTemplateStore({ filePath }).snapshot().templates).toEqual([])
  })

  it('rejects duplicate triggers, invalid drafts, and enforces count/title/body caps', () => {
    const store = new PromptTemplateStore({ filePath, now: () => now })
    const first = store.create({ title: 'A', body: 'a', trigger: 'dup' })
    expect(() => store.create({ title: 'B', body: 'b', trigger: '/DUP' })).toThrow('This trigger is already in use.')
    const second = store.create({ title: 'B', body: 'b' })
    expect(() => store.update(second.id, { title: 'B', body: 'b', trigger: 'dup' })).toThrow(
      'This trigger is already in use.'
    )
    expect(store.update(first.id, { title: 'A2', body: 'a', trigger: 'dup' }).title).toBe('A2')

    expect(() => store.create({ title: 'x'.repeat(PROMPT_TEMPLATE_TITLE_MAX + 1), body: 'b' })).toThrow(/title/i)
    expect(() => store.create({ title: 'Big', body: 'x'.repeat(PROMPT_TEMPLATE_BODY_MAX_BYTES + 1) })).toThrow(/KiB/)
    expect(() => store.update('nope', { title: 'X', body: 'b' })).toThrow('Template not found')

    store.replaceAll(
      Array.from({ length: PROMPT_TEMPLATE_MAX_COUNT - 1 }, (_, i) => ({
        id: `t-${i}`,
        title: `T${i}`,
        body: 'b',
        createdAt: 1,
        updatedAt: 1
      }))
    )
    store.create({ title: 'Last slot', body: 'ok' })
    expect(store.templates).toHaveLength(PROMPT_TEMPLATE_MAX_COUNT)
    expect(() => store.create({ title: 'Overflow', body: 'no' })).toThrow(/Maximum of 200/)
  })

  it('imports valid drafts, skips duplicate triggers, and respects the 200 cap', () => {
    const store = new PromptTemplateStore({ filePath, now: () => now })
    store.create({ title: 'Existing', body: 'x', trigger: 'review' })
    const added = store.importMany([
      { title: 'Dup', body: 'skip me', trigger: 'review' },
      { title: 'Fresh', body: 'keep me', trigger: 'fresh' }
    ])
    expect(added).toBe(1)
    expect(store.templates.map((t) => t.title)).toEqual(['Existing', 'Fresh'])
    expect(() => store.importMany([{ title: '', body: 'bad' }])).toThrow()

    store.replaceAll(
      Array.from({ length: PROMPT_TEMPLATE_MAX_COUNT - 1 }, (_, i) => ({
        id: `t-${i}`,
        title: `T${i}`,
        body: 'b',
        createdAt: 1,
        updatedAt: 1
      }))
    )
    expect(store.importMany([{ title: 'One', body: '1' }, { title: 'Two', body: '2' }])).toBe(1)
    expect(store.templates).toHaveLength(PROMPT_TEMPLATE_MAX_COUNT)
  })

  it('hardens loose permissions on load and recovers from corrupt or wrong-shape files', () => {
    writeFileSync(filePath, JSON.stringify({ version: 1, seeded: true, templates: [{ id: 'a', title: 'A', body: 'b', createdAt: 1, updatedAt: 1 }] }), {
      mode: 0o644
    })
    chmodSync(filePath, 0o644)
    const loaded = new PromptTemplateStore({ filePath, now: () => now })
    expect(loaded.snapshot().templates).toHaveLength(1)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }

    writeFileSync(filePath, '{not json')
    const corrupt = new PromptTemplateStore({ filePath, now: () => now })
    expect(corrupt.snapshot()).toEqual({ seeded: false, templates: [] })
    expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true)
    const recovered = corrupt.create({ title: 'After recovery', body: 'ok' })
    expect(new PromptTemplateStore({ filePath }).get(recovered.id)?.title).toBe('After recovery')

    writeFileSync(filePath, JSON.stringify({ version: 1, templates: [{ id: 'bad' }, { id: 'ok', title: 'Ok', body: 'b' }] }))
    const partial = new PromptTemplateStore({ filePath, now: () => now })
    expect(partial.snapshot().templates.map((t) => t.id)).toEqual(['ok'])
  })

  it('wipe removes the file from disk and resets the store for factory reset', () => {
    const store = new PromptTemplateStore({ filePath, now: () => now })
    store.create({ title: 'Secret recipe', body: 'Confidential prompt' })
    expect(existsSync(filePath)).toBe(true)

    store.wipe()
    expect(existsSync(filePath)).toBe(false)
    expect(store.snapshot()).toEqual({ seeded: false, templates: [] })
    expect(new PromptTemplateStore({ filePath }).snapshot()).toEqual({ seeded: false, templates: [] })

    store.wipe()
    expect(existsSync(filePath)).toBe(false)
  })

  it('snapshot returns defensive copies', () => {
    const store = new PromptTemplateStore({ filePath, now: () => now })
    store.create({ title: 'Original', body: 'b' })
    const view = store.snapshot()
    view.templates[0]!.title = 'Mutated'
    expect(store.snapshot().templates[0]!.title).toBe('Original')
  })
})
