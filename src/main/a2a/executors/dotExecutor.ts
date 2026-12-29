import type { DotRpcResponse, MuseMediaPartView, MuseRichWidgetView, MuseToolCallView } from '@shared/ipc'
import type { DotTurnEvent } from '@shared/dotTarget'
import { hasInFlightTools, runningToolActivityLabel, type TeamCancelTurnCommand, type TeamExecuteTurnCommand, type TeamMemberInfo } from '@shared/teamEngine'
import type { TeamExecutorSink } from './harkExecutor'

/** The Dot `sendMessage` request a team turn makes (same fields the renderer DotAdapter sends). */
export interface DotTeamSendRequest {
  accountId: string
  botId: string
  roomId?: string
  turnId: string
  text: string
}

/** Main-process Dot primitives (real one in dotDriver.ts; fakes in tests). */
export interface DotTurnDriver {
  /** Whether the room's workspace advertises [TOOL] tools (those turns stay on the renderer path, which owns the approval UI). */
  hasWorkspaceTools(roomId: string): Promise<boolean>
  /** Any Dot turn (team or direct chat) currently running on this account. */
  isAccountBusy(accountId: string): boolean
  /** Runs one Dot turn; `onEvent` receives this turn's stream/activity events until the RPC settles. */
  send(req: DotTeamSendRequest, onEvent: (ev: DotTurnEvent) => void): Promise<DotRpcResponse>
  cancel(accountId: string, turnId: string): Promise<void>
}

interface DotReplyShape {
  id: string
  text?: string
  content?: string
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
}

interface DotSendResult {
  mode?: 'dot' | 'native'
  roomId?: string
  threadId?: string
  replies?: DotReplyShape[]
  reply?: DotReplyShape | null
}

interface Bubble {
  text: string
  /** Emitted to the room as interim (Dot still busy); becomes final on the terminal RPC result. */
  interim: boolean
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
  richWidgets?: MuseRichWidgetView[]
}

interface ActiveTurn {
  cmd: TeamExecuteTurnCommand
  turnId: string
  controller: AbortController
}

const dotId = (id: string): string => (id.startsWith('dot_') ? id : `dot_${id}`)
const hasContent = (b: Pick<Bubble, 'text' | 'media' | 'richWidgets' | 'tools'>): boolean =>
  Boolean(b.text.trim() || b.media?.length || b.richWidgets?.length || b.tools?.length)

export interface DotExecutorSink extends Pick<TeamExecutorSink, 'adapterEvent'> {
  requestApproval?: (params: {
    roomId: string
    ownerBotId: string
    ownerName: string
    summary: string
    actionLabel?: string
    approvalId?: string
  }) => void
}

/**
 * Runs Dot team turns in the main process, so a renderer reload (Cmd+R) cannot drop them.
 * Same lifecycle rules as the renderer DotAdapter: a stream "done" while Dot is still busy is
 * interim; Dot's sendMessage RPC resolving is the turn's terminal signal, which completes every
 * bubble (interim ones keep their id). Heartbeats come only from real Dot activity, never a timer.
 */
export class MainDotTeamExecutor {
  private readonly active = new Map<string, ActiveTurn>()
  private turnSeq = 0

  constructor(
    private readonly driver: DotTurnDriver,
    private readonly sink: DotExecutorSink
  ) {}

  /** Turns whose room has workspace tools stay on the renderer path ([TOOL] hops need the approval UI). */
  async canRun(cmd: TeamExecuteTurnCommand): Promise<boolean> {
    try {
      return !(await this.driver.hasWorkspaceTools(cmd.roomId))
    } catch {
      return false
    }
  }

  isBusy(member: TeamMemberInfo): boolean {
    for (const turn of this.active.values()) {
      if (turn.cmd.member.accountId === member.accountId) return true
    }
    return false
  }

  hasAttempt(attemptId: string): boolean {
    return this.active.has(attemptId)
  }

  get activeCount(): number {
    return this.active.size
  }

  dispatch(cmd: TeamExecuteTurnCommand): { accepted: boolean; error?: string } {
    if (this.active.has(cmd.attemptId)) return { accepted: true }
    if (this.isBusy(cmd.member) || this.driver.isAccountBusy(cmd.member.accountId)) {
      return { accepted: false, error: `@${cmd.member.name} is busy with another active turn` }
    }
    const turn: ActiveTurn = { cmd, turnId: `dot_turn_team_${cmd.attemptId}_${++this.turnSeq}`, controller: new AbortController() }
    this.active.set(cmd.attemptId, turn)
    void this.run(turn)
    return { accepted: true }
  }

  cancel(cmd: Pick<TeamCancelTurnCommand, 'attemptId'>): boolean {
    const turn = this.active.get(cmd.attemptId)
    if (!turn) return false
    this.abort(turn)
    return true
  }

  cancelAll(): void {
    for (const turn of [...this.active.values()]) this.abort(turn)
  }

  private abort(turn: ActiveTurn): void {
    if (turn.controller.signal.aborted) return
    turn.controller.abort()
    this.active.delete(turn.cmd.attemptId)
    void this.driver.cancel(turn.cmd.member.accountId, turn.turnId).catch(() => undefined)
  }

  private async run(turn: ActiveTurn): Promise<void> {
    const { cmd, controller } = turn
    const signal = controller.signal
    const base = { roomId: cmd.roomId, taskId: cmd.taskId, epoch: cmd.epoch, attemptId: cmd.attemptId, botId: cmd.member.botId }
    const bubbles = new Map<string, Bubble>()
    const order: string[] = []
    /** Text each bubble was last posted to the room with as its own interim. */
    const posted = new Map<string, string>()
    const requestedApprovals = new Set<string>()
    let sessionId = cmd.member.sessionId

    const heartbeat = (activityLabel?: string): void => {
      if (signal.aborted) return
      this.sink.adapterEvent({ type: 'heartbeat', ...base, ...(activityLabel ? { activityLabel: activityLabel.slice(0, 120) } : {}) })
    }
    const upsert = (id: string, b: Bubble): void => {
      if (!bubbles.has(id)) order.push(id)
      bubbles.set(id, b)
    }

    const onEvent = (ev: DotTurnEvent): void => {
      if (signal.aborted) return
      if (ev.roomId && !sessionId) sessionId = ev.roomId
      if (ev.type === 'sent') return heartbeat('Sent')
      if (ev.type === 'activity') {
        if (ev.busy) heartbeat(ev.activityText || ev.activityCode)
        return
      }
      if (ev.type !== 'stream') return
      const id = dotId(ev.messageId)
      if (ev.requiresApproval && this.sink.requestApproval) {
        const approvalId = ev.approvalWidgetId ? `dot_appr_${ev.approvalWidgetId}` : `dot_appr_${id}`
        if (!requestedApprovals.has(approvalId)) {
          requestedApprovals.add(approvalId)
          this.sink.requestApproval({
            roomId: cmd.roomId,
            ownerBotId: cmd.member.botId,
            ownerName: cmd.member.name,
            summary: (ev.text ?? '').trim() || `${cmd.member.name} requires approval in Dot`,
            actionLabel: 'Approve in Dot',
            approvalId
          })
        }
      }
      const keepBusy = Boolean(ev.stillBusy) || hasInFlightTools(ev.tools)
      heartbeat(ev.requiresApproval ? 'Waiting for approval' : runningToolActivityLabel(ev.tools))
      if (!ev.done) return
      const b: Bubble = {
        text: (ev.text ?? '').trim(),
        interim: keepBusy,
        ...(ev.tools?.length ? { tools: ev.tools } : {}),
        ...(ev.media?.length ? { media: ev.media } : {}),
        ...(ev.richWidgets?.length ? { richWidgets: ev.richWidgets } : {})
      }
      if (!hasContent(b)) return
      upsert(id, b)
      if (keepBusy && b.text && posted.get(id) !== b.text) {
        posted.set(id, b.text)
        this.sink.adapterEvent({
          type: 'interim',
          ...base,
          botName: cmd.member.name,
          messageId: id,
          text: b.text,
          lifecycle: 'interim',
          ...(sessionId ? { sessionId } : {})
        })
      }
    }

    try {
      const res = await this.driver.send(
        {
          accountId: cmd.member.accountId,
          // Same ephemeral bot id the renderer path used (`team-turn-<attempt>`), so Dot never pins it.
          botId: `team-turn-${cmd.attemptId}`,
          ...(cmd.member.sessionId ? { roomId: cmd.member.sessionId } : {}),
          turnId: turn.turnId,
          text: cmd.prompt
        },
        onEvent
      )
      if (signal.aborted) return
      if (!res.ok) {
        this.sink.adapterEvent({
          type: 'failed',
          ...base,
          botName: cmd.member.name,
          error: res.message || `Dot RPC failed (${res.status})`,
          reason: res.status === 401 ? 'unavailable' : 'error'
        })
        return
      }
      const data = (res.data ?? {}) as DotSendResult
      const resolvedSession = data.mode === 'native' ? data.threadId : data.roomId || data.threadId
      if (resolvedSession) sessionId = resolvedSession

      // Terminal result: its replies carry the final text of every bubble.
      const finals = Array.isArray(data.replies) && data.replies.length > 0 ? data.replies : data.reply ? [data.reply] : []
      for (const r of finals) {
        const b: Bubble = {
          text: (r.text ?? r.content ?? '').trim(),
          interim: false,
          ...(r.tools?.length ? { tools: r.tools } : {}),
          ...(r.media?.length ? { media: r.media } : {})
        }
        const id = dotId(r.id)
        if (hasContent(b)) upsert(id, b)
        else if (bubbles.has(id)) bubbles.get(id)!.interim = false
      }

      const all = order.map((id) => [id, bubbles.get(id)!] as const).filter(([, b]) => hasContent(b))
      const rawTools = all.flatMap(([, b]) => b.tools ?? [])
      const hasUsableContent = all.some(
        ([, b]) => Boolean(b.text.trim() || b.media?.length || b.richWidgets?.length)
      )
      if (hasInFlightTools(rawTools) && !hasUsableContent) {
        this.sink.adapterEvent({
          type: 'failed',
          ...base,
          botName: cmd.member.name,
          error: 'Dot RPC ended with unfinished tools and no reply',
          reason: 'no_output'
        })
        return
      }
      // driver.send resolving is Dot's authoritative terminal RPC signal; normalize any stale
      // running/pending tool status once usable reply content is present so the reply is never lost.
      const tools = hasInFlightTools(rawTools)
        ? rawTools.map((t) => (hasInFlightTools([t]) ? { ...t, status: 'completed' as const } : t))
        : rawTools
      const lastId = all.at(-1)?.[0]
      // The completion takes over the last bubble's id. Bubbles already posted as their own
      // interim stay in the room, so the completion carries only what the room has not shown
      // (live 16:05 att_my7y2lb9pt8pq0s showed bubble 1 twice). A posted bubble whose final
      // text changed is upgraded in place by its own id first.
      for (const [id, b] of all) {
        if (id === lastId || !posted.has(id) || !b.text || posted.get(id) === b.text) continue
        posted.set(id, b.text)
        this.sink.adapterEvent({
          type: 'interim', ...base, botName: cmd.member.name, messageId: id, text: b.text, lifecycle: 'interim',
          ...(sessionId ? { sessionId } : {})
        })
      }
      const text = all.filter(([id]) => id === lastId || !posted.has(id)).map(([, b]) => b.text).filter(Boolean).join('\n\n')
      const media = all.flatMap(([, b]) => b.media ?? [])
      const richWidgets = all.flatMap(([, b]) => b.richWidgets ?? [])
      this.sink.adapterEvent({
        type: 'completed',
        ...base,
        botName: cmd.member.name,
        messageId: lastId ?? `dot_empty_${cmd.attemptId}`,
        text,
        // No output at all -> engine shows "Finished without a result" with Retry/Skip.
        lifecycle: all.length ? 'completed' : 'unknown',
        ...(sessionId ? { sessionId } : {}),
        ...(media.length ? { media } : {}),
        ...(richWidgets.length ? { richWidgets } : {}),
        ...(tools.length ? { tools } : {})
      })
    } catch (err) {
      if (signal.aborted) return
      this.sink.adapterEvent({
        type: 'failed',
        ...base,
        botName: cmd.member.name,
        error: err instanceof Error ? err.message : String(err),
        reason: 'crash'
      })
    } finally {
      if (this.active.get(cmd.attemptId) === turn) this.active.delete(cmd.attemptId)
    }
  }
}
