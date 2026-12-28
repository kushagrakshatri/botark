import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { PlatformAdapter, PlatformId } from '@adapters/types'
import { MuseAdapter } from '@adapters/meta-muse/adapter'
import type { TeamEngineBridge } from '@shared/teamEngine'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import { clearTeamViewRuntimeForTests, setTeamBridgeOverrideForTests } from './teamEngineView'
import { startTeamEngineBridge } from './roomStore'

// Live round 50 (matrix-4): Freeze mid-command. Main sent turn_ended busy:false; the Muse adapter
// emits the activity first (store activity clears -> availability pushed while its turn state is
// still working) and only then marks the turn done. Nothing pushed availability again, so main
// kept Muse "offline or unavailable" for minutes.
describe('team availability follows adapter turn state', () => {
  const museListeners = new Set<(e: unknown) => void>()
  const museListener = (e: unknown) => { for (const l of [...museListeners]) l(e) }
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    vi.stubGlobal('window', {
      electron: {
        muse: {
          onEvent: (cb: (e: unknown) => void) => { museListeners.add(cb); return () => { museListeners.delete(cb) } },
          ensure: vi.fn().mockResolvedValue({ accountId: 'acc_muse', signedIn: true, ready: true, pendingApprovals: 0 }),
          rpc: vi.fn().mockResolvedValue({}),
          openHttps: vi.fn(),
          selectOption: vi.fn()
        }
      }
    })
    const account: BotAccount = { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'online' }
    const bot: Bot = {
      id: 'bot_muse', name: 'Muse', emoji: '🤖', description: '', platformId: 'meta-muse', groupId: 'default',
      accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0
    }
    useBotStore.setState({ bots: [bot], accounts: { acc_muse: account }, activity: {}, typing: {} })
  })

  afterEach(() => {
    for (const c of cleanups.splice(0)) c()
    museListeners.clear()
    setTeamBridgeOverrideForTests(null)
    clearTeamViewRuntimeForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('pushes availability again when a stopped Muse turn settles to done', () => {
    const muse = new MuseAdapter()
    const adapters = new Map<PlatformId, PlatformAdapter>([['meta-muse', muse]])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id: PlatformId) => adapters.get(id))
    vi.spyOn(adapterRegistry, 'list').mockImplementation(() => [...adapters.values()])
    const pushes: string[][] = []
    const bridge = {
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => null,
      sendIntent: async () => null,
      reportAdapterEvent: () => undefined,
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined,
      updateAvailability: (keys: string[]) => { pushes.push(keys) }
    } as unknown as TeamEngineBridge
    setTeamBridgeOverrideForTests(bridge)
    cleanups.push(startAdapterBridge())
    cleanups.push(startTeamEngineBridge())

    const turn = { accountId: 'acc_muse', conversationId: 'team-turn-x', sendId: 'main_send_1', sessionId: 'sess_1' }
    museListener({ type: 'activity', ...turn, activityCode: 'working', busy: true })
    expect(pushes.at(-1)).toContain('acc_muse')
    museListener({ type: 'activity', ...turn, activityCode: 'turn_ended', busy: false })
    expect(muse.getTurnState('acc_muse')).toBe('done')
    expect(pushes.at(-1)).not.toContain('acc_muse')
  })
})

