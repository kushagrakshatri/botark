import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HARK_PANEL_FRAME_SCRIPT_URL } from '@shared/harkHomeCards'
import type { DotRpcRequest, GrokRpcRequest, HarkRpcRequest, MuseRpcRequest } from '@shared/ipc'
import type { ScheduleItem } from '@shared/schedules'
import type {
  MobileExecuteIdeaCardCommand,
  MobileExecuteIdeaCardResult,
  MobileHarkCardActionCommand,
  MobileHarkCardActionResult,
  MobileHarkPanelAppCommand,
  MobileHarkPanelAppResult,
  MobileRelayCommand,
  MobileSurfaceFilePreviewCommand,
  MobileSurfaceFilePreviewResult,
  MobileSurfacesCommand,
  MobileSurfacesResult
} from '@shared/mobileSync'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useSchedulesStore } from '@/store/schedulesStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import {
  executeMobileIdeaCard,
  fetchMobileSurfaces,
  previewMobileSurfaceFile,
  runMobileDotGoal,
  runMobileGrokScheduleToggle,
  runMobileHarkCardAction,
  runMobileHarkPanelApp,
  runMobileMuseFeedAction
} from './mobileSurfaces'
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
    grokRpc?: (req: GrokRpcRequest) => Promise<unknown>
    dotRpc?: (req: DotRpcRequest) => Promise<unknown>
    museListSchedules?: (accountId: string) => Promise<unknown>
    museListFiles?: (accountId: string) => Promise<unknown>
    museListConnectors?: (accountId: string) => Promise<unknown>
    musePreviewWorkspaceFile?: (
      accountId: string,
      path: string,
      options?: { artifactId?: string; name?: string }
    ) => Promise<unknown>
  }) {
    const harkRpc = vi.fn(
      overrides.harkRpc ??
        (async (req: HarkRpcRequest) => {
          if (req.op === 'call' && req.path === '/home/cards') {
            return {
              ok: true,
              data: {
                widgetStyleSheet: {
                  sha: 'sha_v1',
                  url: 'https://assets.hark.com/assets/widget-v1.css'
                },
                cards: [
                  {
                    id: 'hc_chrome',
                    kind: 'create_panel',
                    payload: { title: 'Create a new panel' }
                  },
                  {
                    id: 'hc_raw_stub',
                    kind: 'widget',
                    dedupKey: 'widget:00000000-1111-2222-3333-444444444444',
                    payload: {}
                  },
                  {
                    id: 'hc_widget',
                    kind: 'widget',
                    dedupKey: 'widget:weather-1',
                    payload: {
                      v: 1,
                      requiredRuntimeVersion: 3,
                      header: {
                        species: 'widget',
                        title: 'Santa Clara County, CA',
                        timestampMs: AT,
                        attributions: [{ brand: 'Weather' }]
                      },
                      body: '<div class="temp">56°F</div>',
                      actions: [
                        {
                          id: 'act_forecast',
                          placement: 'footer',
                          type: 'prompt',
                          label: 'Forecast',
                          prompt: 'Give me the 5-day forecast'
                        },
                        {
                          id: 'act_link',
                          placement: 'row',
                          type: 'open_url',
                          label: 'Details',
                          url: 'https://weather.example.com/ca'
                        }
                      ],
                      fallback: {
                        title: 'Weather',
                        text: '56°F · Moderate Rain · Sunset 4:56 PM'
                      },
                      refreshable: true
                    }
                  },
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
          if (req.op === 'call' && req.path === '/home/weather') {
            return {
              ok: true,
              data: {
                location: 'Santa Clara, CA',
                temp: '58°F',
                condition: 'Partly Cloudy',
                feelsLike: '56°F',
                sunset: '4:56 PM',
                refreshedAt: AT
              }
            }
          }
          if (req.op === 'listConversations') {
            return {
              ok: true,
              data: {
                conversations: [
                  { id: 'c_main', title: null, archivedAt: null },
                  { id: 'c_proj', title: 'Launch Prep', archivedAt: null },
                  { id: 'c_room_sync', title: 'Muse · Hark · Grok', archivedAt: null }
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
          },
          {
            id: 'art_42',
            name: 'dashboard.html',
            kind: 'artifact',
            path: '',
            sizeBytes: 2048,
            mimeType: 'text/html',
            pinned: false,
            updatedAtMs: AT,
            source: 'artifact'
          }
        ])
    )
    const museListConnectors = vi.fn(
      overrides.museListConnectors ??
        (async () => [{ id: 'slack', name: 'Slack', connected: true, description: 'Team chat' }])
    )
    const musePreviewWorkspaceFile = vi.fn(
      overrides.musePreviewWorkspaceFile ??
        (async (_accountId: string, ref: string, opts?: { artifactId?: string; name?: string }) => ({
          path: ref,
          mimeType: opts?.name?.endsWith('.html') ? 'text/html' : 'text/markdown',
          dataBase64: Buffer.from(opts?.name?.endsWith('.html') ? '<h1>Dashboard</h1>' : '# Notes\nHello', 'utf8').toString('base64'),
          byteLength: 18,
          truncated: false
        }))
    )

    const grokRpc = vi.fn(
      overrides.grokRpc ??
        (async (_req: GrokRpcRequest) => ({ ok: true, data: {} }))
    )
    const dotRpc = vi.fn(
      overrides.dotRpc ??
        (async (_req: DotRpcRequest) => ({ ok: true, data: {} }))
    )

    ;(globalThis as unknown as { window: Record<string, unknown> }).window = {
      ...(typeof window !== 'undefined' ? window : {}),
      electron: {
        hark: { rpc: harkRpc },
        grok: { rpc: grokRpc },
        dot: { rpc: dotRpc },
        muse: {
          rpc: museRpc,
          listSchedules: museListSchedules,
          listFiles: museListFiles,
          listConnectors: museListConnectors,
          previewWorkspaceFile: musePreviewWorkspaceFile
        }
      }
    }

    return {
      harkRpc,
      museRpc,
      grokRpc,
      dotRpc,
      museListSchedules,
      museListFiles,
      museListConnectors,
      musePreviewWorkspaceFile
    }
  }

  it('collects and normalizes all sections cleanly without leaking signed URLs or credentials', async () => {
    const mocks = installBridge({})
    const res = await fetchMobileSurfaces('all')

    expect(res.ok).toBe(true)
    expect(res.home.map((g) => g.key)).toEqual(['hark_home', 'hark_projects', 'muse_ideas', 'muse_goals'])
    expect(res.feed?.map((g) => g.key)).toEqual(['muse_feed', 'muse_ideas'])
    expect(res.schedules.map((g) => g.key)).toEqual(['botark_schedules', 'hark_schedules', 'muse_schedules'])
    expect(res.files.map((g) => g.key)).toEqual(['botark_artifacts', 'hark_files', 'muse_files', 'muse_spaces'])
    expect(res.memory.map((g) => g.key)).toEqual(['muse_memory', 'muse_skills', 'muse_connectors', 'hark_connectors'])

    // Verify Hark home cards prepended native weather, decoded widget v1 + panel cleanly, and filtered out chrome/raw stubs.
    const harkHome = res.home.find((g) => g.key === 'hark_home')!
    expect(harkHome.items.map((i) => i.id)).toEqual(['hark_weather', 'hc_widget', 'hc_1'])
    expect(harkHome.items[0]).toMatchObject({
      id: 'hark_weather',
      title: 'Santa Clara, CA',
      subtitle: 'Partly Cloudy',
      badge: '58°F',
      cardKind: 'weather',
      weather: {
        location: 'Santa Clara, CA',
        temp: '58°F',
        condition: 'Partly Cloudy',
        feelsLike: '56°F',
        sunset: '4:56 PM',
        refreshedAt: AT
      }
    })
    expect(harkHome.items[1]).toMatchObject({
      id: 'hc_widget',
      title: 'Santa Clara County, CA',
      body: '56°F · Moderate Rain · Sunset 4:56 PM',
      badge: 'Weather',
      cardKind: 'widget',
      widgetHtml: '<div class="temp">56°F</div>',
      panel: {
        cardId: 'hc_widget',
        renderId: `hc_widget:${AT}`,
        body: '<div class="temp">56°F</div>',
        app: false,
        runtimeVersion: 3,
        styleSheet: {
          sha: 'sha_v1',
          url: 'https://assets.hark.com/assets/widget-v1.css'
        },
        frameScriptUrl: HARK_PANEL_FRAME_SCRIPT_URL
      },
      refreshable: true,
      actions: [
        {
          id: 'act_forecast',
          label: 'Forecast',
          type: 'prompt',
          prompt: 'Give me the 5-day forecast'
        },
        {
          id: 'act_link',
          label: 'Details',
          type: 'open_url',
          url: 'https://weather.example.com/ca'
        }
      ]
    })

    // Verify Hark projects filtered out multi-bot room-sync thread.
    const harkProjectsGroup = res.home.find((g) => g.key === 'hark_projects')!
    expect(harkProjectsGroup.items.map((i) => i.id)).toEqual(['c_main', 'c_proj'])

    // Verify Muse idea cards have actionKind: 'execute_idea_card'.
    const museIdeas = res.home.find((g) => g.key === 'muse_ideas')!
    expect(museIdeas.status).toBe('ok')
    expect(museIdeas.items).toEqual([
      {
        id: 'idea_1',
        title: 'Clean up backlog',
        subtitle: '3 stale items',
        cardKind: 'suggestion',
        provider: 'muse',
        accountId: 'acc_muse',
        botId: 'bot_muse',
        actionKind: 'execute_idea_card'
      }
    ])

    // Verify Hark signed downloadUrl was stripped while fileRef & preview_file were populated.
    const harkFiles = res.files.find((g) => g.key === 'hark_files')!
    expect(harkFiles.items[0]).toMatchObject({
      id: 's3_1',
      title: 'report.pdf',
      actionKind: 'preview_file',
      fileRef: { path: '/tmp/report.pdf', artifactId: 's3_1', mimeType: 'application/pdf', name: 'report.pdf' }
    })
    expect(harkFiles.items[0]?.url).toBeUndefined()
    expect(harkFiles.items[1]).toMatchObject({
      title: 'public.txt',
      url: 'https://docs.example.com/public.txt',
      actionKind: 'preview_file',
      fileRef: { path: 'https://docs.example.com/public.txt', mimeType: 'text/plain', name: 'public.txt' }
    })

    // Verify Muse files and artifacts include actionKind: 'preview_file' and fileRef.
    const museFiles = res.files.find((g) => g.key === 'muse_files')!
    expect(museFiles.items[0]).toMatchObject({
      title: 'notes.md',
      actionKind: 'preview_file',
      cardKind: 'file',
      fileRef: { path: 'workspace/notes.md', mimeType: 'text/markdown', name: 'notes.md' }
    })
    expect(museFiles.items[1]).toMatchObject({
      title: 'dashboard.html',
      actionKind: 'preview_file',
      cardKind: 'artifact',
      fileRef: { artifactId: 'art_42', mimeType: 'text/html', name: 'dashboard.html' }
    })

    // Verify BotArk inline code artifacts include actionKind: 'preview_file' and inlineText.
    const botarkArtifacts = res.files.find((g) => g.key === 'botark_artifacts')!
    expect(botarkArtifacts.items[0]).toMatchObject({
      actionKind: 'preview_file',
      cardKind: 'artifact',
      fileRef: {
        mimeType: 'text/plain',
        inlineText: 'export const ready = true'
      }
    })

    // Ensure no secret query string, chrome card, or managed-credentials email leaked.
    const serialized = JSON.stringify(res)
    expect(serialized).not.toContain('topsecret')
    expect(serialized).not.toContain('secret@example.com')
    expect(serialized).not.toContain('Create a new panel')
    expect(serialized).not.toContain('00000000-1111-2222-3333-444444444444')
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

  it('previews Muse artifacts/files (with fs.read fallback), Hark artifacts, and BotArk artifacts with size bounds', async () => {
    const mocks = installBridge({
      harkRpc: async (req) => {
        if (req.op === 'downloadArtifact') {
          if (req.fileId === 'img_key') {
            return {
              ok: true,
              data: {
                filename: 'chart.png',
                mimeType: 'image/png',
                dataBase64: 'iVBORw0KGgo='
              }
            }
          }
          if (req.fileId === 'huge_img') {
            return {
              ok: true,
              data: {
                filename: 'huge.png',
                mimeType: 'image/png',
                dataBase64: 'A'.repeat(2 * 1024 * 1024 + 10)
              }
            }
          }
          return {
            ok: true,
            data: {
              filename: 'summary.md',
              mimeType: 'text/markdown',
              dataBase64: Buffer.from('# Summary\nDone', 'utf8').toString('base64'),
              text: '# Summary\nDone'
            }
          }
        }
        return { ok: false, message: 'Unexpected' }
      }
    })

    // Muse artifact preview via previewWorkspaceFile
    const museHtml = await previewMobileSurfaceFile({
      provider: 'muse',
      accountId: 'acc_muse',
      artifactId: 'art_42',
      name: 'dashboard.html',
      mimeType: 'text/html'
    })
    expect(museHtml).toEqual({
      ok: true,
      name: 'dashboard.html',
      mimeType: 'text/html',
      kind: 'html',
      html: '<h1>Dashboard</h1>'
    })
    expect(mocks.musePreviewWorkspaceFile).toHaveBeenCalledWith(
      'acc_muse',
      'muse-artifact://art_42',
      { artifactId: 'art_42', name: 'dashboard.html' }
    )

    // Muse fallback to fs.read when previewWorkspaceFile fails
    mocks.musePreviewWorkspaceFile.mockRejectedValueOnce(new Error('not supported'))
    mocks.museRpc.mockImplementationOnce(async (req) => {
      if (req.method === 'fs.read') {
        return { content: 'fallback content', truncated: false }
      }
      return {}
    })
    const museFallback = await previewMobileSurfaceFile({
      provider: 'muse',
      accountId: 'acc_muse',
      path: 'workspace/readme.txt',
      name: 'readme.txt'
    })
    expect(museFallback).toEqual({
      ok: true,
      name: 'readme.txt',
      mimeType: 'text/plain',
      kind: 'text',
      text: 'fallback content'
    })

    // Hark markdown and image previews
    const harkDoc = await previewMobileSurfaceFile({
      provider: 'hark',
      accountId: 'acc_hark',
      artifactId: 's3_summary',
      name: 'summary.md'
    })
    expect(harkDoc).toEqual({
      ok: true,
      name: 'summary.md',
      mimeType: 'text/markdown',
      kind: 'markdown',
      text: '# Summary\nDone'
    })

    const harkImg = await previewMobileSurfaceFile({
      provider: 'hark',
      accountId: 'acc_hark',
      artifactId: 'img_key',
      name: 'chart.png'
    })
    expect(harkImg).toEqual({
      ok: true,
      name: 'chart.png',
      mimeType: 'image/png',
      kind: 'image',
      dataBase64: 'iVBORw0KGgo='
    })

    // Oversized image is downgraded cleanly to truncated binary instead of exceeding 2MB
    const harkHuge = await previewMobileSurfaceFile({
      provider: 'hark',
      accountId: 'acc_hark',
      artifactId: 'huge_img',
      name: 'huge.png'
    })
    expect(harkHuge).toEqual({
      ok: true,
      name: 'huge.png',
      mimeType: 'image/png',
      kind: 'binary',
      truncated: true
    })

    // BotArk inline artifact preview
    const botarkCode = await previewMobileSurfaceFile({
      provider: 'botark',
      artifactId: 'code:m1:0'
    })
    expect(botarkCode).toMatchObject({
      ok: true,
      kind: 'text',
      text: 'export const ready = true'
    })

    // Unsafe path / invalid provider rejected with 400
    expect(
      await previewMobileSurfaceFile({
        provider: 'muse',
        accountId: 'acc_muse',
        path: '../../etc/passwd'
      })
    ).toMatchObject({ ok: false, status: 400, code: 'invalid_request' })
  })

  it('executes Hark home card dismiss, refresh, and prompt actions', async () => {
    const mocks = installBridge({
      harkRpc: async (req) => {
        if (req.op === 'call' && req.method === 'POST') {
          return { ok: true, data: { ok: true } }
        }
        return { ok: false, message: 'Unexpected' }
      }
    })
    const sendSpy = vi.spyOn(useBotStore.getState(), 'sendMessage').mockResolvedValue(undefined)

    expect(
      await runMobileHarkCardAction({
        accountId: 'acc_hark',
        cardId: 'card_1',
        kind: 'dismiss'
      })
    ).toEqual({ ok: true, message: 'Card dismissed' })
    expect(mocks.harkRpc).toHaveBeenCalledWith({
      accountId: 'acc_hark',
      op: 'call',
      method: 'POST',
      path: '/home/cards/card_1/dismiss',
      body: { reason: 'rejected' }
    })

    expect(
      await runMobileHarkCardAction({
        accountId: 'acc_hark',
        cardId: 'card_1',
        kind: 'refresh'
      })
    ).toEqual({ ok: true, message: 'Card refreshed' })
    expect(mocks.harkRpc).toHaveBeenCalledWith({
      accountId: 'acc_hark',
      op: 'call',
      method: 'POST',
      path: '/home/cards/card_1/refresh',
      body: {}
    })

    expect(
      await runMobileHarkCardAction({
        accountId: 'acc_hark',
        cardId: 'card_1',
        kind: 'prompt',
        prompt: 'Show hourly weather'
      })
    ).toEqual({ ok: true, message: 'Prompt sent to Hark' })
    expect(sendSpy).toHaveBeenCalledWith('bot_hark', 'Show hourly weather')

    // Missing prompt for kind='prompt' rejected with 400
    expect(
      await runMobileHarkCardAction({
        accountId: 'acc_hark',
        cardId: 'card_1',
        kind: 'prompt',
        prompt: '   '
      })
    ).toMatchObject({ ok: false, status: 400, code: 'invalid_request' })
  })

  it('does not fail Hark home cards when /home/weather fails', async () => {
    installBridge({
      harkRpc: async (req) => {
        if (req.op === 'call' && req.path === '/home/weather') {
          return { ok: false, status: 503, message: 'Weather unavailable' }
        }
        if (req.op === 'call' && req.path === '/home/cards') {
          return {
            ok: true,
            data: {
              cards: [
                {
                  id: 'w_only',
                  kind: 'widget',
                  presentation: {
                    v: 1,
                    header: { title: 'Water' },
                    body: 'export default () => <Text>3 cups</Text>',
                    fallback: { title: 'Water', text: '3 cups' },
                    actions: []
                  }
                }
              ]
            }
          }
        }
        return { ok: true, data: {} }
      }
    })

    const res = await fetchMobileSurfaces('home')
    const harkHome = res.home.find((g) => g.key === 'hark_home')!
    expect(harkHome.status).toBe('ok')
    expect(harkHome.items.map((i) => i.id)).toEqual(['w_only'])
  })

  it('loads Hark panel app state (including data_url + SSRF guard) and runs panel actions', async () => {
    const mocks = installBridge({
      harkRpc: async (req) => {
        if (req.op === 'call' && req.method === 'GET' && req.path === '/panel/water_direct') {
          return { ok: true, data: { outcome: 'saved', data: { cups: 2 } } }
        }
        if (req.op === 'call' && req.method === 'GET' && req.path === '/panel/water_url') {
          return {
            ok: true,
            data: { data_url: 'https://cdn.hark.com/panel-state/water.json', duration_ms: 15 }
          }
        }
        if (req.op === 'call' && req.method === 'GET' && req.path === '/panel/water_ssrf') {
          return {
            ok: true,
            data: { data_url: 'https://169.254.169.254/latest/meta-data' }
          }
        }
        if (req.op === 'fetchPanelData' && req.url === 'https://cdn.hark.com/panel-state/water.json') {
          return { ok: true, data: { cups: 5, goal: 8 } }
        }
        if (req.op === 'call' && req.method === 'POST' && req.path === '/panel/water_url') {
          const body = req.body as { action?: string; input?: unknown }
          if (body.action === 'log') {
            return { ok: true, data: { outcome: 'saved', data: { cups: 6 }, copy: true } }
          }
          if (body.action === 'refuse') {
            return { ok: true, data: { outcome: 'refused', refusal: 'Too many drinks' } }
          }
          return { ok: true, data: { outcome: 'failed', reason: 'unanswered' } }
        }
        return { ok: false, message: `Unexpected: ${JSON.stringify(req)}` }
      }
    })

    expect(
      await runMobileHarkPanelApp({ accountId: 'acc_hark', cardId: 'water_direct' })
    ).toEqual({ ok: true, result: { ok: true, data: { cups: 2 } } })

    expect(
      await runMobileHarkPanelApp({ accountId: 'acc_hark', cardId: 'water_url' })
    ).toEqual({ ok: true, result: { ok: true, data: { cups: 5, goal: 8 } } })
    expect(mocks.harkRpc).toHaveBeenCalledWith({
      accountId: 'acc_hark',
      op: 'fetchPanelData',
      url: 'https://cdn.hark.com/panel-state/water.json'
    })

    // SSRF data_url rejected before fetchPanelData is ever called
    expect(
      await runMobileHarkPanelApp({ accountId: 'acc_hark', cardId: 'water_ssrf' })
    ).toMatchObject({ ok: false, status: 502, code: 'failed' })
    expect(mocks.harkRpc).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: 'fetchPanelData', url: 'https://169.254.169.254/latest/meta-data' })
    )

    // POST action with input + savedCopy
    expect(
      await runMobileHarkPanelApp({
        accountId: 'acc_hark',
        cardId: 'water_url',
        action: 'log',
        input: { amount: 1 }
      })
    ).toEqual({ ok: true, result: { ok: true, data: { cups: 6 }, savedCopy: true } })
    expect(mocks.harkRpc).toHaveBeenCalledWith({
      accountId: 'acc_hark',
      op: 'call',
      method: 'POST',
      path: '/panel/water_url',
      body: { action: 'log', input: { amount: 1 } }
    })

    // Refused and failed outcome mapping
    expect(
      await runMobileHarkPanelApp({ accountId: 'acc_hark', cardId: 'water_url', action: 'refuse' })
    ).toEqual({ ok: true, result: { ok: false, reason: 'refused', message: 'Too many drinks' } })
    expect(
      await runMobileHarkPanelApp({ accountId: 'acc_hark', cardId: 'water_url', action: 'boom' })
    ).toEqual({ ok: true, result: { ok: false, reason: 'unreachable' } })

    // Input & account validation
    expect(await runMobileHarkPanelApp({ accountId: '', cardId: 'water_url' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'invalid_request'
    })
    expect(await runMobileHarkPanelApp({ accountId: 'acc_muse', cardId: 'water_url' })).toMatchObject({
      ok: false,
      status: 404,
      code: 'not_found'
    })
  })

  it('wires markRoomGoalDone, onSurfacesCommand, onExecuteIdeaCardCommand, onSurfaceFilePreviewCommand, and onHarkCardActionCommand through startMobileSyncBridge', async () => {
    installBridge({})
    let onCommand: ((cmd: MobileRelayCommand) => void) | undefined
    let onSurfaces: ((cmd: MobileSurfacesCommand) => Promise<MobileSurfacesResult> | MobileSurfacesResult) | undefined
    let onExecuteIdea:
      | ((cmd: MobileExecuteIdeaCardCommand) => Promise<MobileExecuteIdeaCardResult> | MobileExecuteIdeaCardResult)
      | undefined
    let onFilePreview:
      | ((cmd: MobileSurfaceFilePreviewCommand) => Promise<MobileSurfaceFilePreviewResult> | MobileSurfaceFilePreviewResult)
      | undefined
    let onHarkCardAction:
      | ((cmd: MobileHarkCardActionCommand) => Promise<MobileHarkCardActionResult> | MobileHarkCardActionResult)
      | undefined
    let onHarkPanelApp:
      | ((cmd: MobileHarkPanelAppCommand) => Promise<MobileHarkPanelAppResult> | MobileHarkPanelAppResult)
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
      },
      onSurfaceFilePreviewCommand: (
        cb: (
          cmd: MobileSurfaceFilePreviewCommand
        ) => Promise<MobileSurfaceFilePreviewResult> | MobileSurfaceFilePreviewResult
      ) => {
        onFilePreview = cb
        return () => undefined
      },
      onHarkCardActionCommand: (
        cb: (cmd: MobileHarkCardActionCommand) => Promise<MobileHarkCardActionResult> | MobileHarkCardActionResult
      ) => {
        onHarkCardAction = cb
        return () => undefined
      },
      onHarkPanelAppCommand: (
        cb: (cmd: MobileHarkPanelAppCommand) => Promise<MobileHarkPanelAppResult> | MobileHarkPanelAppResult
      ) => {
        onHarkPanelApp = cb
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

    const sendSpy = vi.spyOn(useBotStore.getState(), 'sendMessage').mockResolvedValue(undefined)
    const dispose = startMobileSyncBridge({ decisionSources: [] })
    try {
      expect(onCommand).toBeDefined()
      expect(onSurfaces).toBeDefined()
      expect(onExecuteIdea).toBeDefined()
      expect(onFilePreview).toBeDefined()
      expect(onHarkCardAction).toBeDefined()
      expect(onHarkPanelApp).toBeDefined()

      onCommand!({ kind: 'markRoomGoalDone', roomId: 'room_goal' })
      const updatedBoard = useRooms.getState().rooms.find((r) => r.id === 'room_goal')?.board
      expect(updatedBoard?.phase).toBe('done')
      expect(updatedBoard?.checkpoint).toBeUndefined()

      const surfaces = await onSurfaces!({ section: 'home' })
      expect(surfaces.ok).toBe(true)

      const executed = await onExecuteIdea!({ accountId: 'acc_muse', ideaCardId: 'idea_1' })
      expect(executed).toEqual({ ok: true, message: 'Suggestion started' })

      const previewed = await onFilePreview!({
        provider: 'muse',
        accountId: 'acc_muse',
        artifactId: 'art_42',
        name: 'dashboard.html'
      })
      expect(previewed).toMatchObject({ ok: true, kind: 'html', html: '<h1>Dashboard</h1>' })

      const acted = await onHarkCardAction!({
        accountId: 'acc_hark',
        cardId: 'hc_widget',
        kind: 'prompt',
        prompt: 'Check weather'
      })
      expect(acted).toEqual({ ok: true, message: 'Prompt sent to Hark' })
      expect(sendSpy).toHaveBeenCalledWith('bot_hark', 'Check weather')
    } finally {
      dispose()
    }
  })

  it('fetches Muse Feed & Muse Spaces and previews muse-space:// via spaces.export_html with cvm.render fallback', async () => {
    installBridge({
      museRpc: async (req) => {
        if (req.method === 'feed.list') {
          return {
            units: [
              {
                id: 'u_1',
                title: 'AI Agent Benchmarks',
                summary: 'New evaluations show multi-agent teams outperform single models.',
                source: 'ArXiv',
                url: 'https://arxiv.org/abs/2601.00001',
                media_handle: 'mh_1',
                reaction: 'like',
                updated_at: AT
              },
              {
                unit_id: 'u_live',
                kicker: 'HARDWARE DEALS',
                title: 'M5 MacBook Air hits record low',
                body_md: 'See full specs at [Apple Store](https://apple.example.com/macbook-air) before Friday.',
                category: 'Apple',
                emoji: '💻',
                stats: [
                  { label: 'Price', value: '$899' },
                  { label: 'Savings', value: '$200' }
                ],
                created_at_ms: AT + 1000
              }
            ]
          }
        }
        if (req.method === 'feed.prompt.get') {
          return { prompt: 'Focus on AI systems and developer tools' }
        }
        if (req.method === 'api.idea-cards.list') {
          return { cards: [{ id: 'idea_f1', title: 'Draft benchmark report' }] }
        }
        if (req.method === 'spaces.list') {
          return {
            spaces: [
              {
                slug: 'launch-dashboard',
                title: 'Launch Dashboard',
                description: 'Interactive KPI tracker',
                updated_at: AT
              }
            ]
          }
        }
        if (req.method === 'spaces.export_html') {
          if ((req.params as { slug?: string })?.slug === 'fallback-space') {
            throw new Error('export unavailable')
          }
          return {
            contentType: 'text/html',
            dataBase64: Buffer.from('<html><body><h1>Launch Space</h1></body></html>', 'utf8').toString('base64')
          }
        }
        if (req.method === 'spaces.cvm.render') {
          return { html: '<html><body><p>CVM Rendered</p></body></html>' }
        }
        return {}
      }
    })

    const feedRes = await fetchMobileSurfaces('feed')
    expect(feedRes.feed?.map((g) => g.key)).toEqual(['muse_feed', 'muse_ideas'])
    const feedGroup = feedRes.feed!.find((g) => g.key === 'muse_feed')!
    expect(feedGroup.status).toBe('ok')
    expect(feedGroup.items).toEqual([
      expect.objectContaining({
        id: 'u_1',
        title: 'AI Agent Benchmarks',
        subtitle: 'ArXiv',
        badge: 'ArXiv',
        body: 'New evaluations show multi-agent teams outperform single models.',
        url: 'https://arxiv.org/abs/2601.00001',
        cardKind: 'feed_unit',
        provider: 'muse',
        actionKind: 'open_url',
        feedMeta: {
          unitId: 'u_1',
          source: 'ArXiv',
          mediaHandle: 'mh_1',
          reaction: 'like',
          prompt: 'Focus on AI systems and developer tools'
        }
      }),
      expect.objectContaining({
        id: 'u_live',
        title: '💻 M5 MacBook Air hits record low',
        subtitle: 'HARDWARE DEALS · Apple · Price: $899 · Savings: $200',
        badge: 'HARDWARE DEALS',
        body: 'See full specs at [Apple Store](https://apple.example.com/macbook-air) before Friday.',
        url: 'https://apple.example.com/macbook-air',
        cardKind: 'feed_unit',
        provider: 'muse',
        actionKind: 'open_url',
        feedMeta: {
          unitId: 'u_live',
          source: 'Apple',
          prompt: 'Focus on AI systems and developer tools'
        }
      })
    ])

    const filesRes = await fetchMobileSurfaces('files')
    const spacesGroup = filesRes.files.find((g) => g.key === 'muse_spaces')!
    expect(spacesGroup.status).toBe('ok')
    expect(spacesGroup.items).toEqual([
      expect.objectContaining({
        id: 'launch-dashboard',
        title: 'Launch Dashboard',
        subtitle: 'Interactive KPI tracker',
        cardKind: 'space',
        provider: 'muse',
        actionKind: 'preview_file',
        fileRef: {
          path: 'muse-space://launch-dashboard',
          name: 'Launch Dashboard.html',
          mimeType: 'text/html'
        }
      })
    ])

    const htmlPreview = await previewMobileSurfaceFile({
      provider: 'muse',
      accountId: 'acc_muse',
      path: 'muse-space://launch-dashboard',
      name: 'Launch Dashboard.html',
      mimeType: 'text/html'
    })
    expect(htmlPreview).toEqual({
      ok: true,
      name: 'Launch Dashboard.html',
      mimeType: 'text/html',
      kind: 'html',
      html: '<html><body><h1>Launch Space</h1></body></html>'
    })

    const fallbackPreview = await previewMobileSurfaceFile({
      provider: 'muse',
      accountId: 'acc_muse',
      path: 'muse-space://fallback-space',
      name: 'Fallback'
    })
    expect(fallbackPreview).toEqual({
      ok: true,
      name: 'Fallback.html',
      mimeType: 'text/html',
      kind: 'html',
      html: '<html><body><p>CVM Rendered</p></body></html>'
    })
  })

  it('collects Grok and Dot unified surfaces and previews their files via downloadAttachment / downloadFile', async () => {
    const grokBot: Bot = {
      ...makeBot('bot_grok', 'grok', 'Grok', 'acc_grok'),
      selectedAgentId: 'agent_g1'
    }
    const dotBot = makeBot('bot_dot', 'dot', 'Dot', 'acc_dot')
    useBotStore.setState((s) => ({
      bots: [...s.bots, grokBot, dotBot],
      accounts: {
        ...s.accounts,
        acc_grok: makeAccount('acc_grok', 'grok', 'online'),
        acc_dot: makeAccount('acc_dot', 'dot', 'online')
      }
    }))

    installBridge({
      grokRpc: async (req) => {
        if (req.op === 'downloadAttachment') {
          return {
            ok: true,
            data: {
              filename: req.name || 'spec.md',
              mimeType: 'text/markdown',
              text: '# Grok Spec\nReady to ship'
            }
          }
        }
        if (req.op === 'call') {
          switch (req.method) {
            case 'ListGrokBotAgentAutomations':
              return {
                ok: true,
                data: {
                  automations: [
                    {
                      automationId: 'auto_1',
                      recordJson: JSON.stringify({
                        id: 'auto_1',
                        name: 'Daily Digest',
                        triggerDescription: 'Every day at 8am',
                        isEnabled: true,
                        prompt: 'Summarize AI news'
                      })
                    }
                  ]
                }
              }
            case 'ListGrokBotAgentRoutines':
              return {
                ok: true,
                data: {
                  routines: [
                    {
                      automationId: 'rout_1',
                      name: 'Nightly Check',
                      scheduleDescription: '0 23 * * *',
                      isEnabled: false
                    }
                  ]
                }
              }
            case 'ListGrokBotAgentFiles':
              return { ok: true, data: { files: [{ name: 'notes.txt', path: '/workspace/notes.txt', sizeBytes: 256 }] } }
            case 'ListGrokBotUserStoreFiles':
              return { ok: true, data: { files: [] } }
            case 'ListGrokBotLibraryDocs':
              return {
                ok: true,
                data: {
                  docs: [{ storeId: 'st_1', relativePath: 'plans/spec.md', title: 'Launch Spec' }]
                }
              }
            case 'ListGrokBotUserBotMemories':
              return { ok: true, data: { memories: [{ factId: 'mem_1', text: 'Prefers concise bullet summaries' }] } }
            case 'ListGrokBotAgentSkills':
              return { ok: true, data: { skills: [{ name: 'deep-research', description: 'Multi-source synthesis' }] } }
            case 'GetGrokBotUserMcpSettings':
              return { ok: true, data: { settings: { github: { enabled: true, url: 'https://mcp.github.example' } } } }
            case 'ListGrokBotEmailThreads':
              return { ok: true, data: { threads: [{ threadId: 'th_1', subject: 'Weekly Report', snippet: 'All green' }] } }
          }
        }
        return { ok: true, data: {} }
      },
      dotRpc: async (req) => {
        if (req.op === 'getGoal') return { ok: true, data: { goal: 'Ship BotArk v2 cleanly' } }
        if (req.op === 'listLibrary') {
          return {
            ok: true,
            data: {
              items: [
                { id: 'page_1', title: 'Roadmap', node_type: 'page' },
                { id: 'file_1', title: 'metrics.csv', node_type: 'file', mime_type: 'text/csv' }
              ]
            }
          }
        }
        if (req.op === 'exportMemory') {
          return { ok: true, data: { markdown: '## Preferences\n- Uses TypeScript and Kotlin' } }
        }
        if (req.op === 'downloadFile') {
          return {
            ok: true,
            data: {
              filename: 'metrics.csv',
              mimeType: 'text/csv',
              dataBase64: Buffer.from('day,users\n1,42', 'utf8').toString('base64')
            }
          }
        }
        return { ok: true, data: {} }
      }
    })

    const res = await fetchMobileSurfaces('all')
    expect(res.home.find((g) => g.key === 'dot_goal')?.items).toEqual([
      expect.objectContaining({
        id: 'dot_goal',
        title: 'Ship BotArk v2 cleanly',
        cardKind: 'goal',
        provider: 'dot'
      })
    ])

    const grokSchedules = res.schedules.find((g) => g.key === 'grok_schedules')!
    expect(grokSchedules.items).toEqual([
      expect.objectContaining({
        id: 'auto_1',
        title: 'Daily Digest',
        status: 'active',
        badge: 'automation',
        provider: 'grok',
        scheduleMeta: { agentId: 'agent_g1', automationId: 'auto_1', isRoutine: false }
      }),
      expect.objectContaining({
        id: 'rout_1',
        title: 'Nightly Check',
        status: 'paused',
        badge: 'routine',
        provider: 'grok',
        scheduleMeta: { agentId: 'agent_g1', automationId: 'rout_1', isRoutine: true }
      })
    ])

    const grokFiles = res.files.find((g) => g.key === 'grok_files')!
    expect(grokFiles.items).toHaveLength(2)
    expect(grokFiles.items[1]).toMatchObject({
      title: 'Launch Spec',
      provider: 'grok',
      actionKind: 'preview_file',
      fileRef: { path: 'grokstore://st_1/plans/spec.md', agentId: 'agent_g1', mimeType: 'text/markdown' }
    })

    const dotFiles = res.files.find((g) => g.key === 'dot_files')!
    expect(dotFiles.items.map((i) => ({ id: i.id, cardKind: i.cardKind }))).toEqual([
      { id: 'page_1', cardKind: 'page' },
      { id: 'file_1', cardKind: 'file' }
    ])

    expect(res.memory.find((g) => g.key === 'grok_memory')?.items[0]).toMatchObject({
      title: 'Prefers concise bullet summaries',
      provider: 'grok',
      cardKind: 'memory'
    })
    expect(res.memory.find((g) => g.key === 'grok_skills')?.items[0]).toMatchObject({
      title: 'deep-research',
      provider: 'grok',
      cardKind: 'skill'
    })
    expect(res.memory.find((g) => g.key === 'grok_connectors')?.items.map((i) => i.badge)).toEqual([
      'MCP',
      'Mailbox'
    ])
    expect(res.memory.find((g) => g.key === 'dot_memory')?.items[0]).toMatchObject({
      provider: 'dot',
      cardKind: 'memory'
    })

    const grokPreview = await previewMobileSurfaceFile({
      provider: 'grok',
      accountId: 'acc_grok',
      path: 'grokstore://st_1/plans/spec.md',
      name: 'Launch Spec.md'
    })
    expect(grokPreview).toEqual({
      ok: true,
      name: 'Launch Spec.md',
      mimeType: 'text/markdown',
      kind: 'markdown',
      text: '# Grok Spec\nReady to ship'
    })

    const dotPreview = await previewMobileSurfaceFile({
      provider: 'dot',
      accountId: 'acc_dot',
      path: 'file_1',
      name: 'metrics.csv',
      mimeType: 'text/csv'
    })
    expect(dotPreview).toEqual({
      ok: true,
      name: 'metrics.csv',
      mimeType: 'text/csv',
      kind: 'text',
      text: 'day,users\n1,42'
    })
  })

  it('executes Muse Feed actions, Grok schedule toggle, and Dot goal set/clear with strict validation', async () => {
    useBotStore.setState((s) => ({
      bots: [
        ...s.bots,
        { ...makeBot('bot_grok', 'grok', 'Grok', 'acc_grok'), selectedAgentId: 'agent_g1' },
        makeBot('bot_dot', 'dot', 'Dot', 'acc_dot')
      ],
      accounts: {
        ...s.accounts,
        acc_grok: makeAccount('acc_grok', 'grok', 'online'),
        acc_dot: makeAccount('acc_dot', 'dot', 'online')
      }
    }))

    const mocks = installBridge({
      museRpc: async () => ({ ok: true }),
      grokRpc: async () => ({ ok: true, data: {} }),
      dotRpc: async () => ({ ok: true, data: {} })
    })

    // Muse feed actions
    expect(await runMobileMuseFeedAction({ accountId: 'acc_muse', kind: 'react', unitId: 'u1', reaction: 'like' })).toEqual({
      ok: true,
      message: 'Reaction saved'
    })
    expect(await runMobileMuseFeedAction({ accountId: 'acc_muse', kind: 'regenerate' })).toEqual({
      ok: true,
      message: 'Feed regeneration started'
    })
    expect(await runMobileMuseFeedAction({ accountId: 'acc_muse', kind: 'update_prompt', prompt: 'AI news' })).toEqual({
      ok: true,
      prompt: 'AI news',
      message: 'Feed prompt updated'
    })
    expect(await runMobileMuseFeedAction({ accountId: 'acc_muse', kind: 'idea_feedback', ideaId: 'i1', feedback: 'helpful' })).toEqual({
      ok: true,
      message: 'Feedback sent'
    })
    expect(mocks.museRpc).toHaveBeenCalledWith({
      accountId: 'acc_muse',
      method: 'feed.unit.reaction',
      params: { unit_id: 'u1', reaction: 'like' }
    })
    expect(mocks.museRpc).toHaveBeenCalledWith({
      accountId: 'acc_muse',
      method: 'feed.prompt.update',
      params: { free_text: 'AI news', prompt: 'AI news' }
    })
    expect(mocks.museRpc).toHaveBeenCalledWith({
      accountId: 'acc_muse',
      method: 'api.ideas.feedback',
      params: { id: 'i1', feedback: 'helpful' }
    })
    expect(await runMobileMuseFeedAction({ accountId: 'acc_muse', kind: 'react' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'invalid_request'
    })

    // Grok schedule toggle (automation & routine)
    expect(
      await runMobileGrokScheduleToggle({
        accountId: 'acc_grok',
        agentId: 'agent_g1',
        automationId: 'auto_1',
        isEnabled: false,
        isRoutine: false
      })
    ).toEqual({ ok: true, isEnabled: false, message: 'Schedule paused' })
    expect(
      await runMobileGrokScheduleToggle({
        accountId: 'acc_grok',
        agentId: 'agent_g1',
        automationId: 'rout_1',
        isEnabled: true,
        isRoutine: true
      })
    ).toEqual({ ok: true, isEnabled: true, message: 'Schedule enabled' })
    expect(mocks.grokRpc).toHaveBeenCalledWith({
      accountId: 'acc_grok',
      op: 'call',
      method: 'SetGrokBotAgentAutomationEnabled',
      params: { agent_id: 'agent_g1', automation_id: 'auto_1', is_enabled: false }
    })
    expect(mocks.grokRpc).toHaveBeenCalledWith({
      accountId: 'acc_grok',
      op: 'call',
      method: 'SetGrokBotAgentRoutineEnabled',
      params: { agent_id: 'agent_g1', automation_id: 'rout_1', is_enabled: true }
    })

    // Dot goal set & clear
    expect(await runMobileDotGoal({ accountId: 'acc_dot', goal: 'Build v2' })).toEqual({
      ok: true,
      goal: 'Build v2',
      message: 'Goal updated'
    })
    expect(await runMobileDotGoal({ accountId: 'acc_dot', goal: '' })).toEqual({
      ok: true,
      goal: '',
      message: 'Goal cleared'
    })
    expect(mocks.dotRpc).toHaveBeenCalledWith({ accountId: 'acc_dot', op: 'setGoal', goal: 'Build v2' })
    expect(mocks.dotRpc).toHaveBeenCalledWith({ accountId: 'acc_dot', op: 'clearGoal' })
  })
})
