import { act, createElement, StrictMode, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DsBotSecretRequestView, DsBotSecretsView } from '@shared/ipc'
import { DecisionInbox } from '@/components/workspace/DecisionInbox'
import { translate } from '@/lib/i18n'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { resetDsBotSecretsStoreForTests, useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { mapDsBotSecretRequestToDecision } from '@/workspace/dsBotSecretDecisionSource'
import { DsBotSecretCard, DsBotSecretRequestCard } from './DsBotSecretCard'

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
    metaKey: boolean
    ctrlKey: boolean
    nativeEvent: FakeEvent

    constructor(type: string, init: Record<string, unknown> = {}) {
      this.type = type
      this.bubbles = (init.bubbles as boolean | undefined) ?? true
      this.key = (init.key as string | undefined) ?? ''
      this.keyCode = (init.keyCode as number | undefined) ?? 0
      this.isComposing = (init.isComposing as boolean | undefined) ?? false
      this.shiftKey = (init.shiftKey as boolean | undefined) ?? false
      this.metaKey = (init.metaKey as boolean | undefined) ?? false
      this.ctrlKey = (init.ctrlKey as boolean | undefined) ?? false
      this.nativeEvent = this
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
    type = 'text'
    autoComplete = ''
    spellCheck = true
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
      if (name === 'type') this.type = String(value)
      if (name === 'value') this.currentValue = String(value)
      if (name === 'autocomplete' || name === 'autoComplete') this.autoComplete = String(value)
      if (name === 'spellcheck' || name === 'spellCheck') this.spellCheck = String(value) === 'true'
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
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
      if (this.disabled && event.type === 'click') return false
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

    querySelector(): FakeNode | null {
      return null
    }

    querySelectorAll(): FakeNode[] {
      return []
    }

    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }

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
  Object.assign(doc, { documentElement: html, body, activeElement: body, visibilityState: 'visible', oninput: undefined })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    HTMLButtonElement: FakeNode,
    HTMLInputElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true
    }
  }
  Object.assign(doc, { defaultView: win })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() {
      return storage.size
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(String(key), String(value))
    },
    removeItem: (key: string) => {
      storage.delete(key)
    },
    clear: () => {
      storage.clear()
    }
  }
  win.localStorage = localStorage
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    HTMLButtonElement: FakeNode,
    HTMLInputElement: FakeNode,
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
  autoComplete: string
  spellCheck: boolean
  dispatchEvent: (event: Event) => boolean
}

const CANARY = 'UiMaskedCanary!321'

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findInput(root: TestNode): TestNode {
  const input = allNodes(root).find(
    (n) => (n.nodeName === 'INPUT' && n.type === 'password') || (n.nodeName === 'TEXTAREA' && n.attributes['data-masked'] !== undefined)
  )
  if (!input) throw new Error('Expected masked secret input')
  return input
}

function findButton(root: TestNode, label: string): TestNode {
  const btn = allNodes(root).find((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === label)
  if (!btn) throw new Error(`Expected button "${label}" in: ${root.textContent}`)
  return btn
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => Event
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(input: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, text)
  await fire(input, 'input')
}

function makeRequest(overrides: Partial<DsBotSecretRequestView> = {}): DsBotSecretRequestView {
  return {
    id: 'req-1',
    accountId: 'acc-1',
    botId: 'chief',
    agentId: 'bot:chief',
    botName: 'Chief',
    sessionId: 'sess-1',
    name: 'NAS_PASSWORD',
    purpose: 'Unlock NAS share',
    kind: 'fill',
    delivery: 'vault',
    status: 'pending',
    askedAt: 1_000,
    ...overrides
  }
}

describe('DsBotSecretCard UI', () => {
  let container: TestNode
  let root: Root

  beforeEach(() => {
    resetDsBotSecretsStoreForTests()
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    ;(document.body as unknown as TestNode).childNodes.push(container as never)
    root = createRoot(container as unknown as HTMLElement)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
  })

  async function render(element: ReactElement) {
    await act(async () => {
      root.render(element)
    })
  }

  it('renders a masked write-only input with autocomplete/spellcheck off, purpose, bot name, and min-length guard', async () => {
    const onFill = vi.fn(async () => ({ ok: true }))
    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest(),
        onFill,
        onAllow: vi.fn(),
        onCancel: vi.fn()
      })
    )
    expect(container.textContent).toContain('Chief needs a key')
    expect(container.textContent).toContain('NAS_PASSWORD')
    expect(container.textContent).toContain('Unlock NAS share')
    expect(container.textContent).toContain('$DSH_SECRET_NAS_PASSWORD')

    const input = findInput(container)
    expect(input.autoComplete).toBe('off')
    expect(input.spellCheck).toBe(false)
    expect(findButton(container, 'Save').disabled).toBe(true)

    await typeInto(input, 'abc')
    expect(container.textContent).toContain('At least 4 characters.')
    await fire(input, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onFill).not.toHaveBeenCalled()
  })

  it('blocks IME-composition Enter, allows paste-equivalent input, and guards double-clicks while busy', async () => {
    let finish!: (v: { ok: boolean }) => void
    const onFill = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          finish = resolve
        })
    )
    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest(),
        onFill,
        onAllow: vi.fn(),
        onCancel: vi.fn()
      })
    )
    const input = findInput(container)
    await typeInto(input, CANARY)

    await fire(input, 'keydown', { key: 'Enter', isComposing: true })
    await fire(input, 'keydown', { key: 'Enter', keyCode: 229 })
    expect(onFill).not.toHaveBeenCalled()

    const save = findButton(container, 'Save')
    // Two clicks in the same tick before React re-renders must dispatch once.
    await act(async () => {
      const EventCtor = globalThis.Event as unknown as new (type: string) => Event
      save.dispatchEvent(new EventCtor('click'))
      save.dispatchEvent(new EventCtor('click'))
    })
    expect(onFill).toHaveBeenCalledTimes(1)
    expect(onFill).toHaveBeenCalledWith(CANARY, 'all')
    expect(findButton(container, 'Saving…').disabled).toBe(true)

    await act(async () => {
      finish({ ok: true })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest({ status: 'saved', scope: 'all' }),
        onFill,
        onAllow: vi.fn(),
        onCancel: vi.fn()
      })
    )
    expect(container.textContent).toContain('Saved NAS_PASSWORD')
    expect(container.textContent).not.toContain(CANARY)
  })

  it('supports scope selection (Only this bot), ref one-time note, file note, and allow/replace flow', async () => {
    const onFill = vi.fn(async () => ({ ok: true }))
    const onAllow = vi.fn(async () => ({ ok: true }))
    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest(),
        onFill,
        onAllow,
        onCancel: vi.fn()
      })
    )
    await fire(findButton(container, 'Only Chief'), 'click')
    await typeInto(findInput(container), CANARY)
    await fire(findInput(container), 'keydown', { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect(onFill).toHaveBeenCalledWith(CANARY, 'bot')

    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest({ delivery: 'ref' }),
        onFill,
        onAllow,
        onCancel: vi.fn()
      })
    )
    expect(container.textContent).toContain('One-time reference')
    expect(findButton(container, 'Provide once')).toBeDefined()
    expect(allNodes(container).some((n) => n.textContent.trim() === 'All Bots' && n.nodeName === 'BUTTON')).toBe(false)

    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest({ delivery: 'file' }),
        onFill,
        onAllow,
        onCancel: vi.fn()
      })
    )
    expect(container.textContent).toContain('temporary file only your user can read')
    expect(findButton(container, 'Save to file')).toBeDefined()

    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest({ kind: 'allow' }),
        savedSecret: { name: 'NAS_PASSWORD', scope: 'all' },
        onFill,
        onAllow,
        onCancel: vi.fn()
      })
    )
    expect(container.textContent).toContain('Saved for All Bots')
    await fire(findButton(container, 'Allow'), 'click')
    expect(onAllow).toHaveBeenCalledTimes(1)
    await fire(findButton(container, 'Replace value'), 'click')
    expect(findInput(container)).toBeDefined()
  })

  it('renders canceled and expired settled states and disables fill when the vault is locked', async () => {
    const noop = vi.fn(async () => ({ ok: true }))
    for (const status of ['canceled', 'expired'] as const) {
      await render(
        createElement(DsBotSecretCard, {
          request: makeRequest({ status }),
          onFill: noop,
          onAllow: noop,
          onCancel: noop
        })
      )
      expect(container.textContent).toContain(status === 'canceled' ? 'Canceled' : 'Expired')
      expect(allNodes(container).some((n) => n.nodeName === 'INPUT')).toBe(false)
    }

    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest(),
        locked: true,
        onFill: noop,
        onAllow: noop,
        onCancel: noop
      })
    )
    await typeInto(findInput(container), CANARY)
    expect(findButton(container, 'Save').disabled).toBe(true)
    expect(findButton(container, 'Cancel').disabled).toBe(false)
    expect(container.textContent).toContain('secrets store is locked')
  })

  it('supports Replace value on kind=allow cards inside DecisionInbox via an explicit replace submission', async () => {
    const item = mapDsBotSecretRequestToDecision(
      makeRequest({ kind: 'allow' }),
      {
        accountId: 'acc-1',
        supported: true,
        readOnly: false,
        locked: false,
        secretShellMode: 'env',
        requests: [],
        secrets: [{ name: 'NAS_PASSWORD', scope: ['other'] }],
        updatedAtMs: 1
      },
      [],
      2_000
    )!
    expect(item.options.map((o) => o.id)).toContain('replace')

    const onSubmitInput = vi.fn(async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'replace' }))
    await render(
      createElement(DecisionInbox, {
        items: [item],
        now: 3_000,
        onDecide: vi.fn(async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'allow' })),
        onSubmitInput
      })
    )
    await fire(findButton(container, 'Replace value'), 'click')
    await typeInto(findInput(container), CANARY)
    await fire(findButton(container, 'Save'), 'click')
    expect(onSubmitInput).toHaveBeenCalledTimes(1)
    expect(onSubmitInput).toHaveBeenCalledWith(item, CANARY, 'all', 'replace')
  })

  it('renders localized labels in all 6 locales', async () => {
    const noop = vi.fn(async () => ({ ok: true }))
    for (const locale of ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as Locale[]) {
      await act(async () => {
        usePrefsStore.setState({ locale })
      })
      await render(
        createElement(DsBotSecretCard, {
          request: makeRequest(),
          onFill: noop,
          onAllow: noop,
          onCancel: noop
        })
      )
      expect(container.textContent).toContain(translate(locale, '{bot} needs a key', { bot: 'Chief' }))
      expect(container.textContent).toContain(translate(locale, 'All Bots'))
      const localizedValue = translate(locale, 'Value of {name}', { name: 'NAS_PASSWORD' })
      const input = findInput(container)
      expect(input.attributes['aria-label'] === localizedValue || input.attributes['placeholder'] === localizedValue).toBe(true)
    }
  })

  it('integrates into DecisionInbox with masked submit and double-click guard', async () => {
    const item = mapDsBotSecretRequestToDecision(makeRequest(), undefined, [], 2_000)!
    let resolveSubmit!: (v: { ok: true; status: 'resolved'; optionId: string }) => void
    const onSubmitInput = vi.fn(
      () =>
        new Promise<{ ok: true; status: 'resolved'; optionId: string }>((resolve) => {
          resolveSubmit = resolve
        })
    )
    await render(
      createElement(DecisionInbox, {
        items: [item],
        now: 3_000,
        onDecide: vi.fn(async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'allow' })),
        onSubmitInput
      })
    )
    const input = findInput(container)
    await typeInto(input, CANARY)
    const save = findButton(container, 'Save')
    await act(async () => {
      const EventCtor = globalThis.Event as unknown as new (type: string) => Event
      save.dispatchEvent(new EventCtor('click'))
      save.dispatchEvent(new EventCtor('click'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(onSubmitInput).toHaveBeenCalledTimes(1)
    expect(onSubmitInput).toHaveBeenCalledWith(item, CANARY, 'all', 'fill')

    await act(async () => {
      resolveSubmit({ ok: true, status: 'resolved', optionId: 'fill' })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Saved NAS_PASSWORD')
    expect(container.textContent).not.toContain(CANARY)
  })

  it('preserves exact multiline PEM/SSH bytes and trailing newlines on paste, submitting via Cmd/Ctrl+Enter', async () => {
    const onFill = vi.fn(async () => ({ ok: true }))
    const pem = '  -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nbm9uZQ==\n-----END OPENSSH PRIVATE KEY-----\n'
    await render(
      createElement(DsBotSecretCard, {
        request: makeRequest({ delivery: 'file', name: 'SSH_PRIVATE_KEY' }),
        onFill,
        onAllow: vi.fn(),
        onCancel: vi.fn()
      })
    )
    const input = findInput(container)
    expect(input.nodeName).toBe('TEXTAREA')
    await typeInto(input, pem)
    // Plain Enter inserts a newline rather than submitting on multiline input.
    await fire(input, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onFill).not.toHaveBeenCalled()

    await fire(input, 'keydown', { key: 'Enter', keyCode: 13, metaKey: true })
    expect(onFill).toHaveBeenCalledTimes(1)
    expect(onFill).toHaveBeenCalledWith(pem, 'all')
  })

  it('keeps store-connected DsBotSecretRequestCard selector references stable under StrictMode', async () => {
    const view: DsBotSecretsView = {
      accountId: 'acc-1',
      supported: true,
      readOnly: false,
      locked: false,
      secretShellMode: 'env',
      requests: [makeRequest()],
      secrets: [],
      updatedAtMs: 1
    }
    useDsBotSecretsStore.getState().applySnapshot(view)
    const selectedBefore = useDsBotSecretsStore.getState().byAccount['acc-1']
    await render(createElement(StrictMode, null, createElement(DsBotSecretRequestCard, { request: makeRequest() })))
    expect(container.textContent).toContain('NAS_PASSWORD')
    useDsBotSecretsStore.getState().applySnapshot({ ...view, updatedAtMs: 99 })
    const selectedAfter = useDsBotSecretsStore.getState().byAccount['acc-1']
    expect(selectedAfter).toBe(selectedBefore)
  })
})
