/**
 * Account-level persistent `WatchGrokBotTranscripts` multiplex manager for Grok Bot 0.79.3,
 * plus presigned attachment read cache (`ResolveGrokBotAttachmentReads`).
 *
 * Consumes all 12 server-streaming frame types from `WatchGrokBotTranscriptsResponse`:
 * - `rows` (entries + deletes + replay + multi-bubble assistant streaming)
 * - `agent_state` (`is_running`, `is_composing_message`, `activity`, `awaiting`, `has_running_subagents`)
 * - `turn_failed` (usage limits, rate limits, policy blocks, harness failures)
 * - `roster_changed` (real-time agent creation/edits/deletes/group changes)
 * - `box_state` (SandBox VM run state transitions)
 * - `page_title_changed` (AgentStore / Canvas document live updates)
 * - `cleared` (conversation reset / generation bump)
 * - `cursor_too_old` (automatic gap backfill via `ListGrokBotTranscriptEntries`)
 * - `absolute_lifetime_ms` (proactive reconnect before stream deadline)
 * - `ping` / `computer_actions` / `access_denied`
 */

import { traceHark } from '../hark/harkWatchTrace'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  GrokMainEvent,
  MuseMediaPartView,
  MuseOptionWidgetView,
  MuseRichWidgetView,
  MuseToolCallView
} from '@shared/ipc'
import type { GrokWatchTarget } from '../../adapters/grokbot/grokRequests'
import { GrokConnectError, isGrokAuthError, type GrokConnectClient } from './connectClient'
import {
  asObj, str,
  type GrokPendingApprovalItem,
  type ParsedGrokTranscriptEntry
} from './grokTranscriptDecoder'
import {
  compareGrokEntries, GrokEntryRevisions, grokCursorRecoveryHint, grokFrameMatchesScope, grokRows, grokSeq,
  grokLiveAgentStates, grokSessionKey, hydrateGrokEntry, matchesGrokScope, readGrokTranscriptGap, transcriptEntries
} from './grokTranscriptWatch'

interface FrameSubscriber {
  agentId: string
  sessionId: string
  listener: (frame: Record<string, unknown>) => void
  onConnectionChange?: (connected: boolean) => void
}

interface AgentCursorState {
  agentId: string
  generation: number
  afterUpdatedSeq: string
  sessionId: string
  seeded: boolean
  revisions: GrokEntryRevisions
  backfillMinSeq?: string
  lastBackfilled?: string
}

interface PresignedCacheEntry {
  url: string
  expiresAtMs: number
  contentType?: string
}

export interface GrokUnsolicitedUpdate {
  accountId: string
  agentId: string
  sessionId?: string
  messageId: string
  text: string
  media?: MuseMediaPartView[]
  widgets?: MuseOptionWidgetView[]
  richWidgets?: MuseRichWidgetView[]
  tools?: MuseToolCallView[]
}

interface UnsolicitedBubble {
  messageId: string
  text: string
  media?: MuseMediaPartView[]
  widgets?: MuseOptionWidgetView[]
  richWidgets?: MuseRichWidgetView[]
  tools?: MuseToolCallView[]
}

interface UnsolicitedRunState {
  agentId: string
  sessionId: string
  userPrompted: boolean
  running: boolean
  subagents: boolean
  bubbles: UnsolicitedBubble[]
  settleTimer?: ReturnType<typeof setTimeout>
}

const UNSOLICITED_SETTLE_FALLBACK_MS = 1_200
const MAX_EMITTED_UNSOLICITED_IDS = 512

const unsolicitedListeners = new Set<(update: GrokUnsolicitedUpdate) => void>()

/**
 * Main-process listener hook for settled unsolicited Grok Bot updates
 * (e.g. background Cursor Cloud Agent completions waking Grok with no new user prompt).
 */
export function onGrokUnsolicitedUpdateInMain(
  listener: (update: GrokUnsolicitedUpdate) => void
): () => void {
  unsolicitedListeners.add(listener)
  return () => {
    unsolicitedListeners.delete(listener)
  }
}

export interface GrokAccountWatchHandle {
  accountId: string
  stop: () => void
  rebindNetwork: () => void
  watchesSession: (agentId: string, sessionId: string) => boolean
  isAgentBusy: (agentId?: string, sessionId?: string) => boolean
  getWatermark: (agentId: string, sessionId: string) => string | undefined
  /** Marks the current/next run for `(agentId, sessionId)` as user-prompted so its reply is never emitted as unsolicited. */
  noteUserPromptSent?: (agentId: string, sessionId: string) => void
  /**
   * Tap raw `WatchGrokBotTranscripts` frames for an already-watched session so
   * per-turn reply waiters do not need to open a duplicate stream. Returns
   * `undefined` when the session is not covered by this account watch.
   */
  subscribeFrames?: (
    agentId: string,
    sessionId: string,
    listener: (frame: Record<string, unknown>) => void,
    onConnectionChange?: (connected: boolean) => void
  ) => (() => void) | undefined
  seedSessionPage: (agentId: string, sessionId: string, page: Record<string, unknown>, entries: ParsedGrokTranscriptEntry[]) => void
  updateTargets: (
    agentIds?: string[],
    conversationMap?: Record<string, string | string[]>,
    targets?: GrokWatchTarget[]
  ) => void
  listApprovals: (agentId?: string) => GrokPendingApprovalItem[]
  removeApproval: (idOrPrefix: string) => void
  resolveMediaUrls: (
    client: GrokConnectClient,
    agentId: string,
    sessionId: string,
    media: MuseMediaPartView[] | undefined,
    signal?: AbortSignal
  ) => Promise<MuseMediaPartView[] | undefined>
  /** Resolve a single attachment path via the account presigned-read cache (`forceRefresh` bypasses the cache). */
  resolveReadUrl: (
    client: GrokConnectClient,
    agentId: string,
    sessionId: string,
    path: string,
    opts?: { forceRefresh?: boolean; signal?: AbortSignal }
  ) => Promise<{ url: string; contentType?: string } | undefined>
}

function maxSeqStr(a: string, b: string): string {
  return grokSeq(a) >= grokSeq(b) ? a : b
}

function sessionAtOrAfter(sessionId: string, pinned: string): boolean {
  if (sessionId === pinned) return true
  if (!sessionId) return false
  if (/^\d+$/.test(sessionId) && /^\d+$/.test(pinned)) {
    return BigInt(sessionId) > BigInt(pinned)
  }
  return sessionId > pinned
}

const ACTIVITY_LABELS: Record<string, { text: string; emoji: string }> = {
  '1': { text: '正在执行命令…', emoji: '⚡' },
  GROK_BOT_AGENT_ACTIVITY_CODE_RUNNING_COMMAND: { text: '正在执行命令…', emoji: '⚡' },
  '2': { text: '正在编辑文件…', emoji: '✏️' },
  GROK_BOT_AGENT_ACTIVITY_CODE_EDITING_FILE: { text: '正在编辑文件…', emoji: '✏️' },
  '3': { text: '正在读取文件…', emoji: '📄' },
  GROK_BOT_AGENT_ACTIVITY_CODE_READING_FILES: { text: '正在读取文件…', emoji: '📄' },
  '4': { text: '正在搜索工作区…', emoji: '🔍' },
  GROK_BOT_AGENT_ACTIVITY_CODE_SEARCHING: { text: '正在搜索工作区…', emoji: '🔍' },
  '5': { text: '正在操作云端电脑…', emoji: '🖥️' },
  GROK_BOT_AGENT_ACTIVITY_CODE_USING_COMPUTER: { text: '正在操作云端电脑…', emoji: '🖥️' },
  '6': { text: '正在浏览网页…', emoji: '🌐' },
  GROK_BOT_AGENT_ACTIVITY_CODE_BROWSING_WEB: { text: '正在浏览网页…', emoji: '🌐' },
  '7': { text: '正在委派子代理…', emoji: '🤖' },
  GROK_BOT_AGENT_ACTIVITY_CODE_DELEGATING_TO_AGENT: { text: '正在委派子代理…', emoji: '🤖' },
  '8': { text: '正在检索记忆与历史…', emoji: '🧠' },
  GROK_BOT_AGENT_ACTIVITY_CODE_RECALLING: { text: '正在检索记忆与历史…', emoji: '🧠' },
  '9': { text: '正在调用外部工具…', emoji: '🔌' },
  GROK_BOT_AGENT_ACTIVITY_CODE_CALLING_SERVICE: { text: '正在调用外部工具…', emoji: '🔌' },
  '10': { text: '正在准备交互卡片…', emoji: '🗂️' },
  GROK_BOT_AGENT_ACTIVITY_CODE_PREPARING_PROMPT: { text: '正在准备交互卡片…', emoji: '🗂️' },
  '11': { text: '正在思考…', emoji: '💭' },
  GROK_BOT_AGENT_ACTIVITY_CODE_WORKING: { text: '正在思考…', emoji: '💭' },
  '12': { text: '正在启动云端沙盒…', emoji: '🚀' },
  GROK_BOT_AGENT_ACTIVITY_CODE_STARTING_UP: { text: '正在启动云端沙盒…', emoji: '🚀' },
  '13': { text: '正在联网搜索…', emoji: '🔎' },
  GROK_BOT_AGENT_ACTIVITY_CODE_SEARCHING_WEB: { text: '正在联网搜索…', emoji: '🔎' }
}

const watches = new Map<string, AccountWatchController>()

class AccountWatchController implements GrokAccountWatchHandle {
  readonly accountId: string
  private readonly createClient: () => Promise<GrokConnectClient>
  private readonly refreshAuth?: (rejectedAccessToken?: string) => Promise<unknown>
  private readonly emit: (event: GrokMainEvent) => void
  private readonly cursors = new Map<string, AgentCursorState>()
  private readonly conversations = new Map<string, { agentId: string; sessionId: string }>()
  private readonly standalonePins = new Map<string, string>()
  private readonly conversationsByScope = new Map<string, Set<string>>()
  private readonly boundAgents = new Set<string>()
  private readonly approvals = new Map<string, GrokPendingApprovalItem>()
  private readonly presignedReads = new Map<string, PresignedCacheEntry>()
  private readonly recentTools = new Map<string, Map<string, MuseToolCallView>>()
  private readonly busyScopes = new Map<string, { agentId: string; sessionId: string }>()
  private readonly frameSubscribers = new Set<FrameSubscriber>()
  private readonly unsolicitedRuns = new Map<string, UnsolicitedRunState>()
  private readonly emittedUnsolicitedIds = new Set<string>()

  private stopped = false
  private streaming = false
  private currentAbort: AbortController | null = null
  private loopPromise: Promise<void> | null = null
  private restartRequested = false
  private lastRefreshedToken?: string
  private authRefreshInFlight?: Promise<boolean>

  constructor(opts: {
    accountId: string
    createClient: () => Promise<GrokConnectClient>
    refreshAuth?: (rejectedAccessToken?: string) => Promise<unknown>
    emit: (event: GrokMainEvent) => void
  }) {
    this.accountId = opts.accountId
    this.createClient = opts.createClient
    this.refreshAuth = opts.refreshAuth
    this.emit = opts.emit
  }

  private emitAssistantEntry(
    agentId: string,
    sessionId: string,
    parsed: ParsedGrokTranscriptEntry,
    resolvedMedia: MuseMediaPartView[] | undefined,
    toolsArr: MuseToolCallView[] | undefined
  ): void {
    const bound = this.conversationsByScope.get(grokSessionKey(agentId, sessionId))
    const targets = bound ?? (this.boundAgents.has(agentId) ? [] : [undefined])
    for (const conversationId of targets) {
      this.emit({
        type: 'stream',
        accountId: this.accountId,
        conversationId,
        agentId,
        sessionId: sessionId || undefined,
        messageId: `grok_${parsed.entryId}`,
        text: parsed.text,
        done: !parsed.isStreaming,
        ...(parsed.widgets?.length ? { widgets: parsed.widgets } : {}),
        ...(parsed.richWidgets?.length ? { richWidgets: parsed.richWidgets } : {}),
        ...(toolsArr ? { tools: toolsArr } : {}),
        ...(resolvedMedia?.length ? { media: resolvedMedia } : {})
      })
    }
  }

  rebindNetwork(): void {
    this.presignedReads.clear()
    if (!this.stopped) {
      this.triggerReconnect()
    }
  }

  watchesSession(agentId: string, sessionId: string): boolean {
    return this.cursors.has(grokSessionKey(agentId, sessionId))
  }

  private setScopeBusy(agentId: string, sessionId: string, busy: boolean): void {
    const key = grokSessionKey(agentId, sessionId)
    if (busy) {
      this.busyScopes.set(key, { agentId, sessionId })
    } else {
      this.busyScopes.delete(key)
    }
  }

  isAgentBusy(agentId?: string, sessionId?: string): boolean {
    if (this.stopped) return false
    if (!agentId) return this.busyScopes.size > 0
    if (sessionId) {
      return (
        this.busyScopes.has(grokSessionKey(agentId, sessionId)) ||
        this.busyScopes.has(grokSessionKey(agentId, ''))
      )
    }
    for (const scope of this.busyScopes.values()) {
      if (scope.agentId === agentId) return true
    }
    return false
  }

  private hasFrameSubscriberFor(agentId: string, sessionId: string): boolean {
    for (const sub of this.frameSubscribers) {
      if (sub.agentId !== agentId) continue
      if (sub.sessionId === sessionId || sub.sessionId === '' || sessionId === '') {
        return true
      }
    }
    return false
  }

  private getOrCreateUnsolicitedRun(agentId: string, sessionId: string): UnsolicitedRunState {
    const key = grokSessionKey(agentId, sessionId)
    let run = this.unsolicitedRuns.get(key)
    if (!run) {
      run = {
        agentId,
        sessionId,
        userPrompted: false,
        running: false,
        subagents: false,
        bubbles: []
      }
      this.unsolicitedRuns.set(key, run)
    }
    return run
  }

  private clearUnsolicitedRun(key: string): void {
    const run = this.unsolicitedRuns.get(key)
    if (!run) return
    if (run.settleTimer) clearTimeout(run.settleTimer)
    run.settleTimer = undefined
    run.bubbles = []
    this.unsolicitedRuns.delete(key)
  }

  private clearAllUnsolicitedRuns(): void {
    for (const run of this.unsolicitedRuns.values()) {
      if (run.settleTimer) clearTimeout(run.settleTimer)
      run.settleTimer = undefined
      run.bubbles = []
    }
    this.unsolicitedRuns.clear()
  }

  noteUserPromptSent(agentId: string, sessionId: string): void {
    if (this.stopped || !agentId) return
    const run = this.getOrCreateUnsolicitedRun(agentId, sessionId)
    run.userPrompted = true
    run.bubbles = []
    if (run.settleTimer) {
      clearTimeout(run.settleTimer)
      run.settleTimer = undefined
    }
  }

  private recordUnsolicitedBubble(
    agentId: string,
    sessionId: string,
    parsed: ParsedGrokTranscriptEntry,
    resolvedMedia: MuseMediaPartView[] | undefined,
    toolsArr: MuseToolCallView[] | undefined
  ): void {
    const messageId = `grok_${parsed.entryId}`
    if (this.emittedUnsolicitedIds.has(messageId)) return
    const run = this.getOrCreateUnsolicitedRun(agentId, sessionId)
    if (run.userPrompted) return
    if (this.hasFrameSubscriberFor(agentId, sessionId)) return

    const bubble: UnsolicitedBubble = {
      messageId,
      text: parsed.text,
      ...(resolvedMedia?.length ? { media: resolvedMedia } : {}),
      ...(parsed.widgets?.length ? { widgets: parsed.widgets } : {}),
      ...(parsed.richWidgets?.length ? { richWidgets: parsed.richWidgets } : {}),
      ...(toolsArr?.length ? { tools: toolsArr } : {})
    }
    const existingIdx = run.bubbles.findIndex((b) => b.messageId === messageId)
    if (existingIdx >= 0) {
      run.bubbles[existingIdx] = bubble
    } else {
      run.bubbles.push(bubble)
    }

    // If rows landed already settled (no active running/subagents signal), arm a short fallback settle timer.
    if (!run.running && !run.subagents) {
      if (run.settleTimer) clearTimeout(run.settleTimer)
      run.settleTimer = setTimeout(() => {
        run.settleTimer = undefined
        this.flushUnsolicitedRun(run)
      }, UNSOLICITED_SETTLE_FALLBACK_MS)
      run.settleTimer.unref?.()
    }
  }

  private flushUnsolicitedRun(run: UnsolicitedRunState): void {
    if (run.settleTimer) {
      clearTimeout(run.settleTimer)
      run.settleTimer = undefined
    }
    if (
      this.stopped ||
      run.userPrompted ||
      run.bubbles.length === 0 ||
      this.hasFrameSubscriberFor(run.agentId, run.sessionId)
    ) {
      run.bubbles = []
      return
    }
    const fresh = run.bubbles.filter((b) => !this.emittedUnsolicitedIds.has(b.messageId))
    run.bubbles = []
    if (fresh.length === 0) return

    for (const b of fresh) {
      this.emittedUnsolicitedIds.add(b.messageId)
      if (this.emittedUnsolicitedIds.size > MAX_EMITTED_UNSOLICITED_IDS) {
        const oldest = this.emittedUnsolicitedIds.values().next().value
        if (oldest !== undefined) this.emittedUnsolicitedIds.delete(oldest)
      }
    }

    const last = fresh[fresh.length - 1]!
    const text = fresh
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n\n')
    const media = fresh.flatMap((b) => b.media ?? [])
    const widgets = fresh.flatMap((b) => b.widgets ?? [])
    const richWidgets = fresh.flatMap((b) => b.richWidgets ?? [])
    const tools = [
      ...new Map(fresh.flatMap((b) => b.tools ?? []).map((t) => [t.id, t])).values()
    ]
    if (!text && !media.length && !widgets.length && !richWidgets.length) return

    const update: GrokUnsolicitedUpdate = {
      accountId: this.accountId,
      agentId: run.agentId,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      messageId: last.messageId,
      text,
      ...(media.length ? { media } : {}),
      ...(widgets.length ? { widgets } : {}),
      ...(richWidgets.length ? { richWidgets } : {}),
      ...(tools.length ? { tools } : {})
    }
    for (const listener of unsolicitedListeners) {
      try {
        listener(update)
      } catch (err) {
        console.error('[grok-watch] unsolicited update listener error', err)
      }
    }
  }

  private handleUnsolicitedAgentState(
    agentId: string,
    sessionId: string | undefined,
    state: {
      running: boolean
      subagents: boolean
      settlementOutcome?: string
    }
  ): void {
    const runs: UnsolicitedRunState[] = []
    if (sessionId !== undefined) {
      runs.push(this.getOrCreateUnsolicitedRun(agentId, sessionId))
    } else {
      let matched = false
      for (const run of this.unsolicitedRuns.values()) {
        if (run.agentId === agentId) {
          runs.push(run)
          matched = true
        }
      }
      if (!matched) {
        runs.push(this.getOrCreateUnsolicitedRun(agentId, ''))
      }
    }

    for (const run of runs) {
      if (this.hasFrameSubscriberFor(run.agentId, run.sessionId)) {
        if (run.settleTimer) {
          clearTimeout(run.settleTimer)
          run.settleTimer = undefined
        }
        run.bubbles = []
        run.running = state.running
        run.subagents = state.subagents
        if (!state.running && !state.subagents) {
          run.userPrompted = false
        }
        continue
      }

      if (state.running || state.subagents) {
        run.running = state.running
        run.subagents = state.subagents
        if (run.settleTimer) {
          clearTimeout(run.settleTimer)
          run.settleTimer = undefined
        }
        continue
      }

      run.running = false
      run.subagents = false
      if (run.settleTimer) {
        clearTimeout(run.settleTimer)
        run.settleTimer = undefined
      }
      const failedOutcome =
        state.settlementOutcome !== undefined &&
        state.settlementOutcome !== '' &&
        state.settlementOutcome !== 'success'
      if (!run.userPrompted && !failedOutcome && run.bubbles.length > 0) {
        this.flushUnsolicitedRun(run)
      } else {
        run.bubbles = []
      }
      run.userPrompted = false
    }
  }

  getWatermark(agentId: string, sessionId: string): string | undefined {
    const cursor = this.cursors.get(grokSessionKey(agentId, sessionId))
    if (!cursor?.seeded || cursor.backfillMinSeq !== undefined) return undefined
    return cursor.afterUpdatedSeq
  }

  subscribeFrames(
    agentId: string,
    sessionId: string,
    listener: (frame: Record<string, unknown>) => void,
    onConnectionChange?: (connected: boolean) => void
  ): (() => void) | undefined {
    if (this.stopped || !this.watchesSession(agentId, sessionId)) return undefined
    const subscriber: FrameSubscriber = { agentId, sessionId, listener, onConnectionChange }
    this.frameSubscribers.add(subscriber)
    onConnectionChange?.(this.streaming)
    return () => {
      this.frameSubscribers.delete(subscriber)
    }
  }

  private notifyStreamState(connected: boolean): void {
    this.streaming = connected
    for (const subscriber of [...this.frameSubscribers]) {
      try { subscriber.onConnectionChange?.(connected) } catch { /* subscriber owns its errors */ }
    }
  }

  private dispatchFrame(frame: Record<string, unknown>): void {
    const kinds = Object.keys(frame).filter((k) => k !== 'absolute_lifetime_ms' && k !== 'absoluteLifetimeMs')
    if (!kinds.every((k) => k === 'rows' || k === 'Rows' || k === 'heartbeat')) {
      const payload = asObj(frame[kinds[0] ?? ''])
      traceHark({
        ev: 'grok_acct_frame', kinds, subs: this.frameSubscribers.size,
        hasAgent: Boolean(payload?.['agentId'] ?? payload?.['agent_id']), hasSession: payload ? ('sessionId' in payload || 'session_id' in payload) : null,
        running: payload?.['isRunning'] ?? payload?.['is_running'] ?? null, composing: payload?.['isComposingMessage'] ?? payload?.['is_composing_message'] ?? null,
        payloadKeys: payload ? Object.keys(payload).slice(0, 20) : [],
        shape: payload ? Object.fromEntries(Object.entries(payload).slice(0, 12).map(([k, v]) => [k, (() => {
          const o = asObj(v) ?? (Array.isArray(v) ? asObj(v[0]) : null)
          if (Array.isArray(v) && !o) return 'arr' + v.length
          if (!o) return typeof v === 'boolean' || typeof v === 'number' ? v : v === null ? 'null' : typeof v
          return Object.fromEntries([...(Array.isArray(v) ? [['__len', v.length] as [string, unknown]] : []), ...Object.entries(o)].slice(0, 24).map(([k2, v2]) => [k2,
            typeof v2 === 'boolean' || typeof v2 === 'number' ? v2 : (k2.toLowerCase().includes('id') && typeof v2 === 'string') ? 'id:' + v2.slice(-6) : Array.isArray(v2) ? 'arr' + v2.length : asObj(v2) ? Object.keys(asObj(v2)!).slice(0, 12) : typeof v2]))
        })()])) : null,
        live: Array.isArray(payload?.['live']) ? (payload!['live'] as unknown[]).map((row) => {
          const r = asObj(row) ?? {}
          const st = asObj(r['lastTurnSettlement']) ?? {}
          const act = asObj(r['activity']) ?? {}
          return { session: 'sessionId' in r || 'session_id' in r, running: r['isRunning'] ?? null, composing: r['isComposingMessage'] ?? null,
            sub: r['hasRunningSubagents'] ?? null, actKind: typeof act['kind'] === 'string' ? String(act['kind']).slice(0, 40) : null,
            turnId: typeof st['turnId'] === 'string' ? String(st['turnId']).slice(-8) : null, outcome: typeof st['outcome'] === 'string' ? String(st['outcome']).slice(0, 40) : st['outcome'] ?? null,
            keys: Object.keys(r) }
        }) : undefined,
        matched: [...this.frameSubscribers].map((sub) => grokFrameMatchesScope(frame, sub.agentId, sub.sessionId))
      })
    }
    if (this.frameSubscribers.size === 0) return
    for (const subscriber of [...this.frameSubscribers]) {
      if (!grokFrameMatchesScope(frame, subscriber.agentId, subscriber.sessionId)) continue
      try { subscriber.listener(frame) } catch { /* subscriber owns its errors */ }
    }
  }

  /** Seed a newly watched session from a latest-page ListGrokBotTranscriptEntries response we already hold. */
  seedSessionPage(agentId: string, sessionId: string, page: Record<string, unknown>, entries: ParsedGrokTranscriptEntry[]): void {
    if (this.stopped) return
    const cursor = this.cursors.get(grokSessionKey(agentId, sessionId))
    if (!cursor || cursor.seeded) return
    const gen = Number(page['generation'])
    if (Number.isSafeInteger(gen) && gen >= 0) cursor.generation = gen
    for (const entry of entries) {
      const revision = cursor.revisions.check(entry)
      if (revision) cursor.revisions.remember(entry.entryId, revision)
      cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, entry.updatedSeq)
      if (entry.settledApprovalKey) this.removeApproval(entry.settledApprovalKey)
      if (entry.approval) this.approvals.set(entry.approval.id, entry.approval)
    }
    const watermark = str(page['currentUpdatedSeq'] ?? page['current_updated_seq'] ?? page['updatedSeq'] ?? page['updated_seq'])
    cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, watermark)
    cursor.seeded = true
  }

  updateTargets(
    agentIds?: string[],
    conversationMap?: Record<string, string | string[]>,
    targets: GrokWatchTarget[] = []
  ): void {
    const previousKeys = new Set(this.cursors.keys())
    const liveKeys = new Set<string>()
    if (conversationMap) {
      const previous = new Map(this.conversations)
      this.conversations.clear()
      for (const [agentId, conv] of Object.entries(conversationMap)) {
        if (!agentId) continue
        for (const conversationId of Array.isArray(conv) ? conv : [conv]) {
          if (!conversationId) continue
          const old = previous.get(conversationId)
          const sessionId = old?.agentId === agentId ? old.sessionId : ''
          liveKeys.add(grokSessionKey(agentId, sessionId))
          this.cursor(agentId, sessionId)
          this.conversations.set(conversationId, { agentId, sessionId })
        }
      }
    } else {
      for (const { agentId, sessionId } of this.conversations.values()) {
        liveKeys.add(grokSessionKey(agentId, sessionId))
      }
    }
    if (Array.isArray(agentIds)) {
      for (const id of agentIds) {
        if (!id) continue
        liveKeys.add(grokSessionKey(id, ''))
        this.cursor(id, '')
      }
    } else {
      for (const cursor of this.cursors.values()) {
        if (!cursor.sessionId) liveKeys.add(grokSessionKey(cursor.agentId, ''))
      }
    }
    for (const target of targets) {
      const { agentId, sessionId, conversationId } = target
      if (!agentId || typeof sessionId !== 'string') continue
      liveKeys.add(grokSessionKey(agentId, sessionId))
      this.cursor(agentId, sessionId)
      if (conversationId) {
        this.conversations.set(conversationId, target)
        const pinned = this.standalonePins.get(agentId)
        if (pinned !== undefined && sessionAtOrAfter(sessionId, pinned)) {
          this.standalonePins.delete(agentId)
        }
      } else if (sessionId) {
        this.standalonePins.set(agentId, sessionId)
      }
    }
    for (const [agentId, sessionId] of this.standalonePins) {
      liveKeys.add(grokSessionKey(agentId, sessionId))
    }
    for (const key of this.cursors.keys()) {
      if (liveKeys.has(key)) continue
      this.cursors.delete(key)
      this.recentTools.delete(key)
      this.busyScopes.delete(key)
      this.clearUnsolicitedRun(key)
    }
    if (conversationMap || targets.some((target) => target.conversationId)) {
      this.conversationsByScope.clear()
      this.boundAgents.clear()
      for (const [conversationId, target] of this.conversations) {
        const key = grokSessionKey(target.agentId, target.sessionId)
        let ids = this.conversationsByScope.get(key)
        if (!ids) this.conversationsByScope.set(key, (ids = new Set()))
        ids.add(conversationId)
        this.boundAgents.add(target.agentId)
      }
    }
    const changed = previousKeys.size !== liveKeys.size || [...liveKeys].some((key) => !previousKeys.has(key))
    if (!this.stopped && (!this.loopPromise || changed)) {
      this.triggerReconnect()
    }
  }

  private cursor(agentId: string, sessionId: string): AgentCursorState {
    const key = grokSessionKey(agentId, sessionId)
    let cursor = this.cursors.get(key)
    if (!cursor) {
      cursor = { agentId, sessionId, generation: 0, afterUpdatedSeq: '0', seeded: false, revisions: new GrokEntryRevisions() }
      this.cursors.set(key, cursor)
    }
    return cursor
  }

  restartIdentity(): AccountWatchController {
    this.stop()
    const next = new AccountWatchController({
      accountId: this.accountId,
      createClient: this.createClient,
      refreshAuth: this.refreshAuth,
      emit: this.emit
    })
    next.broadcastApprovals()
    next.triggerReconnect()
    return next
  }

  listApprovals(agentId?: string): GrokPendingApprovalItem[] {
    const all = [...this.approvals.values()]
    return agentId ? all.filter((a) => a.agentId === agentId) : all
  }

  removeApproval(idOrPrefix: string): void {
    let changed = false
    for (const [k, v] of this.approvals.entries()) {
      if (
        k === idOrPrefix ||
        v.id === idOrPrefix ||
        v.requestId === idOrPrefix ||
        v.id.startsWith(`${idOrPrefix}:`)
      ) {
        this.approvals.delete(k)
        changed = true
      }
    }
    if (changed) {
      this.broadcastApprovals()
    }
  }

  private broadcastApprovals(agentId?: string): void {
    this.emit({
      type: 'approvals',
      accountId: this.accountId,
      agentId,
      pending: this.listApprovals()
    })
  }

  async resolveMediaUrls(
    client: GrokConnectClient,
    agentId: string,
    sessionId: string,
    media: MuseMediaPartView[] | undefined,
    signal?: AbortSignal
  ): Promise<MuseMediaPartView[] | undefined> {
    if (this.stopped || !media?.length) return media
    signal?.throwIfAborted()
    const now = Date.now()
    const keyFor = (path: string) => JSON.stringify([agentId, sessionId, path])
    const toResolve: string[] = []
    for (const part of media) {
      if (!part.path || /^https?:\/\/|^data:/i.test(part.path)) continue
      const cached = this.presignedReads.get(keyFor(part.path))
      if (!cached || cached.expiresAtMs - now < 30_000) {
        toResolve.push(part.path)
      }
    }

    if (toResolve.length > 0) {
      try {
        const res = await client.resolveAttachmentReads({
          agentId,
          sessionId: sessionId || undefined,
          paths: [...new Set(toResolve)]
        }, signal)
        if (this.stopped) return media
        signal?.throwIfAborted()
        const reads = Array.isArray(res['reads']) ? (res['reads'] as unknown[]) : []
        for (const r of reads) {
          const ro = asObj(r)
          if (!ro) continue
          const p = str(ro['path'])
          const url = str(ro['url'])
          const exp = Number(ro['expiresAtMs'] ?? ro['expires_at_ms'] ?? now + 15 * 60_000)
          const ct = str(ro['contentType'] ?? ro['content_type']) || undefined
          if (p && url) {
            this.rememberPresignedRead(keyFor(p), {
              url,
              expiresAtMs: exp > 0 ? exp : now + 15 * 60_000,
              contentType: ct
            })
          }
        }
      } catch {
        signal?.throwIfAborted()
      }
    }

    return media.map((part) => {
      if (!part.path || /^https?:\/\/|^data:/i.test(part.path)) return part
      const cached = this.presignedReads.get(keyFor(part.path))
      if (!cached || cached.expiresAtMs <= now) return part
      const mime = part.mimeType || cached.contentType
      return {
        ...part,
        path: cached.url,
        mimeType: mime,
        kind: mime?.startsWith('image/') ? 'image' : part.kind
      }
    })
  }

  private rememberPresignedRead(key: string, entry: PresignedCacheEntry): void {
    this.presignedReads.delete(key)
    this.presignedReads.set(key, entry)
    if (this.presignedReads.size > 1024) this.presignedReads.delete(this.presignedReads.keys().next().value!)
  }

  async resolveReadUrl(
    client: GrokConnectClient,
    agentId: string,
    sessionId: string,
    path: string,
    opts?: { forceRefresh?: boolean; signal?: AbortSignal }
  ): Promise<{ url: string; contentType?: string } | undefined> {
    if (this.stopped || !path) return undefined
    opts?.signal?.throwIfAborted()
    const now = Date.now()
    const key = JSON.stringify([agentId, sessionId, path])
    if (!opts?.forceRefresh) {
      const cached = this.presignedReads.get(key)
      if (cached && cached.expiresAtMs - now >= 30_000) {
        return { url: cached.url, contentType: cached.contentType }
      }
    }
    try {
      const res = await client.resolveAttachmentReads({
        agentId,
        sessionId: sessionId || undefined,
        paths: [path]
      }, opts?.signal)
      opts?.signal?.throwIfAborted()
      const reads = Array.isArray(res['reads']) ? (res['reads'] as unknown[]) : []
      for (const raw of reads) {
        const ro = asObj(raw)
        if (!ro) continue
        const p = str(ro['path']) || path
        const url = str(ro['url'])
        if (p !== path || !url) continue
        const exp = Number(ro['expiresAtMs'] ?? ro['expires_at_ms'] ?? now + 15 * 60_000)
        const contentType = str(ro['contentType'] ?? ro['content_type']) || undefined
        const entry = { url, expiresAtMs: exp > 0 ? exp : now + 15 * 60_000, contentType }
        this.rememberPresignedRead(key, entry)
        return { url, contentType }
      }
    } catch (error) {
      opts?.signal?.throwIfAborted()
      throw error
    }
    return undefined
  }

  private triggerReconnect(): void {
    this.restartRequested = true
    if (this.currentAbort) {
      this.currentAbort.abort()
    }
    if (!this.loopPromise && !this.stopped) {
      this.loopPromise = this.runLoop().finally(() => {
        this.loopPromise = null
      })
    }
  }

  stop(): void {
    this.stopped = true
    this.busyScopes.clear()
    this.clearAllUnsolicitedRuns()
    if (this.streaming) this.notifyStreamState(false)
    this.frameSubscribers.clear()
    if (this.currentAbort) {
      this.currentAbort.abort()
      this.currentAbort = null
    }
  }

  private async seedWatermarks(client: GrokConnectClient, signal: AbortSignal): Promise<void> {
    const unseeded = [...this.cursors.values()].filter((cursor) => !cursor.seeded || cursor.backfillMinSeq !== undefined)
    for (let offset = 0; offset < unseeded.length; offset += 8) {
      const results = await Promise.allSettled(unseeded.slice(offset, offset + 8).map(async (cursor) => {
        try {
          const backfilling = cursor.backfillMinSeq !== undefined
          const floor = grokSeq(cursor.backfillMinSeq)
          const data = backfilling
            ? await readGrokTranscriptGap(client, cursor, { floor, signal })
            : await this.readInitialPage(client, cursor, signal)
          const generation = data.generation ?? cursor.generation
          const generationChanged = generation !== cursor.generation
          if (generationChanged) {
            this.resetCursor(cursor, generation)
            if (backfilling) cursor.backfillMinSeq = '0'
          }
          for (const entry of data.entries) {
            const publish = backfilling && (generationChanged || grokSeq(entry.updatedSeq) > floor)
            await this.applyEntry(client, cursor, entry, signal, publish)
          }
          cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, data.watermark)
          if (cursor.backfillMinSeq !== undefined) {
            cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, cursor.backfillMinSeq)
          }
          cursor.backfillMinSeq = undefined
          cursor.seeded = true
        } catch (error) {
          signal.throwIfAborted()
          if (cursor.backfillMinSeq !== undefined) throw error
          // If initial seeding fails, a subscription from zero still receives replay.
        }
      }))
      signal.throwIfAborted()
      const failure = results.find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
    }
  }

  private async readInitialPage(client: GrokConnectClient, cursor: AgentCursorState, signal: AbortSignal) {
    const { agentId, sessionId } = cursor
    const page = asObj(await client.listTranscriptEntries({ agentId, sessionId, limit: 20 }, signal)) ?? {}
    signal.throwIfAborted()
    const generation = Number(page['generation'])
    return {
      entries: transcriptEntries(page, agentId, sessionId).sort(compareGrokEntries),
      generation: Number.isSafeInteger(generation) && generation >= 0 ? generation : undefined,
      watermark: str(page['currentUpdatedSeq'] ?? page['current_updated_seq'] ?? page['updatedSeq'] ?? page['updated_seq'])
    }
  }

  private recoverAuth(rejectedToken: string | undefined): Promise<boolean> {
    if (!this.refreshAuth || this.stopped) return Promise.resolve(false)
    if (rejectedToken && this.lastRefreshedToken === rejectedToken) return Promise.resolve(false)
    if (this.authRefreshInFlight) return this.authRefreshInFlight
    const attempt = (async () => {
      try {
        const result = await this.refreshAuth!(rejectedToken)
        if (rejectedToken) this.lastRefreshedToken = rejectedToken
        const nextToken = (result as { tokens?: { accessToken?: string } } | null | undefined)?.tokens?.accessToken
        return Boolean(nextToken && nextToken !== rejectedToken)
      } catch {
        if (rejectedToken) this.lastRefreshedToken = rejectedToken
        return false
      }
    })()
    this.authRefreshInFlight = attempt
    return attempt.finally(() => {
      if (this.authRefreshInFlight === attempt) this.authRefreshInFlight = undefined
    })
  }

  private async runLoop(): Promise<void> {
    let consecutiveFailures = 0
    while (!this.stopped) {
      this.restartRequested = false
      const ac = new AbortController()
      const streamAc = new AbortController()
      const abortStream = () => streamAc.abort()
      ac.signal.addEventListener('abort', abortStream, { once: true })
      this.currentAbort = ac
      let lifetimeTimer: ReturnType<typeof setTimeout> | undefined
      const started = Date.now()
      let client: GrokConnectClient | undefined
      let streamError: unknown
      try {
        client = await this.createClient()
        streamAc.signal.throwIfAborted()
        await this.seedWatermarks(client, streamAc.signal)
        streamAc.signal.throwIfAborted()
        const cursors = [...this.cursors.values()].map((c) => ({
          agent_id: c.agentId, generation: c.generation, after_updated_seq: c.afterUpdatedSeq, session_id: c.sessionId
        }))
        this.notifyStreamState(true)
        for await (const frame of client.watchTranscripts({ cursors }, streamAc.signal)) {
          if (streamAc.signal.aborted) break
          const lifetimeMs = Number(frame['absolute_lifetime_ms'] ?? frame['absoluteLifetimeMs'] ?? 0)
          if (lifetimeMs > 5_000 && !lifetimeTimer) {
            lifetimeTimer = setTimeout(() => this.triggerReconnect(), Math.max(5_000, lifetimeMs - 3_000))
          }
          this.dispatchFrame(frame)
          await this.handleFrame(client, frame, streamAc.signal)
        }
      } catch (error) {
        streamError = error
      } finally {
        clearTimeout(lifetimeTimer)
        if (this.streaming) this.notifyStreamState(false)
        ac.signal.removeEventListener('abort', abortStream)
        streamAc.abort()
      }
      const refreshed = !this.stopped && !this.restartRequested && isGrokAuthError(streamError)
        ? await this.recoverAuth(client?.accessToken)
        : false
      if (!this.stopped && !this.restartRequested && !refreshed) {
        if (Date.now() - started > 30_000) consecutiveFailures = 0
        const authFailure = isGrokAuthError(streamError) ||
          (streamError instanceof GrokConnectError &&
            (streamError.status === 403 || streamError.code === 'not-connected' || streamError.code === 'permission_denied'))
        const baseMs = authFailure
          ? Math.min(60_000, Math.round(15_000 * Math.pow(1.5, Math.min(consecutiveFailures, 4))))
          : Math.min(20_000, Math.round(1_200 * Math.pow(1.7, consecutiveFailures)))
        consecutiveFailures++
        const retryAfterMs = streamError instanceof GrokConnectError ? streamError.retryAfterMs : undefined
        const backoffMs = retryAfterMs ? Math.min(60_000, Math.max(baseMs, retryAfterMs)) : baseMs
        await delay(backoffMs, undefined, { signal: ac.signal }).catch(() => undefined)
      } else {
        consecutiveFailures = 0
      }
      if (this.currentAbort === ac) this.currentAbort = null
    }
  }

  private emitClearedEntries(cursor: AgentCursorState): void {
    const { agentId, sessionId } = cursor
    if (!cursor.seeded || !this.isRouted(agentId, sessionId)) return
    const messageIds = cursor.revisions.liveIds().flatMap((id) => [`grok_${id}`, id])
    if (messageIds.length > 0) {
      this.emit({
        type: 'message_deleted',
        accountId: this.accountId,
        agentId,
        sessionId: sessionId || undefined,
        messageIds
      })
    }
  }

  private resetCursor(cursor: AgentCursorState, generation: number): void {
    this.emitClearedEntries(cursor)
    cursor.generation = generation
    cursor.afterUpdatedSeq = '0'
    cursor.backfillMinSeq = undefined
    cursor.lastBackfilled = undefined
    cursor.revisions = new GrokEntryRevisions()
    this.recentTools.delete(grokSessionKey(cursor.agentId, cursor.sessionId))
    this.busyScopes.delete(grokSessionKey(cursor.agentId, cursor.sessionId))
    this.clearUnsolicitedRun(grokSessionKey(cursor.agentId, cursor.sessionId))
    for (const [id, approval] of this.approvals) {
      if (approval.agentId === cursor.agentId && (approval.sessionId ?? '') === cursor.sessionId) this.approvals.delete(id)
    }
  }

  private async applyEntry(
    client: GrokConnectClient, cursor: AgentCursorState, raw: ParsedGrokTranscriptEntry,
    signal: AbortSignal, publish: boolean, allowUnsolicited = false
  ): Promise<void> {
    const { agentId, sessionId } = cursor
    const parsed = await hydrateGrokEntry(client, agentId, sessionId, raw, signal)
    signal.throwIfAborted()
    const revision = cursor.revisions.check(parsed)
    if (!revision) return
    // Do not claim the revision or advance the cursor until media resolution is complete.
    const resolvedMedia = publish && parsed.role === 'assistant'
      ? await this.resolveMediaUrls(client, agentId, sessionId, parsed.media, signal)
      : undefined
    signal.throwIfAborted()
    cursor.revisions.remember(parsed.entryId, revision)
    cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, parsed.updatedSeq)
    if (parsed.settledApprovalKey) this.removeApproval(parsed.settledApprovalKey)
    if (parsed.approval) {
      this.approvals.set(parsed.approval.id, parsed.approval)
      this.broadcastApprovals(agentId)
    }
    if (!publish) return
    const key = grokSessionKey(agentId, sessionId)
    const canTrackUnsolicited = allowUnsolicited && cursor.seeded && cursor.backfillMinSeq === undefined
    if (parsed.role === 'user') {
      this.recentTools.delete(key)
      if (canTrackUnsolicited) {
        this.noteUserPromptSent(agentId, sessionId)
      }
      return
    }
    let tools = this.recentTools.get(key)
    if (parsed.role === 'tool' && parsed.toolCall) {
      if (!tools) this.recentTools.set(key, (tools = new Map()))
      tools.set(parsed.toolCall.id, parsed.toolCall)
      if (tools.size > 12) tools.delete(tools.keys().next().value!)
    }
    if (parsed.role !== 'assistant') return
    const toolsArr = tools?.size ? [...tools.values()] : undefined
    if (parsed.text || parsed.widgets?.length || parsed.richWidgets?.length || resolvedMedia?.length) {
      this.emitAssistantEntry(agentId, sessionId, parsed, resolvedMedia, toolsArr)
      if (canTrackUnsolicited && !parsed.isStreaming) {
        this.recordUnsolicitedBubble(agentId, sessionId, parsed, resolvedMedia, toolsArr)
      }
    }
    if (!parsed.isStreaming) this.recentTools.delete(key)
  }

  private async handleFrame(client: GrokConnectClient, frame: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const rows = grokRows(frame)
    if (rows) {
      const agentId = str(rows['agentId'] ?? rows['agent_id'])
      const sessionId = str(rows['sessionId'] ?? rows['session_id'])
      if (!agentId) return
      const cursor = this.cursor(agentId, sessionId)
      const generation = Number(rows['generation'] ?? cursor.generation)
      if (Number.isSafeInteger(generation) && generation >= 0) {
        if (generation < cursor.generation) return
        if (generation > cursor.generation) this.resetCursor(cursor, generation)
      }
      const wasSeeded = cursor.seeded && cursor.backfillMinSeq === undefined
      const isReplay = Boolean(rows['isReplay'] ?? rows['is_replay'])
      cursor.seeded = true
      const entries = transcriptEntries(rows, agentId, sessionId)
      for (const entry of entries.sort(compareGrokEntries)) {
        await this.applyEntry(client, cursor, entry, signal, true, wasSeeded && !isReplay)
      }
      const deletes = Array.isArray(rows['deletes']) ? rows['deletes'] : []
      const deletedMessageIds: string[] = []
      for (const value of deletes) {
        const row = asObj(value)
        if (!row || !matchesGrokScope(row, agentId, sessionId, true)) continue
        const updatedSeq = str(row['updatedSeq'] ?? row['updated_seq'] ?? row['seq'])
        const id = str(row['entryId'] ?? row['entry_id'] ?? row['seq'])
        cursor.afterUpdatedSeq = maxSeqStr(cursor.afterUpdatedSeq, updatedSeq)
        if (!id || !cursor.revisions.remove(id, updatedSeq)) continue
        deletedMessageIds.push(`grok_${id}`)
        this.removeApproval(id)
      }
      if (deletedMessageIds.length && this.isRouted(agentId, sessionId)) this.emit({
        type: 'message_deleted', accountId: this.accountId, agentId, sessionId: sessionId || undefined, messageIds: deletedMessageIds
      })
      return
    }

    // 3. `agent_state` (`GrokBotAgentLiveState`)
    const liveStates = grokLiveAgentStates(frame)
    if (liveStates.length) {
      for (const live of liveStates) {
        this.setScopeBusy(live.agentId, live.sessionId ?? '', live.running || live.composing)
        this.handleUnsolicitedAgentState(live.agentId, live.sessionId, {
          running: live.running || live.composing,
          subagents: live.subagents,
          settlementOutcome: live.settlement?.outcome
        })
        if (live.sessionId !== undefined && !this.isRouted(live.agentId, live.sessionId)) continue
        const code = live.running ? '11' : '0'
        const mapped = ACTIVITY_LABELS[code]
        this.emit({
          type: 'activity',
          accountId: this.accountId,
          agentId: live.agentId,
          sessionId: live.sessionId,
          busy: live.running || live.composing,
          isComposing: live.composing,
          hasRunningSubagents: live.subagents,
          activityCode: code,
          activityText: mapped?.text ?? (live.composing ? '正在输入回复…' : live.running ? '正在运行…' : undefined),
          activityEmoji: mapped?.emoji
        })
      }
      return
    }
    const agentState = asObj(frame['agent_state'] ?? frame['agentState'])
    if (agentState) {
      const agentId = str(agentState['agentId'] ?? agentState['agent_id'])
      if (!agentId) return
      const sessionId = str(agentState['sessionId'] ?? agentState['session_id']) || undefined
      const isRunning = Boolean(agentState['isRunning'] ?? agentState['is_running'])
      const isComposing = Boolean(
        agentState['isComposingMessage'] ?? agentState['is_composing_message']
      )
      const hasSubagents = Boolean(
        agentState['hasRunningSubagents'] ?? agentState['has_running_subagents']
      )
      this.setScopeBusy(agentId, sessionId ?? '', isRunning || isComposing)
      this.handleUnsolicitedAgentState(agentId, sessionId, {
        running: isRunning || isComposing,
        subagents: hasSubagents
      })
      if (sessionId !== undefined && !this.isRouted(agentId, sessionId)) return
      const actObj = asObj(agentState['activity'])
      const code = str(actObj?.['code'] ?? (isRunning ? '11' : '0'))
      const mapped = ACTIVITY_LABELS[code]
      this.emit({
        type: 'activity',
        accountId: this.accountId,
        agentId,
        sessionId,
        busy: isRunning || isComposing,
        isComposing,
        hasRunningSubagents: hasSubagents,
        activityCode: code,
        activityText: mapped?.text ?? (isComposing ? '正在输入回复…' : isRunning ? '正在运行…' : undefined),
        activityEmoji: mapped?.emoji
      })
      return
    }

    // 4. `turn_failed` (`GrokBotTurnFailed`)
    const turnFailed = asObj(frame['turn_failed'] ?? frame['turnFailed'])
    if (turnFailed) {
      const agentId = str(turnFailed['agentId'] ?? turnFailed['agent_id'])
      if (!agentId) return
      const sessionId = str(turnFailed['sessionId'] ?? turnFailed['session_id']) || undefined
      this.setScopeBusy(agentId, sessionId ?? '', false)
      this.handleUnsolicitedAgentState(agentId, sessionId, {
        running: false,
        subagents: false,
        settlementOutcome: 'failed'
      })
      if (!this.isRouted(agentId, sessionId ?? '')) return
      const turnId = str(turnFailed['turnId'] ?? turnFailed['turn_id']) || undefined
      const code = str(turnFailed['code'] ?? 'FAILED')
      const summary = str(turnFailed['summary'] ?? 'Grok Bot 执行该轮对话失败')
      this.emit({
        type: 'turn_failed',
        accountId: this.accountId,
        agentId,
        sessionId,
        turnId,
        code,
        summary
      })
      return
    }

    // 5. `roster_changed` (`GrokBotRosterChanged`)
    const rosterChanged = asObj(frame['roster_changed'] ?? frame['rosterChanged'])
    if (rosterChanged) {
      const kind = str(rosterChanged['kind'] ?? 'UPDATED')
      const agentId = str(rosterChanged['agentId'] ?? rosterChanged['agent_id'])
      const agent = asObj(rosterChanged['agent']) ?? undefined
      if (agentId) {
        let targetsChanged = false
        if (kind.includes('DELETED')) {
          for (const [key, cur] of this.cursors) {
            if (cur.agentId !== agentId) continue
            this.cursors.delete(key)
            this.recentTools.delete(key)
            this.busyScopes.delete(key)
            this.clearUnsolicitedRun(key)
            targetsChanged = true
          }
          for (const [id, approval] of this.approvals) {
            if (approval.agentId === agentId) this.approvals.delete(id)
          }
        } else if (!this.cursors.has(grokSessionKey(agentId, ''))) {
          this.cursor(agentId, '')
          targetsChanged = true
        }
        if (targetsChanged && this.loopPromise && !this.stopped) this.triggerReconnect()
      }
      this.emit({
        type: 'roster_changed',
        accountId: this.accountId,
        kind,
        agentId,
        agent
      })
      return
    }

    // 6. `box_state` (`SandBoxStateChanged`)
    const boxState = asObj(frame['box_state'] ?? frame['boxState'])
    if (boxState) {
      this.emit({
        type: 'box_state',
        accountId: this.accountId,
        state: boxState
      })
      return
    }

    // 7. `page_title_changed` (`GrokBotPageTitleChanged`)
    const pageChanged = asObj(frame['page_title_changed'] ?? frame['pageTitleChanged'])
    if (pageChanged) {
      this.emit({
        type: 'page_changed',
        accountId: this.accountId,
        storeId: str(pageChanged['storeId'] ?? pageChanged['store_id']),
        canvasId: str(pageChanged['canvasId'] ?? pageChanged['canvas_id']) || undefined,
        documentId: str(pageChanged['documentId'] ?? pageChanged['document_id']),
        title: str(pageChanged['title']),
        contentChanged: Boolean(pageChanged['contentChanged'] ?? pageChanged['content_changed'])
      })
      return
    }

    // 8. `cleared` (`GrokBotTranscriptCleared`) -> bump generation and reset seq
    const cleared = asObj(frame['cleared'])
    if (cleared) {
      const agentId = str(cleared['agentId'] ?? cleared['agent_id'])
      const sessionId = str(cleared['sessionId'] ?? cleared['session_id'])
      const newGen = Number(cleared['newGeneration'] ?? cleared['new_generation'] ?? cleared['generation'] ?? 0)
      const cur = this.cursors.get(grokSessionKey(agentId, sessionId))
      if (cur && Number.isSafeInteger(newGen) && newGen > cur.generation) {
        this.resetCursor(cur, newGen)
      } else if (cur && (!Number.isSafeInteger(newGen) || newGen <= 0)) {
        this.emitClearedEntries(cur)
        cur.seeded = false
        this.triggerReconnect()
      }
      return
    }

    // 9. `cursor_too_old` (`GrokBotTranscriptCursorTooOld`) -> backfill missed gap and reconnect
    const tooOld = asObj(frame['cursor_too_old'] ?? frame['cursorTooOld'])
    if (tooOld) {
      const agentId = str(tooOld['agentId'] ?? tooOld['agent_id'])
      const sessionId = str(tooOld['sessionId'] ?? tooOld['session_id'])
      const cur = this.cursors.get(grokSessionKey(agentId, sessionId))
      if (cur) {
        const floor = cur.afterUpdatedSeq
        const hint = grokCursorRecoveryHint(tooOld)
        const repeated = cur.lastBackfilled === floor
        cur.lastBackfilled = floor
        cur.backfillMinSeq = floor
        cur.afterUpdatedSeq = maxSeqStr(floor, hint)
        if (repeated) {
          throw new GrokConnectError(0, 'Grok transcript cursor is still expired after backfill', 'cursor_too_old')
        }
        this.triggerReconnect()
      }
      return
    }

    // 12. `access_denied` (`GrokBotTranscriptAccessDenied`) -> drop revoked cursors or refresh auth
    const accessDenied = asObj(frame['access_denied'] ?? frame['accessDenied'])
    if (accessDenied) {
      const agentId = str(accessDenied['agentId'] ?? accessDenied['agent_id'])
      const sessionId = str(accessDenied['sessionId'] ?? accessDenied['session_id'])
      if (agentId) {
        let removed = false
        for (const [key, cur] of this.cursors) {
          if (cur.agentId !== agentId || (sessionId && cur.sessionId !== sessionId)) continue
          this.cursors.delete(key)
          this.recentTools.delete(key)
          this.busyScopes.delete(key)
          this.clearUnsolicitedRun(key)
          removed = true
        }
        if (removed && !this.stopped) this.triggerReconnect()
      } else {
        throw new GrokConnectError(
          401,
          str(accessDenied['reason'] ?? accessDenied['message']) || 'Watch access denied',
          'unauthenticated'
        )
      }
    }
  }

  private isRouted(agentId: string, sessionId: string): boolean {
    return !this.boundAgents.has(agentId) || this.conversationsByScope.has(grokSessionKey(agentId, sessionId))
  }
}

export function ensureGrokAccountWatch(opts: {
  accountId: string
  agentIds?: string[]
  conversationMap?: Record<string, string | string[]>
  targets?: GrokWatchTarget[]
  createClient: () => Promise<GrokConnectClient>
  refreshAuth?: (rejectedAccessToken?: string) => Promise<unknown>
  emit: (event: GrokMainEvent) => void
}): GrokAccountWatchHandle {
  let ctrl = watches.get(opts.accountId)
  if (!ctrl) {
    ctrl = new AccountWatchController({
      accountId: opts.accountId,
      createClient: opts.createClient,
      refreshAuth: opts.refreshAuth,
      emit: opts.emit
    })
    watches.set(opts.accountId, ctrl)
  }
  ctrl.updateTargets(opts.agentIds, opts.conversationMap, opts.targets)
  return ctrl
}

export function getGrokAccountWatch(accountId: string): GrokAccountWatchHandle | undefined {
  return watches.get(accountId)
}

export function restartGrokAccountWatch(accountId: string): void {
  const watch = watches.get(accountId)
  if (watch) watches.set(accountId, watch.restartIdentity())
}

export function rebindGrokAccountWatch(accountId: string): void {
  if (accountId === '*') {
    for (const ctrl of watches.values()) ctrl.rebindNetwork()
    return
  }
  watches.get(accountId)?.rebindNetwork()
}

export function stopGrokAccountWatch(accountId: string): void {
  if (accountId === '*') {
    for (const ctrl of watches.values()) ctrl.stop()
    watches.clear()
    return
  }
  const ctrl = watches.get(accountId)
  if (ctrl) {
    ctrl.stop()
    watches.delete(accountId)
  }
}
