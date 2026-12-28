import { describe, expect, it } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { createDesktopTransport } from '../../team/teamIpc'

const DOT: TeamMemberInfo = { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', sessionId: 'room_dot_1' }
const cmd: TeamExecuteTurnCommand = {
  roomId: 'room_1', taskId: 'task_1', epoch: 1, wave: 1, attemptId: 'att_1', member: DOT, prompt: 'hi'
}

/**
 * Dec 28 repro (round 13, att_my72f3pq1ysc535v): a Cmd+R right after Dot's interim dropped the turn
 * (PeerTimedOut 151s) because Dot team turns ran in the renderer. Dot turns must run in main.
 */
describe('Dot team turns route to the main-process executor', () => {
  it('dispatches a Dot turn to main even while the renderer is unmounted (reloading)', async () => {
    const dispatched: string[] = []
    let rendererSends = 0
    const dot = {
      canRun: async () => true,
      dispatch: (c: TeamExecuteTurnCommand) => { dispatched.push(c.attemptId); return { accepted: true } },
      isBusy: () => dispatched.length > 0,
      cancel: () => true
    }
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => { rendererSends++; return false },
      isMemberBusy: () => false,
      mainExecutors: { dot } as never
    })
    const res = await transport.dispatchTurn(cmd)
    expect(res).toEqual({ accepted: true })
    expect(dispatched).toEqual(['att_1'])
    expect(rendererSends).toBe(0)
    expect(transport.isMemberBusy?.(DOT)).toBe(true)
  })

  it('keeps rooms with workspace tools on the renderer path ([TOOL] approvals live there)', async () => {
    let rendererSends = 0
    const dot = {
      canRun: async () => false,
      dispatch: () => { throw new Error('must not dispatch in main') },
      isBusy: () => false,
      cancel: () => false
    }
    const transport = createDesktopTransport({
      isMounted: () => true,
      send: () => { rendererSends++; return true },
      isMemberBusy: () => false,
      ackTimeoutMs: 10,
      mainExecutors: { dot } as never
    })
    await transport.dispatchTurn(cmd)
    expect(rendererSends).toBe(1)
  })
})
