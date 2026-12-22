import type { DsBotSecretRequestView } from '@shared/ipc'
import type { Bot, ChatMessage } from '@/types'

/** Keep settled cards visible in the active chat for 30 minutes after settling. */
export const DS_BOT_SETTLED_VISIBLE_MS = 30 * 60 * 1000
const ASKED_AT_CLOCK_SKEW_MS = 2_000

export interface DsBotSecretPlacementPlan {
  /** Anchored directly inside a message bubble carrying a `request_secret` tool call. */
  byToolCallId: ReadonlyMap<string, DsBotSecretRequestView>
  /** Anchored immediately after the message that preceded the request. */
  afterMessageId: ReadonlyMap<string, readonly DsBotSecretRequestView[]>
  /** Pending/recent requests whose asking message is not in the visible transcript. */
  tail: readonly DsBotSecretRequestView[]
}

export const EMPTY_SECRET_PLACEMENT: DsBotSecretPlacementPlan = {
  byToolCallId: new Map(),
  afterMessageId: new Map(),
  tail: []
}

function belongsToConversation(bot: Pick<Bot, 'platformId' | 'selectedAgentId' | 'activeSessionId'>, req: DsBotSecretRequestView): boolean {
  if (bot.platformId !== 'ds-bot') return false
  const agentId = bot.selectedAgentId ?? ''
  if (agentId.startsWith('room:')) return false
  if (agentId && agentId !== req.agentId) return false
  // Group secret requests are private inbox items and never expose key names in a room.
  if (req.roomId !== undefined) return false
  if (bot.activeSessionId && req.sessionId && bot.activeSessionId !== req.sessionId) return false
  return true
}

export function planDsBotSecretPlacements(
  bot: Pick<Bot, 'platformId' | 'selectedAgentId' | 'activeSessionId'>,
  visibleMessages: readonly ChatMessage[],
  requests: readonly DsBotSecretRequestView[] | undefined,
  now = Date.now()
): DsBotSecretPlacementPlan {
  if (!requests?.length || bot.platformId !== 'ds-bot' || (bot.selectedAgentId ?? '').startsWith('room:')) {
    return EMPTY_SECRET_PLACEMENT
  }
  const earliestVisible = visibleMessages[0]?.createdAt ?? now
  const candidates = requests.filter((req) => {
    if (!belongsToConversation(bot, req)) return false
    if (req.status === 'pending') return true
    if (req.status === 'expired') {
      return (req.settledAt ?? req.expiresAt ?? req.askedAt ?? now) >= earliestVisible
    }
    const settledAt = req.settledAt ?? req.askedAt ?? now
    return settledAt >= earliestVisible || now - settledAt <= DS_BOT_SETTLED_VISIBLE_MS
  })
  if (candidates.length === 0) return EMPTY_SECRET_PLACEMENT

  const toolCallMessageIndex = new Map<string, number>()
  visibleMessages.forEach((msg, idx) => {
    if (msg.role !== 'bot') return
    for (const tool of msg.tools ?? []) {
      if (tool.name === 'request_secret' && tool.id) toolCallMessageIndex.set(tool.id, idx)
    }
  })

  const byToolCallId = new Map<string, DsBotSecretRequestView>()
  const afterMessageId = new Map<string, DsBotSecretRequestView[]>()
  const tail: DsBotSecretRequestView[] = []
  const seen = new Set<string>()

  for (const req of candidates) {
    if (seen.has(req.id)) continue
    seen.add(req.id)
    const matchedIdx = req.callId !== undefined ? toolCallMessageIndex.get(req.callId) : undefined
    if (matchedIdx !== undefined && req.callId !== undefined) {
      byToolCallId.set(req.callId, req)
      continue
    }
    if (visibleMessages.length === 0) {
      tail.push(req)
      continue
    }
    const askedAt = req.askedAt ?? now
    let anchor: ChatMessage | undefined
    for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
      const msg = visibleMessages[i]!
      if (msg.createdAt <= askedAt + ASKED_AT_CLOCK_SKEW_MS) {
        anchor = msg
        break
      }
    }
    if (!anchor) {
      if (req.status === 'pending') tail.push(req)
      continue
    }
    // Pending cards whose anchor is the latest message render in the tail right below it.
    if (anchor === visibleMessages[visibleMessages.length - 1] && req.status === 'pending') {
      tail.push(req)
      continue
    }
    const list = afterMessageId.get(anchor.id)
    if (list) list.push(req)
    else afterMessageId.set(anchor.id, [req])
  }

  return { byToolCallId, afterMessageId, tail }
}
