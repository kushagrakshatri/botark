import {
  sanitizeExportFilename,
  serializeTranscriptJson,
  serializeTranscriptMarkdown,
  type TranscriptDocument,
  type TranscriptExportFormat
} from '@shared/transcriptExport'
import { getBridge } from '@/lib/bridge'
import { downloadTextFile, transcriptMarkdownLabels } from '@/lib/conversationExport'
import { t } from '@/lib/i18n'
import type { Locale } from '@/store/prefsStore'
import { showToast } from '@/store/toastStore'

export type TranscriptExportOutcome =
  | { status: 'saved'; filename: string }
  | { status: 'downloaded'; filename: string }
  | { status: 'canceled' }
  | { status: 'failed'; error: string }

export type TranscriptCopyOutcome = { ok: true; markdown: string } | { ok: false; error: string }

const MIME_TYPES: Record<TranscriptExportFormat, string> = {
  md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8'
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function renderTranscript(doc: TranscriptDocument, format: TranscriptExportFormat, locale: Locale): string {
  return format === 'md'
    ? serializeTranscriptMarkdown(doc, transcriptMarkdownLabels(locale))
    : serializeTranscriptJson(doc)
}

/**
 * Save already-rendered transcript text through the native OS save dialog in Electron,
 * falling back to a browser download in `dev:web`. Every outcome surfaces a localized toast.
 */
export async function saveTranscriptContent(
  title: string,
  format: TranscriptExportFormat,
  content: string,
  options: { silent?: boolean } = {}
): Promise<TranscriptExportOutcome> {
  const filename = sanitizeExportFilename(title, format)
  const bridge = getBridge()?.transcriptExport
  if (!bridge) {
    try {
      downloadTextFile(filename, content, MIME_TYPES[format])
    } catch (error) {
      const reason = reasonOf(error)
      if (!options.silent) showToast('error', t('Could not export transcript: {reason}', { reason }))
      return { status: 'failed', error: reason }
    }
    if (!options.silent) showToast('success', t('Transcript saved to {name}', { name: filename }))
    return { status: 'downloaded', filename }
  }

  try {
    const result = await bridge.save({ filename, format, content })
    if (!result.ok) {
      if (!options.silent) showToast('error', t('Could not export transcript: {reason}', { reason: result.error }))
      return { status: 'failed', error: result.error }
    }
    if (result.canceled) {
      if (!options.silent) showToast('info', t('Export canceled'))
      return { status: 'canceled' }
    }
    if (!options.silent) showToast('success', t('Transcript saved to {name}', { name: result.filename }))
    return { status: 'saved', filename: result.filename }
  } catch (error) {
    const reason = reasonOf(error)
    if (!options.silent) showToast('error', t('Could not export transcript: {reason}', { reason }))
    return { status: 'failed', error: reason }
  }
}

/** Render a transcript document and save it via the native save dialog. */
export async function saveTranscript(
  doc: TranscriptDocument,
  format: TranscriptExportFormat,
  locale: Locale,
  options: { silent?: boolean } = {}
): Promise<TranscriptExportOutcome> {
  let content: string
  try {
    content = renderTranscript(doc, format, locale)
  } catch (error) {
    const reason = reasonOf(error)
    if (!options.silent) showToast('error', t('Could not export transcript: {reason}', { reason }))
    return { status: 'failed', error: reason }
  }
  return saveTranscriptContent(doc.title, format, content, options)
}

/** Copy a rendered Markdown transcript to the clipboard with localized feedback. */
export async function copyTranscriptMarkdown(
  doc: TranscriptDocument,
  locale: Locale,
  options: { silent?: boolean } = {}
): Promise<TranscriptCopyOutcome> {
  let markdown: string
  try {
    markdown = renderTranscript(doc, 'md', locale)
  } catch (error) {
    const reason = reasonOf(error)
    if (!options.silent) showToast('error', t('Could not copy Markdown: {reason}', { reason }))
    return { ok: false, error: reason }
  }
  try {
    await navigator.clipboard.writeText(markdown)
  } catch (error) {
    const reason = reasonOf(error)
    if (!options.silent) showToast('error', t('Could not copy Markdown: {reason}', { reason }))
    return { ok: false, error: reason }
  }
  if (!options.silent) showToast('success', t('Copied Markdown'))
  return { ok: true, markdown }
}
