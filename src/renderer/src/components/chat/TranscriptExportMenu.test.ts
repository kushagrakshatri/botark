import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptDocument } from '@shared/transcriptExport'
import { ToastHost } from '@/components/ui/ToastHost'
import { usePrefsStore } from '@/store/prefsStore'
import { useToastStore } from '@/store/toastStore'
import { TranscriptExportMenu } from './TranscriptExportMenu'

const clipboardMock = vi.hoisted(() => ({
  writeText: vi.fn<(text: string) => Promise<void>>()
}))

// Render menu items inline as buttons so the dropdown actions are directly clickable in Node.
vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-menu': '' }, children),
  MenuTrigger: ({ children }: { children?: ReactNode }) => children,
  MenuContent: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-menu-content': '' }, children),
  MenuSeparator: () => createElement('hr'),
  MenuItem: ({
    children,
    onSelect,
    disabled
  }: {
    children?: ReactNode
    onSelect?: (event: unknown) => void
    disabled?: boolean
  }) => createElement('button', { type: 'button', role: 'menuitem', disabled, onClick: (e: unknown) => onSelect?.(e) }, children)
}))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    target: unknown = null

    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }

    preventDefault() {
      this.defaultPrevented = true
    }
  }

  class FakeNode {
    nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
    disabled = false
    attributes: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign({}, {
      setProperty(this: Record<string, unknown>, name: string, value: string) {
        this[name] = value
      }
    })

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get className(): string {
      return this.attributes.class ?? ''
    }

    set className(value: string) {
      this.attributes.class = value
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }

    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }

    appendChild(child: FakeNode): FakeNode {
      return this.insertBefore(child, null)
    }

    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      const index = ref ? this.childNodes.indexOf(ref) : -1
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
      child.parentNode = this
      return child
    }

    removeChild(child: FakeNode): FakeNode {
      const index = this.childNodes.indexOf(child)
      if (index >= 0) this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }

    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      let cursor: FakeNode | null = this
      while (cursor) {
        for (const listener of [...(cursor.listeners[event.type] ?? [])]) listener.call(cursor, event)
        cursor = cursor.parentNode
      }
      return !event.defaultPrevented
    }

    contains(): boolean {
      return false
    }

    focus() {}
    blur() {}

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    Event: FakeEvent,
    localStorage,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      userAgent: 'node',
      language: 'en',
      clipboard: { writeText: clipboardMock.writeText }
    }
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function menuItem(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes.role === 'menuitem' && node.textContent.trim() === label)
}

function toasts(root: TestNode): TestNode[] {
  return allNodes(root).filter((node) => node.attributes['data-toast-kind'] !== undefined)
}

const sampleDoc: TranscriptDocument = {
  kind: 'bot',
  title: '../Assistant (Hermes)',
  exportedAt: Date.UTC(2026, 10, 27, 8, 35, 0),
  platform: { id: 'hermes', name: 'Hermes' },
  participants: [
    { name: 'Me', role: 'user' },
    { name: 'Assistant', role: 'bot', platform: 'Hermes' }
  ],
  messages: [{ sender: 'Me', role: 'user', timestamp: Date.UTC(2026, 10, 27, 8, 35, 0), text: 'Hello **world**' }]
}

describe('TranscriptExportMenu', () => {
  const initialLocale = usePrefsStore.getState().locale
  const save = vi.fn()
  let container: TestNode
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    save.mockReset()
    clipboardMock.writeText.mockReset()
    clipboardMock.writeText.mockResolvedValue(undefined)
    useToastStore.getState().clear()
    usePrefsStore.setState({ locale: 'en' })
    ;(window as unknown as Record<string, unknown>).electron = {
      platform: 'darwin',
      transcriptExport: { save }
    }
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    useToastStore.getState().clear()
    usePrefsStore.setState({ locale: initialLocale })
    delete (window as unknown as Record<string, unknown>).electron
    vi.useRealTimers()
  })

  async function mount(locale: 'en' | 'zh' | 'ja' = 'en') {
    usePrefsStore.setState({ locale })
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(TranscriptExportMenu, { getDocument: () => sampleDoc }),
          createElement(ToastHost)
        )
      )
    })
  }

  async function click(label: string) {
    const item = menuItem(container, label)
    expect(item, `menu item ${label}`).toBeDefined()
    await act(async () => {
      item!.dispatchEvent(new Event('click'))
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('renders the export trigger and all three transcript actions', async () => {
    await mount()
    expect(allNodes(container).some((node) => node.attributes['aria-label'] === 'Export conversation')).toBe(true)
    expect(menuItem(container, 'Export as Markdown (.md)')).toBeDefined()
    expect(menuItem(container, 'Export as JSON (.json)')).toBeDefined()
    expect(menuItem(container, 'Copy as Markdown')).toBeDefined()
  })

  it('saves Markdown through the native IPC bridge with a sanitized filename and shows a success toast', async () => {
    save.mockResolvedValue({ ok: true, canceled: false, filePath: '/tmp/Assistant-Hermes.md', filename: 'Assistant-Hermes.md', byteLength: 42 })
    await mount()
    await click('Export as Markdown (.md)')

    expect(save).toHaveBeenCalledOnce()
    const request = save.mock.calls[0]?.[0]
    expect(request.format).toBe('md')
    expect(request.filename).toBe('Assistant-Hermes.md')
    expect(request.content).toContain('# ../Assistant (Hermes)')
    expect(request.content).toContain('Hello **world**')

    const [toast] = toasts(container)
    expect(toast?.attributes['data-toast-kind']).toBe('success')
    expect(toast?.textContent).toContain('Transcript saved to Assistant-Hermes.md')
  })

  it('saves whitelisted JSON through the native IPC bridge', async () => {
    save.mockResolvedValue({ ok: true, canceled: false, filePath: '/tmp/Assistant-Hermes.json', filename: 'Assistant-Hermes.json', byteLength: 99 })
    await mount()
    await click('Export as JSON (.json)')

    const request = save.mock.calls[0]?.[0]
    expect(request.format).toBe('json')
    expect(request.filename).toBe('Assistant-Hermes.json')
    expect(JSON.parse(request.content)).toMatchObject({ kind: 'bot', title: '../Assistant (Hermes)' })
  })

  it('copies Markdown to the clipboard and shows localized success feedback', async () => {
    await mount('ja')
    await click('Markdown としてコピー')

    expect(clipboardMock.writeText).toHaveBeenCalledOnce()
    expect(clipboardMock.writeText.mock.calls[0]?.[0]).toContain('Hello **world**')
    expect(save).not.toHaveBeenCalled()

    const [toast] = toasts(container)
    expect(toast?.attributes['data-toast-kind']).toBe('success')
    expect(toast?.textContent).toContain('Markdown をコピーしました')
  })

  it('surfaces a localized notice when the save dialog is canceled', async () => {
    save.mockResolvedValue({ ok: true, canceled: true })
    await mount('zh')
    await click('导出为 Markdown (.md)')

    const [toast] = toasts(container)
    expect(toast?.attributes['data-toast-kind']).toBe('info')
    expect(toast?.attributes.role).toBe('status')
    expect(toast?.textContent).toContain('已取消导出')
  })

  it('surfaces a localized error alert when the native write fails', async () => {
    save.mockResolvedValue({ ok: false, canceled: false, error: 'EACCES: permission denied' })
    await mount('en')
    await click('Export as JSON (.json)')

    const [toast] = toasts(container)
    expect(toast?.attributes['data-toast-kind']).toBe('error')
    expect(toast?.attributes.role).toBe('alert')
    expect(toast?.textContent).toContain('Could not export transcript: EACCES: permission denied')
  })

  it('surfaces a localized error alert when the clipboard write rejects', async () => {
    clipboardMock.writeText.mockRejectedValue(new Error('clipboard blocked'))
    await mount('zh')
    await click('复制为 Markdown')

    const [toast] = toasts(container)
    expect(toast?.attributes['data-toast-kind']).toBe('error')
    expect(toast?.attributes.role).toBe('alert')
    expect(toast?.textContent).toContain('无法复制 Markdown：clipboard blocked')
  })
})
