import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PromptTemplatesRequest, PromptTemplatesStateView } from '@shared/promptTemplates'
import { LEGACY_PROMPT_STORAGE_KEY, starterPromptTemplates, usePromptStore } from '@/store/promptStore'
import { startPromptTemplatesBridge } from './promptTemplatesBridge'

interface FakeBridge {
  request: ReturnType<typeof vi.fn<(req: PromptTemplatesRequest) => Promise<PromptTemplatesStateView>>>
  onChanged: ReturnType<typeof vi.fn>
  emit: (view: PromptTemplatesStateView) => void
}

function createFakeBridge(initial: PromptTemplatesStateView): FakeBridge {
  let state = initial
  let listener: ((view: PromptTemplatesStateView) => void) | undefined
  let seq = 0
  const request = vi.fn(async (req: PromptTemplatesRequest): Promise<PromptTemplatesStateView> => {
    switch (req.op) {
      case 'list':
        return state
      case 'create':
        seq++
        state = {
          seeded: true,
          templates: [
            ...state.templates,
            { id: `srv-${seq}`, ...req.draft, pinned: false, usageCount: 0, createdAt: 1, updatedAt: 1 }
          ]
        }
        return state
      case 'update':
        state = {
          seeded: true,
          templates: state.templates.map((t) => (t.id === req.id ? { ...t, ...req.draft, updatedAt: 2 } : t))
        }
        return state
      case 'delete':
        state = { ...state, templates: state.templates.filter((t) => t.id !== req.id) }
        return state
      case 'togglePin':
        state = { ...state, templates: state.templates.map((t) => (t.id === req.id ? { ...t, pinned: !t.pinned } : t)) }
        return state
      case 'recordUse':
        state = {
          ...state,
          templates: state.templates.map((t) => (t.id === req.id ? { ...t, usageCount: (t.usageCount ?? 0) + 1 } : t))
        }
        return state
      case 'replaceAll':
        state = { seeded: true, templates: req.templates }
        return state
      case 'import':
        state = {
          seeded: true,
          templates: [
            ...state.templates,
            ...req.templates.map((draft, i) => ({ id: `imp-${i}`, ...draft, createdAt: 1, updatedAt: 1 }))
          ]
        }
        return state
      case 'wipe':
        state = { seeded: false, templates: [] }
        return state
    }
  })
  return {
    request,
    onChanged: vi.fn((fn: (view: PromptTemplatesStateView) => void) => {
      listener = fn
      return () => {
        listener = undefined
      }
    }),
    emit: (view) => listener?.(view)
  }
}

describe('promptTemplatesBridge & desktop-backed promptStore', () => {
  const initial = usePromptStore.getInitialState()
  let storage: Map<string, string>
  let stop: (() => void) | undefined

  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    usePromptStore.setState(initial, true)
    storage.clear()
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    vi.unstubAllGlobals()
    usePromptStore.setState(initial, true)
  })

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('hydrates from the main process when seeded and clears any leftover legacy key', async () => {
    storage.set(LEGACY_PROMPT_STORAGE_KEY, '{"state":{"templates":[]}}')
    const remote = {
      seeded: true,
      templates: [{ id: 'r1', title: 'Remote', body: 'Hello {{name}}', createdAt: 5, updatedAt: 5 }]
    }
    const bridge = createFakeBridge(remote)
    vi.stubGlobal('window', { electron: { promptTemplates: bridge } })

    stop = startPromptTemplatesBridge()
    await flush()

    expect(bridge.request).toHaveBeenCalledWith({ op: 'list' })
    expect(usePromptStore.getState().templates).toMatchObject(remote.templates)
    expect(usePromptStore.getState().hydrated).toBe(true)
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)
  })

  it('migrates a legacy localStorage library into an unseeded main-process store', async () => {
    storage.set(
      LEGACY_PROMPT_STORAGE_KEY,
      JSON.stringify({
        state: {
          templates: [{ id: 'old-1', title: 'Legacy', content: 'Old {{x}} body', trigger: 'legacy', createdAt: 1, updatedAt: 1 }]
        },
        version: 0
      })
    )
    const bridge = createFakeBridge({ seeded: false, templates: [] })
    vi.stubGlobal('window', { electron: { promptTemplates: bridge } })

    stop = startPromptTemplatesBridge()
    await flush()

    expect(bridge.request).toHaveBeenCalledWith({
      op: 'replaceAll',
      templates: [expect.objectContaining({ id: 'old-1', title: 'Legacy', body: 'Old {{x}} body', trigger: 'legacy' })]
    })
    expect(usePromptStore.getState().templates.map((t) => t.id)).toEqual(['old-1'])
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)
  })

  it('seeds starter templates on a fresh install and applies broadcast changes', async () => {
    const bridge = createFakeBridge({ seeded: false, templates: [] })
    vi.stubGlobal('window', { electron: { promptTemplates: bridge } })

    stop = startPromptTemplatesBridge()
    await flush()

    const replaceCall = bridge.request.mock.calls.find(([req]) => req.op === 'replaceAll')?.[0]
    expect(replaceCall?.op === 'replaceAll' && replaceCall.templates.map((t) => t.trigger)).toEqual(
      starterPromptTemplates().map((t) => t.trigger)
    )

    bridge.emit({
      seeded: true,
      templates: [{ id: 'x', title: 'Pushed', body: 'b', createdAt: 1, updatedAt: 1 }]
    })
    expect(usePromptStore.getState().templates.map((t) => t.title)).toEqual(['Pushed'])
  })

  it('routes mutations through IPC, never writes localStorage, and rolls back on main-side rejection', async () => {
    const bridge = createFakeBridge({ seeded: true, templates: [] })
    vi.stubGlobal('window', { electron: { promptTemplates: bridge } })

    await usePromptStore.getState().save({ title: 'New', body: 'Hi {{who}}', description: 'Greeting' })
    expect(bridge.request).toHaveBeenCalledWith({
      op: 'create',
      draft: { title: 'New', body: 'Hi {{who}}', description: 'Greeting' }
    })
    expect(usePromptStore.getState().templates[0]?.id).toBe('srv-1')
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)

    bridge.request.mockRejectedValueOnce(new Error('Maximum of 200 templates reached'))
    await expect(usePromptStore.getState().save({ title: 'Overflow', body: 'x' })).rejects.toThrow('Maximum of 200')
    expect(usePromptStore.getState().templates.map((t) => t.title)).toEqual(['New'])
  })

  it('wipeAll clears the main-process store, renderer state, and legacy key on factory reset', async () => {
    storage.set(LEGACY_PROMPT_STORAGE_KEY, '{"state":{"templates":[]}}')
    const bridge = createFakeBridge({
      seeded: true,
      templates: [{ id: 'a', title: 'Secret', body: 'b', createdAt: 1, updatedAt: 1 }]
    })
    vi.stubGlobal('window', { electron: { promptTemplates: bridge } })

    await usePromptStore.getState().wipeAll()
    expect(bridge.request).toHaveBeenCalledWith({ op: 'wipe' })
    expect(usePromptStore.getState().templates).toEqual([])
    expect(storage.has(LEGACY_PROMPT_STORAGE_KEY)).toBe(false)
  })
})
