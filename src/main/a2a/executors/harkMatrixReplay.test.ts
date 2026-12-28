import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand } from '@shared/teamEngine'
import { MainHarkTeamExecutor, type HarkTurnDriver, type HarkTurnUpdate, type HarkWatchResult } from './harkExecutor'

/**
 * Agent x action matrix replays (Dec 28, 2026). Each fixture is a live scratch-room capture of
 * hark-watch-trace.jsonl, reduced to structure by work/matrix/trace2fixture.py: per attempt the send
 * receipt, then per watch the ordered updates (message id, done, text length, tool statuses) and the
 * watch result. Replayed through MainHarkTeamExecutor, every attempt must end the way it did live:
 * one completion with the same final message, or (cancelled) none, and the account free afterwards.
 */
interface FixtureUpdate {
  messageId: string
  done: boolean
  textLen: number
  tools?: string[]
  media?: Array<{ kind: 'image' | 'file'; mimeType?: string }>
}
interface FixtureWatch { updates: FixtureUpdate[]; result: { outcome: HarkWatchResult['outcome']; final: string | null } | null }
interface FixtureAttempt {
  attemptId: string
  send: { responseMessageId: string | null; redirected: boolean; userMessageId?: string }
  watches: FixtureWatch[]
  expect: { outcome: string; final: string | null }
}
interface Fixture { case: string; attempts: FixtureAttempt[] }

const dir = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'hark-matrix')
const fixtures: Fixture[] = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Fixture)

const toUpdate = (u: FixtureUpdate): HarkTurnUpdate => ({
  messageId: u.messageId,
  text: 'x'.repeat(u.textLen),
  done: u.done,
  ...(u.tools ? { tools: u.tools.map((status, i) => ({ id: `t${i}`, name: 'tool', status: status as 'running' | 'completed' })) } : {}),
  ...(u.media ? { media: u.media.map((m, i) => ({ kind: m.kind, path: `replay/${i}`, name: `replay${i}`, ...(m.mimeType ? { mimeType: m.mimeType } : {}) })) } : {})
})

function replayDriver(attempt: FixtureAttempt, watchOpts: Array<Record<string, unknown>>): HarkTurnDriver {
  let i = 0
  return {
    async createConversation() { return 'conv_replay' },
    async workspacePortalSuffix() { return '' },
    async send() {
      return {
        ...(attempt.send.responseMessageId ? { responseMessageId: attempt.send.responseMessageId } : {}),
        ...(attempt.send.userMessageId ? { userMessageId: attempt.send.userMessageId } : {}),
        ...(attempt.send.redirected ? { redirected: true } : {})
      }
    },
    async watch(_a, _c, opts) {
      watchOpts.push({ ...opts })
      const w = attempt.watches[i++]
      if (!w || !w.result || w.result.outcome === 'cancelled') {
        for (const u of w?.updates ?? []) opts.onUpdate(toUpdate(u))
        await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
        return { outcome: 'cancelled' }
      }
      for (const u of w.updates) opts.onUpdate(toUpdate(u))
      const finalId = w.result.final
      const last = finalId ? [...w.updates].reverse().find((u) => u.messageId === finalId) : undefined
      return {
        outcome: w.result.outcome,
        ...(finalId ? { final: toUpdate({ messageId: finalId, done: true, textLen: last?.textLen ?? 0, ...(last?.media ? { media: last.media } : {}) }) } : {})
      }
    }
  }
}

const until = async (pred: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
}

describe('Hark matrix replays (live captures)', () => {
  it('has the captured cases', () => {
    expect(fixtures.map((f) => f.case)).toEqual(expect.arrayContaining([
      'hark_plain_r54', 'hark_multibubble_r55', 'hark_browser_r56', 'hark_image_r57', 'hark_file_r58',
      'hark_subagents_r59', 'hark_longtool_r60', 'hark_cmdr_r61', 'hark_cancel_fixed_r66'
    ]))
  })

  for (const fx of fixtures) {
    for (const attempt of fx.attempts) {
      it(`${fx.case} ${attempt.attemptId.slice(-6)} ends ${attempt.expect.outcome}`, async () => {
        const events: TeamAdapterCallbackEvent[] = []
        const watchOpts: Array<Record<string, unknown>> = []
        const exec = new MainHarkTeamExecutor(replayDriver(attempt, watchOpts), {
          adapterEvent: (e) => events.push(e), taskStatus: () => undefined
        }, { rewatchDelayMs: 5, heartbeatIntervalMs: 60_000 })
        const cmd: TeamExecuteTurnCommand = {
          roomId: 'room_replay', roomTitle: 'Replay', taskId: 'task_r', epoch: 1, wave: 1, attemptId: attempt.attemptId,
          member: { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', sessionId: 'conv_replay' },
          prompt: fx.case
        }
        expect(exec.dispatch(cmd)).toEqual({ accepted: true })
        if (attempt.send.redirected && attempt.send.userMessageId) {
          await until(() => watchOpts.length > 0)
          expect(watchOpts[0]).toMatchObject({ triggeredByMessageId: attempt.send.userMessageId })
        }
        if (attempt.expect.outcome === 'completed') {
          await until(() => events.some((e) => e.type === 'completed'))
          await new Promise((r) => setTimeout(r, 30))
          const completed = events.filter((e) => e.type === 'completed')
          expect(completed).toHaveLength(1)
          expect(completed[0]).toMatchObject({ messageId: attempt.expect.final })
          expect(events.some((e) => e.type === 'failed')).toBe(false)
        } else {
          await until(() => watchOpts.length > 0)
          await new Promise((r) => setTimeout(r, 20))
          expect(exec.cancel({ attemptId: attempt.attemptId })).toBe(true)
          await new Promise((r) => setTimeout(r, 20))
          expect(events.filter((e) => e.type === 'completed')).toHaveLength(0)
        }
        await until(() => exec.activeCount === 0)
        expect(exec.isBusy(cmd.member)).toBe(false)
      })
    }
  }
})

