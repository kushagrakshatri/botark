import { describe, expect, it, vi } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { createDesktopTransport, isMainOwnedAttempt } from '../../team/teamIpc'

describe.each(['grok', 'meta-muse'] as const)('%s main-process routing', (platform) => {
  const member: TeamMemberInfo = { botId: platform, name: platform, accountId: 'acc', platform }
  const cmd: TeamExecuteTurnCommand = {
    roomId: 'room_' + platform, taskId: 'task', epoch: 1, wave: 1,
    attemptId: 'att_' + platform, member, prompt: 'go'
  }
  const key = platform === 'grok' ? 'grok' : 'muse'
  it('does not need the renderer and fences renderer callbacks for the entire owned attempt', async () => {
    const send = vi.fn(() => false)
    const executor = { canRun: vi.fn(async () => true), dispatch: vi.fn(() => ({ accepted: true })),
      isBusy: vi.fn(() => true), cancel: vi.fn(() => true) }
    const transport = createDesktopTransport({ isMounted: () => false, send, isMemberBusy: () => false,
      mainExecutors: { [key]: executor } })
    expect(await transport.dispatchTurn(cmd)).toEqual({ accepted: true })
    expect(executor.dispatch).toHaveBeenCalledExactlyOnceWith(cmd)
    expect(transport.isMemberBusy?.(member)).toBe(true)
    expect(isMainOwnedAttempt(cmd.roomId, cmd.attemptId)).toBe(true)
    executor.isBusy.mockReturnValue(false)
    expect(transport.isMemberBusy?.(member)).toBe(false)
    expect(isMainOwnedAttempt(cmd.roomId, cmd.attemptId)).toBe(true)
    expect(await transport.cancelTurn?.({ roomId: cmd.roomId, attemptId: cmd.attemptId, member })).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })
  it('keeps workspace approval turns on the renderer path', async () => {
    const executor = { canRun: vi.fn(async () => false), dispatch: vi.fn(() => ({ accepted: true })),
      isBusy: vi.fn(() => false), cancel: vi.fn(() => false) }
    const send = vi.fn(() => false)
    const transport = createDesktopTransport({ isMounted: () => true, send, isMemberBusy: () => false,
      mainExecutors: { [key]: executor } })
    const fallback = { ...cmd, attemptId: cmd.attemptId + '_workspace' }
    expect((await transport.dispatchTurn(fallback))?.accepted).toBe(false)
    expect(executor.dispatch).not.toHaveBeenCalled()
    expect(isMainOwnedAttempt(fallback.roomId, fallback.attemptId)).toBe(false)
    expect(send).toHaveBeenCalledOnce()
  })
})
