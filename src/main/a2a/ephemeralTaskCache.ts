import type { ListTasksRequest, ListTasksResponse, Task } from '@a2a-js/sdk'
import type { ServerCallContext, TaskStore } from '@a2a-js/sdk/server'
import { TaskState } from '@a2a-js/sdk'

/**
 * Throwaway in-memory TaskStore for the SDK's request handler.
 *
 * INVARIANT: never persisted and never read by the engine, validator, conductor or UI. The JSONL
 * event log + reducer stay the only source of truth; this cache is rebuilt from reduced state
 * on startup for durable interrupted tasks only, and entries are evicted on terminal/fence.
 */
export interface EphemeralSdkTaskCache extends TaskStore {
  hydrateFromReducedTask(task: Task, context: ServerCallContext): Promise<void>
  evict(taskId: string): void
  clearAll(): void
  readonly size: number
}

const TERMINAL = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED
])

export class InMemoryEphemeralSdkTaskCache implements EphemeralSdkTaskCache {
  private readonly tasks = new Map<string, Task>()

  get size(): number {
    return this.tasks.size
  }

  async save(task: Task, _context: ServerCallContext): Promise<void> {
    // Terminal tasks are evicted immediately: the event log already holds their outcome.
    if (task.status && TERMINAL.has(task.status.state)) {
      this.tasks.delete(task.id)
      return
    }
    this.tasks.set(task.id, structuredClone(task))
  }

  async load(taskId: string, _context: ServerCallContext): Promise<Task | undefined> {
    const task = this.tasks.get(taskId)
    return task ? structuredClone(task) : undefined
  }

  async list(params: ListTasksRequest, _context: ServerCallContext): Promise<ListTasksResponse> {
    const tasks = [...this.tasks.values()].filter((t) =>
      (!params.contextId || t.contextId === params.contextId) &&
      (!params.status || t.status?.state === params.status)
    )
    const pageSize = params.pageSize && params.pageSize > 0 ? params.pageSize : tasks.length
    const page = tasks.slice(0, pageSize).map((t) => structuredClone(t))
    return { tasks: page, nextPageToken: '', pageSize: page.length, totalSize: tasks.length }
  }

  async hydrateFromReducedTask(task: Task, context: ServerCallContext): Promise<void> {
    await this.save(task, context)
  }

  evict(taskId: string): void {
    this.tasks.delete(taskId)
  }

  clearAll(): void {
    this.tasks.clear()
  }
}
