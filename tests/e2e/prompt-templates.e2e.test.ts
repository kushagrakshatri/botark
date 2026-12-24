import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import {
  PROMPT_TEMPLATES_CHANNEL,
  PROMPT_TEMPLATES_FILE,
  PROMPT_TEMPLATE_MAX_COUNT,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import { PromptTemplateStore } from '@main/promptTemplates/promptTemplateStore'
import { registerPromptTemplatesIpc, resetPromptTemplatesForTests } from '@main/promptTemplates/promptTemplatesIpc'
import { startPromptTemplatesBridge } from '@/services/promptTemplatesBridge'
import { LEGACY_PROMPT_STORAGE_KEY, usePromptStore } from '@/store/promptStore'

function request(raw: unknown): Promise<PromptTemplatesStateView> {
  return electronHarness.invokeIpc<PromptTemplatesStateView>(PROMPT_TEMPLATES_CHANNEL, raw)
}

describe('E2E: composer prompt templates & slash commands', () => {
  const initialPrompts = usePromptStore.getInitialState()
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let storage: Map<string, string>
  let stopRenderer: (() => void) | undefined

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetPromptTemplatesForTests()
    registerPromptTemplatesIpc(() => win as unknown as Electron.BrowserWindow)

    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    usePromptStore.setState(initialPrompts, true)
    storage.clear()
  })

  afterEach(() => {
    stopRenderer?.()
    stopRenderer = undefined
    resetPromptTemplatesForTests()
    vi.unstubAllGlobals()
    usePromptStore.setState(initialPrompts, true)
    electronHarness.cleanup()
  })

  it('seeds starters into a 0600 main-process file, syncs renderer CRUD to disk, and broadcasts updates', async () => {
    const filePath = join(electronHarness.userDataDir, PROMPT_TEMPLATES_FILE)
    stopRenderer = startPromptTemplatesBridge()
    await vi.waitFor(() => {
      expect(existsSync(filePath)).toBe(true)
    })
    expect(usePromptStore.getState().templates.length).toBeGreaterThan(0)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    // Desktop persistence lives in the main-process file, never in renderer localStorage.
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)

    await usePromptStore.getState().save({
      title: 'Code review',
      description: 'Review a file with variables',
      body: 'Review {{file}} for {{focus}}.{{cursor}}',
      trigger: 'cr'
    })
    const created = usePromptStore.getState().templates.find((t) => t.trigger === 'cr')!
    expect(created.description).toBe('Review a file with variables')

    // A fresh main-process store instance reads back exactly what the renderer saved.
    const reloaded = new PromptTemplateStore({ filePath })
    expect(reloaded.get(created.id)).toMatchObject({
      title: 'Code review',
      body: 'Review {{file}} for {{focus}}.{{cursor}}'
    })

    await usePromptStore.getState().save({ title: 'Renamed', body: 'Body' }, created.id)
    expect(new PromptTemplateStore({ filePath }).get(created.id)?.title).toBe('Renamed')

    await usePromptStore.getState().remove(created.id)
    expect(new PromptTemplateStore({ filePath }).get(created.id)).toBeUndefined()
  })

  it('migrates a legacy renderer localStorage library into the 0600 file and deletes the legacy key', async () => {
    storage.set(
      LEGACY_PROMPT_STORAGE_KEY,
      JSON.stringify({
        state: { templates: [{ id: 'legacy-1', title: 'Legacy', content: 'From {{who}}', trigger: 'leg' }] },
        version: 0
      })
    )
    stopRenderer = startPromptTemplatesBridge()
    await vi.waitFor(() => {
      expect(usePromptStore.getState().templates.some((t) => t.id === 'legacy-1')).toBe(true)
    })
    expect(usePromptStore.getState().templates[0]).toMatchObject({ id: 'legacy-1', body: 'From {{who}}' })
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)
    expect(existsSync(join(electronHarness.userDataDir, PROMPT_TEMPLATES_FILE))).toBe(true)
  })

  it('rejects forged frames, unknown ops, and payloads over the caps', async () => {
    await expect(request({ op: 'exec' })).rejects.toThrow(TypeError)
    await expect(request({ op: 'create', draft: { title: 'x'.repeat(121), body: 'b' } })).rejects.toThrow(TypeError)
    await expect(request({ op: 'create', draft: { title: 'Big', body: 'x'.repeat(16 * 1024 + 1) } })).rejects.toThrow(
      TypeError
    )
    const tooManyVars = Array.from({ length: 21 }, (_, i) => `{{v${i}}}`).join(' ')
    await expect(request({ op: 'create', draft: { title: 'Vars', body: tooManyVars } })).rejects.toThrow(TypeError)

    // Fill to the 200-template cap and confirm the 201st is rejected.
    await request({
      op: 'replaceAll',
      templates: Array.from({ length: PROMPT_TEMPLATE_MAX_COUNT }, (_, i) => ({
        id: `t-${i}`,
        title: `T${i}`,
        body: 'b',
        createdAt: 1,
        updatedAt: 1
      }))
    })
    await expect(request({ op: 'create', draft: { title: '201st', body: 'b' } })).rejects.toThrow(/Maximum of 200/)

    const handler = electronHarness.ipcHandlers.get(PROMPT_TEMPLATES_CHANNEL)!
    await expect(
      Promise.resolve(handler({ sender: {}, senderFrame: win.webContents.mainFrame }, { op: 'list' }))
    ).rejects.toThrow('Desktop window required')
    await expect(
      Promise.resolve(handler({ sender: win.webContents, senderFrame: { id: 'subframe' } }, { op: 'list' }))
    ).rejects.toThrow('Desktop window required')
  })

  it('recovers from a corrupt file on disk and wipes everything on factory reset', async () => {
    await request({ op: 'create', draft: { title: 'Keep', body: 'secret prompt', trigger: 'keep' } })
    const filePath = join(electronHarness.userDataDir, PROMPT_TEMPLATES_FILE)
    expect(existsSync(filePath)).toBe(true)

    // Corrupt the file and restart the main-process store: it recovers empty and keeps a .corrupt copy.
    writeFileSync(filePath, '{corrupt-json')
    resetPromptTemplatesForTests()
    registerPromptTemplatesIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'list' })).toEqual({ seeded: false, templates: [] })
    expect(readdirSync(electronHarness.userDataDir).some((name) => name.includes('.corrupt-'))).toBe(true)

    await request({ op: 'create', draft: { title: 'Again', body: 'to be wiped' } })
    stopRenderer = startPromptTemplatesBridge()
    await vi.waitFor(() => {
      expect(usePromptStore.getState().templates.map((t) => t.title)).toEqual(['Again'])
    })

    // Factory reset path: wipeAll deletes the 0600 file and clears renderer state.
    await usePromptStore.getState().wipeAll()
    expect(existsSync(filePath)).toBe(false)
    expect(usePromptStore.getState().templates).toEqual([])
    expect(await request({ op: 'list' })).toEqual({ seeded: false, templates: [] })
  })
})
