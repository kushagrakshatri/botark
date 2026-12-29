import type { MuseToolCallView } from './ipc'

export interface HarkRawToolCall {
  dispatchId?: string
  id?: string
  name: string
  status: string
  url?: string
  command?: string
  result?: string
  summary?: string
}

export function isHarkToolWaitingForInput(status: string): boolean {
  return /^(waiting_for_input|awaiting_input)$/i.test(status.trim())
}

export function isHarkToolRunning(status: string): boolean {
  return /^(running|pending|active|started|in_progress|queued)$/i.test(status.trim())
}

export function hasRunningHarkTools(toolCalls?: ReadonlyArray<{ status?: string }>): boolean {
  return Boolean(toolCalls?.some((tc) => typeof tc.status === 'string' && isHarkToolRunning(tc.status)))
}

export function mapHarkToolCalls(toolCalls?: readonly HarkRawToolCall[]): MuseToolCallView[] | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined
  return toolCalls.map((tc) => ({
    id: tc.id ?? tc.dispatchId ?? '',
    name: tc.name,
    status: isHarkToolRunning(tc.status)
      ? 'running'
      : /^(failed|errored|error)$/i.test(tc.status)
        ? 'errored'
        : 'completed',
    summary: tc.summary ?? tc.url ?? tc.command ?? tc.result
  }))
}
