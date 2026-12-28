import type {
  AgentCard,
  CancelTaskRequest,
  GetTaskRequest,
  SendMessageRequest,
  StreamResponse,
  Task
} from '@a2a-js/sdk'
import type { TeamMemberInfo, TeamPlatformId } from '@shared/teamEngine'
import type { CompletionMode } from './completionCoordinator'

export type { EphemeralSdkTaskCache } from './ephemeralTaskCache'
export type { CoordinatorEvent, PlatformObservation, CompletionMode } from './completionCoordinator'

/**
 * Uniform A2A v1.0 contract the team engine consumes. Local platform wrappers (main-process
 * executors) and remote A2A agents (later wave) both implement it, so the engine treats them alike.
 */
export interface BotArkA2aAgent {
  readonly botId: string
  readonly platform: TeamPlatformId | 'a2a-remote'

  getAgentCard(): Promise<AgentCard>
  sendMessageStream(params: SendMessageRequest, signal?: AbortSignal): AsyncGenerator<StreamResponse, void, undefined>
  subscribeToTask(taskId: string, signal?: AbortSignal): AsyncGenerator<StreamResponse, void, undefined>
  getTask(params: GetTaskRequest): Promise<Task>
  cancelTask(params: CancelTaskRequest): Promise<Task>

  resolveAuthInterrupt?(params: {
    taskId: string
    approvalId: string
    approved: boolean
    option?: string
    note?: string
  }): Promise<void>

  isAvailable(): boolean
  isBusy(): boolean
}

/** How a platform reaches the MCP report-back endpoint, if at all. */
export type McpNetworkTier = 'local_or_tailnet' | 'public_funnel_only' | 'unsupported'

/** Static per-platform executor profile; executors themselves land in later waves. */
export interface PlatformExecutorProfile {
  platform: TeamPlatformId
  completionMode: CompletionMode
  settleWindowMs: number
  noTextAfterToolsWindowMs?: number
  mcpNetworkTier: McpNetworkTier
}

export interface PlatformA2aExecutorHooks {
  isAccountBusy(member: TeamMemberInfo): boolean
  isAccountAvailable(member: TeamMemberInfo): boolean
}
