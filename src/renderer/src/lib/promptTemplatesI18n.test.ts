import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { translate } from './i18n'
import { ZH } from './i18n.zh'
import type { Locale } from '@/store/prefsStore'

const PROMPT_TEMPLATE_STRINGS = [
  // Slash popup & variable fill form
  'Prompt templates (/)',
  'Prompt templates',
  'Manage prompt templates…',
  'No matching templates',
  'Pinned',
  'Has variables to fill',
  'Fill in template variables',
  'Fill in the values below, then review the draft before sending.',
  'Value for {name}',
  'Insert into draft',
  'Cancel',
  // Template manager
  'Prompt library',
  'Template title',
  'Description (optional)',
  'Slash trigger (optional)',
  'Category',
  'Prompt text',
  'Template preview',
  'Save template',
  'Search templates',
  'All categories',
  'New template',
  'Edit template',
  'Duplicate template',
  'Delete template',
  'Confirm deletion',
  'Pin template',
  'Unpin template',
  'Templates support at most {max} variables.',
  'Variables to fill before inserting: {names}',
  'Add placeholders like {{name}} to fill values when inserting.',
  // Validation & store errors surfaced in the manager
  'Could not save template.',
  'A title and prompt are required.',
  'This trigger is already in use.',
  'Use letters, numbers, hyphens or underscores for the trigger.',
  'Invalid prompt library file.',
  'Template must be an object.',
  'Template title must be 1–120 characters.',
  'Prompt text must be at most 16 KiB.',
  'Templates support at most 20 variables.',
  'Description must be text.',
  'Description must be at most 500 characters.',
  'Category must be text.',
  'Category must be at most 60 characters.',
  'Maximum of 200 templates reached',
  'Maximum of 200 templates exceeded.',
  'Prompt library file is too large.',
  'Unsupported prompt library format.',
  // Factory reset
  'Could not remove the saved prompt templates',
  'Delete local bots, accounts, chat history, collaboration rooms, prompt templates, and saved credentials.'
] as const

const LOCALES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const slots = (text: string): string[] => (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g) ?? []).sort()

describe('prompt template copy', () => {
  it('has a non-empty translation with matching placeholders in every non-English locale', () => {
    for (const [locale, dictionary] of LOCALES) {
      for (const key of PROMPT_TEMPLATE_STRINGS) {
        const value = dictionary[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value?.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(slots(value ?? ''), `${locale} placeholders for ${key}`).toEqual(slots(key))
      }
    }
  })

  it('interpolates variables and keeps {{name}} literal in all six locales', () => {
    const locales: Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      expect(translate(locale, 'Value for {name}', { name: 'repo' })).toContain('repo')
      expect(translate(locale, 'Templates support at most {max} variables.', { max: 20 })).toContain('20')
      expect(translate(locale, 'Variables to fill before inserting: {names}', { names: 'a, b' })).toContain('a, b')
      expect(translate(locale, 'Add placeholders like {{name}} to fill values when inserting.')).toContain('{{name}}')
    }
    expect(translate('en', 'Insert into draft')).toBe('Insert into draft')
    expect(translate('zh', 'Insert into draft')).toBe('插入到草稿')
  })
})
