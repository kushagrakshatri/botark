import { createId } from '@shared/id'
import type { GrokMainEvent, GrokRpcRequest, GrokRpcResponse, MuseMediaPartView, MuseOptionWidgetView, MuseRichWidgetView, MuseToolCallView } from '@shared/ipc'
import { hasInFlightTools, runningToolActivityLabel, type TeamCancelTurnCommand, type TeamExecuteTurnCommand, type TeamMemberInfo } from '@shared/teamEngine'
import { decodeTranscriptBody } from '../../grok/grokTranscriptDecoder'
import type { TeamExecutorSink } from './harkExecutor'

export interface GrokTurnDriver {
  hasWorkspaceTools(roomId: string): Promise<boolean>
  isMemberBusy(accountId: string, agentId?: string, sessionId?: string): boolean
  rpc(request: GrokRpcRequest & { watermarkOnly?: boolean }, signal?: AbortSignal, onEvent?: (ev: GrokMainEvent) => void): Promise<GrokRpcResponse>
}

interface Bubble {
  messageId: string
  text: string
  widgets?: MuseOptionWidgetView[]
  richWidgets?: MuseRichWidgetView[]
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
}

interface WatchResult {
  terminalIdle?: true
  turnFailed?: { code?: string; summary?: string }
  messages?: Bubble[]
}

interface ActiveTurn {
  cmd: TeamExecuteTurnCommand
  controller: AbortController
  agentId?: string
  sending: boolean
  interrupt?: Promise<unknown>
}

const TIMEOUT_MS = 600_000
/** Same bound as Hark's no-sign cap: a turn showing nothing this long is failed and freed. */
const NO_PROGRESS_MS = 135_000

export interface GrokTeamExecutorOptions {
  /** Fail the turn and free the account when Grok shows no progress for this long. */
  noProgressMs?: number
}

function firstAgent(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const root = payload as Record<string, unknown>
  for (const list of [root.agents, root.rows, root.agent]) {
    if (!Array.isArray(list)) continue
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const id = row.agentId ?? row.agent_id ?? row.legacyAgentId ?? row.id
      if (typeof id === 'string' && id) return id
    }
    return undefined
  }
  return undefined
}

function watermark(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '0'
  const root = payload as Record<string, unknown>
  let max = 0n
  const add = (value: unknown): void => {
    try {
      const n = BigInt(String(value))
      if (n > max) max = n
    } catch { /* absent or invalid watermark */ }
  }
  for (const entry of Array.isArray(root.entries) ? root.entries : []) {
    if (!entry || typeof entry !== 'object') continue
    const row = decodeTranscriptBody(entry)
    for (const key of ['updatedSeq', 'updated_seq', 'seq', 'currentUpdatedSeq']) add(row[key])
  }
  for (const key of ['currentUpdatedSeq', 'current_updated_seq', 'updatedSeq', 'updated_seq']) add(root[key])
  return max.toString()
}

const messageId = (id: string): string => id.startsWith('grok_') ? id : `grok_${id}`
const hasContent = (b: Bubble): boolean =>
  Boolean(b.text.trim() || b.widgets?.length || b.richWidgets?.length || b.media?.length)

/**
 * Team Grok turns are owned by main, not renderer IPC. The watcher callback is
 * scoped to this request; a bubble's done flag only closes the bubble. Only
 * the terminal RPC with the authoritative idle marker may settle a turn.
 * No transcript-history fallback accepts a completed-looking but interim reply.
 */
export class MainGrokTeamExecutor {
  private readonly active = new Map<string, ActiveTurn>()

  constructor(
    private readonly driver: GrokTurnDriver,
    private readonly sink: Pick<TeamExecutorSink, 'adapterEvent'>,
    private readonly opts: GrokTeamExecutorOptions = {}
  ) {}

  /** Workspace [TOOL] hops still require renderer approval UI, as with Dot. */
  async canRun(cmd: TeamExecuteTurnCommand): Promise<boolean> {
    try { return !(await this.driver.hasWorkspaceTools(cmd.roomId)) }
    catch { return false }
  }

  isBusy(member: TeamMemberInfo): boolean {
    return [...this.active.values()].some((turn) => turn.cmd.member.accountId === member.accountId)
  }

  hasAttempt(attemptId: string): boolean {
    return this.active.has(attemptId)
  }

  get activeCount(): number { return this.active.size }

  dispatch(cmd: TeamExecuteTurnCommand): { accepted: boolean; error?: string } {
    if (this.active.has(cmd.attemptId)) return { accepted: true }
    if (this.isBusy(cmd.member) || this.driver.isMemberBusy(cmd.member.accountId, cmd.member.agentId, cmd.member.sessionId)) {
      return { accepted: false, error: `@${cmd.member.name} is busy with another active turn` }
    }
    const turn: ActiveTurn = { cmd, controller: new AbortController(), agentId: cmd.member.agentId, sending: false }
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
    for (const turn of this.active.values()) this.abort(turn)
  }

  private abort(turn: ActiveTurn): void {
    if (turn.controller.signal.aborted) return
    turn.controller.abort()
    // Interrupt only the account/agent/session this executor actually sent to.
    // Keep the local ownership until the interrupt and watch have both settled.
    if (turn.sending && turn.agentId) {
      turn.interrupt = Promise.resolve().then(() => this.driver.rpc({
        accountId: turn.cmd.member.accountId,
        op: 'call',
        method: 'InterruptGrokBotAgentRun',
        params: { agent_id: turn.agentId, reason: 'user_interrupt', ...(turn.cmd.member.sessionId ? { session_id: turn.cmd.member.sessionId } : {}) }
      }, AbortSignal.timeout(15_000))).catch(() => undefined)
    }
  }

  private async run(turn: ActiveTurn): Promise<void> {
    const { cmd, controller } = turn
    const signal = controller.signal
    const base = { roomId: cmd.roomId, taskId: cmd.taskId, epoch: cmd.epoch, attemptId: cmd.attemptId, botId: cmd.member.botId }
    const accountId = cmd.member.accountId
    const sessionId = cmd.member.sessionId ?? ''
    const conversationId = `team-turn-${cmd.attemptId}`
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const release = (): void => {
      if (this.active.get(cmd.attemptId) === turn) this.active.delete(cmd.attemptId)
    }
    const fail = (error: string, reason: 'no_output' | 'unavailable' | 'error' | 'crash' = 'error'): void => {
      if (signal.aborted) return
      release()
      this.sink.adapterEvent({ type: 'failed', ...base, botName: cmd.member.name, error, reason })
    }
    const call = (request: GrokRpcRequest & { watermarkOnly?: boolean }, onEvent?: (ev: GrokMainEvent) => void) =>
      this.driver.rpc(request, signal, onEvent)
    // No-progress cap. The engine fences a silent turn but never stops the bot, so without
    // this a dead watch kept the account busy until the 600s watch timeout (live round 24).
    // Progress is anything Grok shows for this turn (send, activity, stream); a timer alone is not.
    const noProgressMs = this.opts.noProgressMs ?? NO_PROGRESS_MS
    let lastProgressAt = Date.now()
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const armCap = (): void => {
      if (capTimer) clearTimeout(capTimer)
      capTimer = setTimeout(() => {
        capTimer = undefined
        if (signal.aborted) return
        const silentFor = Date.now() - lastProgressAt
        if (silentFor < noProgressMs) return armCap()
        fail(`No progress from Grok for ${Math.round(silentFor / 1000)}s`)
        // Stop our own watch only; the agent run is not interrupted (same as Hark's cap).
        controller.abort()
      }, Math.max(1, noProgressMs - (Date.now() - lastProgressAt)))
    }
    const progress = (): void => { lastProgressAt = Date.now() }
    armCap()
    const heartbeat = (activityLabel?: string): void => {
      progress()
      if (!signal.aborted) this.sink.adapterEvent({ type: 'heartbeat', ...base, ...(activityLabel ? { activityLabel: activityLabel.slice(0, 120) } : {}) })
    }

    try {
      if (!turn.agentId) {
        const agents = await call({ accountId, timeZone, op: 'listAgents', includeTeamAgents: true })
        signal.throwIfAborted()
        if (!agents.ok) return fail(agents.message, agents.status === 401 || agents.status === 403 ? 'unavailable' : 'error')
        turn.agentId = firstAgent(agents.data)
      }
      const agentId = turn.agentId
      if (!agentId) return fail('No Grok Bot agents on this account.', 'unavailable')
      if (this.driver.isMemberBusy(accountId, agentId, sessionId)) return fail('Grok Bot is busy with another active turn')

      const scope = { accountId, timeZone, agentId, sessionId }
      // Prefer the current transcript watermark, but an exact send nonce remains
      // mandatory even if the watermark request failed.
      const page = await call({ ...scope, op: 'listTranscriptEntries', limit: 5, watermarkOnly: true })
      signal.throwIfAborted()
      const afterUpdatedSeq = page.ok ? watermark(page.data) : '0'
      if (this.driver.isMemberBusy(accountId, agentId, sessionId)) return fail('Grok Bot is busy with another active turn')
      const afterMessageId = createId('tNu')
      turn.sending = true
      const sent = await call({ ...scope, op: 'sendUserMessage', messageId: afterMessageId, text: cmd.prompt, sentAtMs: Date.now() })
      signal.throwIfAborted()
      if (!sent.ok) return fail(sent.message, sent.status === 401 || sent.status === 403 ? 'unavailable' : 'error')
      heartbeat('Sent')

      const emitted = new Map<string, string>()
      const onEvent = (ev: GrokMainEvent): void => {
        if (signal.aborted || ev.accountId !== accountId) return
        if (ev.type !== 'activity' && ev.type !== 'stream') return
        if (ev.agentId !== agentId || (ev.sessionId ?? '') !== sessionId) return
        if (ev.type === 'activity') {
          if (ev.busy) heartbeat(ev.activityText || ev.activityCode)
          return
        }
        if (ev.conversationId !== conversationId) return
        heartbeat(runningToolActivityLabel(ev.tools))
        const id = messageId(ev.messageId)
        const text = ev.text.trim()
        // 'done' in the scoped callback closes a *bubble*, never the turn.
        if (!ev.done || !text || emitted.get(id) === text) return
        emitted.set(id, text)
        this.sink.adapterEvent({ type: 'interim', ...base, botName: cmd.member.name, text, messageId: id, lifecycle: 'interim', ...(sessionId ? { sessionId } : {}) })
      }
      const watched = await call({ ...scope, op: 'watchUntilReply', conversationId, afterUpdatedSeq, afterMessageId, timeoutMs: TIMEOUT_MS }, onEvent)
      signal.throwIfAborted()
      if (!watched.ok) return fail(watched.message, watched.status === 401 || watched.status === 403 ? 'unavailable' : 'error')
      const result = (watched.data ?? {}) as WatchResult
      if (result.turnFailed) return fail(result.turnFailed.summary || result.turnFailed.code || 'Grok turn failed')
      if (result.terminalIdle !== true) return fail('Grok did not report authoritative idle for this turn')
      const all = Array.isArray(result.messages) ? result.messages : []
      const tools = [...new Map(all.flatMap((b) => b.tools ?? []).map((tool) => [tool.id, tool])).values()]
      if (hasInFlightTools(tools)) return fail('Grok reported idle with unfinished tools')
      const finals = all.filter(hasContent)
      if (!finals.length) return fail('Grok finished without a result', 'no_output')
      // The completion takes over the last bubble's id, upgrading that interim in place.
      // Bubbles already posted as their own interims stay in the room (live round 34 showed
      // the first bubble twice), so the completion carries only what the room has not shown.
      // A posted bubble whose final text changed is upgraded in place by its own id first.
      const lastId = messageId(finals[finals.length - 1]!.messageId)
      for (const b of finals) {
        const id = messageId(b.messageId)
        const t = b.text.trim()
        if (id === lastId || !emitted.has(id) || !t || emitted.get(id) === t) continue
        emitted.set(id, t)
        this.sink.adapterEvent({ type: 'interim', ...base, botName: cmd.member.name, text: t, messageId: id, lifecycle: 'interim', ...(sessionId ? { sessionId } : {}) })
      }
      const text = finals
        .filter((b) => messageId(b.messageId) === lastId || !emitted.has(messageId(b.messageId)))
        .map((b) => b.text.trim()).filter(Boolean).join('\n\n')
      const widgets = finals.flatMap((b) => b.widgets ?? [])
      const media = finals.flatMap((b) => b.media ?? [])
      const richWidgets = finals.flatMap((b) => b.richWidgets ?? [])
      release()
      this.sink.adapterEvent({
        type: 'completed', ...base, botName: cmd.member.name, lifecycle: 'completed',
        messageId: lastId, text,
        ...(sessionId ? { sessionId } : {}),
        ...(widgets.length ? { widgets } : {}),
        ...(media.length ? { media } : {}),
        ...(richWidgets.length ? { richWidgets } : {}),
        ...(tools.length ? { tools } : {})
      })
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err), 'crash')
    } finally {
      if (capTimer) clearTimeout(capTimer)
      if (turn.interrupt) await turn.interrupt
      release()
    }
  }
}
