import { traceHark } from '../../hark/harkWatchTrace'
import type { MuseMediaPartView, MuseRichWidgetView, MuseToolCallView } from '@shared/ipc'
import type { A2aTaskStateJson, BotArkStatusSignal } from '@shared/a2aTypes'
import type { TeamAdapterCallbackEvent, TeamCancelTurnCommand, TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { systemClock, type A2aClock } from '../clock'
import { TaskCompletionCoordinator, type CoordinatorEvent } from '../completionCoordinator'

/** One structured snapshot of a Hark reply message, as the watch loop sees it. */
export interface HarkTurnUpdate {
  messageId: string
  text: string
  /** Hark's own turn-level done (job settled, no running tool, answer after last tool). */
  done: boolean
  /** Whether this specific bubble is still streaming text (`false` for finalized `send_bubble` messages). */
  streaming?: boolean
  activity?: string
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
  richWidgets?: MuseRichWidgetView[]
}

export interface HarkWatchResult {
  outcome: 'completed' | 'cancelled' | 'failed' | 'timed-out'
  error?: string
  final?: HarkTurnUpdate
  /**
   * Raw Hark id of the message the watch was following when it ended. Hark answers with a bubble and
   * then a continuation job, and the watch moves its target along that chain; a re-watch resumes here.
   */
  followedMessageId?: string
}

/** Main-process Hark primitives (real one in harkDriver.ts; fakes in tests). */
export interface HarkTurnDriver {
  createConversation(accountId: string, title: string, signal: AbortSignal): Promise<string>
  workspacePortalSuffix(roomId: string): Promise<string>
  send(
    accountId: string,
    conversationId: string,
    text: string
  ): Promise<{ responseMessageId?: string; userMessageId?: string; redirected?: boolean }>
  watch(
    accountId: string,
    conversationId: string,
    opts: {
      responseMessageId?: string
      /** Set when Hark redirected the send into a running job: follow replies triggered by this user message. */
      triggeredByMessageId?: string
      /** Re-watch after an earlier watch ended without the turn closing; responseMessageId is where that watch left off. */
      resumed?: boolean
      /** The send's own response id, so a resumed watch never takes a reply from an older turn. */
      turnStartMessageId?: string
      timeoutMs: number
      signal: AbortSignal
      onUpdate: (u: HarkTurnUpdate) => void
    }
  ): Promise<HarkWatchResult>
}

/** A2A task status as recorded in the room event log (dual-written next to legacy Peer* events). */
export interface TeamTaskStatusReport {
  roomId: string
  taskId: string
  epoch: number
  attemptId: string
  botId: string
  state: A2aTaskStateJson
  signalKind?: BotArkStatusSignal['kind']
  channel?: string
  final: boolean
}

export interface TeamExecutorSink {
  adapterEvent(ev: TeamAdapterCallbackEvent): void
  taskStatus(ev: TeamTaskStatusReport): void
}

interface Bubble {
  text: string
  closed: boolean
  /** Text as last reported closed; a done update with different text re-closes the bubble. */
  closedText?: string
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
  richWidgets?: MuseRichWidgetView[]
}

interface ActiveTurn {
  cmd: TeamExecuteTurnCommand
  controller: AbortController
  coord: TaskCompletionCoordinator
}

export interface MainHarkTeamExecutorOptions {
  watchTimeoutMs?: number
  heartbeatIntervalMs?: number
  /**
   * How long a turn may go without any sign from Hark (no reply message, no running job,
   * no tool or text update) before it is failed and the account is released. Every re-watch
   * starts with a fresh snapshot, so a live job is observed at least once per watch timeout.
   */
  noSignAfterMs?: number
  /** Re-watch delay after Hark said done but the coordinator is still settling. */
  rewatchDelayMs?: number
  clock?: A2aClock
}

/**
 * Runs Hark team turns entirely in the main process, so a renderer reload (Cmd+R) cannot abort
 * them, and drives completion through TaskCompletionCoordinator (never done while tools run).
 * Results reach the engine through the same callback events the renderer path used.
 */
export class MainHarkTeamExecutor {
  private readonly active = new Map<string, ActiveTurn>()
  private readonly clock: A2aClock

  constructor(
    private readonly driver: HarkTurnDriver,
    private readonly sink: TeamExecutorSink,
    private readonly opts: MainHarkTeamExecutorOptions = {}
  ) {
    this.clock = opts.clock ?? systemClock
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
    if (this.isBusy(cmd.member)) return { accepted: false, error: `@${cmd.member.name} is busy with another active turn` }
    const controller = new AbortController()
    const turn: ActiveTurn = { cmd, controller, coord: undefined as unknown as TaskCompletionCoordinator }
    const bubbles = new Map<string, Bubble>()
    const order: string[] = []
    /** Text each bubble was last posted to the room with as its own interim. */
    const posted = new Map<string, string>()
    let lastStatus: A2aTaskStateJson | undefined
    let failureMessage: string | undefined
    let lastActivity: string | undefined
    let sessionId = cmd.member.sessionId

    const base = { roomId: cmd.roomId, taskId: cmd.taskId, epoch: cmd.epoch, attemptId: cmd.attemptId, botId: cmd.member.botId }

    const emitInterim = (id: string, rawText: string): void => {
      const text = rawText.trim()
      if (!text || posted.get(id) === text) return
      posted.set(id, text)
      this.sink.adapterEvent({
        type: 'interim',
        ...base,
        botName: cmd.member.name,
        messageId: id,
        text,
        lifecycle: 'interim',
        ...(sessionId ? { sessionId } : {})
      })
    }

    const onCoord = (ev: CoordinatorEvent): void => {
      if (ev.type !== 'status') return
      const significant =
        ev.state !== lastStatus ||
        ev.signal?.kind === 'completion_claim_held' ||
        ev.signal?.kind === 'completion_claim_flagged'
      if (significant) {
        lastStatus = ev.state
        this.sink.taskStatus({
          ...base,
          state: ev.state,
          ...(ev.signal ? { signalKind: ev.signal.kind } : {}),
          ...(ev.signal?.kind === 'completion_meta' ? { channel: ev.signal.channel } : {}),
          final: ev.final
        })
      }
      switch (ev.state) {
        case 'TASK_STATE_WORKING':
        case 'TASK_STATE_AUTH_REQUIRED':
        case 'TASK_STATE_INPUT_REQUIRED':
          this.sink.adapterEvent({ type: 'heartbeat', ...base, ...(lastActivity ? { activityLabel: lastActivity } : {}) })
          return
        case 'TASK_STATE_COMPLETED': {
          const closed = order.map((id) => [id, bubbles.get(id)!] as const).filter(([, b]) => b.closed)
          const withContent = closed.filter(([, b]) => b.text.trim() || b.media?.length || b.richWidgets?.length)
          const lastId = (withContent.at(-1) ?? closed.at(-1))?.[0]
          // The completion takes over the last bubble's id, upgrading that interim in place.
          // Earlier bubbles already posted as their own interims stay in the room without being
          // duplicated in the final bubble; if an earlier posted bubble's final text changed,
          // upgrade it in place by its own id first.
          for (const [id, b] of withContent) {
            const t = b.text.trim()
            if (id === lastId || !posted.has(id) || !t || posted.get(id) === t) continue
            emitInterim(id, t)
          }
          const text = withContent
            .filter(([id]) => id === lastId || !posted.has(id))
            .map(([, b]) => b.text.trim())
            .filter(Boolean)
            .join('\n\n')
          const media = closed.flatMap(([, b]) => b.media ?? [])
          const richWidgets = closed.flatMap(([, b]) => b.richWidgets ?? [])
          const tools = closed.flatMap(([, b]) => b.tools ?? [])
          this.sink.adapterEvent({
            type: 'completed',
            ...base,
            botName: cmd.member.name,
            messageId: lastId ?? `hark_${cmd.attemptId}`,
            text,
            lifecycle: 'completed',
            ...(sessionId ? { sessionId } : {}),
            ...(media.length ? { media } : {}),
            ...(richWidgets.length ? { richWidgets } : {}),
            ...(tools.length ? { tools } : {})
          })
          return
        }
        case 'TASK_STATE_FAILED':
        case 'TASK_STATE_REJECTED': {
          const meta = ev.signal?.kind === 'failure_meta' ? ev.signal : undefined
          this.sink.adapterEvent({
            type: 'failed',
            ...base,
            botName: cmd.member.name,
            error: failureMessage ?? (meta?.detail || `${cmd.member.name} turn failed`),
            reason: meta?.code === 'AUTH_EXPIRED' || meta?.code === 'OFFLINE' ? 'unavailable' : 'error'
          })
          return
        }
        default:
          return
      }
    }

    const coord = new TaskCompletionCoordinator({
      taskId: cmd.attemptId,
      mode: 'terminal_signal',
      // Hark's watch already applies its own text-after-tools window; these are the generic backstops.
      settleWindowMs: 2_000,
      noTextAfterToolsWindowMs: 5_000,
      emit: onCoord,
      clock: this.clock
    })
    turn.coord = coord
    this.active.set(cmd.attemptId, turn)

    let lastSignAt = this.clock.now()
    const applyUpdate = (u: HarkTurnUpdate): void => {
      if (coord.isClosed) return
      lastSignAt = this.clock.now()
      traceHark({ ev: 'attempt_update', attemptId: cmd.attemptId, messageId: u.messageId, done: u.done, textLen: u.text.length, tools: u.tools?.map((t) => t.status) ?? null, media: u.media?.map((m) => m.kind) ?? null, widgets: u.richWidgets?.length ?? 0 })
      let b = bubbles.get(u.messageId)
      if (!b) {
        b = { text: '', closed: false }
        bubbles.set(u.messageId, b)
        order.push(u.messageId)
      }
      b.text = u.text
      if (u.tools) b.tools = u.tools
      if (u.media) b.media = u.media
      if (u.richWidgets) b.richWidgets = u.richWidgets
      if (u.activity) lastActivity = u.activity.slice(0, 120)
      if (u.tools?.length) {
        coord.observe({
          kind: 'tools_snapshot',
          tools: u.tools.map((t) => ({ id: `${u.messageId}:${t.id}`, name: t.name, status: t.status, ...(t.summary ? { summary: t.summary } : {}) }))
        })
        const running = u.tools.find((t) => t.status === 'running')
        if (running && !u.activity) lastActivity = `Running ${running.name}`
      }
      if (!u.done) {
        coord.observe({ kind: 'activity', code: u.tools?.some((t) => t.status === 'running') ? 'tool' : 'thinking', busy: true, ...(lastActivity ? { label: lastActivity } : {}) })
        if (u.text) {
          b.closed = false
          coord.observe({ kind: 'text_delta', bubbleId: u.messageId, text: u.text })
        }
        // Any earlier bubble in this turn is no longer streaming once a newer bubble arrives -> publish it live.
        for (const id of order) {
          if (id === u.messageId) break
          const prev = bubbles.get(id)!
          if (prev.text.trim()) emitInterim(id, prev.text)
        }
        // A finalized non-streaming bubble (e.g. Hark send_bubble with isStreaming: false) is published live.
        if (u.streaming === false && u.text.trim()) {
          emitInterim(u.messageId, u.text)
        }
        return
      }
      for (const id of order) {
        const bb = bubbles.get(id)!
        if (bb.closed && bb.closedText === bb.text && id !== u.messageId) continue
        bb.closed = true
        bb.closedText = bb.text
        coord.observe({ kind: 'bubble_closed', bubbleId: id, text: bb.text, ...(bb.media?.length || bb.richWidgets?.length ? { parts: [{ data: { media: bb.media ?? [], richWidgets: bb.richWidgets ?? [] } }, ...(bb.text ? [{ text: bb.text }] : [])] } : {}) })
      }
      coord.observe({ kind: 'platform_idle' })
      coord.observe({ kind: 'stream_closed', hasTerminalSignal: true })
      // If the coordinator is still settling (e.g. running tools or quiet window), show closed bubbles live.
      if (!coord.isClosed) {
        for (const id of order) {
          const bb = bubbles.get(id)!
          if (bb.closed && bb.text.trim()) emitInterim(id, bb.text)
        }
      }
    }

    const signal = controller.signal
    const heartbeatMs = this.opts.heartbeatIntervalMs ?? 20_000
    const noSignAfterMs = this.opts.noSignAfterMs ?? 135_000
    let hbHandle: unknown
    const scheduleHeartbeat = (): void => {
      hbHandle = this.clock.setTimeout(() => {
        if (coord.isClosed || signal.aborted) return
        const silentFor = this.clock.now() - lastSignAt
        if (silentFor > noSignAfterMs) {
          // Hark has shown nothing for this turn (no reply message, no running job). A timer
          // must not keep a turn alive on its own: fail it and release the account.
          traceHark({ ev: 'attempt_no_sign', attemptId: cmd.attemptId, silentFor })
          failureMessage = `No reply from Hark for ${Math.round(silentFor / 1000)}s`
          coord.observe({
            kind: 'platform_error',
            code: 'hark_no_reply',
            message: failureMessage,
            retryable: true
          })
          controller.abort()
          return
        }
        if (!coord.isQuiescent()) {
          this.sink.adapterEvent({ type: 'heartbeat', ...base, ...(lastActivity ? { activityLabel: lastActivity } : {}) })
        }
        scheduleHeartbeat()
      }, heartbeatMs)
    }

    const run = async (): Promise<void> => {
      coord.start()
      scheduleHeartbeat()
      try {
        if (!sessionId) {
          sessionId = await this.driver.createConversation(cmd.member.accountId, cmd.roomTitle || 'Team Room', signal)
        }
        if (signal.aborted) return
        coord.observe({ kind: 'session_bound', sessionId })
        const prompt = cmd.prompt + (await this.driver.workspacePortalSuffix(cmd.roomId))
        if (signal.aborted) return
        coord.observe({ kind: 'activity', code: 'sending', busy: true })
        const sent = await this.driver.send(cmd.member.accountId, sessionId, prompt)
        // A send Hark redirects into a job that is still running (e.g. after a Stop) is answered by
        // messages triggered by our user message; our responseMessageId never appears (live r65).
        const trigger = sent.redirected && sent.userMessageId ? sent.userMessageId : undefined
        traceHark({ ev: 'attempt_sent', attemptId: cmd.attemptId, sessionId, responseMessageId: sent.responseMessageId ?? null, redirected: Boolean(sent.redirected), trigger: trigger ?? null })
        // Where the last watch left off. Hark answers with a send_bubble and then a continuation job;
        // the watch follows that chain, so a re-watch after a timeout must resume on it, not on the
        // (long settled) original response id (Dec 28: re-watches saw nothing, turn failed "No reply").
        let followed: string | undefined
        while (!coord.isClosed && !signal.aborted) {
          const watchTarget = followed ?? sent.responseMessageId
          const res = await this.driver.watch(cmd.member.accountId, sessionId, {
            ...(trigger ? { triggeredByMessageId: trigger } : watchTarget ? { responseMessageId: watchTarget } : {}),
            ...(!trigger && followed ? { resumed: true, ...(sent.responseMessageId ? { turnStartMessageId: sent.responseMessageId } : {}) } : {}),
            timeoutMs: this.opts.watchTimeoutMs ?? 90_000,
            signal,
            onUpdate: applyUpdate
          })
          if (!trigger) followed = res.followedMessageId ?? followed ?? sent.responseMessageId
          traceHark({ ev: 'attempt_watch_result', attemptId: cmd.attemptId, outcome: res.outcome, final: res.final?.messageId ?? null, followed: res.followedMessageId ?? null, closed: coord.isClosed })
          if (coord.isClosed || signal.aborted) break
          if (res.outcome === 'failed' || res.outcome === 'cancelled') {
            coord.observe({ kind: 'platform_error', code: `hark_${res.outcome}`, message: res.error ?? res.outcome, retryable: true })
            break
          }
          if (res.outcome === 'completed') {
            if (res.final) applyUpdate({ ...res.final, done: true })
            if (coord.isClosed) break
            await Promise.race([coord.settled, this.delay(this.opts.rewatchDelayMs ?? 3_000, signal)])
          }
          // timed-out: keep watching; the engine's idle fence bounds a genuinely stuck turn.
        }
      } catch (err) {
        if (!signal.aborted) {
          coord.observe({ kind: 'platform_error', code: 'hark_error', message: err instanceof Error ? err.message : String(err), retryable: true })
        }
      } finally {
        if (hbHandle !== undefined) this.clock.clearTimeout(hbHandle)
        if (!coord.isClosed) coord.cancel()
        this.active.delete(cmd.attemptId)
      }
    }
    void run()
    return { accepted: true }
  }

  cancel(cmd: Pick<TeamCancelTurnCommand, 'attemptId'>): boolean {
    const turn = this.active.get(cmd.attemptId)
    if (!turn) return false
    turn.controller.abort()
    turn.coord.cancel()
    return true
  }

  cancelAll(): void {
    for (const turn of this.active.values()) {
      turn.controller.abort()
      turn.coord.cancel()
    }
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const h = this.clock.setTimeout(resolve, ms)
      signal.addEventListener('abort', () => { this.clock.clearTimeout(h); resolve() }, { once: true })
    })
  }
}
