import { memo } from 'react'
import { Activity } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useDesktopLiveRunsStore } from '@/services/desktopLiveRunsSync'
import { useBotStore } from '@/store/botStore'

export const LiveRunsNavButton = memo(function LiveRunsNavButton({ compact = false }: { compact?: boolean }) {
  const t = useT()
  const liveRunsOpen = useBotStore((s) => s.liveRunsOpen)
  const openLiveRuns = useBotStore((s) => s.openLiveRuns)
  const count = useDesktopLiveRunsStore((s) => s.runs.length)
  const label = t('liveRunsOverview.nav')
  const ariaLabel = count > 0 ? t('liveRunsOverview.navWithCount', { count }) : label
  const badge = count > 99 ? '99+' : String(count)

  if (compact) {
    return (
      <button
        type="button"
        title={ariaLabel}
        aria-label={ariaLabel}
        aria-current={liveRunsOpen ? 'page' : undefined}
        data-testid="live-runs-nav"
        onClick={openLiveRuns}
        className={cn(
          'no-drag press relative mb-1.5 grid size-10 shrink-0 place-items-center rounded-full transition-colors',
          liveRunsOpen ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
        )}
      >
        <Activity className="size-[18px]" aria-hidden />
        {count > 0 && (
          <span
            data-testid="live-runs-nav-badge"
            className="absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-status-busy px-1 text-[9.5px] leading-4 font-semibold text-white ring-2 ring-canvas"
          >
            {badge}
          </span>
        )}
      </button>
    )
  }

  return (
    <button
      type="button"
      title={ariaLabel}
      aria-label={ariaLabel}
      aria-current={liveRunsOpen ? 'page' : undefined}
      data-testid="live-runs-nav"
      onClick={openLiveRuns}
      className={cn(
        'no-drag press mb-1.5 flex h-9 w-full shrink-0 items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-medium transition-colors',
        liveRunsOpen ? 'bg-active text-ink' : 'text-ink hover:bg-hover'
      )}
    >
      <Activity className="size-4 shrink-0 text-ink-secondary" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0 && (
        <span
          data-testid="live-runs-nav-badge"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-busy/12 px-1.5 text-[11px] leading-5 font-semibold text-status-busy-ink tabular-nums"
        >
          <span className="size-1.5 animate-pulse rounded-full bg-status-busy" aria-hidden />
          {badge}
        </span>
      )}
    </button>
  )
})
