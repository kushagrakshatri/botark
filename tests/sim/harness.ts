import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ConductorOutput,
  TeamCancelTurnCommand,
  TeamExecuteTurnCommand,
  TeamMemberInfo,
  TeamRoomState
} from '@shared/teamEngine'
import { MockConductor, type MockConductorHandler } from '../../src/main/team/conductor'
import { TeamEngine, type TeamAdapterTransport, type TeamEngineConfig } from '../../src/main/team/engine'
import { JsonlEventLog, MemoryEventLog, type TeamEventLog } from '../../src/main/team/eventLog'
import type { HardRuleConfig } from '../../src/main/team/validator'

export const SIM_ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', capabilities: 'Gmail, web, routines' },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', capabilities: 'Code, GitHub' },
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', capabilities: 'Research, artifacts' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', capabilities: 'WhatsApp, myAT&T, Mac' }
]

export interface ScriptedAdapterRecord {
  cmd: TeamExecuteTurnCommand
  cancelled: boolean
}

/**
 * Controllable fault-injection mock adapter transport for deterministic simulation.
 * Supports manual interim/heartbeat/completed/crash/empty/duplicate/late/stale emissions.
 */
export class SimAdapterTransport implements TeamAdapterTransport {
  readonly dispatches: ScriptedAdapterRecord[] = []
  readonly cancellations: TeamCancelTurnCommand[] = []
  readonly unavailableBotIds = new Set<string>()
  readonly busyBotIds = new Set<string>()
  private readonly onDispatchHooks: Array<(cmd: TeamExecuteTurnCommand) => Promise<void> | void> = []
  private nextDispatchError?: { botId?: string; error: string }
  private engine?: TeamEngine

  attachEngine(engine: TeamEngine): void {
    this.engine = engine
  }

  onDispatch(fn: (cmd: TeamExecuteTurnCommand) => Promise<void> | void): void {
    this.onDispatchHooks.push(fn)
  }

  failNextDispatch(error: string, botId?: string): void {
    this.nextDispatchError = { botId, error }
  }

  isMemberAvailable(member: TeamMemberInfo): boolean {
    return !this.unavailableBotIds.has(member.botId)
  }

  isMemberBusy(member: TeamMemberInfo): boolean {
    return this.busyBotIds.has(member.botId)
  }

  async dispatchTurn(cmd: TeamExecuteTurnCommand): Promise<{ accepted?: boolean; error?: string }> {
    if (
      this.nextDispatchError &&
      (!this.nextDispatchError.botId || this.nextDispatchError.botId === cmd.member.botId)
    ) {
      const err = this.nextDispatchError.error
      this.nextDispatchError = undefined
      throw new Error(err)
    }
    this.dispatches.push({ cmd, cancelled: false })
    for (const hook of this.onDispatchHooks) {
      await hook(cmd)
    }
    return { accepted: true }
  }

  async cancelTurn(cmd: TeamCancelTurnCommand): Promise<boolean> {
    this.cancellations.push(cmd)
    for (const rec of this.dispatches) {
      if (rec.cmd.attemptId === cmd.attemptId) rec.cancelled = true
    }
    return true
  }

  latestFor(botId: string): TeamExecuteTurnCommand {
    const rec = [...this.dispatches].reverse().find((d) => d.cmd.member.botId === botId)
    if (!rec) throw new Error(`No dispatch recorded for bot ${botId}`)
    return rec.cmd
  }

  async emitInterim(
    cmd: TeamExecuteTurnCommand,
    text: string,
    lifecycle: 'interim' | 'unknown' = 'interim',
    messageId?: string
  ): Promise<TeamRoomState> {
    return this.engine!.handleAdapterEvent({
      type: 'interim',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      messageId: messageId ?? `interim_${cmd.attemptId}_${Date.now()}`,
      text,
      lifecycle
    })
  }

  async emitHeartbeat(cmd: TeamExecuteTurnCommand, activityLabel?: string): Promise<TeamRoomState> {
    return this.engine!.handleAdapterEvent({
      type: 'heartbeat',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      ...(activityLabel ? { activityLabel } : {})
    })
  }

  async emitCompleted(
    cmd: TeamExecuteTurnCommand,
    text: string,
    opts?: {
      lifecycle?: 'completed' | 'unknown'
      messageId?: string
      artifacts?: string[]
      media?: unknown[]
      widgets?: unknown[]
      richWidgets?: unknown[]
      tools?: unknown[]
    }
  ): Promise<TeamRoomState> {
    return this.engine!.handleAdapterEvent({
      type: 'completed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      messageId: opts?.messageId ?? `msg_${cmd.attemptId}`,
      text,
      lifecycle: opts?.lifecycle ?? 'completed',
      ...(opts?.artifacts ? { artifacts: opts.artifacts } : {}),
      ...(opts?.media ? { media: opts.media } : {}),
      ...(opts?.widgets ? { widgets: opts.widgets } : {}),
      ...(opts?.richWidgets ? { richWidgets: opts.richWidgets } : {}),
      ...(opts?.tools ? { tools: opts.tools } : {})
    })
  }

  async emitCrash(cmd: TeamExecuteTurnCommand, error = 'Adapter crashed mid-turn'): Promise<TeamRoomState> {
    return this.engine!.handleAdapterEvent({
      type: 'failed',
      roomId: cmd.roomId,
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: cmd.member.botId,
      botName: cmd.member.name,
      error,
      reason: 'crash'
    })
  }
}

export interface SimWorld {
  roomId: string
  clock: { now: number; advance: (ms: number) => void }
  eventLog: TeamEventLog
  conductor: MockConductor
  transport: SimAdapterTransport
  engine: TeamEngine
  restartEngine: (nextConductor?: MockConductor) => TeamEngine
  cleanup: () => void
}

export async function createSimWorld(options: {
  roomId?: string
  decisions?: Array<ConductorOutput | Error | MockConductorHandler> | MockConductorHandler
  useJsonl?: boolean
  roster?: TeamMemberInfo[]
  config?: Partial<Omit<TeamEngineConfig, 'now' | 'reapIntervalMs' | 'hardRules'>> & {
    hardRules?: Partial<HardRuleConfig>
  }
} = {}): Promise<SimWorld> {
  const roomId = options.roomId ?? 'sim_room'
  let currentNow = 100_000
  const clock = {
    get now() {
      return currentNow
    },
    set now(v: number) {
      currentNow = v
    },
    advance(ms: number) {
      currentNow += ms
    }
  }

  let tempDir: string | undefined
  let eventLog: TeamEventLog
  if (options.useJsonl) {
    tempDir = mkdtempSync(join(tmpdir(), 'botark-sim-'))
    eventLog = new JsonlEventLog(tempDir)
  } else {
    eventLog = new MemoryEventLog()
  }

  const conductor = new MockConductor(options.decisions)
  const transport = new SimAdapterTransport()

  let seqId = 0
  const makeId = (prefix: string) => `${prefix}_${++seqId}`

  const buildEngine = (log: TeamEventLog, cond: MockConductor) => {
    const eng = new TeamEngine({
      eventLog: log,
      conductor: cond,
      transport,
      config: {
        reapIntervalMs: 0,
        now: () => currentNow,
        createId: makeId,
        ...options.config
      }
    })
    transport.attachEngine(eng)
    return eng
  }

  let engine = buildEngine(eventLog, conductor)
  await engine.syncRoster(roomId, options.roster ?? SIM_ROSTER)

  const world: SimWorld = {
    roomId,
    clock,
    eventLog,
    conductor,
    transport,
    get engine() {
      return engine
    },
    restartEngine(nextConductor?: MockConductor) {
      engine.dispose()
      const reloadedLog = tempDir ? new JsonlEventLog(tempDir) : eventLog
      engine = buildEngine(reloadedLog, nextConductor ?? conductor)
      return engine
    },
    cleanup() {
      engine.dispose()
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true })
        tempDir = undefined
      }
    }
  }

  return world
}

export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}
