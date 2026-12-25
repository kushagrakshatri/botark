import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  MOBILE_LIVE_RUNS_MAX_ENTRIES,
  MOBILE_PROMPT_TEMPLATES_MAX_COUNT,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_LIVE_RUNS_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES,
  parsePairingUri,
  type MobilePromptTemplate,
  type MobileSyncedLiveRun,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { DEFAULT_DISPATCH_CATEGORY_POLICIES } from '@shared/dispatchMcp'
import { utf8ByteLength } from '@shared/transcriptExport'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: () => '/tmp', getLocale: () => 'en-US' }
}))

import { classifyDispatchToolCategory } from '../mcp/dispatchPolicy'
import { getActiveRunsRegistry, resetDispatchRuntimeForTests } from '../mcp/dispatchRuntimeBridge'
import { registerLiveRunsIpc, resetLiveRunsIpcForTests, stopMobileLiveRun } from '../mcp/liveRunsIpc'
import { decryptAesGcmCombined } from './mobileSyncCrypto'
import { MobileSyncServer } from './mobileSyncServer'
import { MobileSnapshotJsonEncoder } from './snapshotJson'

const LEGACY_P0_CAPS = [
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY
].join(',')

const P1_CAPS = `${LEGACY_P0_CAPS},${MOBILE_SYNC_LIVE_RUNS_CAPABILITY}`
const LEGACY_PLATFORM_ONLY_CAPS = MOBILE_SYNC_LIVE_RUNS_CAPABILITY

const LEGACY_SNAPSHOT_KEYS = [
  'version',
  'updatedAtMs',
  'hostName',
  'selectedBotId',
  'groups',
  'bots',
  'accounts',
  'messages',
  'approvals',
  'rooms',
  'decisions'
]

function makeActiveRuns(): MobileSyncedLiveRun[] {
  return [
    {
      runId: 'bot:bot_hermes',
      kind: 'bot',
      botId: 'bot_hermes',
      botName: 'Hermes',
      platformId: 'hermes',
      phase: 'streaming',
      startedAt: 1_000,
      lastActivityAt: 1_500,
      stuck: false,
      lastSummary: 'Streaming reply'
    },
    {
      runId: 'bot:bot_qwen',
      kind: 'bot',
      botId: 'bot_qwen',
      botName: 'Qwen',
      platformId: 'qwen',
      phase: 'waiting_tool',
      startedAt: 1_100,
      lastActivityAt: 1_200,
      stuck: true,
      lastSummary: 'Waiting on tool'
    },
    {
      runId: 'room:room_1',
      kind: 'room',
      botName: 'Launch Room',
      platformId: 'orca',
      roomId: 'room_1',
      roomTitle: 'Launch Room',
      phase: 'connecting',
      startedAt: 1_200,
      lastActivityAt: 1_300,
      stuck: false,
      lastSummary: 'Connecting'
    }
  ]
}

function makeSnapshot(activeRuns: MobileSyncedLiveRun[] | undefined = makeActiveRuns()): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 1,
    hostName: 'Test',
    selectedBotId: 'bot_hermes',
    groups: [{ id: 'g', name: 'Group', collapsed: false }],
    bots: [
      { id: 'bot_hermes', platformId: 'hermes', name: 'Hermes', groupId: 'g', activeAccountId: 'acc_hermes', lastActivityAt: 1 },
      { id: 'bot_orca', platformId: 'orca', name: 'Orca', groupId: 'g', activeAccountId: 'acc_orca', lastActivityAt: 1 },
      { id: 'bot_qwen', platformId: 'qwen', name: 'Qwen', groupId: 'g', activeAccountId: 'acc_qwen', lastActivityAt: 1 }
    ],
    accounts: {
      acc_hermes: { id: 'acc_hermes', platformId: 'hermes', displayName: 'Hermes', handle: 'h', status: 'busy' },
      acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orca', handle: 'o', status: 'online' },
      acc_qwen: { id: 'acc_qwen', platformId: 'qwen', displayName: 'Qwen', handle: 'q', status: 'online' }
    },
    messages: {},
    approvals: {},
    rooms: [
      {
        id: 'room_1',
        title: 'Launch Room',
        mode: 'auto',
        goal: 'Ship',
        isFinal: false,
        running: true,
        turnLimit: 8,
        taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
        members: [{ botId: 'bot_hermes', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'working' }],
        tasks: [],
        messages: [],
        updatedAtMs: 1
      }
    ],
    decisions: [],
    ...(activeRuns !== undefined ? { activeRuns } : {})
  }
}

async function pair(server: MobileSyncServer, caps?: string, bodyCapabilities?: string[]) {
  if (!server.getState().running) await server.start()
  const { port, pairUri } = server.getState()
  const base = `http://127.0.0.1:${port}`
  const token = parsePairingUri(pairUri!)!.token
  const response = await fetch(`${base}/api/mobile/v1/pair${caps ? `?caps=${caps}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairToken: token, deviceName: 'Phone', ...(bodyCapabilities ? { capabilities: bodyCapabilities } : {}) })
  })
  expect(response.status).toBe(200)
  const rawText = await response.text()
  const body = JSON.parse(rawText) as {
    deviceId: string
    deviceToken: string
    snapshot: MobileWorkspaceSnapshot
    capabilities?: string[]
  }
  return { base, rawText, ...body }
}

async function connectWs(base: string, token: string, caps: string, sockets: WebSocket[]) {
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${token}&caps=${caps}`)
  sockets.push(ws)
  const rawFrames: string[] = []
  ws.on('message', (raw) => rawFrames.push(String(raw)))
  await vi.waitFor(() => expect(rawFrames.length).toBeGreaterThanOrEqual(1))
  return {
    ws,
    rawFrames,
    frames: () => rawFrames.map((raw) => JSON.parse(raw) as Record<string, any>)
  }
}

describe('Mobile Sync P1: live-runs-v1 capability gating', () => {
  let server: MobileSyncServer | undefined
  const sockets: WebSocket[] = []

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate()
    await server?.stop()
    server = undefined
  })

  it('keeps legacy clients (without live-runs-v1) byte-identical: no activeRuns key in snapshots, patches, or bundles', async () => {
    server = new MobileSyncServer({ defaultPort: 0, hostName: 'Test' })
    server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep-p1', revision: 1 })

    // Pair response: exact legacy key set, no activeRuns anywhere in the raw payload.
    const legacyPair = await pair(server, LEGACY_P0_CAPS)
    expect(Object.keys(legacyPair.snapshot)).toEqual(LEGACY_SNAPSHOT_KEYS)
    expect(legacyPair.rawText).not.toContain('activeRuns')
    expect(legacyPair.capabilities).toEqual(['room-create-v1', 'decisions-v1', 'secret-input-v1'])

    // HTTP GET /snapshot: same key set, raw body has no activeRuns.
    const httpRes = await fetch(`${legacyPair.base}/api/mobile/v1/snapshot?caps=${LEGACY_P0_CAPS}`, {
      headers: { Authorization: `Bearer ${legacyPair.deviceToken}` }
    })
    const httpRaw = await httpRes.text()
    expect(Object.keys((JSON.parse(httpRaw) as { snapshot: MobileWorkspaceSnapshot }).snapshot)).toEqual(LEGACY_SNAPSHOT_KEYS)
    expect(httpRaw).not.toContain('activeRuns')

    // WS initial frame is byte-identical to encoding the same snapshot without activeRuns.
    const legacyWs = await connectWs(legacyPair.base, legacyPair.deviceToken, LEGACY_P0_CAPS, sockets)
    const p1Pair = await pair(server, P1_CAPS)
    const p1Ws = await connectWs(p1Pair.base, p1Pair.deviceToken, P1_CAPS, sockets)

    const legacyInitial = legacyWs.frames()[0]!
    expect(legacyInitial.type).toBe('snapshot')
    expect(Object.keys(legacyInitial.snapshot)).toEqual(LEGACY_SNAPSHOT_KEYS)
    const { activeRuns: _dropped, ...withoutRuns } = makeSnapshot()
    const expectedLegacyBytes = new MobileSnapshotJsonEncoder().encodeSnapshotEvent(
      {
        ...withoutRuns,
        hostName: legacyInitial.snapshot.hostName,
        updatedAtMs: legacyInitial.snapshot.updatedAtMs
      },
      1,
      ['room-create-v1', 'decisions-v1', 'secret-input-v1']
    )
    expect(legacyWs.rawFrames[0]).toBe(expectedLegacyBytes)

    // P1 client receives activeRuns on the same server state.
    const p1Initial = p1Ws.frames()[0]!
    expect(p1Initial.snapshot.activeRuns.map((r: MobileSyncedLiveRun) => r.runId)).toEqual([
      'bot:bot_hermes',
      'bot:bot_qwen',
      'room:room_1'
    ])
    expect(p1Pair.snapshot.activeRuns).toHaveLength(3)

    // Patch carrying activeRuns: P1 gets it; legacy patch client gets a frame without activeRuns.
    server.applySnapshotPatch({
      epoch: 'ep-p1',
      baseRevision: 1,
      revision: 2,
      updatedAtMs: 2,
      activeRuns: makeActiveRuns().slice(0, 1)
    })
    await vi.waitFor(() => {
      expect(legacyWs.rawFrames.length).toBeGreaterThanOrEqual(2)
      expect(p1Ws.rawFrames.length).toBeGreaterThanOrEqual(2)
    })
    expect(legacyWs.rawFrames[1]).not.toContain('activeRuns')
    expect(legacyWs.frames()[1]).toMatchObject({ type: 'snapshot_patch', patch: { baseRevision: 1, revision: 2 } })
    expect(p1Ws.frames()[1]).toMatchObject({
      type: 'snapshot_patch',
      patch: { baseRevision: 1, revision: 2, activeRuns: [{ runId: 'bot:bot_hermes' }] }
    })

    // Live snapshot / snapshot_patch events follow the same rule.
    server.broadcastLiveEvent({ type: 'snapshot', snapshot: makeSnapshot() })
    server.broadcastLiveEvent({
      type: 'snapshot_patch',
      patch: { epoch: 'ep-p1', baseRevision: 2, revision: 3, updatedAtMs: 3, activeRuns: [] }
    })
    await vi.waitFor(() => {
      expect(legacyWs.rawFrames.length).toBeGreaterThanOrEqual(4)
      expect(p1Ws.rawFrames.length).toBeGreaterThanOrEqual(4)
    })
    expect(legacyWs.rawFrames[2]).not.toContain('activeRuns')
    expect(legacyWs.rawFrames[3]).not.toContain('activeRuns')
    expect(p1Ws.frames()[2]!.snapshot.activeRuns).toHaveLength(3)
    expect(p1Ws.frames()[3]!.patch.activeRuns).toEqual([])

    // Offline encrypted bundle never includes activeRuns.
    const bundle = server.createOfflineEncryptedBundle()
    const outer = JSON.parse(bundle.bundleJson) as { payload: string }
    const inner = JSON.parse(decryptAesGcmCombined(outer.payload, bundle.transferKey)) as {
      snapshot: MobileWorkspaceSnapshot
    }
    expect('activeRuns' in inner.snapshot).toBe(false)
  })

  it('negotiates live-runs-v1 via pair body, X-Botark-Capabilities header, and WS hello upgrade, capping at 64 runs', async () => {
    server = new MobileSyncServer({ defaultPort: 0 })
    const manyRuns: MobileSyncedLiveRun[] = Array.from({ length: 80 }, (_, i) => ({
      runId: `bot:b${i}`,
      kind: 'bot',
      botId: `b${i}`,
      botName: `Bot ${i}`,
      platformId: 'hermes',
      phase: 'streaming',
      startedAt: i + 1,
      lastActivityAt: i + 1,
      stuck: false,
      lastSummary: 'Streaming reply'
    }))
    server.updateSnapshot(makeSnapshot(manyRuns), true, { epoch: 'ep-cap', revision: 1 })

    const bodyPair = await pair(server, undefined, [MOBILE_SYNC_LIVE_RUNS_CAPABILITY])
    expect(bodyPair.snapshot.activeRuns).toHaveLength(MOBILE_LIVE_RUNS_MAX_ENTRIES)
    expect(bodyPair.snapshot.activeRuns?.at(-1)?.runId).toBe(`bot:b${MOBILE_LIVE_RUNS_MAX_ENTRIES - 1}`)

    const headerRes = await fetch(`${bodyPair.base}/api/mobile/v1/snapshot`, {
      headers: { Authorization: `Bearer ${bodyPair.deviceToken}`, 'X-Botark-Capabilities': MOBILE_SYNC_LIVE_RUNS_CAPABILITY }
    })
    const headerBody = await headerRes.json() as { snapshot: MobileWorkspaceSnapshot }
    expect(headerBody.snapshot.activeRuns).toHaveLength(MOBILE_LIVE_RUNS_MAX_ENTRIES)

    // Oversized patch is also capped at 64.
    server.applySnapshotPatch({ epoch: 'ep-cap', baseRevision: 1, revision: 2, updatedAtMs: 2, activeRuns: manyRuns.slice(0, 70) })
    const afterPatch = await fetch(`${bodyPair.base}/api/mobile/v1/snapshot?caps=${MOBILE_SYNC_LIVE_RUNS_CAPABILITY}`, {
      headers: { Authorization: `Bearer ${bodyPair.deviceToken}` }
    })
    expect(((await afterPatch.json()) as { snapshot: MobileWorkspaceSnapshot }).snapshot.activeRuns).toHaveLength(64)

    // WS client that connects without live-runs-v1 and upgrades via hello gets a full snapshot with activeRuns.
    const ws = await connectWs(bodyPair.base, bodyPair.deviceToken, LEGACY_P0_CAPS, sockets)
    expect('activeRuns' in ws.frames()[0]!.snapshot).toBe(false)
    ws.ws.send(JSON.stringify({ type: 'hello', capabilities: [MOBILE_SYNC_LIVE_RUNS_CAPABILITY] }))
    await vi.waitFor(() => expect(ws.rawFrames.length).toBeGreaterThanOrEqual(2))
    expect(ws.frames()[1]!.snapshot.activeRuns).toHaveLength(64)
  })

  it('omits platformId on activeRuns for platforms a client cannot decode while keeping the run', async () => {
    server = new MobileSyncServer({ defaultPort: 0 })
    server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep-plat', revision: 1 })

    const legacyPlatformPair = await pair(server, LEGACY_PLATFORM_ONLY_CAPS)
    const runs = legacyPlatformPair.snapshot.activeRuns!
    expect(runs.map((r) => r.runId)).toEqual(['bot:bot_hermes', 'bot:bot_qwen', 'room:room_1'])
    expect(runs[0]!.platformId).toBe('hermes')
    expect('platformId' in runs[1]!).toBe(false)
    expect('platformId' in runs[2]!).toBe(false)
    expect(runs[2]!.roomTitle).toBe('Launch Room')
    expect(legacyPlatformPair.rawText).not.toContain('"platformId":"qwen"')
    expect(legacyPlatformPair.rawText).not.toContain('"platformId":"orca"')

    // With orca-platform-v1 but not extended-platforms-v1, only qwen is omitted.
    const orcaOnly = await pair(server, `${MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY},${MOBILE_SYNC_LIVE_RUNS_CAPABILITY}`)
    expect(orcaOnly.snapshot.activeRuns!.map((r) => r.platformId)).toEqual(['hermes', undefined, 'orca'])
  })
})

describe('Mobile Sync P1: POST /api/mobile/v1/live-runs/:runId/stop', () => {
  let server: MobileSyncServer | undefined
  let stopRenderer: ReturnType<typeof vi.fn>
  let stopLocalRun: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetDispatchRuntimeForTests()
    resetLiveRunsIpcForTests()
    stopRenderer = vi.fn(async () => ({ ok: true, stopped: true }))
    stopLocalRun = vi.fn(() => false)
    registerLiveRunsIpc(() => null, {
      stopRenderer: stopRenderer as never,
      stopLocalRun: stopLocalRun as never
    })
  })

  afterEach(async () => {
    await server?.stop()
    server = undefined
    resetLiveRunsIpcForTests()
    resetDispatchRuntimeForTests()
  })

  it('requires Bearer auth and stops active bot/room runs, reports idle as stopped:false and unknown as 404', async () => {
    server = new MobileSyncServer({ defaultPort: 0, onStopLiveRun: (runId) => stopMobileLiveRun(runId) })
    const { base, deviceToken } = await pair(server, P1_CAPS)
    const registry = getActiveRunsRegistry()

    // Unauthenticated requests are rejected before touching the registry.
    const unauth = await fetch(`${base}/api/mobile/v1/live-runs/bot%3Ab1/stop`, { method: 'POST' })
    expect(unauth.status).toBe(401)
    expect(stopRenderer).not.toHaveBeenCalled()

    const stop = (runId: string) =>
      fetch(`${base}/api/mobile/v1/live-runs/${encodeURIComponent(runId)}/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}` }
      })

    // Active bot run -> stopped: true, routed through the renderer stop_run path.
    registry.upsert(
      { runId: 'bot:b1', kind: 'bot', botId: 'b1', botName: 'Hermes', platformId: 'hermes', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 7 }
    )
    const botRes = await stop('bot:b1')
    expect(botRes.status).toBe(200)
    expect(await botRes.json()).toEqual({ ok: true, stopped: true })
    expect(stopRenderer).toHaveBeenCalledWith(expect.objectContaining({ runId: 'bot:b1', kind: 'bot', botId: 'b1' }))
    expect(registry.get('bot:b1')).toBeUndefined()

    // Active room run -> stopped: true.
    registry.upsert(
      { runId: 'room:r1', kind: 'room', botId: 'b1', botName: 'Room', platformId: 'hermes', roomId: 'r1', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 7 }
    )
    const roomRes = await stop('room:r1')
    expect(roomRes.status).toBe(200)
    expect(await roomRes.json()).toEqual({ ok: true, stopped: true })
    expect(stopRenderer).toHaveBeenLastCalledWith(expect.objectContaining({ runId: 'room:r1', kind: 'room', roomId: 'r1' }))

    // Known but idle bot -> 200 stopped: false (never calls cancelGeneration on an idle bot).
    registry.upsert(
      { runId: 'bot:idle', kind: 'bot', botId: 'idle', botName: 'Idle', platformId: 'hermes', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 7 }
    )
    stopRenderer.mockResolvedValueOnce({ ok: true, stopped: false })
    const idleRes = await stop('bot:idle')
    expect(idleRes.status).toBe(200)
    expect(await idleRes.json()).toEqual({ ok: true, stopped: false })
    expect(registry.get('bot:idle')).toBeUndefined()

    // Unknown and malformed ids -> 404 run_not_found.
    for (const unknown of ['bot:missing', '   ', 'x'.repeat(200)]) {
      const res = await stop(unknown)
      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ ok: false, code: 'run_not_found' })
    }

    // Main-owned delegated run -> stopLocalRun.
    registry.upsert(
      { runId: 'dispatch:t1', kind: 'bot', botId: 'a1', botName: 'Delegated', platformId: 'grok', phase: 'connecting' },
      { source: 'main' }
    )
    stopLocalRun.mockImplementationOnce((id: string) => registry.end(id))
    const mainRes = await stop('dispatch:t1')
    expect(mainRes.status).toBe(200)
    expect(await mainRes.json()).toEqual({ ok: true, stopped: true })
    expect(stopLocalRun).toHaveBeenCalledWith('dispatch:t1')

    // Renderer unavailable -> 503 unavailable.
    registry.upsert(
      { runId: 'bot:off', kind: 'bot', botId: 'off', botName: 'Off', platformId: 'hermes', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 7 }
    )
    stopRenderer.mockResolvedValueOnce({ ok: false, stopped: false, message: 'Desktop renderer is unavailable' })
    const offRes = await stop('bot:off')
    expect(offRes.status).toBe(503)
    expect(await offRes.json()).toMatchObject({ ok: false, code: 'unavailable' })
  })

  it('does not weaken external MCP stop_run policy or scoping', () => {
    // External MCP callers still hit the `manage` category, which defaults to deny.
    expect(classifyDispatchToolCategory('stop_run')).toBe('manage')
    expect(DEFAULT_DISPATCH_CATEGORY_POLICIES.manage).toBe('deny')
  })

  it('returns 503 when no stop handler is wired', async () => {
    server = new MobileSyncServer({ defaultPort: 0 })
    const { base, deviceToken } = await pair(server, P1_CAPS)
    const res = await fetch(`${base}/api/mobile/v1/live-runs/bot%3Ab1/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
  })
})

describe('Mobile Sync P1: GET /api/mobile/v1/prompt-templates', () => {
  let server: MobileSyncServer | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  it('requires auth and returns whitelisted templates with parsed variables and caps', async () => {
    const templates: MobilePromptTemplate[] = Array.from({ length: MOBILE_PROMPT_TEMPLATES_MAX_COUNT + 10 }, (_, i) => ({
      id: `tpl_${i}`,
      title: `Template ${i}`,
      ...(i === 0 ? { description: 'Desc', trigger: 'rev', category: 'Dev' } : {}),
      body: i === 0 ? 'Review {{repo}} {{cursor}} {{clipboard}} {{date}} {{bot}} {{branch}}' : `Body ${i}`,
      variables: ['wrong-should-be-recomputed'],
      updatedAt: 1_000 + i
    }))
    server = new MobileSyncServer({ defaultPort: 0, listPromptTemplates: () => templates })
    const { base, deviceToken } = await pair(server)

    const unauth = await fetch(`${base}/api/mobile/v1/prompt-templates`)
    expect(unauth.status).toBe(401)

    const res = await fetch(`${base}/api/mobile/v1/prompt-templates`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: true; templates: MobilePromptTemplate[] }
    expect(body.ok).toBe(true)
    expect(body.templates).toHaveLength(MOBILE_PROMPT_TEMPLATES_MAX_COUNT)
    expect(body.templates[0]).toEqual({
      id: 'tpl_0',
      title: 'Template 0',
      description: 'Desc',
      trigger: 'rev',
      category: 'Dev',
      body: 'Review {{repo}} {{cursor}} {{clipboard}} {{date}} {{bot}} {{branch}}',
      variables: ['repo', 'branch'],
      updatedAt: 1_000
    })
  })

  it('returns an empty list when the store is unavailable, empty, or throws', async () => {
    for (const listPromptTemplates of [
      undefined,
      () => [],
      () => { throw new Error('userData unavailable') },
      () => 'corrupt' as unknown as MobilePromptTemplate[]
    ]) {
      server = new MobileSyncServer({ defaultPort: 0, ...(listPromptTemplates ? { listPromptTemplates } : {}) })
      const { base, deviceToken } = await pair(server)
      const res = await fetch(`${base}/api/mobile/v1/prompt-templates`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, templates: [] })
      await server.stop()
      server = undefined
    }
  })
})

describe('Mobile Sync P1: transcript export endpoints', () => {
  let server: MobileSyncServer | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  function makeExportServer(onExportTranscript: (command: MobileTranscriptExportCommand) => Promise<MobileTranscriptExportResult>) {
    const spy = vi.fn(onExportTranscript)
    const instance = new MobileSyncServer({ defaultPort: 0, onExportTranscript: spy })
    instance.updateSnapshot(makeSnapshot(), false, { epoch: 'ep-exp', revision: 1 })
    server = instance
    return { instance, spy }
  }

  it('requires auth, defaults to md, validates format, and 404s stripped-platform bots before dispatch', async () => {
    const { instance, spy } = makeExportServer(async (command) => {
      if (command.target.kind === 'bot' && command.target.botId === 'bot_hermes') {
        return { ok: true, format: command.format, filename: '../Hermes (Hermes)', mimeType: 'text/plain', content: '# Hermes', truncated: false }
      }
      return { ok: false, status: 404, code: 'not_found', message: 'Not found' }
    })
    const { base, deviceToken } = await pair(instance, LEGACY_P0_CAPS)
    const get = (path: string, token?: string, caps?: string) =>
      fetch(`${base}${path}`, {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(caps ? { 'X-Botark-Capabilities': caps } : {})
        }
      })

    expect((await get('/api/mobile/v1/bots/bot_hermes/export')).status).toBe(401)
    expect((await get('/api/mobile/v1/rooms/room_1/export')).status).toBe(401)

    const invalid = await get('/api/mobile/v1/bots/bot_hermes/export?format=html', deviceToken)
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(spy).not.toHaveBeenCalled()

    // Default format=md, sanitized filename, format-derived MIME type.
    const md = await get('/api/mobile/v1/bots/bot_hermes/export', deviceToken)
    expect(md.status).toBe(200)
    expect(await md.json()).toEqual({
      ok: true,
      format: 'md',
      filename: 'Hermes-Hermes.md',
      mimeType: 'text/markdown;charset=utf-8',
      content: '# Hermes',
      truncated: false
    })
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ target: { kind: 'bot', botId: 'bot_hermes' }, format: 'md' }))

    // Unknown bot / room -> 404 propagated from the desktop handler.
    expect((await get('/api/mobile/v1/bots/nope/export?format=json', deviceToken)).status).toBe(404)
    expect((await get('/api/mobile/v1/rooms/nope/export', deviceToken)).status).toBe(404)

    // Stripped platform (qwen without extended-platforms-v1) -> 404 without calling the handler.
    spy.mockClear()
    const stripped = await get('/api/mobile/v1/bots/bot_qwen/export', deviceToken)
    expect(stripped.status).toBe(404)
    expect(await stripped.json()).toMatchObject({ ok: false, code: 'not_found' })
    expect(spy).not.toHaveBeenCalled()

    // With extended-platforms-v1, the request is dispatched with all platforms allowed.
    await get('/api/mobile/v1/bots/bot_qwen/export?format=json', deviceToken, P1_CAPS)
    expect(spy).toHaveBeenCalledTimes(1)
    const cmd = spy.mock.calls[0]![0] as MobileTranscriptExportCommand
    expect(cmd.format).toBe('json')
    expect(cmd.allowedPlatforms).toEqual(expect.arrayContaining(['qwen', 'orca', 'hermes']))
  })

  it('enforces the 2 MiB UTF-8 cap surrogate-safely with truncated: true', async () => {
    // 699050 * 3 = 2097150 bytes: a 4-byte emoji straddling the 2 MiB boundary must be dropped whole.
    const straddling = `${'中'.repeat(699_050)}🚀tail`
    // 699049 * 3 = 2097147 bytes: the 4-byte emoji fits (2097151) plus one ASCII byte = exactly 2 MiB.
    const exactFit = `${'中'.repeat(699_049)}🚀tail`
    let payload = straddling
    const { instance } = makeExportServer(async (command) => ({
      ok: true,
      format: command.format,
      filename: 'Room',
      mimeType: 'application/json;charset=utf-8',
      content: payload,
      truncated: false
    }))
    const { base, deviceToken } = await pair(instance, P1_CAPS)
    const fetchExport = async () => {
      const res = await fetch(`${base}/api/mobile/v1/rooms/room_1/export?format=json`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      })
      expect(res.status).toBe(200)
      return res.json() as Promise<{ format: string; mimeType: string; content: string; truncated: boolean; filename: string }>
    }

    const dropped = await fetchExport()
    expect(dropped.format).toBe('json')
    expect(dropped.mimeType).toBe('application/json;charset=utf-8')
    expect(dropped.filename).toBe('Room.json')
    expect(dropped.truncated).toBe(true)
    expect(utf8ByteLength(dropped.content)).toBe(2_097_150)
    expect(dropped.content.endsWith('中')).toBe(true)
    expect(dropped.content).not.toContain('\uFFFD')
    expect(dropped.content).not.toContain('🚀')

    payload = exactFit
    const kept = await fetchExport()
    expect(kept.truncated).toBe(true)
    expect(utf8ByteLength(kept.content)).toBe(MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES)
    expect(kept.content.endsWith('🚀t')).toBe(true)
    expect(kept.content).not.toContain('\uFFFD')
  })

  it('returns 503 when no export handler is wired', async () => {
    server = new MobileSyncServer({ defaultPort: 0 })
    const { base, deviceToken } = await pair(server)
    const res = await fetch(`${base}/api/mobile/v1/bots/bot_1/export`, {
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
  })
})
