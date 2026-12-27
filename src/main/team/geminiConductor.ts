import type { ConductorOutput, TeamMemberInfo } from '@shared/teamEngine'
import {
  buildConductorSystemInstruction,
  buildConductorUserPrompt,
  parseConductorOutput,
  type ConductorInput,
  type ConductorProvider
} from './conductor'

export const DEFAULT_CONDUCTOR_MODEL = 'gemini-helium'
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'

export interface GeminiConductorConfig {
  /** Model id; defaults to BOTARK_CONDUCTOR_MODEL env var or 'gemini-helium'. */
  model?: string
  /** API key or async resolver; defaults to process.env.GEMINI_API_KEY. */
  apiKey?: string | (() => string | undefined | Promise<string | undefined>)
  /** Base URL for Gemini API; defaults to https://generativelanguage.googleapis.com. */
  baseUrl?: string
  /** Thinking level sent in thinkingConfig; defaults to 'MEDIUM'. */
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH'
  /** Request timeout in milliseconds; defaults to 30_000. */
  timeoutMs?: number
  /** Custom fetch implementation (e.g., proxyFetch or test stub). */
  fetchImpl?: typeof fetch
}

export function buildConductorResponseSchema(members: readonly TeamMemberInfo[]): Record<string, unknown> {
  const memberIds = members.map((m) => m.botId)
  const asksProperties: Record<string, unknown> = {}
  const claimsProperties: Record<string, unknown> = {}
  for (const id of memberIds) {
    asksProperties[id] = { type: 'STRING' }
    claimsProperties[id] = { type: 'STRING' }
  }

  const schema: Record<string, unknown> = {
    type: 'OBJECT',
    properties: {
      action: {
        type: 'STRING',
        enum: ['dispatch', 'wait', 'finish', 'continue_task', 'new_task', 'ask_user', 'ignore']
      },
      to: {
        type: 'ARRAY',
        items: memberIds.length > 0 ? { type: 'STRING', enum: memberIds } : { type: 'STRING' }
      },
      flag: {
        type: 'STRING'
      }
    },
    required: ['action', 'to', 'flag']
  }

  if (memberIds.length > 0) {
    ;(schema.properties as Record<string, unknown>).asks = {
      type: 'OBJECT',
      properties: asksProperties
    }
    ;(schema.properties as Record<string, unknown>).claims = {
      type: 'OBJECT',
      properties: claimsProperties
    }
  }

  return schema
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string
        thought?: boolean
      }>
    }
    finishReason?: string
  }>
  error?: { code?: number; message?: string }
}

/**
 * Default conductor provider backed by the Gemini API with structured JSON output
 * and thinking level `medium`. Model id is configurable (default: `gemini-helium`).
 */
export class GeminiConductorProvider implements ConductorProvider {
  readonly name: string
  private readonly model: string
  private readonly baseUrl: string
  private readonly thinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH'
  private readonly timeoutMs: number
  private readonly apiKeyResolver: () => Promise<string | undefined>
  private readonly fetchImpl: typeof fetch

  constructor(config: GeminiConductorConfig = {}) {
    this.model = (config.model || process.env.BOTARK_CONDUCTOR_MODEL || DEFAULT_CONDUCTOR_MODEL).trim()
    this.name = `gemini:${this.model}`
    this.baseUrl = (config.baseUrl || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '').replace(/\/v1beta$/, '')
    this.thinkingLevel = config.thinkingLevel ?? 'MEDIUM'
    this.timeoutMs = config.timeoutMs ?? 30_000
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    const rawKey = config.apiKey
    this.apiKeyResolver = async () => {
      if (typeof rawKey === 'function') return rawKey()
      if (typeof rawKey === 'string' && rawKey.trim()) return rawKey.trim()
      return process.env.GEMINI_API_KEY?.trim() || undefined
    }
  }

  getModel(): string {
    return this.model
  }

  private async callApi(
    apiKey: string,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs)
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal
    try {
      const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`
      return await this.fetchImpl(url, {
        method: 'POST',
        signal: combinedSignal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body)
      })
    } finally {
      clearTimeout(timer)
    }
  }

  async decide(input: ConductorInput, signal?: AbortSignal): Promise<ConductorOutput> {
    const apiKey = await this.apiKeyResolver()
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured')
    }

    const systemInstruction = buildConductorSystemInstruction(input.state.members)
    const userPrompt = buildConductorUserPrompt(input)
    const responseSchema = buildConductorResponseSchema(input.state.members)

    const buildBody = (includeThinking: boolean): Record<string, unknown> => ({
      systemInstruction: {
        parts: [{ text: systemInstruction }]
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }]
        }
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema,
        ...(includeThinking ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {})
      }
    })

    let response = await this.callApi(apiKey, buildBody(true), signal)
    // If a specific configured model rejects thinkingConfig with 400, log and retry once without it.
    if (response.status === 400) {
      const firstBody = await response.text().catch(() => '')
      console.warn(
        `[gemini-conductor] HTTP 400 with thinkingConfig (model=${this.model}), retrying without thinkingConfig:`,
        firstBody.slice(0, 400)
      )
      response = await this.callApi(apiKey, buildBody(false), signal)
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '')
      const trimmedBody = errBody.trim().slice(0, 600)
      console.error(
        `[gemini-conductor] HTTP ${response.status} (model=${this.model}):`,
        trimmedBody || response.statusText
      )
      throw new Error(
        trimmedBody
          ? `Gemini conductor HTTP ${response.status}: ${trimmedBody}`
          : `Gemini conductor HTTP ${response.status}`
      )
    }

    const payload = (await response.json()) as GeminiGenerateContentResponse
    if (payload.error) {
      throw new Error(payload.error.message || `Gemini conductor error ${payload.error.code ?? ''}`)
    }

    const parts = payload.candidates?.[0]?.content?.parts ?? []
    const text = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text!)
      .join('')
      .trim()

    const parsed = parseConductorOutput(text, input.state.members)
    if (!parsed) {
      throw new Error('Gemini conductor returned unparseable structured output')
    }
    return parsed
  }
}
