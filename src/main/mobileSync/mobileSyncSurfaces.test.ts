import { afterEach, describe, expect, it, vi } from 'vitest'
import { HARK_PANEL_FRAME_SCRIPT_URL } from '@shared/harkHomeCards'
import {
  MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  parsePairingUri,
  type MobileDotGoalCommand,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileGrokScheduleToggleCommand,
  type MobileHarkCardActionCommand,
  type MobileHarkCardActionResult,
  type MobileHarkPanelAppCommand,
  type MobileHarkPanelAppResult,
  type MobileMuseFeedActionCommand,
  type MobileRelayCommand,
  type MobileSurfaceFilePreviewCommand,
  type MobileSurfaceFilePreviewResult,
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
  clearHarkStyleSheetCache,
  fetchSafePanelDataJson
} from '../hark/harkPanelFetch'
import {
  validateDotGoalCommandResult,
  validateExecuteIdeaCardCommandResult,
  validateGrokScheduleToggleCommandResult,
  validateHarkCardActionCommandResult,
  validateHarkPanelAppCommandResult,
  validateMuseFeedActionCommandResult,
  validateSurfaceFilePreviewCommandResult,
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
    clearHarkStyleSheetCache()
    vi.restoreAllMocks()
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

    // Validate extended surface item fields (weather, panel, widgetHtml, cardKind, actions, fileRef, preview_file)
    const richSurfaces: MobileSurfacesResponse = {
      ...valid,
      home: [
        {
          key: 'hark_home',
          title: 'Hark Home',
          provider: 'hark',
          status: 'ok',
          items: [
            {
              id: 'hark_weather',
              title: 'Santa Clara, CA',
              subtitle: 'Moderate Rain',
              badge: '56°F',
              provider: 'hark',
              cardKind: 'weather',
              weather: {
                location: 'Santa Clara, CA',
                temp: '56°F',
                condition: 'Moderate Rain',
                feelsLike: '54°F',
                sunset: '4:56 PM'
              },
              actionKind: 'open_bot'
            },
            {
              id: 'w1',
              title: 'Water Tracker',
              body: '3 / 8 cups',
              provider: 'hark',
              cardKind: 'widget',
              widgetHtml: '<div>56°F</div>',
              panel: {
                cardId: 'w1',
                renderId: 'w1:1',
                body: 'export default () => <Card />',
                app: true,
                runtimeVersion: 3.1,
                styleSheet: {
                  sha: 'sha_1',
                  url: 'https://assets.hark.com/assets/style.css'
                },
                frameScriptUrl: HARK_PANEL_FRAME_SCRIPT_URL
              },
              refreshable: true,
              actions: [{ id: 'a1', label: 'Details', type: 'prompt', prompt: 'Show details' }],
              actionKind: 'open_bot'
            }
          ]
        }
      ],
      files: [
        {
          key: 'muse_files',
          title: 'Muse Files',
          provider: 'muse',
          status: 'ok',
          items: [
            {
              id: 'artifact:1',
              title: 'deck.html',
              provider: 'muse',
              cardKind: 'artifact',
              actionKind: 'preview_file',
              fileRef: { artifactId: '1', name: 'deck.html', mimeType: 'text/html' }
            }
          ]
        }
      ]
    }
    expect(validateSurfacesCommandResult(richSurfaces)).toEqual(richSurfaces)

    // 220 KB TSX panel body is preserved whole; >1 MB TSX panel body omits panel cleanly
    const largePanelBody = `export default () => <Card>${'w'.repeat(220 * 1024)}</Card>`
    const oversizedPanelBody = `export default () => <Card>${'x'.repeat(1024 * 1024 + 1024)}</Card>`
    const panelSizeResult = validateSurfacesCommandResult({
      ...valid,
      home: [
        {
          key: 'hark_home',
          title: 'Hark Home',
          provider: 'hark',
          status: 'ok',
          items: [
            {
              id: 'w_220k',
              title: 'Water',
              body: '3 / 8 cups',
              provider: 'hark',
              cardKind: 'widget',
              panel: {
                cardId: 'w_220k',
                renderId: 'w_220k:1',
                body: largePanelBody,
                app: true,
                runtimeVersion: 3.1,
                frameScriptUrl: HARK_PANEL_FRAME_SCRIPT_URL
              }
            },
            {
              id: 'w_huge',
              title: 'Huge',
              body: 'Fallback summary',
              provider: 'hark',
              cardKind: 'widget',
              panel: {
                cardId: 'w_huge',
                renderId: 'w_huge:1',
                body: oversizedPanelBody,
                app: true,
                runtimeVersion: 3.1,
                frameScriptUrl: HARK_PANEL_FRAME_SCRIPT_URL
              }
            }
          ]
        }
      ]
    })
    expect(panelSizeResult && panelSizeResult.ok ? panelSizeResult.home[0]!.items[0]!.panel?.body : null).toBe(
      largePanelBody
    )
    expect(panelSizeResult && panelSizeResult.ok ? panelSizeResult.home[0]!.items[1]!.panel : null).toBeUndefined()
    expect(panelSizeResult && panelSizeResult.ok ? panelSizeResult.home[0]!.items[1]!.body : null).toBe(
      'Fallback summary'
    )

    // Validate file-preview and hark-card-action IPC validators
    expect(
      validateSurfaceFilePreviewCommandResult({
        ok: true,
        name: 'notes.md',
        mimeType: 'text/markdown',
        kind: 'markdown',
        text: '# Hello'
      })
    ).toEqual({
      ok: true,
      name: 'notes.md',
      mimeType: 'text/markdown',
      kind: 'markdown',
      text: '# Hello'
    })
    expect(
      validateSurfaceFilePreviewCommandResult({
        ok: true,
        name: 'notes.md',
        mimeType: 'text/plain',
        kind: 'invalid_kind'
      })
    ).toBeNull()
    expect(validateHarkCardActionCommandResult({ ok: true, message: 'Dismissed' })).toEqual({
      ok: true,
      message: 'Dismissed'
    })
    expect(validateHarkCardActionCommandResult({ ok: false, status: 418, code: 'bad', message: 'no' })).toBeNull()
    expect(
      validateHarkPanelAppCommandResult({ ok: true, result: { ok: true, data: { cups: 3 }, savedCopy: true } })
    ).toEqual({ ok: true, result: { ok: true, data: { cups: 3 }, savedCopy: true } })
    expect(
      validateHarkPanelAppCommandResult({ ok: true, result: { ok: false, reason: 'refused', message: 'Nope' } })
    ).toEqual({ ok: true, result: { ok: false, reason: 'refused', message: 'Nope' } })
    expect(validateHarkPanelAppCommandResult({ ok: true, result: { ok: 'invalid' } })).toBeNull()
  })

  it('requires bearer auth, validates provider/paths, and enforces size bounds on GET /api/mobile/v1/surfaces/file-preview', async () => {
    const received: MobileSurfaceFilePreviewCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onSurfaceFilePreview: async (cmd): Promise<MobileSurfaceFilePreviewResult> => {
        received.push(cmd)
        if (cmd.artifactId === 'oversized_text') {
          return {
            ok: true,
            name: 'huge.txt',
            mimeType: 'text/plain',
            kind: 'text',
            text: 'a'.repeat(MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES + 1_024)
          }
        }
        if (cmd.artifactId === 'oversized_img') {
          return {
            ok: true,
            name: 'huge.png',
            mimeType: 'image/png',
            kind: 'image',
            dataBase64: 'B'.repeat(MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS + 100)
          }
        }
        if (cmd.provider === 'hark') {
          return {
            ok: true,
            name: cmd.name || 'report.md',
            mimeType: 'text/markdown',
            kind: 'markdown',
            text: '# Hark Report'
          }
        }
        return {
          ok: true,
          name: cmd.name || 'deck.html',
          mimeType: 'text/html',
          kind: 'html',
          html: '<h1>Muse Deck</h1>'
        }
      }
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated request rejected with 401
    expect(
      (await fetch(`${base}/api/mobile/v1/surfaces/file-preview?provider=muse&accountId=acc_1&artifactId=art_1`)).status
    ).toBe(401)

    // Invalid provider / unsafe paths rejected with 400
    for (const qs of [
      'provider=unknown&accountId=acc_1&path=foo.txt',
      'provider=muse&path=foo.txt',
      'provider=muse&accountId=acc_1&path=../../etc/passwd',
      'provider=muse&accountId=acc_1&path=..%2Fsecret.txt',
      'provider=hark&accountId=acc_1&path=file:///etc/passwd',
      'provider=hark&accountId=acc_1&path=javascript:alert(1)'
    ]) {
      const bad = await fetch(`${base}/api/mobile/v1/surfaces/file-preview?${qs}`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ ok: false, code: 'invalid_request' })
    }
    expect(received).toEqual([])

    // Muse artifact preview succeeds
    const museRes = await fetch(
      `${base}/api/mobile/v1/surfaces/file-preview?provider=muse&accountId=acc_muse&artifactId=art_1&name=deck.html&mimeType=text/html`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(museRes.status).toBe(200)
    expect(await museRes.json()).toEqual({
      ok: true,
      name: 'deck.html',
      mimeType: 'text/html',
      kind: 'html',
      html: '<h1>Muse Deck</h1>'
    })

    // Hark artifact preview succeeds
    const harkRes = await fetch(
      `${base}/api/mobile/v1/surfaces/file-preview?provider=hark&accountId=acc_hark&artifactId=s3_1&name=report.md`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(harkRes.status).toBe(200)
    expect(await harkRes.json()).toEqual({
      ok: true,
      name: 'report.md',
      mimeType: 'text/markdown',
      kind: 'markdown',
      text: '# Hark Report'
    })

    // Size bounds enforced by server even if handler returns oversized payloads
    const hugeTextRes = await fetch(
      `${base}/api/mobile/v1/surfaces/file-preview?provider=muse&accountId=acc_muse&artifactId=oversized_text`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(hugeTextRes.status).toBe(200)
    const hugeTextJson = (await hugeTextRes.json()) as { ok: true; text: string; truncated: boolean }
    expect(hugeTextJson.truncated).toBe(true)
    expect(Buffer.byteLength(hugeTextJson.text, 'utf8')).toBeLessThanOrEqual(
      MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES
    )

    const hugeImgRes = await fetch(
      `${base}/api/mobile/v1/surfaces/file-preview?provider=hark&accountId=acc_hark&artifactId=oversized_img`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(hugeImgRes.status).toBe(200)
    expect(await hugeImgRes.json()).toEqual({
      ok: true,
      name: 'huge.png',
      mimeType: 'image/png',
      kind: 'binary',
      truncated: true
    })
  })

  it('requires bearer auth, validates input, and delegates POST /api/mobile/v1/surfaces/hark-card-action', async () => {
    const actions: MobileHarkCardActionCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onHarkCardAction: async (cmd): Promise<MobileHarkCardActionResult> => {
        actions.push(cmd)
        if (cmd.cardId === 'missing') {
          return { ok: false, status: 404, code: 'not_found', message: 'Card not found' }
        }
        return { ok: true, message: `Handled ${cmd.kind}` }
      }
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated request rejected with 401
    expect(
      (
        await fetch(`${base}/api/mobile/v1/surfaces/hark-card-action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'acc_hark', cardId: 'c1', kind: 'dismiss' })
        })
      ).status
    ).toBe(401)

    // Invalid payloads rejected with 400
    for (const badBody of [
      {},
      { accountId: '', cardId: 'c1', kind: 'dismiss' },
      { accountId: 'acc_hark', cardId: 'c1', kind: 'unknown' },
      { accountId: 'acc_hark', cardId: 'c1', kind: 'prompt' },
      { accountId: 'acc_hark', cardId: 'c1', kind: 'prompt', prompt: '   ' }
    ]) {
      const res = await fetch(`${base}/api/mobile/v1/surfaces/hark-card-action`, {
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
    expect(actions).toEqual([])

    // Dismiss, refresh, and prompt all succeed
    for (const payload of [
      { accountId: 'acc_hark', cardId: 'c1', kind: 'dismiss' },
      { accountId: 'acc_hark', cardId: 'c1', kind: 'refresh' },
      { accountId: 'acc_hark', botId: 'bot_hark', cardId: 'c1', kind: 'prompt', prompt: 'Show forecast' }
    ]) {
      const res = await fetch(`${base}/api/mobile/v1/surfaces/hark-card-action`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, message: `Handled ${payload.kind}` })
    }

    // Handler 404 propagates cleanly
    const notFoundRes = await fetch(`${base}/api/mobile/v1/surfaces/hark-card-action`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'acc_hark', cardId: 'missing', kind: 'dismiss' })
    })
    expect(notFoundRes.status).toBe(404)
    expect(await notFoundRes.json()).toEqual({ ok: false, code: 'not_found', message: 'Card not found' })

    expect(actions).toEqual([
      { accountId: 'acc_hark', cardId: 'c1', kind: 'dismiss' },
      { accountId: 'acc_hark', cardId: 'c1', kind: 'refresh' },
      { accountId: 'acc_hark', botId: 'bot_hark', cardId: 'c1', kind: 'prompt', prompt: 'Show forecast' },
      { accountId: 'acc_hark', cardId: 'missing', kind: 'dismiss' }
    ])
  })

  it('requires bearer auth, validates body, and delegates POST /api/mobile/v1/surfaces/hark-panel-app', async () => {
    const calls: MobileHarkPanelAppCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onHarkPanelApp: async (cmd): Promise<MobileHarkPanelAppResult> => {
        calls.push(cmd)
        if (cmd.cardId === 'missing') {
          return { ok: false, status: 404, code: 'not_found', message: 'Hark account not found' }
        }
        if (cmd.action === undefined) {
          return { ok: true, result: { ok: true, data: { cups: 2 } } }
        }
        return { ok: true, result: { ok: true, data: { cups: 3, input: cmd.input }, savedCopy: true } }
      }
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated rejected with 401
    expect(
      (
        await fetch(`${base}/api/mobile/v1/surfaces/hark-panel-app`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'acc_hark', cardId: 'water_1' })
        })
      ).status
    ).toBe(401)

    // Invalid payloads rejected with 400
    for (const badBody of [
      {},
      { accountId: '', cardId: 'water_1' },
      { accountId: 'acc_hark', cardId: '' },
      { accountId: 'acc_hark', cardId: 'water_1', action: '  ' }
    ]) {
      const res = await fetch(`${base}/api/mobile/v1/surfaces/hark-panel-app`, {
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
    expect(calls).toEqual([])

    // Load panel app state (no action)
    const loadRes = await fetch(`${base}/api/mobile/v1/surfaces/hark-panel-app`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'acc_hark', cardId: 'water_1' })
    })
    expect(loadRes.status).toBe(200)
    expect(await loadRes.json()).toEqual({ ok: true, result: { ok: true, data: { cups: 2 } } })

    // Run panel app action with input
    const actRes = await fetch(`${base}/api/mobile/v1/surfaces/hark-panel-app`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        accountId: 'acc_hark',
        cardId: 'water_1',
        action: 'log',
        input: { oz: 12 }
      })
    })
    expect(actRes.status).toBe(200)
    expect(await actRes.json()).toEqual({
      ok: true,
      result: { ok: true, data: { cups: 3, input: { oz: 12 } }, savedCopy: true }
    })

    // 404 propagates cleanly
    const notFoundRes = await fetch(`${base}/api/mobile/v1/surfaces/hark-panel-app`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'acc_hark', cardId: 'missing' })
    })
    expect(notFoundRes.status).toBe(404)
    expect(await notFoundRes.json()).toEqual({
      ok: false,
      code: 'not_found',
      message: 'Hark account not found'
    })

    expect(calls).toEqual([
      { accountId: 'acc_hark', cardId: 'water_1' },
      { accountId: 'acc_hark', cardId: 'water_1', action: 'log', input: { oz: 12 } },
      { accountId: 'acc_hark', cardId: 'missing' }
    ])
  })

  it('requires bearer auth, enforces Hark host allowlist + relative paths, and caches GET /api/mobile/v1/surfaces/hark-stylesheet', async () => {
    const realFetch = globalThis.fetch
    const upstreamHits = new Map<string, number>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (
        url === 'https://assets.hark.com/assets/widget-v3.css' ||
        url === 'https://app.hark.com/api/widget-styles/v3.css' ||
        url === 'https://api.hark.com/v1/widget-styles/v3.css'
      ) {
        upstreamHits.set(url, (upstreamHits.get(url) ?? 0) + 1)
        return new Response(`.css-from { content: "${url}"; }`, {
          status: 200,
          headers: { 'content-type': 'text/css' }
        })
      }
      return realFetch(input, init)
    })

    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test'
    })
    const { base, deviceToken } = await pair(server)

    // Unauthenticated rejected with 401
    expect(
      (
        await realFetch(
          `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent('https://assets.hark.com/assets/widget-v3.css')}`
        )
      ).status
    ).toBe(401)

    // Disallowed origins / protocol-relative / SSRF targets rejected with 400
    for (const badUrl of [
      '',
      '/',
      '//evil.com/assets/widget-v3.css',
      '//assets.hark.com/assets/widget-v3.css',
      'http://assets.hark.com/assets/widget-v3.css',
      'https://evil.com/assets/widget-v3.css',
      'https://evil.example.com/assets/widget-v3.css',
      'https://assets.hark.com.evil.com/assets/widget-v3.css',
      'https://127.0.0.1/assets/widget-v3.css',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@assets.hark.com/assets/widget-v3.css',
      'https://assets.hark.com/',
      'https://app.hark.com:8443/api/widget-styles/v3.css'
    ]) {
      const res = await realFetch(
        `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent(badUrl)}`,
        { headers: { Authorization: `Bearer ${deviceToken}` } }
      )
      expect(res.status, `expected 400 for ${badUrl}`).toBe(400)
      expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_request' })
    }
    expect(upstreamHits.size).toBe(0)

    // Valid assets.hark.com URL succeeds and is cached in memory
    const targetUrl = 'https://assets.hark.com/assets/widget-v3.css'
    const first = await realFetch(
      `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent(targetUrl)}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ ok: true, text: `.css-from { content: "${targetUrl}"; }` })
    expect(upstreamHits.get(targetUrl)).toBe(1)

    const second = await realFetch(
      `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent(targetUrl)}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual({ ok: true, text: `.css-from { content: "${targetUrl}"; }` })
    expect(upstreamHits.get(targetUrl)).toBe(1)

    // Relative /api/widget-styles/... resolves to https://app.hark.com/... and shares cache with absolute app.hark.com URL
    const relRes = await realFetch(
      `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent('/api/widget-styles/v3.css')}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(relRes.status).toBe(200)
    expect(await relRes.json()).toEqual({
      ok: true,
      text: '.css-from { content: "https://app.hark.com/api/widget-styles/v3.css"; }'
    })
    expect(upstreamHits.get('https://app.hark.com/api/widget-styles/v3.css')).toBe(1)

    const appRes = await realFetch(
      `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent('https://app.hark.com/api/widget-styles/v3.css')}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(appRes.status).toBe(200)
    expect(upstreamHits.get('https://app.hark.com/api/widget-styles/v3.css')).toBe(1)

    // https://api.hark.com/... is also accepted
    const apiRes = await realFetch(
      `${base}/api/mobile/v1/surfaces/hark-stylesheet?url=${encodeURIComponent('https://api.hark.com/v1/widget-styles/v3.css')}`,
      { headers: { Authorization: `Bearer ${deviceToken}` } }
    )
    expect(apiRes.status).toBe(200)
    expect(await apiRes.json()).toEqual({
      ok: true,
      text: '.css-from { content: "https://api.hark.com/v1/widget-styles/v3.css"; }'
    })
    expect(upstreamHits.get('https://api.hark.com/v1/widget-styles/v3.css')).toBe(1)

    fetchSpy.mockRestore()
  })

  it('blocks SSRF/private IPs and oversized payloads in fetchSafePanelDataJson while allowing safe public HTTPS JSON', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]
    const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }]

    await expect(
      fetchSafePanelDataJson('http://cdn.example.com/state.json', { lookupImpl: publicLookup })
    ).rejects.toThrow(/public HTTPS/i)
    await expect(
      fetchSafePanelDataJson('https://127.0.0.1/state.json', { lookupImpl: publicLookup })
    ).rejects.toThrow(/public HTTPS/i)
    await expect(
      fetchSafePanelDataJson('https://169.254.169.254/latest/meta-data', { lookupImpl: publicLookup })
    ).rejects.toThrow(/public HTTPS/i)
    await expect(
      fetchSafePanelDataJson('https://internal.example.com/state.json', { lookupImpl: privateLookup })
    ).rejects.toThrow(/private or loopback/i)

    const okData = await fetchSafePanelDataJson('https://cdn.example.com/state.json', {
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        new Response(JSON.stringify({ items: ['Milk', 'Eggs'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    })
    expect(okData).toEqual({ items: ['Milk', 'Eggs'] })

    await expect(
      fetchSafePanelDataJson('https://cdn.example.com/huge.json', {
        lookupImpl: publicLookup,
        maxBytes: 32,
        fetchImpl: async () =>
          new Response(JSON.stringify({ huge: 'x'.repeat(200) }), { status: 200 })
      })
    ).rejects.toThrow(/exceeds/i)
  })

  it('supports section=feed, muse-space:// and grok/dot providers, and validates new surface action endpoints', async () => {
    const feedActions: MobileMuseFeedActionCommand[] = []
    const grokToggles: MobileGrokScheduleToggleCommand[] = []
    const dotGoals: MobileDotGoalCommand[] = []
    const previewReqs: MobileSurfaceFilePreviewCommand[] = []

    const feedResponse: MobileSurfacesResponse = {
      ok: true,
      fetchedAtMs: 1_700_000_000_000,
      home: [],
      feed: [
        {
          key: 'muse_feed',
          title: 'Muse Feed',
          provider: 'muse',
          accountId: 'acc_muse',
          status: 'ok',
          items: [
            {
              id: 'u_1',
              title: 'Feed Headline',
              provider: 'muse',
              cardKind: 'feed_unit',
              feedMeta: { unitId: 'u_1', source: 'HN', reaction: 'like' }
            }
          ]
        }
      ],
      schedules: [],
      files: [],
      memory: []
    }

    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onGetSurfaces: async (cmd) => (cmd.section === 'feed' ? feedResponse : makeSurfacesResponse()),
      onSurfaceFilePreview: async (cmd) => {
        previewReqs.push(cmd)
        return { ok: true, name: cmd.name || 'space.html', mimeType: 'text/html', kind: 'html', html: '<h1>Space</h1>' }
      },
      onMuseFeedAction: async (cmd) => {
        feedActions.push(cmd)
        return { ok: true, ...(cmd.prompt ? { prompt: cmd.prompt } : {}), message: 'Done' }
      },
      onGrokScheduleToggle: async (cmd) => {
        grokToggles.push(cmd)
        return { ok: true, isEnabled: cmd.isEnabled, message: 'Toggled' }
      },
      onDotGoal: async (cmd) => {
        dotGoals.push(cmd)
        return { ok: true, goal: cmd.goal, message: cmd.goal ? 'Saved' : 'Cleared' }
      }
    })

    const { base, deviceToken } = await pair(server)

    // 1. Unauthenticated requests rejected with 401
    expect((await fetch(`${base}/api/mobile/v1/surfaces/muse-feed-action`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/mobile/v1/surfaces/grok-schedule-toggle`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/mobile/v1/surfaces/dot-goal`, { method: 'POST' })).status).toBe(401)

    // 2. GET /surfaces?section=feed
    const feedRes = await fetch(`${base}/api/mobile/v1/surfaces?section=feed`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(feedRes.status).toBe(200)
    expect(await feedRes.json()).toEqual(feedResponse)
    expect(validateSurfacesCommandResult(feedResponse)).toEqual(feedResponse)

    // 3. GET /surfaces/file-preview accepts muse-space://, grok (grokstore:// + agentId), and dot
    for (const q of [
      'provider=muse&accountId=acc_muse&path=muse-space%3A%2F%2Fmy-space&name=Space.html',
      'provider=grok&accountId=acc_grok&agentId=ag_1&path=grokstore%3A%2F%2Fst_1%2Fdoc.md&name=doc.md',
      'provider=dot&accountId=acc_dot&path=file_123&name=file.txt'
    ]) {
      const r = await fetch(`${base}/api/mobile/v1/surfaces/file-preview?${q}`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      })
      expect(r.status).toBe(200)
    }
    expect(previewReqs[0]?.path).toBe('muse-space://my-space')
    expect(previewReqs[1]).toMatchObject({ provider: 'grok', agentId: 'ag_1', path: 'grokstore://st_1/doc.md' })
    expect(previewReqs[2]).toMatchObject({ provider: 'dot', accountId: 'acc_dot', path: 'file_123' })

    // 4. POST /surfaces/muse-feed-action validation & dispatch
    const badFeed = await fetch(`${base}/api/mobile/v1/surfaces/muse-feed-action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_muse', kind: 'react' })
    })
    expect(badFeed.status).toBe(400)
    expect(await badFeed.json()).toMatchObject({ ok: false, code: 'invalid_request' })

    const okFeed = await fetch(`${base}/api/mobile/v1/surfaces/muse-feed-action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_muse', kind: 'update_prompt', prompt: 'Robotics' })
    })
    expect(okFeed.status).toBe(200)
    expect(await okFeed.json()).toEqual({ ok: true, prompt: 'Robotics', message: 'Done' })
    expect(feedActions).toEqual([{ accountId: 'acc_muse', kind: 'update_prompt', prompt: 'Robotics' }])

    // 5. POST /surfaces/grok-schedule-toggle validation & dispatch
    const badGrok = await fetch(`${base}/api/mobile/v1/surfaces/grok-schedule-toggle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_grok', agentId: 'ag_1', automationId: 'a1', isEnabled: 'yes' })
    })
    expect(badGrok.status).toBe(400)

    const okGrok = await fetch(`${base}/api/mobile/v1/surfaces/grok-schedule-toggle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_grok', agentId: 'ag_1', automationId: 'a1', isEnabled: false, isRoutine: true })
    })
    expect(okGrok.status).toBe(200)
    expect(await okGrok.json()).toEqual({ ok: true, isEnabled: false, message: 'Toggled' })
    expect(grokToggles).toEqual([{ accountId: 'acc_grok', agentId: 'ag_1', automationId: 'a1', isEnabled: false, isRoutine: true }])

    // 6. POST /surfaces/dot-goal validation & dispatch (set and clear)
    const badDot = await fetch(`${base}/api/mobile/v1/surfaces/dot-goal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_dot', goal: 123 })
    })
    expect(badDot.status).toBe(400)

    const setDot = await fetch(`${base}/api/mobile/v1/surfaces/dot-goal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_dot', goal: 'Launch v2' })
    })
    expect(setDot.status).toBe(200)
    expect(await setDot.json()).toEqual({ ok: true, goal: 'Launch v2', message: 'Saved' })

    const clearDot = await fetch(`${base}/api/mobile/v1/surfaces/dot-goal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc_dot', goal: '' })
    })
    expect(clearDot.status).toBe(200)
    expect(await clearDot.json()).toEqual({ ok: true, goal: '', message: 'Cleared' })
    expect(dotGoals).toEqual([
      { accountId: 'acc_dot', goal: 'Launch v2' },
      { accountId: 'acc_dot', goal: '' }
    ])

    // 7. IPC result validators
    expect(validateMuseFeedActionCommandResult({ ok: true, prompt: 'AI' })).toEqual({ ok: true, prompt: 'AI' })
    expect(validateMuseFeedActionCommandResult({ ok: true, prompt: 123 })).toBeNull()
    expect(validateGrokScheduleToggleCommandResult({ ok: true, isEnabled: true })).toEqual({ ok: true, isEnabled: true })
    expect(validateGrokScheduleToggleCommandResult({ ok: true })).toBeNull()
    expect(validateDotGoalCommandResult({ ok: true, goal: '' })).toEqual({ ok: true, goal: '' })
    expect(validateDotGoalCommandResult({ ok: true })).toBeNull()
  })
})
