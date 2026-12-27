import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ConductorProviderKind, ConductorSettings } from '@shared/teamEngine'
import { AgyCliConductor, DEFAULT_AGY_BINARY_PATH } from './agyCliConductor'
import { MockConductor, type ConductorProvider } from './conductor'
import { DEFAULT_CONDUCTOR_MODEL, GeminiConductorProvider } from './geminiConductor'

const VALID_PROVIDERS = new Set<ConductorProviderKind>(['gemini-api', 'agy-cli', 'mock'])

export function defaultConductorSettings(
  env: Readonly<Record<string, string | undefined>> = process.env
): ConductorSettings {
  const rawProvider = env['BOTARK_CONDUCTOR_PROVIDER']?.trim()
  const provider: ConductorProviderKind =
    rawProvider && VALID_PROVIDERS.has(rawProvider as ConductorProviderKind)
      ? (rawProvider as ConductorProviderKind)
      : 'gemini-api'
  const model = env['BOTARK_CONDUCTOR_MODEL']?.trim() || DEFAULT_CONDUCTOR_MODEL
  return {
    provider,
    model,
    agyBinaryPath: env['BOTARK_AGY_BIN']?.trim() || DEFAULT_AGY_BINARY_PATH
  }
}

export function sanitizeConductorSettings(
  raw: Partial<ConductorSettings> | undefined,
  fallback: ConductorSettings = defaultConductorSettings()
): ConductorSettings {
  const provider: ConductorProviderKind =
    raw?.provider && VALID_PROVIDERS.has(raw.provider) ? raw.provider : fallback.provider
  const model =
    typeof raw?.model === 'string' && raw.model.trim()
      ? raw.model.trim().slice(0, 128)
      : fallback.model
  const agyBinaryPath =
    typeof raw?.agyBinaryPath === 'string' && raw.agyBinaryPath.trim()
      ? raw.agyBinaryPath.trim().slice(0, 512)
      : fallback.agyBinaryPath
  return {
    provider,
    model,
    ...(agyBinaryPath ? { agyBinaryPath } : {})
  }
}

export function loadConductorSettings(filePath: string): ConductorSettings {
  const defaults = defaultConductorSettings()
  if (!existsSync(filePath)) return defaults
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ConductorSettings>
    return sanitizeConductorSettings(parsed, defaults)
  } catch {
    return defaults
  }
}

export function saveConductorSettings(
  filePath: string,
  patch: Partial<ConductorSettings>
): ConductorSettings {
  const current = loadConductorSettings(filePath)
  const next = sanitizeConductorSettings(
    {
      ...current,
      ...patch
    },
    current
  )
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return next
}

/**
 * Instantiates the configured pluggable ConductorProvider (`gemini-api` | `agy-cli` | `mock`).
 */
export function createConductorProvider(
  settings: ConductorSettings,
  deps: {
    resolveGeminiApiKey: () => Promise<string | undefined>
  }
): ConductorProvider {
  switch (settings.provider) {
    case 'agy-cli':
      return new AgyCliConductor({
        model: settings.model,
        ...(settings.agyBinaryPath ? { binaryPath: settings.agyBinaryPath } : {})
      })
    case 'mock':
      return new MockConductor()
    case 'gemini-api':
    default:
      return new GeminiConductorProvider({
        model: settings.model,
        apiKey: deps.resolveGeminiApiKey
      })
  }
}
