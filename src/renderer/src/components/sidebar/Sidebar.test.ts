import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLATFORM_SETTINGS_ENTRIES } from '@/components/settings/settingsTabs'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'
import { Sidebar } from './Sidebar'

vi.mock('@/rooms/RoomSidebarList', () => ({ RoomDndNotice: () => null }))
vi.mock('@/components/onboarding/onboardingState', () => ({ hasSeenOnboarding: () => true }))
vi.mock('@/components/ui/GrokBotMark', () => ({ GrokBotMark: () => null }))
vi.mock('@/components/sidebar/WorkspaceNavButton', () => ({ WorkspaceNavButton: () => null }))
vi.mock('@/components/peers/PeerList', () => ({ PeerList: () => null }))
vi.mock('./BotList', () => ({ BotList: () => null }))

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
  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  win.localStorage = localStorage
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

function makeBot(id: string, platformId: Bot['platformId']): Bot {
  return {
    id,
    name: id,
    emoji: '',
    description: '',
    platformId,
    groupId: 'grp-a',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

describe('Sidebar settings gear default tab', () => {
  const initialBots = useBotStore.getState().bots
  const initialSelected = useBotStore.getState().selectedBotId
  const initialCollapsed = useBotStore.getState().sidebarCollapsed
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    flushWorkspacePersistence()
    useBotStore.setState({
      bots: initialBots,
      selectedBotId: initialSelected,
      sidebarCollapsed: initialCollapsed,
      settingsOpen: false,
      settingsTab: 'overview'
    })
    usePrefsStore.setState({ locale: initialLocale })
  })

  async function openSettingsFromGear(collapsed: boolean): Promise<void> {
    await act(async () => {
      useBotStore.setState({ sidebarCollapsed: collapsed, settingsOpen: false, settingsTab: 'overview' })
      root.render(createElement(Sidebar, { onAddBot: () => {} }))
    })
    const button = allNodes(container).find((node) =>
      node.nodeName === 'BUTTON' && (
        node.attributes?.['aria-label'] === 'Settings & accounts' || node.textContent.trim() === 'Settings & accounts'
      )
    )
    expect(button).toBeDefined()
    await act(async () => {
      button!.dispatchEvent(new Event('click'))
    })
  }

  it.each([false, true])('opens the selected platform account tab for every platform (collapsed=%s)', async (collapsed) => {
    const bots = PLATFORM_SETTINGS_ENTRIES.map((entry) => makeBot(`bot-${entry.id}`, entry.id))
    for (const entry of PLATFORM_SETTINGS_ENTRIES) {
      await act(async () => {
        useBotStore.setState({ bots, selectedBotId: `bot-${entry.id}` })
      })
      await openSettingsFromGear(collapsed)
      expect(useBotStore.getState().settingsOpen, entry.id).toBe(true)
      expect(useBotStore.getState().settingsTab, entry.id).toBe(entry.tab)
    }
  })

  it('falls back to muse-accounts when no bot is selected', async () => {
    useBotStore.setState({ bots: [], selectedBotId: null })
    await openSettingsFromGear(false)
    expect(useBotStore.getState().settingsOpen).toBe(true)
    expect(useBotStore.getState().settingsTab).toBe('muse-accounts')
  })
})
