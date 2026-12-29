import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Session } from 'electron'
import type { MuseMediaPartView, MuseRichWidgetView } from '@shared/ipc'
import { hasRunningHarkTools } from '@shared/harkTools'
import type { TeamRoomState } from '@shared/teamEngine'
import * as harkClient from './harkClient'
import type { HarkChatMessage, HarkConversationSyncState } from './harkClient'
import { mapHarkMedia, mapHarkRichWidgets } from './harkMessageMapper'

export interface HarkUnsolicitedMessage {
  accountId: string
  conversationId: string
  messageId: string
  text: string
  media?: MuseMediaPartView[]
  richWidgets?: MuseRichWidgetView[]
}

export interface HarkRoomObserverDeps {
  preparedSessionForAccount: (accountId: string) => Promise<Session>
  readHarkStream: (
    ses: Session,
    conversationId: string,
    manager: string,
    dial: string,
    signal: AbortSignal,
    onFrame: (data: string) => void,
    idleMs?: number,
    keepAliveOnHeartbeat?: boolean
  ) => Promise<void>
  pollHarkConversation: (
    ses: Session,
    conversationId: string,
    manager: string,
    options: { first: boolean; cursor?: string; floor?: string; signal?: AbortSignal }
  ) => Promise<{ frames?: string[]; cursor?: string; floor?: string } | null>
  registerHarkViewStop: (accountId: string, stop: () => void) => () => void
  createSyncState: () => HarkConversationSyncState
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  randomUUID: () => string
  now: () => number
  pollDelayMs: number
  maxPollsPerFallback: number
  reconnectBackoffBaseMs: number
  reconnectBackoffMaxMs: number
  streamIdleMs?: number
}

export interface HarkRoomAsyncObserverOptions {
  isBusy: (accountId: string, conversationId: string) => boolean
  onUnsolicitedMessage: (msg: HarkUnsolicitedMessage) => void | Promise<void>
  onError?: (err: unknown, ctx: { accountId: string; conversationId: string }) => void
  deps?: Partial<HarkRoomObserverDeps>
}

interface ActiveRoomWatch {
  readonly key: string
  readonly accountId: string
  readonly conversationId: string
  readonly controller: AbortController
  readonly syncState: HarkConversationSyncState
  readonly knownMessageIds: Set<string>
  baselineSeeded: boolean
  stopped: boolean
  stop: () => void
}

const DEFAULT_POLL_DELAY_MS = 3_000
const DEFAULT_MAX_POLLS_PER_FALLBACK = 5
const DEFAULT_RECONNECT_BACKOFF_BASE_MS = 2_000
const DEFAULT_RECONNECT_BACKOFF_MAX_MS = 15_000
const IMMEDIATE_FAILURE_WINDOW_MS = 5_000

const IN_PROGRESS_JOB_STATUSES = new Set([
  'running',
  'pending',
  'queued',
  'active',
  'started',
  'in_progress'
])

function watchKey(accountId: string, conversationId: string): string {
  return `${accountId}\0${conversationId}`
}

function isUserRole(role: string | undefined): boolean {
  return /^user$/i.test(String(role ?? '').trim())
}

function isUnauthorizedHarkError(err: unknown): boolean {
  if (
    typeof harkClient.HarkApiError === 'function' &&
    err instanceof harkClient.HarkApiError &&
    err.status === 401
  ) {
    return true
  }
  if (err && typeof err === 'object') {
    const rec = err as { name?: unknown; status?: unknown }
    if (rec.name === 'HarkApiError' && rec.status === 401) return true
  }
  return false
}

export function isHarkMessageInProgress(msg: HarkChatMessage): boolean {
  if (msg.isStreaming === true) return true
  if (typeof msg.jobStatus === 'string') {
    if (IN_PROGRESS_JOB_STATUSES.has(msg.jobStatus.trim().toLowerCase())) {
      return true
    }
  }
  if (hasRunningHarkTools(msg.toolCalls)) return true
  return false
}

function addKnownMessageId(known: Set<string>, rawId: string | undefined): void {
  const trimmed = rawId?.trim()
  if (!trimmed) return
  known.add(trimmed)
  const stripped = trimmed.replace(/^hark_/, '')
  if (stripped) known.add(stripped)
}

function formatHarkTeamMessageId(rawId: string): string {
  return rawId.startsWith('hark_') ? rawId : `hark_${rawId}`
}

function createDefaultDeps(): HarkRoomObserverDeps {
  return {
    preparedSessionForAccount: (accountId) => {
      if (typeof harkClient.preparedSessionForAccount !== 'function') {
        return Promise.reject(new Error('Hark session unavailable'))
      }
      return harkClient.preparedSessionForAccount(accountId)
    },
    readHarkStream: (ses, conversationId, manager, dial, signal, onFrame, idleMs, keepAliveOnHeartbeat) => {
      if (typeof harkClient.readHarkStream !== 'function') {
        return Promise.reject(new Error('Hark stream unavailable'))
      }
      return harkClient.readHarkStream(
        ses,
        conversationId,
        manager,
        dial,
        signal,
        onFrame,
        idleMs,
        keepAliveOnHeartbeat
      )
    },
    pollHarkConversation: (ses, conversationId, manager, options) => {
      if (typeof harkClient.pollHarkConversation !== 'function') {
        return Promise.reject(new Error('Hark poll unavailable'))
      }
      return harkClient.pollHarkConversation(ses, conversationId, manager, options)
    },
    registerHarkViewStop: (accountId, stop) => {
      if (typeof harkClient.registerHarkViewStop !== 'function') {
        return () => undefined
      }
      return harkClient.registerHarkViewStop(accountId, stop)
    },
    createSyncState: () => new harkClient.HarkConversationSyncState(),
    sleep: async (ms, signal) => {
      if (ms <= 0 || signal?.aborted) return
      await delay(ms, undefined, { signal })
    },
    randomUUID,
    now: () => Date.now(),
    pollDelayMs: DEFAULT_POLL_DELAY_MS,
    maxPollsPerFallback: DEFAULT_MAX_POLLS_PER_FALLBACK,
    reconnectBackoffBaseMs: DEFAULT_RECONNECT_BACKOFF_BASE_MS,
    reconnectBackoffMaxMs: DEFAULT_RECONNECT_BACKOFF_MAX_MS
  }
}

/**
 * Maintains persistent Hark `/api/sync/conversation` SSE streams (with bounded
 * `/api/sync/poll` fallback) ONLY for active Team rooms (`executing` or `waiting_user`)
 * where a Hark member participated in the current epoch, forwarding newly settled
 * unsolicited assistant replies to TeamEngine to auto-wake the Conductor.
 */
export class HarkRoomAsyncObserver {
  private readonly watches = new Map<string, ActiveRoomWatch>()
  private readonly authExpiredKeys = new Set<string>()
  private readonly deps: HarkRoomObserverDeps
  private disposed = false

  constructor(private readonly options: HarkRoomAsyncObserverOptions) {
    this.deps = {
      ...createDefaultDeps(),
      ...(options.deps ?? {})
    }
  }

  activeWatchCount(): number {
    return this.watches.size
  }

  isWatching(accountId: string, conversationId: string): boolean {
    return this.watches.has(watchKey(accountId, conversationId))
  }

  syncDesiredRooms(states: readonly TeamRoomState[]): void {
    if (this.disposed) return

    const desired = new Map<
      string,
      { accountId: string; conversationId: string; knownIds: Set<string> }
    >()

    for (const state of states) {
      if (state.frozen) continue
      if (!state.taskId?.trim()) continue
      if (state.phase !== 'executing' && state.phase !== 'waiting_user') continue

      for (const member of state.members) {
        if (member.platform !== 'hark') continue
        const accountId = member.accountId?.trim()
        const conversationId = member.sessionId?.trim()
        if (!accountId || !conversationId) continue

        const participatedInEpoch = state.items.some(
          (item) => item.epoch === state.epoch && item.ownerBotId === member.botId
        )
        if (!participatedInEpoch) continue

        const key = watchKey(accountId, conversationId)
        let entry = desired.get(key)
        if (!entry) {
          entry = { accountId, conversationId, knownIds: new Set<string>() }
          desired.set(key, entry)
        }
        for (const msg of state.messages) {
          addKnownMessageId(entry.knownIds, msg.id)
        }
      }
    }

    // Clear auth-expired tombstones for watches that left the desired set so a future task can retry
    for (const key of [...this.authExpiredKeys]) {
      if (!desired.has(key)) {
        this.authExpiredKeys.delete(key)
      }
    }

    // Immediately tear down any active watch that is no longer desired
    for (const [key, watch] of [...this.watches.entries()]) {
      if (!desired.has(key)) {
        watch.stop()
      }
    }

    // Seed known IDs into existing watches or start new watches
    for (const [key, target] of desired.entries()) {
      const existing = this.watches.get(key)
      if (existing) {
        for (const id of target.knownIds) {
          existing.knownMessageIds.add(id)
        }
        continue
      }
      if (this.authExpiredKeys.has(key)) continue
      this.startWatch(key, target.accountId, target.conversationId, target.knownIds)
    }
  }

  dispose(): void {
    this.disposed = true
    this.authExpiredKeys.clear()
    for (const watch of [...this.watches.values()]) {
      watch.stop()
    }
    this.watches.clear()
  }

  private startWatch(
    key: string,
    accountId: string,
    conversationId: string,
    initialKnownIds: Set<string>
  ): void {
    const controller = new AbortController()
    const syncState = this.deps.createSyncState()
    const knownMessageIds = new Set<string>(initialKnownIds)

    let unregister: () => void = () => undefined
    const watch: ActiveRoomWatch = {
      key,
      accountId,
      conversationId,
      controller,
      syncState,
      knownMessageIds,
      baselineSeeded: false,
      stopped: false,
      stop: () => {
        if (watch.stopped) return
        watch.stopped = true
        controller.abort()
        try {
          unregister()
        } catch {
          /* ignore */
        }
        if (this.watches.get(key) === watch) {
          this.watches.delete(key)
        }
      }
    }

    unregister = this.deps.registerHarkViewStop(accountId, watch.stop)
    this.watches.set(key, watch)

    void this.runWatchLoop(watch).catch((err) => {
      if (!watch.stopped && !controller.signal.aborted) {
        this.options.onError?.(err, { accountId, conversationId })
      }
    }).finally(() => {
      watch.stop()
    })
  }

  private seedBaseline(watch: ActiveRoomWatch): void {
    for (const msg of watch.syncState.orderedMessages()) {
      if (!isHarkMessageInProgress(msg)) {
        addKnownMessageId(watch.knownMessageIds, msg.id)
      }
    }
    watch.baselineSeeded = true
  }

  private handleStreamFrame(watch: ActiveRoomWatch, frame: string): void {
    if (watch.stopped || watch.controller.signal.aborted) return
    const prevRevision = watch.syncState.historyRevision
    watch.syncState.applyFrame(frame)
    if (watch.syncState.historyRevision === prevRevision) return

    if (!watch.baselineSeeded) {
      this.seedBaseline(watch)
      return
    }
    this.evaluateWatchState(watch)
  }

  private handlePollFrames(watch: ActiveRoomWatch, frames: readonly string[]): void {
    if (watch.stopped || watch.controller.signal.aborted) return
    let postBaselineRevisionAdvanced = false

    for (const frame of frames) {
      if (watch.stopped || watch.controller.signal.aborted) return
      const prevRevision = watch.syncState.historyRevision
      watch.syncState.applyFrame(frame)
      if (watch.syncState.historyRevision === prevRevision) continue

      if (!watch.baselineSeeded) {
        this.seedBaseline(watch)
      } else {
        postBaselineRevisionAdvanced = true
      }
    }

    if (postBaselineRevisionAdvanced && watch.baselineSeeded) {
      this.evaluateWatchState(watch)
    }
  }

  private evaluateWatchState(watch: ActiveRoomWatch): void {
    if (watch.stopped || watch.controller.signal.aborted || !watch.baselineSeeded) return

    const messages = watch.syncState.orderedMessages()
    const assistantMessages = messages.filter((m) => !isUserRole(m.role))

    // Busy-turn isolation: never emit unsolicited updates while an active turn/send owns this conversation,
    // and record already-settled assistant IDs so they cannot be emitted retroactively once the turn ends.
    if (this.options.isBusy(watch.accountId, watch.conversationId)) {
      for (const msg of assistantMessages) {
        if (!isHarkMessageInProgress(msg)) {
          addKnownMessageId(watch.knownMessageIds, msg.id)
        }
      }
      return
    }

    // Wait until NO assistant message in the conversation is still streaming / running
    if (assistantMessages.some((m) => isHarkMessageInProgress(m))) {
      return
    }

    const unseen: Array<{
      msg: HarkChatMessage
      text: string
      media?: MuseMediaPartView[]
      richWidgets?: MuseRichWidgetView[]
    }> = []

    for (const msg of assistantMessages) {
      if (
        watch.knownMessageIds.has(msg.id) ||
        watch.knownMessageIds.has(formatHarkTeamMessageId(msg.id))
      ) {
        continue
      }
      const text = msg.content.trim()
      const media = mapHarkMedia(msg)
      const richWidgets = mapHarkRichWidgets(msg)
      if (!text && !media?.length && !richWidgets?.length) continue
      unseen.push({ msg, text, media, richWidgets })
    }

    if (unseen.length === 0) return

    // Mark all unseen IDs immediately to prevent duplicates or re-entrant emissions
    for (const entry of unseen) {
      addKnownMessageId(watch.knownMessageIds, entry.msg.id)
    }

    const combinedText = unseen
      .map((entry) => entry.text)
      .filter((t) => t.length > 0)
      .join('\n\n')

    const combinedMedia: MuseMediaPartView[] = []
    const seenMediaPaths = new Set<string>()
    for (const entry of unseen) {
      for (const item of entry.media ?? []) {
        if (seenMediaPaths.has(item.path)) continue
        seenMediaPaths.add(item.path)
        combinedMedia.push(item)
      }
    }

    const combinedRichWidgets: MuseRichWidgetView[] = []
    for (const entry of unseen) {
      for (const widget of entry.richWidgets ?? []) {
        combinedRichWidgets.push(widget)
      }
    }

    const last = unseen[unseen.length - 1]!
    const payload: HarkUnsolicitedMessage = {
      accountId: watch.accountId,
      conversationId: watch.conversationId,
      messageId: formatHarkTeamMessageId(last.msg.id),
      text: combinedText,
      ...(combinedMedia.length > 0 ? { media: combinedMedia } : {}),
      ...(combinedRichWidgets.length > 0 ? { richWidgets: combinedRichWidgets } : {})
    }

    try {
      const maybePromise = this.options.onUnsolicitedMessage(payload)
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch((err) => {
          this.options.onError?.(err, {
            accountId: watch.accountId,
            conversationId: watch.conversationId
          })
        })
      }
    } catch (err) {
      this.options.onError?.(err, {
        accountId: watch.accountId,
        conversationId: watch.conversationId
      })
    }
  }

  private async sleepAbortSafe(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return
    try {
      await this.deps.sleep(ms, signal)
    } catch {
      /* abort or cancelled sleep */
    }
  }

  private async runWatchLoop(watch: ActiveRoomWatch): Promise<void> {
    const signal = watch.controller.signal
    let session: Session
    try {
      session = await this.deps.preparedSessionForAccount(watch.accountId)
    } catch (err) {
      if (!signal.aborted) {
        this.options.onError?.(err, {
          accountId: watch.accountId,
          conversationId: watch.conversationId
        })
      }
      return
    }
    if (signal.aborted || watch.stopped) return

    const sseManager = this.deps.randomUUID()
    let dial = 'initial'
    let authExpired = false
    let consecutiveImmediateFailures = 0

    while (!signal.aborted && !watch.stopped && !authExpired) {
      const streamStartedAt = this.deps.now()
      let sawFrameInStream = false

      try {
        await this.deps.readHarkStream(
          session,
          watch.conversationId,
          sseManager,
          dial,
          signal,
          (frame) => {
            sawFrameInStream = true
            this.handleStreamFrame(watch, frame)
          },
          this.deps.streamIdleMs,
          true
        )
      } catch (error) {
        if (isUnauthorizedHarkError(error)) {
          authExpired = true
          break
        }
        // Non-401 stream errors drop into bounded poll fallback below
      }

      if (signal.aborted || watch.stopped || authExpired) break

      const streamDurationMs = this.deps.now() - streamStartedAt
      if (sawFrameInStream || streamDurationMs >= IMMEDIATE_FAILURE_WINDOW_MS) {
        consecutiveImmediateFailures = 0
      } else {
        consecutiveImmediateFailures++
      }

      dial = 'reconnect'
      const pollManager = this.deps.randomUUID()
      let first = true
      let cursor: string | undefined
      let floor: string | undefined

      for (
        let attempt = 0;
        attempt < this.deps.maxPollsPerFallback && !signal.aborted && !watch.stopped && !authExpired;
        attempt++
      ) {
        let page: { frames?: string[]; cursor?: string; floor?: string } | null = null
        try {
          page = await this.deps.pollHarkConversation(session, watch.conversationId, pollManager, {
            first,
            cursor,
            floor,
            signal
          })
        } catch (error) {
          if (isUnauthorizedHarkError(error)) {
            authExpired = true
            break
          }
          page = null
        }

        if (signal.aborted || watch.stopped || authExpired) break

        if (page && typeof page === 'object') {
          first = false
          if (page.cursor) cursor = page.cursor
          if (page.floor) floor = page.floor
          if (Array.isArray(page.frames) && page.frames.length > 0) {
            this.handlePollFrames(watch, page.frames)
          }
        }

        if (signal.aborted || watch.stopped || authExpired) break
        await this.sleepAbortSafe(this.deps.pollDelayMs, signal)
      }

      if (signal.aborted || watch.stopped || authExpired) break

      if (consecutiveImmediateFailures > 0) {
        const backoffMs = Math.min(
          this.deps.reconnectBackoffMaxMs,
          this.deps.reconnectBackoffBaseMs * Math.pow(2, Math.min(consecutiveImmediateFailures - 1, 4))
        )
        await this.sleepAbortSafe(backoffMs, signal)
      }
    }

    if (authExpired && !this.disposed) {
      this.authExpiredKeys.add(watch.key)
    }
  }
}
