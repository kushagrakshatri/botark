import type {
  A2aArtifactJson,
  A2aPartJson,
  A2aTaskStateJson,
  AuthApprovalKind,
  BotArkStatusSignal,
  CompletionChannel,
  FailureCode,
  FenceCode,
  HeldClaimReason,
  McpResultAck,
  PendingCompletionClaim,
  PlatformToolSnapshot
} from '@shared/a2aTypes'
import { A2A_TERMINAL_STATES } from '@shared/a2aTypes'
import { systemClock, type A2aClock } from './clock'
import { StructuredSettleGate } from './settleGate'

/** Normalized structural observation from a platform driver. Never carries control-flow text. */
export type PlatformObservation =
  | { kind: 'session_bound'; sessionId: string }
  | { kind: 'activity'; code: string; label?: string; busy: boolean; subagentCount?: number }
  | { kind: 'tools_snapshot'; tools: PlatformToolSnapshot[] }
  | { kind: 'text_delta'; bubbleId: string; text: string }
  | { kind: 'bubble_closed'; bubbleId: string; text: string; parts?: A2aPartJson[] }
  | { kind: 'artifact_part'; artifactId: string; name?: string; parts: A2aPartJson[]; append?: boolean; lastChunk?: boolean }
  | {
      kind: 'approval_pending'
      approvalId: string
      approvalKind: AuthApprovalKind
      title: string
      options: string[]
      durable?: boolean
      detail?: string
      host?: string
      opensUrl?: string
    }
  | { kind: 'approval_cleared'; approvalId: string }
  | {
      kind: 'input_widget'
      widgetId: string
      question: string
      options?: string[]
      formFields?: Array<{ id: string; label: string; required?: boolean; secret?: boolean }>
    }
  | { kind: 'stream_closed'; hasTerminalSignal: boolean }
  | { kind: 'platform_idle' }
  | { kind: 'platform_error'; code: string; message: string; retryable: boolean; rejected?: boolean; authExpired?: boolean }

export type CoordinatorEvent =
  | { type: 'status'; taskId: string; state: A2aTaskStateJson; signal?: BotArkStatusSignal; final: boolean }
  | { type: 'artifact'; taskId: string; artifact: A2aArtifactJson; append: boolean; lastChunk: boolean }

export type CompletionMode = 'terminal_signal' | 'terminal_plus_settle' | 'settle_window'

export interface CompletionCoordinatorOptions {
  taskId: string
  mode: CompletionMode
  /** Quiet window once output exists after the last tool activity. */
  settleWindowMs: number
  /**
   * Quiet window when tools were used but no reply bubble closed after the last tool activity
   * (agents often think silently between a tool finishing and the answer). Defaults to settleWindowMs.
   */
  noTextAfterToolsWindowMs?: number
  /** Tool names that ARE the report-back call itself, excluded from "tools running". */
  selfReportToolNames?: string[]
  /** How long a held MCP completion claim waits on running tools before it is flagged (paused during approvals). */
  claimHoldTimeoutMs?: number
  emit: (event: CoordinatorEvent) => void
  clock?: A2aClock
}

export const DEFAULT_CLAIM_HOLD_TIMEOUT_MS = 60_000
const RUNNING_TOOL_STATUSES = new Set(['running', 'pending'])
const REPLY_ARTIFACT_ID = 'reply'

/**
 * Per-task completion state machine (A2A v1.0 states).
 *
 * Invariants:
 * - Exactly one terminal event per task; nothing is emitted after it.
 * - Never COMPLETED while a non-self tool is running/pending, a subagent runs, an approval is pending,
 *   or the platform reports busy. An MCP "completed" in that situation is held as a claim.
 * - Decisions use structured observations only, never message text.
 */
export class TaskCompletionCoordinator {
  private state: A2aTaskStateJson = 'TASK_STATE_SUBMITTED'
  private closed = false
  private fencedWith: FenceCode | undefined
  private readonly tools = new Map<string, PlatformToolSnapshot>()
  private subagentCount = 0
  private platformBusy = false
  private readonly approvals = new Map<string, Extract<BotArkStatusSignal, { kind: 'auth_request' }>>()
  private inputPending: Extract<BotArkStatusSignal, { kind: 'input_request' }> | undefined
  private readonly bubbles = new Map<string, { text: string; parts?: A2aPartJson[]; closedSeq?: number }>()
  private readonly bubbleOrder: string[] = []
  private readonly artifacts = new Map<string, A2aArtifactJson>()
  private terminalSeen = false
  private idleSeen = false
  private seq = 0
  private toolsUsed = false
  private lastToolSeq = 0
  private lastBubbleClosedSeq = 0
  private claim: (PendingCompletionClaim & { seq: number }) | undefined
  private claimTimer: unknown
  private claimTimerStartedAt: number | undefined
  private claimHoldElapsedMs = 0
  private discrepancy = false
  private sessionId: string | undefined
  private interruptCounter = 0
  private readonly selfTools: Set<string>
  private readonly gate: StructuredSettleGate
  private readonly clock: A2aClock
  private resolveSettled!: (state: A2aTaskStateJson) => void
  readonly settled: Promise<A2aTaskStateJson>

  constructor(private readonly opts: CompletionCoordinatorOptions) {
    this.clock = opts.clock ?? systemClock
    this.selfTools = new Set(opts.selfReportToolNames ?? [])
    this.gate = new StructuredSettleGate(opts.settleWindowMs, (quiet) => this.onSettled(quiet), this.clock)
    this.settled = new Promise((resolve) => { this.resolveSettled = resolve })
  }

  get currentState(): A2aTaskStateJson {
    return this.state
  }

  get pendingClaim(): PendingCompletionClaim | undefined {
    if (!this.claim) return undefined
    const { seq: _seq, ...claim } = this.claim
    return claim
  }

  get isClosed(): boolean {
    return this.closed
  }

  get fenceCode(): FenceCode | undefined {
    return this.fencedWith
  }

  get completionClaimDiscrepancy(): boolean {
    return this.discrepancy
  }

  /** Running/pending tools that are not the report-back call itself. */
  runningTools(): string[] {
    const out: string[] = []
    for (const t of this.tools.values()) {
      if (RUNNING_TOOL_STATUSES.has(t.status) && !this.selfTools.has(t.name)) out.push(t.name)
    }
    return out
  }

  isQuiescent(): boolean {
    return this.runningTools().length === 0 && this.subagentCount === 0 && this.approvals.size === 0 && !this.platformBusy
  }

  start(): void {
    if (this.closed || this.state !== 'TASK_STATE_SUBMITTED') return
    this.setState('TASK_STATE_WORKING')
  }

  observe(obs: PlatformObservation): void {
    if (this.closed) return
    this.seq++
    let progress = false
    switch (obs.kind) {
      case 'session_bound':
        this.sessionId = obs.sessionId
        return
      case 'activity': {
        const wasBusy = this.platformBusy
        this.platformBusy = obs.busy
        if (obs.subagentCount !== undefined) this.subagentCount = Math.max(0, obs.subagentCount)
        if (obs.busy) {
          this.idleSeen = false
          this.inputPending = undefined
          progress = true
        } else if (wasBusy) {
          this.idleSeen = true
        }
        if (this.state === 'TASK_STATE_SUBMITTED' || (obs.busy && this.state === 'TASK_STATE_WORKING')) {
          this.setState('TASK_STATE_WORKING', {
            kind: 'activity',
            code: obs.code,
            ...(obs.label ? { label: obs.label } : {}),
            subagentCount: this.subagentCount
          })
        }
        break
      }
      case 'tools_snapshot': {
        let changed = false
        for (const t of obs.tools) {
          const prev = this.tools.get(t.id)
          if (!prev || prev.status !== t.status) changed = true
          this.tools.set(t.id, t)
        }
        if (obs.tools.length > 0 && obs.tools.some((t) => !this.selfTools.has(t.name))) this.toolsUsed = true
        if (changed) {
          this.lastToolSeq = this.seq
          progress = true
          if (this.runningTools().length > 0) {
            this.terminalSeen = false
            this.idleSeen = false
            this.inputPending = undefined
          }
        }
        break
      }
      case 'text_delta': {
        const b = this.ensureBubble(obs.bubbleId)
        if (b.closedSeq !== undefined) b.closedSeq = undefined
        b.text = obs.text
        this.inputPending = undefined
        // New streaming text means the turn is live again; an earlier end signal no longer holds.
        this.terminalSeen = false
        this.idleSeen = false
        progress = true
        break
      }
      case 'bubble_closed': {
        const b = this.ensureBubble(obs.bubbleId)
        b.text = obs.text
        b.parts = obs.parts
        b.closedSeq = this.seq
        if (this.hasContent(b)) this.lastBubbleClosedSeq = this.seq
        progress = true
        break
      }
      case 'artifact_part': {
        const prev = this.artifacts.get(obs.artifactId)
        const parts = obs.append && prev ? [...prev.parts, ...obs.parts] : obs.parts
        const artifact: A2aArtifactJson = { artifactId: obs.artifactId, ...(obs.name ? { name: obs.name } : {}), parts }
        this.artifacts.set(obs.artifactId, artifact)
        this.lastBubbleClosedSeq = this.seq
        this.opts.emit({ type: 'artifact', taskId: this.opts.taskId, artifact: { ...artifact, parts: obs.parts }, append: Boolean(obs.append && prev), lastChunk: false })
        progress = true
        break
      }
      case 'approval_pending': {
        this.approvals.set(obs.approvalId, {
          kind: 'auth_request',
          approvalId: obs.approvalId,
          durable: obs.durable ?? false,
          approvalKind: obs.approvalKind,
          title: obs.title,
          options: obs.options,
          ...(obs.detail ? { detail: obs.detail } : {}),
          ...(obs.host ? { host: obs.host } : {}),
          ...(obs.opensUrl ? { opensUrl: obs.opensUrl } : {})
        })
        break
      }
      case 'approval_cleared':
        this.approvals.delete(obs.approvalId)
        progress = true
        break
      case 'input_widget':
        this.inputPending = {
          kind: 'input_request',
          interruptId: obs.widgetId,
          durable: false,
          question: obs.question,
          widgetId: obs.widgetId,
          ...(obs.options ? { options: obs.options } : {}),
          ...(obs.formFields ? { formFields: obs.formFields } : {})
        }
        break
      case 'stream_closed':
        if (obs.hasTerminalSignal) this.terminalSeen = true
        break
      case 'platform_idle':
        this.idleSeen = true
        this.platformBusy = false
        break
      case 'platform_error':
        this.fail(
          obs.rejected ? 'TASK_STATE_REJECTED' : 'TASK_STATE_FAILED',
          obs.authExpired ? 'AUTH_EXPIRED' : 'TURN_FAILED',
          obs.retryable,
          obs.code
        )
        return
    }
    if (progress) this.gate.touch()
    this.reconcile()
  }

  /** MCP report_task_progress. */
  applyMcpProgress(input: { activity: string; partialArtifact?: A2aArtifactJson }): { ok: boolean; shouldStop: boolean } {
    if (this.closed) return { ok: false, shouldStop: true }
    this.gate.touch()
    if (input.partialArtifact) {
      this.artifacts.set(input.partialArtifact.artifactId, input.partialArtifact)
      this.opts.emit({ type: 'artifact', taskId: this.opts.taskId, artifact: input.partialArtifact, append: false, lastChunk: false })
    }
    if (this.state === 'TASK_STATE_SUBMITTED' || this.state === 'TASK_STATE_WORKING') {
      this.setState('TASK_STATE_WORKING', { kind: 'activity', code: 'mcp_progress', label: input.activity }, true)
    }
    return { ok: true, shouldStop: false }
  }

  /** MCP submit_task_result. Completion is trust-gated on the platform being quiescent. */
  applyMcpResult(input: {
    outcome: 'completed' | 'failed'
    summary: string
    artifacts: A2aArtifactJson[]
    openQuestions?: string[]
    error?: { code: string; message: string; retryable?: boolean }
  }): McpResultAck {
    if (this.closed) {
      if (this.fencedWith) return { accepted: false, duplicate: false, disposition: 'rejected_fenced' }
      return {
        accepted: false,
        duplicate: true,
        disposition: this.state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed'
      }
    }
    if (input.outcome === 'failed') {
      this.fail('TASK_STATE_FAILED', 'TURN_FAILED', input.error?.retryable ?? true, input.error?.code ?? 'mcp_reported_failure')
      return { accepted: true, duplicate: false, disposition: 'failed' }
    }
    const claim = {
      claimedAt: this.clock.now(),
      summary: input.summary,
      artifacts: input.artifacts,
      ...(input.openQuestions?.length ? { openQuestions: input.openQuestions } : {}),
      reasonHeld: this.heldReason(),
      seq: this.seq
    }
    if (this.isQuiescent()) {
      this.claim = claim
      this.complete('mcp_report')
      return { accepted: true, duplicate: false, disposition: 'completed' }
    }
    // Held: a later claim supersedes; hold time restarts for the new claim.
    this.claim = claim
    this.claimHoldElapsedMs = 0
    this.stopClaimTimer()
    for (const a of input.artifacts) {
      this.opts.emit({ type: 'artifact', taskId: this.opts.taskId, artifact: a, append: false, lastChunk: false })
    }
    const heldSignal: BotArkStatusSignal = {
      kind: 'completion_claim_held',
      claimedAt: claim.claimedAt,
      reason: claim.reasonHeld,
      runningTools: this.runningTools(),
      subagentCount: this.subagentCount,
      pendingApprovalIds: [...this.approvals.keys()]
    }
    if (this.approvals.size === 0) this.emitStatus('TASK_STATE_WORKING', heldSignal)
    this.reconcile()
    return { accepted: true, duplicate: false, disposition: 'completion_claim_held' }
  }

  /** MCP request_task_input. */
  applyMcpInterrupt(input: {
    kind: 'input' | 'auth' | 'approval'
    question: string
    options?: string[]
    authUrl?: string
  }): { interruptId: string; state: A2aTaskStateJson } {
    if (this.closed) return { interruptId: '', state: this.state }
    const interruptId = `${this.opts.taskId}:int${++this.interruptCounter}`
    if (input.kind === 'input') {
      this.inputPending = {
        kind: 'input_request',
        interruptId,
        durable: false,
        question: input.question,
        ...(input.options ? { options: input.options } : {})
      }
    } else {
      this.approvals.set(interruptId, {
        kind: 'auth_request',
        approvalId: interruptId,
        durable: false,
        approvalKind: input.kind === 'auth' ? 'oauth_login' : 'mcp_action',
        title: input.question,
        options: input.options ?? [],
        ...(input.authUrl ? { opensUrl: input.authUrl } : {})
      })
    }
    this.reconcile()
    return { interruptId, state: this.state }
  }

  /** The human answered an interrupt raised through MCP (or a platform widget). */
  resolveInterrupt(interruptId: string): void {
    if (this.closed) return
    if (this.inputPending?.interruptId === interruptId) this.inputPending = undefined
    this.approvals.delete(interruptId)
    this.gate.touch()
    this.reconcile()
  }

  /** Engine fenced the task (timeout, restart orphan, stop). No further events are emitted. */
  markFenced(code: FenceCode): void {
    if (this.closed) return
    this.fencedWith = code
    this.close()
  }

  cancel(): void {
    if (this.closed) return
    this.emitStatus('TASK_STATE_CANCELED', undefined, true)
    this.close()
  }

  // ---------------------------------------------------------------------------------------------

  private heldReason(): HeldClaimReason {
    if (this.approvals.size > 0) return 'approval_pending'
    if (this.runningTools().length > 0) return 'tools_running'
    if (this.subagentCount > 0) return 'subagents_running'
    return 'platform_busy'
  }

  private ensureBubble(id: string): { text: string; parts?: A2aPartJson[]; closedSeq?: number } {
    let b = this.bubbles.get(id)
    if (!b) {
      b = { text: '' }
      this.bubbles.set(id, b)
      this.bubbleOrder.push(id)
    }
    return b
  }

  private hasContent(b: { text: string; parts?: A2aPartJson[] }): boolean {
    return b.text.trim().length > 0 || Boolean(b.parts?.length)
  }

  private hasOutput(): boolean {
    for (const b of this.bubbles.values()) if (b.closedSeq !== undefined && this.hasContent(b)) return true
    return this.artifacts.size > 0
  }

  private reconcile(): void {
    if (this.closed) return
    // Interrupts first: a pending approval always wins over completion.
    if (this.approvals.size > 0) {
      this.gate.cancel()
      this.pauseClaimTimer()
      const latest = [...this.approvals.values()].at(-1)!
      if (this.state !== 'TASK_STATE_AUTH_REQUIRED') this.emitStatus('TASK_STATE_AUTH_REQUIRED', latest)
      return
    }
    if (this.inputPending && this.isQuiescentIgnoringBusy()) {
      this.gate.cancel()
      if (this.state !== 'TASK_STATE_INPUT_REQUIRED') this.emitStatus('TASK_STATE_INPUT_REQUIRED', this.inputPending)
      return
    }
    if (this.state === 'TASK_STATE_AUTH_REQUIRED' || this.state === 'TASK_STATE_INPUT_REQUIRED' || this.state === 'TASK_STATE_SUBMITTED') {
      this.emitStatus('TASK_STATE_WORKING')
    }
    if (this.claim) {
      if (this.isQuiescent()) {
        this.complete('mcp_report')
        return
      }
      this.resumeClaimTimer()
      return
    }
    if (!this.isQuiescent() || this.hasOpenBubble()) {
      this.gate.cancel()
      return
    }
    const windowMs = this.toolsUsed && this.lastBubbleClosedSeq < this.lastToolSeq
      ? (this.opts.noTextAfterToolsWindowMs ?? this.opts.settleWindowMs)
      : this.opts.settleWindowMs
    const ended = this.terminalSeen || this.idleSeen
    switch (this.opts.mode) {
      case 'terminal_signal':
        if (ended) {
          if (this.toolsUsed && this.lastBubbleClosedSeq < this.lastToolSeq) {
            this.armGate(windowMs)
            return
          }
          this.complete('terminal_signal')
        }
        return
      case 'terminal_plus_settle':
        if (ended) this.armGate(windowMs)
        return
      case 'settle_window':
        if (ended || this.hasOutput()) this.armGate(windowMs)
        return
    }
  }

  /** Arm the quiet window unless it is already running with this same window. */
  private armGate(windowMs: number): void {
    if (this.gate.armedWindowMs !== windowMs) this.gate.arm(windowMs)
  }

  /** A bubble that has streamed text but not closed yet: the reply is still being written. */
  private hasOpenBubble(): boolean {
    for (const b of this.bubbles.values()) if (b.closedSeq === undefined && b.text.length > 0) return true
    return false
  }

  private isQuiescentIgnoringBusy(): boolean {
    return this.runningTools().length === 0 && this.subagentCount === 0
  }

  private onSettled(quietForMs: number): void {
    if (this.closed || this.claim || !this.isQuiescent() || this.approvals.size > 0) return
    this.complete(this.opts.mode === 'settle_window' ? 'settle_fallback' : 'terminal_signal', quietForMs)
  }

  private complete(channel: CompletionChannel, settledAfterMs?: number): void {
    if (this.closed) return
    const claim = this.claim
    const postClaim = claim
      ? this.bubbleOrder.some((id) => {
          const b = this.bubbles.get(id)!
          return b.closedSeq !== undefined && b.closedSeq > claim.seq && this.hasContent(b)
        })
      : false
    const artifacts: A2aArtifactJson[] = []
    if (claim) {
      artifacts.push(...claim.artifacts)
      if (claim.summary.trim() && !claim.artifacts.length) {
        artifacts.push({ artifactId: REPLY_ARTIFACT_ID, parts: [{ text: claim.summary }] })
      }
    } else {
      const parts: A2aPartJson[] = []
      for (const id of this.bubbleOrder) {
        const b = this.bubbles.get(id)!
        if (b.closedSeq === undefined || !this.hasContent(b)) continue
        if (b.parts?.length) parts.push(...b.parts)
        else parts.push({ text: b.text })
      }
      if (parts.length) artifacts.push({ artifactId: REPLY_ARTIFACT_ID, parts })
      artifacts.push(...this.artifacts.values())
    }
    artifacts.forEach((a, i) => {
      this.opts.emit({ type: 'artifact', taskId: this.opts.taskId, artifact: a, append: false, lastChunk: i === artifacts.length - 1 })
    })
    this.emitStatus('TASK_STATE_COMPLETED', {
      kind: 'completion_meta',
      channel,
      ...(settledAfterMs !== undefined ? { settledAfterMs } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.discrepancy ? { completionClaimDiscrepancy: true } : {}),
      ...(postClaim ? { postClaimPlatformActivity: true } : {}),
      ...(artifacts.length === 0 ? { noOutput: true } : {})
    }, true)
    this.close()
  }

  private fail(state: 'TASK_STATE_FAILED' | 'TASK_STATE_REJECTED', code: FailureCode, retryable: boolean, detail: string): void {
    if (this.closed) return
    this.emitStatus(state, { kind: 'failure_meta', code, retryable, detail }, true)
    this.close()
  }

  private setState(state: A2aTaskStateJson, signal?: BotArkStatusSignal, force = false): void {
    if (this.closed) return
    if (!force && this.state === state && !signal) return
    this.emitStatus(state, signal)
  }

  private emitStatus(state: A2aTaskStateJson, signal?: BotArkStatusSignal, final = false): void {
    if (this.closed) return
    this.state = state
    this.opts.emit({
      type: 'status',
      taskId: this.opts.taskId,
      state,
      ...(signal ? { signal } : {}),
      final: final || A2A_TERMINAL_STATES.has(state)
    })
  }

  private close(): void {
    this.closed = true
    this.gate.cancel()
    this.stopClaimTimer()
    this.resolveSettled(this.state)
  }

  private holdTimeoutMs(): number {
    return this.opts.claimHoldTimeoutMs ?? DEFAULT_CLAIM_HOLD_TIMEOUT_MS
  }

  private resumeClaimTimer(): void {
    if (!this.claim || this.claim.flaggedAt !== undefined || this.claimTimer !== undefined) return
    const remaining = Math.max(0, this.holdTimeoutMs() - this.claimHoldElapsedMs)
    this.claimTimerStartedAt = this.clock.now()
    this.claimTimer = this.clock.setTimeout(() => {
      this.claimTimer = undefined
      this.claimTimerStartedAt = undefined
      this.claimHoldElapsedMs = this.holdTimeoutMs()
      this.onClaimHoldExpired()
    }, remaining)
  }

  private pauseClaimTimer(): void {
    if (this.claimTimer === undefined) return
    this.clock.clearTimeout(this.claimTimer)
    this.claimTimer = undefined
    if (this.claimTimerStartedAt !== undefined) this.claimHoldElapsedMs += this.clock.now() - this.claimTimerStartedAt
    this.claimTimerStartedAt = undefined
  }

  private stopClaimTimer(): void {
    if (this.claimTimer !== undefined) this.clock.clearTimeout(this.claimTimer)
    this.claimTimer = undefined
    this.claimTimerStartedAt = undefined
  }

  private onClaimHoldExpired(): void {
    if (this.closed || !this.claim || this.isQuiescent()) return
    const flaggedAt = this.clock.now()
    this.claim.flaggedAt = flaggedAt
    this.claim.stillRunningTools = this.runningTools()
    this.discrepancy = true
    // Deliberately stay WORKING: auto-completing with tools running would break the core invariant.
    this.emitStatus('TASK_STATE_WORKING', {
      kind: 'completion_claim_flagged',
      claimedAt: this.claim.claimedAt,
      flaggedAt,
      stillRunningTools: this.runningTools(),
      stillRunningSubagents: this.subagentCount
    })
  }
}
