import {
  BrowserWindow,
  dialog,
  ipcMain,
  type FileFilter,
  type IpcMainInvokeEvent,
  type SaveDialogReturnValue
} from 'electron'
import { basename } from 'node:path'
import {
  TRANSCRIPT_EXPORT_CHANNEL,
  ensureExportExtension,
  parseTranscriptExportRequest,
  utf8ByteLength,
  type TranscriptExportFormat,
  type TranscriptExportSaveResult
} from '@shared/transcriptExport'
import { writeTextAtomicAsync } from './jsonFile'
import { nativeDisplayCopy } from './nativeDisplayCopy'

const DIALOG_FILTERS: Record<TranscriptExportFormat, FileFilter[]> = {
  md: [{ name: 'Markdown', extensions: ['md'] }],
  json: [{ name: 'JSON', extensions: ['json'] }]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Show the native save dialog and atomically write a rendered transcript to the chosen path. */
export async function saveTranscriptToDisk(
  raw: unknown,
  getWindow: () => BrowserWindow | null
): Promise<TranscriptExportSaveResult> {
  const parsed = parseTranscriptExportRequest(raw)
  if (!parsed.ok) return { ok: false, canceled: false, error: parsed.error }
  const { filename, format, content } = parsed.value

  const candidate = getWindow()
  const win = candidate && !candidate.isDestroyed() ? candidate : undefined
  const options = {
    title: nativeDisplayCopy('导出对话记录', 'Export transcript'),
    defaultPath: filename,
    filters: DIALOG_FILTERS[format]
  }

  let picked: SaveDialogReturnValue
  try {
    picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  } catch (error) {
    return { ok: false, canceled: false, error: errorMessage(error) }
  }
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }

  const target = ensureExportExtension(picked.filePath, format)
  try {
    await writeTextAtomicAsync(target, content, 0o644)
  } catch (error) {
    return { ok: false, canceled: false, error: errorMessage(error) }
  }
  return {
    ok: true,
    canceled: false,
    filePath: target,
    filename: basename(target),
    byteLength: utf8ByteLength(content)
  }
}

export function registerTranscriptExportIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(TRANSCRIPT_EXPORT_CHANNEL, (event: IpcMainInvokeEvent, raw: unknown) => {
    const win = getWindow() ?? BrowserWindow.fromWebContents(event.sender)
    const contents = win?.webContents
    if (
      !win ||
      win.isDestroyed() ||
      !contents ||
      contents.isDestroyed() ||
      event.sender !== contents ||
      !event.senderFrame ||
      event.senderFrame !== contents.mainFrame
    ) {
      throw new Error('Desktop window required')
    }
    return saveTranscriptToDisk(raw, () => win)
  })
}
