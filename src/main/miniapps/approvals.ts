import { randomUUID } from 'node:crypto'
import {
  MINI_APP_APPROVAL_DEFAULT_TIMEOUT_MS,
  MINI_APP_DECISION_ID_PREFIX,
  type MiniAppApprovalDecisionView,
  type MiniAppDecideResult,
  type MiniAppJsonSchema
} from '@shared/miniApps'
import { redactDispatchSummary } from '../mcp/dispatchAuditLog'

export const MINI_APP_APPROVAL_MAX_PENDING = 20

export type MiniAppApprovalResolution = 'approved' | 'rejected' | 'timeout' | 'revoked' | 'stale'

export interface MiniAppApprovalRequest {
  appId: string
  name: string
  description: string
  tokenId: string
  tokenLabel: string
  clientAddress: string
  digest: string
  inputSchema: MiniAppJsonSchema
  outputSchema: MiniAppJsonSchema
  code: string
  permissions: readonly string[]
  isUpdate: boolean
  timeoutMs?: number
}

export type MiniAppApprovalValidator = (
  card: MiniAppApprovalDecisionView
) => { ok: true } | { ok: false; code: 'stale_digest' | 'token_revoked' | 'unknown_decision'; message: string }

interface PendingMiniAppApproval {
  view: MiniAppApprovalDecisionView
  resolve: (outcome: MiniAppApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
  resolvedOptionId?: 'approve' | 'reject'
}

/**
 * Decision Inbox coordinator for mini-app approvals (#298).
 * Auto-rejects on timeout (default 60s), coalesces concurrent clicks, and
 * re-validates live store + token state immediately before approving.
 */
export class MiniAppApprovalCoordinator {
  private readonly pending = new Map<string, PendingMiniAppApproval>()
  private readonly recentResolved = new Map<string, 'approve' | 'reject' | 'expired'>()
  private readonly timeoutMs: number
  private readonly maxPending: number
  private readonly onChanged?: () => void
  private readonly now: () => number

  constructor(opts: {
    timeoutMs?: number
    maxPending?: number
    onChanged?: () => void
    now?: () => number
  } = {}) {
    this.timeoutMs = opts.timeoutMs ?? MINI_APP_APPROVAL_DEFAULT_TIMEOUT_MS
    this.maxPending = Math.max(1, opts.maxPending ?? MINI_APP_APPROVAL_MAX_PENDING)
    this.onChanged = opts.onChanged
    this.now = opts.now ?? Date.now
  }

  requestApproval(request: MiniAppApprovalRequest): Promise<MiniAppApprovalResolution> {
    if (this.pending.size >= this.maxPending) return Promise.resolve('rejected')
    const now = this.now()
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const id = `${MINI_APP_DECISION_ID_PREFIX}${randomUUID()}`
    const view: MiniAppApprovalDecisionView = {
      id,
      appId: request.appId.slice(0, 64),
      name: redactDispatchSummary(request.name, 80),
      description: redactDispatchSummary(request.description, 500),
      tokenId: request.tokenId.slice(0, 80),
      tokenLabel: redactDispatchSummary(request.tokenLabel, 80),
      clientAddress: request.clientAddress.slice(0, 80),
      digest: request.digest,
      inputSchema: structuredClone(request.inputSchema),
      outputSchema: structuredClone(request.outputSchema),
      code: request.code,
      permissions: [...request.permissions],
      isUpdate: request.isUpdate === true,
      createdAtMs: now,
      expiresAtMs: now + timeoutMs,
      status: 'pending'
    }
    const promise = new Promise<MiniAppApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { view, resolve, timer })
    })
    this.onChanged?.()
    return promise
  }

  private remember(id: string, outcome: 'approve' | 'reject' | 'expired'): void {
    this.recentResolved.set(id, outcome)
    while (this.recentResolved.size > this.maxPending * 2) {
      const oldest = this.recentResolved.keys().next().value
      if (oldest === undefined) break
      this.recentResolved.delete(oldest)
    }
  }

  private settle(
    id: string,
    resolution: MiniAppApprovalResolution,
    optionId?: 'approve' | 'reject'
  ): void {
    const entry = this.pending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(id)
    if (optionId) this.remember(id, optionId)
    else if (resolution === 'timeout') this.remember(id, 'expired')
    this.onChanged?.()
    entry.resolve(resolution)
  }

  list(): MiniAppApprovalDecisionView[] {
    const now = this.now()
    const out: MiniAppApprovalDecisionView[] = []
    for (const entry of this.pending.values()) {
      if (entry.view.expiresAtMs <= now) continue
      out.push({ ...entry.view })
    }
    return out.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
  }

  async decide(
    decisionId: string,
    optionId: string,
    validate?: MiniAppApprovalValidator
  ): Promise<MiniAppDecideResult> {
    if (optionId !== 'approve' && optionId !== 'reject') {
      return { ok: false, code: 'invalid_option', message: 'Option is not valid for this decision' }
    }
    const entry = this.pending.get(decisionId)
    if (!entry) {
      const previous = this.recentResolved.get(decisionId)
      if (previous === 'expired') {
        return { ok: false, code: 'decision_expired', message: 'This decision has expired' }
      }
      if (previous) {
        return previous === optionId
          ? { ok: true, optionId, alreadyResolved: true }
          : { ok: false, code: 'already_resolved', message: 'This decision was already resolved' }
      }
      return { ok: false, code: 'unknown_decision', message: 'Decision not found' }
    }
    if (entry.view.expiresAtMs <= this.now()) {
      this.settle(decisionId, 'timeout')
      return { ok: false, code: 'decision_expired', message: 'This decision has expired' }
    }
    if (entry.resolvedOptionId) {
      return entry.resolvedOptionId === optionId
        ? { ok: true, optionId, alreadyResolved: true }
        : { ok: false, code: 'already_resolved', message: 'This decision is already being resolved' }
    }
    if (optionId === 'approve' && validate) {
      const check = validate(entry.view)
      if (!check.ok) {
        this.settle(decisionId, check.code === 'token_revoked' ? 'revoked' : 'stale')
        return { ok: false, code: check.code, message: check.message }
      }
    }
    entry.resolvedOptionId = optionId
    this.settle(decisionId, optionId === 'approve' ? 'approved' : 'rejected', optionId)
    return { ok: true, optionId }
  }

  cancelForToken(tokenId: string): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.view.tokenId === tokenId) this.settle(id, 'revoked')
    }
  }

  cancelForApp(appId: string): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.view.appId === appId) this.settle(id, 'stale')
    }
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, 'revoked')
    }
  }
}
