import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  isGrokMemberBusy: () => false,
  runGrokRpc: vi.fn(async (req: { op: string; method?: string; text?: string }) => {
    if (req.op === 'listAgents') {
      return { ok: true, data: { agents: [{ agentId: 'agent-research', name: 'Research Bot' }] } }
    }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
    if (req.op === 'sendUserMessage') return { ok: true }
    if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: `reply:${req.text ?? 'ok'}` }] } }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  handleDispatchAccountPurged,
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'
import { MINI_APP_UNTRUSTED_NOTICE } from '@shared/miniApps'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-miniapp-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

const TEXT_STATS_APP = {
  id: 'text-stats',
  name: 'Text Stats',
  description: 'Computes character length of text',
  code: 'function run(input) { return { length: input.text.length, preview: input.text }; }',
  input_schema: {
    type: 'object',
    properties: { text: { type: 'string', minLength: 1 } },
    required: ['text'],
    additionalProperties: false
  },
  output_schema: {
    type: 'object',
    properties: {
      length: { type: 'integer', minimum: 0 },
      preview: { type: 'string' }
    },
    required: ['length', 'preview'],
    additionalProperties: false
  }
}

describe('E2E: Agent-built mini apps over Dispatch MCP (#298)', () => {
  const clients: Client[] = []

  beforeEach(() => {
    electronHarness.reset()
    const win = electronHarness.ensurePrimaryWindow()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchApprovalTimeoutMs(60_000)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('runs full lifecycle: submit -> Decision Inbox approve -> list -> call -> digest edit -> revoke -> scoped token -> audit -> factory reset', async () => {
    await ipc({
      op: 'setAllowlist',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
    })
    const scopedIssued = await ipc({
      op: 'issueToken',
      label: 'Scoped Builder',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }],
      miniApps: ['text-stats']
    })
    const scopedToken = scopedIssued.issuedToken!.token

    const started = await ipc({ op: 'start' })
    const defaultToken = started.token!
    const mcpUrl = started.runtime.mcpUrl!

    const defaultClient = await connectMcp(mcpUrl, defaultToken)
    const scopedClient = await connectMcp(mcpUrl, scopedToken)
    clients.push(defaultClient, scopedClient)

    // 1. Submit mini app -> creates pending Decision Inbox card with code & schemas.
    const submitPending = defaultClient.callTool({ name: 'submit_mini_app', arguments: TEXT_STATS_APP })
    let miniCards: DispatchMcpStateView['miniAppDecisions'] = []
    await vi.waitFor(async () => {
      miniCards = (await ipc({ op: 'listPendingMiniAppDecisions' })).miniAppDecisions
      expect(miniCards).toHaveLength(1)
    })
    expect(miniCards![0]).toMatchObject({
      appId: 'text-stats',
      name: 'Text Stats',
      isUpdate: false,
      status: 'pending'
    })
    expect(miniCards![0]!.code).toContain('function run(input)')

    // Calls before approval are blocked (when tools=allow, reaches approval check; when tools=ask, user prompt).
    await ipc({ op: 'setCategoryPolicy', category: 'tools', policy: 'allow' })
    const beforeApproval = await defaultClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: 'hello' } }
    })
    expect(beforeApproval.isError).toBe(true)
    expect(parseResult(beforeApproval)['error']).toBe('mini_app_not_approved')

    // Approve via Decision Inbox IPC.
    const decideRes = await ipc({
      op: 'decideMiniAppApproval',
      decisionId: miniCards![0]!.id,
      optionId: 'approve'
    })
    expect(decideRes.miniAppDecisionResult).toEqual({ ok: true, optionId: 'approve' })
    const submitted = parseResult(await submitPending)
    expect(submitted['ok']).toBe(true)

    // 2. list_mini_apps returns metadata + schemas + untrusted notice, never raw source code.
    const listed = parseResult(await scopedClient.callTool({ name: 'list_mini_apps', arguments: {} }))
    expect(listed['notice']).toBe(MINI_APP_UNTRUSTED_NOTICE)
    const miniAppsList = listed['mini_apps'] as Array<Record<string, unknown>>
    expect(miniAppsList).toHaveLength(1)
    expect(miniAppsList[0]).toMatchObject({
      id: 'text-stats',
      name: 'Text Stats',
      status: 'approved'
    })
    expect(miniAppsList[0]).not.toHaveProperty('code')

    // When tools=ask, out-of-scope or nonexistent apps are rejected BEFORE creating a Decision Inbox card.
    await ipc({ op: 'setCategoryPolicy', category: 'tools', policy: 'ask' })
    const askOutOfScope = await scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'nonexistent-app', input: { text: 'abc' } }
    })
    expect(askOutOfScope.isError).toBe(true)
    expect(parseResult(askOutOfScope)['error']).toBe('mini_app_out_of_scope')

    const askMissing = await defaultClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'nonexistent-app', input: { text: 'abc' } }
    })
    expect(askMissing.isError).toBe(true)
    expect(parseResult(askMissing)['error']).toBe('mini_app_not_found')
    expect((await ipc({ op: 'listPendingDecisions' })).decisions ?? []).toEqual([])

    // When tools=ask and app IS callable, approving the Decision Inbox card executes the mini app.
    const askCall = scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: 'ask-flow' } }
    })
    let askCards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      askCards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(askCards).toHaveLength(1)
    })
    expect(askCards![0]).toMatchObject({ tool: 'call_mini_app', category: 'tools', target: 'text-stats' })
    await ipc({ op: 'decideApproval', decisionId: askCards![0]!.id, optionId: 'allow_once' })
    const askResult = await askCall
    expect(askResult.isError).toBeFalsy()
    expect(parseResult(askResult)).toMatchObject({ ok: true, untrustedData: { length: 8, preview: 'ask-flow' } })
    await ipc({ op: 'setCategoryPolicy', category: 'tools', policy: 'allow' })

    // 3. call_mini_app executes in sandbox, validates schemas, sanitizes lone surrogates/controls, and wraps in untrustedData envelope.
    const called = await scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: 'hi\u0000\u202eBotArk' } }
    })
    expect(called.isError).toBeFalsy()
    expect(parseResult(called)).toEqual({
      ok: true,
      untrustedData: { length: 10, preview: 'hiBotArk' },
      notice: MINI_APP_UNTRUSTED_NOTICE
    })

    // Input schema mismatch is rejected and audited.
    const badInput = await scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: '' } }
    })
    expect(badInput.isError).toBe(true)
    expect(parseResult(badInput)['error']).toBe('input_schema_mismatch')

    // 4. Digest binding: editing code resets status to pending and blocks calls until re-approved.
    const editPending = defaultClient.callTool({
      name: 'submit_mini_app',
      arguments: {
        ...TEXT_STATS_APP,
        code: 'function run(input) { return { length: input.text.length * 2, preview: input.text }; }'
      }
    })
    await vi.waitFor(async () => {
      miniCards = (await ipc({ op: 'listPendingMiniAppDecisions' })).miniAppDecisions
      expect(miniCards).toHaveLength(1)
    })
    expect(miniCards![0]!.isUpdate).toBe(true)

    const blockedAfterEdit = await scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: 'abc' } }
    })
    expect(blockedAfterEdit.isError).toBe(true)
    expect(parseResult(blockedAfterEdit)['error']).toBe('mini_app_not_approved')

    await ipc({ op: 'decideMiniAppApproval', decisionId: miniCards![0]!.id, optionId: 'approve' })
    await editPending
    const afterReapprove = parseResult(
      await scopedClient.callTool({
        name: 'call_mini_app',
        arguments: { app_id: 'text-stats', input: { text: 'abc' } }
      })
    )
    expect(afterReapprove).toMatchObject({ ok: true, untrustedData: { length: 6, preview: 'abc' } })

    // 5. Scoped token cannot call an app outside its miniApps allowlist.
    const otherPending = defaultClient.callTool({
      name: 'submit_mini_app',
      arguments: {
        ...TEXT_STATS_APP,
        id: 'other-app',
        name: 'Other App'
      }
    })
    await vi.waitFor(async () => {
      miniCards = (await ipc({ op: 'listPendingMiniAppDecisions' })).miniAppDecisions
      expect(miniCards).toHaveLength(1)
    })
    await ipc({ op: 'decideMiniAppApproval', decisionId: miniCards![0]!.id, optionId: 'approve' })
    await otherPending

    const outOfScope = await scopedClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'other-app', input: { text: 'abc' } }
    })
    expect(outOfScope.isError).toBe(true)
    expect(parseResult(outOfScope)['error']).toBe('mini_app_out_of_scope')

    // 6. Revocation terminates an in-flight infinite-loop execution immediately and blocks future calls.
    const loopPending = defaultClient.callTool({
      name: 'submit_mini_app',
      arguments: {
        ...TEXT_STATS_APP,
        id: 'loop-app',
        name: 'Loop App',
        code: 'function run() { while (true) {} }'
      }
    })
    await vi.waitFor(async () => {
      miniCards = (await ipc({ op: 'listPendingMiniAppDecisions' })).miniAppDecisions
      expect(miniCards).toHaveLength(1)
    })
    await ipc({ op: 'decideMiniAppApproval', decisionId: miniCards![0]!.id, optionId: 'approve' })
    await loopPending

    const inflightLoop = defaultClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'loop-app', input: { text: 'spin' } }
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    await ipc({ op: 'revokeMiniApp', appId: 'loop-app' })
    const loopResult = await inflightLoop
    expect(loopResult.isError).toBe(true)
    expect(parseResult(loopResult)['error']).toBe('mini_app_revoked')

    const afterRevoke = await defaultClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'loop-app', input: { text: 'spin' } }
    })
    expect(afterRevoke.isError).toBe(true)
    expect(parseResult(afterRevoke)['error']).toBe('mini_app_revoked')

    // 7. Category policy deny blocks call_mini_app and submit_mini_app.
    await ipc({ op: 'setCategoryPolicy', category: 'tools', policy: 'deny' })
    const deniedCall = await defaultClient.callTool({
      name: 'call_mini_app',
      arguments: { app_id: 'text-stats', input: { text: 'abc' } }
    })
    expect(deniedCall.isError).toBe(true)
    expect(parseResult(deniedCall)['error']).toBe('policy_denied')
    await ipc({ op: 'setCategoryPolicy', category: 'tools', policy: 'allow' })

    // 8. Audit log records submissions, approvals, calls, schema errors, out_of_scope, and revocations with redaction.
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.tool === 'submit_mini_app' && e.decision === 'approved')).toBe(true)
    expect(audit.some((e) => e.tool === 'call_mini_app' && e.outcome === 'ok')).toBe(true)
    expect(audit.some((e) => e.errorCategory === 'input_schema_mismatch')).toBe(true)
    expect(audit.some((e) => e.decision === 'out_of_scope' && e.target === 'other-app')).toBe(true)
    expect(audit.some((e) => e.decision === 'revoked' && e.target === 'loop-app')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(defaultToken)
    expect(JSON.stringify(audit)).not.toContain(scopedToken)

    // 9. On-disk store is 0600.
    const userData = electronHarness.ensureUserDataDir()
    const storePath = join(userData, 'botark-mini-apps.json')
    if (process.platform !== 'win32') {
      expect((await stat(storePath)).mode & 0o777).toBe(0o600)
    }
    expect((await ipc({ op: 'listMiniApps' })).miniApps?.length).toBe(3)

    // 10. Factory reset / full account purge wipes the mini app store completely.
    await handleDispatchAccountPurged('*')
    expect((await ipc({ op: 'listMiniApps' })).miniApps).toEqual([])
    const onDiskAfterReset = JSON.parse(await readFile(storePath, 'utf8')) as unknown[]
    expect(onDiskAfterReset).toEqual([])
  })
})
