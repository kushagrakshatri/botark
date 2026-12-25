import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRooms } from '@/rooms/roomStore'
import {
  mobilePlatformsForCapabilities,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  stripUnsupportedPlatformsFromMobileSnapshot
} from '@shared/mobileSync'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { useBotStore } from '@/store/botStore'
import { geminiWebHistory } from '@/store/historyNormalizers'
import { AdapterRegistry, registerBuiltInAdapters } from '../index'
import { getPlatform, PLATFORMS } from '../platforms'
import { GeminiAdapter } from '../gemini/adapter'
import { GeminiWebAdapter } from './GeminiWebAdapter'

describe('Gemini Web registration & Gemini API Key coexistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers gemini (API Key) and gemini-web side by side, idempotently', () => {
    const registry = new AdapterRegistry()
    registerBuiltInAdapters(registry)
    registerBuiltInAdapters(registry)

    expect(registry.get('gemini')).toBeInstanceOf(GeminiAdapter)
    expect(registry.get('gemini-web')).toBeInstanceOf(GeminiWebAdapter)

    const geminiApi = getPlatform('gemini')
    const geminiWeb = getPlatform('gemini-web')
    expect(geminiApi.loginUrl).toBe('https://aistudio.google.com/apikey')
    expect(geminiApi.name).toContain('API Key')
    expect(geminiWeb.loginUrl).toBe('https://gemini.google.com/app')
    expect(geminiWeb.homeUrl).toBe('https://gemini.google.com/app')
    expect(PLATFORMS.filter((p) => p.id === 'gemini' || p.id === 'gemini-web')).toHaveLength(2)
    expect(registry.listPlatforms().filter((p) => p.id === 'gemini' || p.id === 'gemini-web').every((p) => p.usable)).toBe(true)
  })

  it('keeps persisted Gemini API Key bots and accounts bound to the gemini bridge without migration', async () => {
    const geminiClearAuth = vi.fn(async () => ({ signedIn: false as const }))
    const geminiGetHistory = vi.fn(async () => [
      { id: 'm1', role: 'user' as const, text: 'api-key prompt', createdAt: 10 }
    ])
    const geminiWebClearAuth = vi.fn(async () => ({ signedIn: false as const }))
    const geminiWebRpc = vi.fn()
    vi.stubGlobal('window', {
      electron: {
        gemini: { clearAuth: geminiClearAuth, getHistory: geminiGetHistory },
        geminiWeb: { clearAuth: geminiWebClearAuth, rpc: geminiWebRpc, onEvent: () => () => undefined }
      }
    })

    registerBuiltInAdapters()
    // Simulates a pre-existing workspace persisted before gemini-web existed.
    const persistedBot = {
      id: 'bot_api_key',
      name: 'My Gemini API Bot',
      emoji: '✨',
      description: '',
      platformId: 'gemini' as const,
      groupId: 'g1',
      accountIds: ['acc_api_key'],
      activeAccountId: 'acc_api_key',
      activeSessionId: 'local-sqlite-session-1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    const persistedAccount = {
      id: 'acc_api_key',
      platformId: 'gemini' as const,
      status: 'online' as const,
      handle: 'AI Studio key',
      displayName: 'Google Gemini'
    }
    useBotStore.setState({
      bots: [persistedBot],
      accounts: { acc_api_key: persistedAccount },
      messages: { bot_api_key: [] }
    })

    await useBotStore.getState().refreshBotHistory('bot_api_key')
    expect(geminiGetHistory).toHaveBeenCalledWith('acc_api_key', 'local-sqlite-session-1')
    expect(geminiWebRpc).not.toHaveBeenCalled()
    expect(useBotStore.getState().messages.bot_api_key?.[0]).toMatchObject({ text: 'api-key prompt', role: 'user' })

    await useBotStore.getState().signOutAccount('acc_api_key')
    expect(geminiClearAuth).toHaveBeenCalledWith('acc_api_key')
    expect(geminiWebClearAuth).not.toHaveBeenCalled()
    expect(useBotStore.getState().bots[0]?.platformId).toBe('gemini')
  })

  it('normalizes Gemini Web cloud transcripts with markdown, code blocks, tools, and media', () => {
    const rows = geminiWebHistory({
      messages: [
        { id: 'r_u1', role: 'user', text: 'Write code', createdAt: 100, media: [{ kind: 'file', path: 'geminiweb-file://a.txt', name: 'a.txt', mimeType: 'text/plain' }] },
        {
          id: 'rc_a1', role: 'assistant', text: '```ts\nconst ok = true\n```', createdAt: 200,
          tools: [{ id: 't1', name: 'Thinking', status: 'completed', summary: 'Short script' }]
        },
        { id: 'malformed', role: 'system', text: 'ignored' }
      ]
    }, 'bot_gw', 'acc_gw')
    expect(rows).toEqual([
      {
        id: 'r_u1', botId: 'bot_gw', accountId: 'acc_gw', role: 'user', text: 'Write code', createdAt: 100, delivery: 'sent',
        media: [{ kind: 'file', path: 'geminiweb-file://a.txt', name: 'a.txt', mimeType: 'text/plain' }]
      },
      {
        id: 'rc_a1', botId: 'bot_gw', accountId: 'acc_gw', role: 'bot', text: '```ts\nconst ok = true\n```', createdAt: 200, delivery: undefined,
        tools: [{ id: 't1', name: 'Thinking', status: 'completed', summary: 'Short script' }]
      }
    ])
  })

  it('resets the active session when switching Google accounts on a multi-account Gemini Web bot', () => {
    vi.stubGlobal('window', { electron: {} })
    useBotStore.setState({
      accounts: {
        acc_gw_1: { id: 'acc_gw_1', platformId: 'gemini-web', status: 'online', handle: 'one@example.com', displayName: 'One' },
        acc_gw_2: { id: 'acc_gw_2', platformId: 'gemini-web', status: 'online', handle: 'two@example.com', displayName: 'Two' }
      },
      bots: [{
        id: 'bot_multi', name: 'Gemini Web', emoji: '', description: '', platformId: 'gemini-web', groupId: 'g',
        accountIds: ['acc_gw_1', 'acc_gw_2'], activeAccountId: 'acc_gw_1', activeSessionId: 'c_account_one_chat',
        memory: [], notes: '', createdAt: 1, unread: 0
      }],
      messages: {
        bot_multi: [{ id: 'm1', botId: 'bot_multi', accountId: 'acc_gw_1', role: 'user', text: 'private to account one', createdAt: 1 }]
      }
    })

    useBotStore.getState().setActiveAccount('bot_multi', 'acc_gw_2')
    const bot = useBotStore.getState().bots[0]
    expect(bot?.activeAccountId).toBe('acc_gw_2')
    expect(bot?.activeSessionId).toBeUndefined()
    expect(useBotStore.getState().messages.bot_multi).toEqual([])
  })

  it('syncs gemini-web into full snapshots and strips it only for clients without extended-platforms-v1', () => {
    expect(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY).toBe('extended-platforms-v1')

    useBotStore.setState({
      accounts: {
        acc_gw: { id: 'acc_gw', platformId: 'gemini-web', status: 'online', handle: 'gw@example.com', displayName: 'Gemini Web' },
        acc_ag: { id: 'acc_ag', platformId: 'antigravity', status: 'online', handle: 'ag@example.com', displayName: 'Antigravity' }
      },
      bots: [
        { id: 'bot_gw', name: 'Gemini Web', emoji: '', description: '', platformId: 'gemini-web', groupId: 'g', accountIds: ['acc_gw'], activeAccountId: 'acc_gw', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_ag', name: 'Antigravity', emoji: '', description: '', platformId: 'antigravity', groupId: 'g', accountIds: ['acc_ag'], activeAccountId: 'acc_ag', memory: [], notes: '', createdAt: 1, unread: 0 }
      ],
      messages: { bot_gw: [], bot_ag: [] }
    })
    useRooms.setState({
      rooms: [{
        id: 'room1',
        title: 'Room',
        brief: 'Review plan',
        mode: 'auto',
        limit: 4,
        members: [
          { botId: 'bot_gw', accountId: 'acc_gw', platform: 'gemini-web', name: 'Gemini Web', cursor: 0 },
          { botId: 'bot_ag', accountId: 'acc_ag', platform: 'antigravity', name: 'Antigravity', cursor: 0 }
        ],
        messages: [],
        createdAt: 1
      }]
    })

    const buildSnapshot = createMobileSnapshotBuilder()
    const snap = buildSnapshot()
    expect(Object.keys(snap.accounts)).toEqual(['acc_gw', 'acc_ag'])
    expect(snap.bots.map((b) => b.id)).toEqual(['bot_gw', 'bot_ag'])
    expect(snap.rooms?.[0]?.members).toEqual([
      { botId: 'bot_gw', name: 'Gemini Web', platformId: 'gemini-web', role: 'member', state: 'idle' },
      { botId: 'bot_ag', name: 'Antigravity', platformId: 'antigravity', role: 'member', state: 'idle' }
    ])

    const legacy = stripUnsupportedPlatformsFromMobileSnapshot(
      snap,
      mobilePlatformsForCapabilities({ supportsOrcaPlatform: true })
    )
    expect(Object.keys(legacy.accounts)).toEqual(['acc_ag'])
    expect(legacy.bots.map((b) => b.id)).toEqual(['bot_ag'])
    expect(legacy.rooms?.[0]?.members).toEqual([
      { botId: 'bot_gw', name: 'Gemini Web', role: 'member', state: 'idle' },
      { botId: 'bot_ag', name: 'Antigravity', platformId: 'antigravity', role: 'member', state: 'idle' }
    ])
  })
})
