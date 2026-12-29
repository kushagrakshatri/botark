import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parsePairingUri } from '@shared/mobileSync'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../team/conductor'
import { TeamEngine } from '../team/engine'
import { MemoryEventLog } from '../team/eventLog'
import { dispatchMobileCommand, handleMobileSendRoomMessage } from './mobileSyncIpc'
import { MobileSyncServer } from './mobileSyncServer'

const ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
]

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-msync-teamv3-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function flushAsync(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('MobileSyncServer + IPC Team v3 HTTP routes & dispatch', () => {
  it('returns 401 for unauthenticated requests to retry, skip, and approval routes', async () => {
    const dir = makeTempDir()
    const srv = new MobileSyncServer({
      storePath: join(dir, 'devices.json'),
      defaultPort: 0,
      hostName: 'Test-Mac'
    })

    try {
      const started = await srv.start()
      const base = `http://127.0.0.1:${started.port}`

      const retryRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/peers/grok/retry`, {
        method: 'POST'
      })
      expect(retryRes.status).toBe(401)

      const skipRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/peers/grok/skip`, {
        method: 'POST'
      })
      expect(skipRes.status).toBe(401)

      const approvalRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvalId: 'appr_1', approved: true })
      })
      expect(approvalRes.status).toBe(401)
    } finally {
      await srv.stop()
    }
  })

  it('dispatches retry_peer, skip_peer, approve, deny, and routingMode into TeamEngine with expected state transitions', async () => {
    const dir = makeTempDir()
    const dispatched: TeamExecuteTurnCommand[] = []
    const conductor = new MockConductor([
      // Initial goal
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Check deployment' }, flag: 'Start' },
      // After skip_peer
      { action: 'ask_user', to: [], asks: {}, flag: 'Grok skipped' },
      // After approve
      { action: 'dispatch', to: ['hark'], asks: { hark: 'Run approved step' }, flag: 'Approved' },
      // After routingMode: continue
      { action: 'dispatch', to: ['hark'], asks: { hark: 'Continue checking' }, flag: 'Continue' },
      // After routingMode: team
      { action: 'dispatch', to: ['grok', 'hark'], asks: { grok: 'Team A', hark: 'Team B' }, flag: 'Team' },
      // After routingMode: new_goal
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Start fresh goal' }, flag: 'New goal' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: { reapIntervalMs: 0 }
    })
    const handleIntentSpy = vi.spyOn(engine, 'handleIntent')
    await engine.syncRoster('room_v3', ROSTER)

    const srv = new MobileSyncServer({
      storePath: join(dir, 'devices.json'),
      defaultPort: 0,
      hostName: 'Test-Mac',
      getTeamRoomState: (roomId) => engine.getState(roomId),
      onCommand: (cmd) => {
        dispatchMobileCommand(cmd, engine, () => {
          throw new Error(`Unexpected renderer forward for ${cmd.kind}`)
        })
      },
      onSendRoomMessage: (cmd) =>
        handleMobileSendRoomMessage(cmd, engine, async () => {
          throw new Error('Unexpected renderer forward for team room send')
        })
    })

    try {
      const started = await srv.start()
      const parsed = parsePairingUri(started.pairUri!)!
      const base = `http://127.0.0.1:${started.port}`

      const pairRes = await fetch(`${base}/api/mobile/v1/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: parsed.token, deviceName: 'Pixel' })
      })
      const { deviceToken } = (await pairRes.json()) as { deviceToken: string }
      const authHeaders = {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/json'
      }

      // 1. Start initial task and fail Grok so retry/skip can operate on it
      await engine.handleIntent({ type: 'user_message', roomId: 'room_v3', text: 'Initial goal' })
      expect(dispatched).toHaveLength(1)
      const firstCmd = dispatched[0]!
      await engine.handleAdapterEvent({
        type: 'failed',
        roomId: 'room_v3',
        taskId: firstCmd.taskId,
        epoch: firstCmd.epoch,
        attemptId: firstCmd.attemptId,
        botId: 'grok',
        botName: 'Grok',
        error: 'Timed out',
        reason: 'no_output'
      })
      expect(engine.getState('room_v3')?.items[0]?.status).toBe('no_output')

      // 2. Retry peer via authenticated HTTP route
      const retryRes = await fetch(`${base}/api/mobile/v1/rooms/room_v3/peers/grok/retry`, {
        method: 'POST',
        headers: authHeaders
      })
      expect(retryRes.status).toBe(200)
      await flushAsync()
      expect(handleIntentSpy).toHaveBeenCalledWith({
        type: 'retry_peer',
        roomId: 'room_v3',
        botId: 'grok'
      })
      expect(dispatched.length).toBe(2)
      expect(engine.getState('room_v3')?.items.at(-1)?.status).toBe('running')

      // Fail second attempt so we can skip peer cleanly
      const secondCmd = dispatched[1]!
      await engine.handleAdapterEvent({
        type: 'failed',
        roomId: 'room_v3',
        taskId: secondCmd.taskId,
        epoch: secondCmd.epoch,
        attemptId: secondCmd.attemptId,
        botId: 'grok',
        botName: 'Grok',
        error: 'Still failing',
        reason: 'error'
      })

      // 3. Skip peer via authenticated HTTP route
      const skipRes = await fetch(`${base}/api/mobile/v1/rooms/room_v3/peers/grok/skip`, {
        method: 'POST',
        headers: authHeaders
      })
      expect(skipRes.status).toBe(200)
      await flushAsync()
      expect(handleIntentSpy).toHaveBeenCalledWith({
        type: 'skip_peer',
        roomId: 'room_v3',
        botId: 'grok'
      })
      expect(engine.getState('room_v3')?.items.some((i) => i.ownerBotId === 'grok' && i.status === 'skipped')).toBe(true)

      // 4. Approval validation (400 on invalid payload)
      const badApproval = await fetch(`${base}/api/mobile/v1/rooms/room_v3/approval`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ approvalId: '', approved: 'yes' })
      })
      expect(badApproval.status).toBe(400)

      // 5. Approve scoped approval via authenticated HTTP route
      await engine.requestApproval('room_v3', {
        approvalId: 'appr_ok',
        ownerBotId: 'hark',
        summary: 'Apply config?',
        actionLabel: 'Apply',
        options: ['Safe', 'Fast']
      })
      expect(engine.getState('room_v3')?.pendingApproval?.id).toBe('appr_ok')

      const approveRes = await fetch(`${base}/api/mobile/v1/rooms/room_v3/approval`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ approvalId: 'appr_ok', approved: true, option: 'Safe', note: 'LGTM' })
      })
      expect(approveRes.status).toBe(200)
      await flushAsync()
      expect(handleIntentSpy).toHaveBeenCalledWith({
        type: 'approve',
        roomId: 'room_v3',
        approvalId: 'appr_ok',
        option: 'Safe',
        note: 'LGTM'
      })
      expect(engine.getState('room_v3')?.pendingApproval).toBeUndefined()

      // 6. Deny scoped approval via authenticated HTTP route
      await engine.requestApproval('room_v3', {
        approvalId: 'appr_no',
        ownerBotId: 'hark',
        summary: 'Delete prod DB?'
      })
      expect(engine.getState('room_v3')?.pendingApproval?.id).toBe('appr_no')

      const denyRes = await fetch(`${base}/api/mobile/v1/rooms/room_v3/approval`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ approvalId: 'appr_no', approved: false, note: 'No way' })
      })
      expect(denyRes.status).toBe(200)
      await flushAsync()
      expect(handleIntentSpy).toHaveBeenCalledWith({
        type: 'deny',
        roomId: 'room_v3',
        approvalId: 'appr_no',
        note: 'No way'
      })
      expect(engine.getState('room_v3')?.pendingApproval).toBeUndefined()

      // 7. Send messages with routingMode: continue, team, new_goal (and verify invalid routingMode is omitted)
      const prevTaskId = engine.getState('room_v3')?.taskId
      for (const [idx, mode] of (['continue', 'team', 'new_goal'] as const).entries()) {
        const res = await fetch(`${base}/api/mobile/v1/rooms/room_v3/send`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            text: `Message for ${mode}`,
            clientMessageId: `mob_mode_${idx}`,
            routingMode: mode
          })
        })
        expect(res.status).toBe(200)
        await flushAsync()
        expect(handleIntentSpy).toHaveBeenCalledWith({
          type: 'user_message',
          roomId: 'room_v3',
          messageId: `mob_mode_${idx}`,
          author: 'User',
          text: `Message for ${mode}`,
          routingMode: mode
        })
      }
      // new_goal starts a fresh task with updated brief and taskId
      const afterNewGoal = engine.getState('room_v3')!
      expect(afterNewGoal.taskId).not.toBe(prevTaskId)
      expect(afterNewGoal.brief).toBe('Message for new_goal')

      // Invalid routingMode is ignored/omitted safely
      const invalidModeRes = await fetch(`${base}/api/mobile/v1/rooms/room_v3/send`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: 'Normal follow-up',
          clientMessageId: 'mob_mode_invalid',
          routingMode: 'drop_tables'
        })
      })
      expect(invalidModeRes.status).toBe(200)
      await flushAsync()
      expect(handleIntentSpy).toHaveBeenCalledWith({
        type: 'user_message',
        roomId: 'room_v3',
        messageId: 'mob_mode_invalid',
        author: 'User',
        text: 'Normal follow-up'
      })
    } finally {
      await srv.stop()
      engine.dispose()
    }
  })
})
