import { act, cloneElement, createContext, createElement, Fragment, useContext, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandPalette } from '@/components/palette/CommandPalette'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot } from '@/types'
import type { CollabRoom } from './model'
import {
  addRoom,
  createRoomFromSquad,
  flushRoomPersistence,
  renameRoom,
  setPinRoom,
  setRoomAdministrator,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'
import {
  DEFAULT_THREAD_TITLE,
  deriveRoomTitleFromPrompt,
  isGenericRoomTitle,
  roomDisplayTitle
} from './roomTitle'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { BotList } from '@/components/sidebar/BotList'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    relatedTarget: unknown = null
    key: string
    keyCode: number
    isComposing: boolean

    constructor(type: string, init: { key?: string; keyCode?: number; isComposing?: boolean; bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
    }

    preventDefault() {
      this.defaultPrevented = true
    }

    stopPropagation() {
      this.propagationStopped = true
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
    dataset: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    disabled = false
    type = 'text'
    maxLength = -1
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string {
      return this.currentValue
    }

    set value(next: string) {
      this.currentValue = String(next)
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }

    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    appendChild(child: FakeNode): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      this.childNodes.push(child)
      child.parentNode = this
      return child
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

    getAttribute(name: string): string | null {
      return this.attributes[name] ?? null
    }

    hasAttribute(name: string): boolean {
      return Object.hasOwn(this.attributes, name)
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cursor: FakeNode | null = this
      while (cursor) {
        path.push(cursor)
        cursor = cursor.parentNode
      }
      for (const node of path) {
        event.currentTarget = node
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }

    contains(other: FakeNode | null): boolean {
      let cursor = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }

    blur() {
      const doc = this.ownerDocument as unknown as { activeElement: FakeNode; body: FakeNode }
      if (doc.activeElement === this) doc.activeElement = doc.body
    }

    select() {}

    querySelector(): FakeNode | null {
      return null
    }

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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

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
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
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
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

const DialogContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {}
})

vi.mock('@radix-ui/react-dialog', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children),
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(DialogContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Overlay: (props: Record<string, unknown>) => createElement('div', props),
  Content: ({ children, onOpenAutoFocus: _oa, onCloseAutoFocus: _oc, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', { role: 'dialog', 'data-state': 'open', ...props }, children),
  Title: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('h2', props, children),
  Description: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('p', props, children),
  Close: ({ asChild, children }: { asChild?: boolean; children?: ReactElement }) => {
    const ctx = useContext(DialogContext)
    if (asChild && children) {
      return cloneElement(children, { onClick: () => ctx.onOpenChange(false) } as Record<string, unknown>)
    }
    return createElement('button', { type: 'button', onClick: () => ctx.onOpenChange(false) }, children)
  }
}))

const MenuContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {}
})

vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(MenuContext.Provider, { value: { open, onOpenChange } }, children),
  Trigger: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
    const ctx = useContext(MenuContext)
    return createElement('button', { type: 'button', ...props, onClick: () => ctx.onOpenChange(!ctx.open) }, children)
  },
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(MenuContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Content: ({ children, sideOffset: _so, side: _s, align: _a, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('div', props, children),
  Item: ({ children, onSelect, disabled, ...props }: Record<string, unknown> & { children?: ReactNode; onSelect?: () => void; disabled?: boolean }) => {
    const ctx = useContext(MenuContext)
    return createElement('button', {
      type: 'button',
      ...props,
      onClick: () => {
        if (disabled) return
        onSelect?.()
        ctx.onOpenChange(false)
      }
    }, children)
  },
  Separator: (props: Record<string, unknown>) => createElement('hr', props)
}))

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => createElement('span', { 'data-bot-avatar': seed })
}))

type TestNode = {
  nodeName: string
  name?: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findInput(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'INPUT' && node.attributes?.['aria-label'] === label)
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && (
    node.attributes?.['aria-label'] === label || node.textContent.trim() === label
  ))
}

async function fire(node: TestNode, type: string, init: { key?: string; isComposing?: boolean } = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: { key?: string; isComposing?: boolean }) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await Promise.resolve()
  })
}

async function typeInto(input: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, text)
  await fire(input, 'input')
}


const museBot: Bot = {
  id: 'Muse',
  name: 'Muse',
  description: '',
  platformId: 'dot',
  accountIds: ['acc_muse'],
  activeAccountId: 'acc_muse'
} as Bot

function seedBots() {
  useBotStore.setState({ bots: [museBot], accounts: {}, groups: [{ id: 'g-work', name: 'Workspace' }], sidebarCollapsed: false, selectedBotId: undefined, settingsOpen: false })
  useRooms.setState({ rooms: [], speakers: {}, errors: {}, slackDestinations: {} })
}

describe('coordinator room title localization', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root | undefined

  beforeEach(() => {
    seedBots()
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    vi.stubGlobal('FormData', class {
      private readonly form: TestNode
      constructor(form: TestNode) {
        this.form = form
      }
      get(name: string): string | null {
        const field = allNodes(this.form).find((node) => node.nodeName === 'INPUT' && (node.name ?? node.attributes?.['name']) === name)
        return field ? field.value : null
      }
    })
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = undefined
    }
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: initialLocale })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(['en', 'ja'] as const)('stores the canonical suffix when created under %s and re-localizes on locale switches', (createdLocale: Locale) => {
    usePrefsStore.setState({ locale: createdLocale })
    const id = setRoomAdministrator('Muse', true)!
    const stored = () => useRooms.getState().rooms.find((r) => r.id === id)!

    expect(stored().title).toBe('Muse · 管理员调度')
    const expected: Array<[Locale, string]> = [
      ['en', 'Muse · Admin-managed'],
      ['ja', 'Muse · 管理者管理'],
      ['ko', 'Muse · 관리자 관리'],
      ['es', 'Muse · Gestionado por el administrador'],
      ['zh', 'Muse · 管理员调度']
    ]
    for (const [locale, title] of expected) {
      usePrefsStore.setState({ locale })
      expect(stored().title).toBe('Muse · 管理员调度')
      expect(roomDisplayTitle(stored())).toBe(title)
    }
  })

  it('leaves manual rooms with the same suffix and custom coordinator titles untouched', () => {
    const manual: CollabRoom = { id: 'manual', title: 'Manual · 管理员调度', members: [], messages: [], brief: '', mode: 'auto', limit: 6 }
    const id = setRoomAdministrator('Muse', true)!
    renameRoom(id, 'My Dispatch')
    useRooms.setState((s) => ({ rooms: [...s.rooms, manual] }))

    for (const locale of ['en', 'ja', 'zh'] as const) {
      usePrefsStore.setState({ locale })
      expect(roomDisplayTitle(manual)).toBe('Manual · 管理员调度')
      expect(roomDisplayTitle(useRooms.getState().rooms.find((r) => r.id === id)!)).toBe('My Dispatch')
    }
  })

  it('renders localized coordinator titles in CommandPalette room rows and message hits', async () => {
    const id = setRoomAdministrator('Muse', true)!
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => (r.id === id
        ? { ...r, title: 'Muse · 管理员调度', messages: [{ id: 'm1', author: 'Muse', text: 'quarterly roadmap ready', createdAt: 1 }] }
        : r))
    }))
    usePrefsStore.setState({ locale: 'ja' })
    useBotStore.setState({ paletteOpen: true, paletteKey: 1, paletteQuery: '' })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(CommandPalette))
    })
    expect(container.textContent).toContain('Muse · 管理者管理')
    expect(container.textContent).not.toContain('Muse · 管理员调度')

    await act(async () => {
      useBotStore.setState({ paletteKey: 2, paletteQuery: 'roadmap' })
    })
    expect(container.textContent).toContain('Muse · 管理者管理')
    expect(container.textContent).not.toContain('Muse · 管理员调度')
  })

  it('lists local and PeerSync rooms in the unified workspace order in CommandPalette', async () => {
    useRooms.setState({
      rooms: [
        { id: 'room-local', title: 'Local Room', members: [], messages: [], mode: 'auto', limit: 4, brief: '' }
      ],
      speakers: {},
      errors: {}
    })
    usePeerSyncState.setState({
      state: {
        peerId: 'peer-local',
        running: true,
        disabledReason: null,
        port: 1,
        hosts: [],
        inviteToken: null,
        inviteExpiresAt: null,
        peers: [],
        transcripts: {},
        rooms: [{
          roomId: 'peer-room-1',
          title: 'Peer Room',
          epoch: 1,
          joinedEpoch: 1,
          role: 'admin',
          muted: false,
          archived: false,
          left: false,
          adminRevoked: false,
          conflict: null,
          members: [{ peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true }],
          bots: []
        }],
        roomTranscripts: {},
        localBots: [],
        pendingBots: [],
        botApprovals: [],
        relay: { enabled: false, url: null, status: 'off', error: null }
      }
    })
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    useBotStore.setState({ paletteOpen: true, paletteKey: 1, paletteQuery: '' })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(CommandPalette))
    })
    const text = container.textContent ?? ''
    expect(text).toContain('Local Room')
    expect(text).toContain('Peer Room')
    expect(text.indexOf('Muse')).toBeLessThan(text.indexOf('Local Room'))
    expect(text.indexOf('Local Room')).toBeLessThan(text.indexOf('Peer Room'))
    usePeerSyncState.setState({ state: null })
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
  })

  it('seeds inline rename with the canonical title and skips no-op commits', async () => {
    const id = setRoomAdministrator('Muse', true)!
    // Simulate a canonical title already in storage from an older version.
    useRooms.setState((s) => ({ rooms: s.rooms.map((r) => (r.id === id ? { ...r, title: 'Muse · 管理员调度' } : r)) }))
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(BotList))
    })

    await fire(findButton(container, 'Actions for Muse · Admin-managed')!, 'click')
    await fire(findButton(container, 'Rename')!, 'click')

    const input = findInput(container, 'Group chat name')!
    expect(input.value).toBe('Muse · 管理员调度')

    const roomsBefore = useRooms.getState().rooms
    await fire(input, 'keydown', { key: 'Enter' })
    expect(useRooms.getState().rooms).toBe(roomsBefore)
    expect(useRooms.getState().rooms.find((r) => r.id === id)?.title).toBe('Muse · 管理员调度')

    await fire(findButton(container, 'Actions for Muse · Admin-managed')!, 'click')
    await fire(findButton(container, 'Rename')!, 'click')
    await typeInto(findInput(container, 'Group chat name')!, 'Muse Desk · 管理员调度')
    await fire(findInput(container, 'Group chat name')!, 'keydown', { key: 'Enter' })
    expect(useRooms.getState().rooms.find((r) => r.id === id)?.title).toBe('Muse Desk · 管理员调度')

    await act(async () => {
      usePrefsStore.setState({ locale: 'ja' })
    })
    expect(roomDisplayTitle(useRooms.getState().rooms.find((r) => r.id === id)!)).toBe('Muse Desk · 管理者管理')

    await act(async () => {
      useBotStore.setState({ sidebarCollapsed: true })
      root!.render(createElement(BotList))
    })
    expect(allNodes(container).some((node) =>
      node.attributes?.['data-bot-row'] !== undefined &&
      typeof node.attributes?.title === 'string' &&
      node.attributes.title.startsWith('Muse Desk')
    )).toBe(true)
  })

  it('keeps the canonical suffix when editing the prefix from inline rename in a non-zh locale', async () => {
    const id = setRoomAdministrator('Muse', true)!
    useRooms.setState((s) => ({ rooms: s.rooms.map((r) => (r.id === id ? { ...r, title: 'Muse · 管理员调度' } : r)) }))
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(BotList))
    })

    await fire(findButton(container, 'Actions for Muse · Admin-managed')!, 'click')
    await fire(findButton(container, 'Rename')!, 'click')

    const input = findInput(container, 'Group chat name')!
    expect(input.value).toBe('Muse · 管理员调度')
    await typeInto(input, 'Muse 2 · 管理员调度')
    await fire(input, 'keydown', { key: 'Enter' })

    const renamed = useRooms.getState().rooms.find((r) => r.id === id)!
    expect(renamed.title).toBe('Muse 2 · 管理员调度')
    await act(async () => {
      usePrefsStore.setState({ locale: 'ja' })
    })
    expect(roomDisplayTitle(renamed)).toBe('Muse 2 · 管理者管理')
  })

  it('lists platform group chat bots in the workspace list with full bot actions', async () => {
    useBotStore.setState({
      bots: [{
        ...museBot,
        id: 'room-bot',
        name: 'Research Room',
        platformId: 'grok',
        isGroup: true,
        unread: 3,
        groupId: 'g-work',
        accountIds: ['acc_room'],
        activeAccountId: 'acc_room'
      }],
      groups: [{ id: 'g-work', name: 'Workspace' }],
      accounts: {
        acc_room: { id: 'acc_room', platformId: 'grok', displayName: 'Grok', handle: 'grok', status: 'online' }
      },
      selectedBotId: undefined,
      settingsOpen: false
    })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(BotList))
    })

    expect(container.textContent).toContain('Research Room')
    expect(allNodes(container).some((node) => node.attributes?.['data-bot-row'] !== undefined)).toBe(true)
    expect(allNodes(container).some((node) => node.textContent.trim() === '3')).toBe(true)

    await fire(findButton(container, 'Actions for Research Room')!, 'click')
    expect(findButton(container, 'Rename')).toBeDefined()
    expect(findButton(container, 'Bot appearance')).toBeDefined()
    expect(findButton(container, 'Pin')).toBeDefined()
    expect(findButton(container, 'Delete bot')).toBeDefined()
  })

  it('groups pinned rooms under Projects and caps Recent threads at 6 with a Show N more toggle', async () => {
    const now = Date.now()
    const pinnedProject: CollabRoom = {
      id: 'proj-hearsay',
      title: 'Hearsay',
      pinned: true,
      members: [],
      messages: [],
      mode: 'team',
      limit: 8,
      brief: '',
      createdAt: now - 10_000
    }
    const threads: CollabRoom[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `thread-${idx + 1}`,
      title: `Recent Thread ${idx + 1}`,
      pinned: false,
      members: [],
      messages: [],
      mode: 'team',
      limit: 8,
      brief: '',
      createdAt: now - idx * 1_000
    }))
    useRooms.setState({ rooms: [pinnedProject, ...threads], speakers: {}, errors: {} })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(BotList))
    })

    const text = container.textContent
    expect(text).toContain('Projects')
    expect(text).toContain('Hearsay')
    expect(text).toContain('Recent threads')
    expect(text).toContain('Recent Thread 1')
    expect(text).toContain('Recent Thread 6')
    expect(text).not.toContain('Recent Thread 7')
    expect(text).not.toContain('Recent Thread 8')
    expect(text).toContain('Show 2 more')

    const toggleMore = allNodes(container).find(
      (node) => node.attributes?.['data-testid'] === 'recent-threads-toggle-more'
    )!
    expect(toggleMore).toBeDefined()
    await fire(toggleMore, 'click')
    expect(container.textContent).toContain('Recent Thread 7')
    expect(container.textContent).toContain('Recent Thread 8')
    expect(container.textContent).toContain('Show fewer')

    await fire(toggleMore, 'click')
    expect(container.textContent).not.toContain('Recent Thread 8')

    // Collapsing the Recent threads header hides the thread list.
    const recentToggle = allNodes(container).find(
      (node) => node.nodeName === 'BUTTON' && node.attributes?.['aria-controls'] === 'recent-threads-list'
    )!
    await fire(recentToggle, 'click')
    expect(container.textContent).not.toContain('Recent Thread 1')
    expect(container.textContent).toContain('Hearsay')
  })
})

describe('auto-title helpers (isGenericRoomTitle & deriveRoomTitleFromPrompt)', () => {
  const squad = [
    { name: 'Grok Bot' },
    { name: 'Dot' },
    { name: 'Muse' },
    { name: 'Hark · Kush' }
  ]

  it('detects blank, placeholder, and member-list concatenation titles as generic', () => {
    expect(isGenericRoomTitle('', squad)).toBe(true)
    expect(isGenericRoomTitle('   ', squad)).toBe(true)
    expect(isGenericRoomTitle('New Thread', squad)).toBe(true)
    expect(isGenericRoomTitle('Team Thread', squad)).toBe(true)
    expect(isGenericRoomTitle('team thread', squad)).toBe(true)
    expect(isGenericRoomTitle('Untitled', squad)).toBe(true)
    expect(isGenericRoomTitle('新话题', squad)).toBe(true)
    expect(isGenericRoomTitle('新群聊', squad)).toBe(true)

    expect(isGenericRoomTitle('Grok Bot · Dot · Muse', squad)).toBe(true)
    expect(isGenericRoomTitle('Grok, Dot, Muse', squad)).toBe(true)
    expect(isGenericRoomTitle('Muse、Dot', squad)).toBe(true)
    expect(isGenericRoomTitle('Grok + Dot', squad)).toBe(true)
    expect(
      isGenericRoomTitle(
        'Grok Bot · Dot · kushagrakshatri16@gmail.com · Muse · Muse · Hark · Kush',
        squad
      )
    ).toBe(true)
    // Even after several original members were removed from the room
    expect(
      isGenericRoomTitle(
        'Grok Bot · Dot · kushagrakshatri16@gmail.com · Muse · Muse · Hark · Kush',
        [{ name: 'Dot' }, { name: 'Muse' }]
      )
    ).toBe(true)
  })

  it('preserves explicit human project titles and coordinator titles', () => {
    expect(isGenericRoomTitle('Hearsay', squad)).toBe(false)
    expect(isGenericRoomTitle('SuperAgent', squad)).toBe(false)
    expect(isGenericRoomTitle('Pilot', squad)).toBe(false)
    expect(isGenericRoomTitle('Closed Source', squad)).toBe(false)
    expect(isGenericRoomTitle('Adapt • Hard Team', squad)).toBe(false)
    expect(isGenericRoomTitle('Q2 · Budget', squad)).toBe(false)
    expect(isGenericRoomTitle('Muse · 管理员调度', squad)).toBe(false)
    expect(isGenericRoomTitle('Muse · Admin-managed', squad)).toBe(false)
  })

  it('derives clean titles by stripping @mentions, fillers, markdown, and URLs', () => {
    expect(
      deriveRoomTitleFromPrompt('@Dot @Grok Bot hey team, can you please debug the mobile sync timeout?')
    ).toBe('Debug the mobile sync timeout?')
    expect(
      deriveRoomTitleFromPrompt('@Hark · Kush quick question: why did CI fail on macOS? Check logs.')
    ).toBe('Why did CI fail on macOS?')
    expect(
      deriveRoomTitleFromPrompt('Hi everyone, please review **room_title** in `roomStore.ts` https://github.com/org/repo/pull/42')
    ).toBe('Review room_title in roomStore.ts')
    expect(
      deriveRoomTitleFromPrompt('> ## [Android Sync Plan](https://example.com/plan)\nSecond line ignored')
    ).toBe('Android Sync Plan')
    expect(
      deriveRoomTitleFromPrompt('请帮我排查 Android 弱网重连超时问题。顺便看看日志。')
    ).toBe('排查 Android 弱网重连超时问题')
  })

  it('truncates cleanly on English word boundaries and CJK characters, adding ellipsis only when truncated', () => {
    const short = deriveRoomTitleFromPrompt('Ship mobile room management endpoints', 48)
    expect(short).toBe('Ship mobile room management endpoints')
    expect(short.includes('…')).toBe(false)

    const longEn = deriveRoomTitleFromPrompt(
      'Implement a comprehensive distributed consensus algorithm for multi-agent room coordination',
      48
    )
    expect([...longEn].length).toBeLessThanOrEqual(48)
    expect(longEn.endsWith('…')).toBe(true)
    expect(longEn).toBe('Implement a comprehensive distributed consensus…')

    const longCjk = deriveRoomTitleFromPrompt(
      '分析为什么移动端在切换网络之后同步房间列表会出现重复标题和延迟问题',
      18
    )
    expect([...longCjk].length).toBeLessThanOrEqual(18)
    expect(longCjk.endsWith('…')).toBe(true)
  })

  it('returns empty string when nothing meaningful remains', () => {
    expect(deriveRoomTitleFromPrompt('')).toBe('')
    expect(deriveRoomTitleFromPrompt('   ')).toBe('')
    expect(deriveRoomTitleFromPrompt('@Dot @Grok Bot')).toBe('')
    expect(deriveRoomTitleFromPrompt('@Dot https://example.com')).toBe('')
    expect(deriveRoomTitleFromPrompt('Hey team, please!')).toBe('')
    expect(deriveRoomTitleFromPrompt('```\nconst x = 1\n```')).toBe('')
  })
})

describe('roomStore auto-titling, pinning, and squad cloning', () => {
  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [], speakers: {}, errors: {}, slackDestinations: {} })
  })

  it('auto-titles generic rooms on first human prompt and keeps custom project titles intact', async () => {
    const genericRoom: CollabRoom = {
      id: 'room-generic',
      title: DEFAULT_THREAD_TITLE,
      members: [
        { botId: 'b1', accountId: 'a1', platform: 'dot', name: 'Dot', cursor: 0 },
        { botId: 'b2', accountId: 'a2', platform: 'grok', name: 'Grok Bot', cursor: 0 }
      ],
      messages: [],
      mode: 'manual',
      limit: 6,
      brief: ''
    }
    const memberListRoom: CollabRoom = {
      ...genericRoom,
      id: 'room-members',
      title: 'Dot · Grok Bot'
    }
    const projectRoom: CollabRoom = {
      ...genericRoom,
      id: 'room-project',
      title: 'Hearsay',
      pinned: true
    }
    useRooms.setState({ rooms: [genericRoom, memberListRoom, projectRoom], speakers: {}, errors: {} })

    await submitBrief('room-generic', '@Dot hey team, please audit the login retry flow')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-generic')?.title).toBe(
      'Audit the login retry flow'
    )

    // Subsequent human prompts must not overwrite the derived title.
    await submitBrief('room-generic', '@Dot also check websocket reconnects')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-generic')?.title).toBe(
      'Audit the login retry flow'
    )

    await submitBrief('room-members', 'Quick question: compare Postgres vs SQLite for logs?')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-members')?.title).toBe(
      'Compare Postgres vs SQLite for logs?'
    )

    // Custom project room keeps its title even on its very first message.
    await submitBrief('room-project', 'Draft the launch announcement for Hearsay v2')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-project')?.title).toBe('Hearsay')
  })

  it('supports setPinRoom, blank addRoom defaulting to Team Thread, and createRoomFromSquad', () => {
    useBotStore.setState({
      accounts: {
        acc1: { id: 'acc1', platformId: 'dot', status: 'online', handle: 'dot', displayName: 'Dot' },
        acc2: { id: 'acc2', platformId: 'grok', status: 'online', handle: 'grok', displayName: 'Grok Bot' }
      },
      bots: [
        { id: 'bot1', name: 'Dot', emoji: '', description: '', platformId: 'dot', groupId: 'g-work', accountIds: ['acc1'], activeAccountId: 'acc1', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot2', name: 'Grok Bot', emoji: '', description: '', platformId: 'grok', groupId: 'g-work', accountIds: ['acc2'], activeAccountId: 'acc2', memory: [], notes: '', createdAt: 1, unread: 0 }
      ]
    })

    const created = addRoom('   ', ['bot1', 'bot2'], 'team', 10, { pinned: true })
    expect(created.title).toBe('Team Thread')
    expect(created.pinned).toBe(true)

    setPinRoom(created.id, false)
    expect(useRooms.getState().rooms.find((r) => r.id === created.id)?.pinned).toBe(false)
    setPinRoom(created.id, true)
    expect(useRooms.getState().rooms.find((r) => r.id === created.id)?.pinned).toBe(true)

    const fresh = createRoomFromSquad(created.id)
    expect(fresh.id).not.toBe(created.id)
    expect(fresh.title).toBe('Team Thread')
    expect(fresh.pinned).toBeUndefined()
    expect(fresh.mode).toBe('team')
    expect(fresh.limit).toBe(10)
    expect(fresh.members.map((m) => m.botId)).toEqual(['bot1', 'bot2'])
    expect(fresh.messages).toEqual([])
  })
})
