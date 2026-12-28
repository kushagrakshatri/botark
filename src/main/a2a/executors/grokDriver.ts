import { isGrokMemberBusy, runGrokRpc } from '../../grok/grokRpc'
import { workspaceToolCountFor } from '../../mcp/hub'
import type { GrokTurnDriver } from './grokExecutor'

/** Main-process Grok calls never bind to a renderer sender or navigation lifetime. */
export const realGrokTurnDriver: GrokTurnDriver = {
  async hasWorkspaceTools(roomId) {
    return (await workspaceToolCountFor(roomId)) > 0
  },
  isMemberBusy: isGrokMemberBusy,
  rpc: runGrokRpc
}
