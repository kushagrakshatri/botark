import { WebSocket } from 'ws'
import { describe, expect, it, vi } from 'vitest'
import {
  applyMobileSnapshotPatch,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  parsePairingUri,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { decryptAesGcmCombined } from './mobileSyncCrypto'
import { MobileSyncServer } from './mobileSyncServer'

const LEGACY_CAPS = [
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY
].join(',')

const EXTENDED_CAPS = [
  LEGACY_CAPS,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY
].join(',')

const EXTENDED_PLATFORMS = ['qwen', 'doubao', 'today', 'gemini', 'gemini-web'] as const

function makeSnapshot(): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 1,
    hostName: 'Test',
    selectedBotId: 'bot_qwen',
    groups: [{ id: 'g', name: 'Group', collapsed: false }],
    bots: [
      { id: 'bot_hermes', platformId: 'hermes', name: 'Hermes', groupId: 'g', activeAccountId: 'acc_hermes', lastActivityAt: 1 },
      { id: 'bot_orca', platformId: 'orca', name: 'Orcy', groupId: 'g', activeAccountId: 'acc_orca', lastActivityAt: 1 },
      ...EXTENDED_PLATFORMS.map((platformId) => ({
        id: `bot_${platformId}`,
        platformId,
        name: platformId,
        groupId: 'g',
        activeAccountId: `acc_${platformId}`,
        lastActivityAt: 2
      }))
    ],
    accounts: {
      acc_hermes: { id: 'acc_hermes', platformId: 'hermes', displayName: 'Hermes', handle: 'h', status: 'online' },
      acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'o', status: 'online' },
      ...Object.fromEntries(
        EXTENDED_PLATFORMS.map((platformId) => [
          `acc_${platformId}`,
          { id: `acc_${platformId}`, platformId, displayName: platformId, handle: `@${platformId}`, status: 'online' as const }
        ])
      )
    },
    messages: {
      bot_hermes: [{ id: 'm_h', botId: 'bot_hermes', accountId: 'acc_hermes', role: 'bot', text: 'hi', createdAt: 1 }],
      bot_orca: [{ id: 'm_o', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'orca', createdAt: 1 }],
      ...Object.fromEntries(
        EXTENDED_PLATFORMS.map((platformId) => [
          `bot_${platformId}`,
          [{ id: `m_${platformId}`, botId: `bot_${platformId}`, accountId: `acc_${platformId}`, role: 'bot' as const, text: 'hello', createdAt: 2 }]
        ])
      )
    },
    approvals: {
      acc_hermes: [{ id: 'ap_h', status: 'pending', title: 'Hermes approval' }],
      acc_gemini: [{ id: 'ap_g', status: 'pending', title: 'Gemini approval' }]
    },
    rooms: [
      {
        id: 'room_branch',
        title: 'Branch',
        mode: 'auto',
        goal: 'Ship',
        isFinal: false,
        running: false,
        turnLimit: 8,
        taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
        members: [
          { botId: 'bot_hermes', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'idle' },
          ...EXTENDED_PLATFORMS.map((platformId) => ({
            botId: `bot_${platformId}`,
            name: platformId,
            platformId,
            role: 'member' as const,
            state: 'idle' as const
          }))
        ],
        tasks: [],
        messages: [
          {
            id: 'rm1',
            author: 'User',
            text: 'See attached',
            createdAt: 1,
            references: [{ label: 'spec.md', text: 'Spec body' }]
          }
        ],
        memory: {
          coveredCount: 2,
          foldedCount: 2,
          decisions: ['[Hermes] Ship v1'],
          artifacts: ['spec.md'],
          notes: 'keep it small',
          updatedAtMs: 3
        },
        promptBudget: { preset: 'compact', maxChars: 4_000 },
        branchOrigin: {
          parentRoomId: 'room_parent',
          parentMessageId: 'rm_parent',
          parentRoomTitle: 'Parent Room',
          branchedAt: 100
        },
        updatedAtMs: 1
      }
    ],
    decisions: [
      {
        id: 'hermes:acc_hermes:ap_h',
        source: 'hermes',
        botId: 'bot_hermes',
        accountId: 'acc_hermes',
        platformId: 'hermes',
        approvalId: 'ap_h',
        title: 'Hermes approval',
        createdAt: 1,
        status: 'pending',
        options: [{ id: 'allow_once', label: 'Allow once', style: 'primary', decision: 'allow_once' }]
      },
      {
        id: 'credential:gemini-1',
        source: 'internal',
        sourceName: 'Password Vault',
        callerLabel: 'Gemini Bot',
        botId: 'bot_gemini',
        accountId: 'acc_gemini',
        platformId: 'gemini',
        title: 'Fill password for Gemini',
        createdAt: 2,
        status: 'pending',
        options: [{ id: 'allow_once', label: 'Allow once', style: 'primary' }]
      },
      {
        id: 'credential:hermes-1',
        source: 'internal',
        sourceName: 'Password Vault',
        callerLabel: 'Hermes Bot',
        botId: 'bot_hermes',
        accountId: 'acc_hermes',
        platformId: 'hermes',
        title: 'Fill password for Hermes',
        createdAt: 2,
        status: 'pending',
        options: [{ id: 'allow_once', label: 'Allow once', style: 'primary' }]
      },
      {
        // D1: room-targeted stop_run on a Qwen-coordinated room — internal, no accountId/botId.
        id: 'dispatch:stop_qwen_room',
        source: 'internal',
        sourceName: 'Dispatch MCP',
        callerLabel: 'Claude Desktop',
        roomId: 'room_qwen',
        accountId: '',
        platformId: 'qwen',
        title: 'Allow Claude Desktop to manage Qwen Room?',
        createdAt: 2,
        status: 'pending',
        options: [
          { id: 'allow_once', label: 'Allow once', style: 'primary', decision: 'allow_once' },
          { id: 'deny', label: 'Deny', style: 'danger', decision: 'deny' }
        ]
      },
      {
        id: 'miniapp:req_1',
        source: 'internal',
        sourceName: 'Mini App',
        callerLabel: 'Claude Desktop',
        accountId: '',
        platformId: 'grok',
        title: 'Approve mini app "Word Counter"',
        createdAt: 3,
        status: 'pending',
        options: [
          { id: 'approve', label: 'Approve', style: 'primary', decision: 'approve' },
          { id: 'reject', label: 'Reject', style: 'danger', decision: 'reject' }
        ],
        miniApp: {
          appId: 'word-count',
          name: 'Word Counter',
          description: 'Counts words',
          digest: 'abc123',
          isUpdate: false,
          permissions: ['compute'],
          codePreview: 'function run() {}'
        }
      },
      {
        id: 'peer-sync:ap_1',
        source: 'internal',
        sourceName: 'Peer Sync',
        callerLabel: 'Studio Mac',
        roomId: 'peer_room_1',
        accountId: '',
        platformId: 'grok',
        approvalId: 'ap_1',
        title: 'Send Helper reply to Ops?',
        detail: 'Draft reply',
        createdAt: 4,
        status: 'pending',
        options: [
          { id: 'approve', label: 'Approve', style: 'primary', decision: 'approve' },
          { id: 'deny', label: 'Deny', style: 'danger', decision: 'deny' }
        ]
      }
    ]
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
  const body = await response.json() as {
    deviceId: string
    deviceToken: string
    snapshot: MobileWorkspaceSnapshot
    capabilities?: string[]
  }
  return { base, ...body }
}

function expectNoExtendedPlatforms(snapshot: MobileWorkspaceSnapshot) {
  for (const platformId of EXTENDED_PLATFORMS) {
    expect(snapshot.bots.some((b) => b.platformId === platformId)).toBe(false)
    expect(Object.values(snapshot.accounts).some((a) => a.platformId === platformId)).toBe(false)
    expect(snapshot.messages[`bot_${platformId}`]).toBeUndefined()
    expect(snapshot.approvals[`acc_${platformId}`]).toBeUndefined()
    for (const room of snapshot.rooms ?? []) {
      expect(room.members.some((m) => m.platformId === platformId)).toBe(false)
    }
  }
  const json = JSON.stringify(snapshot)
  for (const platformId of EXTENDED_PLATFORMS) {
    expect(json).not.toContain(`"platformId":"${platformId}"`)
  }
}

function expectNoRoomMemory(snapshot: MobileWorkspaceSnapshot) {
  for (const room of snapshot.rooms ?? []) {
    expect('memory' in room).toBe(false)
    expect('promptBudget' in room).toBe(false)
  }
}

describe('extended-platforms-v1 & room-memory-v1 capability gating', () => {
  it('serves legacy shipped clients byte-safe snapshots without extended platforms, memory, or patches', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep-ext', revision: 1 })

      // Pairing: legacy caps vs extended caps (via query) vs extended caps (via body).
      const legacyPair = await pair(server, LEGACY_CAPS)
      expectNoExtendedPlatforms(legacyPair.snapshot)
      expectNoRoomMemory(legacyPair.snapshot)
      expect(legacyPair.snapshot.bots.map((b) => b.id)).toEqual(['bot_hermes', 'bot_orca'])
      expect(legacyPair.snapshot.selectedBotId).toBeNull()
      expect(legacyPair.snapshot.decisions?.map((d) => d.id)).toEqual([
        'hermes:acc_hermes:ap_h',
        'credential:hermes-1',
        'miniapp:req_1',
        'peer-sync:ap_1'
      ])
      expect(legacyPair.snapshot.rooms?.[0]?.members.map((m) => m.botId)).toEqual([
        'bot_hermes', 'bot_qwen', 'bot_doubao', 'bot_today', 'bot_gemini', 'bot_gemini-web'
      ])
      expect(legacyPair.snapshot.rooms?.[0]?.messages[0]?.references).toEqual([{ label: 'spec.md', text: 'Spec body' }])
      expect(legacyPair.snapshot.rooms?.[0]?.branchOrigin).toEqual({
        parentRoomId: 'room_parent',
        parentMessageId: 'rm_parent',
        parentRoomTitle: 'Parent Room',
        branchedAt: 100
      })

      const extendedPair = await pair(server, EXTENDED_CAPS)
      expect(extendedPair.snapshot.bots.map((b) => b.platformId)).toEqual([
        'hermes', 'orca', ...EXTENDED_PLATFORMS
      ])
      expect(extendedPair.snapshot.selectedBotId).toBe('bot_qwen')
      expect(extendedPair.snapshot.decisions?.map((d) => d.id)).toEqual([
        'hermes:acc_hermes:ap_h',
        'credential:gemini-1',
        'credential:hermes-1',
        'dispatch:stop_qwen_room',
        'miniapp:req_1',
        'peer-sync:ap_1'
      ])
      expect(extendedPair.snapshot.rooms?.[0]?.memory).toEqual({
        coveredCount: 2,
        foldedCount: 2,
        decisions: ['[Hermes] Ship v1'],
        artifacts: ['spec.md'],
        notes: 'keep it small',
        updatedAtMs: 3
      })
      expect(extendedPair.snapshot.rooms?.[0]?.promptBudget).toEqual({ preset: 'compact', maxChars: 4_000 })
      // Client-side capabilities are not echoed as server capabilities.
      expect(extendedPair.capabilities).toEqual(['room-create-v1', 'decisions-v1', 'secret-input-v1'])

      const bodyCapsPair = await pair(server, undefined, EXTENDED_CAPS.split(','))
      expect(bodyCapsPair.snapshot.bots).toHaveLength(7)
      expect(bodyCapsPair.snapshot.rooms?.[0]?.memory).toBeDefined()

      // HTTP snapshot: query caps and X-Botark-Capabilities header both negotiate.
      const httpSnapshot = async (token: string, opts: { caps?: string; header?: string } = {}) => {
        const response = await fetch(
          `${legacyPair.base}/api/mobile/v1/snapshot${opts.caps ? `?caps=${opts.caps}` : ''}`,
          { headers: { Authorization: `Bearer ${token}`, ...(opts.header ? { 'X-Botark-Capabilities': opts.header } : {}) } }
        )
        expect(response.status).toBe(200)
        return (await response.json() as { snapshot: MobileWorkspaceSnapshot }).snapshot
      }
      const legacyHttp = await httpSnapshot(legacyPair.deviceToken, { caps: `${LEGACY_CAPS},${MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY}` })
      expectNoExtendedPlatforms(legacyHttp)
      expectNoRoomMemory(legacyHttp)
      const headerHttp = await httpSnapshot(legacyPair.deviceToken, { header: EXTENDED_CAPS })
      expect(headerHttp.bots).toHaveLength(7)
      expect(headerHttp.rooms?.[0]?.memory).toBeDefined()

      // WebSocket: legacy (even with snapshot-patch-v1) vs extended.
      const connect = async (token: string, caps: string) => {
        const ws = new WebSocket(
          `${legacyPair.base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${token}&caps=${caps}`
        )
        sockets.push(ws)
        const frames: Array<Record<string, any>> = []
        ws.on('message', (raw) => frames.push(JSON.parse(String(raw))))
        await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1))
        return { ws, frames }
      }
      const legacyWs = await connect(legacyPair.deviceToken, `${LEGACY_CAPS},${MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY}`)
      const extendedWs = await connect(extendedPair.deviceToken, EXTENDED_CAPS)
      const helloWs = await connect(extendedPair.deviceToken, LEGACY_CAPS)

      expect(legacyWs.frames[0]!.type).toBe('snapshot')
      expectNoExtendedPlatforms(legacyWs.frames[0]!.snapshot)
      expectNoRoomMemory(legacyWs.frames[0]!.snapshot)
      expect(extendedWs.frames[0]!.snapshot.bots).toHaveLength(7)
      expect(extendedWs.frames[0]!.snapshot.rooms[0].memory).toBeDefined()
      expect(extendedWs.frames[0]!.snapshotRevision).toBe(1)
      expectNoExtendedPlatforms(helloWs.frames[0]!.snapshot)

      // Patch touching a Qwen bot: extended gets snapshot_patch; legacy gets a full filtered snapshot.
      server.applySnapshotPatch({
        epoch: 'ep-ext',
        baseRevision: 1,
        revision: 2,
        updatedAtMs: 2,
        messages: {
          upsert: {
            bot_qwen: [{ id: 'm_qwen', botId: 'bot_qwen', accountId: 'acc_qwen', role: 'bot', text: 'patched', createdAt: 3 }]
          },
          remove: []
        }
      })
      await vi.waitFor(() => {
        expect(legacyWs.frames.length).toBeGreaterThanOrEqual(2)
        expect(extendedWs.frames.length).toBeGreaterThanOrEqual(2)
        expect(helloWs.frames.length).toBeGreaterThanOrEqual(2)
      })
      expect(legacyWs.frames[1]!.type).toBe('snapshot')
      expectNoExtendedPlatforms(legacyWs.frames[1]!.snapshot)
      expect(helloWs.frames[1]!.type).toBe('snapshot')
      expect(extendedWs.frames[1]).toMatchObject({ type: 'snapshot_patch', patch: { revision: 2 } })

      // Live events for extended platforms never reach legacy clients; Hermes typing is the barrier.
      server.broadcastLiveEvent({ type: 'message_delta', botId: 'bot_qwen', accountId: 'acc_qwen', messageId: 'm_qwen', text: 'stream' })
      server.broadcastLiveEvent({ type: 'typing', botId: 'bot_doubao', isTyping: true })
      server.broadcastLiveEvent({ type: 'status', accountId: 'acc_today', status: 'busy' })
      server.broadcastLiveEvent({
        type: 'message',
        botId: 'bot_gemini',
        message: { id: 'm_g2', botId: 'bot_gemini', accountId: 'acc_gemini', role: 'bot', text: 'done', createdAt: 4 }
      })
      server.broadcastLiveEvent({ type: 'approvals', accountId: 'acc_gemini', pending: [] })
      server.broadcastLiveEvent({ type: 'decisions', decisions: makeSnapshot().decisions! })
      server.broadcastLiveEvent({ type: 'typing', botId: 'bot_hermes', isTyping: true })

      const sawHermesBarrier = (frames: Array<Record<string, any>>) =>
        frames.some((f) => f.type === 'typing' && f.botId === 'bot_hermes')
      await vi.waitFor(() => {
        expect(sawHermesBarrier(legacyWs.frames)).toBe(true)
        expect(sawHermesBarrier(extendedWs.frames)).toBe(true)
      })
      expect(legacyWs.frames.slice(2).map((f) => f.type)).toEqual(['decisions', 'typing'])
      const legacyDecisionFrame = legacyWs.frames.find((f) => f.type === 'decisions') as { decisions: Array<{ id: string }> }
      expect(legacyDecisionFrame.decisions.map((d) => d.id)).toEqual([
        'hermes:acc_hermes:ap_h',
        'credential:hermes-1',
        'miniapp:req_1',
        'peer-sync:ap_1'
      ])
      expect(extendedWs.frames.slice(2).map((f) => f.type)).toEqual([
        'message_delta', 'typing', 'status', 'message', 'approvals', 'decisions', 'typing'
      ])
      const extendedDecisionFrame = extendedWs.frames.find((f) => f.type === 'decisions') as {
        decisions: Array<{ id: string; sourceName?: string; callerLabel?: string; miniApp?: { appId: string } }>
      }
      expect(extendedDecisionFrame.decisions.find((d) => d.id === 'miniapp:req_1')).toMatchObject({
        sourceName: 'Mini App',
        callerLabel: 'Claude Desktop',
        miniApp: { appId: 'word-count' }
      })
      expect(extendedDecisionFrame.decisions.find((d) => d.id === 'peer-sync:ap_1')).toMatchObject({
        sourceName: 'Peer Sync',
        callerLabel: 'Studio Mac'
      })

      // WS hello upgrade enables extended platforms, memory, and patches mid-connection.
      const helloCount = helloWs.frames.length
      helloWs.ws.send(JSON.stringify({
        type: 'hello',
        capabilities: [MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY, MOBILE_SYNC_ROOM_MEMORY_CAPABILITY, MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY]
      }))
      await vi.waitFor(() => expect(helloWs.frames.length).toBeGreaterThan(helloCount))
      const upgraded = helloWs.frames.at(-1)!
      expect(upgraded.type).toBe('snapshot')
      expect(upgraded.snapshot.bots).toHaveLength(7)
      expect(upgraded.snapshot.rooms[0].memory).toBeDefined()
      server.applySnapshotPatch({ epoch: 'ep-ext', baseRevision: 2, revision: 3, updatedAtMs: 3, selectedBotId: null })
      await vi.waitFor(() => expect(helloWs.frames.at(-1)?.type).toBe('snapshot_patch'))
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('omits extended platforms and room memory from offline encrypted bundles', () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    server.updateSnapshot(makeSnapshot(), false)
    const bundle = server.createOfflineEncryptedBundle()
    const outer = JSON.parse(bundle.bundleJson) as { payload: string }
    const inner = JSON.parse(decryptAesGcmCombined(outer.payload, bundle.transferKey)) as { snapshot: MobileWorkspaceSnapshot }
    expectNoExtendedPlatforms(inner.snapshot)
    expectNoRoomMemory(inner.snapshot)
    expect(inner.snapshot.bots.map((b) => b.id)).toEqual(['bot_hermes'])
  })

  it('D1: hides internal room:<qwen-room> stop_run decisions from legacy clients in snapshots and live frames', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      const snapshot = makeSnapshot()
      server.updateSnapshot(snapshot, true, { epoch: 'ep-d1', revision: 1 })
      const legacy = await pair(server, LEGACY_CAPS)
      const extended = await pair(server, EXTENDED_CAPS)

      // HTTP snapshot: no internal qwen decision for legacy; mini-app / PeerSync / vault stay visible.
      const legacyHttp = await fetch(`${legacy.base}/api/mobile/v1/snapshot?caps=${LEGACY_CAPS}`, {
        headers: { Authorization: `Bearer ${legacy.deviceToken}` }
      }).then((r) => r.json() as Promise<{ snapshot: MobileWorkspaceSnapshot }>)
      expect(legacyHttp.snapshot.decisions?.map((d) => d.id)).toEqual([
        'hermes:acc_hermes:ap_h',
        'credential:hermes-1',
        'miniapp:req_1',
        'peer-sync:ap_1'
      ])
      expect(JSON.stringify(legacyHttp.snapshot.decisions)).not.toContain('"qwen"')
      expectNoExtendedPlatforms(legacyHttp.snapshot)

      const connect = async (token: string, caps: string) => {
        const ws = new WebSocket(`${legacy.base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${token}&caps=${caps}`)
        sockets.push(ws)
        const frames: Array<Record<string, any>> = []
        ws.on('message', (raw) => frames.push(JSON.parse(String(raw))))
        await vi.waitFor(() => expect(frames.some((f) => f.type === 'snapshot')).toBe(true))
        return frames
      }
      const legacyFrames = await connect(legacy.deviceToken, LEGACY_CAPS)
      const extendedFrames = await connect(extended.deviceToken, EXTENDED_CAPS)

      // Initial WS snapshot.
      const legacyInitial = legacyFrames.find((f) => f.type === 'snapshot')!
      expect(legacyInitial.snapshot.decisions.map((d: { id: string }) => d.id)).not.toContain('dispatch:stop_qwen_room')
      expect(JSON.stringify(legacyInitial)).not.toContain('"platformId":"qwen"')
      const extendedInitial = extendedFrames.find((f) => f.type === 'snapshot')!
      expect(extendedInitial.snapshot.decisions.map((d: { id: string }) => d.id)).toContain('dispatch:stop_qwen_room')

      // Live frame mixing legacy-visible and qwen-only internal decisions.
      server.broadcastLiveEvent({ type: 'decisions', decisions: snapshot.decisions! })
      await vi.waitFor(() => {
        expect(legacyFrames.some((f) => f.type === 'decisions')).toBe(true)
        expect(extendedFrames.some((f) => f.type === 'decisions')).toBe(true)
      })
      const legacyLive = legacyFrames.filter((f) => f.type === 'decisions').at(-1)!
      expect(legacyLive.decisions.map((d: { id: string }) => d.id)).toEqual([
        'hermes:acc_hermes:ap_h',
        'credential:hermes-1',
        'miniapp:req_1',
        'peer-sync:ap_1'
      ])
      expect(JSON.stringify(legacyLive)).not.toContain('"platformId":"qwen"')
      const extendedLive = extendedFrames.filter((f) => f.type === 'decisions').at(-1)!
      expect(extendedLive.decisions.map((d: { id: string }) => d.id)).toContain('dispatch:stop_qwen_room')

      // Live frame with ONLY the qwen stop_run decision clears legacy clients to []
      // (instead of leaving stale cards) while extended clients still receive it.
      const qwenOnly = snapshot.decisions!.filter((d) => d.id === 'dispatch:stop_qwen_room')
      server.broadcastLiveEvent({ type: 'decisions', decisions: qwenOnly })
      await vi.waitFor(() => {
        expect(legacyFrames.filter((f) => f.type === 'decisions')).toHaveLength(2)
        expect(extendedFrames.filter((f) => f.type === 'decisions')).toHaveLength(2)
      })
      expect(legacyFrames.filter((f) => f.type === 'decisions').at(-1)!.decisions).toEqual([])
      expect(extendedFrames.filter((f) => f.type === 'decisions').at(-1)!.decisions.map((d: { id: string }) => d.id))
        .toEqual(['dispatch:stop_qwen_room'])
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })
})

describe('POST /api/mobile/v1/rooms/:roomId/send-conclusion', () => {
  it('requires auth, validates messageId, and relays success and localized-safe error codes', async () => {
    const calls: MobileRoomSendConclusionCommand[] = []
    let nextResult: MobileRoomSendConclusionResult = { ok: true }
    const server = new MobileSyncServer({
      defaultPort: 0,
      onSendConclusion: async (command) => {
        calls.push(command)
        return nextResult
      }
    })
    try {
      const { base, deviceToken } = await pair(server)
      const post = (roomId: string, body: unknown, token?: string) =>
        fetch(`${base}/api/mobile/v1/rooms/${encodeURIComponent(roomId)}/send-conclusion`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: typeof body === 'string' ? body : JSON.stringify(body)
        })

      const unauth = await post('room_branch', { messageId: 'm1' })
      expect(unauth.status).toBe(401)
      expect(calls).toHaveLength(0)

      for (const bad of [{}, { messageId: '' }, { messageId: '   ' }, { messageId: 42 }, { messageId: 'x'.repeat(257) }, 'not-json']) {
        const res = await post('room_branch', bad, deviceToken)
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_request' })
      }
      expect(calls).toHaveLength(0)

      const ok = await post('room_branch', { messageId: 'msg_assistant_1' }, deviceToken)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ ok: true })
      expect(calls.at(-1)).toEqual({ roomId: 'room_branch', messageId: 'msg_assistant_1' })

      // Idempotent retries via clientRequestId or Idempotency-Key never append duplicates.
      const callsBeforeRetry = calls.length
      const retry1 = await post('room_branch', { messageId: 'msg_assistant_2', clientRequestId: 'concl_1' }, deviceToken)
      const retry2 = await post('room_branch', { messageId: 'msg_assistant_2', clientRequestId: 'concl_1' }, deviceToken)
      expect(retry1.status).toBe(200)
      expect(retry2.status).toBe(200)
      expect(calls.length).toBe(callsBeforeRetry + 1)
      const conflict = await post('room_branch', { messageId: 'msg_other', clientRequestId: 'concl_1' }, deviceToken)
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ ok: false, code: 'duplicate_request' })
      expect(calls.length).toBe(callsBeforeRetry + 1)

      const withHeader = (key: string) =>
        fetch(`${base}/api/mobile/v1/rooms/room_branch/send-conclusion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deviceToken}`, 'Idempotency-Key': key },
          body: JSON.stringify({ messageId: 'msg_assistant_3' })
        })
      expect((await withHeader('hdr_key_1')).status).toBe(200)
      expect((await withHeader('hdr_key_1')).status).toBe(200)
      expect(calls.length).toBe(callsBeforeRetry + 2)
      const badKey = await post('room_branch', { messageId: 'm1', clientRequestId: 'bad key!' }, deviceToken)
      expect(badKey.status).toBe(400)
      expect(await badKey.json()).toMatchObject({ ok: false, code: 'invalid_request' })

      const cases: Array<[MobileRoomSendConclusionResult, number, string]> = [
        [{ ok: false, status: 404, code: 'room_not_found', message: 'gone' }, 404, 'room_not_found'],
        [{ ok: false, status: 400, code: 'not_a_branch', message: 'not branch' }, 400, 'not_a_branch'],
        [{ ok: false, status: 409, code: 'parent_missing', message: 'no parent' }, 409, 'parent_missing'],
        [{ ok: false, status: 400, code: 'invalid_message', message: 'bad msg' }, 400, 'invalid_message']
      ]
      for (const [result, status, code] of cases) {
        nextResult = result
        const res = await post('room_branch', { messageId: 'm1' }, deviceToken)
        expect(res.status).toBe(status)
        expect(await res.json()).toMatchObject({ ok: false, code })
      }
    } finally {
      await server.stop()
    }
  })

  it('returns 503 unavailable when the desktop renderer handler is not wired', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    try {
      const { base, deviceToken } = await pair(server)
      const res = await fetch(`${base}/api/mobile/v1/rooms/room_branch/send-conclusion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deviceToken}` },
        body: JSON.stringify({ messageId: 'm1' })
      })
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
    } finally {
      await server.stop()
    }
  })
})

describe('GET /api/mobile/v1/snapshot patch-recovery cursor', () => {
  it('returns the exact snapshotRevision/snapshotEpoch that the next continuous snapshot_patch builds on', async () => {
    let refreshes = 0
    const server = new MobileSyncServer({
      defaultPort: 0,
      refreshSnapshot: async () => { refreshes++ }
    })
    const sockets: WebSocket[] = []
    try {
      const patchCaps = `${MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY},${MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY},${MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY}`
      const { base, deviceToken } = await pair(server, patchCaps)

      // Before any renderer epoch exists, no cursor is emitted.
      const beforeEpoch = await fetch(`${base}/api/mobile/v1/snapshot?caps=${patchCaps}`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.json() as Promise<Record<string, unknown>>)
      expect('snapshotRevision' in beforeEpoch).toBe(false)
      expect('snapshotEpoch' in beforeEpoch).toBe(false)

      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep-recover', revision: 1 })
      server.applySnapshotPatch({
        epoch: 'ep-recover',
        baseRevision: 1,
        revision: 2,
        updatedAtMs: 2,
        messages: {
          upsert: {
            bot_qwen: [{ id: 'm_qwen', botId: 'bot_qwen', accountId: 'acc_qwen', role: 'bot', text: 'v2', createdAt: 2 }]
          },
          remove: []
        }
      })

      // A WS client with the same capabilities sees revision 2 on its snapshot frame.
      const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}&caps=${patchCaps}`)
      sockets.push(ws)
      const frames: Array<Record<string, any>> = []
      ws.on('message', (raw) => frames.push(JSON.parse(String(raw))))
      await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1))
      expect(frames[0]).toMatchObject({ type: 'snapshot', snapshotRevision: 2 })

      // HTTP fallback after a patch gap returns the same revision plus the epoch.
      const recovered = await fetch(`${base}/api/mobile/v1/snapshot?caps=${patchCaps}`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.json() as Promise<{
        ok: boolean
        snapshot: MobileWorkspaceSnapshot
        snapshotRevision?: number
        snapshotEpoch?: string
      }>)
      expect(recovered.ok).toBe(true)
      expect(recovered.snapshotRevision).toBe(2)
      expect(recovered.snapshotEpoch).toBe('ep-recover')
      expect(recovered.snapshotRevision).toBe(frames[0]!.snapshotRevision)
      expect(recovered.snapshot.messages['bot_qwen']?.[0]?.text).toBe('v2')

      // Also negotiable via the X-Botark-Capabilities header.
      const viaHeader = await fetch(`${base}/api/mobile/v1/snapshot`, {
        headers: { Authorization: `Bearer ${deviceToken}`, 'X-Botark-Capabilities': patchCaps }
      }).then((r) => r.json() as Promise<{ snapshotRevision?: number; snapshotEpoch?: string }>)
      expect(viaHeader).toMatchObject({ snapshotRevision: 2, snapshotEpoch: 'ep-recover' })

      // A continuous patch building on baseRevision=2 is accepted (no resync) and
      // applies cleanly on top of the HTTP-recovered snapshot.
      const refreshesBefore = refreshes
      const nextPatch = {
        epoch: 'ep-recover',
        baseRevision: recovered.snapshotRevision!,
        revision: recovered.snapshotRevision! + 1,
        updatedAtMs: 3,
        messages: {
          upsert: {
            bot_qwen: [{ id: 'm_qwen', botId: 'bot_qwen', accountId: 'acc_qwen', role: 'bot' as const, text: 'v3', createdAt: 3 }]
          },
          remove: []
        }
      }
      server.applySnapshotPatch(nextPatch)
      await vi.waitFor(() => expect(frames.some((f) => f.type === 'snapshot_patch')).toBe(true))
      expect(refreshes).toBe(refreshesBefore)
      const wsPatch = frames.find((f) => f.type === 'snapshot_patch')!
      expect(wsPatch.patch).toMatchObject({ epoch: 'ep-recover', baseRevision: 2, revision: 3 })
      const applied = applyMobileSnapshotPatch(recovered.snapshot, nextPatch)
      expect(applied.messages['bot_qwen']?.[0]?.text).toBe('v3')

      // Legacy clients without snapshot-patch-v1 keep a byte-compatible response (no cursor keys).
      const legacy = await fetch(`${base}/api/mobile/v1/snapshot?caps=${LEGACY_CAPS}`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.json() as Promise<Record<string, unknown>>)
      expect(Object.keys(legacy).sort()).toEqual(['capabilities', 'ok', 'snapshot'])
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })
})
