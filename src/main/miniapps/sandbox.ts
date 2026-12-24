import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  MINI_APP_DEFAULT_TIMEOUT_MS,
  MINI_APP_MAX_INPUT_BYTES,
  MINI_APP_MAX_OUTPUT_BYTES,
  MINI_APP_MAX_TIMEOUT_MS,
  MINI_APP_MIN_TIMEOUT_MS
} from '@shared/miniApps'
import { MINI_APP_VALUE_MAX_DEPTH, MINI_APP_VALUE_MAX_NODES } from './jsonSchema'
import { MINI_APP_SANDBOX_BOOTSTRAP } from './sandboxWorkerSource'

export const MINI_APP_CHILD_EXEC_ARGS = [
  '--max-old-space-size=32',
  '--max-semi-space-size=8',
  '--stack-size=2048'
] as const

export const MINI_APP_MAX_GLOBAL_CONCURRENCY = 4
export const MINI_APP_MAX_PER_APP_CONCURRENCY = 2

const WORKER_MAX_ARRAY_ITEMS = 4_096
const WORKER_MAX_OBJECT_KEYS = 1_024
const MAX_CHILD_STDOUT_BYTES = 256 * 1024
const MAX_CHILD_STDERR_BYTES = 8 * 1024
const SIGKILL_REAP_GRACE_MS = 1_000

const OOM_STDERR_RE =
  /JavaScript heap out of memory|FatalProcessOutOfMemory|Allocation failed|Last few GCs|ERR_OUT_OF_MEMORY|Reached heap limit/i

export type MiniAppSandboxErrorCode =
  | 'invalid_input'
  | 'input_too_large'
  | 'compile_error'
  | 'missing_run_function'
  | 'runtime_error'
  | 'timeout'
  | 'revoked'
  | 'aborted'
  | 'busy'
  | 'oom'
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

export interface MiniAppSandboxOptions {
  /** Override runtime binary (defaults to `process.execPath`, i.e. Electron in app / Node in tests). */
  execPath?: string
  maxGlobalConcurrency?: number
  maxPerAppConcurrency?: number
}

interface ActiveExecution {
  appId: string
  credentialId?: string
  controller: AbortController
  kill?: () => void
}

interface ChildReply {
  ok?: unknown
  json?: unknown
  errorCode?: unknown
  message?: unknown
}

const VALID_CHILD_ERROR_CODES = new Set<MiniAppSandboxErrorCode>([
  'invalid_input',
  'input_too_large',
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

/** Minimal child environment: never inherits API keys, tokens, or arbitrary parent env vars. */
export function buildMiniAppChildEnv(source: Readonly<NodeJS.ProcessEnv> = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ELECTRON_RUN_AS_NODE: '1'
  }
  if (source.PATH) env.PATH = source.PATH
  if (process.platform === 'win32') {
    if (source.SystemRoot) env.SystemRoot = source.SystemRoot
    if (source.COMSPEC) env.COMSPEC = source.COMSPEC
    if (source.TEMP) env.TEMP = source.TEMP
    if (source.TMP) env.TMP = source.TMP
  }
  return env
}

/**
 * Executes untrusted compute-only mini apps inside fresh, isolated child
 * processes (`ELECTRON_RUN_AS_NODE=1`, 32 MB V8 heap cap) with `vm.createContext`
 * isolation, a 4-global / 2-per-app concurrency cap, and a main-process `SIGKILL`
 * watchdog. A child OOM (`SIGABRT`) is surfaced as a clean `oom` error and never
 * crashes the BotArk main process.
 */
export class MiniAppSandbox {
  private readonly active = new Set<ActiveExecution>()
  private readonly execPath: string
  private readonly maxGlobalConcurrency: number
  private readonly maxPerAppConcurrency: number

  constructor(opts: MiniAppSandboxOptions = {}) {
    this.execPath = opts.execPath ?? process.execPath
    this.maxGlobalConcurrency = Math.max(1, opts.maxGlobalConcurrency ?? MINI_APP_MAX_GLOBAL_CONCURRENCY)
    this.maxPerAppConcurrency = Math.max(1, opts.maxPerAppConcurrency ?? MINI_APP_MAX_PER_APP_CONCURRENCY)
  }

  /** Number of live or terminating child processes currently holding a concurrency slot. */
  get inFlightCount(): number {
    return this.active.size
  }

  inFlightCountForApp(appId: string): number {
    let count = 0
    for (const exec of this.active) {
      if (exec.appId === appId) count += 1
    }
    return count
  }

  abortApp(appId: string, reason: 'revoked' | 'aborted' = 'revoked'): void {
    for (const exec of [...this.active]) {
      if (exec.appId === appId) {
        exec.controller.abort(reason)
        exec.kill?.()
      }
    }
  }

  abortCredential(credentialId: string, reason: 'revoked' | 'aborted' = 'revoked'): void {
    for (const exec of [...this.active]) {
      if (exec.credentialId === credentialId) {
        exec.controller.abort(reason)
        exec.kill?.()
      }
    }
  }

  abortAll(reason: 'revoked' | 'aborted' = 'aborted'): void {
    for (const exec of [...this.active]) {
      exec.controller.abort(reason)
      exec.kill?.()
    }
  }

  async execute(request: MiniAppExecutionRequest): Promise<MiniAppSandboxResult> {
    let inputJson: string
    try {
      inputJson = JSON.stringify(request.input ?? null)
    } catch (cause) {
      return {
        ok: false,
        errorCode: 'invalid_input',
        message: cause instanceof Error ? cause.message : String(cause)
      }
    }
    if (inputJson === undefined) {
      return { ok: false, errorCode: 'invalid_input', message: 'Mini app input must be JSON-serializable.' }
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

    // Reserve a concurrency slot synchronously before spawning.
    if (this.active.size >= this.maxGlobalConcurrency) {
      return {
        ok: false,
        errorCode: 'busy',
        message: `Mini app sandbox is busy (maximum ${this.maxGlobalConcurrency} concurrent executions). Retry shortly.`
      }
    }
    if (this.inFlightCountForApp(request.appId) >= this.maxPerAppConcurrency) {
      return {
        ok: false,
        errorCode: 'busy',
        message: `Mini app "${request.appId}" is busy (maximum ${this.maxPerAppConcurrency} concurrent executions per app). Retry shortly.`
      }
    }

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
      entry.kill?.()
    }
    request.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      return await this.runChild(request, inputJson, entry)
    } finally {
      request.signal?.removeEventListener('abort', onExternalAbort)
      this.active.delete(entry)
    }
  }

  private runChild(
    request: MiniAppExecutionRequest,
    inputJson: string,
    entry: ActiveExecution
  ): Promise<MiniAppSandboxResult> {
    const timeoutMs = clampMiniAppTimeoutMs(request.timeoutMs)
    return new Promise<MiniAppSandboxResult>((resolve) => {
      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(
          this.execPath,
          [...MINI_APP_CHILD_EXEC_ARGS, '-e', MINI_APP_SANDBOX_BOOTSTRAP],
          {
            env: buildMiniAppChildEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          }
        )
      } catch (cause) {
        resolve({
          ok: false,
          errorCode: 'worker_error',
          message: cause instanceof Error ? cause.message : String(cause)
        })
        return
      }

      let settled = false
      let forcedResult: MiniAppSandboxResult | undefined
      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let watchdog: ReturnType<typeof setTimeout> | undefined
      let reapFallback: ReturnType<typeof setTimeout> | undefined

      const killChild = () => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        } catch {
          /* already exited */
        }
      }
      entry.kill = killChild

      const finish = (result: MiniAppSandboxResult) => {
        if (settled) return
        settled = true
        if (watchdog) clearTimeout(watchdog)
        if (reapFallback) clearTimeout(reapFallback)
        entry.controller.signal.removeEventListener('abort', onInternalAbort)
        entry.kill = undefined
        resolve(result)
      }

      const terminateWith = (result: MiniAppSandboxResult) => {
        if (settled || forcedResult) return
        forcedResult = result
        killChild()
        // Keep the concurrency slot until `close` settles so terminating children are never undercounted.
        if (!reapFallback) {
          reapFallback = setTimeout(() => {
            finish(forcedResult ?? result)
          }, SIGKILL_REAP_GRACE_MS)
          reapFallback.unref?.()
        }
      }

      const onInternalAbort = () => {
        const revoked = entry.controller.signal.reason === 'revoked'
        terminateWith({
          ok: false,
          errorCode: revoked ? 'revoked' : 'aborted',
          message: revoked
            ? 'Mini app execution was terminated because the app or token was revoked.'
            : 'Mini app execution was aborted.'
        })
      }
      entry.controller.signal.addEventListener('abort', onInternalAbort, { once: true })
      if (entry.controller.signal.aborted) onInternalAbort()

      watchdog = setTimeout(() => {
        terminateWith({
          ok: false,
          errorCode: 'timeout',
          message: `Mini app execution exceeded the ${timeoutMs}ms time limit and was terminated.`
        })
      }, timeoutMs)
      watchdog.unref?.()

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= MAX_CHILD_STDOUT_BYTES) return
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_CHILD_STDOUT_BYTES) {
          terminateWith({
            ok: false,
            errorCode: 'output_too_large',
            message: 'Mini app output exceeded the sandbox pipe limit.'
          })
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_CHILD_STDERR_BYTES) return
        const remaining = MAX_CHILD_STDERR_BYTES - stderrBytes
        stderrChunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining))
        stderrBytes += chunk.length
      })

      child.stdin.on('error', () => {
        /* child exited or was killed before stdin drained; `close` handles the outcome */
      })

      child.once('error', (error: Error) => {
        finish({
          ok: false,
          errorCode: 'worker_error',
          message: error.message.slice(0, 400)
        })
      })

      child.once('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
        if (forcedResult) {
          finish(forcedResult)
          return
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        const firstLine = stdout.split('\n')[0]?.trim()
        if (firstLine) {
          try {
            const raw = JSON.parse(firstLine) as ChildReply
            if (raw && raw.ok === true && typeof raw.json === 'string') {
              const output = JSON.parse(raw.json) as unknown
              finish({ ok: true, output })
              return
            }
            const errorCode =
              typeof raw?.errorCode === 'string' && VALID_CHILD_ERROR_CODES.has(raw.errorCode as MiniAppSandboxErrorCode)
                ? (raw.errorCode as MiniAppSandboxErrorCode)
                : 'worker_error'
            const message =
              typeof raw?.message === 'string' && raw.message.trim()
                ? raw.message.slice(0, 400)
                : 'Mini app execution failed.'
            finish({ ok: false, errorCode, message })
            return
          } catch {
            /* fall through to exit/signal diagnostics */
          }
        }

        if (signal === 'SIGABRT' || OOM_STDERR_RE.test(stderr)) {
          finish({
            ok: false,
            errorCode: 'oom',
            message: 'Mini app exceeded sandbox memory limits.'
          })
          return
        }

        finish({
          ok: false,
          errorCode: 'worker_error',
          message: signal
            ? `Mini app sandbox process was terminated by signal ${signal}.`
            : `Mini app sandbox process exited unexpectedly (code ${exitCode ?? 'unknown'}).`
        })
      })

      try {
        const payload = JSON.stringify({
          code: request.code,
          inputJson,
          limits: {
            maxOutputBytes: MINI_APP_MAX_OUTPUT_BYTES,
            maxDepth: MINI_APP_VALUE_MAX_DEPTH,
            maxNodes: MINI_APP_VALUE_MAX_NODES,
            maxArrayItems: WORKER_MAX_ARRAY_ITEMS,
            maxObjectKeys: WORKER_MAX_OBJECT_KEYS
          }
        })
        child.stdin.end(payload, 'utf8')
      } catch {
        terminateWith({
          ok: false,
          errorCode: 'worker_error',
          message: 'Failed to send mini app payload to sandbox process.'
        })
      }
    })
  }
}
