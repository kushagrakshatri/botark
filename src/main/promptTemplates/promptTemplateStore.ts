import { chmodSync, existsSync, rmSync } from 'node:fs'
import { createId } from '@shared/id'
import {
  PROMPT_TEMPLATE_MAX_COUNT,
  normalizePromptTemplatesDocument,
  validatePromptTemplateDraft,
  type PromptTemplate,
  type PromptTemplateDraft,
  type PromptTemplatesDocument,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

export interface PromptTemplateStoreOptions {
  filePath: string
  now?: () => number
}

function cloneTemplate(template: PromptTemplate): PromptTemplate {
  return { ...template }
}

/**
 * Main-process owner of the prompt template library. Persists atomically with
 * mode `0600`; a corrupt file is moved aside by `readJsonFile` and the store
 * recovers empty instead of throwing. Every mutation re-validates its input.
 */
export class PromptTemplateStore {
  private readonly filePath: string
  private readonly now: () => number
  private doc: PromptTemplatesDocument

  constructor(options: PromptTemplateStoreOptions) {
    this.filePath = options.filePath
    this.now = options.now ?? Date.now
    this.doc = this.load()
  }

  private load(): PromptTemplatesDocument {
    const raw = readJsonFile<unknown>(
      this.filePath,
      null,
      (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
    )
    if (raw !== null && process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    return normalizePromptTemplatesDocument(raw, { nowMs: this.now() })
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.doc, 0o600)
  }

  private assertValidDraft(raw: unknown): PromptTemplateDraft {
    const parsed = validatePromptTemplateDraft(raw)
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.value
  }

  private assertTriggerAvailable(trigger: string | undefined, exceptId?: string): void {
    if (!trigger) return
    if (this.doc.templates.some((item) => item.id !== exceptId && item.trigger === trigger)) {
      throw new Error('This trigger is already in use.')
    }
  }

  snapshot(): PromptTemplatesStateView {
    return {
      seeded: this.doc.seeded,
      templates: this.doc.templates.map(cloneTemplate)
    }
  }

  get templates(): readonly PromptTemplate[] {
    return this.doc.templates
  }

  get(id: string): PromptTemplate | undefined {
    const found = this.doc.templates.find((item) => item.id === id)
    return found ? cloneTemplate(found) : undefined
  }

  create(rawDraft: unknown, id = createId('prompt')): PromptTemplate {
    const draft = this.assertValidDraft(rawDraft)
    if (this.doc.templates.length >= PROMPT_TEMPLATE_MAX_COUNT) {
      throw new Error(`Maximum of ${PROMPT_TEMPLATE_MAX_COUNT} templates reached`)
    }
    this.assertTriggerAvailable(draft.trigger)
    const now = this.now()
    const item: PromptTemplate = {
      id,
      ...draft,
      pinned: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now
    }
    this.doc.templates.push(item)
    this.doc.seeded = true
    this.persist()
    return cloneTemplate(item)
  }

  update(id: string, rawDraft: unknown): PromptTemplate {
    const draft = this.assertValidDraft(rawDraft)
    const index = this.doc.templates.findIndex((item) => item.id === id)
    const prev = this.doc.templates[index]
    if (!prev) throw new Error('Template not found')
    this.assertTriggerAvailable(draft.trigger, id)
    const next: PromptTemplate = {
      ...prev,
      title: draft.title,
      body: draft.body,
      description: draft.description,
      trigger: draft.trigger,
      category: draft.category,
      updatedAt: this.now()
    }
    this.doc.templates[index] = next
    this.persist()
    return cloneTemplate(next)
  }

  delete(id: string): boolean {
    const index = this.doc.templates.findIndex((item) => item.id === id)
    if (index < 0) return false
    this.doc.templates.splice(index, 1)
    this.persist()
    return true
  }

  togglePin(id: string): PromptTemplate {
    const index = this.doc.templates.findIndex((item) => item.id === id)
    const prev = this.doc.templates[index]
    if (!prev) throw new Error('Template not found')
    const next: PromptTemplate = { ...prev, pinned: !prev.pinned, updatedAt: this.now() }
    this.doc.templates[index] = next
    this.persist()
    return cloneTemplate(next)
  }

  recordUse(id: string): PromptTemplate | null {
    const index = this.doc.templates.findIndex((item) => item.id === id)
    const prev = this.doc.templates[index]
    if (!prev) return null
    const next: PromptTemplate = { ...prev, usageCount: (prev.usageCount ?? 0) + 1 }
    this.doc.templates[index] = next
    this.persist()
    return cloneTemplate(next)
  }

  /** Add validated drafts, skipping triggers already in use and stopping at the 200-template cap. */
  importMany(rawDrafts: readonly unknown[]): number {
    const triggers = new Set(this.doc.templates.map((item) => item.trigger).filter(Boolean))
    let added = 0
    const now = this.now()
    for (const raw of rawDrafts) {
      if (this.doc.templates.length >= PROMPT_TEMPLATE_MAX_COUNT) break
      const draft = this.assertValidDraft(raw)
      if (draft.trigger && triggers.has(draft.trigger)) continue
      if (draft.trigger) triggers.add(draft.trigger)
      this.doc.templates.push({
        id: createId('prompt'),
        ...draft,
        pinned: false,
        usageCount: 0,
        createdAt: now,
        updatedAt: now
      })
      added++
    }
    if (added > 0) {
      this.doc.seeded = true
      this.persist()
    }
    return added
  }

  /** Replace the whole library (first-run seeding / legacy localStorage migration). */
  replaceAll(templates: readonly PromptTemplate[]): void {
    const doc = normalizePromptTemplatesDocument({ version: 1, seeded: true, templates }, { nowMs: this.now() })
    this.doc = { ...doc, seeded: true }
    this.persist()
  }

  /**
   * Factory reset: drop every template and remove the file from disk. If the
   * unlink fails (e.g. a transient lock), overwrite with an empty document so
   * no template content survives.
   */
  wipe(): void {
    this.doc = { version: 1, seeded: false, templates: [] }
    try {
      rmSync(this.filePath, { force: true })
    } catch {
      /* fall through to overwrite */
    }
    if (existsSync(this.filePath)) this.persist()
  }
}
