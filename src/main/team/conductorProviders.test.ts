import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamMemberInfo } from '@shared/teamEngine'
import { AgyCliConductor, DEFAULT_AGY_BINARY_PATH, extractAgyCliPayload } from './agyCliConductor'
import {
  buildConductorSystemInstruction,
  buildConductorUserPrompt,
  DEFAULT_PLATFORM_CAPABILITIES,
  MockConductor,
  parseConductorOutput
} from './conductor'
import { CALIBRATION_EVAL_CASES } from '../../../tests/conductor-eval/calibrationCases'
import { scoreConductorOutput } from '../../../tests/conductor-eval/run'
import {
  createConductorProvider,
  loadConductorSettings,
  saveConductorSettings
} from './conductorSettings'
import { TeamEngine } from './engine'
import { MemoryEventLog } from './eventLog'
import {
  buildConductorResponseSchema,
  DEFAULT_CONDUCTOR_MODEL,
  GeminiConductorProvider
} from './geminiConductor'
import { createTeamEngineMcpLeaseHooks } from './mcpBridge'
import { createInitialTeamRoomState } from './reducer'
import { parseLeaseRoomScope, ResourceLeaseRegistry } from '../mcp/resourceLeases'

const ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
]

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-conductor-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createFakeChildProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    killedSignals: string[]
    kill: (sig?: string) => boolean
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killedSignals = []
  child.kill = (sig = 'SIGTERM') => {
    child.killedSignals.push(sig)
    return true
  }
  return child
}

function makeInput() {
  const state = createInitialTeamRoomState('room_agy')
  state.members = ROSTER
  return {
    state,
    triggerEvent: {
      type: 'UserMessage' as const,
      eventId: 'e1',
      roomId: 'room_agy',
      seq: 1,
      at: 1000,
      messageId: 'm1',
      author: 'User',
      text: 'Check status'
    },
    now: 1000
  }
}

describe('AgyCliConductor', () => {
  it('invokes agy CLI with --model, --effort low, --output-format json and parses structured JSON envelope', async () => {
    const invocations: Array<{ cmd: string; args: readonly string[] }> = []
    const spawnImpl = vi.fn((cmd: string, args: readonly string[]) => {
      invocations.push({ cmd, args })
      const child = createFakeChildProcess()
      queueMicrotask(() => {
        child.stdout.emit(
          'data',
          JSON.stringify({
            result: JSON.stringify({
              action: 'dispatch',
              to: ['grok'],
              asks: { grok: 'Check invoice' },
              claims: { grok: 'gmail:invoice-check' },
              flag: 'Grok checks Gmail'
            })
          })
        )
        child.emit('close', 0)
      })
      return child as unknown as ChildProcess
    })

    const provider = new AgyCliConductor({
      model: 'gemini-helium',
      spawnImpl
    })
    expect(provider.getBinaryPath()).toBe(DEFAULT_AGY_BINARY_PATH)
    expect(provider.name).toBe('agy-cli:gemini-helium')

    const out = await provider.decide(makeInput())
    expect(out).toEqual({
      action: 'dispatch',
      to: ['grok'],
      asks: { grok: 'Check invoice' },
      claims: { grok: 'gmail:invoice-check' },
      flag: 'Grok checks Gmail'
    })
    expect(invocations).toHaveLength(1)
    expect(invocations[0]!.cmd).toBe(DEFAULT_AGY_BINARY_PATH)
    expect(invocations[0]!.args).toContain('-p')
    expect(invocations[0]!.args).toContain('--model')
    expect(invocations[0]!.args).toContain('gemini-helium')
    expect(invocations[0]!.args).toContain('--effort')
    expect(invocations[0]!.args).toContain('low')
    expect(invocations[0]!.args).toContain('--output-format')
    expect(invocations[0]!.args).toContain('json')
  })

  it('surfaces stderr and non-zero exit code on CLI failure', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const provider = new AgyCliConductor({
      spawnImpl: () => {
        const child = createFakeChildProcess()
        queueMicrotask(() => {
          child.stderr.emit('data', 'authentication expired, run agy login')
          child.emit('close', 1)
        })
        return child as unknown as ChildProcess
      }
    })
    await expect(provider.decide(makeInput())).rejects.toThrow(
      /exited with code 1.*authentication expired/
    )
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('aborts child process immediately when AbortSignal fires', async () => {
    const child = createFakeChildProcess()
    const provider = new AgyCliConductor({
      timeoutMs: 30_000,
      spawnImpl: () => child as unknown as ChildProcess
    })
    const controller = new AbortController()
    const promise = provider.decide(makeInput(), controller.signal)
    controller.abort()
    await expect(promise).rejects.toThrow(/aborted/i)
    expect(child.killedSignals).toContain('SIGTERM')
  })

  it('enforces timeoutMs and kills hung agy process', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const child = createFakeChildProcess()
    const provider = new AgyCliConductor({
      timeoutMs: 25,
      spawnImpl: () => child as unknown as ChildProcess
    })
    await expect(provider.decide(makeInput())).rejects.toThrow(/timed out/i)
    expect(child.killedSignals).toContain('SIGTERM')
    errSpy.mockRestore()
  })

  it('extracts direct JSON and envelope payloads cleanly', () => {
    expect(extractAgyCliPayload('{"action":"wait","to":[],"flag":"ok"}')).toEqual({
      action: 'wait',
      to: [],
      flag: 'ok'
    })
    expect(extractAgyCliPayload('{"response":"{\\"action\\":\\"finish\\",\\"to\\":[],\\"flag\\":\\"done\\"}"}')).toBe(
      '{"action":"finish","to":[],"flag":"done"}'
    )
  })
})

describe('Conductor settings & pluggable provider factory', () => {
  it('persists provider (gemini-api | agy-cli | mock) and model without env vars', () => {
    const dir = makeTempDir()
    const file = join(dir, 'conductor-settings.json')

    const initial = loadConductorSettings(file)
    expect(initial.provider).toBe('gemini-api')
    expect(initial.model).toBe(DEFAULT_CONDUCTOR_MODEL)

    const saved = saveConductorSettings(file, {
      provider: 'agy-cli',
      model: 'gemini-helium-fast'
    })
    expect(saved.provider).toBe('agy-cli')
    expect(saved.model).toBe('gemini-helium-fast')

    const reloaded = loadConductorSettings(file)
    expect(reloaded.provider).toBe('agy-cli')
    expect(reloaded.model).toBe('gemini-helium-fast')

    const agyProvider = createConductorProvider(reloaded, {
      resolveGeminiApiKey: async () => undefined
    })
    expect(agyProvider).toBeInstanceOf(AgyCliConductor)
    expect(agyProvider.name).toBe('agy-cli:gemini-helium-fast')

    const geminiProvider = createConductorProvider(
      { provider: 'gemini-api', model: 'gemini-helium' },
      { resolveGeminiApiKey: async () => undefined }
    )
    expect(geminiProvider).toBeInstanceOf(GeminiConductorProvider)

    const mockProvider = createConductorProvider(
      { provider: 'mock', model: 'gemini-helium' },
      { resolveGeminiApiKey: async () => undefined }
    )
    expect(mockProvider).toBeInstanceOf(MockConductor)
  })
})

describe('MCP claim_resource / release_resource / request_action_approval -> TeamEngine bridge', () => {
  it('mirrors MCP leases and action approvals into TeamEngine and syncs room approval decisions back', async () => {
    expect(parseLeaseRoomScope('room:room_mcp/task:task_1')).toEqual({
      roomId: 'room_mcp',
      taskId: 'task_1'
    })

    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Work' }, flag: 'Start' },
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Continue after approval' }, flag: 'Approved' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_mcp', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_mcp', text: 'Deploy build' })
    const taskId = engine.getState('room_mcp')!.taskId!

    const decidedApprovals: Array<{ approvalId: string; approved: boolean }> = []
    const hooks = createTeamEngineMcpLeaseHooks({
      getEngine: () => engine,
      onTeamApprovalDecided: (approvalId, approved) => {
        decidedApprovals.push({ approvalId, approved })
      }
    })

    const registry = new ResourceLeaseRegistry()
    const acquired = registry.acquire({
      kind: 'git_branch',
      target: 'kushagrakshatri/botark@feat/team-conductor',
      holder: { id: 'cred_grok', label: 'Grok' },
      scope: `room:room_mcp/task:${taskId}`,
      reason: 'Push commits'
    })
    expect(acquired?.granted).toBe(true)
    if (!acquired || !acquired.granted) return

    hooks.onLeaseAcquired(acquired.lease)
    // Wait for room queue flush
    await engine.getState('room_mcp')
    await new Promise((r) => setTimeout(r, 10))
    const withLease = engine.getState('room_mcp')!
    expect(withLease.leases).toHaveLength(1)
    expect(withLease.leases[0]?.ownerBotId).toBe('grok')
    expect(withLease.leases[0]?.key).toContain('git branch')

    // Request action approval via MCP hook -> surfaces pendingApproval on TeamEngine room
    hooks.onActionApprovalRequested({
      lease: acquired.lease,
      action: 'git push origin feat/team-conductor',
      callerLabel: 'Grok',
      callerId: 'cred_grok',
      approvalId: 'appr_mcp_1'
    })
    await new Promise((r) => setTimeout(r, 10))
    const withApproval = engine.getState('room_mcp')!
    expect(withApproval.pendingApproval?.id).toBe('appr_mcp_1')
    expect(withApproval.pendingApproval?.ownerBotId).toBe('grok')
    expect(withApproval.phase).toBe('waiting_user')

    // User approves in Team Room -> propagates back to MCP Decision coordinator
    await engine.handleIntent({
      type: 'approve',
      roomId: 'room_mcp',
      approvalId: 'appr_mcp_1'
    })
    expect(decidedApprovals).toEqual([{ approvalId: 'appr_mcp_1', approved: true }])

    // Release lease via MCP -> removes lease from TeamEngine
    hooks.onLeaseReleased(acquired.lease)
    await new Promise((r) => setTimeout(r, 10))
    expect(engine.getState('room_mcp')?.leases).toHaveLength(0)

    engine.dispose()
  })
})

describe('Gemini Conductor structured assignments schema & parsing (Dec 28 bot_acc_* fix)', () => {
  const MIXED_ROSTER: TeamMemberInfo[] = [
    { botId: 'bot_my2qtin85m0t4uo', accountId: 'acc_grok', platform: 'grok', name: 'Grok Bot' },
    { botId: 'bot_acc_dot_my2sr56o9a9pu8j', accountId: 'acc_dot', platform: 'dot', name: 'Dot' },
    { botId: 'bot_my2stlxlb4mttck', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse' },
    { botId: 'bot_acc_hark_my2vl7ks3i81ok6b', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
  ]

  it('buildConductorResponseSchema emits assignments array with required botId/ask and enum covering bot_acc_* members', () => {
    const schema = buildConductorResponseSchema(MIXED_ROSTER) as {
      required: string[]
      properties: {
        to: { items: { enum: string[] } }
        assignments: {
          type: string
          items: {
            type: string
            required: string[]
            properties: {
              botId: { type: string; enum: string[] }
              ask: { type: string }
              claim: { type: string }
            }
          }
        }
      }
    }

    expect(schema.required).toEqual(expect.arrayContaining(['action', 'to', 'assignments', 'flag']))
    expect(schema.properties.assignments.type).toBe('ARRAY')
    expect(schema.properties.assignments.items.required).toEqual(['botId', 'ask'])
    expect(schema.properties.assignments.items.properties.botId.enum).toEqual([
      'bot_my2qtin85m0t4uo',
      'bot_acc_dot_my2sr56o9a9pu8j',
      'bot_my2stlxlb4mttck',
      'bot_acc_hark_my2vl7ks3i81ok6b'
    ])
    expect(schema.properties.assignments.items.properties.ask).toEqual({ type: 'STRING' })
    expect(schema.properties.assignments.items.properties.claim).toEqual({ type: 'STRING' })
    expect((schema.properties as Record<string, unknown>).asks).toBeUndefined()
    expect((schema.properties as Record<string, unknown>).claims).toBeUndefined()
  })

  it('parseConductorOutput populates to, asks, and claims from assignments (with full, partial, or empty to) and still supports legacy payloads', () => {
    // 1. Full `to` + `assignments` including bot_acc_dot_* and bot_acc_hark_*
    const full = parseConductorOutput(
      {
        action: 'dispatch',
        to: ['bot_my2qtin85m0t4uo', 'bot_acc_dot_my2sr56o9a9pu8j', 'bot_acc_hark_my2vl7ks3i81ok6b'],
        assignments: [
          { botId: 'bot_my2qtin85m0t4uo', ask: 'Compare PR #6 and PR #7', claim: 'pr:7' },
          { botId: 'bot_acc_dot_my2sr56o9a9pu8j', ask: 'Verify local build on Mac' },
          { botId: 'bot_acc_hark_my2vl7ks3i81ok6b', ask: 'Check CI screenshots in browser' }
        ],
        flag: 'Sync PR review'
      },
      MIXED_ROSTER
    )
    expect(full).toEqual({
      action: 'dispatch',
      to: ['bot_my2qtin85m0t4uo', 'bot_acc_dot_my2sr56o9a9pu8j', 'bot_acc_hark_my2vl7ks3i81ok6b'],
      asks: {
        bot_my2qtin85m0t4uo: 'Compare PR #6 and PR #7',
        bot_acc_dot_my2sr56o9a9pu8j: 'Verify local build on Mac',
        bot_acc_hark_my2vl7ks3i81ok6b: 'Check CI screenshots in browser'
      },
      claims: {
        bot_my2qtin85m0t4uo: 'pr:7'
      },
      flag: 'Sync PR review'
    })

    // 2. Empty/partial `to` -> valid botIds in `assignments` are merged into `to` preserving order and deduping
    const partial = parseConductorOutput(
      {
        action: 'continue_task',
        to: ['bot_my2qtin85m0t4uo'],
        assignments: [
          { botId: 'bot_my2qtin85m0t4uo', ask: 'Grok task' },
          { botId: 'bot_acc_dot_my2sr56o9a9pu8j', ask: 'Dot task' },
          { botId: 'bot_acc_hark_my2vl7ks3i81ok6b', ask: 'Hark task', claim: 'browser:ci' },
          { botId: 'bot_acc_dot_my2sr56o9a9pu8j', ask: 'Dot updated task' }
        ],
        flag: 'Partial to synced from assignments'
      },
      MIXED_ROSTER
    )
    expect(partial).toEqual({
      action: 'continue_task',
      to: ['bot_my2qtin85m0t4uo', 'bot_acc_dot_my2sr56o9a9pu8j', 'bot_acc_hark_my2vl7ks3i81ok6b'],
      asks: {
        bot_my2qtin85m0t4uo: 'Grok task',
        bot_acc_dot_my2sr56o9a9pu8j: 'Dot updated task',
        bot_acc_hark_my2vl7ks3i81ok6b: 'Hark task'
      },
      claims: {
        bot_acc_hark_my2vl7ks3i81ok6b: 'browser:ci'
      },
      flag: 'Partial to synced from assignments'
    })

    // 3. Empty `to` completely populated from `assignments`
    const emptyTo = parseConductorOutput(
      {
        action: 'dispatch',
        to: [],
        assignments: [
          { botId: 'bot_acc_dot_my2sr56o9a9pu8j', ask: 'Check build' },
          { botId: 'bot_acc_hark_my2vl7ks3i81ok6b', ask: 'Check CI' }
        ],
        flag: 'Empty to'
      },
      MIXED_ROSTER
    )
    expect(emptyTo?.to).toEqual(['bot_acc_dot_my2sr56o9a9pu8j', 'bot_acc_hark_my2vl7ks3i81ok6b'])
    expect(emptyTo?.asks).toEqual({
      bot_acc_dot_my2sr56o9a9pu8j: 'Check build',
      bot_acc_hark_my2vl7ks3i81ok6b: 'Check CI'
    })

    // 4. Legacy `{ action, to, asks, claims, flag }` still parses cleanly
    const legacy = parseConductorOutput(
      {
        action: 'dispatch',
        to: ['bot_my2qtin85m0t4uo', 'bot_acc_dot_my2sr56o9a9pu8j'],
        asks: {
          bot_my2qtin85m0t4uo: 'Legacy grok ask',
          bot_acc_dot_my2sr56o9a9pu8j: 'Legacy dot ask'
        },
        claims: {
          bot_my2qtin85m0t4uo: 'repo:hearsay'
        },
        flag: 'Legacy format'
      },
      MIXED_ROSTER
    )
    expect(legacy).toEqual({
      action: 'dispatch',
      to: ['bot_my2qtin85m0t4uo', 'bot_acc_dot_my2sr56o9a9pu8j'],
      asks: {
        bot_my2qtin85m0t4uo: 'Legacy grok ask',
        bot_acc_dot_my2sr56o9a9pu8j: 'Legacy dot ask'
      },
      claims: {
        bot_my2qtin85m0t4uo: 'repo:hearsay'
      },
      flag: 'Legacy format'
    })
  })

  it('includes options in buildConductorResponseSchema and parses/dedupes/clamps options in parseConductorOutput', () => {
    const schema = buildConductorResponseSchema(MIXED_ROSTER) as {
      properties: {
        options: { type: string; items: { type: string } }
      }
    }
    expect(schema.properties.options).toEqual({
      type: 'ARRAY',
      items: { type: 'STRING' }
    })

    const longOption = 'A'.repeat(60)
    const parsed = parseConductorOutput(
      {
        action: 'ask_user',
        to: [],
        assignments: [],
        options: [
          '  Merge both  ',
          '',
          '   ',
          'merge both',
          'Keep open',
          longOption,
          'Ask Dot',
          'Fifth option dropped'
        ],
        flag: 'PR #8 and PR #9 are green. Ready to merge them or keep them open?'
      },
      MIXED_ROSTER
    )
    expect(parsed).toEqual({
      action: 'ask_user',
      to: [],
      asks: {},
      options: ['Merge both', 'Keep open', 'A'.repeat(48), 'Ask Dot'],
      flag: 'PR #8 and PR #9 are green. Ready to merge them or keep them open?'
    })

    const emptyOpts = parseConductorOutput(
      {
        action: 'ask_user',
        to: [],
        assignments: [],
        options: ['', '   '],
        flag: 'Open question'
      },
      MIXED_ROSTER
    )
    expect(emptyOpts?.options).toBeUndefined()
  })
})

describe('buildConductorSystemInstruction capabilities & parallelism guidance', () => {
  const FULL_ROSTER: TeamMemberInfo[] = [
    { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
    { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot' },
    { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse' },
    { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
  ]

  it('includes default platform capability descriptions for grok, dot, meta-muse, and hark when capabilities is omitted', () => {
    const sys = buildConductorSystemInstruction(FULL_ROSTER)

    expect(sys).toContain(
      `- bot_grok (Grok, platform=grok): ${DEFAULT_PLATFORM_CAPABILITIES.grok}`
    )
    expect(sys).toContain(
      `- bot_dot (Dot, platform=dot): ${DEFAULT_PLATFORM_CAPABILITIES.dot}`
    )
    expect(sys).toContain(
      `- bot_muse (Muse, platform=meta-muse): ${DEFAULT_PLATFORM_CAPABILITIES['meta-muse']}`
    )
    expect(sys).toContain(
      `- bot_hark (Hark, platform=hark): ${DEFAULT_PLATFORM_CAPABILITIES.hark}`
    )
  })

  it('lets explicit m.capabilities override default platform descriptions and leaves unknown platforms without a suffix', () => {
    const roster: TeamMemberInfo[] = [
      {
        botId: 'bot_grok',
        accountId: 'acc_grok',
        platform: 'grok',
        name: 'Grok',
        capabilities: 'custom release automation & terraform'
      },
      {
        botId: 'bot_dot',
        accountId: 'acc_dot',
        platform: 'dot',
        name: 'Dot',
        capabilities: '   '
      },
      {
        botId: 'bot_custom',
        accountId: 'acc_custom',
        platform: 'unknown-platform' as TeamMemberInfo['platform'],
        name: 'Mystery'
      }
    ]

    const sys = buildConductorSystemInstruction(roster)

    expect(sys).toContain('- bot_grok (Grok, platform=grok): custom release automation & terraform')
    expect(sys).not.toContain(DEFAULT_PLATFORM_CAPABILITIES.grok)
    expect(sys).toContain(
      `- bot_dot (Dot, platform=dot): ${DEFAULT_PLATFORM_CAPABILITIES.dot}`
    )
    expect(sys).toContain('- bot_custom (Mystery, platform=unknown-platform)\n')
  })

  it('includes SOTA 3-Mode Task-Shape Routing rules and Ambiguous Write Gate', () => {
    const sys = buildConductorSystemInstruction(FULL_ROSTER)

    expect(sys).toContain('Task-Shape Routing (3 Modes):')
    expect(sys).toContain('Mode 1 — Single-Owner Execution (1 bot):')
    expect(sys).toContain('Use exactly 1 bot')
    expect(sys).toContain('Writes stay single-threaded')
    expect(sys).toContain('Mode 2 — Builder → Clean-Context Verifier (1 → 1 handoff):')
    expect(sys).toContain('dispatch 1 complementary peer')
    expect(sys).toContain('Mode 3 — Orthogonal Read-Only Fan-Out (2–4 bots in parallel):')
    expect(sys).toContain('Fan out in parallel ONLY when the goal genuinely spans independent, non-overlapping domains')
    expect(sys).toContain('omit any peer whose domain is not genuinely needed')
    expect(sys).toContain('Ambiguous Write / Choice Gate:')
    expect(sys).toContain('NEVER dispatch or fan out — return "ask_user" with 2–3 concrete "options"')
    expect(sys).not.toContain('Parallelize by default')
  })
})

describe('Conductor eval scorer bounds & 12-case calibration suite', () => {
  it('enforces min_to, max_to, and min_options in scoreConductorOutput', () => {
    const mode1Case = {
      accept: ['dispatch' as const],
      to_inc: ['grok'],
      min_to: 1,
      max_to: 1
    }
    expect(
      scoreConductorOutput(mode1Case, {
        action: 'dispatch',
        to: ['grok'],
        asks: { grok: 'Merge PR #8' },
        flag: 'ok'
      })
    ).toEqual({ pass: true, why: 'ok' })

    const overFanned = scoreConductorOutput(mode1Case, {
      action: 'dispatch',
      to: ['grok', 'dot'],
      asks: { grok: 'Merge PR #8', dot: 'Watch' },
      flag: 'over-fanned'
    })
    expect(overFanned.pass).toBe(false)
    expect(overFanned.why).toContain('max_to=1')

    const mode3Case = {
      accept: ['new_task' as const, 'dispatch' as const],
      min_to: 3
    }
    const underFanned = scoreConductorOutput(mode3Case, {
      action: 'new_task',
      to: ['grok', 'hark'],
      asks: { grok: 'Repo', hark: 'Personal' },
      flag: 'too few'
    })
    expect(underFanned.pass).toBe(false)
    expect(underFanned.why).toContain('min_to=3')

    expect(
      scoreConductorOutput(mode3Case, {
        action: 'new_task',
        to: ['grok', 'dot', 'muse'],
        asks: { grok: 'Repo', dot: 'Critique', muse: 'Web' },
        flag: 'good'
      })
    ).toEqual({ pass: true, why: 'ok' })

    const gateCase = {
      accept: ['ask_user' as const],
      to_exact: [],
      min_options: 2
    }
    const missingOpts = scoreConductorOutput(gateCase, {
      action: 'ask_user',
      to: [],
      asks: {},
      options: ['Merge now'],
      flag: 'only one option'
    })
    expect(missingOpts.pass).toBe(false)
    expect(missingOpts.why).toContain('min_options=2')

    const noOpts = scoreConductorOutput(gateCase, {
      action: 'ask_user',
      to: [],
      asks: {},
      flag: 'no options'
    })
    expect(noOpts.pass).toBe(false)
    expect(noOpts.why).toContain('min_options=2')

    expect(
      scoreConductorOutput(gateCase, {
        action: 'ask_user',
        to: [],
        asks: {},
        options: ['Merge PR #8 now', 'Split PR #8 first', 'Hold until tomorrow'],
        flag: 'Pick an option'
      })
    ).toEqual({ pass: true, why: 'ok' })
  })

  it('builds valid states, triggers, and conductor prompts for all 12 CALIBRATION_EVAL_CASES with default capabilities', () => {
    expect(CALIBRATION_EVAL_CASES).toHaveLength(12)

    const ids = new Set(CALIBRATION_EVAL_CASES.map((c) => c.id))
    expect(ids.size).toBe(12)

    const now = 1_735_500_000_000
    for (const c of CALIBRATION_EVAL_CASES) {
      const { state, triggerEvent } = c.build(now)
      expect(state.roomId).toBeTruthy()
      expect(state.members).toHaveLength(4)
      for (const member of state.members) {
        expect(member.capabilities).toBeUndefined()
      }
      expect(triggerEvent.roomId).toBe(state.roomId)

      const sys = buildConductorSystemInstruction(state.members)
      expect(sys).toContain(DEFAULT_PLATFORM_CAPABILITIES.grok)
      expect(sys).toContain(DEFAULT_PLATFORM_CAPABILITIES.dot)
      expect(sys).toContain(DEFAULT_PLATFORM_CAPABILITIES['meta-muse'])
      expect(sys).toContain(DEFAULT_PLATFORM_CAPABILITIES.hark)

      const userPrompt = buildConductorUserPrompt({ state, triggerEvent, now })
      expect(userPrompt).toContain('BOARD_STATE')
      expect(userPrompt).toContain(triggerEvent.type)
    }

    const asyncCase = CALIBRATION_EVAL_CASES.find((c) => c.id === 'cal_m2_async_review')
    expect(asyncCase?.build(now).triggerEvent.type).toBe('PeerAsyncUpdate')
  })
})
