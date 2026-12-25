import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MOBILE_PROMPT_TEMPLATES_MAX_COUNT,
  MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES
} from '@shared/mobileSync'
import { promptUtf8ByteLength, type PromptTemplate } from '@shared/promptTemplates'
import { PromptTemplateStore } from '../promptTemplates/promptTemplateStore'
import { sanitizeMobilePromptTemplates, toMobilePromptTemplate, toMobilePromptTemplates } from './mobilePromptTemplates'

describe('mobile prompt template projection', () => {
  let dir: string
  let now: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-mobile-prompts-'))
    now = 1_800_000_000_000
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('projects whitelisted fields and parses user variables excluding built-in cursor/clipboard/date/bot', () => {
    const store = new PromptTemplateStore({ filePath: join(dir, 'prompts.json'), now: () => now })
    const created = store.create({
      title: 'Review PR',
      description: 'Review a pull request',
      trigger: 'review',
      category: 'Engineering',
      body: 'Review {{repo}} at {{cursor}} for {{ focus-area }} on {{date}} by {{bot}} from {{clipboard}}. Repeat {{repo}}. Escaped \\{{literal}}.'
    })
    store.togglePin(created.id)
    store.recordUse(created.id)

    const projected = toMobilePromptTemplate(store.get(created.id)!)
    expect(Object.keys(projected)).toEqual([
      'id',
      'title',
      'description',
      'trigger',
      'category',
      'body',
      'variables',
      'updatedAt'
    ])
    expect(projected).toMatchObject({
      id: created.id,
      title: 'Review PR',
      description: 'Review a pull request',
      trigger: 'review',
      category: 'Engineering',
      variables: ['repo', 'focus-area'],
      updatedAt: now
    })
    const json = JSON.stringify(projected)
    expect(json).not.toContain('usageCount')
    expect(json).not.toContain('pinned')
    expect(json).not.toContain('builtIn')
    expect(json).not.toContain('createdAt')
    expect(json).not.toContain(dir)
  })

  it('omits absent optional fields and enforces the 16 KiB body cap and 200-template cap', () => {
    const oversized = {
      id: 'big',
      title: 'Big',
      body: '中'.repeat(MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES),
      createdAt: 1,
      updatedAt: 2
    } satisfies PromptTemplate
    const projected = toMobilePromptTemplate(oversized)
    expect(promptUtf8ByteLength(projected.body)).toBeLessThanOrEqual(MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES)
    expect('description' in projected).toBe(false)
    expect('trigger' in projected).toBe(false)
    expect('category' in projected).toBe(false)

    const many: PromptTemplate[] = Array.from({ length: MOBILE_PROMPT_TEMPLATES_MAX_COUNT + 25 }, (_, i) => ({
      id: `t-${i}`,
      title: `Template ${i}`,
      body: `Body {{v${i}}}`,
      createdAt: i,
      updatedAt: i
    }))
    const capped = toMobilePromptTemplates(many)
    expect(capped).toHaveLength(MOBILE_PROMPT_TEMPLATES_MAX_COUNT)
    expect(capped[0]?.variables).toEqual(['v0'])
  })

  it('defensively sanitizes untrusted provider output, dropping malformed rows and extra metadata', () => {
    expect(sanitizeMobilePromptTemplates(undefined)).toEqual([])
    expect(sanitizeMobilePromptTemplates('nope')).toEqual([])
    expect(sanitizeMobilePromptTemplates([null, 42, {}, { id: '', title: 'x', body: 'y' }])).toEqual([])

    const out = sanitizeMobilePromptTemplates([
      {
        id: 'ok',
        title: 'Ok',
        body: 'Hi {{name}} {{cursor}}',
        updatedAt: 5,
        filePath: '/Users/secret/botark-prompt-templates.json',
        usageCount: 99
      }
    ])
    expect(out).toEqual([{ id: 'ok', title: 'Ok', body: 'Hi {{name}} {{cursor}}', variables: ['name'], updatedAt: 5 }])
    expect(JSON.stringify(out)).not.toContain('/Users/secret')
  })
})
