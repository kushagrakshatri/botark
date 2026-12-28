import { isDotAccountBusy } from '../../dot/dotClient'
import { onDotTurnEventInMain, runDotRpc } from '../../dot/dotIpc'
import { workspaceToolCountFor } from '../../mcp/hub'
import type { DotTurnDriver } from './dotExecutor'

/** Real Dot primitives for MainDotTeamExecutor, on the same runDotRpc the renderer's IPC path uses. */
export const realDotTurnDriver: DotTurnDriver = {
  async hasWorkspaceTools(roomId) {
    return (await workspaceToolCountFor(roomId)) > 0
  },

  isAccountBusy(accountId) {
    return isDotAccountBusy(accountId)
  },

  async send(req, onEvent) {
    const off = onDotTurnEventInMain((ev) => {
      if (ev.accountId === req.accountId && ev.turnId === req.turnId) onEvent(ev)
    })
    try {
      return await runDotRpc({
        accountId: req.accountId,
        op: 'sendMessage',
        botId: req.botId,
        turnId: req.turnId,
        ...(req.roomId ? { roomId: req.roomId } : {}),
        text: req.text
      })
    } finally {
      off()
    }
  },

  async cancel(accountId, turnId) {
    await runDotRpc({ accountId, op: 'cancelTurn', turnId })
  }
}
