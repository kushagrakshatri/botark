import type { ScheduleItem, ScheduleRunEntry, ScheduleSpec, ScheduleTarget } from '@shared/schedules'
import type { TFn } from '@/lib/i18n'
import type { Locale } from '@/store/prefsStore'

const WEEKDAY_KEYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

export const COMMON_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Asia/Kolkata',
  'Australia/Sydney'
] as const

export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function weekdayLabel(dayOfWeek: number, tr: TFn): string {
  return tr(WEEKDAY_KEYS[dayOfWeek] ?? 'Sunday')
}

export function formatScheduleTimestamp(iso: string, locale: Locale, timeZone?: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const localeTag = locale === 'zh' ? 'zh-CN' : locale
  try {
    return new Intl.DateTimeFormat(localeTag, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {})
    }).format(ms)
  } catch {
    return new Date(ms).toLocaleString()
  }
}

export function formatScheduleSpec(spec: ScheduleSpec, timezone: string, tr: TFn, locale: Locale = 'en'): string {
  switch (spec.kind) {
    case 'once':
      return `${tr('Once at {time}', { time: formatScheduleTimestamp(spec.at, locale, timezone) })} · ${timezone}`
    case 'interval':
      return spec.unit === 'hours'
        ? `${tr('Every {count} hours', { count: spec.every })} · ${timezone}`
        : `${tr('Every {count} minutes', { count: spec.every })} · ${timezone}`
    case 'daily':
      return `${tr('Daily at {time}', { time: spec.time })} · ${timezone}`
    case 'weekdays':
      return `${tr('Weekdays at {time}', { time: spec.time })} · ${timezone}`
    case 'weekly':
      return `${tr('Weekly on {day} at {time}', { day: weekdayLabel(spec.dayOfWeek, tr), time: spec.time })} · ${timezone}`
    case 'cron':
      return `${tr('Cron {expression}', { expression: spec.expression })} · ${timezone}`
  }
}

export function formatRunStatusLabel(entry: Pick<ScheduleRunEntry, 'status' | 'reason'>, tr: TFn): string {
  if (entry.status === 'ok') return tr('OK')
  if (entry.status === 'error') return tr('Error')
  switch (entry.reason) {
    case 'busy':
      return tr('Skipped · Busy')
    case 'offline':
      return tr('Skipped · Offline')
    case 'missed':
      return tr('Skipped · Missed')
    case 'missing-target':
      return tr('Skipped · Missing target')
    default:
      return tr('Skipped')
  }
}

export function resolveScheduleTargetLabel(
  target: ScheduleTarget,
  bots: readonly { id: string; name: string }[],
  rooms: readonly { id: string; title: string }[],
  tr: TFn
): string {
  if (target.kind === 'bot') {
    return bots.find((bot) => bot.id === target.id)?.name || tr('Missing bot')
  }
  return rooms.find((room) => room.id === target.id)?.title || tr('Missing room')
}

export function nextSchedulesPreview(schedules: readonly ScheduleItem[], limit = 3): ScheduleItem[] {
  return schedules
    .filter((item) => item.enabled && item.nextRunAt !== null)
    .slice()
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
    .slice(0, Math.max(0, limit))
}
