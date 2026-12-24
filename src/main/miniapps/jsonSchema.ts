import {
  containsMiniAppBidiControl,
  MINI_APP_MAX_SCHEMA_BYTES,
  type MiniAppJsonSchema
} from '@shared/miniApps'

export const MINI_APP_SCHEMA_MAX_DEPTH = 12
export const MINI_APP_SCHEMA_MAX_NODES = 256
export const MINI_APP_VALUE_MAX_DEPTH = 32
export const MINI_APP_VALUE_MAX_NODES = 4_096
export const MINI_APP_SCHEMA_MAX_PROPERTIES = 64
export const MINI_APP_SCHEMA_MAX_ENUM_VALUES = 64

const ALLOWED_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'title',
  'description'
])

export type SchemaCheckResult = { ok: true } | { ok: false; path: string; message: string }

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function unicodeLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    count++
  }
  return count
}

export function isJsonPrimitiveOrValue(value: unknown, depth = 0, budget = { nodes: 0 }): boolean {
  budget.nodes += 1
  if (budget.nodes > MINI_APP_VALUE_MAX_NODES || depth > MINI_APP_VALUE_MAX_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return true
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) return false
      if (!isJsonPrimitiveOrValue(value[i], depth + 1, budget)) return false
    }
    return true
  }
  if (isPlainJsonObject(value)) {
    for (const key of Object.keys(value)) {
      if (!isJsonPrimitiveOrValue(value[key], depth + 1, budget)) return false
    }
    return true
  }
  return false
}

export function jsonDeepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (depth > MINI_APP_VALUE_MAX_DEPTH) return false
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') return Number.isFinite(a) && Number.isFinite(b) && a === b
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const aArr = Array.isArray(a)
  const bArr = Array.isArray(b)
  if (aArr !== bArr) return false
  if (aArr && bArr) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!jsonDeepEqual(a[i], b[i], depth + 1)) return false
    }
    return true
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(bObj, key)) return false
    if (!jsonDeepEqual(aObj[key], bObj[key], depth + 1)) return false
  }
  return true
}

function containsBidiInJsonValue(value: unknown, depth = 0): boolean {
  if (depth > MINI_APP_VALUE_MAX_DEPTH) return false
  if (typeof value === 'string') return containsMiniAppBidiControl(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsBidiInJsonValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (containsMiniAppBidiControl(key) || containsBidiInJsonValue(obj[key], depth + 1)) return true
    }
  }
  return false
}

/**
 * Validates that `raw` is a strict, bounded subset JSON Schema supported by BotArk mini apps.
 * Rejects `$ref`, remote schemas, regex patterns, combinators, and unknown keywords.
 */
export function checkMiniAppSchemaDefinition(raw: unknown): SchemaCheckResult {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, path: '$', message: 'Schema must be a plain JSON object' }
  }
  let serializedBytes = 0
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  } catch {
    return { ok: false, path: '$', message: 'Schema must be JSON-serializable' }
  }
  if (serializedBytes > MINI_APP_MAX_SCHEMA_BYTES) {
    return {
      ok: false,
      path: '$',
      message: `Schema exceeds the ${MINI_APP_MAX_SCHEMA_BYTES}-byte limit`
    }
  }
  const budget = { nodes: 0 }
  return checkSchemaNode(raw, '$', 0, budget)
}

function checkSchemaNode(
  node: unknown,
  path: string,
  depth: number,
  budget: { nodes: number }
): SchemaCheckResult {
  budget.nodes += 1
  if (depth > MINI_APP_SCHEMA_MAX_DEPTH) {
    return { ok: false, path, message: `Schema exceeds maximum nesting depth (${MINI_APP_SCHEMA_MAX_DEPTH})` }
  }
  if (budget.nodes > MINI_APP_SCHEMA_MAX_NODES) {
    return { ok: false, path, message: `Schema exceeds maximum node count (${MINI_APP_SCHEMA_MAX_NODES})` }
  }
  if (!isPlainJsonObject(node)) {
    return { ok: false, path, message: 'Schema node must be an object' }
  }

  for (const key of Object.keys(node)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) {
      return { ok: false, path: `${path}.${key}`, message: `Unsupported JSON Schema keyword "${key}"` }
    }
  }

  if (Object.hasOwn(node, 'title')) {
    if (typeof node['title'] !== 'string' || node['title'].length > 200) {
      return { ok: false, path: `${path}.title`, message: 'title must be a string up to 200 characters' }
    }
    if (containsMiniAppBidiControl(node['title'])) {
      return { ok: false, path: `${path}.title`, message: 'title cannot contain Unicode bidirectional control characters' }
    }
  }
  if (Object.hasOwn(node, 'description')) {
    if (typeof node['description'] !== 'string' || node['description'].length > 500) {
      return { ok: false, path: `${path}.description`, message: 'description must be a string up to 500 characters' }
    }
    if (containsMiniAppBidiControl(node['description'])) {
      return {
        ok: false,
        path: `${path}.description`,
        message: 'description cannot contain Unicode bidirectional control characters'
      }
    }
  }

  if (Object.hasOwn(node, 'type')) {
    const rawType = node['type']
    if (typeof rawType === 'string') {
      if (!ALLOWED_SCHEMA_TYPES.has(rawType)) {
        return { ok: false, path: `${path}.type`, message: `Unsupported type "${rawType}"` }
      }
    } else if (Array.isArray(rawType)) {
      if (rawType.length === 0 || rawType.length > ALLOWED_SCHEMA_TYPES.size) {
        return { ok: false, path: `${path}.type`, message: 'type array must contain 1..7 valid types' }
      }
      const seen = new Set<string>()
      for (const item of rawType) {
        if (typeof item !== 'string' || !ALLOWED_SCHEMA_TYPES.has(item) || seen.has(item)) {
          return { ok: false, path: `${path}.type`, message: 'type array must contain unique valid JSON types' }
        }
        seen.add(item)
      }
    } else {
      return { ok: false, path: `${path}.type`, message: 'type must be a string or array of strings' }
    }
  }

  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    if (Object.hasOwn(node, key) && !isFiniteNumber(node[key])) {
      return { ok: false, path: `${path}.${key}`, message: `${key} must be a finite number` }
    }
  }
  if (isFiniteNumber(node['minimum']) && isFiniteNumber(node['maximum']) && node['minimum'] > node['maximum']) {
    return { ok: false, path, message: 'minimum cannot exceed maximum' }
  }
  if (
    isFiniteNumber(node['exclusiveMinimum']) &&
    isFiniteNumber(node['exclusiveMaximum']) &&
    node['exclusiveMinimum'] >= node['exclusiveMaximum']
  ) {
    return { ok: false, path, message: 'exclusiveMinimum must be strictly less than exclusiveMaximum' }
  }

  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (Object.hasOwn(node, key) && !isNonNegativeInteger(node[key])) {
      return { ok: false, path: `${path}.${key}`, message: `${key} must be a non-negative integer` }
    }
  }
  if (isNonNegativeInteger(node['minLength']) && isNonNegativeInteger(node['maxLength']) && node['minLength'] > node['maxLength']) {
    return { ok: false, path, message: 'minLength cannot exceed maxLength' }
  }
  if (isNonNegativeInteger(node['minItems']) && isNonNegativeInteger(node['maxItems']) && node['minItems'] > node['maxItems']) {
    return { ok: false, path, message: 'minItems cannot exceed maxItems' }
  }

  let propertyNames: Set<string> | undefined
  if (Object.hasOwn(node, 'properties')) {
    const props = node['properties']
    if (!isPlainJsonObject(props)) {
      return { ok: false, path: `${path}.properties`, message: 'properties must be an object' }
    }
    const keys = Object.keys(props)
    if (keys.length > MINI_APP_SCHEMA_MAX_PROPERTIES) {
      return {
        ok: false,
        path: `${path}.properties`,
        message: `properties cannot exceed ${MINI_APP_SCHEMA_MAX_PROPERTIES} entries`
      }
    }
    propertyNames = new Set(keys)
    for (const key of keys) {
      if (key.length > 128) {
        return { ok: false, path: `${path}.properties`, message: 'property names cannot exceed 128 characters' }
      }
      if (containsMiniAppBidiControl(key)) {
        return {
          ok: false,
          path: `${path}.properties`,
          message: 'property names cannot contain Unicode bidirectional control characters'
        }
      }
      const child = checkSchemaNode(props[key], `${path}.properties.${key}`, depth + 1, budget)
      if (!child.ok) return child
    }
  }

  if (Object.hasOwn(node, 'required')) {
    const req = node['required']
    if (!Array.isArray(req) || req.length > MINI_APP_SCHEMA_MAX_PROPERTIES) {
      return { ok: false, path: `${path}.required`, message: 'required must be an array of property names' }
    }
    const seen = new Set<string>()
    for (const item of req) {
      if (typeof item !== 'string' || !item || item.length > 128 || seen.has(item)) {
        return { ok: false, path: `${path}.required`, message: 'required entries must be unique non-empty strings' }
      }
      if (propertyNames && !propertyNames.has(item)) {
        return { ok: false, path: `${path}.required`, message: `required property "${item}" is not declared in properties` }
      }
      seen.add(item)
    }
  }

  if (Object.hasOwn(node, 'additionalProperties')) {
    const ap = node['additionalProperties']
    if (typeof ap !== 'boolean') {
      const child = checkSchemaNode(ap, `${path}.additionalProperties`, depth + 1, budget)
      if (!child.ok) return child
    }
  }

  if (Object.hasOwn(node, 'items')) {
    const child = checkSchemaNode(node['items'], `${path}.items`, depth + 1, budget)
    if (!child.ok) return child
  }

  if (Object.hasOwn(node, 'enum')) {
    const en = node['enum']
    if (!Array.isArray(en) || en.length === 0 || en.length > MINI_APP_SCHEMA_MAX_ENUM_VALUES) {
      return {
        ok: false,
        path: `${path}.enum`,
        message: `enum must be a non-empty array of up to ${MINI_APP_SCHEMA_MAX_ENUM_VALUES} JSON values`
      }
    }
    for (const item of en) {
      if (!isJsonPrimitiveOrValue(item)) {
        return { ok: false, path: `${path}.enum`, message: 'enum entries must be bounded JSON values' }
      }
      if (containsBidiInJsonValue(item)) {
        return {
          ok: false,
          path: `${path}.enum`,
          message: 'enum entries cannot contain Unicode bidirectional control characters'
        }
      }
    }
  }

  if (Object.hasOwn(node, 'const')) {
    if (!isJsonPrimitiveOrValue(node['const'])) {
      return { ok: false, path: `${path}.const`, message: 'const must be a bounded JSON value' }
    }
    if (containsBidiInJsonValue(node['const'])) {
      return {
        ok: false,
        path: `${path}.const`,
        message: 'const cannot contain Unicode bidirectional control characters'
      }
    }
  }

  return { ok: true }
}

function matchesSingleType(type: string, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return false
  }
}

function formatReceived(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Validates a JSON value against a previously checked subset JSON Schema with
 * strict depth and node budgets.
 */
export function validateJsonValueAgainstSchema(
  schema: MiniAppJsonSchema,
  value: unknown
): SchemaCheckResult {
  if (!isJsonPrimitiveOrValue(value)) {
    return { ok: false, path: '$', message: 'Value must be a bounded, finite JSON value' }
  }
  const budget = { nodes: 0 }
  return validateNode(schema, value, '$', 0, budget)
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  depth: number,
  budget: { nodes: number }
): SchemaCheckResult {
  budget.nodes += 1
  if (depth > MINI_APP_VALUE_MAX_DEPTH || budget.nodes > MINI_APP_VALUE_MAX_NODES) {
    return { ok: false, path, message: 'Value exceeds maximum nesting depth or complexity' }
  }

  if (Object.hasOwn(schema, 'type')) {
    const rawType = schema['type']
    const types = Array.isArray(rawType) ? (rawType as string[]) : [rawType as string]
    if (!types.some((t) => matchesSingleType(t, value))) {
      return {
        ok: false,
        path,
        message: `Expected type ${types.join(' | ')}, received ${formatReceived(value)}`
      }
    }
  }

  if (Object.hasOwn(schema, 'const') && !jsonDeepEqual(schema['const'], value)) {
    return { ok: false, path, message: 'Value does not match required const' }
  }

  if (Object.hasOwn(schema, 'enum')) {
    const en = schema['enum'] as unknown[]
    if (!en.some((candidate) => jsonDeepEqual(candidate, value))) {
      return { ok: false, path, message: 'Value is not one of the allowed enum values' }
    }
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, path, message: 'Number must be finite' }
    }
    if (isFiniteNumber(schema['minimum']) && value < schema['minimum']) {
      return { ok: false, path, message: `Number must be >= ${schema['minimum']}` }
    }
    if (isFiniteNumber(schema['maximum']) && value > schema['maximum']) {
      return { ok: false, path, message: `Number must be <= ${schema['maximum']}` }
    }
    if (isFiniteNumber(schema['exclusiveMinimum']) && value <= schema['exclusiveMinimum']) {
      return { ok: false, path, message: `Number must be > ${schema['exclusiveMinimum']}` }
    }
    if (isFiniteNumber(schema['exclusiveMaximum']) && value >= schema['exclusiveMaximum']) {
      return { ok: false, path, message: `Number must be < ${schema['exclusiveMaximum']}` }
    }
  }

  if (typeof value === 'string') {
    if (isNonNegativeInteger(schema['minLength']) || isNonNegativeInteger(schema['maxLength'])) {
      const len = unicodeLength(value)
      if (isNonNegativeInteger(schema['minLength']) && len < schema['minLength']) {
        return { ok: false, path, message: `String length must be >= ${schema['minLength']}` }
      }
      if (isNonNegativeInteger(schema['maxLength']) && len > schema['maxLength']) {
        return { ok: false, path, message: `String length must be <= ${schema['maxLength']}` }
      }
    }
  }

  if (Array.isArray(value)) {
    if (isNonNegativeInteger(schema['minItems']) && value.length < schema['minItems']) {
      return { ok: false, path, message: `Array must contain at least ${schema['minItems']} items` }
    }
    if (isNonNegativeInteger(schema['maxItems']) && value.length > schema['maxItems']) {
      return { ok: false, path, message: `Array must contain at most ${schema['maxItems']} items` }
    }
    if (isPlainJsonObject(schema['items'])) {
      for (let i = 0; i < value.length; i++) {
        const child = validateNode(schema['items'], value[i], `${path}[${i}]`, depth + 1, budget)
        if (!child.ok) return child
      }
    }
  } else if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (Array.isArray(schema['required'])) {
      for (const reqKey of schema['required'] as string[]) {
        if (!Object.hasOwn(obj, reqKey)) {
          return { ok: false, path: `${path}.${reqKey}`, message: `Missing required property "${reqKey}"` }
        }
      }
    }
    const props = isPlainJsonObject(schema['properties']) ? schema['properties'] : undefined
    const ap = schema['additionalProperties']
    for (const key of Object.keys(obj)) {
      if (props && Object.hasOwn(props, key) && isPlainJsonObject(props[key])) {
        const child = validateNode(props[key], obj[key], `${path}.${key}`, depth + 1, budget)
        if (!child.ok) return child
      } else if (ap === false) {
        return { ok: false, path: `${path}.${key}`, message: `Unexpected additional property "${key}"` }
      } else if (isPlainJsonObject(ap)) {
        const child = validateNode(ap, obj[key], `${path}.${key}`, depth + 1, budget)
        if (!child.ok) return child
      }
    }
  }

  return { ok: true }
}
