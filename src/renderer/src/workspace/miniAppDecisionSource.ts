import { MINI_APP_DECISION_ID_PREFIX, type MiniAppApprovalDecisionView } from '@shared/miniApps'
import { getBridge } from '@/lib/bridge'
import { t, type TFn } from '@/lib/i18n'
import {
  isDecisionExpired,
  type DecisionDecideOutcome,
  type DecisionItem,
  type DecisionSource
} from './decisionsModel'

export { MINI_APP_DECISION_ID_PREFIX }
export const MINI_APP_DECISION_SOURCE_NAME = 'Mini App'

export function isMiniAppDecision(item: Pick<DecisionItem, 'id' | 'source' | 'miniApp'>): boolean {
  return item.source === 'internal' && (Boolean(item.miniApp) || item.id.startsWith(MINI_APP_DECISION_ID_PREFIX))
}

export function mapMiniAppApprovalToDecision(
  card: MiniAppApprovalDecisionView,
  now = Date.now(),
  tr: TFn = t
): DecisionItem {
  const title = card.isUpdate
    ? tr('Approve mini app update “{name}” from {token}?', { name: card.name, token: card.tokenLabel })
    : tr('Approve mini app “{name}” from {token}?', { name: card.name, token: card.tokenLabel })
  const status = isDecisionExpired({ status: 'pending', expiresAt: card.expiresAtMs }, now) ? 'expired' : 'pending'

  return {
    id: card.id,
    source: 'internal',
    sourceName: MINI_APP_DECISION_SOURCE_NAME,
    accountId: '',
    platformId: 'grok',
    callerLabel: card.tokenLabel,
    title,
    ...(card.description ? { detail: card.description } : {}),
    createdAt: card.createdAtMs,
    expiresAt: card.expiresAtMs,
    status,
    miniApp: {
      appId: card.appId,
      name: card.name,
      description: card.description,
      digest: card.digest,
      isUpdate: card.isUpdate,
      inputSchema: card.inputSchema,
      outputSchema: card.outputSchema,
      code: card.code,
      permissions: card.permissions
    },
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' }
    ],
    optionRoutes: {
      approve: { decision: 'approve' },
      reject: { decision: 'reject' }
    }
  }
}

export function miniAppDecisionSourceName(item: DecisionItem): string | undefined {
  if (!isMiniAppDecision(item)) return undefined
  return item.callerLabel ? t('Mini app · {token}', { token: item.callerLabel }) : t('Mini app · MCP')
}

export function createMiniAppDecisionSource(): DecisionSource {
  return {
    id: 'mini-apps',
    kind: 'internal',
    matches: isMiniAppDecision,
    async list() {
      const bridge = getBridge()?.dispatchMcp
      if (!bridge) return []
      try {
        const view = await bridge.request({ op: 'listPendingMiniAppDecisions' })
        const now = Date.now()
        return (view.miniAppDecisions ?? []).map((card) => mapMiniAppApprovalToDecision(card, now))
      } catch {
        return []
      }
    },
    async decide(item, optionId): Promise<DecisionDecideOutcome> {
      const bridge = getBridge()?.dispatchMcp
      if (!bridge) {
        return { ok: false, code: 'unavailable', message: 'Dispatch connector is unavailable' }
      }
      try {
        const view = await bridge.request({ op: 'decideMiniAppApproval', decisionId: item.id, optionId })
        const result = view.miniAppDecisionResult
        if (!result) return { ok: false, code: 'failed', message: 'No decision result returned' }
        if (result.ok && result.optionId) {
          return {
            ok: true,
            status: 'resolved',
            optionId: result.optionId,
            ...(result.alreadyResolved ? { alreadyResolved: true } : {})
          }
        }
        const code =
          result.code === 'invalid_option' ||
          result.code === 'unknown_decision' ||
          result.code === 'already_resolved' ||
          result.code === 'decision_expired'
            ? result.code
            : 'failed'
        return {
          ok: false,
          code,
          message: result.message ?? 'Could not resolve this mini app approval'
        }
      } catch (error) {
        return { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
    }
  }
}

export const miniAppDecisionSource: DecisionSource = createMiniAppDecisionSource()
