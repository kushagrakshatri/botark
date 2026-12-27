import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ConductorOutput } from '@shared/teamEngine'
import {
  buildConductorSystemInstruction,
  buildConductorUserPrompt,
  parseConductorOutput,
  type ConductorInput,
  type ConductorProvider
} from './conductor'
import { DEFAULT_CONDUCTOR_MODEL } from './geminiConductor'

export const DEFAULT_AGY_BINARY_PATH = join(homedir(), '.local', 'bin', 'agy')
export const DEFAULT_AGY_TIMEOUT_MS = 30_000

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { stdio: ['ignore', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv }
) => ChildProcess

export interface AgyCliConductorConfig {
  /** Model id; defaults to BOTARK_CONDUCTOR_MODEL env var or 'gemini-helium'. */
  model?: string
  /** Path to the `agy` binary; defaults to `~/.local/bin/agy`. */
  binaryPath?: string
  /** Reasoning effort passed to `--effort`; defaults to 'low'. */
  thinkingLevel?: 'none' | 'low' | 'medium' | 'high'
  /** Request timeout in ms; defaults to 30_000. */
  timeoutMs?: number
  /** Injectable spawn implementation for deterministic unit tests. */
  spawnImpl?: SpawnLike
}

/**
 * Extracts raw text / JSON decision from `agy --output-format json` stdout.
 * Supports both a direct ConductorOutput JSON object and wrapper envelopes
 * like `{ result: "..." }`, `{ response: "..." }`, `{ text: "..." }`, or `{ content: "..." }`.
 */
export function extractAgyCliPayload(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (typeof rec.action === 'string') return rec
      for (const field of ['result', 'response', 'text', 'content', 'output', 'message']) {
        const val = rec[field]
        if (typeof val === 'string' && val.trim()) return val
        if (val && typeof val === 'object' && !Array.isArray(val)) return val
      }
    }
    return parsed
  } catch {
    return trimmed
  }
}

/**
 * Conductor provider that shells out to `~/.local/bin/agy -p <prompt> --model <model> --effort low --output-format json`.
 * Useful when no Gemini API key works. Enforces a 30s timeout and supports AbortSignal cancellation.
 */
export class AgyCliConductor implements ConductorProvider {
  readonly name: string
  private readonly model: string
  private readonly binaryPath: string
  private readonly thinkingLevel: 'none' | 'low' | 'medium' | 'high'
  private readonly timeoutMs: number
  private readonly spawnImpl: SpawnLike

  constructor(config: AgyCliConductorConfig = {}) {
    this.model = (config.model || process.env.BOTARK_CONDUCTOR_MODEL || DEFAULT_CONDUCTOR_MODEL).trim()
    this.name = `agy-cli:${this.model}`
    this.binaryPath = (config.binaryPath?.trim() || DEFAULT_AGY_BINARY_PATH)
    this.thinkingLevel = config.thinkingLevel ?? 'low'
    this.timeoutMs = config.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS
    this.spawnImpl = config.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, args, opts))
  }

  getModel(): string {
    return this.model
  }

  getBinaryPath(): string {
    return this.binaryPath
  }

  async decide(input: ConductorInput, signal?: AbortSignal): Promise<ConductorOutput> {
    if (signal?.aborted) {
      throw new Error('AgyCliConductor aborted before start')
    }

    const systemInstruction = buildConductorSystemInstruction(input.state.members)
    const userPrompt = buildConductorUserPrompt(input)
    const combinedPrompt = `${systemInstruction}\n\n${userPrompt}`

    const args = [
      '-p',
      combinedPrompt,
      '--model',
      this.model,
      '--effort',
      this.thinkingLevel,
      '--output-format',
      'json',
      '--disable-slash-commands'
    ]

    const { stdout, stderr, exitCode, timedOut, aborted } = await this.execAgy(args, signal)

    if (aborted) {
      throw new Error('AgyCliConductor aborted')
    }
    if (timedOut) {
      console.error(`[agy-cli-conductor] timed out after ${this.timeoutMs}ms (model=${this.model})`)
      throw new Error(`Agy CLI conductor timed out after ${this.timeoutMs}ms`)
    }
    if (exitCode !== 0) {
      const detail = (stderr || stdout).trim().slice(0, 600)
      console.error(
        `[agy-cli-conductor] exited with code ${exitCode} (model=${this.model}):`,
        detail
      )
      throw new Error(
        detail
          ? `Agy CLI conductor exited with code ${exitCode}: ${detail}`
          : `Agy CLI conductor exited with code ${exitCode}`
      )
    }

    const payload = extractAgyCliPayload(stdout)
    const parsed = parseConductorOutput(payload, input.state.members)
    if (!parsed) {
      const snippet = stdout.trim().slice(0, 400)
      console.error(`[agy-cli-conductor] unparseable output (model=${this.model}):`, snippet)
      throw new Error(
        snippet
          ? `Agy CLI conductor returned unparseable structured output: ${snippet}`
          : 'Agy CLI conductor returned empty output'
      )
    }
    return parsed
  }

  private execAgy(
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    timedOut: boolean
    aborted: boolean
  }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        child = this.spawnImpl(this.binaryPath, args, {
          stdio: ['ignore', 'pipe', 'pipe']
        })
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false
      let aborted = false
      let killTimer: ReturnType<typeof setTimeout> | undefined

      const terminateChild = () => {
        try {
          child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already exited */
          }
        }, 1_500)
        killTimer.unref?.()
      }

      const cleanup = () => {
        clearTimeout(timeoutTimer)
        if (killTimer) clearTimeout(killTimer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      const finish = (exitCode: number | null) => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ stdout, stderr, exitCode, timedOut, aborted })
      }

      const onAbort = () => {
        aborted = true
        terminateChild()
        finish(null)
      }

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true
        terminateChild()
        finish(null)
      }, this.timeoutMs)
      timeoutTimer.unref?.()

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      })
      child.once('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`Failed to launch Agy CLI (${this.binaryPath}): ${err.message}`))
      })
      child.once('close', (code) => {
        finish(code)
      })
    })
  }
}
