import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchAuditEntry,
  type DispatchMcpBridge,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchTokenView
} from '@shared/dispatchMcp'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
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
    disabled = false
    checked = false
    type = 'text'
    private currentValue = ''
    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }
    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }
    get children(): FakeNode[] { return this.childNodes.filter((child) => child.nodeType === 1) }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
    querySelector(_selector: string): FakeNode | null { return null }
    querySelectorAll(_selector: string): FakeNode[] { return [] }
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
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
    appendChild(child: FakeNode): FakeNode { return this.insertBefore(child, null) }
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
      if (name === 'disabled') this.disabled = true
      if (name === 'type') this.type = String(value)
    }
    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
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
    click() { this.dispatchEvent(new FakeEvent('click')) }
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined, onchange: undefined })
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
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  disabled: boolean
  type: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === label)
    ?? allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.includes(label))
}

const AUDIT_SAMPLE: DispatchAuditEntry = {
  id: 'aud_1',
  timestampMs: 1_800_000_000_000,
  tokenId: 'tok_claude',
  tokenLabel: 'Claude Desktop',
  clientAddress: '127.0.0.1',
  tool: 'delegate_task',
  category: 'send',
  target: 'acc_grok_1:agent_1',
  summary: 'Summarize AI news',
  decision: 'approved',
  outcome: 'ok'
}

function makeState(tokens: DispatchTokenView[] = [], auditLog: DispatchAuditEntry[] = []): DispatchMcpStateView {
  return {
    config: {
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
      confirmEachTask: true,
      categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
      hasToken: true,
      tokens
    },
    runtime: { running: false },
    auditLog
  }
}

describe('DispatchMcpSettingsPanel category policies, scoped tokens & audit log', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useBotStore.setState({
      bots: [
        {
          id: 'bot_grok_1',
          name: 'Research Grok',
          emoji: '',
          description: '',
          platformId: 'grok',
          groupId: 'g1',
          accountIds: ['acc_grok_1'],
          activeAccountId: 'acc_grok_1',
          selectedAgentId: 'agent_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        } satisfies Bot
      ],
      accounts: {
        acc_grok_1: { id: 'acc_grok_1', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok User' } satisfies BotAccount
      },
      settingsOpen: true,
      settingsTab: 'dispatch-mcp'
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    consoleError.mockRestore()
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
  })

  async function mount(request: DispatchMcpBridge['request']) {
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await Promise.resolve()
    })
  }

  async function click(node: TestNode) {
    await act(async () => {
      node.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
  }

  it('renders all six category policies with hard-blocked credentials/payment and updates policy immediately', async () => {
    const requests: DispatchMcpRequest[] = []
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      return makeState()
    })
    await mount(request)

    expect(container.textContent).toContain('Category approval policies')
    expect(container.textContent).toContain('Read status, lists & results')
    expect(container.textContent).toContain('Send messages & delegate tasks')
    expect(container.textContent).toContain('Manage bots, rooms & settings')
    expect(container.textContent).toContain('File access & deletion')
    expect(container.textContent).toContain('Credentials, codes & passkeys')
    expect(container.textContent).toContain('Payments & cards')
    expect(container.textContent).toContain('Always blocked')

    const groups = allNodes(container).filter((n) => n.attributes['role'] === 'tablist')
    expect(groups.length).toBeGreaterThanOrEqual(4)
    const sendGroup = groups.find((g) => g.attributes['aria-label'] === 'Send messages & delegate tasks')!
    const allowTab = allNodes(sendGroup).find((n) => n.nodeName === 'BUTTON' && n.attributes['data-tab'] === 'allow')!
    await click(allowTab)

    expect(requests).toContainEqual({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('issues a copy-once named scoped token, revokes tokens, and clears the audit log', async () => {
    const requests: DispatchMcpRequest[] = []
    let tokens: DispatchTokenView[] = []
    let auditLog: DispatchAuditEntry[] = [AUDIT_SAMPLE]
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'issueToken') {
        tokens = [
          ...tokens,
          {
            id: 'tok_new',
            label: req.label,
            kind: 'named',
            createdAtMs: Date.now(),
            allowedTargets: req.targets
          }
        ]
        return {
          ...makeState(tokens, auditLog),
          issuedToken: { id: 'tok_new', label: req.label, token: 'once-only-secret-token-123456' }
        }
      }
      if (req.op === 'revokeToken') {
        tokens = tokens.map((t) => (t.id === req.tokenId ? { ...t, revokedAtMs: Date.now() } : t))
      }
      if (req.op === 'clearAuditLog') auditLog = []
      return makeState(tokens, auditLog)
    })
    await mount(request)

    expect(container.textContent).toContain('Claude Desktop')
    expect(container.textContent).toContain('Summarize AI news')

    const labelInput = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.attributes['data-token-label-input'] === 'true')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(labelInput), 'value')?.set
      setter?.call(labelInput, 'My Claude Token')
      labelInput.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await click(findButton(container, 'Issue token')!)

    expect(requests).toContainEqual({
      op: 'issueToken',
      label: 'My Claude Token',
      targets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }]
    })
    expect(container.textContent).toContain('once-only-secret-token-123456')
    expect(container.textContent).toContain('My Claude Token')

    await click(findButton(container, 'Revoke')!)
    expect(requests).toContainEqual({ op: 'revokeToken', tokenId: 'tok_new' })

    await click(findButton(container, 'Clear')!)
    expect(requests).toContainEqual({ op: 'clearAuditLog' })
    expect(container.textContent).not.toContain('Summarize AI news')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('renders cleanly without React #185 across all six locales', async () => {
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    const request = vi.fn<DispatchMcpBridge['request']>(async () => makeState([], [AUDIT_SAMPLE]))
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    for (const locale of locales) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        useBotStore.setState((s) => ({ typing: { ...s.typing, bot_grok_1: locale === 'ja' } }))
      })
      await Promise.resolve()
    }
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('clears the displayed default bearer token when that token is revoked while a named token stays active', async () => {
    const defaultEntry: DispatchTokenView = {
      id: 'default',
      label: 'Default',
      kind: 'default',
      createdAtMs: 1,
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
      sessionRevealable: true
    }
    const namedEntry: DispatchTokenView = {
      id: 'tok_named',
      label: 'Claude Desktop',
      kind: 'named',
      createdAtMs: 2,
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }]
    }
    let tokens = [defaultEntry, namedEntry]
    const requests: DispatchMcpRequest[] = []
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'rotateToken') {
        return { ...makeState(tokens), token: 'default-session-plaintext-token' }
      }
      if (req.op === 'revokeToken') {
        tokens = tokens.map((t) =>
          t.id === req.tokenId ? { ...t, revokedAtMs: Date.now(), sessionRevealable: false } : t
        )
      }
      return makeState(tokens)
    })
    await mount(request)

    await click(findButton(container, 'Regenerate token')!)
    const bearerInput = () =>
      allNodes(container).find(
        (n) => n.nodeName === 'INPUT' && (n.value.includes('default-session-plaintext-token') || n.value.includes('••••'))
      )
    expect(bearerInput()?.value).toBe('default-session-plaintext-token')

    const defaultRow = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.textContent.includes('Default token')
    )!
    await click(findButton(defaultRow, 'Revoke')!)
    expect(requests).toContainEqual({ op: 'revokeToken', tokenId: 'default' })

    // Named token is still active (hasToken=true), but the revoked default plaintext must be gone.
    expect(container.textContent).toContain('Claude Desktop')
    const remainingInputs = allNodes(container).filter((n) => n.nodeName === 'INPUT')
    expect(remainingInputs.some((n) => n.value.includes('default-session-plaintext-token'))).toBe(false)
    expect(bearerInput()?.value).toBe('••••••••••••••••••••••••')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('renders a localized Clear button in Chinese instead of falling back to English', async () => {
    usePrefsStore.setState({ locale: 'zh' })
    const request = vi.fn<DispatchMcpBridge['request']>(async () => makeState([], [AUDIT_SAMPLE]))
    await mount(request)
    expect(findButton(container, '清空')).toBeDefined()
    expect(consoleError).not.toHaveBeenCalled()
  })
})
