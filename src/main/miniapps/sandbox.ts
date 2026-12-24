import { Worker } from 'node:worker_threads'
import {
  MINI_APP_DEFAULT_TIMEOUT_MS,
  MINI_APP_MAX_INPUT_BYTES,
  MINI_APP_MAX_OUTPUT_BYTES,
  MINI_APP_MAX_TIMEOUT_MS,
  MINI_APP_MIN_TIMEOUT_MS
} from '@shared/miniApps'
import { MINI_APP_VALUE_MAX_DEPTH, MINI_APP_VALUE_MAX_NODES } from './jsonSchema'
import { MINI_APP_WORKER_SOURCE } from './sandboxWorkerSource'

export const MINI_APP_WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 32,
  maxYoungGenerationSizeMb: 8,
  stackSizeMb: 2
} as const

const WORKER_MAX_ARRAY_ITEMS = 4_096
const WORKER_MAX_OBJECT_KEYS = 1_024

export type MiniAppSandboxErrorCode =
  | 'input_too_large'
  | 'compile_error'
  | 'missing_run_function'
  | 'runtime_error'
  | 'timeout'
  | 'revoked'
  | 'aborted'
  | 'async_not_supported'
  | 'cyclic_output'
  | 'output_too_large'
  | 'output_too_deep'
  | 'output_too_complex'
  | 'invalid_output'
  | 'serialization_error'
  | 'worker_error'

export type MiniAppSandboxResult =
  | { ok: true; output: unknown }
  | { ok: false; errorCode: MiniAppSandboxErrorCode; message: string }

export interface MiniAppExecutionRequest {
  appId: string
  code: string
  input: unknown
  credentialId?: string
  timeoutMs?: number
  signal?: AbortSignal
}

interface ActiveExecution {
  appId: string
  credentialId?: string
  controller: AbortController
}

interface WorkerReply {
  ok?: unknown
  json?: unknown
  errorCode?: unknown
  message?: unknown
}

const VALID_WORKER_ERROR_CODES = new Set<MiniAppSandboxErrorCode>([
  'compile_error',
  'missing_run_function',
  'runtime_error',
  'async_not_supported',
  'cyclic_output',
  'output_too_large',
  'output_too_deep',
  'output_too_complex',
  'invalid_output',
  'serialization_error',
  'worker_error'
])

export function clampMiniAppTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return MINI_APP_DEFAULT_TIMEOUT_MS
  return Math.max(MINI_APP_MIN_TIMEOUT_MS, Math.min(MINI_APP_MAX_TIMEOUT_MS, Math.round(raw)))
}

/**
 * Executes untrusted compute-only mini apps inside fresh, resource-capped
 * `node:worker_threads` Workers with `vm.createContext` isolation and a
 * main-thread termination watchdog.
 */
export class MiniAppSandbox {
  private readonly active = new Set<ActiveExecution>()

  get inFlightCount(): number {
    return this.active.size
  }

  abortApp(appId: string, reason: 'revoked' | 'aborted' = 'revoked'): void {
    for (const exec of [...this.active]) {
      if (exec.appId === appId) exec.controller.abort(reason)
    }
  }

  abortCredential(credentialId: string, reason: 'revoked' | 'aborted' = 'revoked'): void {
    for (const exec of [...this.active]) {
      if (exec.credentialId === credentialId) exec.controller.abort(reason)
    }
  }

  abortAll(reason: 'revoked' | 'aborted' = 'aborted'): void {
    for (const exec of [...this.active]) {
      exec.controller.abort(reason)
    }
  }

  async execute(request: MiniAppExecutionRequest): Promise<MiniAppSandboxResult> {
    let inputJson: string
    try {
      inputJson = JSON.stringify(request.input ?? null)
    } catch (cause) {
      return {
        ok: false,
        errorCode: 'invalid_output',
        message: cause instanceof Error ? cause.message : String(cause)
      }
    }
    if (Buffer.byteLength(inputJson, 'utf8') > MINI_APP_MAX_INPUT_BYTES) {
      return {
        ok: false,
        errorCode: 'input_too_large',
        message: `Mini app input exceeds the ${MINI_APP_MAX_INPUT_BYTES}-byte limit.`
      }
    }

    if (request.signal?.aborted) {
      const reason = request.signal.reason === 'revoked' ? 'revoked' : 'aborted'
      return {
        ok: false,
        errorCode: reason,
        message: reason === 'revoked' ? 'Mini app execution was revoked.' : 'Mini app execution was aborted.'
      }
    }

    const timeoutMs = clampMiniAppTimeoutMs(request.timeoutMs)
    const controller = new AbortController()
    const entry: ActiveExecution = {
      appId: request.appId,
      ...(request.credentialId ? { credentialId: request.credentialId } : {}),
      controller
    }
    this.active.add(entry)

    const onExternalAbort = () => {
      const reason = request.signal?.reason === 'revoked' ? 'revoked' : 'aborted'
      controller.abort(reason)
    }
    request.signal?.addEventListener('abort', onExternalAbort, { once: true })

    let worker: Worker | undefined
    let watchdog: ReturnType<typeof setTimeout> | undefined
    let onInternalAbort: (() => void) | undefined

    try {
      return await new Promise<MiniAppSandboxResult>((resolve) => {
        let settled = false
        const finish = (result: MiniAppSandboxResult) => {
          if (settled) return
          settled = true
          if (watchdog) clearTimeout(watchdog)
          if (onInternalAbort) controller.signal.removeEventListener('abort', onInternalAbort)
          if (worker) void worker.terminate().catch(() => undefined)
          resolve(result)
        }

        try {
          worker = new Worker(MINI_APP_WORKER_SOURCE, {
            eval: true,
            workerData: {
              code: request.code,
              inputJson,
              limits: {
                maxOutputBytes: MINI_APP_MAX_OUTPUT_BYTES,
                maxDepth: MINI_APP_VALUE_MAX_DEPTH,
                maxNodes: MINI_APP_VALUE_MAX_NODES,
                maxArrayItems: WORKER_MAX_ARRAY_ITEMS,
                maxObjectKeys: WORKER_MAX_OBJECT_KEYS
              }
            },
            resourceLimits: { ...MINI_APP_WORKER_RESOURCE_LIMITS }
          })
        } catch (cause) {
          finish({
            ok: false,
            errorCode: 'worker_error',
            message: cause instanceof Error ? cause.message : String(cause)
          })
          return
        }

        onInternalAbort = () => {
          const revoked = controller.signal.reason === 'revoked'
          finish({
            ok: false,
            errorCode: revoked ? 'revoked' : 'aborted',
            message: revoked
              ? 'Mini app execution was terminated because the app or token was revoked.'
              : 'Mini app execution was aborted.'
          })
        }
        controller.signal.addEventListener('abort', onInternalAbort, { once: true })

        watchdog = setTimeout(() => {
          finish({
            ok: false,
            errorCode: 'timeout',
            message: `Mini app execution exceeded the ${timeoutMs}ms time limit and was terminated.`
          })
        }, timeoutMs)
        watchdog.unref?.()

        worker.once('message', (raw: WorkerReply) => {
          if (raw && raw.ok === true && typeof raw.json === 'string') {
            try {
              const output = JSON.parse(raw.json) as unknown
              finish({ ok: true, output })
            } catch (cause) {
              finish({
                ok: false,
                errorCode: 'serialization_error',
                message: cause instanceof Error ? cause.message : String(cause)
              })
            }
            return
          }
          const errorCode =
            typeof raw?.errorCode === 'string' && VALID_WORKER_ERROR_CODES.has(raw.errorCode as MiniAppSandboxErrorCode)
              ? (raw.errorCode as MiniAppSandboxErrorCode)
              : 'worker_error'
          const message =
            typeof raw?.message === 'string' && raw.message.trim()
              ? raw.message.slice(0, 400)
              : 'Mini app execution failed.'
          finish({ ok: false, errorCode, message })
        })

        worker.once('error', (error: Error) => {
          const isMemory = /heap|memory|allocation|ERR_WORKER_OUT_OF_MEMORY/i.test(`${error.name} ${error.message}`)
          finish({
            ok: false,
            errorCode: isMemory ? 'output_too_large' : 'worker_error',
            message: isMemory ? 'Mini app exceeded sandbox memory limits.' : error.message.slice(0, 400)
          })
        })

        worker.once('exit', (code) => {
          if (settled) return
          finish({
            ok: false,
            errorCode: code === 0 ? 'worker_error' : 'worker_error',
            message: `Mini app worker exited unexpectedly (code ${code}).`
          })
        })
      })
    } finally {
      if (watchdog) clearTimeout(watchdog)
      request.signal?.removeEventListener('abort', onExternalAbort)
      this.active.delete(entry)
      if (worker) void worker.terminate().catch(() => undefined)
    }
  }
}
