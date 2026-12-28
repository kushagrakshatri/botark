import { describe, expect, it } from 'vitest'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand } from '@shared/teamEngine'
import { MainHarkTeamExecutor, type HarkTurnDriver } from './harkExecutor'

// Live round 65 (matrix-4): a send that Hark redirects into a still-running job returns our user
// message id and redirected:true; the reply carries triggeredByMessageId = that id and never uses
// our responseMessageId. The executor must watch by trigger, or the turn hangs until the no-sign cap.
describe('MainHarkTeamExecutor: redirected send', () => {
  it('watches the reply triggered by our user message when Hark redirects the send', async () => {
    const watchOpts: Array<Record<string, unknown>> = []
    const driver = {
      async createConversation() { return 'conv_1' },
      async workspacePortalSuffix() { return '' },
      async send() { return { responseMessageId: '88e61fd8', userMessageId: '1e016c34', redirected: true } },
      async watch(_a: string, _c: string, opts: Record<string, unknown> & { onUpdate: (u: unknown) => void }) {
        watchOpts.push({ ...opts })
        opts.onUpdate({ messageId: 'hark_4cecaf52', text: 'fig', done: true })
        return { outcome: 'completed' as const }
      }
    } as unknown as HarkTurnDriver
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainHarkTeamExecutor(driver, { adapterEvent: (e) => events.push(e), taskStatus: () => undefined },
      { rewatchDelayMs: 5, heartbeatIntervalMs: 60_000 })
    const cmd: TeamExecuteTurnCommand = {
      roomId: 'room_1', roomTitle: 'Smoke', taskId: 'task_1', epoch: 1, wave: 1, attemptId: 'att_1',
      member: { botId: 'bot_hark', accountId: 'acc_1', platform: 'hark', name: 'Hark', sessionId: 'conv_1' },
      prompt: 'reply with fig'
    }
    expect(exec.dispatch(cmd)).toEqual({ accepted: true })
    const end = Date.now() + 2_000
    while (!events.some((e) => e.type === 'completed') && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
    expect(watchOpts[0]).toMatchObject({ triggeredByMessageId: '1e016c34' })
    expect(watchOpts[0]?.['responseMessageId']).toBeUndefined()
    expect(events.filter((e) => e.type === 'completed')).toHaveLength(1)
  })
})

