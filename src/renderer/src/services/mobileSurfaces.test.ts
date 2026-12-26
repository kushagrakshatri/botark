import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarkRpcRequest, MuseRpcRequest } from '@shared/ipc'
import type { ScheduleItem } from '@shared/schedules'
import type {
  MobileExecuteIdeaCardCommand,
  MobileExecuteIdeaCardResult,
  MobileRelayCommand,
  MobileSurfacesCommand,
  MobileSurfacesResult
} from '@shared/mobileSync'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useSchedulesStore } from '@/store/schedulesStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { executeMobileIdeaCard, fetchMobileSurfaces } from './mobileSurfaces'
import { startMobileSyncBridge } from './mobileSyncBridge'

const AT = Date.UTC(2026, 11, 26, 10, 0, 0)

function makeBot(id: string, platformId: Bot['platformId'], name: string, accountId: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: [accountId],
    activeAccountId: accountId,
    activeSessionId: platformId === 'hark' ? 'hark_proj_1' : 'muse_sess_1',
    memory: [],
    notes: '',
    createdAt: AT,
    unread: 0
  }
}

function makeAccount(id: string, platformId: BotAccount['platformId'], status: BotAccount['status']): BotAccount {
  return {
    id,
    platformId,
    displayName: `${platformId}-${id}`,
    handle: id,
    status
  }
}

describe('mobileSurfaces', () => {
  const originalElectron = (globalThis as { window?: { electron?: unknown } }).window?.electron

  beforeEach(() => {
    useBotStore.setState({
      bots: [
        makeBot('bot_hark', 'hark', 'Hark', 'acc_hark'),
        makeBot('bot_muse', 'meta-muse', 'Muse', 'acc_muse')
      ],
      accounts: {
        acc_hark: makeAccount('acc_hark', 'hark', 'online'),
        acc_muse: makeAccount('acc_muse', 'meta-muse', 'online')
      },
      messages: {
        bot_muse: [
          {
            id: 'm1',
            botId: 'bot_muse',
            accountId: 'acc_muse',
            role: 'bot',
            text: 'Here is the plan:\n```ts\nexport const ready = true\n```',
            createdAt: AT
          } satisfies ChatMessage
        ]
      }
    })
    useRooms.setState({ rooms: [] })
    useSchedulesStore.setState({
      available: true,
      hydrated: true,
      schedules: [
        {
          id: 'sched_1',
          name: 'Morning brief',
          target: { kind: 'bot', id: 'bot_muse' },
          prompt: 'Summarize overnight updates',
          schedule: { kind: 'daily', time: '09:00' },
          timezone: 'America/Los_Angeles',
          enabled: true,
          nextRunAt: '2026-12-27T17:00:00.000Z',
          lastRunAt: null,
          lastFiredSlot: null,
          missedRunPolicy: 'skip',
          graceMinutes: 15,
          createdAt: '2026-12-26T10:00:00.000Z',
          updatedAt: '2026-12-26T10:00:00.000Z'
        } satisfies ScheduleItem
      ],
      history: {}
    })
  })

  afterEach(() => {
    if (typeof window !== 'undefined') {
      ;(window as unknown as { electron?: unknown }).electron = originalElectron
    }
    vi.restoreAllMocks()
  })

  function installBridge(overrides: {
    harkRpc?: (req: HarkRpcRequest) => Promise<unknown>
    museRpc?: (req: MuseRpcRequest) => Promise<unknown>
    museListSchedules?: (accountId: string) => Promise<unknown>
    museListFiles?: (accountId: string) => Promise<unknown>
    museListConnectors?: (accountId: string) => Promise<unknown>
  }) {
    const harkRpc = vi.fn(
      overrides.harkRpc ??
        (async (req: HarkRpcRequest) => {
          if (req.op === 'call' && req.path === '/home/cards') {
            return {
              ok: true,
              data: {
                cards: [
                  {
                    id: 'hc_1',
                    kind: 'proactive',
                    payload: {
                      action: 'Draft',
                      sentence: 'weekly summary',
                      reason: 'Friday afternoon',
                      task: 'Draft weekly summary for team',
                      providers: ['gmail']
                    }
                  }
                ]
              }
            }
          }
          if (req.op === 'listConversations') {
            return {
              ok: true,
              data: {
                conversations: [
                  { id: 'c_main', title: null, archivedAt: null },
                  { id: 'c_proj', title: 'Launch Prep', archivedAt: null }
                ]
              }
            }
          }
          if (req.op === 'call' && req.path === '/scheduled-tasks') {
            return {
              ok: true,
              data: {
                tasks: [{ id: 'ht_1', title: 'Monitor status', schedule: 'Every hour', paused: false }]
              }
            }
          }
          if (req.op === 'conversationSnapshot' || req.op === 'mainConversation') {
            return {
              ok: true,
              data: {
                artifacts: [
                  {
                    name: 'report.pdf',
                    path: '/tmp/report.pdf',
                    s3Key: 's3_1',
                    downloadUrl: 'https://files.example.com/report.pdf?X-Amz-Signature=topsecret',
                    mimeType: 'application/pdf',
                    sizeBytes: 2048
                  },
                  {
                    name: 'public.txt',
                    path: '/tmp/public.txt',
                    downloadUrl: 'https://docs.example.com/public.txt',
                    mimeType: 'text/plain',
                    sizeBytes: 512
                  }
                ]
              }
            }
          }
          if (req.op === 'call' && req.path === '/connectors') {
            return {
              ok: true,
              data: {
                connectors: [
                  {
                    id: 'github',
                    displayName: 'GitHub',
                    connected: true,
                    capabilities: ['issues', 'pull_requests'],
                    accounts: [{ id: 'gh_1', accountEmail: 'secret@example.com' }]
                  }
                ]
              }
            }
          }
          return { ok: false, message: `Unexpected Hark RPC: ${JSON.stringify(req)}` }
        })
    )

    const museRpc = vi.fn(
      overrides.museRpc ??
        (async (req: MuseRpcRequest) => {
          if (req.method === 'api.idea-cards.list') {
            return { cards: [{ id: 'idea_1', title: 'Clean up backlog', subtitle: '3 stale items' }] }
          }
          if (req.method === 'goals.list') {
            return { goals: [{ id: 'goal_1', title: 'Ship Android Companion', description: 'Phase 3', status: 'active' }] }
          }
          if (req.method === 'memory.search') {
            return { results: [{ id: 'mem_1', title: 'Preferences', snippet: 'Prefers concise summaries' }] }
          }
          if (req.method === 'skills.list') {
            return { skills: [{ id: 'sk_1', name: 'Deep Research', description: 'Web synthesis', disabled: false }] }
          }
          if (req.method === 'api.idea-cards.execute') {
            return { ok: true }
          }
          throw new Error(`Unexpected Muse RPC: ${req.method}`)
        })
    )

    const museListSchedules = vi.fn(
      overrides.museListSchedules ??
        (async () => [
          {
            id: 'ms_1',
            title: 'Evening digest',
            scheduleKey: '0 18 * * *',
            timezone: 'UTC',
            isHeartbeat: false,
            mode: 'cron',
            enabled: true,
            nextRunAtUtc: AT + 3600_000,
            cadenceLabel: 'Daily at 18:00'
          }
        ])
    )
    const museListFiles = vi.fn(
      overrides.museListFiles ??
        (async () => [
          {
            id: 'mf_1',
            name: 'notes.md',
            kind: 'file',
            path: 'workspace/notes.md',
            sizeBytes: 1024,
            mimeType: 'text/markdown',
            pinned: true,
            updatedAtMs: AT,
            source: 'library'
          }
        ])
    )
    const museListConnectors = vi.fn(
      overrides.museListConnectors ??
        (async () => [{ id: 'slack', name: 'Slack', connected: true, description: 'Team chat' }])
    )

    ;(globalThis as unknown as { window: Record<string, unknown> }).window = {
      ...(typeof window !== 'undefined' ? window : {}),
      electron: {
        hark: { rpc: harkRpc },
        muse: {
          rpc: museRpc,
          listSchedules: museListSchedules,
          listFiles: museListFiles,
          listConnectors: museListConnectors
        }
      }
    }

    return { harkRpc, museRpc, museListSchedules, museListFiles, museListConnectors }
  }

  it('collects and normalizes all sections cleanly without leaking signed URLs or credentials', async () => {
    const mocks = installBridge({})
    const res = await fetchMobileSurfaces('all')

    expect(res.ok).toBe(true)
    expect(res.home.map((g) => g.key)).toEqual(['hark_home', 'hark_projects', 'muse_ideas', 'muse_goals'])
    expect(res.schedules.map((g) => g.key)).toEqual(['botark_schedules', 'hark_schedules', 'muse_schedules'])
    expect(res.files.map((g) => g.key)).toEqual(['botark_artifacts', 'hark_files', 'muse_files'])
    expect(res.memory.map((g) => g.key)).toEqual(['muse_memory', 'muse_skills', 'muse_connectors', 'hark_connectors'])

    // Verify Muse idea cards have actionKind: 'execute_idea_card'.
    const museIdeas = res.home.find((g) => g.key === 'muse_ideas')!
    expect(museIdeas.status).toBe('ok')
    expect(museIdeas.items).toEqual([
      {
        id: 'idea_1',
        title: 'Clean up backlog',
        subtitle: '3 stale items',
        provider: 'muse',
        accountId: 'acc_muse',
        botId: 'bot_muse',
        actionKind: 'execute_idea_card'
      }
    ])

    // Verify Hark signed downloadUrl was stripped while clean public URL was kept.
    const harkFiles = res.files.find((g) => g.key === 'hark_files')!
    expect(harkFiles.items[0]).toMatchObject({ id: 's3_1', title: 'report.pdf', actionKind: 'open_bot' })
    expect(harkFiles.items[0]?.url).toBeUndefined()
    expect(harkFiles.items[1]).toMatchObject({
      title: 'public.txt',
      url: 'https://docs.example.com/public.txt',
      actionKind: 'open_url'
    })

    // Ensure no secret query string or managed-credentials email leaked anywhere in the response.
    const serialized = JSON.stringify(res)
    expect(serialized).not.toContain('topsecret')
    expect(serialized).not.toContain('secret@example.com')
    expect(mocks.harkRpc).not.toHaveBeenCalledWith(expect.objectContaining({ path: '/managed-credentials' }))
  })

  it('fetches only the requested section when section != all', async () => {
    const mocks = installBridge({})
    const res = await fetchMobileSurfaces('home')

    expect(res.home).toHaveLength(4)
    expect(res.schedules).toEqual([])
    expect(res.files).toEqual([])
    expect(res.memory).toEqual([])
    expect(mocks.museListSchedules).not.toHaveBeenCalled()
    expect(mocks.museListFiles).not.toHaveBeenCalled()
    expect(mocks.museListConnectors).not.toHaveBeenCalled()
  })

  it('degrades gracefully when one provider is offline or rejects/times out', async () => {
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_hark: { ...s.accounts['acc_hark']!, status: 'offline' }
      }
    }))
    const mocks = installBridge({
      museRpc: async (req) => {
        if (req.method === 'api.idea-cards.list') throw new Error('Muse upstream down')
        if (req.method === 'goals.list') return new Promise(() => undefined)
        return {}
      }
    })

    const res = await fetchMobileSurfaces('home', { timeoutMs: 25 })

    // Offline Hark never invokes Hark RPC and reports not_connected.
    expect(mocks.harkRpc).not.toHaveBeenCalled()
    expect(res.home.find((g) => g.key === 'hark_home')).toMatchObject({ status: 'not_connected', items: [] })
    expect(res.home.find((g) => g.key === 'hark_projects')).toMatchObject({ status: 'not_connected', items: [] })

    // Rejecting and timed-out Muse calls resolve cleanly as error groups without throwing.
    expect(res.home.find((g) => g.key === 'muse_ideas')).toMatchObject({
      status: 'error',
      error: expect.stringContaining('Muse upstream down'),
      items: []
    })
    expect(res.home.find((g) => g.key === 'muse_goals')).toMatchObject({
      status: 'error',
      error: expect.stringContaining('timed out'),
      items: []
    })
  })

  it('executes a Muse Idea Card and validates account/status/upstream failures', async () => {
    const mocks = installBridge({
      museRpc: async (req) => {
        if (req.method === 'api.idea-cards.execute') {
          const id = (req.params as { ideaCardId?: string } | undefined)?.ideaCardId
          if (id === 'rejected') return { success: false, error: 'Already executed' }
          return { ok: true }
        }
        return {}
      }
    })

    expect(await executeMobileIdeaCard({ accountId: 'acc_muse', ideaCardId: 'idea_1' })).toEqual({
      ok: true,
      message: 'Suggestion started'
    })
    expect(mocks.museRpc).toHaveBeenCalledWith({
      accountId: 'acc_muse',
      method: 'api.idea-cards.execute',
      params: { ideaCardId: 'idea_1' }
    })

    expect(await executeMobileIdeaCard({ accountId: 'acc_muse', ideaCardId: 'rejected' })).toEqual({
      ok: false,
      status: 502,
      code: 'failed',
      message: 'Already executed'
    })

    expect(await executeMobileIdeaCard({ accountId: 'acc_hark', ideaCardId: 'idea_1' })).toMatchObject({
      ok: false,
      status: 404,
      code: 'not_found'
    })

    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_muse: { ...s.accounts['acc_muse']!, status: 'offline' }
      }
    }))
    expect(await executeMobileIdeaCard({ accountId: 'acc_muse', ideaCardId: 'idea_1' })).toMatchObject({
      ok: false,
      status: 503,
      code: 'unavailable'
    })
  })

  it('wires markRoomGoalDone, onSurfacesCommand, and onExecuteIdeaCardCommand through startMobileSyncBridge', async () => {
    installBridge({})
    let onCommand: ((cmd: MobileRelayCommand) => void) | undefined
    let onSurfaces: ((cmd: MobileSurfacesCommand) => Promise<MobileSurfacesResult> | MobileSurfacesResult) | undefined
    let onExecuteIdea:
      | ((cmd: MobileExecuteIdeaCardCommand) => Promise<MobileExecuteIdeaCardResult> | MobileExecuteIdeaCardResult)
      | undefined

    ;(window as unknown as { electron: Record<string, unknown> }).electron['mobileSync'] = {
      getState: async () => ({
        running: true,
        port: 19472,
        hosts: ['127.0.0.1'],
        primaryHost: '127.0.0.1',
        hostName: 'Test',
        fingerprint: 'fp',
        pairUri: null,
        pairExpiresAtMs: null,
        includeDirectCredentials: false,
        devices: []
      }),
      start: async () => ({}),
      stop: async () => ({}),
      rotatePairing: async () => ({}),
      setIncludeDirectCredentials: async () => ({}),
      revokeDevice: async () => ({}),
      exportOfflineBundle: async () => ({ canceled: true }),
      pushSnapshot: vi.fn(),
      pushSnapshotPatch: vi.fn(),
      pushEvent: vi.fn(),
      onStateChanged: () => () => undefined,
      onCommand: (cb: (cmd: MobileRelayCommand) => void) => {
        onCommand = cb
        return () => undefined
      },
      onSendCommand: () => () => undefined,
      onSendRoomCommand: () => () => undefined,
      onSurfacesCommand: (
        cb: (cmd: MobileSurfacesCommand) => Promise<MobileSurfacesResult> | MobileSurfacesResult
      ) => {
        onSurfaces = cb
        return () => undefined
      },
      onExecuteIdeaCardCommand: (
        cb: (cmd: MobileExecuteIdeaCardCommand) => Promise<MobileExecuteIdeaCardResult> | MobileExecuteIdeaCardResult
      ) => {
        onExecuteIdea = cb
        return () => undefined
      }
    }

    useRooms.setState({
      rooms: [
        {
          id: 'room_goal',
          title: 'Goal Room',
          mode: 'team',
          limit: 8,
          brief: 'Finish feature',
          members: [
            { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 }
          ],
          messages: [],
          board: {
            taskId: 't_1',
            brief: 'Finish feature',
            leadBotId: 'bot_muse',
            phase: 'executing',
            wave: 1,
            items: [],
            decisions: [],
            openQuestions: [],
            checkpoint: { kind: 'needs_user', at: AT, reasons: ['Needs approval'] },
            updatedAt: AT
          },
          createdAt: AT
        }
      ]
    })

    const dispose = startMobileSyncBridge({ decisionSources: [] })
    try {
      expect(onCommand).toBeDefined()
      expect(onSurfaces).toBeDefined()
      expect(onExecuteIdea).toBeDefined()

      onCommand!({ kind: 'markRoomGoalDone', roomId: 'room_goal' })
      const updatedBoard = useRooms.getState().rooms.find((r) => r.id === 'room_goal')?.board
      expect(updatedBoard?.phase).toBe('done')
      expect(updatedBoard?.checkpoint).toBeUndefined()

      const surfaces = await onSurfaces!({ section: 'home' })
      expect(surfaces.ok).toBe(true)

      const executed = await onExecuteIdea!({ accountId: 'acc_muse', ideaCardId: 'idea_1' })
      expect(executed).toEqual({ ok: true, message: 'Suggestion started' })
    } finally {
      dispose()
    }
  })
})
