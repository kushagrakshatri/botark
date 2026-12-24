import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { usePromptStore } from '@/store/promptStore'
import type { Bot } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import { flushRoomPersistence, stopRoom, useRooms } from './roomStore'
import { RoomView } from './RoomView'

vi.mock('@/components/chat/TranscriptSearchBar', () => ({
  TranscriptSearchBar: () => null,
  TranscriptSearchButton: () => null
}))
vi.mock('@/components/chat/MarkdownText', () => ({ MarkdownText: () => null }))
vi.mock('@/components/chat/MediaPreview', () => ({ MediaPreview: () => null }))
vi.mock('@/components/chat/NativeDocumentDialog', () => ({ NativeDocumentDialog: () => null }))
vi.mock('@/rooms/RoomGoalStrip', () => ({ RoomGoalStrip: () => null }))
vi.mock('@/rooms/WorkspaceTools', () => ({ WorkspaceTools: () => null }))
vi.mock('@/components/ui/GrokBotMark', () => ({ GrokBotMark: () => null }))
vi.mock('@/components/ui/Menu', () => ({
  Menu: () => null,
  MenuTrigger: () => null,
  MenuContent: () => null,
  MenuItem: () => null,
  MENU_SURFACE: ''
}))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key: string
    keyCode: number
    isComposing: boolean
    shiftKey: boolean

    constructor(type: string, init: { bubbles?: boolean; key?: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
      this.shiftKey = init.shiftKey ?? false
    }
    preventDefault() { this.defaultPrevented = true }
    stopPropagation() { this.propagationStopped = true }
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    scrollHeight = 0
    scrollTop = 0
    clientHeight = 0
    disabled = false
    type = 'text'
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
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
    setAttribute(name: string, value: unknown) { this.attributes[name] = String(value) }
    removeAttribute(name: string) { delete this.attributes[name] }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    hasAttribute(name: string): boolean { return Object.hasOwn(this.attributes, name) }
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
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }
    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }
    blur() {}
    select() {}
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }
    querySelector(): FakeNode | null { return null }
    createElement(tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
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
    CompositionEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    CustomEvent: class extends FakeEvent { detail: unknown; constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail } },
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1 },
    cancelAnimationFrame: () => {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    CustomEvent: win.CustomEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    CSS: { escape: (value: string) => value },
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  selectionStart: number
  selectionEnd: number
  focus: () => void
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label)
}

function findByRole(root: TestNode, role: string): TestNode[] {
  return allNodes(root).filter((node) => node.attributes?.role === role)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(field: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set
  setter?.call(field, text)
  field.selectionStart = text.length
  field.selectionEnd = text.length
  await fire(field, 'input')
}

const members: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'dot', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

const makeRoom = (id: string, title: string): CollabRoom => ({
  id,
  title,
  members,
  mode: 'auto',
  limit: 2,
  brief: '',
  messages: []
})

describe('RoomView slash commands & prompt template variables', () => {
  const initialLocale = usePrefsStore.getState().locale
  const initialPrompts = usePromptStore.getInitialState()
  let container: TestNode
  let root: Root | undefined
  const sendMessage = vi.fn(async () => ({ messageId: 'm1' }))

  beforeEach(() => {
    sendMessage.mockClear()
    usePrefsStore.setState({ locale: 'en' })
    usePromptStore.setState(
      {
        ...initialPrompts,
        templates: [
          ...initialPrompts.templates,
          {
            id: 'tpl-brief',
            title: 'Room brief',
            description: 'Ask the room about a topic',
            trigger: 'brief',
            body: 'Team, please discuss {{topic}} and decide by {{deadline}}.{{cursor}}',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      },
      true
    )
    useRooms.setState({
      rooms: [makeRoom('room-a', 'Slash Room'), makeRoom('room-b', 'Other Room')],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {}
    })
    useBotStore.setState({
      infoPanelOpen: false,
      selectedBotId: 'room-a',
      bots: members.map((m) => ({
        id: m.botId, name: m.name, emoji: '', description: '', platformId: m.platform, groupId: 'g1',
        accountIds: [m.accountId], activeAccountId: m.accountId, memory: [], notes: '', createdAt: 1, unread: 0
      } as Bot)),
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      typing: {},
      activity: {}
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: () => () => {},
      sendMessage
    } as never)
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    stopRoom('room-a')
    stopRoom('room-b')
    flushRoomPersistence()
    usePromptStore.setState(initialPrompts, true)
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  async function renderRoom(id: string) {
    useBotStore.setState({ selectedBotId: id })
    await act(async () => {
      root!.render(createElement(RoomView, { key: id, id }))
    })
    const room = useRooms.getState().rooms.find((r) => r.id === id)!
    const textarea = findByLabel(container, `Message ${room.title}`)!
    await act(async () => textarea.focus())
    return textarea
  }

  it('opens on `/`, inserts a starter template into the room draft with Enter, and never auto-sends', async () => {
    const textarea = await renderRoom('room-a')

    await typeInto(textarea, '/plan')
    const options = findByRole(container, 'option')
    expect(options[0]?.textContent).toContain('/plan')
    await fire(textarea, 'keydown', { key: 'Enter' })

    expect(textarea.value).toContain('请把以下目标拆成实施步骤')
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-a')?.messages).toEqual([])
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('fills {{variables}} inline in a room, respects IME guards, and keeps room drafts isolated', async () => {
    const textarea = await renderRoom('room-a')

    await typeInto(textarea, '/brief')
    expect(findByRole(container, 'option')[0]?.textContent).toContain('Ask the room about a topic')
    await fire(textarea, 'keydown', { key: 'Enter' })

    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()
    expect(textarea.value).toBe('/brief')

    // IME Enter in the fill form must not submit.
    const topic = findByLabel(container, 'Value for topic')!
    await typeInto(topic, 'release scope')
    await fire(topic, 'keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()

    const deadline = findByLabel(container, 'Value for deadline')!
    await typeInto(deadline, 'Friday')
    const form = findByLabel(container, 'Fill in template variables')!
    await fire(form, 'submit')

    expect(textarea.value).toBe('Team, please discuss release scope and decide by Friday.')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-a')?.messages).toEqual([])
    expect(sendMessage).not.toHaveBeenCalled()

    // Switching to room B starts a fresh composer without room A's inserted draft.
    const textareaB = await renderRoom('room-b')
    expect(textareaB.value).toBe('')
    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()
  })

  it('Esc dismisses the slash popup and IME Enter on the room textarea never sends', async () => {
    const textarea = await renderRoom('room-a')

    await typeInto(textarea, '/rev')
    expect(findByLabel(container, 'Prompt templates')).toBeDefined()
    await fire(textarea, 'keydown', { key: 'Escape' })
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()

    await typeInto(textarea, '你好')
    await fire(textarea, 'compositionstart')
    await fire(textarea, 'keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-a')?.messages).toEqual([])
    expect(sendMessage).not.toHaveBeenCalled()
    expect(textarea.value).toBe('你好')
  })
})
