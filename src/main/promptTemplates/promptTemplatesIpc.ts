import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  PROMPT_TEMPLATES_CHANNEL,
  PROMPT_TEMPLATES_CHANGED_CHANNEL,
  PROMPT_TEMPLATES_FILE,
  parsePromptTemplatesRequest,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import { PromptTemplateStore } from './promptTemplateStore'

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let store: PromptTemplateStore | null = null

function sendToMainWindow(channel: string, payload: unknown): boolean {
  const win = windowProvider?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  win.webContents.send(channel, payload)
  return true
}

function getStore(): PromptTemplateStore {
  if (!store) {
    store = new PromptTemplateStore({ filePath: join(app.getPath('userData'), PROMPT_TEMPLATES_FILE) })
  }
  return store
}

function emitChanged(current: PromptTemplateStore): PromptTemplatesStateView {
  const view = current.snapshot()
  sendToMainWindow(PROMPT_TEMPLATES_CHANGED_CHANNEL, view)
  return view
}

function assertDesktopSender(event: IpcMainInvokeEvent): void {
  const win = windowProvider?.()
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
}

export function registerPromptTemplatesIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  if (registered) return
  registered = true
  ipcMain.handle(PROMPT_TEMPLATES_CHANNEL, async (event, raw: unknown): Promise<PromptTemplatesStateView> => {
    assertDesktopSender(event)
    const request = parsePromptTemplatesRequest(raw)
    const current = getStore()
    switch (request.op) {
      case 'list':
        return current.snapshot()
      case 'create':
        current.create(request.draft)
        return emitChanged(current)
      case 'update':
        current.update(request.id, request.draft)
        return emitChanged(current)
      case 'delete':
        current.delete(request.id)
        return emitChanged(current)
      case 'togglePin':
        current.togglePin(request.id)
        return emitChanged(current)
      case 'recordUse':
        current.recordUse(request.id)
        return emitChanged(current)
      case 'import':
        current.importMany(request.templates)
        return emitChanged(current)
      case 'replaceAll':
        current.replaceAll(request.templates)
        return emitChanged(current)
      case 'wipe':
        current.wipe()
        return emitChanged(current)
    }
  })
}

/** Read-only access to the template library for the local mobile sync bridge; `null` when unavailable. */
export function getPromptTemplateStoreForMobile(): PromptTemplateStore | null {
  try {
    return getStore()
  } catch {
    return null
  }
}

export function resetPromptTemplatesForTests(): void {
  store = null
  registered = false
  windowProvider = null
  try {
    ipcMain.removeHandler(PROMPT_TEMPLATES_CHANNEL)
  } catch {
    /* not registered */
  }
}
