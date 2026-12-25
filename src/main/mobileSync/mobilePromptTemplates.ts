import {
  MOBILE_PROMPT_TEMPLATES_MAX_COUNT,
  MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES,
  type MobilePromptTemplate
} from '@shared/mobileSync'
import {
  clampPromptTextBytes,
  extractPromptTemplateVariables,
  PROMPT_TEMPLATE_CATEGORY_MAX,
  PROMPT_TEMPLATE_DESCRIPTION_MAX,
  PROMPT_TEMPLATE_ID_MAX,
  PROMPT_TEMPLATE_MAX_VARIABLES,
  PROMPT_TEMPLATE_TITLE_MAX,
  PROMPT_TEMPLATE_TRIGGER_MAX,
  type PromptTemplate
} from '@shared/promptTemplates'
import { toWellFormedText } from '@shared/transcriptExport'

function clampCodePoints(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

function optionalField(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = clampCodePoints(toWellFormedText(raw).trim(), max)
  return cleaned || undefined
}

/**
 * Whitelist projection from a stored template to the mobile wire shape. Drops internal
 * metadata (`pinned`, `usageCount`, `builtIn`, `createdAt`) and never carries file paths.
 */
export function toMobilePromptTemplate(template: PromptTemplate): MobilePromptTemplate {
  const body = clampPromptTextBytes(template.body, MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES)
  const description = optionalField(template.description, PROMPT_TEMPLATE_DESCRIPTION_MAX)
  const trigger = optionalField(template.trigger, PROMPT_TEMPLATE_TRIGGER_MAX)
  const category = optionalField(template.category, PROMPT_TEMPLATE_CATEGORY_MAX)
  return {
    id: clampCodePoints(toWellFormedText(template.id).trim(), PROMPT_TEMPLATE_ID_MAX),
    title: clampCodePoints(toWellFormedText(template.title).trim(), PROMPT_TEMPLATE_TITLE_MAX),
    ...(description ? { description } : {}),
    ...(trigger ? { trigger } : {}),
    ...(category ? { category } : {}),
    body,
    variables: extractPromptTemplateVariables(body).slice(0, PROMPT_TEMPLATE_MAX_VARIABLES),
    updatedAt: Number.isFinite(template.updatedAt) ? template.updatedAt : 0
  }
}

export function toMobilePromptTemplates(templates: readonly PromptTemplate[]): MobilePromptTemplate[] {
  return templates.slice(0, MOBILE_PROMPT_TEMPLATES_MAX_COUNT).map(toMobilePromptTemplate)
}

/**
 * Defensive whitelist for whatever a `listPromptTemplates` provider returns: re-projects every
 * entry through `toMobilePromptTemplate`, recomputes `variables`, drops entries without a usable
 * id/title, and caps the list at `MOBILE_PROMPT_TEMPLATES_MAX_COUNT`.
 */
export function sanitizeMobilePromptTemplates(raw: unknown): MobilePromptTemplate[] {
  if (!Array.isArray(raw)) return []
  const out: MobilePromptTemplate[] = []
  for (const item of raw) {
    if (out.length >= MOBILE_PROMPT_TEMPLATES_MAX_COUNT) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec['id'] !== 'string' || typeof rec['title'] !== 'string' || typeof rec['body'] !== 'string') continue
    const projected = toMobilePromptTemplate({
      id: rec['id'],
      title: rec['title'],
      body: rec['body'],
      ...(typeof rec['description'] === 'string' ? { description: rec['description'] } : {}),
      ...(typeof rec['trigger'] === 'string' ? { trigger: rec['trigger'] } : {}),
      ...(typeof rec['category'] === 'string' ? { category: rec['category'] } : {}),
      createdAt: 0,
      updatedAt: typeof rec['updatedAt'] === 'number' ? rec['updatedAt'] : 0
    })
    if (!projected.id || !projected.title) continue
    out.push(projected)
  }
  return out
}
