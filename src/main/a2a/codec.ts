import { Task, TaskState, taskStateFromJSON, taskStateToJSON } from '@a2a-js/sdk'
import { A2A_TASK_STATES, type A2aTaskStateJson } from '@shared/a2aTypes'

const VALID = new Set<string>(A2A_TASK_STATES)

/** SDK enum -> canonical "TASK_STATE_*" string. Unknown values map to TASK_STATE_UNSPECIFIED. */
export function toStateJson(state: TaskState): A2aTaskStateJson {
  const json = taskStateToJSON(state)
  return VALID.has(json) ? (json as A2aTaskStateJson) : 'TASK_STATE_UNSPECIFIED'
}

/** Canonical "TASK_STATE_*" string -> SDK enum. */
export function fromStateJson(state: A2aTaskStateJson): TaskState {
  return taskStateFromJSON(state)
}

/** Lossless Task <-> ProtoJSON helpers for the main-process boundary. */
export function taskToJson(task: Task): unknown {
  return Task.toJSON(task)
}

export function taskFromJson(json: unknown): Task {
  return Task.fromJSON(json)
}
