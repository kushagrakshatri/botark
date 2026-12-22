import type {
  DsBotSecretMetadataView,
  DsBotSecretRequestView,
  DsBotSecretsView,
  DsBotSecretWriteResponse
} from '@shared/ipc'
import { t, type TFn } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import type { Bot } from '@/types'
import {
  isDecisionExpired,
  type DecisionDecideErrorCode,
  type DecisionDecideOutcome,
  type DecisionItem,
  type DecisionSource
} from './decisionsModel'

export const DS_BOT_SECRET_DECISION_ID_PREFIX = 'ds-bot-secret:'
export const DS_BOT_SECRET_MIN_VALUE = 4

export function dsBotSecretDecisionId(accountId: string, requestId: string): string {
  return `${DS_BOT_SECRET_DECISION_ID_PREFIX}${accountId}:${requestId}`
}

export function isDsBotSecretDecision(item: Pick<DecisionItem, 'id' | 'source'>): boolean {
  return item.source === 'ds-bot-secret' && item.id.startsWith(DS_BOT_SECRET_DECISION_ID_PREFIX)
}

export function formatDsBotSecretScope(
  scope: 'all' | string[] | undefined,
  _botName: string,
  tr: TFn = t,
  bots: readonly Pick<Bot, 'name' | 'selectedAgentId'>[] = []
): string {
  if (!scope || scope === 'all') return tr('All Bots')
  const names = scope
    .map((id) => bots.find((b) => b.selectedAgentId === `bot:${id}` || b.selectedAgentId === id)?.name)
    .filter((name): name is string => Boolean(name))
  return names.length === 0 ? tr('No Bot') : names.join(tr(' and '))
}

export function findDsBotSavedSecret(view: DsBotSecretsView | undefined, name: string): DsBotSecretMetadataView | undefined {
  return view?.secrets.find((entry) => entry.name === name)
}

function resolveBotArkBotId(bots: readonly Bot[], accountId: string, agentId: string): string | undefined {
  return bots.find(
    (b) => b.platformId === 'ds-bot' && b.accountIds.includes(accountId) && b.selectedAgentId === agentId
  )?.id
}

export function mapDsBotSecretRequestToDecision(
  request: DsBotSecretRequestView,
  view: DsBotSecretsView | undefined,
  bots: readonly Bot[],
  now = Date.now(),
  tr: TFn = t
): DecisionItem | null {
  if (request.status !== 'pending' && request.status !== 'expired') return null
  const id = dsBotSecretDecisionId(request.accountId, request.id)
  const botArkBotId = resolveBotArkBotId(bots, request.accountId, request.agentId)
  const saved = findDsBotSavedSecret(view, request.name)
  const title =
    request.kind === 'allow'
      ? tr('Let {bot} use {name}?', { bot: request.botName, name: request.name })
      : tr('{bot} needs {name}', { bot: request.botName, name: request.name })
  const deliveryLine =
    request.delivery === 'ref'
      ? tr('One-time reference: deleted on first use and expires in 24 hours. Never sent as a chat message.')
      : request.delivery === 'file'
        ? tr('Saved to a private temporary file (0600) deleted after 24 hours. {bot} receives only the file path.', { bot: request.botName })
        : tr('Delivered directly to the DS Bot vault. {bot} never sees the plaintext value.', { bot: request.botName })
  const detail = [request.purpose, deliveryLine].filter(Boolean).join('\n')
  const expired =
    request.status === 'expired' ||
    isDecisionExpired({ status: 'pending', ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}) }, now)

  return {
    id,
    source: 'ds-bot-secret',
    ...(botArkBotId ? { botId: botArkBotId } : {}),
    accountId: request.accountId,
    platformId: 'ds-bot',
    approvalId: request.id,
    title,
    ...(detail ? { detail } : {}),
    createdAt: request.askedAt ?? now,
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    status: expired ? 'expired' : 'pending',
    options:
      request.kind === 'allow'
        ? [
            { id: 'allow', label: tr('Allow'), style: 'primary' },
            { id: 'replace', label: tr('Replace value'), style: 'default' },
            { id: 'cancel', label: tr('Cancel'), style: 'danger' }
          ]
        : [
            { id: 'fill', label: request.delivery === 'ref' ? tr('Provide once') : request.delivery === 'file' ? tr('Save to file') : tr('Save'), style: 'primary' },
            { id: 'cancel', label: tr('Cancel'), style: 'danger' }
          ],
    optionRoutes: {
      ...(request.kind === 'allow'
        ? { allow: { decision: 'allow' }, replace: { decision: 'replace' } }
        : { fill: { decision: 'fill' } }),
      cancel: { decision: 'cancel' }
    },
    secretInput: {
      requestId: request.id,
      name: request.name,
      kind: request.kind,
      delivery: request.delivery,
      botName: request.botName,
      ...(request.purpose ? { purpose: request.purpose } : {}),
      minLength: DS_BOT_SECRET_MIN_VALUE,
      allowsScope: request.delivery === 'vault' && request.kind === 'fill',
      ...(view ? { secretShellMode: view.secretShellMode } : {}),
      ...(request.kind === 'allow' ? { savedScopeLabel: formatDsBotSecretScope(saved?.scope, request.botName, tr, bots) } : {}),
      ...(view?.locked ? { locked: true } : {}),
      ...(view?.readOnly ? { readOnly: true } : {})
    }
  }
}

function toOutcome(requestId: string, res: DsBotSecretWriteResponse, optionId: string): DecisionDecideOutcome {
  if (res.ok) {
    return { ok: true, status: 'resolved', optionId }
  }
  const code: DecisionDecideErrorCode =
    res.code === 'already_settled'
      ? 'already_resolved'
      : res.code === 'expired'
        ? 'decision_expired'
        : res.code === 'unknown_request'
          ? 'unknown_decision'
          : res.code === 'locked' || res.code === 'unsupported' || res.code === 'unavailable'
            ? 'unavailable'
            : 'failed'
  void requestId
  return { ok: false, code, message: res.message }
}

export async function listDsBotSecretDecisions(
  accounts: ReturnType<typeof useBotStore.getState>['accounts'] = useBotStore.getState().accounts,
  bots: readonly Bot[] = useBotStore.getState().bots,
  now = Date.now()
): Promise<DecisionItem[]> {
  const accountIds = Object.values(accounts)
    .filter((acc) => acc.platformId === 'ds-bot' && acc.status !== 'offline')
    .map((acc) => acc.id)
  if (accountIds.length === 0) return []
  await Promise.all(accountIds.map((id) => useDsBotSecretsStore.getState().refresh(id).catch(() => undefined)))
  const byAccount = useDsBotSecretsStore.getState().byAccount
  const out: DecisionItem[] = []
  for (const accountId of accountIds) {
    const view = byAccount[accountId]
    if (!view?.supported) continue
    for (const req of view.requests) {
      const mapped = mapDsBotSecretRequestToDecision(req, view, bots, now)
      if (mapped) out.push(mapped)
    }
  }
  return out
}

export function createDsBotSecretDecisionSource(): DecisionSource {
  return {
    id: 'ds-bot-secrets',
    kind: 'ds-bot-secret',
    matches: isDsBotSecretDecision,
    async list() {
      return listDsBotSecretDecisions()
    },
    async decide(item, optionId): Promise<DecisionDecideOutcome> {
      const requestId = item.secretInput?.requestId ?? item.approvalId
      if (!requestId) return { ok: false, code: 'unknown_decision', message: 'Secret request ID is missing' }
      if (item.secretInput?.readOnly) {
        return { ok: false, code: 'unavailable', message: 'DS Bot is currently read-only in this window. Answer the card in the DS Bot native client.' }
      }
      if (item.secretInput?.locked && optionId !== 'cancel') {
        return { ok: false, code: 'unavailable', message: 'The secrets store is locked. Unlock it in DS Bot Settings → Secrets first.' }
      }
      const store = useDsBotSecretsStore.getState()
      if (optionId === 'cancel') return toOutcome(requestId, await store.cancel(item.accountId, requestId), optionId)
      if (optionId === 'allow' && item.secretInput?.kind === 'allow') {
        return toOutcome(requestId, await store.allow(item.accountId, requestId), optionId)
      }
      return { ok: false, code: 'invalid_option', message: 'Option is not valid for this secret request' }
    },
    async submitInput(item, value, scope, optionId: 'fill' | 'replace' = 'fill'): Promise<DecisionDecideOutcome> {
      const requestId = item.secretInput?.requestId ?? item.approvalId
      if (!requestId || !item.secretInput) {
        return { ok: false, code: 'unknown_decision', message: 'Secret request ID is missing' }
      }
      const validKind =
        optionId === 'replace'
          ? item.secretInput.kind === 'allow' && item.secretInput.delivery === 'vault'
          : item.secretInput.kind === 'fill'
      if (!validKind) {
        return { ok: false, code: 'invalid_option', message: 'Secret value is only valid for fill or replace submissions' }
      }
      if (item.secretInput.locked || item.secretInput.readOnly) {
        return { ok: false, code: 'unavailable', message: 'DS Bot cannot accept secret writes right now' }
      }
      const effectiveScope =
        optionId === 'fill' && item.secretInput.allowsScope ? (scope === 'bot' ? 'bot' : 'all') : undefined
      const res = await useDsBotSecretsStore
        .getState()
        .fill(item.accountId, requestId, value, effectiveScope)
      return toOutcome(requestId, res, optionId)
    }
  }
}

export const dsBotSecretDecisionSource: DecisionSource = createDsBotSecretDecisionSource()
