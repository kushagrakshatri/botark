import { describe, expect, it } from 'vitest'
import { escapeMiniAppDisplayText } from '@shared/miniApps'
import { canonicalJsonStringify, computeMiniAppDigest } from './digest'
import { checkMiniAppSchemaDefinition, validateJsonValueAgainstSchema } from './jsonSchema'
import { sanitizeUntrustedJsonValue, sanitizeUntrustedText } from './sanitize'

describe('mini-app subset JSON-Schema validator', () => {
  it('accepts supported keywords and validates matching JSON values', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 20 },
        age: { type: 'integer', minimum: 0, maximum: 150 },
        role: { enum: ['admin', 'user'] },
        active: { const: true },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 }
      },
      required: ['name', 'age', 'role'],
      additionalProperties: false
    }
    expect(checkMiniAppSchemaDefinition(schema)).toEqual({ ok: true })
    expect(
      validateJsonValueAgainstSchema(schema, {
        name: 'Ada',
        age: 36,
        role: 'admin',
        active: true,
        tags: ['math']
      })
    ).toEqual({ ok: true })

    expect(validateJsonValueAgainstSchema(schema, { name: 'A', age: 36, role: 'admin' })).toMatchObject({
      ok: false,
      path: '$.name'
    })
    expect(validateJsonValueAgainstSchema(schema, { name: 'Ada', age: -1, role: 'admin' })).toMatchObject({
      ok: false,
      path: '$.age'
    })
    expect(validateJsonValueAgainstSchema(schema, { name: 'Ada', age: 36, role: 'guest' })).toMatchObject({
      ok: false,
      path: '$.role'
    })
    expect(
      validateJsonValueAgainstSchema(schema, { name: 'Ada', age: 36, role: 'user', extra: 1 })
    ).toMatchObject({ ok: false, path: '$.extra' })
  })

  it('rejects unsupported keywords, remote refs, and malformed schemas', () => {
    expect(checkMiniAppSchemaDefinition(null)).toMatchObject({ ok: false })
    expect(checkMiniAppSchemaDefinition({ $ref: 'https://evil.example/schema.json' })).toMatchObject({
      ok: false,
      path: '$.$ref'
    })
    expect(checkMiniAppSchemaDefinition({ type: 'string', pattern: '.*' })).toMatchObject({
      ok: false,
      path: '$.pattern'
    })
    expect(checkMiniAppSchemaDefinition({ type: 'object', properties: { a: { type: 'bogus' } } })).toMatchObject({
      ok: false
    })
    expect(checkMiniAppSchemaDefinition({ type: 'string', minLength: 10, maxLength: 2 })).toMatchObject({
      ok: false
    })
    expect(checkMiniAppSchemaDefinition({ type: 'number', exclusiveMinimum: 10, exclusiveMaximum: 10 })).toMatchObject({
      ok: false
    })
    expect(checkMiniAppSchemaDefinition({ type: 'number', exclusiveMinimum: 20, exclusiveMaximum: 5 })).toMatchObject({
      ok: false
    })
  })

  it('rejects Unicode bidi controls in schema title, description, and property names (Trojan Source)', () => {
    expect(checkMiniAppSchemaDefinition({ type: 'string', title: 'Safe\u202Eevil' })).toMatchObject({
      ok: false,
      path: '$.title'
    })
    expect(checkMiniAppSchemaDefinition({ type: 'string', description: 'Desc\u2066hidden' })).toMatchObject({
      ok: false,
      path: '$.description'
    })
    expect(
      checkMiniAppSchemaDefinition({ type: 'object', properties: { 'ok\u200Fname': { type: 'string' } } })
    ).toMatchObject({ ok: false, path: '$.properties' })
    expect(checkMiniAppSchemaDefinition({ enum: ['ok', 'bad\u061cval'] })).toMatchObject({
      ok: false,
      path: '$.enum'
    })
    expect(checkMiniAppSchemaDefinition({ enum: [{ nested: 'bad\u200e' }] })).toMatchObject({
      ok: false,
      path: '$.enum'
    })
    expect(checkMiniAppSchemaDefinition({ const: 'fixed\u200fval' })).toMatchObject({
      ok: false,
      path: '$.const'
    })
    expect(escapeMiniAppDisplayText('if (a\u202E != b)\u0000')).toBe('if (a\\u202E != b)\\u0000')
  })

  it('enforces bounded schema nesting depth', () => {
    let deep: Record<string, unknown> = { type: 'string' }
    for (let i = 0; i < 20; i++) {
      deep = { type: 'array', items: deep }
    }
    expect(checkMiniAppSchemaDefinition(deep)).toMatchObject({ ok: false })
  })
})

describe('canonical digest & untrusted output sanitization', () => {
  it('produces identical canonical JSON and SHA-256 digests regardless of key insertion order', () => {
    const a = { b: 2, a: { y: [1, 2], x: 'hi' } }
    const b = { a: { x: 'hi', y: [1, 2] }, b: 2 }
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b))

    const d1 = computeMiniAppDigest({
      name: 'Calc',
      description: 'Adds numbers',
      code: 'function run(i){return i;}',
      inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      outputSchema: { properties: { n: { type: 'number' } }, type: 'object' },
      permissions: []
    })
    const d2 = computeMiniAppDigest({
      name: 'Calc',
      description: 'Adds numbers',
      code: 'function run(i){return i;}',
      inputSchema: { properties: { n: { type: 'number' } }, type: 'object' },
      outputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      permissions: []
    })
    expect(d1).toMatch(/^[0-9a-f]{64}$/)
    expect(d1).toBe(d2)

    const d3 = computeMiniAppDigest({
      name: 'Calc',
      description: 'Adds numbers',
      code: 'function run(i){return {n: i.n + 1};}',
      inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      outputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      permissions: []
    })
    expect(d3).not.toBe(d1)
  })

  it('replaces lone surrogates and strips dangerous control and all bidi mark characters', () => {
    const dirty = 'hello\u0000\u0007world \u061c\u200e\u200f\u202eEVIL\u202c\u2066 lone:\ud800 ok:\ud83d\ude00'
    const clean = sanitizeUntrustedText(dirty)
    expect(clean).toBe('helloworld EVIL lone:\ufffd ok:\ud83d\ude00')
    expect(sanitizeUntrustedJsonValue({ text: dirty, list: ['a\u0001b\u061c\u200e\u200f'] })).toEqual({
      text: clean,
      list: ['ab']
    })
  })
})
