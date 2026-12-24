import { createId } from '@shared/id'
import {
  PROMPT_TEMPLATE_IMPORT_MAX_BYTES,
  PROMPT_TEMPLATE_MAX_COUNT,
  isValidPromptTemplateId,
  migrateLegacyPromptTemplates,
  promptUtf8ByteLength,
  sanitizePromptTemplatesStateView,
  sanitizeStoredPromptTemplate,
  validatePromptTemplateDraft,
  type PromptTemplate,
  type PromptTemplateDraft,
  type PromptTemplatesRequest,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { getBridge } from '@/lib/bridge'
import type { Locale } from './prefsStore'

export {
  expandPromptTemplate,
  extractPromptTemplateVariables,
  fillPromptTemplate,
  filterPromptTemplates,
  parseSlashQuery,
  PROMPT_TEMPLATE_BODY_MAX_BYTES,
  PROMPT_TEMPLATE_CATEGORY_MAX,
  PROMPT_TEMPLATE_DESCRIPTION_MAX,
  PROMPT_TEMPLATE_MAX_COUNT,
  PROMPT_TEMPLATE_MAX_VARIABLES,
  PROMPT_TEMPLATE_TITLE_MAX,
  PROMPT_TEMPLATE_TRIGGER_MAX,
  type PromptTemplate,
  type PromptTemplateDraft,
  type SlashQuery
} from '@shared/promptTemplates'

/** Legacy renderer-local storage key; migrated into the main-process `0600` store on first desktop launch. */
export const LEGACY_PROMPT_STORAGE_KEY = 'bothub-prompts'
/** Raw pre-migration payload preserved when any legacy entry had to be clamped, skipped, or was unreadable. */
export const LEGACY_PROMPT_BACKUP_KEY = 'bothub-prompts.backup'

type Draft = PromptTemplateDraft

const starters: Array<{ trigger: string; title: string; category: string; body: string }> = [
  { trigger: 'review', title: '代码审查', category: '开发', body: '请审查以下代码，按严重程度列出问题、触发条件和修改建议，并指出缺少的测试。\n\n{{cursor}}' },
  { trigger: 'summarize', title: '结构化总结', category: '阅读', body: '请总结以下材料，分别列出核心结论、支持证据和待确认的问题。\n\n{{cursor}}' },
  { trigger: 'translate', title: '中英精准互译', category: '写作', body: '请将下文译为另一种语言（中文或英文），保留专业术语、语气和段落格式。\n\n{{cursor}}' },
  { trigger: 'explain', title: '原理解析', category: '学习', body: '请用一个具体例子解释以下概念，再说明它的工作原理和适用边界。\n\n{{cursor}}' },
  { trigger: 'plan', title: '实施计划', category: '规划', body: '今天是 {{date}}。请把以下目标拆成实施步骤，为每步列出依赖、交付物和验收条件。\n\n{{cursor}}' },
  { trigger: 'polish', title: '润色改写', category: '写作', body: '请润色以下文字，保留原意和事实，使表达简洁自然。直接给出改写稿。\n\n{{cursor}}' }
]

const STARTER_ID_PREFIX = 'starter-'

/** Simplified-Chinese starter defaults as seeded by `defaults()`, keyed by stable starter ID. */
const STARTER_DEFAULTS_ZH: Record<string, { title: string; category: string; body: string }> = Object.fromEntries(
  starters.map((s) => [STARTER_ID_PREFIX + s.trigger, { title: s.title, category: s.category, body: s.body }])
)

/** Japanese starter templates for the built-in prompt library (same triggers). */
export const STARTER_TEMPLATES_JA: Record<string, { title: string; category: string; body: string }> = {
  review: {
    title: 'コードレビュー',
    category: '開発',
    body: '以下のコードをレビューし、深刻度順に問題点・発生条件・修正案を挙げ、不足しているテストも指摘してください。\n\n{{cursor}}'
  },
  summarize: {
    title: '構造化要約',
    category: '読解',
    body: '以下の資料を要約し、中心的な結論・根拠・未確認の論点に分けて記載してください。\n\n{{cursor}}'
  },
  translate: {
    title: '中国語・英語の相互翻訳',
    category: '作文',
    body: '次の文を中国語または英語のもう一方の言語に翻訳し、専門用語・語調・段落構成を保ってください。\n\n{{cursor}}'
  },
  explain: {
    title: '原理解説',
    category: '学習',
    body: '具体例を1つ挙げて次の概念を説明し、その仕組みと適用範囲（限界）も説明してください。\n\n{{cursor}}'
  },
  plan: {
    title: '実施計画',
    category: '計画',
    body: '今日は {{date}} です。次の目標を実行手順に分解し、各手順の依存関係・成果物・受け入れ条件を示してください。\n\n{{cursor}}'
  },
  polish: {
    title: '文章の推敲',
    category: '作文',
    body: '次の文章を、元の意味と事実を保ったまま簡潔で自然な表現に推敲してください。書き換え後の文章だけを出力してください。\n\n{{cursor}}'
  }
}

/** Localize untouched built-in starter templates for the given UI locale (currently ja only). */
export function localizePromptTemplate(template: PromptTemplate, locale: Locale): PromptTemplate {
  if (locale !== 'ja' || !template.builtIn || !template.id.startsWith(STARTER_ID_PREFIX)) return template
  const starterKey = template.id.slice(STARTER_ID_PREFIX.length)
  const zh = Object.hasOwn(STARTER_DEFAULTS_ZH, template.id) ? STARTER_DEFAULTS_ZH[template.id] : undefined
  const ja = Object.hasOwn(STARTER_TEMPLATES_JA, starterKey) ? STARTER_TEMPLATES_JA[starterKey] : undefined
  if (!zh || !ja) return template
  const title = template.title === zh.title ? ja.title : template.title
  const category = template.category === zh.category ? ja.category : template.category
  const body = template.body === zh.body ? ja.body : template.body
  return title === template.title && category === template.category && body === template.body
    ? template
    : { ...template, title, category, body }
}

export function starterPromptTemplates(now = Date.now()): PromptTemplate[] {
  return starters.map((item) => ({
    ...item,
    id: STARTER_ID_PREFIX + item.trigger,
    pinned: false,
    builtIn: true,
    usageCount: 0,
    createdAt: now,
    updatedAt: now
  }))
}

function cleanDraft(draft: Draft): Draft {
  const parsed = validatePromptTemplateDraft(draft)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

export function exportPromptTemplatesJson(templates: readonly PromptTemplate[]): string {
  return JSON.stringify({ version: 1, templates }, null, 2)
}

function decodeTemplates(data: unknown): PromptTemplate[] {
  if (!Array.isArray(data)) throw new Error('Invalid prompt library file.')
  if (data.length > PROMPT_TEMPLATE_MAX_COUNT) {
    throw new Error(`Maximum of ${PROMPT_TEMPLATE_MAX_COUNT} templates exceeded.`)
  }
  const ids = new Set<string>()
  const triggers = new Set<string>()
  const templates: PromptTemplate[] = []
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid prompt library file.')
    const record = item as Record<string, unknown>
    const draft = cleanDraft({
      title: record['title'] as string,
      body: (record['body'] ?? record['content']) as string,
      ...(record['description'] !== undefined ? { description: record['description'] as string } : {}),
      ...(record['trigger'] !== undefined ? { trigger: record['trigger'] as string } : {}),
      ...(record['category'] !== undefined ? { category: record['category'] as string } : {})
    })
    if (draft.trigger && triggers.has(draft.trigger)) continue
    if (draft.trigger) triggers.add(draft.trigger)
    const baseId =
      isValidPromptTemplateId(record['id']) ? record['id'] : 'import-' + (draft.trigger ?? templates.length + 1)
    let id = baseId
    while (ids.has(id)) id += '-copy'
    ids.add(id)
    const sanitized = sanitizeStoredPromptTemplate({ ...record, ...draft, id }, 0)
    if (!sanitized) throw new Error('Invalid prompt library file.')
    templates.push(sanitized)
  }
  return templates
}

export function parseImportedPromptTemplates(rawJson: string): PromptTemplate[] {
  if (promptUtf8ByteLength(rawJson) > PROMPT_TEMPLATE_IMPORT_MAX_BYTES) {
    throw new Error('Prompt library file is too large.')
  }
  const parsed: unknown = JSON.parse(rawJson)
  if (Array.isArray(parsed)) return decodeTemplates(parsed)
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) {
    throw new Error('Unsupported prompt library format.')
  }
  return decodeTemplates((parsed as { templates?: unknown }).templates)
}

function backupLegacyPromptLibrary(raw: string): void {
  try {
    if (localStorage.getItem(LEGACY_PROMPT_BACKUP_KEY) === null) {
      localStorage.setItem(LEGACY_PROMPT_BACKUP_KEY, raw)
    }
  } catch {
    /* Storage may be unavailable or full; migration still proceeds. */
  }
}

/**
 * Read a pre-desktop library from `localStorage` for one-time migration into
 * the main process. Migrates per entry (clamping oversized fields, skipping
 * unusable entries, slicing to 200) and keeps the raw payload under
 * `LEGACY_PROMPT_BACKUP_KEY` whenever anything was altered or unreadable.
 * Returns `[]` for an intentionally emptied library so starters are not re-seeded,
 * and `null` only when no legacy library exists or the payload is unreadable.
 */
export function readLegacyPromptLibrary(): PromptTemplate[] | null {
  let raw: string | null
  try {
    raw = localStorage.getItem(LEGACY_PROMPT_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  let list: unknown
  try {
    const saved: unknown = JSON.parse(raw)
    list = (saved as { state?: { templates?: unknown } } | null)?.state?.templates
  } catch {
    backupLegacyPromptLibrary(raw)
    return null
  }
  if (!Array.isArray(list)) {
    backupLegacyPromptLibrary(raw)
    return null
  }
  const { templates, lossy } = migrateLegacyPromptTemplates(list)
  if (lossy) backupLegacyPromptLibrary(raw)
  return templates
}

export function clearLegacyPromptLibrary(): void {
  try {
    localStorage.removeItem(LEGACY_PROMPT_STORAGE_KEY)
  } catch {
    /* Storage may be unavailable. */
  }
}

export function clearLegacyPromptBackup(): void {
  try {
    localStorage.removeItem(LEGACY_PROMPT_BACKUP_KEY)
  } catch {
    /* Storage may be unavailable. */
  }
}

function availableTrigger(base: string, used: Set<string>): string {
  let trigger = base
  for (let suffix = 2; used.has(trigger); suffix++) trigger = `${base}-${suffix}`
  return trigger
}

function desktopBridge() {
  return getBridge()?.promptTemplates
}

interface PromptState {
  templates: PromptTemplate[]
  libraryOpen: boolean
  /** True once the desktop main-process store has hydrated (always true without a desktop bridge). */
  hydrated: boolean
  setLibraryOpen: (open: boolean) => void
  applyState: (view: PromptTemplatesStateView) => void
  save: (draft: Draft, id?: string) => void | Promise<void>
  remove: (id: string) => void | Promise<void>
  togglePin: (id: string) => void
  recordUse: (id: string) => void
  importJson: (json: string) => number
  restoreDefaults: () => void
  /** Factory reset: wipe the main-process `0600` file, local state and any legacy copy. */
  wipeAll: () => Promise<void>
}

export const usePromptStore = create<PromptState>()(
  persist(
    (set, get) => {
      const sync = (request: PromptTemplatesRequest, rollback?: PromptTemplate[]): Promise<void> | void => {
        const bridge = desktopBridge()
        if (!bridge) return
        return bridge
          .request(request)
          .then((view) => {
            get().applyState(view)
          })
          .catch((error: unknown) => {
            if (rollback) set({ templates: rollback })
            throw error
          })
      }

      const syncQuietly = (request: PromptTemplatesRequest): void => {
        const bridge = desktopBridge()
        if (!bridge) return
        void bridge
          .request(request)
          .then((view) => get().applyState(view))
          .catch(() => {
            /* Keep the optimistic local state usable if the main process is unavailable. */
          })
      }

      return {
        templates: starterPromptTemplates(),
        libraryOpen: false,
        hydrated: !desktopBridge(),
        setLibraryOpen: (libraryOpen) => set({ libraryOpen }),
        applyState: (view) => {
          const safe = sanitizePromptTemplatesStateView(view)
          if (!safe) return
          set({ templates: safe.templates, hydrated: true })
        },
        save: (draft, id) => {
          const cleaned = cleanDraft(draft)
          const previous = get().templates
          if (previous.some((t) => t.id !== id && cleaned.trigger && t.trigger === cleaned.trigger)) {
            throw new Error('This trigger is already in use.')
          }
          if (!id && previous.length >= PROMPT_TEMPLATE_MAX_COUNT) {
            throw new Error(`Maximum of ${PROMPT_TEMPLATE_MAX_COUNT} templates reached`)
          }
          const now = Date.now()
          if (id) {
            set({
              templates: previous.map((t) =>
                t.id === id
                  ? {
                      ...t,
                      title: cleaned.title,
                      body: cleaned.body,
                      description: cleaned.description,
                      trigger: cleaned.trigger,
                      category: cleaned.category,
                      updatedAt: now
                    }
                  : t
              )
            })
            return sync({ op: 'update', id, draft: cleaned }, previous)
          }
          const created: PromptTemplate = {
            id: createId('prompt'),
            ...cleaned,
            pinned: false,
            usageCount: 0,
            createdAt: now,
            updatedAt: now
          }
          set({ templates: [...previous, created] })
          return sync({ op: 'create', draft: cleaned }, previous)
        },
        remove: (id) => {
          const previous = get().templates
          set({ templates: previous.filter((t) => t.id !== id) })
          return sync({ op: 'delete', id }, previous)
        },
        togglePin: (id) => {
          set((s) => ({
            templates: s.templates.map((t) => (t.id === id ? { ...t, pinned: !t.pinned, updatedAt: Date.now() } : t))
          }))
          syncQuietly({ op: 'togglePin', id })
        },
        recordUse: (id) => {
          set((s) => ({
            templates: s.templates.map((t) => (t.id === id ? { ...t, usageCount: (t.usageCount ?? 0) + 1 } : t))
          }))
          syncQuietly({ op: 'recordUse', id })
        },
        importJson: (json) => {
          const incoming = parseImportedPromptTemplates(json)
          const existing = get().templates
          const triggers = new Set(existing.map((t) => t.trigger).filter(Boolean))
          const room = Math.max(0, PROMPT_TEMPLATE_MAX_COUNT - existing.length)
          const additions = incoming
            .filter((t) => !t.trigger || !triggers.has(t.trigger))
            .slice(0, room)
            .map((t) => {
              if (t.trigger) triggers.add(t.trigger)
              return { ...t, id: createId('prompt'), builtIn: false }
            })
          if (additions.length) {
            set({ templates: [...existing, ...additions] })
            syncQuietly({
              op: 'import',
              templates: additions.map(({ title, body, description, trigger, category }) => ({
                title,
                body,
                ...(description ? { description } : {}),
                ...(trigger ? { trigger } : {}),
                ...(category ? { category } : {})
              }))
            })
          }
          return additions.length
        },
        restoreDefaults: () => {
          const custom = get().templates.filter((t) => !t.builtIn)
          const used = new Set(custom.map((t) => t.trigger).filter((t): t is string => Boolean(t)))
          const room = Math.max(0, PROMPT_TEMPLATE_MAX_COUNT - custom.length)
          const restored = starterPromptTemplates()
            .slice(0, room)
            .map((t) => ({ ...t, trigger: availableTrigger(t.trigger!, used) }))
          const next = [...restored, ...custom]
          set({ templates: next })
          syncQuietly({ op: 'replaceAll', templates: next })
        },
        wipeAll: async () => {
          const bridge = desktopBridge()
          if (bridge) {
            const view = await bridge.request({ op: 'wipe' })
            get().applyState(view)
          } else {
            set({ templates: [], hydrated: true })
          }
          clearLegacyPromptLibrary()
          clearLegacyPromptBackup()
        }
      }
    },
    {
      name: LEGACY_PROMPT_STORAGE_KEY,
      partialize: ({ templates }) => ({ templates }),
      storage: createJSONStorage(() => ({
        getItem(key) {
          // When the desktop bridge owns persistence, the main-process 0600 file is the source of truth.
          if (desktopBridge()) return null
          try {
            return localStorage.getItem(key)
          } catch {
            return null
          }
        },
        setItem(key, value) {
          if (desktopBridge()) return
          try {
            localStorage.setItem(key, value)
          } catch {
            /* Keep the current session usable. */
          }
        },
        removeItem(key) {
          try {
            localStorage.removeItem(key)
          } catch {
            /* Storage may be unavailable. */
          }
        }
      })),
      merge: (saved, state) => {
        if (desktopBridge()) return state
        if (!saved || typeof saved !== 'object' || !('templates' in saved)) return state
        const list = (saved as { templates: unknown }).templates
        if (!Array.isArray(list)) return state
        const { templates } = migrateLegacyPromptTemplates(list)
        // An intentionally emptied library stays empty; a wholly unreadable one keeps starter defaults.
        if (list.length > 0 && templates.length === 0) return state
        return { ...state, templates }
      }
    }
  )
)
