import type { TeamMemberInfo } from '@shared/teamEngine'
import * as antigravityClient from '../antigravity/antigravityClient'
import * as cueChatSocket from '../cue/cueChatSocket'
import * as cueOpenApi from '../cue/cueOpenApi'
import * as dotClient from '../dot/dotClient'
import * as doubaoClient from '../doubao/doubaoClient'
import * as dsBotClient from '../dsbot/dsBotClient'
import * as geminiWebClient from '../gemini-web/geminiWebClient'
import * as geminiClient from '../gemini/geminiClient'
import * as grokRpc from '../grok/grokRpc'
import * as harkClient from '../hark/harkClient'
import * as hermesClient from '../hermes/hermesClient'
import * as museIpc from '../muse/museIpc'
import * as orcaIpc from '../orca/orcaIpc'
import * as qwenClient from '../qwen/qwenClient'

export interface AdapterBusyProbes {
  grok: (accountId: string, agentId?: string, sessionId?: string) => boolean
  'meta-muse': (accountId: string, sessionId?: string) => boolean
  hark: (accountId: string, sessionId?: string) => boolean
  dot: (accountId: string) => boolean
  hermes: (accountId: string) => boolean
  antigravity: (accountId: string) => boolean
  'gemini-web': (accountId: string) => boolean
  cue: (accountId: string, sessionId?: string) => boolean
  'ds-bot': (accountId: string, agentId?: string) => boolean
  gemini: (accountId: string, sessionId?: string) => boolean
  qwen: (accountId: string, sessionId?: string) => boolean
  doubao: (accountId: string, sessionId?: string) => boolean
  orca: (accountId: string) => boolean
}

const DEFAULT_ADAPTER_BUSY_PROBES: AdapterBusyProbes = {
  grok: (accountId, agentId, sessionId) =>
    typeof grokRpc.isGrokMemberBusy === 'function'
      ? grokRpc.isGrokMemberBusy(accountId, agentId, sessionId)
      : false,
  'meta-muse': (accountId, sessionId) =>
    typeof museIpc.isMuseMemberBusy === 'function'
      ? museIpc.isMuseMemberBusy(accountId, sessionId)
      : false,
  hark: (accountId, sessionId) =>
    typeof harkClient.isHarkMemberBusy === 'function'
      ? harkClient.isHarkMemberBusy(accountId, sessionId)
      : false,
  dot: (accountId) =>
    typeof dotClient.isDotAccountBusy === 'function'
      ? dotClient.isDotAccountBusy(accountId)
      : false,
  hermes: (accountId) =>
    typeof hermesClient.isHermesAccountBusy === 'function'
      ? hermesClient.isHermesAccountBusy(accountId)
      : false,
  antigravity: (accountId) =>
    typeof antigravityClient.isAntigravityAccountBusy === 'function'
      ? antigravityClient.isAntigravityAccountBusy(accountId)
      : false,
  'gemini-web': (accountId) =>
    typeof geminiWebClient.isGeminiWebAccountBusy === 'function'
      ? geminiWebClient.isGeminiWebAccountBusy(accountId)
      : false,
  cue: (accountId, sessionId) =>
    (typeof cueChatSocket.isCueSocketMemberBusy === 'function' &&
      cueChatSocket.isCueSocketMemberBusy(accountId, sessionId)) ||
    (typeof cueOpenApi.hasActiveCueOpenApiPoll === 'function' &&
      cueOpenApi.hasActiveCueOpenApiPoll(accountId, sessionId)),
  'ds-bot': (accountId, agentId) =>
    typeof dsBotClient.isDsBotMemberBusy === 'function'
      ? dsBotClient.isDsBotMemberBusy(accountId, agentId)
      : false,
  gemini: (accountId, sessionId) =>
    typeof geminiClient.isGeminiMemberBusy === 'function'
      ? geminiClient.isGeminiMemberBusy(accountId, sessionId)
      : false,
  qwen: (accountId, sessionId) =>
    typeof qwenClient.isQwenMemberBusy === 'function'
      ? qwenClient.isQwenMemberBusy(accountId, sessionId)
      : false,
  doubao: (accountId, sessionId) =>
    typeof doubaoClient.isDoubaoMemberBusy === 'function'
      ? doubaoClient.isDoubaoMemberBusy(accountId, sessionId)
      : false,
  orca: (accountId) =>
    typeof orcaIpc.isOrcaAccountBusy === 'function'
      ? orcaIpc.isOrcaAccountBusy(accountId)
      : false
}

/**
 * Builds a synchronous, zero-I/O checker of whether a team member's main-process
 * adapter currently has an active turn/run/stream in its structured lifecycle state.
 *
 * Adapters without reliable main-process lifecycle state (`today`, which is
 * stateless HTTP 202 + renderer polling) return `false`.
 */
export function createProductionMemberBusyChecker(
  overrides?: Partial<AdapterBusyProbes>
): (member: TeamMemberInfo) => boolean {
  const probes: AdapterBusyProbes = {
    ...DEFAULT_ADAPTER_BUSY_PROBES,
    ...overrides
  }

  return (member: TeamMemberInfo): boolean => {
    const accountId = member.accountId
    if (!accountId) return false

    switch (member.platform) {
      case 'grok':
        return probes.grok(accountId, member.agentId, member.sessionId)
      case 'meta-muse':
        return probes['meta-muse'](accountId, member.sessionId)
      case 'hark':
        return probes.hark(accountId, member.sessionId)
      case 'dot':
        return probes.dot(accountId)
      case 'hermes':
        return probes.hermes(accountId)
      case 'antigravity':
        return probes.antigravity(accountId)
      case 'gemini-web':
        return probes['gemini-web'](accountId)
      case 'cue':
        return probes.cue(accountId, member.sessionId)
      case 'ds-bot':
        return probes['ds-bot'](accountId, member.agentId)
      case 'gemini':
        return probes.gemini(accountId, member.sessionId)
      case 'qwen':
        return probes.qwen(accountId, member.sessionId)
      case 'doubao':
        return probes.doubao(accountId, member.sessionId)
      case 'orca':
        return probes.orca(accountId)
      case 'today':
        // Today's main-process client is stateless HTTP 202 + renderer polling;
        // no reliable main-process turn lifecycle exists.
        return false
      default:
        return false
    }
  }
}

export const isProductionMemberBusy = createProductionMemberBusyChecker()
