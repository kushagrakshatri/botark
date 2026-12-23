import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { ChatArea } from './ChatArea'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    clipboardData?: { files: File[] }

    constructor(type: string, init: { bubbles?: boolean; clipboardData?: { files: File[] } } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.clipboardData = init.clipboardData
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
    scrollHeight = 32
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''
    private currentDefaultValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get defaultValue(): string {
      return this.currentDefaultValue
    }

    set defaultValue(next: string) {
      this.currentDefaultValue = String(next)
      if (this.tagName === 'TEXTAREA') this.currentValue = this.currentDefaultValue
    }

    get value(): string {
      return this.currentValue
    }

    set value(next: string) {
      this.currentValue = String(next)
    }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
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
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    focus() {}
    blur() {}
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }

    click() {
      this.dispatchEvent(new FakeEvent('click'))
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

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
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
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  })
})

vi.mock('@/rooms/WorkspaceTools', () => ({ WorkspaceTools: () => null }))
vi.mock('@/components/ui/Avatar', () => ({ BotAvatar: () => null }))
vi.mock('./ChatHeader', () => ({ ChatHeader: () => null }))
vi.mock('./MessageList', () => ({ MessageList: () => null, focusChatMessage: () => {} }))
vi.mock('./TranscriptSearchBar', () => ({ TranscriptSearchBar: () => null }))
vi.mock('./WebSessionPane', () => ({ WebSessionPane: () => createElement('div', { 'data-testid': 'web-session' }, 'Web session pane') }))
vi.mock('./NativeDocumentDialog', () => ({ DocumentCanvasPane: () => null }))
vi.mock('./ShareConversationDialog', () => ({ ShareConversationDialog: () => null }))
vi.mock('./ApprovalCard', () => ({ ChatApprovals: () => null }))
vi.mock('../muse/MuseBrowserCard', () => ({ MuseBrowserCard: () => null }))
vi.mock('../hark/HarkBrowserCard', () => ({ HarkBrowserCard: () => null }))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  selectionStart: number
  selectionEnd: number
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label || node.attributes?.title === label)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(textarea: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set
  setter?.call(textarea, text)
  textarea.selectionStart = text.length
  textarea.selectionEnd = text.length
  await fire(textarea, 'input')
}

function makeBot(platformId: Bot['platformId'], sessionId: string | undefined): Bot {
  const names: Partial<Record<Bot['platformId'], string>> = {
    'gemini-web': 'Gemini Web',
    dot: 'Dot',
    hark: 'Hark',
    antigravity: 'Antigravity'
  }
  return {
    id: `bot_${platformId}`,
    name: names[platformId] ?? 'Muse',
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: ['acc_1'],
    activeAccountId: 'acc_1',
    activeSessionId: sessionId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(platformId: Bot['platformId']): BotAccount {
  return { id: 'acc_1', platformId, status: 'online', handle: '@user', displayName: 'User' }
}

describe('ChatArea composer draft lifecycle', () => {
  const originalLocale = usePrefsStore.getState().locale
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
    usePrefsStore.setState({ locale: originalLocale })
  })

  function mountBot(platformId: Bot['platformId'], sessionId: string | undefined, withMessages = true) {
    const bot = makeBot(platformId, sessionId)
    useBotStore.setState({
      bots: [bot],
      selectedBotId: bot.id,
      accounts: { acc_1: makeAccount(platformId) },
      messages: {
        [bot.id]: withMessages ? [{ id: 'm1', botId: bot.id, accountId: 'acc_1', role: 'bot', text: 'Hi', createdAt: 1 }] : []
      },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })
  }

  it('preserves typed draft text and staged attachments across showWebSession toggles', async () => {
    mountBot('meta-muse', 'sess_1')
    await act(async () => {
      root.render(createElement(ChatArea))
    })

    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Draft before opening web session')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['notes-body'], 'notes.txt', { type: 'text/plain' })] }
    })
    expect(container.textContent).toContain('notes.txt')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    expect(container.textContent).toContain('Web session pane')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    expect(container.textContent).not.toContain('Web session pane')
    const restored = findByLabel(container, 'Message Muse')!
    expect(restored.value).toBe('Draft before opening web session')
    expect(container.textContent).toContain('notes.txt')
  })

  it('isolates drafts across session switches within the same bot and restores each session draft on return', async () => {
    mountBot('dot', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })

    await typeInto(findByLabel(container, 'Message Dot')!, 'Draft for session A')

    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: 'sess_b' } : b))
      }))
    })
    const sessionBInput = findByLabel(container, 'Message Dot')!
    expect(sessionBInput.value).toBe('')

    await typeInto(sessionBInput, 'Draft for session B')
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: 'sess_a' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Dot')!.value).toBe('Draft for session A')
  })

  it('preserves a follow-up draft and staged attachment when activeSessionId resolves from undefined during the first turn', async () => {
    mountBot('gemini-web', undefined, false)
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    // First user message is in flight while the session id is still unassigned.
    await act(async () => {
      useBotStore.setState({
        messages: {
          'bot_gemini-web': [
            { id: 'u1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'user', text: 'Hello', createdAt: 1, delivery: 'sending' }
          ]
        },
        typing: { 'bot_gemini-web': true }
      })
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await typeInto(textarea, 'Follow-up typed during first turn')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['png-bytes'], 'shot.png', { type: 'image/png' })] }
    })
    expect(container.textContent).toContain('shot.png')

    // applyReceipt resolves the session id while the user is drafting the follow-up.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_resolved' } : b)),
        messages: {
          ...s.messages,
          'bot_gemini-web': [
            { id: 'u1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'user', text: 'Hello', createdAt: 1, delivery: 'sent' },
            { id: 'b1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'bot', text: 'Hi there', createdAt: 2 }
          ]
        },
        typing: {}
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('Follow-up typed during first turn')
    expect(container.textContent).toContain('shot.png')

    // The migrated draft is bound to sess_resolved, so switching away and back restores it.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_other' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('')
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_resolved' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('Follow-up typed during first turn')
    expect(container.textContent).toContain('shot.png')
  })

  it('preserves a fresh-chat draft when closing showWebSession triggers hydration resolving activeSessionId', async () => {
    mountBot('hark', undefined, false)
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Hark')!, 'Draft before web session hydration')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    await act(async () => {
      useBotStore.getState().closeWebSession()
    })
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_hark' ? { ...b, activeSessionId: 'conv_main' } : b)),
        messages: {
          ...s.messages,
          bot_hark: [{ id: 'h1', botId: 'bot_hark', accountId: 'acc_1', role: 'bot', text: 'Synced history', createdAt: 1 }]
        }
      }))
    })
    expect(findByLabel(container, 'Message Hark')!.value).toBe('Draft before web session hydration')
  })

  it('allocates a distinct empty draft token on every fresh-session reset even when activeSessionId stays undefined', async () => {
    mountBot('antigravity', 'sess_existing')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Existing session draft')

    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')

    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Stale unsubmitted new-chat draft')
    // Clicking New chat again while still on an empty undefined session must not revive that draft.
    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')

    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_existing' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Existing session draft')
  })

  it('ignores a late-finishing attachment read from an unmounted composer after A -> B -> A so newer text in A is not clobbered', async () => {
    mountBot('dot', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Dot')!, 'Original A')

    let finishRead!: (buf: ArrayBuffer) => void
    const slowFile = new File(['x'], 'slow.txt', { type: 'text/plain' })
    vi.spyOn(slowFile, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finishRead = resolve }))
    await fire(findByLabel(container, 'Message Dot')!, 'paste', { clipboardData: { files: [slowFile] } })
    expect(container.textContent).toContain('slow.txt')

    const switchSession = async (sessionId: string) => {
      await act(async () => {
        useBotStore.setState((s) => ({
          bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: sessionId } : b))
        }))
      })
    }
    await switchSession('sess_b')
    await switchSession('sess_a')
    const remountedA = findByLabel(container, 'Message Dot')!
    expect(remountedA.value).toBe('Original A')
    await typeInto(remountedA, 'Original A — newer edit')

    // The first (now unmounted) sess_a composer finishes reading slow.txt.
    await act(async () => {
      finishRead(new Uint8Array([120]).buffer)
      await Promise.resolve()
    })

    await switchSession('sess_b')
    await switchSession('sess_a')
    expect(findByLabel(container, 'Message Dot')!.value).toBe('Original A — newer edit')
  })

  it('does not clobber an existing session draft when returning from an unsubmitted empty fresh chat', async () => {
    mountBot('antigravity', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Draft for A')

    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Unsent new-chat draft')

    // Switching back to sess_a restores its populated transcript alongside activeSessionId.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_a' } : b)),
        messages: {
          ...s.messages,
          bot_antigravity: [
            { id: 'a_user', botId: 'bot_antigravity', accountId: 'acc_1', role: 'user', text: 'Earlier question', createdAt: 1 },
            { id: 'a_bot', botId: 'bot_antigravity', accountId: 'acc_1', role: 'bot', text: 'Earlier answer', createdAt: 2 }
          ]
        }
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Draft for A')

    // Navigating away and back again still finds Draft for A intact (it was never overwritten).
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_b' } : b))
      }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_a' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Draft for A')
  })

  it('shows a localized alert with Retry when Muse new-session creation fails and recovers on Retry (#294)', async () => {
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'bothub:muse:sessions:start': Error: invalid session origin or lifecycle"))
      .mockResolvedValueOnce({ sessionId: 'sess_new' })
    const win = window as unknown as { electron?: unknown }
    const previousElectron = win.electron
    win.electron = { muse: { startSession } }
    try {
      mountBot('meta-muse', 'sess_existing')
      await act(async () => {
        root.render(createElement(ChatArea))
      })

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess_existing')
      expect(useBotStore.getState().messages['bot_meta-muse']?.map((m) => m.text)).toEqual(['Hi'])

      const alertText = () => allNodes(container).find((n) => n.attributes?.['role'] === 'alert')?.textContent ?? ''
      expect(alertText()).toContain('invalid session origin or lifecycle')
      expect(alertText()).toContain('Your current chat is still open.')

      await act(async () => {
        usePrefsStore.setState({ locale: 'zh' })
      })
      expect(alertText()).toContain('无法新建会话')
      expect(alertText()).toContain('当前对话保持不变')
      const retryZh = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent === '重试')
      expect(retryZh).toBeDefined()

      await act(async () => {
        usePrefsStore.setState({ locale: 'en' })
      })
      const retryButton = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent === 'Retry')!
      expect(retryButton).toBeDefined()
      await act(async () => {
        retryButton.dispatchEvent(new Event('click', { bubbles: true }))
        await Promise.resolve()
      })

      expect(startSession).toHaveBeenCalledTimes(2)
      expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess_new')
      expect(useBotStore.getState().messages['bot_meta-muse']).toEqual([])
      expect(alertText()).toBe('')
    } finally {
      win.electron = previousElectron
    }
  })

  it('unwraps Muse JSON errors and re-localizes client-side failure reasons on locale switch (#294 review)', async () => {
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error('Error invoking remote method \'bothub:muse:sessions:start\': Error: session.start: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}'))
      .mockResolvedValueOnce({ sessionId: null })
    const win = window as unknown as { electron?: unknown }
    const previousElectron = win.electron
    win.electron = { muse: { startSession } }
    try {
      mountBot('meta-muse', 'sess_existing')
      await act(async () => {
        root.render(createElement(ChatArea))
      })
      const alertText = () => allNodes(container).find((n) => n.attributes?.['role'] === 'alert')?.textContent ?? ''

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(alertText()).toContain('invalid session origin or lifecycle')
      expect(alertText()).not.toContain('"ok":false')
      expect(alertText()).not.toContain('Error invoking remote method')

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(alertText()).toContain('Muse returned no session ID')

      await act(async () => {
        usePrefsStore.setState({ locale: 'zh' })
      })
      expect(alertText()).toContain('Muse 未返回会话 ID')
      expect(alertText()).toContain('无法新建会话')
      expect(alertText()).not.toContain('Muse returned no session ID')
    } finally {
      win.electron = previousElectron
    }
  })
})
