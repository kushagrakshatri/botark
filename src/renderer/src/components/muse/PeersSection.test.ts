import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  allNodes,
  clickNode,
  deferred,
  findButton,
  findByAriaLabel,
  type TestNode
} from '@/components/info/fakeDom'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { BotAccount } from '@/types'
import { PeersSection } from './PeersSection'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    key: string
    keyCode: number
    isComposing: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null

    constructor(type: string, init: { bubbles?: boolean; key?: string; keyCode?: number; isComposing?: boolean } = {}) {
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
    checked = false
    type = 'text'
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

    get children(): FakeNode[] {
      return this.childNodes.filter((child) => child.nodeType === 1)
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    querySelector(_selector: string): FakeNode | null {
      return null
    }

    querySelectorAll(_selector: string): FakeNode[] {
      return []
    }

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
      if (name === 'disabled') this.disabled = true
      if (name === 'checked') this.checked = true
      if (name === 'type') this.type = String(value)
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
      if (name === 'checked') this.checked = false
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

    click() {
      if (!this.disabled) this.dispatchEvent(new FakeEvent('click'))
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
    CompositionEvent: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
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

vi.mock('@radix-ui/react-dropdown-menu', async () => {
  const { createContext, createElement: h, Fragment, useContext } = await import('react')
  type Ctx = { open: boolean; onOpenChange: (open: boolean) => void }
  const MenuContext = createContext<Ctx>({ open: false, onOpenChange: () => {} })
  return {
    Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
      h(MenuContext.Provider, { value: { open, onOpenChange } }, children),
    Trigger: ({ children, disabled, ...props }: Record<string, unknown> & { disabled?: boolean; children?: ReactNode }) => {
      const ctx = useContext(MenuContext)
      return h(
        'button',
        {
          type: 'button',
          ...props,
          disabled,
          onClick: () => { if (!disabled) ctx.onOpenChange(!ctx.open) }
        },
        children
      )
    },
    Portal: ({ children }: { children?: ReactNode }) => {
      const ctx = useContext(MenuContext)
      return ctx.open ? h(Fragment, null, children) : null
    },
    Content: ({ children, sideOffset: _so, side: _s, align: _a, collisionPadding: _cp, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
      h('div', { role: 'menu', ...props }, children),
    Item: ({ children, onSelect, disabled, ...props }: Record<string, unknown> & { onSelect?: () => void; disabled?: boolean; children?: ReactNode }) => {
      const ctx = useContext(MenuContext)
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          ...props,
          disabled,
          onClick: () => {
            if (disabled) return
            onSelect?.()
            ctx.onOpenChange(false)
          }
        },
        children
      )
    }
  }
})

const EN_TRUST_EXPLANATION =
  "Changing trust level isn't permitted for this account or contact. Check Trusted Network settings in Muse web."
const ZH_TRUST_EXPLANATION = '当前账号或该联系人未开放修改信任级别权限，请在 Muse 网页端检查可信网络设置'
const ACL_403_ERROR = new Error(
  'Error invoking remote method \'bothub:muse:rpc\': MuseGatewayError: peers.update: HTTP 403 {"ok":false,"error":{"code":"forbidden","message":"matched route missing from endpoint ACL"}}'
)

function makeAccount(id: string, status: BotAccount['status'] = 'online'): BotAccount {
  return { id, platformId: 'meta-muse', status, handle: `@${id}`, displayName: id }
}

function trustTriggers(container: TestNode): TestNode[] {
  return allNodes(container).filter((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Trust preset')
}

function menuItem(container: TestNode, label: string): TestNode {
  const node = allNodes(container).find((n) => n.attributes['role'] === 'menuitem' && n.textContent.trim() === label)
  expect(node, `menuitem ${label}`).toBeDefined()
  return node!
}

describe('PeersSection trust preset ACL gating (#277)', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      accounts: { acc_277: makeAccount('acc_277') },
      bots: [],
      selectedBotId: null
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ accounts: originalAccounts })
  })

  it('disables the Trust preset selector and shows localized guidance when peers.status lacks change_trust_preset', async () => {
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'peers.status') {
        return {
          supported: true,
          allowed_operations: ['list_contacts'],
          trust_presets: ['restricted', 'collaborator', 'trusted']
        }
      }
      if (req.method === 'peers.list') {
        return { peers: [{ muse_id: 'muse_1', display_name: 'Alice', trust_preset: 'restricted' }] }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(PeersSection, { accountId: 'acc_277' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const trigger = trustTriggers(container)[0]!
    expect(trigger).toBeDefined()
    expect(trigger.disabled).toBe(true)
    expect(container.textContent).toContain(EN_TRUST_EXPLANATION)

    await clickNode(trigger)
    expect(rpc.mock.calls.filter(([req]) => req.method === 'peers.update')).toHaveLength(0)

    await act(async () => {
      usePrefsStore.setState({ locale: 'zh' })
    })
    expect(container.textContent).toContain(ZH_TRUST_EXPLANATION)
  })

  it('honors per-contact allowed_operations when deciding whether a contact trust preset can change', async () => {
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'peers.status') {
        return { supported: true, allowed_operations: ['list_contacts', 'change_trust_preset'] }
      }
      if (req.method === 'peers.list') {
        return {
          peers: [
            { muse_id: 'muse_locked', display_name: 'Locked', trust_preset: 'restricted', allowed_operations: ['list_contacts'] },
            { muse_id: 'muse_empty', display_name: 'Empty', trust_preset: 'restricted', allowed_operations: [] },
            { muse_id: 'muse_open', display_name: 'Open', trust_preset: 'restricted' }
          ]
        }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(PeersSection, { accountId: 'acc_277' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const [locked, empty, open] = trustTriggers(container)
    expect(locked!.disabled).toBe(true)
    expect(empty!.disabled).toBe(true)
    expect(open!.disabled).toBe(false)
    expect(container.textContent).toContain(EN_TRUST_EXPLANATION)
  })

  it('disables while busy, skips no-op reselection, and renders localized guidance instead of raw JSON on 403 ACL rejection', async () => {
    const pendingUpdate = deferred<unknown>()
    const rpc = vi.fn(async (req: { accountId: string; method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'peers.status') {
        return { supported: true, allowed_operations: ['list_contacts', 'change_trust_preset'] }
      }
      if (req.method === 'peers.list') {
        return { peers: [{ muse_id: 'muse_1', display_name: 'Alice', trust_preset: 'restricted' }] }
      }
      if (req.method === 'peers.update') return pendingUpdate.promise
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(PeersSection, { accountId: 'acc_277' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const trigger = () => trustTriggers(container)[0]!
    expect(trigger().disabled).toBe(false)
    expect(container.textContent).not.toContain(EN_TRUST_EXPLANATION)

    // Reselecting the current preset is a no-op and must not call peers.update.
    await clickNode(trigger())
    await clickNode(menuItem(container, 'Restricted'))
    expect(rpc.mock.calls.filter(([req]) => req.method === 'peers.update')).toHaveLength(0)

    await clickNode(trigger())
    await act(async () => {
      menuItem(container, 'Trusted').click()
    })
    expect(trigger().disabled).toBe(true)
    const updateCalls = () => rpc.mock.calls.filter(([req]) => req.method === 'peers.update')
    expect(updateCalls()).toHaveLength(1)
    expect(updateCalls()[0]![0]).toEqual({
      accountId: 'acc_277',
      method: 'peers.update',
      params: { muse_id: 'muse_1', trust_preset: 'trusted' }
    })

    await act(async () => {
      pendingUpdate.reject(ACL_403_ERROR)
      await pendingUpdate.promise.catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(container.textContent).toContain(
      "Muse denied changing the trust level (HTTP 403): this account or client isn't permitted to use that endpoint. Adjust it in Muse web or check permissions."
    )
    expect(container.textContent).not.toContain('matched route missing from endpoint ACL')
    expect(container.textContent).not.toContain('Error invoking remote method')
    expect(container.textContent).not.toContain('"forbidden"')

    // Endpoint-ACL 403 locks the selector for the session until the next refresh.
    expect(trigger().disabled).toBe(true)
    expect(container.textContent).toContain(EN_TRUST_EXPLANATION)

    // Switching locale re-renders the stored error in the new language immediately.
    await act(async () => {
      usePrefsStore.setState({ locale: 'zh' })
    })
    expect(container.textContent).toContain(
      'Muse 拒绝了修改信任级别请求（HTTP 403）：当前账号或客户端未获此接口权限，请前往 Muse 网页端调整或检查权限'
    )
    expect(container.textContent).not.toContain('Muse denied changing the trust level')

    await act(async () => {
      usePrefsStore.setState({ locale: 'en' })
    })
    await clickNode(findByAriaLabel(container, 'Refresh')!)
    expect(trigger().disabled).toBe(false)
    expect(container.textContent).not.toContain(EN_TRUST_EXPLANATION)
  })

  it('keeps contact A disabled while contact B is busy and allows at most one in-flight peers.update per contact', async () => {
    const pendingA = deferred<unknown>()
    const pendingB = deferred<unknown>()
    let inFlightA = 0
    let maxInFlightA = 0
    const rpc = vi.fn((req: { accountId: string; method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'peers.status') {
        return Promise.resolve({ supported: true, allowed_operations: ['list_contacts', 'change_trust_preset'] })
      }
      if (req.method === 'peers.list') {
        return Promise.resolve({
          peers: [
            { muse_id: 'muse_a', display_name: 'Contact A', trust_preset: 'restricted' },
            { muse_id: 'muse_b', display_name: 'Contact B', trust_preset: 'restricted' }
          ]
        })
      }
      if (req.method === 'peers.update') {
        if (req.params?.['muse_id'] === 'muse_a') {
          inFlightA++
          maxInFlightA = Math.max(maxInFlightA, inFlightA)
          return pendingA.promise.finally(() => { inFlightA-- })
        }
        return pendingB.promise
      }
      return Promise.resolve({})
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(PeersSection, { accountId: 'acc_277' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const [triggerA, triggerB] = [trustTriggers(container)[0]!, trustTriggers(container)[1]!]
    await clickNode(triggerA)
    await act(async () => {
      menuItem(container, 'Trusted').click()
    })
    expect(triggerA.disabled).toBe(true)
    expect(inFlightA).toBe(1)

    // Start an update on B while A is still in flight: busy flips to trust:muse_b.
    await clickNode(triggerB)
    await act(async () => {
      menuItem(container, 'Collaborator').click()
    })
    expect(triggerB.disabled).toBe(true)
    expect(triggerA.disabled).toBe(true)

    // Clicking A while B owns `busy` must not send a duplicate peers.update for A.
    await clickNode(triggerA)
    const callsForA = rpc.mock.calls.filter(([req]) => req.method === 'peers.update' && req.params?.['muse_id'] === 'muse_a')
    expect(callsForA).toHaveLength(1)
    expect(maxInFlightA).toBe(1)

    await act(async () => {
      pendingB.resolve({})
      await pendingB.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(triggerA.disabled).toBe(true)

    await act(async () => {
      pendingA.resolve({})
      await pendingA.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(trustTriggers(container)[0]!.disabled).toBe(false)
    expect(trustTriggers(container)[1]!.disabled).toBe(false)
  })

  it('uses generic 403 guidance instead of trust copy when a non-trust action fails with a Muse forbidden envelope', async () => {
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'peers.status') {
        return {
          supported: true,
          allowed_operations: ['list_contacts', 'create_invitation', 'change_trust_preset']
        }
      }
      if (req.method === 'peers.list') {
        return { peers: [{ muse_id: 'muse_1', display_name: 'Alice', trust_preset: 'restricted' }] }
      }
      if (req.method === 'peers.invites.create') {
        throw new Error(
          'Error invoking remote method \'bothub:muse:rpc\': Error: Muse: {"code":"forbidden","message":"matched route missing from endpoint ACL"}'
        )
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(PeersSection, { accountId: 'acc_277' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await clickNode(findButton(container, 'Create invite')!)
    expect(container.textContent).toContain(
      "Muse denied this Trusted Network action (HTTP 403): this account or client isn't permitted to use that endpoint. Check permissions in Muse web."
    )
    expect(container.textContent).not.toContain('Muse denied changing the trust level')
  })
})
