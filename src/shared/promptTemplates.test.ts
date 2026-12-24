import { describe, expect, it } from 'vitest'
import {
  PROMPT_TEMPLATE_BODY_MAX_BYTES,
  PROMPT_TEMPLATE_CATEGORY_MAX,
  PROMPT_TEMPLATE_DESCRIPTION_MAX,
  PROMPT_TEMPLATE_MAX_COUNT,
  PROMPT_TEMPLATE_MAX_VARIABLES,
  PROMPT_TEMPLATE_TITLE_MAX,
  PROMPT_TEMPLATE_TRIGGER_MAX,
  clampPromptTextBytes,
  expandPromptTemplate,
  extractPromptTemplateVariables,
  fillPromptTemplate,
  filterPromptTemplates,
  isFuzzySubsequence,
  normalizePromptTemplatesDocument,
  normalizePromptVariableName,
  parsePromptTemplatesRequest,
  parseSlashQuery,
  promptUtf8ByteLength,
  sanitizePromptTemplatesStateView,
  validatePromptTemplateDraft,
  type PromptTemplate
} from './promptTemplates'

const make = (fields: Partial<PromptTemplate> & { id: string }): PromptTemplate => ({
  title: fields.id,
  body: 'body',
  createdAt: 1,
  updatedAt: 1,
  ...fields
})

describe('prompt template variable parser', () => {
  it('extracts unique user variables in first-appearance order and ignores reserved names', () => {
    expect(
      extractPromptTemplateVariables(
        'Hi {{name}}, on {{date}} review {{repo}} for {{bot}}.\n{{ name }} again {{clipboard}}{{cursor}}{{repo}}'
      )
    ).toEqual(['name', 'repo'])
  })

  it('supports Unicode variable names across scripts and inner spaces/dots/hyphens', () => {
    expect(extractPromptTemplateVariables('{{项目}} {{프로젝트 이름}} {{nombre-archivo}} {{v1.2}} {{_id}}')).toEqual([
      '项目',
      '프로젝트 이름',
      'nombre-archivo',
      'v1.2',
      '_id'
    ])
    expect(normalizePromptVariableName('  日本語  ')).toBe('日本語')
  })

  it('treats malformed braces as literal text', () => {
    for (const body of ['{{', '}}', '{{}}', '{{ }}', '{{\t}}', '{{a/b}}', '{{a{b}}', '{{a}b}}', '{{a\nb}}', '{{-lead}}', 'plain }} {{']) {
      expect(extractPromptTemplateVariables(body), body).toEqual([])
      expect(fillPromptTemplate(body, { a: 'X' }).text, body).toBe(body)
    }
  })

  it('rejects variable names longer than the cap', () => {
    const longName = 'a'.repeat(65)
    expect(extractPromptTemplateVariables(`{{${longName}}}`)).toEqual([])
    expect(extractPromptTemplateVariables(`{{${'a'.repeat(64)}}}`)).toEqual(['a'.repeat(64)])
  })

  it('keeps the outer `{{` literal and parses the inner placeholder in nested braces', () => {
    expect(extractPromptTemplateVariables('{{a{{b}}')).toEqual(['b'])
    expect(fillPromptTemplate('{{a{{b}}', { a: 'OUTER', b: 'INNER' })).toEqual({
      text: '{{aINNER',
      cursorOffset: 8,
      missing: []
    })
    expect(fillPromptTemplate('{{a{{b}}}}', { b: 'X' }).text).toBe('{{aX}}')
  })

  it('unescapes `\\{{` so escaped placeholders stay literal', () => {
    expect(extractPromptTemplateVariables('Use \\{{name}} literally and fill {{name}}')).toEqual(['name'])
    expect(fillPromptTemplate('Use \\{{name}} and {{name}}', { name: 'Ada' })).toEqual({
      text: 'Use {{name}} and Ada',
      cursorOffset: 'Use {{name}} and Ada'.length,
      missing: []
    })
  })

  it('distinguishes missing values (kept as `{{name}}`) from explicit empty values', () => {
    expect(fillPromptTemplate('A={{a}} B={{b}}', { a: '' })).toEqual({
      text: 'A= B={{b}}',
      cursorOffset: 10,
      missing: ['b']
    })
  })

  it('never reads inherited prototype properties as variable values', () => {
    expect(fillPromptTemplate('{{constructor}} {{toString}} {{__proto__}}', {})).toEqual({
      text: '{{constructor}} {{toString}} {{__proto__}}',
      cursorOffset: '{{constructor}} {{toString}} {{__proto__}}'.length,
      missing: ['constructor', 'toString', '__proto__']
    })
  })

  it('substitutes context tokens, places the caret at the first {{cursor}}, and never re-scans values', () => {
    const before = '🙂2026-04-15 Bot {{cursor}} $& <b>html</b>'
    expect(
      fillPromptTemplate(
        '🙂{{date}} {{bot}} {{clipboard}}{{cursor}} after',
        {},
        { date: '2026-04-15', botName: 'Bot', clipboard: '{{cursor}} $& <b>html</b>' }
      )
    ).toEqual({ text: before + ' after', cursorOffset: before.length, missing: [] })
    expect(fillPromptTemplate('{{x}}', { x: '{{y}}' }, {}).text).toBe('{{y}}')
    expect(fillPromptTemplate('{{cursor}}a{{cursor}}b').cursorOffset).toBe(0)
  })

  it('expandPromptTemplate fills context only and leaves user variables intact', () => {
    expect(expandPromptTemplate('{{bot}}:{{topic}}', { botName: 'Ada' })).toEqual({
      text: 'Ada:{{topic}}',
      cursorOffset: 'Ada:{{topic}}'.length
    })
  })

  it('clamps oversized variable values on UTF-8 code-point boundaries', () => {
    const clamped = clampPromptTextBytes('🙂'.repeat(10), 10)
    expect(clamped).toBe('🙂🙂')
    expect(promptUtf8ByteLength(clamped)).toBeLessThanOrEqual(10)
    const filled = fillPromptTemplate('{{big}}', { big: 'x'.repeat(70 * 1024) })
    expect(promptUtf8ByteLength(filled.text)).toBe(64 * 1024)
  })
})

describe('parseSlashQuery', () => {
  it('triggers at start of composer or after whitespace, including CJK queries', () => {
    expect(parseSlashQuery('/', 1)).toEqual({ query: '', replaceStart: 0, replaceEnd: 1 })
    expect(parseSlashQuery('hello /翻译', 9)).toEqual({ query: '翻译', replaceStart: 6, replaceEnd: 9 })
    expect(parseSlashQuery('line\n/rev', 9)).toEqual({ query: 'rev', replaceStart: 5, replaceEnd: 9 })
  })

  it('ignores URLs, file paths, mid-word slashes and completed tokens', () => {
    for (const [text, caret] of [
      ['https://example.org/a', 8],
      ['src/foo/bar', 7],
      ['./folder', 3],
      ['x/review', 8],
      ['/review ', 8]
    ] as const) {
      expect(parseSlashQuery(text, caret), text).toBeNull()
    }
  })
})

describe('filterPromptTemplates', () => {
  const library: PromptTemplate[] = [
    make({ id: '1', title: 'Prep notes', trigger: 'prep', body: 'Review first', pinned: true, usageCount: 8 }),
    make({ id: '2', title: 'Team review', trigger: 'review-team', pinned: true }),
    make({ id: '3', title: 'Code review', trigger: 'review-code', usageCount: 12 }),
    make({ id: '4', title: 'PR review', trigger: 'review-pr' }),
    make({ id: '5', title: 'Review', trigger: 'review' }),
    make({ id: '6', title: '无触发词模板', description: '翻译与润色', body: '请翻译以下内容' }),
    make({ id: '7', title: 'Literal symbols', trigger: 'regex', body: 'Match .*+?[]()\\ in logs' })
  ]

  it('ranks exact trigger, then trigger prefix (pinned, usage), then substring without mutating input', () => {
    const snapshot = library.map((item) => item.id)
    expect(filterPromptTemplates(library, '/REVIEW').map((t) => t.id)).toEqual(['5', '2', '3', '4', '1'])
    expect(library.map((item) => item.id)).toEqual(snapshot)
  })

  it('returns pinned then most-used templates for an empty query', () => {
    expect(filterPromptTemplates(library, '').slice(0, 3).map((t) => t.id)).toEqual(['1', '2', '3'])
    expect(filterPromptTemplates(library, '   /  ')[0]?.id).toBe('1')
  })

  it('matches templates without a trigger by title, description or body', () => {
    expect(filterPromptTemplates(library, '翻译').map((t) => t.id)).toEqual(['6'])
    expect(filterPromptTemplates(library, '无触发').map((t) => t.id)).toEqual(['6'])
    expect(filterPromptTemplates(library, '请翻').map((t) => t.id)).toEqual(['6'])
  })

  it('handles CJK subsequence queries', () => {
    expect(isFuzzySubsequence('コードレビュー', 'コレ')).toBe(true)
    expect(filterPromptTemplates(library, '无模').map((t) => t.id)).toEqual(['6'])
  })

  it('treats regex metacharacters as literal characters with no catastrophic backtracking', () => {
    for (const query of ['.*+?[]()\\', '.*', '[a-z]+(', '(((((((((((((((((((((((((((', '\\', '?']) {
      const result = filterPromptTemplates(library, query)
      expect(Array.isArray(result)).toBe(true)
    }
    expect(filterPromptTemplates(library, '.*+?[]()\\').map((t) => t.id)).toEqual(['7'])
    expect(filterPromptTemplates(library, '(a+)+$')).toEqual([])
  })

  it('returns nothing for unrelated queries and respects the limit', () => {
    expect(filterPromptTemplates(library, 'zzzzzz')).toEqual([])
    expect(filterPromptTemplates(library, '', 2)).toHaveLength(2)
    expect(filterPromptTemplates(library, '', 0)).toEqual([])
  })

  it('stays bounded at the 200-template cap', () => {
    const many = Array.from({ length: 250 }, (_, i) =>
      make({ id: `t-${i}`, title: `Template ${i}`, trigger: `tmpl-${i}`, body: `${'lorem ipsum '.repeat(500)}item ${i}` })
    )
    expect(filterPromptTemplates(many, 'tmpl-199', 500).map((t) => t.id)[0]).toBe('t-199')
    expect(filterPromptTemplates(many, '', 500)).toHaveLength(PROMPT_TEMPLATE_MAX_COUNT)
    expect(filterPromptTemplates(many, 'item 42', 10).length).toBeLessThanOrEqual(10)
  })
})

describe('validatePromptTemplateDraft', () => {
  const valid = { title: 'Review', body: 'Check {{file}}' }

  it('accepts a minimal named template without a trigger and trims metadata', () => {
    expect(validatePromptTemplateDraft({ ...valid, description: '  Quick review  ', trigger: '  ', category: '' })).toEqual({
      ok: true,
      value: { title: 'Review', body: 'Check {{file}}', description: 'Quick review' }
    })
  })

  it('normalizes triggers and accepts the legacy `content` field as body', () => {
    const parsed = validatePromptTemplateDraft({ title: 'Review', content: 'Body', trigger: ' /Code-Review ' })
    expect(parsed).toEqual({ ok: true, value: { title: 'Review', body: 'Body', trigger: 'code-review' } })
  })

  it('enforces title, description, body, trigger, category and variable caps', () => {
    const fail = (draft: unknown) => expect(validatePromptTemplateDraft(draft).ok).toBe(false)
    fail(null)
    fail({ ...valid, title: '   ' })
    fail({ ...valid, title: 'a'.repeat(PROMPT_TEMPLATE_TITLE_MAX + 1) })
    fail({ ...valid, title: 'bad\nline' })
    fail({ ...valid, body: '   ' })
    fail({ ...valid, body: 'x'.repeat(PROMPT_TEMPLATE_BODY_MAX_BYTES + 1) })
    fail({ ...valid, body: '🙂'.repeat(PROMPT_TEMPLATE_BODY_MAX_BYTES / 4 + 1) })
    fail({ ...valid, body: 'has\u0000nul' })
    fail({ ...valid, description: 'd'.repeat(PROMPT_TEMPLATE_DESCRIPTION_MAX + 1) })
    fail({ ...valid, description: 42 })
    fail({ ...valid, trigger: 'bad/trigger' })
    fail({ ...valid, trigger: 'a'.repeat(PROMPT_TEMPLATE_TRIGGER_MAX + 1) })
    fail({ ...valid, category: 'c'.repeat(PROMPT_TEMPLATE_CATEGORY_MAX + 1) })
    const tooManyVars = Array.from({ length: PROMPT_TEMPLATE_MAX_VARIABLES + 1 }, (_, i) => `{{v${i}}}`).join(' ')
    fail({ ...valid, body: tooManyVars })
    expect(validatePromptTemplateDraft({ ...valid, title: 'a'.repeat(PROMPT_TEMPLATE_TITLE_MAX) }).ok).toBe(true)
    expect(validatePromptTemplateDraft({ ...valid, body: 'x'.repeat(PROMPT_TEMPLATE_BODY_MAX_BYTES) }).ok).toBe(true)
  })
})

describe('normalizePromptTemplatesDocument & IPC parsing', () => {
  it('falls back to an unseeded empty document for non-objects and drops invalid/duplicate entries', () => {
    expect(normalizePromptTemplatesDocument(null)).toEqual({ version: 1, seeded: false, templates: [] })
    expect(normalizePromptTemplatesDocument([1, 2])).toEqual({ version: 1, seeded: false, templates: [] })
    const doc = normalizePromptTemplatesDocument(
      {
        version: 1,
        templates: [
          { id: 'a', title: 'A', body: 'one', trigger: 'dup', usageCount: -3, pinned: 'yes', extra: 'drop' },
          { id: 'a', title: 'Dup id', body: 'two' },
          { id: 'b', title: 'Dup trigger', body: 'three', trigger: 'DUP' },
          { id: '', title: 'No id', body: 'four' },
          { id: 'c', title: 'Valid', body: 'five', createdAt: 10 }
        ]
      },
      { nowMs: 99 }
    )
    expect(doc.seeded).toBe(true)
    expect(doc.templates.map((t) => t.id)).toEqual(['a', 'c'])
    expect(doc.templates[0]).toMatchObject({ pinned: false, usageCount: 0, createdAt: 99, updatedAt: 99 })
    expect(doc.templates[0]).not.toHaveProperty('extra')
    expect(doc.templates[1]).toMatchObject({ createdAt: 10, updatedAt: 10 })
  })

  it('caps normalized documents at 200 templates', () => {
    const list = Array.from({ length: 260 }, (_, i) => ({ id: `id-${i}`, title: `T${i}`, body: 'b' }))
    expect(normalizePromptTemplatesDocument({ templates: list }).templates).toHaveLength(PROMPT_TEMPLATE_MAX_COUNT)
  })

  it('sanitizes state views and rejects malformed ones', () => {
    expect(sanitizePromptTemplatesStateView({})).toBeNull()
    expect(sanitizePromptTemplatesStateView({ seeded: false, templates: [{ id: 'x', title: 'X', body: 'b' }] })).toEqual({
      seeded: true,
      templates: [{ id: 'x', title: 'X', body: 'b', pinned: false, usageCount: 0, createdAt: 0, updatedAt: 0 }]
    })
  })

  it('parses valid operations and rejects malformed or oversized IPC payloads', () => {
    expect(parsePromptTemplatesRequest({ op: 'list' })).toEqual({ op: 'list' })
    expect(parsePromptTemplatesRequest({ op: 'wipe' })).toEqual({ op: 'wipe' })
    expect(parsePromptTemplatesRequest({ op: 'delete', id: 't1' })).toEqual({ op: 'delete', id: 't1' })
    expect(parsePromptTemplatesRequest({ op: 'create', draft: { title: 'T', body: 'B' } })).toEqual({
      op: 'create',
      draft: { title: 'T', body: 'B' }
    })
    expect(() => parsePromptTemplatesRequest(null)).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'exec' })).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'delete', id: ' bad ' })).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'delete', id: 'x'.repeat(200) })).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'create', draft: { title: '', body: 'B' } })).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'import', templates: 'nope' })).toThrow(TypeError)
    const tooMany = Array.from({ length: PROMPT_TEMPLATE_MAX_COUNT + 1 }, () => ({ title: 'T', body: 'B' }))
    expect(() => parsePromptTemplatesRequest({ op: 'import', templates: tooMany })).toThrow(TypeError)
    expect(() => parsePromptTemplatesRequest({ op: 'replaceAll', templates: tooMany })).toThrow(TypeError)
    expect(() =>
      parsePromptTemplatesRequest({
        op: 'replaceAll',
        templates: [
          { id: 'a', title: 'A', body: '1', trigger: 'same' },
          { id: 'b', title: 'B', body: '2', trigger: 'SAME' }
        ]
      })
    ).toThrow(TypeError)
  })
})
