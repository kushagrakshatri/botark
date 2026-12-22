import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Check, Clock3, KeyRound, Loader2, Lock, TriangleAlert, X } from 'lucide-react'
import type {
  DsBotSecretMetadataView,
  DsBotSecretRequestView,
  DsBotSecretScopeChoice
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { findDsBotSavedSecret, formatDsBotSecretScope } from '@/workspace/dsBotSecretDecisionSource'

export const DS_BOT_SECRET_MIN_LENGTH = 4
const MAX_OP_REF_LENGTH = 512
const OP_REF_RE = /^op:\/\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+(?:\/[A-Za-z0-9._:@+-]+)?$/

export function isValidOpRef(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_OP_REF_LENGTH || !OP_REF_RE.test(trimmed)) return false
  return !trimmed.slice(5).split('/').some((seg) => seg === '.' || seg === '..')
}

export interface DsBotSecretCardProps {
  request: DsBotSecretRequestView
  savedSecret?: DsBotSecretMetadataView
  secretShellMode?: 'env' | 'file'
  locked?: boolean
  readOnly?: boolean
  busyOp?: string
  errorMessage?: string
  compact?: boolean
  bots?: readonly Bot[]
  onFill: (value: string, scope: DsBotSecretScopeChoice) => Promise<{ ok: boolean; message?: string }>
  onFillReference?: (reference: string, scope: DsBotSecretScopeChoice) => Promise<{ ok: boolean; message?: string }>
  onAllow: () => Promise<unknown>
  onCancel: () => Promise<unknown>
}

const NO_BOTS: readonly Bot[] = []

export const DsBotSecretCard = memo(function DsBotSecretCard({
  request,
  savedSecret,
  secretShellMode = 'env',
  locked = false,
  readOnly = false,
  busyOp,
  errorMessage,
  compact = false,
  bots = NO_BOTS,
  onFill,
  onFillReference,
  onAllow,
  onCancel
}: DsBotSecretCardProps) {
  const t = useT()
  const noteId = useId()
  const [value, setValue] = useState('')
  const [reference, setReference] = useState('')
  const [source, setSource] = useState<'value' | 'onepassword'>('value')
  const [scope, setScope] = useState<DsBotSecretScopeChoice>('all')
  const [replacing, setReplacing] = useState(false)
  const [localBusyOp, setLocalBusyOp] = useState<string | undefined>(undefined)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)
  const effectiveBusyOp = busyOp ?? localBusyOp

  useEffect(() => {
    if (request.status !== 'pending') {
      setValue('')
      setReference('')
      setLocalBusyOp(undefined)
      submittingRef.current = false
    }
  }, [request.status])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setValue('')
      setReference('')
      submittingRef.current = false
    }
  }, [])

  if (request.status !== 'pending') {
    return <SettledSecretCard request={request} compact={compact} bots={bots} />
  }

  const delivery = request.delivery
  const filling = request.kind === 'fill' || replacing
  const usingExternal = delivery === 'vault' && filling && source === 'onepassword' && Boolean(onFillReference)
  const longEnough = value.trim().length >= DS_BOT_SECRET_MIN_LENGTH
  const refReady = isValidOpRef(reference)
  const canWrite = !locked && !readOnly
  const ready = canWrite && (usingExternal ? refReady : longEnough)
  const title =
    request.kind === 'allow'
      ? t('Let {bot} use {name}?', { bot: request.botName, name: request.name })
      : t('{bot} needs a key', { bot: request.botName })
  const envVar = secretShellMode === 'file' ? `$DSH_SECRET_FILE_${request.name}` : `$DSH_SECRET_${request.name}`
  const shortHint = filling && !usingExternal && value !== '' && !longEnough
    ? t('At least {count} characters.', { count: DS_BOT_SECRET_MIN_LENGTH })
    : ''
  const submitLabel = effectiveBusyOp === 'fill' || effectiveBusyOp === 'fillReference'
    ? t('Saving…')
    : delivery === 'ref'
      ? t('Provide once')
      : delivery === 'file'
        ? t('Save to file')
        : t('Save')

  const runAction = (op: string, action: () => Promise<{ ok: boolean } | unknown>, clearOnSuccess = false) => {
    if (submittingRef.current || busyOp) return
    submittingRef.current = true
    setLocalBusyOp(op)
    void Promise.resolve()
      .then(action)
      .then((res) => {
        if (!mountedRef.current) return
        if (clearOnSuccess && (!res || (typeof res === 'object' && 'ok' in res && (res as { ok: boolean }).ok))) {
          setValue('')
          setReference('')
        }
      })
      .finally(() => {
        submittingRef.current = false
        if (mountedRef.current) setLocalBusyOp(undefined)
      })
  }

  const handleSave = () => {
    if (!ready || submittingRef.current || effectiveBusyOp) return
    if (usingExternal && onFillReference) {
      runAction('fillReference', () => onFillReference(reference.trim(), scope), true)
    } else {
      runAction('fill', () => onFill(value, scope), true)
    }
  }

  const handleAllow = () => {
    if (!canWrite || submittingRef.current || effectiveBusyOp) return
    runAction('allow', onAllow)
  }

  const handleCancel = () => {
    if (readOnly || submittingRef.current || effectiveBusyOp) return
    runAction('cancel', onCancel)
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.currentTarget.tagName === 'TEXTAREA') {
      if (!event.metaKey && !event.ctrlKey) return
      event.preventDefault()
      handleSave()
      return
    }
    if (event.shiftKey) return
    event.preventDefault()
    handleSave()
  }

  return (
    <section
      aria-label={title}
      aria-busy={Boolean(effectiveBusyOp) || undefined}
      aria-describedby={noteId}
      data-dsbot-secret-card={request.id}
      data-dsbot-secret-status="pending"
      className={cn(
        'w-full rounded-2xl border border-line-strong bg-surface shadow-card',
        compact ? 'p-3' : 'p-3.5'
      )}
    >
      <div className="flex items-start gap-2.5 border-b border-line pb-2.5">
        <span className="relative mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink">
          <KeyRound className="size-4" aria-hidden />
          <span className="absolute -right-1 -bottom-1 grid size-3.5 place-items-center rounded-full border border-line bg-surface text-ink-muted">
            <Lock className="size-2" aria-hidden />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="text-[14px] leading-5 font-semibold text-ink">{title}</p>
            <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
              {request.botName}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <code className="max-w-full truncate rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink">
              {request.name}
            </code>
            {request.purpose && (
              <span className="min-w-0 flex-1 text-[12px] leading-4 break-words text-ink-secondary">{request.purpose}</span>
            )}
          </div>
        </div>
      </div>

      {request.kind === 'allow' && !replacing && (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-hover px-2.5 py-2 text-[12px] text-ink-secondary">
          <KeyRound className="size-3.5 shrink-0 text-ink" aria-hidden />
          <span>{t('Saved for {scope}', { scope: formatDsBotSecretScope(savedSecret?.scope, request.botName, t, bots) })}</span>
        </div>
      )}

      {locked && (
        <p role="note" className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[12px] text-status-attention-ink">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{t('The secrets store is locked. Unlock it in DS Bot Settings → Secrets first.')}</span>
        </p>
      )}
      {readOnly && !locked && (
        <p role="note" className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[12px] text-status-attention-ink">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{t('DS Bot is currently read-only in this window. Answer the card in the DS Bot native client.')}</span>
        </p>
      )}
      {delivery === 'file' && (
        <p role="note" className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[12px] text-status-attention-ink">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{t('This key will be saved in a temporary file only your user can read and deleted after 24 hours.')}</span>
        </p>
      )}

      {filling && (
        <div className="mt-2.5 flex flex-col gap-2">
          {delivery === 'vault' && onFillReference && (
            <div role="group" aria-label={t('Secret source')} className="inline-flex self-start rounded-lg bg-hover p-0.5">
              {(['value', 'onepassword'] as const).map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={source === id}
                  disabled={Boolean(effectiveBusyOp)}
                  onClick={() => setSource(id)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                    source === id ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
                  )}
                >
                  {id === 'value' ? t('Direct value') : t('1Password')}
                </button>
              ))}
            </div>
          )}
          {usingExternal ? (
            <input
              type="text"
              aria-label={t('1Password reference')}
              placeholder="op://vault/item/field"
              value={reference}
              disabled={Boolean(effectiveBusyOp)}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setReference(e.target.value)}
              onKeyDown={handleInputKeyDown}
              className="h-9 w-full rounded-lg border border-line-strong bg-main px-3 font-mono text-[13px] text-ink outline-none placeholder:text-ink-faint focus:border-accent-600"
            />
          ) : (
            <textarea
              rows={2}
              data-masked=""
              aria-label={t('Value of {name}', { name: request.name })}
              placeholder={t('Value of {name}', { name: request.name })}
              value={value}
              disabled={Boolean(effectiveBusyOp)}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              data-form-type="other"
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={handleInputKeyDown}
              className="max-h-40 min-h-[42px] w-full resize-y whitespace-pre-wrap break-all rounded-lg border border-line-strong bg-main px-3 py-2 font-mono text-[13px] leading-5 text-ink outline-none [-webkit-text-security:disc] placeholder:font-sans placeholder:text-ink-faint placeholder:[-webkit-text-security:none] focus:border-accent-600"
            />
          )}
        </div>
      )}

      <div id={noteId} className="mt-2 flex items-start gap-1.5 text-[12px] leading-[17px] text-ink-muted">
        <Lock className="mt-0.5 size-3 shrink-0 opacity-75" aria-hidden />
        <span className="min-w-0 break-words">
          {delivery === 'ref'
            ? t('One-time reference: not saved to Settings → Secrets, deleted on first use, and expires in 24 hours.')
            : delivery === 'file'
              ? t('{bot} never sees the value here. It receives only the temporary file path.', { bot: request.botName })
              : usingExternal
                ? t('{bot} never sees the value. Only the op:// reference is saved; 1Password unlocks it on demand.', { bot: request.botName })
                : t("{bot} never sees the value. It reaches {bot}'s shell as {envVar}.", { bot: request.botName, envVar })}
          {shortHint && <span className="ml-1 font-medium text-status-attention-ink">{shortHint}</span>}
          {!usingExternal && value.includes('\n') && (
            <span className="ml-1 text-ink-faint">{t('Press Ctrl/⌘ + Enter to submit.')}</span>
          )}
          {usingExternal && reference !== '' && !refReady && (
            <span className="ml-1 font-medium text-status-attention-ink">{t('Use op://vault/item/field.')}</span>
          )}
        </span>
      </div>

      {errorMessage && (
        <p role="alert" className="mt-2 rounded-lg bg-status-error/8 px-2.5 py-1.5 text-[12px] text-status-error-ink">
          {errorMessage}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
        {delivery === 'vault' && filling && request.kind === 'fill' ? (
          <div role="group" aria-label={t('Who may use it')} className="inline-flex max-w-full rounded-lg bg-hover p-0.5">
            <button
              type="button"
              aria-pressed={scope === 'all'}
              disabled={Boolean(effectiveBusyOp)}
              onClick={() => setScope('all')}
              className={cn(
                'rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                scope === 'all' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
              )}
            >
              {t('All Bots')}
            </button>
            <button
              type="button"
              aria-pressed={scope === 'bot'}
              disabled={Boolean(effectiveBusyOp)}
              onClick={() => setScope('bot')}
              className={cn(
                'max-w-[160px] truncate rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                scope === 'bot' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
              )}
            >
              {t('Only {bot}', { bot: request.botName })}
            </button>
          </div>
        ) : request.kind === 'allow' && !replacing ? (
          <Button size="sm" variant="ghost" disabled={Boolean(effectiveBusyOp)} onClick={() => setReplacing(true)}>
            {t('Replace value')}
          </Button>
        ) : (
          <span />
        )}

        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={readOnly || Boolean(effectiveBusyOp)} onClick={handleCancel}>
            {effectiveBusyOp === 'cancel' ? t('Canceling…') : t('Cancel')}
          </Button>
          {filling ? (
            <Button size="sm" variant="primary" disabled={!ready || Boolean(effectiveBusyOp)} onClick={handleSave}>
              {(effectiveBusyOp === 'fill' || effectiveBusyOp === 'fillReference') && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {submitLabel}
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={!canWrite || Boolean(effectiveBusyOp)} onClick={handleAllow}>
              {effectiveBusyOp === 'allow' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {effectiveBusyOp === 'allow' ? t('Allowing…') : t('Allow')}
            </Button>
          )}
        </div>
      </div>
    </section>
  )
})

function SettledSecretCard({
  request,
  compact,
  bots
}: {
  request: DsBotSecretRequestView
  compact: boolean
  bots: readonly Bot[]
}) {
  const t = useT()
  const canceled = request.status === 'canceled'
  const expired = request.status === 'expired'
  const delivery = request.delivery
  const text = canceled || expired
    ? t('{bot} asked for {name}', { bot: request.botName, name: request.name })
    : request.status === 'allowed'
      ? t('Allowed {bot} to use {name}', { bot: request.botName, name: request.name })
      : delivery === 'ref'
        ? t('Provided {name} once', { name: request.name })
        : delivery === 'file'
          ? t('Saved {name} to temp file', { name: request.name })
          : t('Saved {name}', { name: request.name })
  const showScope = !canceled && !expired && delivery === 'vault'

  return (
    <section
      aria-label={text}
      data-dsbot-secret-card={request.id}
      data-dsbot-secret-status={request.status}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-2xl border border-line bg-surface/80 shadow-soft',
        compact ? 'px-3 py-2.5' : 'px-3.5 py-3'
      )}
    >
      <span
        className={cn(
          'grid size-6 shrink-0 place-items-center rounded-full',
          canceled || expired ? 'bg-sunken text-ink-muted' : 'bg-status-online/12 text-status-online-ink'
        )}
      >
        {canceled ? (
          <X className="size-3.5" aria-hidden />
        ) : expired ? (
          <Clock3 className="size-3.5" aria-hidden />
        ) : (
          <Check className="size-3.5" aria-hidden />
        )}
      </span>
      <p className="min-w-0 flex-1 text-[13px] leading-[18px] font-medium text-ink-secondary">
        <span className="break-words">{text}</span>
        {showScope && (
          <span className="font-normal text-ink-muted"> · {formatDsBotSecretScope(request.scope, request.botName, t, bots)}</span>
        )}
      </p>
      {canceled && (
        <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-muted">{t('Canceled')}</span>
      )}
      {expired && (
        <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-muted">{t('Expired')}</span>
      )}
    </section>
  )
}

/** Store-connected card: selects primitives/stable objects only (no React #185 selector loops). */
export const DsBotSecretRequestCard = memo(function DsBotSecretRequestCard({
  request,
  compact = false
}: {
  request: DsBotSecretRequestView
  compact?: boolean
}) {
  const view = useDsBotSecretsStore((s) => s.byAccount[request.accountId])
  const bots = useBotStore((s) => s.bots)
  const busyOp = useDsBotSecretsStore((s) => s.inFlightByRequest[request.id])
  const error = useDsBotSecretsStore((s) => s.errorByRequest[request.id])
  const fill = useDsBotSecretsStore((s) => s.fill)
  const fillReference = useDsBotSecretsStore((s) => s.fillReference)
  const allow = useDsBotSecretsStore((s) => s.allow)
  const cancel = useDsBotSecretsStore((s) => s.cancel)

  return (
    <DsBotSecretCard
      request={request}
      savedSecret={findDsBotSavedSecret(view, request.name)}
      secretShellMode={view?.secretShellMode ?? 'env'}
      locked={view?.locked ?? false}
      readOnly={view?.readOnly ?? false}
      busyOp={busyOp}
      errorMessage={error?.message}
      compact={compact}
      bots={bots}
      onFill={async (val, scope) => fill(request.accountId, request.id, val, scope)}
      onFillReference={async (ref, scope) => fillReference(request.accountId, request.id, ref, scope)}
      onAllow={() => allow(request.accountId, request.id)}
      onCancel={() => cancel(request.accountId, request.id)}
    />
  )
})
