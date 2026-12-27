import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamMemberInfo } from '@shared/teamEngine'
import { AgyCliConductor, DEFAULT_AGY_BINARY_PATH, extractAgyCliPayload } from './agyCliConductor'
import { MockConductor } from './conductor'
import {
  createConductorProvider,
  loadConductorSettings,
  saveConductorSettings
} from './conductorSettings'
import { TeamEngine } from './engine'
import { MemoryEventLog } from './eventLog'
import { DEFAULT_CONDUCTOR_MODEL, GeminiConductorProvider } from './geminiConductor'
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
