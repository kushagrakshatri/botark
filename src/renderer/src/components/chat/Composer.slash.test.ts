import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { usePromptStore } from '@/store/promptStore'
import type { Bot, BotAccount } from '@/types'
import { Composer } from './Composer'
import { createComposerDraftStore } from './composerDraftStore'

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
    ctrlKey: boolean
    metaKey: boolean

    constructor(
      type: string,
      init: { key?: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; bubbles?: boolean } = {}
    ) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
      this.shiftKey = init.shiftKey ?? false
      this.ctrlKey = init.ctrlKey ?? false
      this.metaKey = init.metaKey ?? false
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
    scrollHeight = 32
    selectionStart = 0
    selectionEnd = 0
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
      if (name === 'disabled') this.disabled = true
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
    CompositionEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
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

vi.mock('@/rooms/WorkspaceTools', () => ({
  WorkspaceTools: () => null
}))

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
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label || node.attributes?.title === label)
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

const bot: Bot = {
  id: 'bot_slash',
  name: 'Muse',
  emoji: '',
  description: '',
  platformId: 'meta-muse',
  groupId: 'g1',
  accountIds: ['acc_1'],
  activeAccountId: 'acc_1',
  activeSessionId: 'sess_1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = { id: 'acc_1', platformId: 'meta-muse', status: 'online', handle: '@user', displayName: 'User' }

describe('Composer slash commands & prompt template variables', () => {
  const initialPrompts = usePromptStore.getInitialState()
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ replyingTo: {} })
    usePromptStore.setState(
      {
        ...initialPrompts,
        templates: [
          ...initialPrompts.templates,
          {
            id: 'tpl-greet',
            title: 'Greeting',
            description: 'Say hello about a repo',
            trigger: 'greet',
            body: 'Hi {{name}}, please review {{repo}}.{{cursor}}',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: 'tpl-html',
            title: 'HTML safety',
            trigger: 'html',
            body: '<img src=x onerror=alert(1)> @everyone {{payload}}',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: 'tpl-clip',
            title: 'Clipboard notes',
            trigger: 'clip',
            body: 'Notes: {{ clipboard }}{{cursor}}',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      },
      true
    )
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    usePromptStore.setState(initialPrompts, true)
    usePrefsStore.setState({ locale: originalLocale })
    vi.unstubAllGlobals()
  })

  async function renderComposer(props: Partial<Parameters<typeof Composer>[0]> & { instanceKey?: string } = {}) {
    const { instanceKey, ...rest } = props
    const onSend = vi.fn()
    await act(async () => {
      root.render(
        createElement(Composer, {
          key: instanceKey,
          bot,
          account,
          onSend,
          onConnect: vi.fn(),
          ...rest
        })
      )
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await act(async () => textarea.focus())
    return { onSend, textarea }
  }

  it('opens on `/`, filters fuzzily, navigates with arrows, inserts with Enter at {{cursor}}, and never auto-sends', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/sum')
    const listbox = findByLabel(container, 'Prompt templates')
    expect(listbox).toBeDefined()
    const options = findByRole(container, 'option')
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('/summarize'),
      expect.stringContaining('Manage prompt templates…')
    ])

    // ArrowDown to "Manage prompt templates…", ArrowUp back to the template, then Enter inserts it.
    await fire(textarea, 'keydown', { key: 'ArrowDown' })
    expect(options[1]?.attributes['aria-selected']).toBe('true')
    await fire(textarea, 'keydown', { key: 'ArrowUp' })
    expect(options[0]?.attributes['aria-selected']).toBe('true')
    await fire(textarea, 'keydown', { key: 'Enter' })

    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toContain('请总结以下材料')
    expect(textarea.value.endsWith('\n\n')).toBe(true)
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
  })

  it('replaces only the `/query` token after whitespace, supports mouse click and Tab, and Esc dismisses', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, 'Please /rev')
    const review = findByRole(container, 'option')[0]!
    expect(review.textContent).toContain('/review')
    await fire(review, 'click')
    expect(textarea.value.startsWith('Please 请审查以下代码')).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    await typeInto(textarea, '/tra')
    await fire(textarea, 'keydown', { key: 'Tab' })
    expect(textarea.value).toContain('请将下文译为另一种语言')
    expect(onSend).not.toHaveBeenCalled()

    await typeInto(textarea, '/exp')
    expect(findByLabel(container, 'Prompt templates')).toBeDefined()
    await fire(textarea, 'keydown', { key: 'Escape' })
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
    expect(textarea.value).toBe('/exp')
  })

  it('never hijacks IME composition (zh/ja/ko): Enter while composing neither selects nor sends', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/')
    expect(findByLabel(container, 'Prompt templates')).toBeDefined()

    await fire(textarea, 'compositionstart')
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
    await typeInto(textarea, '/ふ')
    await fire(textarea, 'keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
    await fire(textarea, 'keydown', { key: 'Enter', isComposing: true })
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe('/ふ')

    // After composition ends the popup re-opens with zero matches; Enter now sends the literal text.
    await fire(textarea, 'compositionend')
    expect(onSend).not.toHaveBeenCalled()
    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('/ふ', [])
  })

  it('sends the literal text on Enter when a slash query matches zero templates instead of opening the library', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/nomatchxyz')
    expect(findByLabel(container, 'Prompt templates')).toBeDefined()
    expect(findByRole(container, 'option')).toHaveLength(1) // Only the "Manage prompt templates…" row.

    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('/nomatchxyz', [])
    expect(usePromptStore.getState().libraryOpen).toBe(false)
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
  })

  it('reads the clipboard for whitespace-padded {{ clipboard }} placeholders', async () => {
    const readText = vi.fn(async () => 'pasted snippet')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/clip')
    await fire(textarea, 'keydown', { key: 'Enter' })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(readText).toHaveBeenCalledOnce()
    expect(textarea.value).toBe('Notes: pasted snippet')
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('opens an inline variable fill form for {{var}} templates, inserts plain text on submit, and never sends', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/greet')
    expect(findByRole(container, 'option')[0]?.textContent).toContain('Say hello about a repo')
    await fire(textarea, 'keydown', { key: 'Enter' })

    const form = findByLabel(container, 'Fill in template variables')
    expect(form).toBeDefined()
    expect(textarea.value).toBe('/greet')

    const nameInput = findByLabel(container, 'Value for name')!
    const repoInput = findByLabel(container, 'Value for repo')!
    await typeInto(nameInput, 'Ada')
    // Enter moves from the first variable to the next instead of submitting.
    await fire(nameInput, 'keydown', { key: 'Enter' })
    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()
    await typeInto(repoInput, 'botark')
    // IME Enter on the last field must not submit either.
    await fire(repoInput, 'keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()
    await fire(repoInput, 'keydown', { key: 'Enter' })

    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()
    expect(textarea.value).toBe('Hi Ada, please review botark.')
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('treats template HTML and mentions strictly as plain text in the draft', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/html')
    await fire(textarea, 'keydown', { key: 'Enter' })
    const payload = findByLabel(container, 'Value for payload')!
    await typeInto(payload, '<script>alert(2)</script>')
    const form = findByLabel(container, 'Fill in template variables')!
    await fire(form, 'submit')

    expect(textarea.value).toBe('<img src=x onerror=alert(1)> @everyone <script>alert(2)</script>')
    expect(allNodes(container).some((node) => node.nodeName === 'IMG' || node.nodeName === 'SCRIPT')).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Esc cancels the variable fill form and restores the original draft and caret', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/greet')
    await fire(textarea, 'keydown', { key: 'Enter' })
    const nameInput = findByLabel(container, 'Value for name')!
    await typeInto(nameInput, 'Discarded')
    await fire(nameInput, 'keydown', { key: 'Escape' })

    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()
    expect(textarea.value).toBe('/greet')
    expect(textarea.selectionStart).toBe('/greet'.length)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('discards a pending fill form if the underlying draft text changes', async () => {
    const { onSend, textarea } = await renderComposer()

    await typeInto(textarea, '/greet')
    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()

    await typeInto(textarea, '/greet edited')
    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()
    expect(textarea.value).toBe('/greet edited')
    expect(onSend).not.toHaveBeenCalled()
  })

  it('isolates inserted templates per draft key and discards an open fill form when the draft switches', async () => {
    const draftStore = createComposerDraftStore()
    const { textarea } = await renderComposer({ instanceKey: 'inst-a', draftKey: 'chat-a', draftStore })

    await typeInto(textarea, '/greet')
    await fire(textarea, 'keydown', { key: 'Enter' })
    await typeInto(findByLabel(container, 'Value for name')!, 'Ada')
    await typeInto(findByLabel(container, 'Value for repo')!, 'alpha')

    // Even if only the draft key changes in place, a pending fill form for chat A is discarded.
    await renderComposer({ instanceKey: 'inst-a', draftKey: 'chat-a-next', draftStore })
    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()

    // Switch to chat B the way ChatArea does (new instanceKey): chat B starts with an empty draft.
    const otherBot = { ...bot, id: 'bot_other', activeSessionId: 'sess_2' }
    const { textarea: textareaB } = await renderComposer({
      instanceKey: 'inst-b',
      bot: otherBot,
      draftKey: 'chat-b',
      draftStore
    })
    expect(findByLabel(container, 'Fill in template variables')).toBeUndefined()
    expect(textareaB.value).toBe('')
    expect(draftStore.get('chat-a')?.text).toBe('/greet')
    expect(draftStore.get('chat-b')).toBeUndefined()

    // Back in chat A, finish inserting: chat B's draft stays untouched.
    const { textarea: textareaA } = await renderComposer({ instanceKey: 'inst-a2', draftKey: 'chat-a', draftStore })
    expect(textareaA.value).toBe('/greet')
    await typeInto(textareaA, '/sum')
    await fire(textareaA, 'keydown', { key: 'Enter' })
    expect(draftStore.get('chat-a')?.text).toContain('请总结以下材料')
    expect(draftStore.get('chat-b')).toBeUndefined()
  })
})
