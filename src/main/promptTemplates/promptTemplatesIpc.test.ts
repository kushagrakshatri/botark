import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const userDataDir = { current: '' }
const handlers = new Map<string, (event: unknown, raw: unknown) => unknown>()
const sent: Array<{ channel: string; payload: unknown }> = []
const mainFrame = { id: 1 }
const webContents = {
  mainFrame,
  isDestroyed: () => false,
  send: (channel: string, payload: unknown) => {
    sent.push({ channel, payload })
  }
}
const win = { isDestroyed: () => false, webContents }

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir.current },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    }
  }
}))

import {
  PROMPT_TEMPLATES_CHANGED_CHANNEL,
  PROMPT_TEMPLATES_CHANNEL,
  PROMPT_TEMPLATES_FILE,
  PROMPT_TEMPLATE_MAX_COUNT,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import { registerPromptTemplatesIpc, resetPromptTemplatesForTests } from './promptTemplatesIpc'

function invoke(
  raw: unknown,
  event: unknown = { sender: webContents, senderFrame: mainFrame }
): Promise<PromptTemplatesStateView> {
  return Promise.resolve(handlers.get(PROMPT_TEMPLATES_CHANNEL)!(event, raw) as PromptTemplatesStateView)
}

describe('promptTemplatesIpc', () => {
  beforeEach(() => {
    userDataDir.current = mkdtempSync(join(tmpdir(), 'botark-prompt-ipc-'))
    handlers.clear()
    sent.length = 0
    resetPromptTemplatesForTests()
    registerPromptTemplatesIpc(() => win as never)
  })

  afterEach(() => {
    resetPromptTemplatesForTests()
    rmSync(userDataDir.current, { recursive: true, force: true })
  })

  it('rejects calls from other webContents, subframes, missing frames, or without a window', async () => {
    await expect(invoke({ op: 'list' }, { sender: {}, senderFrame: mainFrame })).rejects.toThrow('Desktop window required')
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: { id: 2 } })).rejects.toThrow(
      'Desktop window required'
    )
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: undefined })).rejects.toThrow(
      'Desktop window required'
    )
    await expect(invoke({ op: 'list' }, { sender: webContents })).rejects.toThrow('Desktop window required')

    resetPromptTemplatesForTests()
    registerPromptTemplatesIpc(() => null)
    await expect(invoke({ op: 'list' })).rejects.toThrow('Desktop window required')
  })

  it('validates operations and payload caps before touching disk', async () => {
    await expect(invoke({ op: 'nope' })).rejects.toThrow(TypeError)
    await expect(invoke('list')).rejects.toThrow(TypeError)
    await expect(invoke({ op: 'create', draft: { title: '', body: 'x' } })).rejects.toThrow(TypeError)
    await expect(invoke({ op: 'create', draft: { title: 'T', body: 'x'.repeat(16 * 1024 + 1) } })).rejects.toThrow(TypeError)
    await expect(
      invoke({
        op: 'import',
        templates: Array.from({ length: PROMPT_TEMPLATE_MAX_COUNT + 1 }, () => ({ title: 'T', body: 'b' }))
      })
    ).rejects.toThrow(TypeError)
    expect(existsSync(join(userDataDir.current, PROMPT_TEMPLATES_FILE))).toBe(false)
  })

  it('handles CRUD, broadcasts changes, persists 0600, and wipes on factory reset', async () => {
    expect(await invoke({ op: 'list' })).toEqual({ seeded: false, templates: [] })

    const created = await invoke({
      op: 'create',
      draft: { title: 'Review', description: 'Diff review', body: 'Review {{file}}', trigger: 'rev' }
    })
    expect(created.templates).toHaveLength(1)
    expect(sent.at(-1)?.channel).toBe(PROMPT_TEMPLATES_CHANGED_CHANNEL)
    const filePath = join(userDataDir.current, PROMPT_TEMPLATES_FILE)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    const id = created.templates[0]!.id

    const updated = await invoke({ op: 'update', id, draft: { title: 'Review 2', body: 'New {{x}}' } })
    expect(updated.templates[0]).toMatchObject({ title: 'Review 2', body: 'New {{x}}' })
    expect((await invoke({ op: 'togglePin', id })).templates[0]?.pinned).toBe(true)
    expect((await invoke({ op: 'recordUse', id })).templates[0]?.usageCount).toBe(1)
    expect((await invoke({ op: 'import', templates: [{ title: 'Extra', body: 'e' }] })).templates).toHaveLength(2)
    expect((await invoke({ op: 'delete', id })).templates).toHaveLength(1)

    const wiped = await invoke({ op: 'wipe' })
    expect(wiped).toEqual({ seeded: false, templates: [] })
    expect(existsSync(filePath)).toBe(false)
    expect(sent.at(-1)).toEqual({ channel: PROMPT_TEMPLATES_CHANGED_CHANNEL, payload: wiped })
  })
})
