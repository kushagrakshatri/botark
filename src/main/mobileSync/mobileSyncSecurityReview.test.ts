import { describe, expect, it } from 'vitest'
import {
  parsePairingUri,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileSyncedDecision,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import { MobileSyncServer } from './mobileSyncServer'

const SECRET_A = 'PhoneA-Secret!1234'
const SECRET_B = 'PhoneB-Different!5678'

function makeSnapshot(): MobileWorkspaceSnapshot {
  const decisions: MobileSyncedDecision[] = [
    {
      id: 'ds-bot-secret:acc_ds:req_fill',
      source: 'ds-bot-secret',
      botId: 'bot_ds',
      accountId: 'acc_ds',
      platformId: 'ds-bot',
      approvalId: 'req_fill',
      title: 'Chief needs NAS_PASSWORD',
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
        minLength: 4,
        allowsScope: true
      }
    },
    {
      id: 'ds-bot-secret:acc_ds:req_allow',
      source: 'ds-bot-secret',
      botId: 'bot_ds',
      accountId: 'acc_ds',
      platformId: 'ds-bot',
      approvalId: 'req_allow',
      title: 'Let Chief use SAVED_KEY?',
      createdAt: 110,
      status: 'pending',
      options: [
        { id: 'allow', label: 'Allow', style: 'primary', decision: 'allow' },
        { id: 'replace', label: 'Replace value', style: 'default', decision: 'replace' },
        { id: 'cancel', label: 'Cancel', style: 'danger', decision: 'cancel' }
      ],
      secretInput: {
        requestId: 'req_allow',
        name: 'SAVED_KEY',
        kind: 'allow',
        delivery: 'vault',
        botName: 'Chief',
        minLength: 4,
        allowsScope: false
      }
    },
    {
      id: 'ds-bot-secret:acc_ds:req_ref',
      source: 'ds-bot-secret',
      botId: 'bot_ds',
      accountId: 'acc_ds',
      platformId: 'ds-bot',
      approvalId: 'req_ref',
      title: 'Chief needs ONE_TIME',
      createdAt: 120,
      status: 'pending',
      options: [
        { id: 'fill', label: 'Provide once', style: 'primary', decision: 'fill' },
        { id: 'cancel', label: 'Cancel', style: 'danger', decision: 'cancel' }
      ],
      secretInput: {
        requestId: 'req_ref',
        name: 'ONE_TIME',
        kind: 'fill',
        delivery: 'ref',
        botName: 'Chief',
        minLength: 4,
        allowsScope: false
      }
    }
  ]
  return {
    version: 1,
    updatedAtMs: 1,
    hostName: 'Desktop',
    selectedBotId: null,
    groups: [],
    bots: [],
    accounts: {},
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
  const body = (await res.json()) as { deviceId: string; deviceToken: string }
  return { base, ...body }
}

function postDecide(
  base: string,
  token: string,
  decisionId: string,
  body: unknown
): Promise<Response> {
  return fetch(`${base}/api/mobile/v1/decisions/${encodeURIComponent(decisionId)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  })
}

describe('MobileSyncServer security review regressions (findings 1 & 2)', () => {
  it('rejects decide calls from devices that never negotiated decisions-v1', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => {
        commands.push(cmd)
        return { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' }
      }
    })
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep', revision: 1 })
      const legacy = await pair(server, 'orca-platform-v1')
      const res = await postDecide(legacy.base, legacy.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A
      })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
      expect(commands).toHaveLength(0)
    } finally {
      await server.stop()
    }
  })

  it('rejects secretValue / fill submissions from decisions-v1 devices without secret-input-v1', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => {
        commands.push(cmd)
        return { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' }
      }
    })
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep', revision: 1 })
      const legacyDecisions = await pair(server, 'orca-platform-v1,decisions-v1')
      const res = await postDecide(legacyDecisions.base, legacyDecisions.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A
      })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
      expect(commands).toHaveLength(0)

      // Cancel remains safe for decisions-v1 devices without secret-input-v1.
      const cancel = await postDecide(legacyDecisions.base, legacyDecisions.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'cancel'
      })
      expect(cancel.status).toBe(200)
      expect(commands).toHaveLength(1)
      expect(commands[0]!.optionId).toBe('cancel')
      expect(commands[0]!.secretValue).toBeUndefined()
    } finally {
      await server.stop()
    }
  })

  it('binds secretValue strictly to fill and rejects cancel/allow confusion and disallowed scope widening', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => {
        commands.push(cmd)
        return { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' }
      }
    })
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep', revision: 1 })
      const phone = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')

      const cancelWithSecret = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'cancel',
        secretValue: SECRET_A
      })
      expect(cancelWithSecret.status).toBe(400)

      const allowWithSecret = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_allow', {
        optionId: 'allow',
        secretValue: SECRET_A,
        secretScope: 'all'
      })
      expect(allowWithSecret.status).toBe(400)

      const fillOnAllow = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_allow', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'all'
      })
      expect(fillOnAllow.status).toBe(400)

      const refScopeAll = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_ref', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'all'
      })
      expect(refScopeAll.status).toBe(400)

      expect(commands).toHaveLength(0)

      // Explicit replace option on an allow card is accepted (preserving scope; scope widening rejected).
      const replaceWithScope = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_allow', {
        optionId: 'replace',
        secretValue: SECRET_A,
        secretScope: 'all'
      })
      expect(replaceWithScope.status).toBe(400)
      expect(commands).toHaveLength(0)

      const replaceOk = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_allow', {
        optionId: 'replace',
        secretValue: SECRET_A,
        clientRequestId: 'replace_req_1'
      })
      expect(replaceOk.status).toBe(200)
      expect(commands).toHaveLength(1)
      expect(commands[0]).toMatchObject({
        decisionId: 'ds-bot-secret:acc_ds:req_allow',
        approvalId: 'req_allow',
        optionId: 'replace',
        secretValue: SECRET_A
      })
      expect(commands[0]!.secretScope).toBeUndefined()
    } finally {
      await server.stop()
    }
  })

  it('coalesces identical concurrent secret retries but rejects a second phone submitting a different secret', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    let release!: (result: MobileDecisionDecideResult) => void
    const server = new MobileSyncServer({
      defaultPort: 0,
      sendAckTimeoutMs: 5_000,
      onDecideDecision: (cmd) => {
        commands.push(cmd)
        return new Promise<MobileDecisionDecideResult>((resolve) => {
          release = resolve
        })
      }
    })
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep', revision: 1 })
      const phoneA = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')
      const phoneB = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')

      const a1Promise = postDecide(phoneA.base, phoneA.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'bot',
        clientRequestId: 'a_req_1'
      })
      // Wait until A's dispatch is in flight.
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(commands).toHaveLength(1)

      // Phone B submits a DIFFERENT secret concurrently: must NOT get false 200 alreadyResolved.
      const bRes = await postDecide(phoneB.base, phoneB.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_B,
        secretScope: 'bot',
        clientRequestId: 'b_req_1'
      })
      expect(bRes.status).toBe(409)
      const bJson = await bRes.json()
      expect(bJson).toMatchObject({ ok: false })
      expect(JSON.stringify(bJson)).not.toContain(SECRET_B)

      // Phone A retries the identical submission concurrently: coalesces safely.
      const a2Promise = postDecide(phoneA.base, phoneA.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'bot',
        clientRequestId: 'a_req_2'
      })

      release({ ok: true, decisionId: 'ds-bot-secret:acc_ds:req_fill', optionId: 'fill', status: 'resolved' })
      const [a1Res, a2Res] = await Promise.all([a1Promise, a2Promise])
      expect(a1Res.status).toBe(200)
      expect(a2Res.status).toBe(200)
      expect(commands).toHaveLength(1)
      expect(commands[0]!.secretValue).toBe(SECRET_A)
    } finally {
      await server.stop()
    }
  })

  it('rejects reuse of the same clientRequestId with a different secret value after settlement', async () => {
    const server = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => ({ ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' })
    })
    try {
      server.updateSnapshot(makeSnapshot(), true, { epoch: 'ep', revision: 1 })
      const phone = await pair(server, 'orca-platform-v1,decisions-v1,secret-input-v1')
      const first = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'all',
        clientRequestId: 'same_req_id'
      })
      expect(first.status).toBe(200)

      const second = await postDecide(phone.base, phone.deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_B,
        secretScope: 'all',
        clientRequestId: 'same_req_id'
      })
      expect(second.status).toBe(409)
      expect(await second.json()).toMatchObject({ ok: false, code: 'duplicate_request' })
    } finally {
      await server.stop()
    }
  })

  it('preserves negotiated capabilities across desktop restart when a paired phone fetches HTTP /snapshot first', async () => {
    const commands: MobileDecisionDecideCommand[] = []
    const server1 = new MobileSyncServer({ defaultPort: 0 })
    let deviceToken = ''
    try {
      const paired = await pair(server1, 'orca-platform-v1,decisions-v1,secret-input-v1')
      deviceToken = paired.deviceToken
    } finally {
      await server1.stop()
    }

    // Fresh server instance (e.g. desktop restart): deviceNegotiatedCaps starts empty.
    const server2 = new MobileSyncServer({
      defaultPort: 0,
      onDecideDecision: async (cmd) => {
        commands.push(cmd)
        return { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' }
      }
    })
    // Simulate persisted device store from server1 by injecting a fresh server with the same in-memory device
    // but cleared capability cache.
    const internal = server2 as unknown as {
      devices: Map<string, unknown>
      latestSnapshot: MobileWorkspaceSnapshot
    }
    const srcDevices = (server1 as unknown as { devices: Map<string, unknown> }).devices
    for (const [id, rec] of srcDevices) internal.devices.set(id, rec)

    try {
      await server2.start()
      internal.latestSnapshot = makeSnapshot()
      const base = `http://127.0.0.1:${server2.getState().port}`

      // Before /snapshot: fail-closed 400 because no capabilities negotiated on this server yet.
      const beforeSnap = await postDecide(base, deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A
      })
      expect(beforeSnap.status).toBe(400)

      // Phone reconnects over HTTP /snapshot first (advertising caps), before WS reconnects.
      const snapRes = await fetch(`${base}/api/mobile/v1/snapshot?caps=orca-platform-v1,decisions-v1,secret-input-v1`, {
        headers: { authorization: `Bearer ${deviceToken}` }
      })
      expect(snapRes.status).toBe(200)

      const afterSnap = await postDecide(base, deviceToken, 'ds-bot-secret:acc_ds:req_fill', {
        optionId: 'fill',
        secretValue: SECRET_A,
        secretScope: 'bot'
      })
      expect(afterSnap.status).toBe(200)
      expect(commands).toHaveLength(1)
    } finally {
      await server2.stop()
    }
  })
})
