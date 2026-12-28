import type { MuseMainEvent } from '@shared/ipc'
import { hasInFlightTools, runningToolActivityLabel, type TeamCancelTurnCommand, type TeamExecuteTurnCommand, type TeamMemberInfo } from '@shared/teamEngine'
import { randomUUID } from 'node:crypto'
import type { TeamExecutorSink } from './harkExecutor'

export type MuseTurnEvent = MuseMainEvent & { sendId?: string; sessionId?: string }
type StreamEvent = Extract<MuseMainEvent, { type: 'stream' }>

export interface MuseTeamSendRequest {
  accountId: string
  sessionId?: string
  conversationId: string
  sendId: string
  text: string
}

export interface MuseTurnDriver {
  hasWorkspaceTools(roomId: string): Promise<boolean>
  isAccountBusy(accountId: string): boolean
  /** Authoritative terminal RPC, not the first message or a quiet-time result. */
  send(req: MuseTeamSendRequest, onEvent: (event: MuseTurnEvent) => void, signal: AbortSignal): Promise<{ sessionId?: string }>
}

interface ActiveTurn {
  cmd: TeamExecuteTurnCommand
  controller: AbortController
}

const usable = (event: StreamEvent) => Boolean(event.text.trim() || event.media?.length || event.widgets?.length || event.richWidgets?.length)

/** Owns a Muse turn in main, independent of renderer listeners. */
export class MainMuseTeamExecutor {
  private readonly active = new Map<string, ActiveTurn>()

  constructor(private readonly driver: MuseTurnDriver, private readonly sink: Pick<TeamExecutorSink, 'adapterEvent'>) {}

  async canRun(cmd: TeamExecuteTurnCommand): Promise<boolean> {
    try {
      return !(await this.driver.hasWorkspaceTools(cmd.roomId))
    } catch {
      return false
    }
  }

  isBusy(member: TeamMemberInfo): boolean {
    return [...this.active.values()].some((turn) => turn.cmd.member.accountId === member.accountId)
  }

  hasAttempt(attemptId: string): boolean { return this.active.has(attemptId) }
  get activeCount(): number { return this.active.size }

  dispatch(cmd: TeamExecuteTurnCommand): { accepted: boolean; error?: string } {
    if (this.active.has(cmd.attemptId)) return { accepted: true }
    if (this.isBusy(cmd.member) || this.driver.isAccountBusy(cmd.member.accountId)) {
      return { accepted: false, error: `@${cmd.member.name} is busy with another active turn` }
    }
    const turn = { cmd, controller: new AbortController() }
    this.active.set(cmd.attemptId, turn)
    void this.run(turn)
    return { accepted: true }
  }

  cancel(cmd: Pick<TeamCancelTurnCommand, 'attemptId'>): boolean {
    const turn = this.active.get(cmd.attemptId)
    if (!turn) return false
    turn.controller.abort()
    // Retain the lease until the driver's cancellation settles, preventing a replacement turn
    // from racing an account-wide cancellation while the old turn is being aborted.
    return true
  }

  cancelAll(): void {
    for (const turn of this.active.values()) turn.controller.abort()
  }

  private async run(turn: ActiveTurn): Promise<void> {
    const { cmd, controller } = turn
    const { signal } = controller
    const sendId = randomUUID()
    const conversationId = `team-turn-${cmd.attemptId}` // isolates room from personal Muse session.
    const base = { roomId: cmd.roomId, taskId: cmd.taskId, epoch: cmd.epoch, attemptId: cmd.attemptId, botId: cmd.member.botId }
    const bubbles = new Map<string, StreamEvent>()
    const published = new Map<string, string>()
    let sessionId = cmd.member.sessionId

    const heartbeat = (activityLabel?: string) => {
      this.sink.adapterEvent({ type: 'heartbeat', ...base, ...(activityLabel ? { activityLabel: activityLabel.slice(0, 120) } : {}) })
    }

    try {
      const result = await this.driver.send({
        accountId: cmd.member.accountId, sessionId, conversationId, sendId, text: cmd.prompt
      }, (event) => {
        if (signal.aborted || !('accountId' in event) || event.accountId !== cmd.member.accountId || event.sendId !== sendId) return
        if (event.type === 'sent') {
          if (event.sessionId) sessionId = event.sessionId
          heartbeat('Sent')
        } else if (event.type === 'activity') {
          heartbeat(event.activityText || event.activityCode)
        } else if (event.type === 'stream' && event.conversationId === conversationId) {
          if (event.sessionId) sessionId = event.sessionId
          heartbeat(runningToolActivityLabel(event.tools))
          bubbles.set(event.messageId, event)
          // A closed bubble is not a closed turn. Preserve stable IDs and publish as interim.
          if (event.done && event.text.trim() && published.get(event.messageId) !== event.text) {
            published.set(event.messageId, event.text)
            this.sink.adapterEvent({
              type: 'interim', ...base, botName: cmd.member.name, messageId: event.messageId,
              text: event.text.trim(), lifecycle: 'interim', ...(sessionId ? { sessionId } : {})
            })
          }
        }
      }, signal)
      if (signal.aborted) return
      sessionId = result.sessionId ?? sessionId
      const events = [...bubbles.values()]
      const tools = events.flatMap((ev) => ev.tools ?? [])
      if (events.some((ev) => !ev.done) || hasInFlightTools(tools)) {
        throw new Error('Muse settled without closing every bubble and tool')
      }
      const all = events.filter(usable)
      if (!all.length) throw new Error('Muse completed without a result')
      const media = all.flatMap((ev) => ev.media ?? [])
      const widgets = all.flatMap((ev) => ev.widgets ?? [])
      const richWidgets = all.flatMap((ev) => ev.richWidgets ?? [])
      this.sink.adapterEvent({
        type: 'completed', ...base, botName: cmd.member.name, messageId: all.at(-1)!.messageId,
        text: all.map((ev) => ev.text.trim()).filter(Boolean).join('\n\n'), lifecycle: 'completed',
        ...(sessionId ? { sessionId } : {}), ...(tools.length ? { tools } : {}),
        ...(media.length ? { media } : {}), ...(widgets.length ? { widgets } : {}),
        ...(richWidgets.length ? { richWidgets } : {})
      })
    } catch (error) {
      if (!signal.aborted) this.sink.adapterEvent({
        type: 'failed', ...base, botName: cmd.member.name,
        error: error instanceof Error ? error.message : String(error), reason: 'error'
      })
    } finally {
      if (this.active.get(cmd.attemptId) === turn) this.active.delete(cmd.attemptId)
    }
  }
}
