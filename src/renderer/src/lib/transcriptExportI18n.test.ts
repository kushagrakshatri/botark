import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { translate } from './i18n'
import { ZH } from './i18n.zh'
import type { Locale } from '@/store/prefsStore'

const EXPORT_STRINGS = [
  'Export conversation',
  'Export transcript',
  'Export as Markdown (.md)',
  'Export as JSON (.json)',
  'Save Markdown (.md)…',
  'Save JSON (.json)…',
  'Copy as Markdown',
  'Copied Markdown',
  'Copy Markdown',
  'Export canceled',
  'Transcript saved to {name}',
  'Could not export transcript: {reason}',
  'Could not copy Markdown: {reason}',
  'Participants: {names}',
  'No messages yet',
  'Exported on {date}',
  '{name} ({platform})',
  'Quote: {text}',
  'Tools',
  'Attachments',
  'Final',
  'Me',
  'Dismiss'
] as const

const LOCALES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const slots = (text: string): string[] => (text.match(/\{[^{}]+\}/g) ?? []).sort()

describe('transcript export copy', () => {
  it('has a non-empty translation with matching placeholders in every non-English locale', () => {
    for (const [locale, dictionary] of LOCALES) {
      for (const key of EXPORT_STRINGS) {
        const value = dictionary[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value?.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(slots(value ?? ''), `${locale} placeholders for ${key}`).toEqual(slots(key))
      }
    }
  })

  it('interpolates placeholders in all six locales', () => {
    const locales: Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      expect(translate(locale, 'Transcript saved to {name}', { name: 'chat.md' })).toContain('chat.md')
      expect(translate(locale, 'Could not export transcript: {reason}', { reason: 'EACCES' })).toContain('EACCES')
      expect(translate(locale, 'Participants: {names}', { names: 'Ada, Lin' })).toContain('Ada, Lin')
    }
    expect(translate('en', 'Export as Markdown (.md)')).toBe('Export as Markdown (.md)')
    expect(translate('zh', 'Export as Markdown (.md)')).toBe('导出为 Markdown (.md)')
  })
})
