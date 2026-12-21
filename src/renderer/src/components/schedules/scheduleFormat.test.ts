import { describe, expect, it } from 'vitest'
import type { ScheduleItem } from '@shared/schedules'
import { translate } from '@/lib/i18n'
import {
  formatScheduleSpec,
  formatRunStatusLabel,
  nextSchedulesPreview,
  resolveScheduleTargetLabel
} from './scheduleFormat'

const tr = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars)

describe('scheduleFormat', () => {
  it('formats every schedule preset and cron in human-readable copy', () => {
    expect(formatScheduleSpec({ kind: 'interval', every: 30, unit: 'minutes' }, 'UTC', tr)).toContain('30')
    expect(formatScheduleSpec({ kind: 'interval', every: 2, unit: 'hours' }, 'UTC', tr)).toContain('2')
    expect(formatScheduleSpec({ kind: 'daily', time: '09:30' }, 'Asia/Shanghai', tr)).toContain('09:30')
    expect(formatScheduleSpec({ kind: 'daily', time: '09:30' }, 'Asia/Shanghai', tr)).toContain('Asia/Shanghai')
    expect(formatScheduleSpec({ kind: 'weekdays', time: '08:00' }, 'UTC', tr)).toContain('08:00')
    expect(formatScheduleSpec({ kind: 'weekly', time: '10:00', dayOfWeek: 1 }, 'UTC', tr)).toContain('Monday')
    expect(formatScheduleSpec({ kind: 'cron', expression: '*/10 * * * *' }, 'UTC', tr)).toContain('*/10 * * * *')
    expect(formatScheduleSpec({ kind: 'once', at: '2026-06-16T09:00:00.000Z' }, 'UTC', tr)).toContain('UTC')
  })

  it('formats run status and skip reasons', () => {
    expect(formatRunStatusLabel({ status: 'ok' }, tr)).toBe('OK')
    expect(formatRunStatusLabel({ status: 'error' }, tr)).toBe('Error')
    expect(formatRunStatusLabel({ status: 'skipped', reason: 'busy' }, tr)).toContain('Busy')
  })

  it('resolves target labels and picks upcoming enabled schedules stably', () => {
    expect(resolveScheduleTargetLabel({ kind: 'bot', id: 'b1' }, [{ id: 'b1', name: 'Muse' }], [], tr)).toBe('Muse')
    expect(resolveScheduleTargetLabel({ kind: 'room', id: 'r1' }, [], [{ id: 'r1', title: 'Room A' }], tr)).toBe('Room A')
    expect(resolveScheduleTargetLabel({ kind: 'bot', id: 'gone' }, [], [], tr)).toBe('Missing bot')

    const item = (id: string, enabled: boolean, nextRunAt: string | null): ScheduleItem => ({
      id,
      name: id,
      target: { kind: 'bot', id: 'b1' },
      prompt: 'hi',
      schedule: { kind: 'daily', time: '09:00' },
      timezone: 'UTC',
      enabled,
      nextRunAt,
      lastRunAt: null,
      lastFiredSlot: null,
      missedRunPolicy: 'skip',
      graceMinutes: 15,
      createdAt: '2026-06-15T00:00:00.000Z',
      updatedAt: '2026-06-15T00:00:00.000Z'
    })
    const upcoming = nextSchedulesPreview(
      [item('paused', false, '2026-06-15T10:00:00.000Z'), item('later', true, '2026-06-16T09:00:00.000Z'), item('soon', true, '2026-06-15T11:00:00.000Z')],
      2
    )
    expect(upcoming.map((s) => s.id)).toEqual(['soon', 'later'])
  })
})
