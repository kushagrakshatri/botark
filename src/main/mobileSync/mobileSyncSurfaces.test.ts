import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  parsePairingUri,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileHarkCardActionCommand,
  type MobileHarkCardActionResult,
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
  validateExecuteIdeaCardCommandResult,
  validateHarkCardActionCommandResult,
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

    // Validate extended surface item fields (widgetHtml, cardKind, actions, fileRef, preview_file)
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
              id: 'w1',
              title: 'Santa Clara County, CA',
              body: '56°F · Moderate Rain',
              provider: 'hark',
              cardKind: 'widget',
              widgetHtml: '<div>56°F</div>',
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
})
