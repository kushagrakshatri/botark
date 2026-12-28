/**
 * A2A v1.0 contract for BotArk team rooms, in canonical ProtoJSON form.
 *
 * Shared/renderer/IPC/event-log code uses these JSON shapes ("TASK_STATE_*" strings, flat parts),
 * never the SDK's numeric enums or Buffers. The main process converts at the boundary with
 * `@a2a-js/sdk` codecs (see src/main/a2a/codec.ts).
 */

export const BOTARK_A2A_EXTENSION_URI = 'https://botark.space/extensions/team-task/v1' as const

export const A2A_TASK_STATES = [
  'TASK_STATE_UNSPECIFIED',
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED'
] as const

export type A2aTaskStateJson = (typeof A2A_TASK_STATES)[number]

export const A2A_TERMINAL_STATES: ReadonlySet<A2aTaskStateJson> = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED'
])

/** States where the task is paused on a human; the SDK keeps the event bus open. */
export const A2A_INTERRUPTED_STATES: ReadonlySet<A2aTaskStateJson> = new Set([
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED'
])

export function isA2aTerminalState(state: A2aTaskStateJson): boolean {
  return A2A_TERMINAL_STATES.has(state)
}

/** Flat ProtoJSON Part: exactly one of text | url | data | raw (base64). */
export type A2aPartJson =
  | { text: string; metadata?: Record<string, unknown>; mediaType?: string; filename?: string }
  | { url: string; metadata?: Record<string, unknown>; mediaType?: string; filename?: string }
  | { data: unknown; metadata?: Record<string, unknown>; mediaType?: string; filename?: string }
  | { raw: string; metadata?: Record<string, unknown>; mediaType?: string; filename?: string }

export interface A2aArtifactJson {
  artifactId: string
  name?: string
  description?: string
  parts: A2aPartJson[]
  metadata?: Record<string, unknown>
}

export type CompletionChannel = 'mcp_report' | 'terminal_signal' | 'settle_fallback' | 'remote_a2a'

export type FenceCode =
  | 'IDLE_TIMEOUT'
  | 'HARD_TTL'
  | 'APP_RESTART_ORPHAN'
  | 'USER_STOP'
  | 'BREAKER_STOP'
  | 'SUPERSEDED'

export type PlatformToolStatus = 'running' | 'pending' | 'completed' | 'errored'

export interface PlatformToolSnapshot {
  id: string
  name: string
  status: PlatformToolStatus
  summary?: string
}

export type HeldClaimReason = 'tools_running' | 'subagents_running' | 'approval_pending' | 'platform_busy'

export interface PendingCompletionClaim {
  claimedAt: number
  summary: string
  artifacts: A2aArtifactJson[]
  openQuestions?: string[]
  reasonHeld: HeldClaimReason
  flaggedAt?: number
  stillRunningTools?: string[]
}

export type AuthApprovalKind =
  | 'sentinel'
  | 'grok_review'
  | 'grok_secret'
  | 'hermes_cmd'
  | 'dsbot_tool'
  | 'antigravity'
  | 'oauth_login'
  | 'mcp_action'

export type FailureCode =
  | 'OFFLINE'
  | 'AUTH_EXPIRED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXHAUSTED'
  | 'EMPTY_OUTPUT'
  | 'TURN_FAILED'
  | 'INTERRUPT_EXPIRED'
  | 'TIMEOUT'
  | 'CRASH'

/** Structured DataPart payloads carried on TaskStatusUpdateEvent.status.message. */
export type BotArkStatusSignal =
  | { kind: 'activity'; code: string; label?: string; tools?: PlatformToolSnapshot[]; subagentCount?: number }
  | {
      kind: 'auth_request'
      approvalId: string
      durable: boolean
      approvalKind: AuthApprovalKind
      title: string
      detail?: string
      host?: string
      options: string[]
      opensUrl?: string
    }
  | {
      kind: 'input_request'
      interruptId: string
      durable: boolean
      question: string
      widgetId?: string
      options?: string[]
      formFields?: Array<{ id: string; label: string; required?: boolean; secret?: boolean }>
    }
  | {
      kind: 'completion_claim_held'
      claimedAt: number
      reason: HeldClaimReason
      runningTools: string[]
      subagentCount: number
      pendingApprovalIds: string[]
    }
  | {
      kind: 'completion_claim_flagged'
      claimedAt: number
      flaggedAt: number
      stillRunningTools: string[]
      stillRunningSubagents: number
    }
  | {
      kind: 'completion_meta'
      channel: CompletionChannel
      settledAfterMs?: number
      sessionId?: string
      completionClaimDiscrepancy?: boolean
      postClaimPlatformActivity?: boolean
      noOutput?: boolean
    }
  | { kind: 'failure_meta'; code: FailureCode; retryable: boolean; detail: string }

export interface McpResultAck {
  accepted: boolean
  duplicate: boolean
  disposition: 'completed' | 'failed' | 'completion_claim_held' | 'rejected_fenced'
}

/** BotArk-scoped metadata carried in SendMessageRequest.metadata[BOTARK_A2A_EXTENSION_URI]. */
export interface BotArkDispatchMetadata {
  roomId: string
  roomTitle?: string
  goalId: string
  epoch: number
  wave: number
  hop: number
  dispatchId: string
  botId: string
  accountId: string
  agentId?: string
  sessionId?: string
  hermesSessionKey?: string
  workScope: string
  mcpReport?: { endpointUrl: string; reportToken: string; promptFooterAllowed: boolean }
}
