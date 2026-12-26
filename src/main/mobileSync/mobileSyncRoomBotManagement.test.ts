import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MOBILE_ROOM_TITLE_MAX_CHARS,
  parsePairingUri,
  type MobileManageCommand,
  type MobileManageResult,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult
} from '@shared/mobileSync'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: () => '/tmp', getVersion: () => '1.0.0', getLocale: () => 'en-US' }
}))

import { validateManageCommandResult } from './mobileSyncIpc'
import { MobileSyncServer } from './mobileSyncServer'

async function pair(server: MobileSyncServer) {
  if (!server.getState().running) await server.start()
  const { port, pairUri } = server.getState()
  const base = `http://127.0.0.1:${port}`
  const token = parsePairingUri(pairUri!)!.token
  const response = await fetch(`${base}/api/mobile/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairToken: token, deviceName: 'Android Phone', deviceModel: 'Android' })
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { deviceId: string; deviceToken: string }
  return { base, ...body }
}

describe('Mobile Sync: Room & Bot Lifecycle Management Endpoints', () => {
  let server: MobileSyncServer | undefined

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  it('handles POST /rooms/:id/pin with auth, validation, explicit set, toggle, and 404', async () => {
    const rooms = new Map<string, { title: string; pinned: boolean }>([
      ['room_1', { title: 'Hearsay', pinned: false }]
    ])
    const commands: MobileManageCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onManage: async (cmd): Promise<MobileManageResult> => {
        commands.push(cmd)
        if (cmd.kind !== 'pinRoom') {
          return { ok: false, status: 400, code: 'invalid_request', message: 'unexpected' }
        }
        const room = rooms.get(cmd.roomId)
        if (!room) return { ok: false, status: 404, code: 'not_found', message: 'Room not found' }
        room.pinned = cmd.pinned !== undefined ? cmd.pinned : !room.pinned
        return { ok: true, kind: 'pinRoom', roomId: cmd.roomId, pinned: room.pinned }
      }
    })
    const { base, deviceToken } = await pair(server)

    // 401 unauthorized
    expect((await fetch(`${base}/api/mobile/v1/rooms/room_1/pin`, { method: 'POST' })).status).toBe(401)

    // 400 bad roomId & bad body
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/%E0%A4%A/pin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/room_1/pin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: 'yes' })
        })
      ).status
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/room_1/pin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: '{broken-json'
        })
      ).status
    ).toBe(400)

    // 404 missing room
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/missing_room/pin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(404)

    // Toggle without body -> pinned becomes true
    const toggleRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/pin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(toggleRes.status).toBe(200)
    expect(await toggleRes.json()).toEqual({ ok: true, roomId: 'room_1', pinned: true })

    // Explicit false
    const unpinRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/pin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: false })
    })
    expect(unpinRes.status).toBe(200)
    expect(await unpinRes.json()).toEqual({ ok: true, roomId: 'room_1', pinned: false })

    expect(commands).toEqual([
      { kind: 'pinRoom', roomId: 'missing_room' },
      { kind: 'pinRoom', roomId: 'room_1' },
      { kind: 'pinRoom', roomId: 'room_1', pinned: false }
    ])
  })

  it('handles POST /rooms/:id/rename with auth, trimming, max length, and 404', async () => {
    const rooms = new Map<string, { title: string }>([['room_1', { title: 'Team Thread' }]])
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onManage: async (cmd): Promise<MobileManageResult> => {
        if (cmd.kind !== 'renameRoom') {
          return { ok: false, status: 400, code: 'invalid_request', message: 'unexpected' }
        }
        const room = rooms.get(cmd.roomId)
        if (!room) return { ok: false, status: 404, code: 'not_found', message: 'Room not found' }
        room.title = cmd.title
        return { ok: true, kind: 'renameRoom', roomId: cmd.roomId, title: cmd.title }
      }
    })
    const { base, deviceToken } = await pair(server)

    // 401 unauthorized
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/room_1/rename`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'New Name' })
        })
      ).status
    ).toBe(401)

    // 400 empty / too long / bad ID
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/room_1/rename`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '   ' })
        })
      ).status
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/room_1/rename`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'x'.repeat(MOBILE_ROOM_TITLE_MAX_CHARS + 1) })
        })
      ).status
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/%20%20/rename`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Valid' })
        })
      ).status
    ).toBe(400)

    // 404 missing room
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/nope/rename`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'SuperAgent' })
        })
      ).status
    ).toBe(404)

    // 200 success (trimmed)
    const okRes = await fetch(`${base}/api/mobile/v1/rooms/room_1/rename`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '  SuperAgent  ' })
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, roomId: 'room_1', title: 'SuperAgent' })
    expect(rooms.get('room_1')?.title).toBe('SuperAgent')
  })

  it('handles DELETE /rooms/:id and DELETE /bots/:id with auth, validation, and 404', async () => {
    const rooms = new Set(['room_1'])
    const bots = new Set(['bot_stale'])
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onManage: async (cmd): Promise<MobileManageResult> => {
        if (cmd.kind === 'deleteRoom') {
          if (!rooms.delete(cmd.roomId)) {
            return { ok: false, status: 404, code: 'not_found', message: 'Room not found' }
          }
          return { ok: true, kind: 'deleteRoom', roomId: cmd.roomId }
        }
        if (cmd.kind === 'deleteBot') {
          if (!bots.delete(cmd.botId)) {
            return { ok: false, status: 404, code: 'not_found', message: 'Bot not found' }
          }
          return { ok: true, kind: 'deleteBot', botId: cmd.botId }
        }
        return { ok: false, status: 400, code: 'invalid_request', message: 'unexpected' }
      }
    })
    const { base, deviceToken } = await pair(server)

    // 401 unauth
    expect((await fetch(`${base}/api/mobile/v1/rooms/room_1`, { method: 'DELETE' })).status).toBe(401)
    expect((await fetch(`${base}/api/mobile/v1/bots/bot_stale`, { method: 'DELETE' })).status).toBe(401)

    // 400 bad ID
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/%E0%A4%A`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/bots/%E0%A4%A`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(400)

    // 404 missing targets
    expect(
      (
        await fetch(`${base}/api/mobile/v1/rooms/missing`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(404)
    expect(
      (
        await fetch(`${base}/api/mobile/v1/bots/missing`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
      ).status
    ).toBe(404)

    // 200 delete room & bot
    const delRoom = await fetch(`${base}/api/mobile/v1/rooms/room_1`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(delRoom.status).toBe(200)
    expect(await delRoom.json()).toEqual({ ok: true, roomId: 'room_1' })
    expect(rooms.size).toBe(0)

    const delBot = await fetch(`${base}/api/mobile/v1/bots/bot_stale`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${deviceToken}` }
    })
    expect(delBot.status).toBe(200)
    expect(await delBot.json()).toEqual({ ok: true, botId: 'bot_stale' })
    expect(bots.size).toBe(0)
  })

  it('supports omitted/blank title and optional pinned boolean on POST /rooms', async () => {
    const received: MobileRoomCreateCommand[] = []
    server = new MobileSyncServer({
      defaultPort: 0,
      hostName: 'Test',
      onCreateRoom: async (cmd): Promise<MobileRoomCreateResult> => {
        received.push(cmd)
        return { ok: true, roomId: `room_${received.length}` }
      }
    })
    const { base, deviceToken } = await pair(server)

    // Rejects non-boolean pinned
    const badPinned = await fetch(`${base}/api/mobile/v1/rooms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberIds: ['b1', 'b2'], pinned: 'true' })
    })
    expect(badPinned.status).toBe(400)

    // Accepts omitted title + pinned: true
    const pinnedRes = await fetch(`${base}/api/mobile/v1/rooms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberIds: ['b1', 'b2'], mode: 'team', pinned: true })
    })
    expect(pinnedRes.status).toBe(201)
    expect(await pinnedRes.json()).toEqual({ ok: true, roomId: 'room_1' })

    // Accepts blank title
    const blankRes = await fetch(`${base}/api/mobile/v1/rooms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '   ', memberIds: ['b1', 'b2'] })
    })
    expect(blankRes.status).toBe(201)

    expect(received[0]).toMatchObject({ memberIds: ['b1', 'b2'], mode: 'team', pinned: true })
    expect(received[0]?.title).toBeUndefined()
    expect(received[1]).toMatchObject({ title: '', memberIds: ['b1', 'b2'] })
  })

  it('validates untrusted IPC replies in validateManageCommandResult', () => {
    expect(
      validateManageCommandResult(
        { ok: true, kind: 'pinRoom', roomId: 'r1', pinned: true },
        { kind: 'pinRoom', roomId: 'r1', pinned: true }
      )
    ).toEqual({ ok: true, kind: 'pinRoom', roomId: 'r1', pinned: true })

    // Rejects mismatched roomId or kind
    expect(
      validateManageCommandResult(
        { ok: true, kind: 'pinRoom', roomId: 'r2', pinned: true },
        { kind: 'pinRoom', roomId: 'r1' }
      )
    ).toBeNull()
    expect(
      validateManageCommandResult(
        { ok: true, kind: 'deleteBot', botId: 'b1' },
        { kind: 'deleteRoom', roomId: 'b1' }
      )
    ).toBeNull()
    expect(
      validateManageCommandResult(
        { ok: true, kind: 'renameRoom', roomId: 'r1', title: '   ' },
        { kind: 'renameRoom', roomId: 'r1', title: 'Hello' }
      )
    ).toBeNull()
    expect(
      validateManageCommandResult(
        { ok: false, status: 404, code: 'not_found', message: 'missing' },
        { kind: 'deleteBot', botId: 'b1' }
      )
    ).toEqual({ ok: false, status: 404, code: 'not_found', message: 'missing' })
  })
})
