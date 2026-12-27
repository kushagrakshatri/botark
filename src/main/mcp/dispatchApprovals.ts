import { randomUUID } from 'node:crypto'
import type { DispatchApprovalDecisionView, DispatchDecideResult, DispatchOperationCategory } from '@shared/dispatchMcp'
import { redactDispatchSummary } from './dispatchAuditLog'

export const DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS = 60_000
export const DISPATCH_APPROVAL_MAX_PENDING = 20
export const DISPATCH_APPROVAL_SUMMARY_MAX_CHARS = 800

export type DispatchApprovalResolution = 'approved' | 'denied' | 'timeout' | 'revoked'

export interface DispatchApprovalRequest {
  /** Optional explicit decision id so external coordinators (e.g. TeamEngine) can share the same id. */
  id?: string
  tokenId: string
  tokenLabel: string
  clientAddress: string
  tool: string
  category: DispatchOperationCategory
  target?: string
  agentName?: string
  accountLabel?: string
  summary: string
  timeoutMs?: number
}

interface PendingApproval {
  view: DispatchApprovalDecisionView
  resolve: (outcome: DispatchApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
  resolvedOptionId?: 'allow_once' | 'deny'
}

export class DispatchApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly recentResolved = new Map<string, 'allow_once' | 'deny' | 'expired'>()
  private readonly timeoutMs: number
  private readonly maxPending: number
  private readonly onChanged?: () => void

  constructor(opts: { timeoutMs?: number; maxPending?: number; onChanged?: () => void } = {}) {
    this.timeoutMs = opts.timeoutMs ?? DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS
    this.maxPending = Math.max(1, opts.maxPending ?? DISPATCH_APPROVAL_MAX_PENDING)
    this.onChanged = opts.onChanged
  }

  requestApproval(request: DispatchApprovalRequest): Promise<DispatchApprovalResolution> {
    if (this.pending.size >= this.maxPending) {
      return Promise.resolve('denied')
    }
    const now = Date.now()
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const id = request.id?.trim() || `dispatch:${randomUUID()}`
    const summary = redactDispatchSummary(request.summary, DISPATCH_APPROVAL_SUMMARY_MAX_CHARS)
    const view: DispatchApprovalDecisionView = {
      id,
      tokenId: request.tokenId,
      tokenLabel: redactDispatchSummary(request.tokenLabel, 80),
      clientAddress: request.clientAddress.slice(0, 80),
      tool: request.tool,
      category: request.category,
      ...(request.target ? { target: request.target } : {}),
      ...(request.agentName ? { agentName: request.agentName.slice(0, 160) } : {}),
      ...(request.accountLabel ? { accountLabel: request.accountLabel.slice(0, 160) } : {}),
      summary,
      createdAtMs: now,
      expiresAtMs: now + timeoutMs,
      status: 'pending'
    }
    const promise = new Promise<DispatchApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { view, resolve, timer })
    })
    this.onChanged?.()
    return promise
  }

  private remember(id: string, outcome: 'allow_once' | 'deny' | 'expired'): void {
    this.recentResolved.set(id, outcome)
    while (this.recentResolved.size > this.maxPending * 2) {
      const oldest = this.recentResolved.keys().next().value
      if (oldest === undefined) break
      this.recentResolved.delete(oldest)
    }
  }

  private settle(id: string, resolution: DispatchApprovalResolution, optionId?: 'allow_once' | 'deny'): void {
    const entry = this.pending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(id)
    if (optionId) this.remember(id, optionId)
    else if (resolution === 'timeout') this.remember(id, 'expired')
    this.onChanged?.()
    entry.resolve(resolution)
  }

  list(): DispatchApprovalDecisionView[] {
    const now = Date.now()
    const out: DispatchApprovalDecisionView[] = []
    for (const entry of this.pending.values()) {
      if (entry.view.expiresAtMs <= now) continue
      out.push({ ...entry.view })
    }
    return out.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
  }

  async decide(decisionId: string, optionId: string): Promise<DispatchDecideResult> {
    if (optionId !== 'allow_once' && optionId !== 'deny') {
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
    if (entry.view.expiresAtMs <= Date.now()) {
      this.settle(decisionId, 'timeout')
      return { ok: false, code: 'decision_expired', message: 'This decision has expired' }
    }
    if (entry.resolvedOptionId) {
      return entry.resolvedOptionId === optionId
        ? { ok: true, optionId, alreadyResolved: true }
        : { ok: false, code: 'already_resolved', message: 'This decision is already being resolved' }
    }
    entry.resolvedOptionId = optionId
    this.settle(decisionId, optionId === 'allow_once' ? 'approved' : 'denied', optionId)
    return { ok: true, optionId }
  }

  cancelForToken(tokenId: string): void {
    let changed = false
    for (const [id, entry] of this.pending) {
      if (entry.view.tokenId !== tokenId) continue
      changed = true
      this.settle(id, 'revoked')
    }
    if (changed) this.onChanged?.()
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, 'denied')
    }
  }
}
