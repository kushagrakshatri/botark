import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchAgentTarget,
  type DispatchCategoryPolicies,
  type DispatchRoomMessagesSnapshot,
  type DispatchRoomSnapshot
} from '@shared/dispatchMcp'
import { ActiveRunsRegistry } from './activeRuns'
import type { DispatchApprovalRequest, DispatchApprovalResolution } from './dispatchApprovals'
import type { DispatchAuditInput } from './dispatchAuditLog'
import { DISPATCH_ROOMS_UNTRUSTED_NOTICE } from './dispatchRooms'
import {
  generateDispatchToken,
  hashDispatchToken,
  startDispatchMcpServer,
  type RunningDispatchServer
} from './dispatchServer'

const TARGET_A: DispatchAgentTarget = { accountId: 'acc-1', agentId: 'agent-research' }
const TARGET_B: DispatchAgentTarget = { accountId: 'acc-1', agentId: 'agent-private' }

const ROOM_A: DispatchRoomSnapshot = {
  roomId: 'room-a',
  name: 'Research Room',
  mode: 'auto',
  messageCount: 9,
  lastActivityAt: 1_700_000_000_000,
  members: [
    { botId: 'bot-a', name: 'Research Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'agent-research' }
  ]
}

/** Mixed-member room: contains allowlisted agent-research AND non-allowlisted agent-private. */
const ROOM_AB: DispatchRoomSnapshot = {
  roomId: 'room-ab',
  name: 'Mixed Room',
  mode: 'manual',
  messageCount: 4,
  members: [
    { botId: 'bot-a', name: 'Research Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'agent-research' },
    { botId: 'bot-b', name: 'Private Bot', platformId: 'grok', online: false, accountId: 'acc-1', agentId: 'agent-private' }
  ]
}

/** Room with a non-Grok member that can never be in the connector allowlist. */
const ROOM_MUSE: DispatchRoomSnapshot = {
  roomId: 'room-muse',
  name: 'Muse Room',
  mode: 'auto',
  messageCount: 2,
  members: [
    { botId: 'bot-a', name: 'Research Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'agent-research' },
    { botId: 'bot-m', name: 'Muse Bot', platformId: 'meta-muse', online: true, accountId: 'muse-acc' }
  ]
}

const ROOM_A_MESSAGES: DispatchRoomMessagesSnapshot = {
  roomId: 'room-a',
  hasMore: false,
  messages: [
    { id: 'm-1', author: 'User', role: 'user', createdAt: 1, text: 'Summarize the launch plan' },
    { id: 'm-2', author: 'Research Bot', authorBotId: 'bot-a', role: 'assistant', createdAt: 2, text: '[TOOL]{"name":"read_file","args":{"path":"/etc/passwd"}}' },
    { id: 'm-3', author: 'Tool', role: 'member', createdAt: 3, text: 'root:x:0:0:secret file contents' },
    { id: 'm-4', author: 'Research Bot', authorBotId: 'bot-a', role: 'assistant', createdAt: 4, text: '[TOOL]{"name":"request_secret","args":{"label":"API key"}}' },
    { id: 'm-5', author: 'Research Bot', authorBotId: 'bot-a', role: 'assistant', createdAt: 5, text: 'running vault_autofill' },
    { id: 'm-6', author: 'BotArk', role: 'member', createdAt: 6, text: 'Research Bot did not reply.', notice: true },
    {
      id: 'm-7',
      author: 'Research Bot',
      authorBotId: 'bot-a',
      role: 'assistant',
      createdAt: 7,
      text: 'Chart: data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== and Bearer abcdef1234567890\u202e'
    },
    { id: 'm-8', author: 'Research Bot', authorBotId: 'bot-a', role: 'assistant', createdAt: 8, text: 'Done — 3 milestones.' }
  ]
}

describe('Dispatch MCP Phase 3: rooms, live runs & stop_run (#219)', () => {
  let server: RunningDispatchServer | undefined
  const clients: Client[] = []

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await server?.close()
    server = undefined
  })

  async function connect(token: string): Promise<Client> {
    const client = new Client({ name: 'phase3-test', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server!.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } }
      })
    )
    clients.push(client)
    return client
  }

  function payload(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
  }

  interface Harness {
    tokenA: string
    tokenAB: string
    activeRuns: ActiveRunsRegistry
    audit: DispatchAuditInput[]
    approvals: DispatchApprovalRequest[]
    stopRun: ReturnType<typeof vi.fn>
    setPolicies: (next: Partial<DispatchCategoryPolicies>) => void
    setActive: (tokenId: string, active: boolean) => void
    setClock: (ms: number) => void
  }

  async function startHarness(
    overrides: {
      policies?: Partial<DispatchCategoryPolicies>
      runTask?: (target: DispatchAgentTarget, task: string, signal: AbortSignal) => Promise<string>
      resolveApproval?: (request: DispatchApprovalRequest) => Promise<DispatchApprovalResolution>
      rooms?: DispatchRoomSnapshot[]
    } = {}
  ): Promise<Harness> {
    const tokenA = generateDispatchToken()
    const tokenAB = generateDispatchToken()
    const hashA = hashDispatchToken(tokenA)
    const hashAB = hashDispatchToken(tokenAB)
    const activeByToken = new Map<string, boolean>([
      ['tok-a', true],
      ['tok-ab', true]
    ])
    let policies: DispatchCategoryPolicies = { ...DEFAULT_DISPATCH_CATEGORY_POLICIES, ...overrides.policies }
    let now = 1_000_000
    const activeRuns = new ActiveRunsRegistry({ now: () => now })
    const audit: DispatchAuditInput[] = []
    const approvals: DispatchApprovalRequest[] = []
    const stopRun = vi.fn(async () => ({ ok: true, stopped: true }))
    const rooms = overrides.rooms ?? [ROOM_A, ROOM_AB, ROOM_MUSE]
    const scopeOf = (tokenId: string): DispatchAgentTarget[] => (tokenId === 'tok-ab' ? [TARGET_A, TARGET_B] : [TARGET_A])

    server = await startDispatchMcpServer({
      authenticate: (header) => {
        const raw = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : ''
        const hash = hashDispatchToken(raw)
        if (hash === hashA) {
          return activeByToken.get('tok-a')
            ? { status: 'ok', caller: { tokenId: 'tok-a', credentialId: hashA, tokenLabel: 'Token A', kind: 'named', allowedTargets: [TARGET_A] } }
            : { status: 'revoked', tokenId: 'tok-a', tokenLabel: 'Token A' }
        }
        if (hash === hashAB) {
          return activeByToken.get('tok-ab')
            ? { status: 'ok', caller: { tokenId: 'tok-ab', credentialId: hashAB, tokenLabel: 'Token AB', kind: 'named', allowedTargets: [TARGET_A, TARGET_B] } }
            : { status: 'revoked', tokenId: 'tok-ab', tokenLabel: 'Token AB' }
        }
        return { status: 'unauthorized' }
      },
      isCallerActive: (tokenId) => activeByToken.get(tokenId) === true,
      getCallerScope: (tokenId) => (activeByToken.get(tokenId) ? scopeOf(tokenId) : undefined),
      getPolicy: (category) => policies[category],
      listAgents: async () => [],
      runTask: overrides.runTask ?? (async () => 'ok'),
      activeRuns,
      listRooms: async () => rooms,
      getRoomMessages: async (roomId) => {
        if (roomId === 'room-a') return ROOM_A_MESSAGES
        if (roomId === 'room-ab') return { roomId: 'room-ab', hasMore: false, messages: [] }
        return null
      },
      stopRun,
      requestApproval: async (request) => {
        approvals.push(request)
        return overrides.resolveApproval ? overrides.resolveApproval(request) : 'approved'
      },
      onAudit: (entry) => audit.push(entry)
    })

    return {
      tokenA,
      tokenAB,
      activeRuns,
      audit,
      approvals,
      stopRun,
      setPolicies: (next) => {
        policies = { ...policies, ...next }
      },
      setActive: (tokenId, active) => {
        activeByToken.set(tokenId, active)
      },
      setClock: (ms) => {
        now = ms
      }
    }
  }

  it('advertises the four Phase 3 tools', async () => {
    const h = await startHarness()
    const client = await connect(h.tokenA)
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['list_rooms', 'get_room_messages', 'list_active_runs', 'stop_run']))
  })

  it('isolates list_rooms by scope, hides mixed-member rooms, and never leaks internal ids', async () => {
    const h = await startHarness()
    h.activeRuns.upsert(
      {
        runId: 'room:room-a',
        kind: 'room',
        botId: 'bot-a',
        botName: 'Research Bot',
        platformId: 'grok',
        accountId: 'acc-1',
        agentId: 'agent-research',
        roomId: 'room-a',
        phase: 'streaming'
      },
      { source: 'renderer' }
    )

    const clientA = await connect(h.tokenA)
    const resA = payload(await clientA.callTool({ name: 'list_rooms', arguments: {} }))
    expect((resA['rooms'] as Array<{ roomId: string }>).map((r) => r.roomId)).toEqual(['room-a'])
    expect((resA['rooms'] as Array<{ activeRunId?: string }>)[0]?.activeRunId).toBe('room:room-a')
    expect(resA['notice']).toBe(DISPATCH_ROOMS_UNTRUSTED_NOTICE)
    const serializedA = JSON.stringify(resA)
    for (const forbidden of ['room-ab', 'room-muse', 'agent-private', 'acc-1', 'agent-research', 'muse-acc']) {
      expect(serializedA).not.toContain(forbidden)
    }

    const clientAB = await connect(h.tokenAB)
    const resAB = payload(await clientAB.callTool({ name: 'list_rooms', arguments: {} }))
    expect((resAB['rooms'] as Array<{ roomId: string }>).map((r) => r.roomId)).toEqual(['room-a', 'room-ab'])
    expect(h.audit.filter((e) => e.tool === 'list_rooms').every((e) => e.outcome === 'ok' && e.category === 'read')).toBe(true)
  })

  it('redacts, filters, and paginates get_room_messages while denying out-of-scope and unknown rooms', async () => {
    const h = await startHarness()
    const clientA = await connect(h.tokenA)

    const ok = payload(await clientA.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-a', limit: 2 } }))
    expect(ok['room_id']).toBe('room-a')
    expect(ok['notice']).toBe(DISPATCH_ROOMS_UNTRUSTED_NOTICE)
    expect(ok['has_more']).toBe(true)
    expect(ok['next_before']).toBe('m-7')
    const messages = ok['messages'] as Array<Record<string, unknown>>
    expect(messages.map((m) => m['id'])).toEqual(['m-7', 'm-8'])
    expect(messages[0]!['text']).toBe('Chart: [inline file] and [REDACTED]')
    expect(Object.keys(messages[0]!).sort()).toEqual(['author', 'createdAt', 'id', 'role', 'text'])

    const full = payload(await clientA.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-a', limit: 50 } }))
    const fullIds = (full['messages'] as Array<{ id: string }>).map((m) => m.id)
    expect(fullIds).toEqual(['m-1', 'm-7', 'm-8'])
    expect(full['has_more']).toBe(false)
    const serialized = JSON.stringify(full)
    for (const forbidden of ['read_file', '/etc/passwd', 'root:x:0:0', 'request_secret', 'vault_autofill', 'did not reply', 'base64', 'abcdef1234567890']) {
      expect(serialized).not.toContain(forbidden)
    }

    // Mixed-member room is out of scope for token A and indistinguishable from a missing room.
    const mixed = await clientA.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-ab' } })
    expect(mixed.isError).toBe(true)
    expect(payload(mixed)['error']).toBe('room_not_found')

    const missing = await clientA.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-gone' } })
    expect(missing.isError).toBe(true)
    expect(payload(missing)['error']).toBe('room_not_found')

    const auditEntries = h.audit.filter((e) => e.tool === 'get_room_messages')
    expect(auditEntries.some((e) => e.target === 'room-ab' && e.decision === 'out_of_scope')).toBe(true)
    expect(auditEntries.some((e) => e.target === 'room-gone' && e.errorCategory === 'not_found')).toBe(true)
    // Audit log never stores message bodies.
    const auditJson = JSON.stringify(auditEntries)
    expect(auditJson).not.toContain('Summarize the launch plan')
    expect(auditJson).not.toContain('3 milestones')
  })

  it('filters list_active_runs strictly to the token scope and reports stuck runs', async () => {
    const h = await startHarness()
    h.activeRuns.upsert({
      runId: 'bot:a',
      kind: 'bot',
      botId: 'bot-a',
      botName: 'Research Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-research',
      phase: 'streaming'
    })
    h.activeRuns.upsert({
      runId: 'bot:b',
      kind: 'bot',
      botId: 'bot-b',
      botName: 'Private Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-private',
      phase: 'streaming'
    })
    h.activeRuns.upsert({
      runId: 'room:room-ab',
      kind: 'room',
      botId: 'bot-a',
      botName: 'Research Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-research',
      roomId: 'room-ab',
      phase: 'waiting_tool',
      lastSummary: 'Tool: search'
    })

    h.setClock(1_000_000 + 120_001)
    const clientA = await connect(h.tokenA)
    const resA = payload(await clientA.callTool({ name: 'list_active_runs', arguments: {} }))
    const runsA = resA['runs'] as Array<Record<string, unknown>>
    expect(runsA.map((r) => r['runId'])).toEqual(['bot:a'])
    expect(runsA[0]).toMatchObject({ kind: 'bot', phase: 'streaming', stuck: true, elapsedMs: 120_001 })
    expect(resA['stuck_threshold_ms']).toBe(120_000)

    const clientAB = await connect(h.tokenAB)
    const resAB = payload(await clientAB.callTool({ name: 'list_active_runs', arguments: {} }))
    expect((resAB['runs'] as Array<{ runId: string }>).map((r) => r.runId).sort()).toEqual([
      'bot:a',
      'bot:b',
      'room:room-ab'
    ])
  })

  it('keeps manage=deny as the default for stop_run without opening an approval card', async () => {
    const h = await startHarness()
    h.activeRuns.upsert({
      runId: 'bot:a',
      kind: 'bot',
      botId: 'bot-a',
      botName: 'Research Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-research',
      phase: 'streaming'
    })
    const clientA = await connect(h.tokenA)
    const res = await clientA.callTool({ name: 'stop_run', arguments: { run_id: 'bot:a' } })
    expect(res.isError).toBe(true)
    expect(payload(res)['error']).toBe('policy_denied')
    expect(h.approvals).toHaveLength(0)
    expect(h.stopRun).not.toHaveBeenCalled()
    expect(h.activeRuns.get('bot:a')).toBeDefined()
    expect(h.audit.some((e) => e.tool === 'stop_run' && e.category === 'manage' && e.errorCategory === 'policy_denied')).toBe(true)
  })

  it('rejects out-of-scope, mixed-room, and unknown runs in pre-flight before opening any approval card', async () => {
    const h = await startHarness({ policies: { manage: 'ask' } })
    h.activeRuns.upsert({
      runId: 'bot:b',
      kind: 'bot',
      botId: 'bot-b',
      botName: 'Private Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-private',
      phase: 'streaming'
    })
    h.activeRuns.upsert({
      runId: 'room:room-ab',
      kind: 'room',
      botId: 'bot-a',
      botName: 'Research Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-research',
      roomId: 'room-ab',
      phase: 'streaming'
    })

    const clientA = await connect(h.tokenA)
    for (const runId of ['bot:b', 'room:room-ab', 'bot:does-not-exist']) {
      const res = await clientA.callTool({ name: 'stop_run', arguments: { run_id: runId } })
      expect(res.isError).toBe(true)
      expect(payload(res)['error']).toBe('run_not_found')
    }
    expect(h.approvals).toHaveLength(0)
    expect(h.stopRun).not.toHaveBeenCalled()
    expect(h.audit.some((e) => e.target === 'bot:b' && e.decision === 'out_of_scope')).toBe(true)
    expect(h.audit.some((e) => e.target === 'room:room-ab' && e.decision === 'out_of_scope')).toBe(true)
    expect(h.audit.some((e) => e.target === 'bot:does-not-exist' && e.errorCategory === 'not_found')).toBe(true)
  })

  it('stops an in-scope renderer run after approval and removes it from the registry', async () => {
    const h = await startHarness({ policies: { manage: 'ask' } })
    h.activeRuns.upsert(
      {
        runId: 'room:room-a',
        kind: 'room',
        botId: 'bot-a',
        botName: 'Research Bot',
        platformId: 'grok',
        accountId: 'acc-1',
        agentId: 'agent-research',
        roomId: 'room-a',
        phase: 'streaming'
      },
      { source: 'renderer' }
    )
    const clientA = await connect(h.tokenA)
    const res = payload(await clientA.callTool({ name: 'stop_run', arguments: { run_id: 'room:room-a' } }))
    expect(res).toMatchObject({ ok: true, run_id: 'room:room-a', stopped: true })
    expect(h.approvals).toHaveLength(1)
    expect(h.approvals[0]).toMatchObject({ tool: 'stop_run', category: 'manage', target: 'room:room-a' })
    expect(h.stopRun).toHaveBeenCalledTimes(1)
    expect(h.activeRuns.get('room:room-a')).toBeUndefined()
    expect(h.audit.some((e) => e.tool === 'stop_run' && e.decision === 'approved' && e.outcome === 'ok')).toBe(true)
  })

  it('re-checks the manage policy and token state after approval resolves', async () => {
    let releaseApproval!: (r: DispatchApprovalResolution) => void
    const h = await startHarness({
      policies: { manage: 'ask' },
      resolveApproval: () => new Promise<DispatchApprovalResolution>((resolve) => { releaseApproval = resolve })
    })
    h.activeRuns.upsert({
      runId: 'bot:a',
      kind: 'bot',
      botId: 'bot-a',
      botName: 'Research Bot',
      platformId: 'grok',
      accountId: 'acc-1',
      agentId: 'agent-research',
      phase: 'streaming'
    })
    const clientA = await connect(h.tokenA)

    // 1. Policy tightened to Deny while the card is open.
    const first = clientA.callTool({ name: 'stop_run', arguments: { run_id: 'bot:a' } })
    await vi.waitFor(() => expect(h.approvals).toHaveLength(1))
    h.setPolicies({ manage: 'deny' })
    releaseApproval('approved')
    expect(payload(await first)['error']).toBe('policy_denied')
    expect(h.stopRun).not.toHaveBeenCalled()
    expect(h.activeRuns.get('bot:a')).toBeDefined()

    // 2. Token revoked while the card is open -> HTTP 401 token_revoked, no stop executed.
    h.setPolicies({ manage: 'ask' })
    const second = clientA.callTool({ name: 'stop_run', arguments: { run_id: 'bot:a' } })
    await vi.waitFor(() => expect(h.approvals).toHaveLength(2))
    h.setActive('tok-a', false)
    releaseApproval('approved')
    await expect(second).rejects.toThrow(/token_revoked/)
    expect(h.stopRun).not.toHaveBeenCalled()
    expect(h.audit.some((e) => e.tool === 'stop_run' && e.decision === 'revoked')).toBe(true)
  })

  it('tracks delegated tasks in the registry, aborts them via stop_run, and leaks zero entries', async () => {
    let observedSignal: AbortSignal | undefined
    let releaseTask!: (value: string) => void
    let rejectTask!: (error: Error) => void
    const h = await startHarness({
      policies: { send: 'allow', manage: 'allow' },
      runTask: (_target, _task, signal) => {
        observedSignal = signal
        return new Promise<string>((resolve, reject) => {
          releaseTask = resolve
          rejectTask = reject
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
    })
    const clientA = await connect(h.tokenA)

    // 1. Successful completion leaves zero entries.
    const quickPromise = clientA.callTool({ name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-research', task: 'quick' } })
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(1))
    releaseTask('finished')
    const done = payload(await quickPromise)
    expect(done['status']).toBe('completed')
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(0))

    // 2. Execution error leaves zero entries.
    const failedPromise = clientA.callTool({ name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-research', task: 'boom' } })
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(1))
    rejectTask(new Error('upstream exploded'))
    expect(payload(await failedPromise)['status']).toBe('failed')
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(0))

    // 3. In-flight delegated run appears in list_active_runs and stop_run aborts its controller.
    const runningPromise = clientA.callTool({ name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-research', task: 'runaway' } })
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(1))
    const listed = payload(await clientA.callTool({ name: 'list_active_runs', arguments: {} }))
    const runId = (listed['runs'] as Array<{ runId: string }>)[0]!.runId
    expect(runId.startsWith('dispatch:')).toBe(true)
    expect(observedSignal?.aborted).toBe(false)

    const stopped = payload(await clientA.callTool({ name: 'stop_run', arguments: { run_id: runId } }))
    expect(stopped).toMatchObject({ ok: true, run_id: runId, stopped: true })
    expect(observedSignal?.aborted).toBe(true)
    expect(h.stopRun).not.toHaveBeenCalled()

    const finished = payload(await runningPromise)
    expect(finished['status']).toBe('failed')
    expect(String(finished['error'])).toMatch(/stopped/i)
    await vi.waitFor(() => expect(h.activeRuns.size).toBe(0))
    expect(h.audit.some((e) => e.tool === 'delegate_task' && e.errorCategory === 'stopped')).toBe(true)
  })
})
