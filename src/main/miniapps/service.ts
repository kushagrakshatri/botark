import {
  MINI_APP_ID_RE,
  MINI_APP_UNTRUSTED_NOTICE,
  type MiniAppApprovalDecisionView,
  type MiniAppCallSuccessEnvelope,
  type MiniAppDecideResult,
  type MiniAppJsonSchema,
  type MiniAppSummaryView,
  type MiniAppView
} from '@shared/miniApps'
import type { DispatchAuditInput } from '../mcp/dispatchAuditLog'
import { MiniAppApprovalCoordinator } from './approvals'
import { validateJsonValueAgainstSchema } from './jsonSchema'
import { MiniAppSandbox, clampMiniAppTimeoutMs } from './sandbox'
import { sanitizeUntrustedText, sanitizeUntrustedJsonValue } from './sanitize'
import { MiniAppStore, toMiniAppSummary, type MiniAppSubmissionInput } from './store'

export interface MiniAppCallerContext {
  tokenId: string
  credentialId?: string
  tokenLabel: string
  /** Optional per-token mini-app allowlist. `undefined` = inherit all approved apps; `[]` = none. */
  allowedMiniApps?: readonly string[]
}

export type MiniAppToolResponse =
  | { ok: true; app?: MiniAppSummaryView; mini_apps?: MiniAppSummaryView[]; message?: string }
  | MiniAppCallSuccessEnvelope
  | { ok: false; error: string; message: string; path?: string }

export interface MiniAppServiceOptions {
  store: MiniAppStore
  sandbox?: MiniAppSandbox
  approvals?: MiniAppApprovalCoordinator
  isCallerActive?: (tokenId: string, credentialId?: string) => boolean
  getCallerMiniAppScope?: (tokenId: string, credentialId?: string) => readonly string[] | undefined
  onAudit?: (entry: DispatchAuditInput) => void
  onChanged?: () => void
  approvalTimeoutMs?: number
  executionTimeoutMs?: number
}

export class MiniAppService {
  readonly store: MiniAppStore
  readonly sandbox: MiniAppSandbox
  readonly approvals: MiniAppApprovalCoordinator
  private readonly isCallerActive?: (tokenId: string, credentialId?: string) => boolean
  private readonly getCallerMiniAppScope?: (tokenId: string, credentialId?: string) => readonly string[] | undefined
  private readonly onAudit?: (entry: DispatchAuditInput) => void
  private readonly onChanged?: () => void
  private readonly approvalTimeoutMs?: number
  private readonly executionTimeoutMs: number

  constructor(opts: MiniAppServiceOptions) {
    this.store = opts.store
    this.sandbox = opts.sandbox ?? new MiniAppSandbox()
    this.onChanged = opts.onChanged
    this.approvals =
      opts.approvals ??
      new MiniAppApprovalCoordinator({
        ...(opts.approvalTimeoutMs !== undefined ? { timeoutMs: opts.approvalTimeoutMs } : {}),
        onChanged: () => this.onChanged?.()
      })
    this.isCallerActive = opts.isCallerActive
    this.getCallerMiniAppScope = opts.getCallerMiniAppScope
    this.onAudit = opts.onAudit
    this.approvalTimeoutMs = opts.approvalTimeoutMs
    this.executionTimeoutMs = clampMiniAppTimeoutMs(opts.executionTimeoutMs)
  }

  private emitAudit(entry: DispatchAuditInput): void {
    try {
      this.onAudit?.(entry)
    } catch {
      /* auditing must never break execution */
    }
  }

  private liveScope(caller: MiniAppCallerContext): readonly string[] | undefined {
    if (this.getCallerMiniAppScope) {
      return this.getCallerMiniAppScope(caller.tokenId, caller.credentialId ?? caller.tokenId)
    }
    return caller.allowedMiniApps
  }

  private isInScope(appId: string, caller: MiniAppCallerContext): boolean {
    const scope = this.liveScope(caller)
    if (scope === undefined) return true
    return scope.includes(appId)
  }

  private callerActive(caller: MiniAppCallerContext): boolean {
    return this.isCallerActive?.(caller.tokenId, caller.credentialId ?? caller.tokenId) !== false
  }

  listApps(): MiniAppView[] {
    return this.store.list()
  }

  listPendingDecisions(): MiniAppApprovalDecisionView[] {
    return this.approvals.list()
  }

  listForCaller(caller: MiniAppCallerContext): MiniAppSummaryView[] {
    return this.store
      .listStored()
      .filter((app) => this.isInScope(app.id, caller))
      .map((app) => {
        const summary = toMiniAppSummary(app)
        return {
          ...summary,
          name: sanitizeUntrustedText(summary.name),
          description: sanitizeUntrustedText(summary.description),
          inputSchema: sanitizeUntrustedJsonValue(summary.inputSchema) as MiniAppJsonSchema,
          outputSchema: sanitizeUntrustedJsonValue(summary.outputSchema) as MiniAppJsonSchema
        }
      })
  }

  /**
   * Fast pre-flight check used by `call_mini_app` before opening a Decision Inbox
   * approval card so out-of-scope, nonexistent, revoked, or unapproved app IDs
   * are rejected immediately without consuming pending approval slots.
   */
  checkCallable(
    rawAppId: unknown,
    caller: MiniAppCallerContext
  ):
    | { ok: true; appId: string; name: string }
    | {
        ok: false
        error: string
        message: string
        decision: 'allow' | 'revoked' | 'out_of_scope' | 'denied'
        errorCategory: string
      } {
    const appId = typeof rawAppId === 'string' ? rawAppId.trim().toLowerCase() : ''
    if (!appId || !MINI_APP_ID_RE.test(appId)) {
      return {
        ok: false,
        error: 'invalid_app_id',
        message: 'app_id must match ^[a-z0-9][a-z0-9_-]{0,63}$.',
        decision: 'allow',
        errorCategory: 'invalid_request'
      }
    }
    if (!this.callerActive(caller)) {
      return {
        ok: false,
        error: 'token_revoked',
        message: 'This access token was revoked.',
        decision: 'revoked',
        errorCategory: 'revoked'
      }
    }
    if (!this.isInScope(appId, caller)) {
      return {
        ok: false,
        error: 'mini_app_out_of_scope',
        message: `Mini app "${appId}" is not in this token's allowed mini-app scope.`,
        decision: 'out_of_scope',
        errorCategory: 'out_of_scope'
      }
    }
    const stored = this.store.getStored(appId)
    if (!stored) {
      return {
        ok: false,
        error: 'mini_app_not_found',
        message: `Mini app "${appId}" was not found.`,
        decision: 'allow',
        errorCategory: 'not_found'
      }
    }
    if (stored.status === 'revoked') {
      return {
        ok: false,
        error: 'mini_app_revoked',
        message: `Mini app "${appId}" has been revoked by the user.`,
        decision: 'revoked',
        errorCategory: 'mini_app_revoked'
      }
    }
    if (!this.store.getExecutable(appId)) {
      return {
        ok: false,
        error: 'mini_app_not_approved',
        message: `Mini app "${appId}" is ${stored.status} and must be approved by the user before it can run.`,
        decision: 'denied',
        errorCategory: 'not_approved'
      }
    }
    return { ok: true, appId, name: stored.name }
  }

  async submitFromCaller(
    input: MiniAppSubmissionInput,
    caller: MiniAppCallerContext,
    clientAddress: string,
    accessIdentity?: string
  ): Promise<MiniAppToolResponse> {
    const rawName = typeof input.name === 'string' ? sanitizeUntrustedText(input.name).trim().slice(0, 80) : ''
    const rawId = typeof input.id === 'string' ? sanitizeUntrustedText(input.id).trim().slice(0, 64) : undefined
    const auditBase = {
      tokenId: caller.tokenId,
      tokenLabel: caller.tokenLabel,
      ...(accessIdentity ? { accessIdentity } : {}),
      clientAddress,
      tool: 'submit_mini_app',
      category: 'tools' as const,
      ...(rawId ? { target: rawId } : rawName ? { target: rawName } : {})
    }

    if (!this.callerActive(caller)) {
      this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
      return { ok: false, error: 'token_revoked', message: 'This access token was revoked.' }
    }

    const result = this.store.submit(input, { tokenId: caller.tokenId, tokenLabel: caller.tokenLabel })
    if (!result.ok) {
      this.emitAudit({
        ...auditBase,
        summary: rawName ? `Submit mini app "${rawName}"` : 'Submit mini app',
        decision: 'allow',
        outcome: 'error',
        errorCategory: result.errorCode
      })
      return { ok: false, error: result.errorCode, message: result.message }
    }

    const { app, created, changed, needsApproval } = result
    const targetAudit = { ...auditBase, target: app.id, summary: `${created ? 'Submit' : 'Update'} mini app "${app.name}"` }

    if (!needsApproval) {
      this.emitAudit({ ...targetAudit, decision: 'allow', outcome: 'ok' })
      return {
        ok: true,
        app: toMiniAppSummary(app),
        message: `Mini app "${app.name}" (${app.id}) is already approved for this exact digest.`
      }
    }

    // Any change to an existing app immediately invalidates prior approval and aborts in-flight runs.
    if (changed) {
      this.sandbox.abortApp(app.id, 'revoked')
      this.approvals.cancelForApp(app.id)
      this.onChanged?.()
    }

    const resolution = await this.approvals.requestApproval({
      appId: app.id,
      name: app.name,
      description: app.description,
      tokenId: caller.tokenId,
      tokenLabel: caller.tokenLabel,
      clientAddress,
      digest: app.digest,
      inputSchema: app.inputSchema,
      outputSchema: app.outputSchema,
      code: app.code,
      permissions: app.permissions,
      isUpdate: !created,
      ...(this.approvalTimeoutMs !== undefined ? { timeoutMs: this.approvalTimeoutMs } : {})
    })

    if (resolution === 'timeout') {
      this.store.reject(app.id, app.digest)
      this.onChanged?.()
      this.emitAudit({ ...targetAudit, decision: 'timeout', outcome: 'error', errorCategory: 'timeout' })
      return {
        ok: false,
        error: 'approval_timeout',
        message: 'Mini app approval timed out and was automatically rejected.'
      }
    }

    if (resolution === 'revoked' || !this.callerActive(caller)) {
      this.store.reject(app.id, app.digest)
      this.onChanged?.()
      this.emitAudit({ ...targetAudit, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
      return {
        ok: false,
        error: 'token_revoked',
        message: 'This access token was revoked before the mini app could be approved.'
      }
    }

    if (resolution === 'stale') {
      this.emitAudit({ ...targetAudit, decision: 'denied', outcome: 'error', errorCategory: 'stale_digest' })
      return {
        ok: false,
        error: 'stale_digest',
        message: 'This mini app was modified or removed before approval completed.'
      }
    }

    if (resolution !== 'approved') {
      this.store.reject(app.id, app.digest)
      this.onChanged?.()
      this.emitAudit({ ...targetAudit, decision: 'denied', outcome: 'error', errorCategory: 'declined' })
      return {
        ok: false,
        error: 'declined',
        message: 'The user rejected this mini app in BotArk.'
      }
    }

    // Re-validate state on approval: app must still exist, be pending, and match the exact approved digest.
    const approved = this.store.approve(app.id, app.digest)
    this.onChanged?.()
    if (!approved) {
      this.emitAudit({ ...targetAudit, decision: 'denied', outcome: 'error', errorCategory: 'stale_digest' })
      return {
        ok: false,
        error: 'stale_digest',
        message: 'Mini app state changed before approval could be committed.'
      }
    }
    this.emitAudit({ ...targetAudit, decision: 'approved', outcome: 'ok' })
    return {
      ok: true,
      app: toMiniAppSummary(approved),
      message: `Mini app "${approved.name}" (${approved.id}) was approved and is ready to call.`
    }
  }

  async callFromCaller(
    rawAppId: unknown,
    input: unknown,
    caller: MiniAppCallerContext,
    clientAddress: string,
    opts: { decision?: 'allow' | 'approved'; accessIdentity?: string; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<MiniAppToolResponse> {
    const rawClean = typeof rawAppId === 'string' ? sanitizeUntrustedText(rawAppId).trim().toLowerCase() : ''
    const appId = MINI_APP_ID_RE.test(rawClean) ? rawClean : ''
    const decision = opts.decision ?? 'allow'
    const auditBase = {
      tokenId: caller.tokenId,
      tokenLabel: caller.tokenLabel,
      ...(opts.accessIdentity ? { accessIdentity: opts.accessIdentity } : {}),
      clientAddress,
      tool: 'call_mini_app',
      category: 'tools' as const,
      ...(appId ? { target: appId } : rawClean ? { target: rawClean.slice(0, 80) } : {})
    }

    if (!appId) {
      this.emitAudit({ ...auditBase, decision, outcome: 'error', errorCategory: 'invalid_request' })
      return { ok: false, error: 'invalid_app_id', message: 'app_id must match ^[a-z0-9][a-z0-9_-]{0,63}$.' }
    }

    if (!this.callerActive(caller)) {
      this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
      return { ok: false, error: 'token_revoked', message: 'This access token was revoked.' }
    }

    if (!this.isInScope(appId, caller)) {
      this.emitAudit({ ...auditBase, decision: 'out_of_scope', outcome: 'error', errorCategory: 'out_of_scope' })
      return {
        ok: false,
        error: 'mini_app_out_of_scope',
        message: `Mini app "${appId}" is not in this token's allowed mini-app scope.`
      }
    }

    const stored = this.store.getStored(appId)
    if (!stored) {
      this.emitAudit({ ...auditBase, decision, outcome: 'error', errorCategory: 'not_found' })
      return { ok: false, error: 'mini_app_not_found', message: `Mini app "${appId}" was not found.` }
    }

    if (stored.status === 'revoked') {
      this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'mini_app_revoked' })
      return {
        ok: false,
        error: 'mini_app_revoked',
        message: `Mini app "${appId}" has been revoked by the user.`
      }
    }

    const executable = this.store.getExecutable(appId)
    if (!executable) {
      this.emitAudit({ ...auditBase, decision: 'denied', outcome: 'error', errorCategory: 'not_approved' })
      return {
        ok: false,
        error: 'mini_app_not_approved',
        message: `Mini app "${appId}" is ${stored.status} and must be approved by the user before it can run.`
      }
    }

    const inputCheck = validateJsonValueAgainstSchema(executable.inputSchema, input)
    if (!inputCheck.ok) {
      this.emitAudit({
        ...auditBase,
        summary: `Call mini app "${executable.name}"`,
        decision,
        outcome: 'error',
        errorCategory: 'input_schema_mismatch'
      })
      return {
        ok: false,
        error: 'input_schema_mismatch',
        path: inputCheck.path,
        message: `Input does not match schema at ${inputCheck.path}: ${inputCheck.message}`
      }
    }

    const runResult = await this.sandbox.execute({
      appId: executable.id,
      code: executable.code,
      input,
      credentialId: caller.credentialId ?? caller.tokenId,
      timeoutMs: opts.timeoutMs ?? this.executionTimeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {})
    })

    // Re-check live authorization and approval after execution completes.
    if (!this.callerActive(caller)) {
      this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
      return { ok: false, error: 'token_revoked', message: 'This access token was revoked while the mini app was running.' }
    }
    if (!this.store.getExecutable(appId) || !this.isInScope(appId, caller)) {
      this.sandbox.abortApp(appId, 'revoked')
      this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'mini_app_revoked' })
      return { ok: false, error: 'mini_app_revoked', message: `Mini app "${appId}" was revoked or modified while running.` }
    }

    if (!runResult.ok) {
      if (runResult.errorCode === 'revoked') {
        this.emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'mini_app_revoked' })
        return { ok: false, error: 'mini_app_revoked', message: runResult.message }
      }
      if (runResult.errorCode === 'timeout') {
        this.emitAudit({ ...auditBase, decision: 'timeout', outcome: 'error', errorCategory: 'timeout' })
        return { ok: false, error: 'mini_app_timeout', message: runResult.message }
      }
      if (runResult.errorCode === 'busy') {
        this.emitAudit({ ...auditBase, decision, outcome: 'error', errorCategory: 'busy' })
        return { ok: false, error: 'mini_app_busy', message: runResult.message }
      }
      if (runResult.errorCode === 'oom') {
        this.emitAudit({ ...auditBase, decision, outcome: 'error', errorCategory: 'oom' })
        return { ok: false, error: 'mini_app_oom', message: runResult.message }
      }
      this.emitAudit({
        ...auditBase,
        decision,
        outcome: 'error',
        errorCategory: runResult.errorCode
      })
      return { ok: false, error: runResult.errorCode, message: runResult.message }
    }

    // Sanitize untrusted output first, then validate the exact sanitized payload against outputSchema.
    const sanitized = sanitizeUntrustedJsonValue(runResult.output)
    const outputCheck = validateJsonValueAgainstSchema(executable.outputSchema, sanitized)
    if (!outputCheck.ok) {
      this.emitAudit({
        ...auditBase,
        summary: `Call mini app "${executable.name}"`,
        decision,
        outcome: 'error',
        errorCategory: 'output_schema_mismatch'
      })
      return {
        ok: false,
        error: 'output_schema_mismatch',
        path: outputCheck.path,
        message: `Mini app output does not match schema at ${outputCheck.path}: ${outputCheck.message}`
      }
    }

    this.store.recordCall(executable.id, executable.digest)
    this.emitAudit({
      ...auditBase,
      summary: `Call mini app "${executable.name}"`,
      decision,
      outcome: 'ok'
    })
    return {
      ok: true,
      untrustedData: sanitized,
      notice: MINI_APP_UNTRUSTED_NOTICE
    }
  }

  async decideApproval(decisionId: string, optionId: string): Promise<MiniAppDecideResult> {
    return this.approvals.decide(decisionId, optionId, (card) => {
      if (this.isCallerActive && !this.isCallerActive(card.tokenId)) {
        return { ok: false, code: 'token_revoked', message: 'The submitting access token was revoked.' }
      }
      const current = this.store.get(card.appId)
      if (!current) {
        return { ok: false, code: 'unknown_decision', message: 'This mini app was deleted.' }
      }
      if (current.status !== 'pending' || current.digest !== card.digest) {
        return {
          ok: false,
          code: 'stale_digest',
          message: 'This mini app changed after the approval card was created; review the latest version.'
        }
      }
      return { ok: true }
    })
  }

  approveFromSettings(appId: string, digest?: string): MiniAppDecideResult {
    const app = this.store.get(appId)
    if (!app) return { ok: false, code: 'unknown_decision', message: 'Mini app not found.' }
    if (digest && digest !== app.digest) {
      return { ok: false, code: 'stale_digest', message: 'Mini app digest changed; refresh and review again.' }
    }
    const approved = this.store.approve(appId, app.digest)
    if (!approved) return { ok: false, code: 'stale_digest', message: 'Mini app could not be approved.' }
    this.approvals.cancelForApp(appId)
    this.emitAudit({
      tokenId: 'desktop_user',
      tokenLabel: 'Desktop user',
      clientAddress: 'local',
      tool: 'approve_mini_app',
      category: 'tools',
      target: appId,
      summary: `Approve mini app "${approved.name}"`,
      decision: 'approved',
      outcome: 'ok'
    })
    this.onChanged?.()
    return { ok: true, optionId: 'approve' }
  }

  rejectFromSettings(appId: string): MiniAppDecideResult {
    const rejected = this.store.reject(appId)
    if (!rejected) return { ok: false, code: 'unknown_decision', message: 'Mini app not found.' }
    this.approvals.cancelForApp(appId)
    this.emitAudit({
      tokenId: 'desktop_user',
      tokenLabel: 'Desktop user',
      clientAddress: 'local',
      tool: 'reject_mini_app',
      category: 'tools',
      target: appId,
      summary: `Reject mini app "${rejected.name}"`,
      decision: 'denied',
      outcome: 'ok'
    })
    this.onChanged?.()
    return { ok: true, optionId: 'reject' }
  }

  revoke(appId: string): boolean {
    const revoked = this.store.revoke(appId)
    if (!revoked) return false
    this.sandbox.abortApp(appId, 'revoked')
    this.approvals.cancelForApp(appId)
    this.emitAudit({
      tokenId: 'desktop_user',
      tokenLabel: 'Desktop user',
      clientAddress: 'local',
      tool: 'revoke_mini_app',
      category: 'tools',
      target: appId,
      summary: `Revoke mini app "${revoked.name}"`,
      decision: 'revoked',
      outcome: 'ok'
    })
    this.onChanged?.()
    return true
  }

  delete(appId: string): boolean {
    this.sandbox.abortApp(appId, 'revoked')
    this.approvals.cancelForApp(appId)
    const deleted = this.store.delete(appId)
    if (deleted) this.onChanged?.()
    return deleted
  }

  cancelForToken(tokenId: string, credentialId?: string): void {
    this.approvals.cancelForToken(tokenId)
    this.sandbox.abortCredential(credentialId ?? tokenId, 'revoked')
  }

  stopAll(): void {
    this.sandbox.abortAll('aborted')
    this.approvals.cancelAll()
  }

  /** Factory reset / credential wipe: terminates all in-flight runs, cancels cards, and wipes the store. */
  purge(): void {
    this.sandbox.abortAll('revoked')
    this.approvals.cancelAll()
    this.store.clear()
    this.onChanged?.()
  }
}
