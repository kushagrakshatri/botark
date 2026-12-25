import { WebSocket } from 'ws'
import { describe, expect, it, vi } from 'vitest'
import {
  diffMobileSnapshots,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  parsePairingUri,
  type MobileDecisionDecideCommand,
  type MobileSyncedDecision,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { MobileSyncServer } from './mobileSyncServer'

const CANARY = 'PhoneSubmittedCanary!789'

function makeSecretSnapshot(): MobileWorkspaceSnapshot {
  const decisions: MobileSyncedDecision[] = [
    {
      id: 'ds-bot-secret:acc_ds:req_fill',
      source: 'ds-bot-secret',
      botId: 'bot_ds',
      accountId: 'acc_ds',
      platformId: 'ds-bot',
      approvalId: 'req_fill',
      title: 'Chief needs NAS_PASSWORD',
      detail: 'Unlock NAS share',
      createdAt: 100,
      status: 'pending',
      options: [
        { id: 'fill', label: 'Save', style: 'primary', decision: 'fill' },
        { id: 'cancel', label: 'Cancel', style: 'danger', decision: 'cancel' }
      ],
      secretInput: {
        requestId: 'req_fill',
        name: 'NAS_PASSWORD',
        kind: 'fill',
        delivery: 'vault',
        botName: 'Chief',
        purpose: 'Unlock NAS share',
        minLength: 4,
        allowsScope: true
      }
    },
    {
      id: 'hermes:acc_h:req_h',
      source: 'hermes',
      botId: 'bot_h',
      accountId: 'acc_h',
      platformId: 'hermes',
      approvalId: 'req_h',
      title: 'Run ls',
      createdAt: 90,
      status: 'pending',
      options: [{ id: 'allow_once', label: 'Allow once', style: 'primary', decision: 'allow_once' }]
    }
  ]
  return {
    version: 1,
    updatedAtMs: 1,
    hostName: 'Desktop',
    selectedBotId: null,
    groups: [],
    bots: [
      { id: 'bot_ds', platformId: 'ds-bot', name: 'Chief', groupId: 'g', activeAccountId: 'acc_ds', lastActivityAt: 1 }
    ],
    accounts: {
      acc_ds: { id: 'acc_ds', platformId: 'ds-bot', displayName: 'DS Bot', handle: 'nas', status: 'attention' }
    },
    messages: {},
    approvals: {},
    decisions
  }
}

async function pair(server: MobileSyncServer, caps: string) {
  if (!server.getState().running) await server.start()
  const { port, pairUri } = server.getState()
  const base = `http://127.0.0.1:${port}`
  const token = parsePairingUri(pairUri!)!.token
  const res = await fetch(`${base}/api/mobile/v1/pair?caps=${caps}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairToken: token, deviceName: 'Phone' })
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    deviceId: string
    deviceToken: string
    snapshot: MobileWorkspaceSnapshot
    capabilities?: string[]
  }
  return { base, ...body }
}

describe('MobileSyncServer secret-input-v1 secure decisions', () => {
  it('serves secretInput metadata only to secret-input-v1 clients across snapshots, patches, and live events', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      await server.start()
      const base = makeSecretSnapshot()
      server.updateSnapshot(base, true, { epoch: 'sec-ep', revision: 1 })

      const legacy = await pair(server, 'orca-platform-v1')
      expect('decisions' in legacy.snapshot).toBe(false)

      const decisionsOnly = await pair(server, 'orca-platform-v1,decisions-v1')
      expect(decisionsOnly.capabilities).toEqual([MOBILE_SYNC_DECISIONS_CAPABILITY])
      const fallbackCard = decisionsOnly.snapshot.decisions?.find((d) => d.id === 'ds-bot-secret:acc_ds:req_fill')!
      expect(fallbackCard.secretInput).toBeUndefined()
      expect(fallbackCard.options.map((o) => o.id)).toEqual(['cancel'])
      expect(fallbackCard.detail).toContain('BotArk')

      const secretCapable = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')
      expect(secretCapable.capabilities).toEqual([MOBILE_SYNC_DECISIONS_CAPABILITY, MOBILE_SYNC_SECRET_INPUT_CAPABILITY])
      const fillCard = secretCapable.snapshot.decisions?.find((d) => d.id === 'ds-bot-secret:acc_ds:req_fill')!
      expect(fillCard.secretInput).toMatchObject({ name: 'NAS_PASSWORD', kind: 'fill', allowsScope: true })
      expect(fillCard.options.map((o) => o.id)).toEqual(['fill', 'cancel'])

      const frames: Record<'decisionsOnly' | 'secretCapable', Array<Record<string, unknown>>> = {
        decisionsOnly: [],
        secretCapable: []
      }
      const openWs = (token: string, caps: string, key: 'decisionsOnly' | 'secretCapable') =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${server.getState().port}/api/mobile/v1/ws?token=${token}&caps=${caps}`)
          sockets.push(ws)
          ws.once('error', reject)
          ws.on('message', (raw) => {
            const env = JSON.parse(String(raw)) as Record<string, unknown>
            frames[key].push(env)
            if (env['type'] === 'snapshot') resolve()
          })
        })
      await Promise.all([
        openWs(decisionsOnly.deviceToken, 'orca-platform-v1,extended-platforms-v1,decisions-v1,snapshot-patch-v1', 'decisionsOnly'),
        openWs(secretCapable.deviceToken, 'orca-platform-v1,extended-platforms-v1,decisions-v1,secret-input-v1,snapshot-patch-v1', 'secretCapable')
      ])

      // Live decisions fan-out strips secretInput only for decisionsOnly.
      server.broadcastLiveEvent({ type: 'decisions', decisions: base.decisions! })
      await vi.waitFor(() => {
        expect(frames.decisionsOnly.some((f) => f['type'] === 'decisions')).toBe(true)
        expect(frames.secretCapable.some((f) => f['type'] === 'decisions')).toBe(true)
      })
      const liveLegacy = (frames.decisionsOnly.find((f) => f['type'] === 'decisions') as { decisions: MobileSyncedDecision[] }).decisions[0]!
      const liveCapable = (frames.secretCapable.find((f) => f['type'] === 'decisions') as { decisions: MobileSyncedDecision[] }).decisions[0]!
      expect(liveLegacy.secretInput).toBeUndefined()
      expect(liveCapable.secretInput?.name).toBe('NAS_PASSWORD')

      // Snapshot patch fan-out strips secretInput only for decisionsOnly.
      const updated: MobileWorkspaceSnapshot = {
        ...base,
        updatedAtMs: 2,
        decisions: [
          {
            ...base.decisions![0]!,
            secretInput: { ...base.decisions![0]!.secretInput!, locked: true }
          }
        ]
      }
      const patch = diffMobileSnapshots(base, updated, 'sec-ep', 1, 2)!
      server.applySnapshotPatch(patch)
      await vi.waitFor(() => {
        expect(frames.decisionsOnly.some((f) => f['type'] === 'snapshot_patch')).toBe(true)
        expect(frames.secretCapable.some((f) => f['type'] === 'snapshot_patch')).toBe(true)
      })
      const patchLegacy = (frames.decisionsOnly.find((f) => f['type'] === 'snapshot_patch') as { patch: { decisions: MobileSyncedDecision[] } }).patch.decisions[0]!
      const patchCapable = (frames.secretCapable.find((f) => f['type'] === 'snapshot_patch') as { patch: { decisions: MobileSyncedDecision[] } }).patch.decisions[0]!
      expect(patchLegacy.secretInput).toBeUndefined()
      expect(patchCapable.secretInput?.locked).toBe(true)
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('forwards write-only secretValue to the desktop dispatch without persisting or echoing it', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => {
        commands.push(cmd)
        return { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' }
      }
    })
    try {
      const base = makeSecretSnapshot()
      server.updateSnapshot(base, true, { epoch: 'sec-ep2', revision: 1 })
      const phone = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')

      const post = (decisionId: string, body: unknown) =>
        fetch(`${phone.base}/api/mobile/v1/decisions/${encodeURIComponent(decisionId)}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${phone.deviceToken}` },
          body: JSON.stringify(body)
        })

      // Non-secret decisions reject secretValue.
      const nonSecret = await post('hermes:acc_h:req_h', { optionId: 'allow_once', secretValue: CANARY })
      expect(nonSecret.status).toBe(400)
      expect(JSON.stringify(await nonSecret.json())).not.toContain(CANARY)

      // Fill without a value is rejected.
      const missing = await post('ds-bot-secret:acc_ds:req_fill', { optionId: 'fill' })
      expect(missing.status).toBe(400)

      // Valid write-only fill dispatches once and resolves.
      const okRes = await post('ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: CANARY,
        secretScope: 'bot',
        clientRequestId: 'phone_req_1'
      })
      expect(okRes.status).toBe(200)
      const okJson = await okRes.json()
      expect(okJson).toMatchObject({ ok: true, decisionId: 'ds-bot-secret:acc_ds:req_fill', optionId: 'fill', status: 'resolved' })
      expect(JSON.stringify(okJson)).not.toContain(CANARY)

      expect(commands).toHaveLength(1)
      expect(commands[0]).toMatchObject({
        decisionId: 'ds-bot-secret:acc_ds:req_fill',
        accountId: 'acc_ds',
        approvalId: 'req_fill',
        optionId: 'fill',
        secretScope: 'bot'
      })
      expect(commands[0]!.secretValue).toBe(CANARY)

      // The server snapshot never carries the value; external settlement removes the card.
      const settled: MobileWorkspaceSnapshot = { ...base, updatedAtMs: 3, decisions: [] }
      server.updateSnapshot(settled, true, { epoch: 'sec-ep2', revision: 2 })
      const snapRes = await fetch(`${phone.base}/api/mobile/v1/snapshot?caps=decisions-v1,secret-input-v1`, {
        headers: { authorization: `Bearer ${phone.deviceToken}` }
      })
      const snapJson = (await snapRes.json()) as { snapshot: MobileWorkspaceSnapshot }
      expect(snapJson.snapshot.decisions).toEqual([])
      expect(JSON.stringify(snapJson)).not.toContain(CANARY)
    } finally {
      await server.stop()
    }
  })
})
