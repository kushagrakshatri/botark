import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import type { ConnectedAgentSurface } from './canvasView'

let shouldThrowHarkHome = false

vi.mock('@/components/hark/HarkInfoSections', () => ({
  HarkHomeCardsSection: ({ accountId, botId }: { accountId: string; botId: string }) => {
    if (shouldThrowHarkHome) throw new Error('hark home failed')
    return createElement('div', { 'data-mock': 'hark-home' }, `HarkHome:${accountId}:${botId}`)
  },
  HarkConversationsSection: ({ accountId, botId }: { accountId: string; botId: string }) =>
    createElement('div', { 'data-mock': 'hark-projects' }, `HarkProjects:${accountId}:${botId}`),
  HarkScheduledTasksSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'hark-schedules' }, `HarkSchedules:${accountId}`),
  HarkLibrarySection: ({ accountId, botId }: { accountId: string; botId: string }) =>
    createElement('div', { 'data-mock': 'hark-library' }, `HarkLibrary:${accountId}:${botId}`),
  HarkConnectorsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'hark-connectors' }, `HarkConnectors:${accountId}`)
}))

vi.mock('@/components/muse/IdeaCardsSection', () => ({
  IdeaCardsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-ideas' }, `MuseIdeas:${accountId}`)
}))
vi.mock('@/components/muse/GoalsSection', () => ({
  GoalsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-goals' }, `MuseGoals:${accountId}`)
}))
vi.mock('@/components/muse/SchedulesSection', () => ({
  SchedulesSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-schedules' }, `MuseSchedules:${accountId}`)
}))
vi.mock('@/components/muse/FilesSection', () => ({
  FilesSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-files' }, `MuseFiles:${accountId}`)
}))
vi.mock('@/components/muse/MemorySection', () => ({
  MemorySection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-memory' }, `MuseMemory:${accountId}`)
}))
vi.mock('@/components/muse/SkillsSection', () => ({
  SkillsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-skills' }, `MuseSkills:${accountId}`)
}))
vi.mock('@/components/muse/ConnectorsSection', () => ({
  ConnectorsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-connectors' }, `MuseConnectors:${accountId}`)
}))
vi.mock('@/components/muse/FeedSection', () => ({
  FeedSection: ({ accountId, botId }: { accountId: string; botId?: string }) =>
    createElement('div', { 'data-mock': 'muse-feed' }, `MuseFeed:${accountId}:${botId ?? ''}`)
}))
vi.mock('@/components/muse/SpacesSection', () => ({
  SpacesSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'muse-spaces' }, `MuseSpaces:${accountId}`)
}))
vi.mock('@/components/grok/GrokInfoSections', () => ({
  GrokAutomationsSection: ({ accountId, agentId }: { accountId: string; agentId?: string }) =>
    createElement('div', { 'data-mock': 'grok-schedules' }, `GrokSchedules:${accountId}:${agentId ?? ''}`),
  GrokFilesSection: ({ accountId, agentId }: { accountId: string; agentId?: string }) =>
    createElement('div', { 'data-mock': 'grok-files' }, `GrokFiles:${accountId}:${agentId ?? ''}`),
  GrokMemoriesAndSkillsSection: ({ accountId, agentId }: { accountId: string; agentId?: string }) =>
    createElement('div', { 'data-mock': 'grok-memory' }, `GrokMemorySkills:${accountId}:${agentId ?? ''}`),
  GrokConnectorsAndMcpSection: ({ accountId, agentId }: { accountId: string; agentId?: string }) =>
    createElement('div', { 'data-mock': 'grok-connectors' }, `GrokConnectors:${accountId}:${agentId ?? ''}`)
}))
vi.mock('@/components/dot/DotInfoSections', () => ({
  DotGoalAndThreadsSection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'dot-goal' }, `DotGoalMemory:${accountId}`),
  DotLibrarySection: ({ accountId }: { accountId: string }) =>
    createElement('div', { 'data-mock': 'dot-library' }, `DotLibrary:${accountId}`)
}))
vi.mock('@/components/schedules/ScheduledPromptsCard', () => ({
  ScheduledPromptsCard: () => createElement('div', { 'data-mock': 'botark-schedules' }, 'BotArkSchedules')
}))
vi.mock('./ArtifactsGallery', () => ({
  ArtifactsGallery: () => createElement('div', { 'data-mock': 'artifacts-gallery' }, 'ArtifactsGallery')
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

import {
  AgentHomeSurfaces,
  UnifiedFeedView,
  UnifiedFilesView,
  UnifiedMemorySkillsView,
  UnifiedSchedulesView
} from './AgentSurfaces'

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

const harkOne: ConnectedAgentSurface = { botId: 'bot-h1', botName: 'Hark Main', accountId: 'acct-h1', online: true }
const harkTwo: ConnectedAgentSurface = { botId: 'bot-h2', botName: 'Hark Lab', accountId: 'acct-h2', online: false }
const museOne: ConnectedAgentSurface = { botId: 'bot-m1', botName: 'Muse Main', accountId: 'acct-m1', online: true }
const grokOne: ConnectedAgentSurface = { botId: 'bot-g1', botName: 'Grok Main', accountId: 'acct-g1', online: true, agentId: 'ag-1' }
const dotOne: ConnectedAgentSurface = { botId: 'bot-d1', botName: 'Dot Main', accountId: 'acct-d1', online: true }

describe('AgentSurfaces', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    shouldThrowHarkHome = false
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    ;(container as unknown as Node)?.parentNode?.removeChild(container as unknown as Node)
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  it('renders nothing in AgentHomeSurfaces when neither Hark nor Muse is connected', async () => {
    await act(async () => {
      root.render(createElement(AgentHomeSurfaces, { hark: [], muse: [] }))
    })
    expect(container.childNodes).toHaveLength(0)
  })

  it('renders Hark and Muse home sections, switches Hark accounts via pills, and isolates errors with ErrorBoundary', async () => {
    await act(async () => {
      root.render(createElement(AgentHomeSurfaces, { hark: [harkOne, harkTwo], muse: [museOne] }))
    })
    expect(container.textContent).toContain('HarkHome:acct-h1:bot-h1')
    expect(container.textContent).toContain('HarkProjects:acct-h1:bot-h1')
    expect(container.textContent).toContain('MuseIdeas:acct-m1')
    expect(container.textContent).toContain('MuseGoals:acct-m1')

    const secondPill = allNodes(container).find(
      (node) => node.nodeName === 'BUTTON' && node.textContent.trim() === 'Hark Lab'
    )
    expect(secondPill).toBeDefined()
    await act(async () => {
      secondPill!.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(container.textContent).toContain('HarkHome:acct-h2:bot-h2')
    expect(container.textContent).toContain('HarkProjects:acct-h2:bot-h2')

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    shouldThrowHarkHome = true
    await act(async () => {
      root.render(createElement(AgentHomeSurfaces, { hark: [harkOne], muse: [museOne] }))
    })
    expect(container.textContent).toContain('MuseIdeas:acct-m1')
    expect(container.textContent).toContain('hark home failed')
    consoleSpy.mockRestore()
  })

  it('combines BotArk, Hark, Muse, and Grok schedules and shows an empty state when no provider is connected', async () => {
    await act(async () => {
      root.render(createElement(UnifiedSchedulesView, { hark: [harkOne], muse: [museOne], grok: [grokOne] }))
    })
    expect(container.textContent).toContain('BotArkSchedules')
    expect(container.textContent).toContain('HarkSchedules:acct-h1')
    expect(container.textContent).toContain('MuseSchedules:acct-m1')
    expect(container.textContent).toContain('GrokSchedules:acct-g1:ag-1')

    await act(async () => {
      root.render(createElement(UnifiedSchedulesView, { hark: [], muse: [], grok: [] }))
    })
    expect(container.textContent).toContain('BotArkSchedules')
    expect(container.textContent).toContain('No Hark, Muse, or Grok accounts connected')
  })

  it('switches between Workspace Artifacts, Hark Library, Muse Files & Spaces, Grok Files, and Dot Library in UnifiedFilesView', async () => {
    await act(async () => {
      root.render(
        createElement(UnifiedFilesView, {
          artifacts: [],
          hark: [harkOne],
          muse: [museOne],
          grok: [grokOne],
          dot: [dotOne]
        })
      )
    })
    expect(container.textContent).toContain('ArtifactsGallery')

    const clickTab = async (tab: string) => {
      const btn = allNodes(container).find(
        (node) => node.nodeName === 'BUTTON' && node.attributes?.['data-tab'] === tab
      )
      expect(btn).toBeDefined()
      await act(async () => {
        btn!.dispatchEvent(new Event('click', { bubbles: true }))
      })
    }

    await clickTab('hark')
    expect(container.textContent).toContain('HarkLibrary:acct-h1:bot-h1')

    await clickTab('muse')
    expect(container.textContent).toContain('MuseFiles:acct-m1')
    expect(container.textContent).toContain('MuseSpaces:acct-m1')

    await clickTab('grok')
    expect(container.textContent).toContain('GrokFiles:acct-g1:ag-1')

    await clickTab('dot')
    expect(container.textContent).toContain('DotLibrary:acct-d1')
  })

  it('renders Muse Feed & Ideas in UnifiedFeedView, Dot Goal in Home, and Grok/Dot Memory/Skills/Connectors', async () => {
    await act(async () => {
      root.render(createElement(UnifiedFeedView, { muse: [museOne] }))
    })
    expect(container.textContent).toContain('MuseFeed:acct-m1:bot-m1')
    expect(container.textContent).toContain('MuseIdeas:acct-m1')

    await act(async () => {
      root.render(createElement(AgentHomeSurfaces, { hark: [], muse: [], dot: [dotOne] }))
    })
    expect(container.textContent).toContain('DotGoalMemory:acct-d1')

    await act(async () => {
      root.render(
        createElement(UnifiedMemorySkillsView, {
          hark: [harkOne],
          muse: [museOne],
          grok: [grokOne],
          dot: [dotOne]
        })
      )
    })
    expect(container.textContent).toContain('MuseMemory:acct-m1')
    expect(container.textContent).toContain('MuseSkills:acct-m1')
    expect(container.textContent).toContain('MuseConnectors:acct-m1')
    expect(container.textContent).toContain('HarkConnectors:acct-h1')
    expect(container.textContent).toContain('GrokMemorySkills:acct-g1:ag-1')
    expect(container.textContent).toContain('GrokConnectors:acct-g1:ag-1')
    expect(container.textContent).toContain('DotGoalMemory:acct-d1')

    await act(async () => {
      root.render(createElement(UnifiedMemorySkillsView, { hark: [], muse: [], grok: [], dot: [] }))
    })
    expect(container.textContent).toContain('No cloud agent accounts connected')
  })
})
