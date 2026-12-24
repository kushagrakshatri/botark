import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { TRANSCRIPT_EXPORT_CHANNEL, type TranscriptExportSaveResult } from '@shared/transcriptExport'

const mocks = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  handle: vi.fn(),
  fromWebContents: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'en' },
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  dialog: { showSaveDialog: mocks.showSaveDialog },
  ipcMain: { handle: mocks.handle }
}))

import { registerTranscriptExportIpc, saveTranscriptToDisk } from './transcriptExportIpc'

type Handler = (event: IpcMainInvokeEvent, raw: unknown) => Promise<TranscriptExportSaveResult>

function fakeWindow(): { win: BrowserWindow; event: IpcMainInvokeEvent } {
  const mainFrame = { id: 1 }
  const webContents = { isDestroyed: () => false, mainFrame }
  const win = { isDestroyed: () => false, webContents } as unknown as BrowserWindow
  const event = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
  return { win, event }
}

describe('transcriptExportIpc', () => {
  let dir: string

  beforeEach(async () => {
    vi.clearAllMocks()
    dir = await mkdtemp(join(tmpdir(), 'botark-transcript-export-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('writes Markdown through the native save dialog with a sanitized default name', async () => {
    const target = join(dir, 'Team-Review.md')
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
    const { win } = fakeWindow()

    const result = await saveTranscriptToDisk(
      { filename: '../CON', format: 'md', content: '# Team Review\n\nHello 世界\n' },
      () => win
    )

    expect(mocks.showSaveDialog).toHaveBeenCalledOnce()
    expect(mocks.showSaveDialog.mock.calls[0]?.[1]).toMatchObject({
      defaultPath: '_CON.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    })
    expect(result).toEqual({
      ok: true,
      canceled: false,
      filePath: target,
      filename: 'Team-Review.md',
      byteLength: Buffer.byteLength('# Team Review\n\nHello 世界\n', 'utf8')
    })
    expect(await readFile(target, 'utf8')).toBe('# Team Review\n\nHello 世界\n')
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('replaces mismatched extensions and appends missing ones on the picked path', async () => {
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: join(dir, 'payload.exe') })
    const md = await saveTranscriptToDisk({ filename: 'chat', format: 'md', content: '# hi\n' }, () => null)
    expect(md).toMatchObject({ ok: true, canceled: false, filePath: join(dir, 'payload.md'), filename: 'payload.md' })

    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: join(dir, 'transcript') })
    const json = await saveTranscriptToDisk({ filename: 'chat', format: 'json', content: '{"ok":true}' }, () => null)
    expect(json).toMatchObject({
      ok: true,
      canceled: false,
      filePath: join(dir, 'transcript.json'),
      filename: 'transcript.json'
    })
    expect(JSON.parse(await readFile(join(dir, 'transcript.json'), 'utf8'))).toEqual({ ok: true })
    expect(await readdir(dir)).not.toContain('payload.exe')
  })

  it('returns canceled without touching disk when the user dismisses the dialog', async () => {
    mocks.showSaveDialog.mockResolvedValue({ canceled: true, filePath: join(dir, 'ignored.md') })
    const result = await saveTranscriptToDisk({ filename: 'chat', format: 'md', content: '# hi\n' }, () => null)
    expect(result).toEqual({ ok: true, canceled: true })
    expect(await readdir(dir)).toEqual([])
  })

  it('rejects invalid payloads before opening the save dialog', async () => {
    const badFormat = await saveTranscriptToDisk({ filename: 'chat', format: 'html', content: '<p>' }, () => null)
    expect(badFormat).toEqual({ ok: false, canceled: false, error: 'Unsupported export format' })

    const badContent = await saveTranscriptToDisk({ filename: 'chat', format: 'md', content: { a: 1 } }, () => null)
    expect(badContent).toEqual({ ok: false, canceled: false, error: 'Export content must be text' })
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()
  })

  it('propagates write failures and leaves no temporary files behind', async () => {
    // A directory at the target path makes the atomic rename fail with EISDIR/EPERM.
    const blocked = join(dir, 'blocked.md')
    await mkdir(blocked)
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: blocked })

    const result = await saveTranscriptToDisk({ filename: 'chat', format: 'md', content: '# hi\n' }, () => null)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.canceled).toBe(false)
      expect(result.error.length).toBeGreaterThan(0)
    }
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])

    // A regular file where the parent directory should be fails before any temp file exists.
    const asFile = join(dir, 'not-a-dir')
    await writeFile(asFile, 'x')
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: join(asFile, 'out.json') })
    const nested = await saveTranscriptToDisk({ filename: 'chat', format: 'json', content: '{}' }, () => null)
    expect(nested.ok).toBe(false)
  })

  it('reports save-dialog errors instead of throwing across IPC', async () => {
    mocks.showSaveDialog.mockRejectedValue(new Error('dialog unavailable'))
    const result = await saveTranscriptToDisk({ filename: 'chat', format: 'md', content: '# hi\n' }, () => null)
    expect(result).toEqual({ ok: false, canceled: false, error: 'dialog unavailable' })
  })

  it('registers the IPC channel and only serves the main frame of the desktop window', async () => {
    const { win, event } = fakeWindow()
    registerTranscriptExportIpc(() => win)
    expect(mocks.handle).toHaveBeenCalledWith(TRANSCRIPT_EXPORT_CHANNEL, expect.any(Function))
    const handler = mocks.handle.mock.calls[0]?.[1] as Handler

    const target = join(dir, 'ok.json')
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
    await expect(handler(event, { filename: 'ok', format: 'json', content: '{"a":1}' })).resolves.toMatchObject({
      ok: true,
      canceled: false,
      filePath: target
    })

    const foreignSender = { sender: {}, senderFrame: event.senderFrame } as unknown as IpcMainInvokeEvent
    expect(() => handler(foreignSender, { filename: 'x', format: 'md', content: '' })).toThrow('Desktop window required')

    const subFrame = { sender: event.sender, senderFrame: { id: 99 } } as unknown as IpcMainInvokeEvent
    expect(() => handler(subFrame, { filename: 'x', format: 'md', content: '' })).toThrow('Desktop window required')

    // A secondary window is rejected even when Electron could resolve it from the sender.
    const secondary = fakeWindow()
    mocks.fromWebContents.mockReturnValue(secondary.win)
    registerTranscriptExportIpc(() => null)
    const noPrimary = mocks.handle.mock.calls[1]?.[1] as Handler
    expect(() => noPrimary(secondary.event, { filename: 'x', format: 'md', content: '' })).toThrow(
      'Desktop window required'
    )
    expect(mocks.fromWebContents).not.toHaveBeenCalled()
  })
})
