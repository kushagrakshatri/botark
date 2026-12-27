import {
  DEFAULT_ADAPTER_SETTLE_WINDOW_MS,
  type AdapterCompletionRule,
  type AdapterEvent,
  type AdapterTurnState,
  type PlatformId
} from './types'

/**
 * Authoritative completion rule per platform adapter.
 *
 * Every adapter determines turn completion exclusively from structured platform
 * signals (stream open/closed, run status, tool status, process exit) — NEVER
 * by inspecting message text.
 */
export const ADAPTER_COMPLETION_RULES: Readonly<Record<PlatformId, AdapterCompletionRule>> = {
  antigravity: {
    kind: 'terminal_signal',
    signal: 'StreamAgentStateUpdates fullyIdle / CASCADE_RUN_STATUS.IDLE and no running/pending tools'
  },
  'meta-muse': {
    kind: 'terminal_signal',
    signal: 'Native gateway delta.message_done + agent.status idle and no running tools/subagents/approvals'
  },
  grok: {
    kind: 'terminal_signal',
    signal: 'WatchGrokBotTranscripts agent_state idle (!isRunning && !isComposingMessage && !hasRunningSubagents), !isStreaming, and no running tools (turn_failed on failure)'
  },
  dot: {
    kind: 'terminal_signal',
    signal: 'App-Server turn/completed (or Calpico stream done && !stillBusy) and no running/pending tools'
  },
  hark: {
    kind: 'terminal_signal',
    signal: '/api/sync/conversation terminal jobStatus (completed/succeeded/failed/cancelled), !isStreaming, and no running/pending tools'
  },
  hermes: {
    kind: 'terminal_signal',
    signal: 'Hermes gateway SSE completion event and no running/pending tools'
  },
  cue: {
    kind: 'terminal_signal',
    signal: 'Socket.IO statusUpdate (stopped/waiting/idle/completed) or Manus OpenAPI agent_status and no running/pending tools (8 s idle settle fallback when statusUpdate is omitted)'
  },
  'ds-bot': {
    kind: 'terminal_signal',
    signal: 'DSH SSE / Noise Relay / MCP stream done and no running/pending tools'
  },
  gemini: {
    kind: 'terminal_signal',
    signal: 'Gemini API SSE stream EOF with finishReason'
  },
  qwen: {
    kind: 'terminal_signal',
    signal: 'DashScope OpenAI-compatible SSE [DONE] and stream EOF'
  },
  doubao: {
    kind: 'terminal_signal',
    signal: 'Volcengine Ark OpenAI-compatible SSE [DONE] and stream EOF'
  },
  orca: {
    kind: 'terminal_signal',
    signal: 'orca agent wait process exit 0 with result.status === done'
  },
  'gemini-web': {
    kind: 'settle_window',
    settleWindowMs: DEFAULT_ADAPTER_SETTLE_WINDOW_MS,
    signal: 'BardChatUi StreamGenerate HTTP stream closed / generation indicator off + 8 s quiet settle window with no new output or activity'
  },
  today: {
    kind: 'settle_window',
    settleWindowMs: DEFAULT_ADAPTER_SETTLE_WINDOW_MS,
    signal: 'Today HTTP 202 + GET /v1/messages poll shows final message and polling/generation indicator off + 8 s quiet settle window with no new output or activity'
  }
}

export function getAdapterCompletionRule(platformId: PlatformId): AdapterCompletionRule {
  return ADAPTER_COMPLETION_RULES[platformId]
}

/**
 * Tracks per-account (and optional per-session) structured turn state
 * (`working` | `done` | `failed`) and emits deduplicated `turn_state` events.
 */
export class AdapterTurnStateTracker {
  private readonly accountStates = new Map<string, AdapterTurnState>()
  private readonly sessionStates = new Map<string, AdapterTurnState>()
  private readonly lastActivityByKey = new Map<string, string | undefined>()

  constructor(private readonly emitEvent: (event: AdapterEvent) => void) {}

  private sessionKey(accountId: string, sessionId: string): string {
    return `${accountId}::${sessionId}`
  }

  get(accountId: string, sessionId?: string): AdapterTurnState | undefined {
    if (sessionId) {
      const scoped = this.sessionStates.get(this.sessionKey(accountId, sessionId))
      if (scoped !== undefined) return scoped
    }
    return this.accountStates.get(accountId)
  }

  set(params: {
    accountId: string
    sessionId?: string
    conversationId?: string
    state: AdapterTurnState
    activity?: string
  }): void {
    const key = params.sessionId ? this.sessionKey(params.accountId, params.sessionId) : params.accountId
    const prevState = params.sessionId
      ? this.sessionStates.get(key)
      : this.accountStates.get(params.accountId)
    const cleanActivity = params.activity?.trim() || undefined
    const prevActivity = this.lastActivityByKey.get(key)

    this.accountStates.set(params.accountId, params.state)
    if (params.sessionId) {
      this.sessionStates.set(key, params.state)
    }
    this.lastActivityByKey.set(key, params.state === 'working' ? cleanActivity : undefined)

    if (prevState === params.state && (params.state !== 'working' || prevActivity === cleanActivity)) {
      return
    }
    this.emitEvent({
      type: 'turn_state',
      accountId: params.accountId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      state: params.state,
      ...(params.state === 'working' && cleanActivity ? { activity: cleanActivity } : {})
    })
  }

  clear(accountId: string): void {
    this.accountStates.delete(accountId)
    this.lastActivityByKey.delete(accountId)
    const prefix = `${accountId}::`
    for (const key of [...this.sessionStates.keys()]) {
      if (key.startsWith(prefix)) {
        this.sessionStates.delete(key)
        this.lastActivityByKey.delete(key)
      }
    }
  }
}

/**
 * Structured settle gate for adapters whose platform provides no explicit
 * terminal signal (e.g. web chat bots).
 *
 * Resolves ONLY when:
 * - the response stream / generation indicator is off (`generating === false`),
 * - no tools/steps are still running (`toolsRunning === false`), and
 * - no new output or activity arrives for `settleWindowMs` (default 8 s).
 */
export class StructuredSettleGate {
  private readonly settleWindowMs: number
  private generating = false
  private toolsRunning = false
  private settled = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private resolveWait!: (outcome: 'settled' | 'aborted' | 'failed') => void
  readonly done: Promise<'settled' | 'aborted' | 'failed'>

  constructor(
    settleWindowMs = DEFAULT_ADAPTER_SETTLE_WINDOW_MS,
    private readonly signal?: AbortSignal
  ) {
    this.settleWindowMs = Math.max(0, settleWindowMs)
    this.done = new Promise((resolve) => {
      this.resolveWait = resolve
    })
    if (signal?.aborted) {
      this.finish('aborted')
    } else if (signal) {
      signal.addEventListener('abort', this.onAbort, { once: true })
    }
  }

  private readonly onAbort = (): void => {
    this.finish('aborted')
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private finish(outcome: 'settled' | 'aborted' | 'failed'): void {
    if (this.settled) return
    this.settled = true
    this.clearTimer()
    this.signal?.removeEventListener('abort', this.onAbort)
    this.resolveWait(outcome)
  }

  private maybeArm(): void {
    if (this.settled) return
    this.clearTimer()
    if (this.generating || this.toolsRunning) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.finish('settled')
    }, this.settleWindowMs)
    this.timer.unref?.()
  }

  /** Begin watching after initial response stream closed / generation indicator turned off. */
  start(initial?: { generating?: boolean; toolsRunning?: boolean }): void {
    if (this.settled) return
    this.generating = Boolean(initial?.generating)
    this.toolsRunning = Boolean(initial?.toolsRunning)
    this.maybeArm()
  }

  /** Update structured generation indicator (typing / activity.busy / turn_state). */
  setGenerating(active: boolean): void {
    if (this.settled) return
    this.generating = active
    this.maybeArm()
  }

  /** Update structured tool execution state (`hasInFlightTools`). */
  setToolsRunning(running: boolean): void {
    if (this.settled) return
    this.toolsRunning = running
    this.maybeArm()
  }

  /** Any new output or activity arrived: reset the settle countdown. */
  noteActivity(): void {
    if (this.settled) return
    this.maybeArm()
  }

  /** Platform reported a structured failure. */
  fail(): void {
    this.finish('failed')
  }

  /** Clean up timer and abort listener. */
  dispose(): void {
    this.finish('aborted')
  }
}
