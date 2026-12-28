import type { BrowserWindow } from 'electron'
import { museManagerForWindow, isMuseMemberBusy } from '../../muse/museIpc'
import { workspaceToolCountFor } from '../../mcp/hub'
import type { MuseTurnDriver } from './museExecutor'

export function createRealMuseTurnDriver(windowProvider: () => BrowserWindow | null): MuseTurnDriver {
  return {
    async hasWorkspaceTools(roomId) { return (await workspaceToolCountFor(roomId)) > 0 },
    isAccountBusy(accountId) { return isMuseMemberBusy(accountId) },
    async send(req, onEvent, signal) {
      signal.throwIfAborted()
      const manager = museManagerForWindow(windowProvider())
      if (!manager) throw new Error('Muse account manager is unavailable')
      // Native chat.stream allocates the dedicated session if absent. Never select a personal session.
      const off = manager.onEvent(onEvent)
      const stop = () => { void manager.cancelChat(req.accountId, undefined, req.sendId).catch(() => undefined) }
      signal.addEventListener('abort', stop, { once: true })
      try {
        signal.throwIfAborted()
        const result = await manager.rpc(req.accountId, 'chat.stream', {
          ...(req.sessionId ? { session_id: req.sessionId } : {}),
          items: [{ type: 'text', text: req.text }]
        }, req.conversationId, req.sendId, true)
        signal.throwIfAborted()
        const raw = result as { session_id?: string } | undefined
        return { sessionId: raw?.session_id }
      } finally {
        signal.removeEventListener('abort', stop)
        off()
      }
    }
  }
}
