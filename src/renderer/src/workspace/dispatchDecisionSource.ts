import type { PlatformId } from '@adapters/types'
import type { DispatchApprovalDecisionView, DispatchOperationCategory } from '@shared/dispatchMcp'
import { getBridge } from '@/lib/bridge'
import { t, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import {
  isDecisionExpired,
  type DecisionDecideOutcome,
  type DecisionItem,
  type DecisionSource
} from './decisionsModel'

export const DISPATCH_DECISION_ID_PREFIX = 'dispatch:'
export const DISPATCH_DECISION_SOURCE_NAME = 'Dispatch MCP'
const DISPATCH_ROOM_TARGET_PREFIX = 'room:'

export function isDispatchDecision(item: Pick<DecisionItem, 'id' | 'source'>): boolean {
  return item.source === 'internal' && item.id.startsWith(DISPATCH_DECISION_ID_PREFIX)
}

export function dispatchCategoryLabel(category: DispatchOperationCategory, tr: TFn = t): string {
  switch (category) {
    case 'read':
      return tr('Read status, lists & results')
    case 'send':
      return tr('Send messages & delegate tasks')
    case 'manage':
      return tr('Manage bots, rooms & settings')
    case 'tools':
      return tr('Mini apps & sandboxed tools')
    case 'file':
      return tr('File access & deletion')
    case 'credentials':
      return tr('Credentials, codes & passkeys')
    case 'payment':
      return tr('Payments & cards')
  }
}

function dispatchCardTitle(card: DispatchApprovalDecisionView, targetName: string, tr: TFn): string {
  const vars = { token: card.tokenLabel, target: targetName, tool: card.tool }
  switch (card.category) {
    case 'send':
      return tr('Allow {token} to send a task to {target}?', vars)
    case 'read':
      return tr('Allow {token} to read {target}?', vars)
    case 'manage':
      return tr('Allow {token} to manage {target}?', vars)
    case 'tools':
      return tr('Allow {token} to run mini app {target}?', vars)
    case 'file':
      return tr('Allow {token} to access files on {target}?', vars)
    default:
      return tr('Allow {token} to run {tool} on {target}?', vars)
  }
}

export function mapDispatchApprovalToDecision(
  card: DispatchApprovalDecisionView,
  now = Date.now(),
  tr: TFn = t
): DecisionItem {
  const rawTarget = card.target ?? ''
  // Room-scoped operations (e.g. `stop_run` on `room:<roomId>`) carry a room ID,
  // not an `accountId:agentId` pair.
  const isRoomTarget = rawTarget.startsWith(DISPATCH_ROOM_TARGET_PREFIX)
  const roomId = isRoomTarget ? rawTarget.slice(DISPATCH_ROOM_TARGET_PREFIX.length).trim() : ''
  const matchedRoom = roomId ? useRooms.getState().rooms.find((room) => room.id === roomId) : undefined
  const [accountId = '', agentId = ''] = isRoomTarget ? [] : rawTarget.split(':')
  const bots = useBotStore.getState().bots
  const matchedBot = !isRoomTarget && accountId
    ? bots.find((bot) =>
        bot.platformId === 'grok' &&
        (bot.activeAccountId === accountId || bot.accountIds.includes(accountId)) &&
        (!agentId || !bot.selectedAgentId || bot.selectedAgentId === agentId)
      )
    : undefined
  const targetName = isRoomTarget
    ? (matchedRoom?.title || card.agentName || roomId || card.tool)
    : (card.agentName || agentId || rawTarget || card.tool)
  const roomPlatform =
    matchedRoom?.members.find((member) => member.botId === matchedRoom.coordinatorId)?.platform ??
    matchedRoom?.members[0]?.platform
  const platformId: PlatformId = matchedBot?.platformId ?? roomPlatform ?? 'grok'
  const categoryText = dispatchCategoryLabel(card.category, tr)
  const header = card.accountLabel
    ? tr('Category: {category} · Target: {target} ({account})', {
        category: categoryText,
        target: targetName,
        account: card.accountLabel
      })
    : tr('Category: {category} · Target: {target}', { category: categoryText, target: targetName })
  const status = isDecisionExpired({ status: 'pending', expiresAt: card.expiresAtMs }, now) ? 'expired' : 'pending'

  return {
    id: card.id,
    source: 'internal',
    sourceName: DISPATCH_DECISION_SOURCE_NAME,
    ...(matchedBot ? { botId: matchedBot.id } : {}),
    ...(roomId ? { roomId } : {}),
    accountId,
    platformId,
    callerLabel: card.tokenLabel,
    title: dispatchCardTitle(card, matchedBot?.name || targetName, tr),
    detail: card.summary ? `${header}\n\n${card.summary}` : header,
    createdAt: card.createdAtMs,
    expiresAt: card.expiresAtMs,
    status,
    options: [
      { id: 'allow_once', label: 'Allow once', style: 'primary' },
      { id: 'deny', label: 'Deny', style: 'danger' }
    ],
    optionRoutes: {
      allow_once: { decision: 'allow_once' },
      deny: { decision: 'deny' }
    }
  }
}

export function dispatchDecisionSourceName(item: DecisionItem): string | undefined {
  if (!isDispatchDecision(item)) return undefined
  return item.callerLabel ? t('MCP · {token}', { token: item.callerLabel }) : t('External AI · MCP')
}

export function createDispatchDecisionSource(): DecisionSource {
  return {
    id: 'dispatch-mcp',
    kind: 'internal',
    matches: isDispatchDecision,
    async list() {
      const bridge = getBridge()?.dispatchMcp
      if (!bridge) return []
      try {
        const view = await bridge.request({ op: 'listPendingDecisions' })
        const now = Date.now()
        return (view.decisions ?? []).map((card) => mapDispatchApprovalToDecision(card, now))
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
        const view = await bridge.request({ op: 'decideApproval', decisionId: item.id, optionId })
        const result = view.decisionResult
        if (!result) return { ok: false, code: 'failed', message: 'No decision result returned' }
        if (result.ok && result.optionId) {
          return {
            ok: true,
            status: 'resolved',
            optionId: result.optionId,
            ...(result.alreadyResolved ? { alreadyResolved: true } : {})
          }
        }
        return {
          ok: false,
          code: result.code ?? 'failed',
          message: result.message ?? 'Could not resolve this approval'
        }
      } catch (error) {
        return { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
    }
  }
}

export const dispatchDecisionSource: DecisionSource = createDispatchDecisionSource()
