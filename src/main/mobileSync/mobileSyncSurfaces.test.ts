import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parsePairingUri,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileRelayCommand,
  type MobileSurfacesCommand,
  type MobileSurfacesResponse,
  type MobileSurfacesResult
} from '@shared/mobileSync'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: () => '/tmp', getVersion: () => '1.0.0', getLocale: () => 'en-US' }
}))

import {
  validateExecuteIdeaCardCommandResult,
  validateSurfacesCommandResult
} from './mobileSyncIpc'
import { MobileSyncServer } from './mobileSyncServer'

async function pair(server: MobileSyncServer) {
  if (!server.getState().running) await server.start()
  const { port, pairUri } = server.getState()
  const base = `http://127.0.0.1:${port}`
  const token = parsePairingUri(pairUri!)!.token
  const response = await fetch(`${base}/api/mobile/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairToken: token, deviceName: 'Android Phone' })
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { deviceId: string; deviceToken: string }
  return { base, ...body }
}

function makeSurfacesResponse(): MobileSurfacesResponse {
  return {
    ok: true,
    fetchedAtMs: 1_700_000_000_000,
    home: [
      {
        key: 'hark_home',
        title: 'Hark Home',
        provider: 'hark',
        accountId: 'acc_hark',
        botId: 'bot_hark',
        botName: 'Hark',
        status: 'ok',
        items: [
          {
            id: 'card_1',
            title: 'Review PR #42',
            subtitle: 'Assigned 10m ago',
            provider: 'hark',
            accountId: 'acc_hark',
            botId: 'bot_hark',
            actionKind: 'open_bot'
          }
        ]
      },
      {
        key: 'muse_ideas',
        title: 'Muse Ideas',
        provider: 'muse',
        accountId: 'acc_muse',
        botId: 'bot_muse',
        botName: 'Muse',
        status: 'ok',
        items: [
          {
            id: 'idea_1',
            title: 'Summarize inbox',
            provider: 'muse',
            accountId: 'acc_muse',
            botId: 'bot_muse',
            actionKind: 'execute_idea_card'
          }
        ]
      }
    ],
    schedules: [
      {
        key: 'botark_schedules',
        title: 'BotArk Schedules',
        provider: 'botark',
        status: 'ok',
        items: []
      }
    ],
    files: [
      {
        key: 'hark_files',
        title: 'Hark Library',
        provider: 'hark',
        status: 'not_connected',
        items: []
      }
    ],
    memory: [
      {
        key: 'muse_skills',
        title: 'Muse Skills',
        provider: 'muse',
        status: 'error',
        error: 'Timed out',
        items: []
      }
    ]
  }
}

describe('Mobile Sync: Room goal actions + Unified Agent Surfaces endpoints', () => {
  let server: MobileSyncServer | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  it('requires bearer auth and dispatches markRoomGoalDone and continueRoomGoal', async () => {
    const commands: MobileRelayCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onCommand: (cmd) => commands.push(cmd)
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated requests are rejected.
    expect((await fetch(`${base}/api/mobile/v1/rooms/room_1/goal-done`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/mobile/v1/rooms/room_1/goal-continue`, { method: 'POST' })).status).toBe(401)
    expect(commands).toEqual([])

    // Authenticated requests dispatch the exact relay commands.
    const doneRes = await fetch(`${base}/api/mobile/v1/rooms/room%20alpha/goal-done`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(doneRes.status).toBe(200)
    expect(await doneRes.json()).toEqual({ ok: true })

    const contRes = await fetch(`${base}/api/mobile/v1/rooms/room%20alpha/goal-continue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(contRes.status).toBe(200)
    expect(await contRes.json()).toEqual({ ok: true })

    // Malformed percent-encoding returns 400 instead of 500.
    const badRes = await fetch(`${base}/api/mobile/v1/rooms/%E0%A4%A/goal-done`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(badRes.status).toBe(400)

    expect(commands).toEqual([
      { kind: 'markRoomGoalDone', roomId: 'room alpha' },
      { kind: 'continueRoomGoal', roomId: 'room alpha' }
    ])
  })

  it('requires bearer auth, validates section, and returns normalized groups from GET /api/mobile/v1/surfaces', async () => {
    const received: MobileSurfacesCommand[] = []
    const expected = makeSurfacesResponse()
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onGetSurfaces: async (cmd): Promise<MobileSurfacesResult> => {
        received.push(cmd)
        if (cmd.section === 'home') {
          return { ...expected, schedules: [], files: [], memory: [] }
        }
        return expected
      }
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated request rejected.
    expect((await fetch(`${base}/api/mobile/v1/surfaces`)).status).toBe(401)

    // Invalid section returns 400.
    const badSection = await fetch(`${base}/api/mobile/v1/surfaces?section=unknown`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(badSection.status).toBe(400)
    expect(await badSection.json()).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(received).toEqual([])

    // Default section is 'all'.
    const allRes = await fetch(`${base}/api/mobile/v1/surfaces`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(allRes.status).toBe(200)
    expect(await allRes.json()).toEqual(expected)

    // Specific section forwarded cleanly.
    const homeRes = await fetch(`${base}/api/mobile/v1/surfaces?section=home`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(homeRes.status).toBe(200)
    const homeJson = (await homeRes.json()) as MobileSurfacesResponse
    expect(homeJson.home).toEqual(expected.home)
    expect(homeJson.schedules).toEqual([])
    expect(homeJson.files).toEqual([])
    expect(homeJson.memory).toEqual([])

    expect(received).toEqual([{ section: 'all' }, { section: 'home' }])
  })

  it('returns 503 when GET /api/mobile/v1/surfaces handler is unavailable or times out', async () => {
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      surfacesTimeoutMs: 30,
      onGetSurfaces: () => new Promise(() => undefined)
    })
    const { base, deviceToken } = await pair(server)

    const res = await fetch(`${base}/api/mobile/v1/surfaces?section=schedules`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
  })

  it('requires bearer auth, validates body, and delegates POST /api/mobile/v1/surfaces/idea-cards/execute', async () => {
    const executed: MobileExecuteIdeaCardCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onExecuteIdeaCard: async (cmd): Promise<MobileExecuteIdeaCardResult> => {
        executed.push(cmd)
        if (cmd.ideaCardId === 'missing') {
          return { ok: false, status: 404, code: 'not_found', message: 'Idea card not found' }
        }
        return { ok: true, message: 'Suggestion started' }
      }
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated request rejected.
    expect(
      (
        await fetch(`${base}/api/mobile/v1/surfaces/idea-cards/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'acc_muse', ideaCardId: 'idea_1' })
        })
      ).status
    ).toBe(401)

    // Validation failures return 400.
    for (const badBody of [
      {},
      { accountId: '', ideaCardId: 'idea_1' },
      { accountId: 'acc_muse', ideaCardId: '  ' },
      { accountId: ' acc_muse ', ideaCardId: 'idea_1' }
    ]) {
      const res = await fetch(`${base}/api/mobile/v1/surfaces/idea-cards/execute`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(badBody)
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_request' })
    }
    expect(executed).toEqual([])

    // Valid execution succeeds.
    const okRes = await fetch(`${base}/api/mobile/v1/surfaces/idea-cards/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'acc_muse', ideaCardId: 'idea_1' })
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, message: 'Suggestion started' })

    // Handler error propagates cleanly.
    const errRes = await fetch(`${base}/api/mobile/v1/surfaces/idea-cards/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'acc_muse', ideaCardId: 'missing' })
    })
    expect(errRes.status).toBe(404)
    expect(await errRes.json()).toEqual({ ok: false, code: 'not_found', message: 'Idea card not found' })

    expect(executed).toEqual([
      { accountId: 'acc_muse', ideaCardId: 'idea_1' },
      { accountId: 'acc_muse', ideaCardId: 'missing' }
    ])
  })

  it('validates IPC renderer replies strictly for surfaces and idea-card execution', () => {
    const valid = makeSurfacesResponse()
    expect(validateSurfacesCommandResult(valid)).toEqual(valid)
    expect(validateSurfacesCommandResult({ ok: true, fetchedAtMs: 'bad', home: [], schedules: [], files: [], memory: [] })).toBeNull()
    expect(validateSurfacesCommandResult({ ok: true, fetchedAtMs: 1, home: [{ key: 'k', title: 't', provider: 'bad', status: 'ok', items: [] }], schedules: [], files: [], memory: [] })).toBeNull()
    expect(validateSurfacesCommandResult({ ok: false, status: 503, code: 'unavailable', message: 'offline' })).toEqual({
      ok: false,
      status: 503,
      code: 'unavailable',
      message: 'offline'
    })
    expect(validateSurfacesCommandResult({ ok: false, status: 418, code: 'teapot', message: 'no' })).toBeNull()

    expect(validateExecuteIdeaCardCommandResult({ ok: true, message: 'Started' })).toEqual({
      ok: true,
      message: 'Started'
    })
    expect(validateExecuteIdeaCardCommandResult({ ok: true, message: 123 })).toBeNull()
    expect(validateExecuteIdeaCardCommandResult({ ok: false, status: 502, code: 'failed', message: 'Upstream rejected' })).toEqual({
      ok: false,
      status: 502,
      code: 'failed',
      message: 'Upstream rejected'
    })
    expect(validateExecuteIdeaCardCommandResult({ ok: false, status: 418, code: 'bad', message: 'no' })).toBeNull()
  })
})
