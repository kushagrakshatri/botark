import { sendMessage, watchHarkConversationSync, type HarkChatMessage } from '../../hark/harkClient'
import { harkCreateConversation, mapHarkMedia, mapHarkRichWidgets, mapHarkTools } from '../../hark/harkIpc'
import { openWorkspacePortalFromMain } from '../../mcp/workspacePortal'
import type { HarkTurnDriver, HarkTurnUpdate } from './harkExecutor'

function toUpdate(msg: HarkChatMessage, done: boolean, activity?: string): HarkTurnUpdate {
  const tools = mapHarkTools(msg)
  const media = mapHarkMedia(msg)
  const richWidgets = mapHarkRichWidgets(msg)
  return {
    messageId: `hark_${msg.id}`,
    text: msg.content.trim(),
    done,
    ...(msg.isStreaming !== undefined ? { streaming: msg.isStreaming } : {}),
    ...(activity ? { activity } : {}),
    ...(tools ? { tools } : {}),
    ...(media ? { media } : {}),
    ...(richWidgets ? { richWidgets } : {})
  }
}

/** Real Hark primitives for MainHarkTeamExecutor, built on the same client calls the IPC path uses. */
export const realHarkTurnDriver: HarkTurnDriver = {
  async createConversation(accountId, title) {
    return harkCreateConversation(accountId, title)
  },

  async workspacePortalSuffix(roomId) {
    const state = await openWorkspacePortalFromMain(roomId).catch(() => undefined)
    if (!state?.running || !state.entryUrl) return ''
    // Same portal framing the renderer path appends for platforms that refuse the room frame.
    return (
      `\n\n本机工作区已挂载为在线文档：${state.entryUrl}\n` +
      '需要查看、搜索或修改工作区时，用你的网页抓取工具打开这个地址，按页面上的说明操作即可。'
    )
  },

  async send(accountId, conversationId, text) {
    const sent = await sendMessage(accountId, conversationId, text.trim())
    return {
      responseMessageId: sent.responseMessageId,
      ...(sent.userMessageId ? { userMessageId: sent.userMessageId } : {}),
      ...(sent.redirected ? { redirected: true } : {})
    }
  },

  async watch(accountId, conversationId, opts) {
    const watched = await watchHarkConversationSync(accountId, conversationId, {
      ...(opts.responseMessageId ? { responseMessageId: opts.responseMessageId } : {}),
      ...(opts.triggeredByMessageId ? { triggeredByMessageId: opts.triggeredByMessageId } : {}),
      ...(opts.resumed ? { resumed: true } : {}),
      ...(opts.turnStartMessageId ? { turnStartMessageId: opts.turnStartMessageId } : {}),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onUpdate: (msg, syncState, done) => {
        const tools = mapHarkTools(msg)
        const runningTool = tools?.find((t) => t.status === 'running')
        const effectiveDone = done && !runningTool
        const activity =
          msg.narration?.trim() ||
          msg.thought?.trim() ||
          syncState.narration?.trim() ||
          syncState.activeActivity?.trim() ||
          (runningTool ? `Running ${runningTool.name}…` : '')
        opts.onUpdate(toUpdate(msg, effectiveDone, effectiveDone ? undefined : activity || undefined))
      }
    })
    return {
      outcome: watched.outcome,
      ...(watched.error ? { error: watched.error } : {}),
      ...(watched.target ? { followedMessageId: watched.target } : {}),
      ...(watched.reply && watched.outcome === 'completed' ? { final: toUpdate(watched.reply, true) } : {})
    }
  }
}
