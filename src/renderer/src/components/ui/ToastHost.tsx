import { AlertCircle, Check, Info, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useToastStore, type ToastKind } from '@/store/toastStore'

const ICONS: Record<ToastKind, typeof Check> = {
  success: Check,
  info: Info,
  error: AlertCircle
}

const ICON_TONE: Record<ToastKind, string> = {
  success: 'text-status-online',
  info: 'text-ink-muted',
  error: 'text-status-error'
}

export function ToastHost() {
  const t = useT()
  const toasts = useToastStore((s) => s.toasts)
  const dismiss = useToastStore((s) => s.dismiss)
  if (toasts.length === 0) return null

  return (
    <div
      data-toast-host
      className="no-drag pointer-events-none fixed right-5 bottom-5 z-50 flex w-fit max-w-[min(440px,90vw)] flex-col items-end gap-2"
    >
      {toasts.map((toast) => {
        const Icon = ICONS[toast.kind]
        return (
          <div
            key={toast.id}
            data-toast-kind={toast.kind}
            role={toast.kind === 'error' ? 'alert' : 'status'}
            className={cn(
              'pointer-events-auto flex animate-toast-in items-center gap-2.5 rounded-xl border border-line-strong bg-main py-1.5 pr-1.5 pl-3 text-[13px] shadow-toast',
              toast.kind === 'error' && 'border-status-error/30'
            )}
          >
            <Icon className={cn('size-4 shrink-0', ICON_TONE[toast.kind])} aria-hidden />
            <span className={cn('min-w-0 break-words', toast.kind === 'error' ? 'text-status-error' : 'text-ink')}>
              {toast.text}
            </span>
            <button
              type="button"
              className="press-icon grid size-7 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
              aria-label={t('Dismiss')}
              onClick={() => dismiss(toast.id)}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
