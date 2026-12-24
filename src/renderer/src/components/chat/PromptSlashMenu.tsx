import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { Braces, Pin, Slash } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { MENU_SURFACE } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { useOverlayLock } from '@/lib/overlay'
import { useLocale, useT } from '@/lib/i18n'
import { promptTemplateUsesClipboard } from '@shared/promptTemplates'
import {
  extractPromptTemplateVariables,
  fillPromptTemplate,
  filterPromptTemplates,
  localizePromptTemplate,
  parseSlashQuery,
  usePromptStore,
  type PromptTemplate,
  type SlashQuery
} from '@/store/promptStore'

const POPUP_LIMIT = 50

interface FillSession {
  template: PromptTemplate
  range: SlashQuery
  baseText: string
  caretStart: number
  caretEnd: number
  variables: string[]
}

function isImeKey(e: KeyboardEvent<HTMLElement>, composing: boolean): boolean {
  return composing || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
}

export function usePromptSlashMenu(
  ref: RefObject<HTMLTextAreaElement | null>,
  text: string,
  setText: (text: string) => void,
  resize: () => void,
  botName: string,
  blocked = false,
  /** Per-chat / per-room draft identity: switching it discards any open menu or fill form. */
  scopeKey?: string
) {
  const t = useT()
  const locale = useLocale()
  const id = useId()
  const templates = usePromptStore((s) => s.templates)
  const localizedTemplates = useMemo(
    () => templates.map((item) => localizePromptTemplate(item, locale)),
    [templates, locale]
  )
  const [session, setSession] = useState<{ text: string; range: SlashQuery } | null>(null)
  const [fill, setFill] = useState<FillSession | null>(null)
  const [index, setIndex] = useState(0)
  const lastSelection = useRef('')
  const composing = useRef(false)
  const revision = useRef(0)
  const range = !blocked && session?.text === text ? session.range : null
  // Discard a pending fill form if the underlying draft changed (chat switch, external append).
  const activeFill = fill && fill.baseText === text ? fill : null
  useOverlayLock(Boolean(range || activeFill))
  const items = useMemo(
    () => (range ? filterPromptTemplates(localizedTemplates, range.query, POPUP_LIMIT) : []),
    [range, localizedTemplates]
  )
  const active = Math.min(index, items.length) // The final row opens the library.

  const close = () => {
    revision.current++
    setSession(null)
  }
  const closeFill = (restoreCaret = false) => {
    const current = fill
    setFill(null)
    const el = ref.current
    if (!restoreCaret || !el) return
    el.focus()
    const start = Math.min(current?.caretStart ?? el.value.length, el.value.length)
    const end = Math.min(current?.caretEnd ?? start, el.value.length)
    el.setSelectionRange(start, end)
  }

  // Draft isolation: never carry a pending slash menu or fill form across chats/rooms.
  const previousScope = useRef(scopeKey)
  useEffect(() => {
    if (previousScope.current === scopeKey) return
    previousScope.current = scopeKey
    revision.current++
    lastSelection.current = ''
    setSession(null)
    setFill(null)
    setIndex(0)
  }, [scopeKey])

  const sync = (el: HTMLTextAreaElement) => {
    const selection = JSON.stringify([el.value, el.selectionStart, el.selectionEnd])
    if (selection === lastSelection.current || composing.current) return
    lastSelection.current = selection
    revision.current++
    const match = el.selectionStart === el.selectionEnd && parseSlashQuery(el.value, el.selectionStart)
    setSession(match ? { text: el.value, range: match } : null)
    setIndex(0)
  }

  const insert = async (template: PromptTemplate, target: SlashQuery, baseText: string, values: Record<string, string>) => {
    const el = ref.current
    if (!el) return
    const request = ++revision.current
    let clipboard = ''
    if (promptTemplateUsesClipboard(template.body)) {
      try {
        clipboard = await navigator.clipboard.readText()
      } catch {
        /* Leave the unavailable value empty. */
      }
    }
    // Bail out if the composer changed (e.g. switched chat/room) while awaiting the clipboard.
    if (revision.current !== request || el !== ref.current || el.value !== baseText) return
    const date = new Date().toLocaleDateString('sv-SE')
    const expanded = fillPromptTemplate(template.body, values, { botName, clipboard, date })
    const value = baseText.slice(0, target.replaceStart) + expanded.text + baseText.slice(target.replaceEnd)
    const caret = target.replaceStart + expanded.cursorOffset
    flushSync(() => {
      setSession(null)
      setFill(null)
      setText(value)
    })
    lastSelection.current = JSON.stringify([value, caret, caret])
    el.focus()
    el.setSelectionRange(caret, caret)
    resize()
    usePromptStore.getState().recordUse(template.id)
  }

  const pick = (template: PromptTemplate) => {
    const el = ref.current
    if (!el || !range) return
    const variables = extractPromptTemplateVariables(template.body)
    if (variables.length === 0) {
      void insert(template, range, text, {})
      return
    }
    // Templates with {{variables}} open an inline fill form first; nothing is inserted or sent yet.
    setFill({
      template,
      range,
      baseText: text,
      caretStart: el.selectionStart,
      caretEnd: el.selectionEnd,
      variables
    })
    close()
  }

  const manage = () => {
    close()
    setFill(null)
    usePromptStore.getState().setLibraryOpen(true)
  }
  const handleKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeKey(e, composing.current)) return true
    if (!range) return false
    // Zero matches (only the "Manage" row is listed): let Enter send the literal text, like the room @ menu.
    if (items.length === 0 && (e.key === 'Enter' || e.key === 'Tab')) {
      close()
      return false
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + items.length + 1) % (items.length + 1))
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      if (items[active]) pick(items[active])
      else manage()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else return false
    return true
  }

  return {
    textareaProps: {
      onSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => sync(e.currentTarget),
      onBlur: close,
      onCompositionStart: () => {
        composing.current = true
        close()
      },
      onCompositionEnd: (e: React.CompositionEvent<HTMLTextAreaElement>) => {
        composing.current = false
        lastSelection.current = ''
        sync(e.currentTarget)
      },
      'aria-autocomplete': 'list' as const,
      'aria-controls': range ? id : undefined,
      'aria-activedescendant': range ? id + '-' + active : undefined
    },
    sync,
    handleKey,
    menu: range ? (
      <PromptSlashMenu id={id} items={items} active={active} select={setIndex} pick={pick} manage={manage} />
    ) : activeFill ? (
      <PromptVariableFillForm
        session={activeFill}
        onCancel={() => closeFill(true)}
        onSubmit={(values) => void insert(activeFill.template, activeFill.range, activeFill.baseText, values)}
      />
    ) : null,
    button: (
      <IconButton
        label={t('Prompt templates (/)')}
        disabled={blocked}
        aria-expanded={Boolean(range)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          const el = ref.current
          if (!el) return
          if (range) {
            close()
            return
          }
          el.focus()
          const match = el.selectionStart === el.selectionEnd && parseSlashQuery(text, el.selectionStart)
          setSession({ text, range: match || { query: '', replaceStart: el.selectionStart, replaceEnd: el.selectionEnd } })
          setIndex(0)
        }}
      >
        <Slash />
      </IconButton>
    )
  }
}

function PromptSlashMenu({ id, items, active, select, pick, manage }: {
  id: string
  items: PromptTemplate[]
  active: number
  select: (index: number) => void
  pick: (template: PromptTemplate) => void
  manage: () => void
}) {
  const t = useT()
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector?.('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active])
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label={t('Prompt templates')}
      onMouseDown={(e) => e.preventDefault()}
      className={cn('absolute bottom-full left-2 z-30 mb-2 w-[min(24rem,95%)] p-1.5', MENU_SURFACE)}
    >
      <div className="max-h-[min(36vh,16rem)] overflow-y-auto">
        {items.map((item, i) => {
          const hasVariables = extractPromptTemplateVariables(item.body).length > 0
          return (
            <button
              key={item.id}
              id={id + '-' + i}
              type="button"
              tabIndex={-1}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => select(i)}
              onClick={() => pick(item)}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-ink',
                i === active && 'bg-hover'
              )}
            >
              {item.trigger && <span className="max-w-[38%] shrink-0 truncate font-mono text-accent-600">/{item.trigger}</span>}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{item.title}</span>
                {item.description && <span className="block truncate text-[11.5px] text-ink-muted">{item.description}</span>}
              </span>
              {hasVariables && (
                <Braces className="size-3 shrink-0 text-ink-muted" aria-label={t('Has variables to fill')} />
              )}
              {item.pinned && <Pin className="size-3 shrink-0 text-ink-muted" aria-label={t('Pinned')} />}
            </button>
          )
        })}
        {!items.length && <p className="p-2 text-xs text-ink-muted">{t('No matching templates')}</p>}
      </div>
      <button
        id={id + '-' + items.length}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={active === items.length}
        onMouseEnter={() => select(items.length)}
        onClick={manage}
        className={cn(
          'mt-1 w-full border-t border-line px-2.5 py-2 text-left text-xs text-ink-secondary',
          active === items.length && 'bg-hover'
        )}
      >
        {t('Manage prompt templates…')}
      </button>
    </div>
  )
}

/**
 * Inline form shown when a picked template contains `{{variable}}` placeholders.
 * Submitting only writes into the composer draft and places the caret; it never sends.
 */
function PromptVariableFillForm({ session, onCancel, onSubmit }: {
  session: FillSession
  onCancel: () => void
  onSubmit: (values: Record<string, string>) => void
}) {
  const t = useT()
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(session.variables.map((name) => [name, '']))
  )
  const inputs = useRef<Array<HTMLInputElement | null>>([])
  const composing = useRef(false)

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    onSubmit(values)
  }

  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>, index: number) => {
    if (isImeKey(event, composing.current)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const next = index + (event.shiftKey ? -1 : 1)
      if (next >= 0 && next < session.variables.length) inputs.current[next]?.focus()
      else if (!event.shiftKey) submit()
    }
  }

  return (
    <form
      role="dialog"
      aria-label={t('Fill in template variables')}
      onSubmit={submit}
      onCompositionStart={() => {
        composing.current = true
      }}
      onCompositionEnd={() => {
        composing.current = false
      }}
      className={cn('absolute bottom-full left-2 z-30 mb-2 w-[min(26rem,95%)] space-y-2.5 p-3', MENU_SURFACE)}
    >
      <div className="min-w-0">
        <p className="truncate text-[13px] font-medium text-ink">{session.template.title}</p>
        <p className="text-[11.5px] text-ink-muted">{t('Fill in the values below, then review the draft before sending.')}</p>
      </div>
      <div className="max-h-[min(36vh,15rem)] space-y-2 overflow-y-auto pr-0.5">
        {session.variables.map((name, index) => (
          <label key={name} className="block text-xs text-ink-secondary">
            <span className="font-mono text-ink">{name}</span>
            <input
              ref={(el) => {
                inputs.current[index] = el
              }}
              autoFocus={index === 0}
              aria-label={t('Value for {name}', { name })}
              placeholder={t('Value for {name}', { name })}
              value={values[name] ?? ''}
              onChange={(e) => setValues((prev) => ({ ...prev, [name]: e.target.value }))}
              onKeyDown={(e) => onFieldKeyDown(e, index)}
              className="mt-1 w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-accent-600"
            />
          </label>
        ))}
      </div>
      <div className="flex justify-end gap-2 pt-0.5">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button size="sm" variant="primary" type="submit">
          {t('Insert into draft')}
        </Button>
      </div>
    </form>
  )
}
