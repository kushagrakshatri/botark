import { performance } from 'node:perf_hooks'
import { randomBytes } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { PeerSyncStateView } from '@shared/peerSync'
import { certUsable, signBotCert, verifyBotCert, type BotCert } from '@main/peersync/bot-cert'
import { PeerFiles } from '@main/peersync/files'
import { PeerSyncIdentity, type IdentitySecretBox } from '@main/peersync/identity'
import { assertEd25519PublicKey, bytesToBase64Url, ed25519PublicKeyFromSeed } from '@main/peersync/keys'
import { OUTBOX_PER_PEER } from '@main/peersync/limits'
import { PeerStore } from '@main/peersync/peer-store'
import { signRoomMessage } from '@main/peersync/room'
import { RoomHub } from '@main/peersync/room-hub'
import { PeerSyncService } from '@main/peersync/service'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')
const ROOM_COUNT = 16
const MESSAGES_PER_ROOM = 2_000
const BODY = 'PeerSync steady-state transcript entry with **markdown**, `code()`, and enough text to model a real chat turn. '

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function memoryBox(): IdentitySecretBox {
  return {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
}

interface Fixture {
  dir: string
  service: PeerSyncService
  hub: RoomHub
  files: PeerFiles
  roomIds: string[]
  peers: PeerSyncIdentity[]
  lastState: () => PeerSyncStateView | null
}

let fixture: Fixture
let outboxSeedDir: string
const scratchDirs: string[] = []

function seedFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-bench-rooms-'))
  scratchDirs.push(dir)
  const identity = PeerSyncIdentity.open(dir, memoryBox())
  const store = new PeerStore(dir)
  const peers = Array.from({ length: ROOM_COUNT }, (_, index) => {
    const peer = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_000 + index })
    store.addPeer({
      staticPublicKey: peer.publicKey(),
      signingPublicKey: peer.signingPublicKey(),
      label: `Peer ${index}`,
      endpoints: [`192.168.1.${10 + index}:8765`],
      now: 1_700_000_000_000 + index
    })
    return peer
  })
  let lastState: PeerSyncStateView | null = null
  const service = new PeerSyncService({
    directory: dir,
    identity,
    store,
    flushDelayMs: 50,
    completeIsolated: async () => 'bench bot reply',
    onState: (state) => {
      lastState = state
    }
  })
  const internals = service as unknown as { rooms: RoomHub; files: PeerFiles }
  for (const peer of peers) {
    internals.files.setRemoteAccepted(peer.peerId, true)
    internals.files.setCaps(peer.peerId, ['room.v1', 'bot.v1', 'relay.v1'])
    for (let m = 0; m < 200; m++) {
      internals.files.appendTranscript(peer.peerId, {
        id: `dm_${peer.peerId.slice(0, 8)}_${m}`,
        from: m % 2 === 0 ? identity.peerId : peer.peerId,
        body: `DM ${m}: ${BODY}`,
        at: 1_700_000_000_000 + m,
        direction: m % 2 === 0 ? 'out' : 'in'
      })
    }
  }
  const roomIds: string[] = []
  for (let r = 0; r < ROOM_COUNT; r++) {
    const { roomId } = service.createRoom(`Group Room ${String(r).padStart(2, '0')}`)
    roomIds.push(roomId)
    service.addRoomMember(roomId, peers[r]!.peerId)
    service.addRoomMember(roomId, peers[(r + 1) % ROOM_COUNT]!.peerId)
  }
  for (let m = 0; m < MESSAGES_PER_ROOM; m++) {
    for (let r = 0; r < ROOM_COUNT; r++) {
      internals.rooms.send(roomIds[r]!, `Message ${m} in room ${r}: ${BODY}`)
    }
  }
  internals.rooms.flush()
  internals.files.flush()
  lastState = service.getState()
  return { dir, service, hub: internals.rooms, files: internals.files, roomIds, peers, lastState: () => lastState }
}

let outboxPeerIds: string[] = []

function seedOutboxDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-bench-outbox-seed-'))
  scratchDirs.push(dir)
  const files = new PeerFiles(dir)
  outboxPeerIds = fixture.peers.map((peer) => peer.peerId)
  for (let p = 0; p < ROOM_COUNT; p++) {
    const peer = fixture.peers[p]!
    // 20 DMs + 12 room messages fill the 32-frame non-roster quota; rosters have their own quota.
    for (let i = 0; i < 20; i++) {
      files.enqueue({
        id: `dm_${p}_${i}`,
        peerId: peer.peerId,
        body: `hello ${i} ${BODY}`,
        createdAt: 1_700_000_000_000 + i
      }, OUTBOX_PER_PEER)
    }
    for (let i = 0; i < 12; i++) {
      const bot = i % 3 === 0
      files.enqueue({
        id: `room_${p}_${i}`,
        peerId: peer.peerId,
        body: JSON.stringify({
          v: 1,
          type: 'room.msg',
          id: `room_${p}_${i}`,
          roomId: `roomid_${p % 4}`,
          epoch: 2,
          lamport: i + 1,
          from: peer.peerId,
          body: BODY,
          sig: 'sig',
          ...(bot ? { certId: `cert_${i}`, hop: 1 } : {})
        }),
        createdAt: 1_700_000_000_000 + 100 + i,
        channel: 'room'
      }, OUTBOX_PER_PEER)
    }
    for (let i = 0; i < 16; i++) {
      files.enqueue({
        id: `roster_${p}_${i}`,
        peerId: peer.peerId,
        body: JSON.stringify({
          v: 1,
          type: 'room.roster',
          id: `roster_${p}_${i}`,
          roomId: `roomid_${p % 4}`,
          title: 'Room',
          epoch: i + 1,
          prevHash: 'prev',
          members: [],
          bots: [],
          sig: 'sig'
        }),
        createdAt: 1_700_000_000_000 + 200 + i,
        channel: 'room-roster'
      })
    }
  }
  return dir
}

beforeAll(() => {
  fixture = seedFixture()
  outboxSeedDir = seedOutboxDir()
}, 120_000)

afterAll(async () => {
  if (fixture) await fixture.service.stop().catch(() => undefined)
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('bench: publishes PeerSyncStateView over 80 steady-state appends across 16 rooms x 2,000 messages', () => {
  let errors = 0
  let bytes = 0
  const appends = 80
  const start = performance.now()
  for (let i = 0; i < appends; i++) {
    try {
      fixture.service.sendRoom(fixture.roomIds[i % ROOM_COUNT]!, `Steady append ${i}: ${BODY}`)
      bytes += JSON.stringify(fixture.lastState()).length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  const stateBytes = JSON.stringify(fixture.lastState()).length
  expect(errors).toBe(0)
  expect(bytes).toBeGreaterThan(0)
  record('peersync_publish_16rooms_2000msg_80appends_ms', elapsed, appends, errors, { appends, bytes })
  record('peersync_state_view_bytes', stateBytes, 1, errors)
})

it('bench: reads and serializes PeerSyncStateView 100 times with 16 rooms x 2,000 messages unchanged', () => {
  let errors = 0
  let bytes = 0
  const reads = 100
  const start = performance.now()
  for (let i = 0; i < reads; i++) {
    try {
      bytes += JSON.stringify(fixture.service.getState()).length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  record('peersync_getstate_16rooms_2000msg_100reads_ms', elapsed, reads, errors, { reads, bytes })
})

it('bench: builds PeerSyncStateView in main process over 100 single-room appends (no IPC serialization)', () => {
  let errors = 0
  let rooms = 0
  const appends = 100
  const start = performance.now()
  for (let i = 0; i < appends; i++) {
    try {
      fixture.hub.send(fixture.roomIds[i % ROOM_COUNT]!, `CPU append ${i}: ${BODY}`)
      rooms += fixture.service.getState().rooms.length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(rooms).toBe(appends * ROOM_COUNT)
  record('peersync_view_build_16rooms_2000msg_100appends_ms', elapsed, appends, errors, { appends })
})

it('bench: runs single-room bot attach/dispatch/approve/recall/revoke cycles with 16 rooms x 2,000 messages', async () => {
  const roomId = fixture.roomIds[0]!
  let errors = 0
  let lookupMs = 0
  const cycles = 24
  const start = performance.now()
  for (let i = 0; i < cycles; i++) {
    try {
      const lookupStart = performance.now()
      const { certId } = fixture.service.attachBot(roomId, `Helper ${i}`, 'gemini-bench', 'gemini')
      await fixture.service.dispatchBot(roomId, certId)
      lookupMs += performance.now() - lookupStart
      const approval = fixture.service.getState().botApprovals.at(-1)!
      fixture.service.approveBot(approval)
      fixture.service.sendRoom(roomId, `Follow-up human turn ${i}`)
      fixture.service.recallBot(roomId, certId)
      fixture.service.revokeBotCert(roomId, certId)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  record('peersync_single_room_bot_ops_24cycles_ms', elapsed, cycles, errors, { cycles })
  record('peersync_single_room_attach_dispatch_24cycles_ms', lookupMs, cycles, errors, { cycles })
})

it('bench: validates 512 fresh Ed25519 public keys (cold decompression + torsion check)', () => {
  const keys = Array.from({ length: 512 }, () => ed25519PublicKeyFromSeed(new Uint8Array(randomBytes(32))))
  let errors = 0
  const start = performance.now()
  for (const key of keys) {
    try {
      assertEd25519PublicKey(key)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  record('peersync_ed25519_validate_512keys_cold_ms', elapsed, keys.length, errors, { keys: keys.length })
})

it('bench: verifies bot certificate usability and owner signature 2,000 times across 16 room bots', () => {
  const owner = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_000 })
  const ownerSignPub = bytesToBase64Url(owner.signingPublicKey())
  const now = 1_700_000_000_000
  const certs = Array.from({ length: 16 }, (_, index) => {
    const cert: BotCert = {
      certId: `cert_bench_${String(index).padStart(4, '0')}`,
      roomId: `room_bench_${String(index).padStart(4, '0')}`,
      ownerPeerId: owner.peerId,
      botPubKey: bytesToBase64Url(ed25519PublicKeyFromSeed(new Uint8Array(randomBytes(32)))),
      displayName: `Bot ${index}`,
      label: `Bot ${index}`,
      iat: now - 1_000,
      exp: now + 86_400_000
    }
    return { cert, sig: signBotCert(owner.signingKeyObject(), cert) }
  })
  let ok = 0
  let errors = 0
  const checks = 2_000
  const start = performance.now()
  for (let i = 0; i < checks; i++) {
    const entry = certs[i % certs.length]!
    if (certUsable(entry.cert, now) && verifyBotCert(ownerSignPub, entry.cert, entry.sig)) ok++
    else errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(ok).toBe(checks)
  record('peersync_bot_cert_verify_2000checks_ms', elapsed, checks, errors, { checks })
})

it('bench: ingests 80 signed room.msg frames on one room with 16 rooms x 2,000 messages', () => {
  const roomId = fixture.roomIds[1]!
  const peer = fixture.peers[1]!
  const room = fixture.service.getState().rooms.find((item) => item.roomId === roomId)!
  const startLamport = MESSAGES_PER_ROOM + 500
  const frames = Array.from({ length: 80 }, (_, i) => {
    const msg = {
      roomId,
      epoch: room.epoch,
      lamport: startLamport + i,
      from: peer.peerId,
      id: `inbound_bench_${i}`,
      body: `Inbound ${i}: ${BODY}`
    }
    return { v: 1 as const, type: 'room.msg' as const, ...msg, sig: signRoomMessage(peer.signingKeyObject(), msg) }
  })
  let errors = 0
  let bytes = 0
  const start = performance.now()
  for (const frame of frames) {
    try {
      const outcome = fixture.hub.ingest(peer.peerId, frame)
      if (outcome.disposition !== 'applied') errors++
      bytes += JSON.stringify(fixture.service.getState()).length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  record('peersync_single_room_ingest_80frames_ms', elapsed, frames.length, errors, { frames: frames.length, bytes })
})

it('bench: flushes dirty 2,000-message rooms and bounded seen-id sets across 40 debounced batches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-bench-flush-'))
  scratchDirs.push(dir)
  cpSync(join(fixture.dir, 'rooms'), join(dir, 'rooms'), { recursive: true })
  const identity = PeerSyncIdentity.open(fixture.dir, memoryBox())
  const store = new PeerStore(dir)
  const files = new PeerFiles(dir, { flushDelayMs: 60 })
  const hub = new RoomHub(dir, {
    selfId: identity.peerId,
    signPub: bytesToBase64Url(identity.signingPublicKey()),
    signingKey: () => identity.signingKeyObject(),
    now: () => 1_700_000_000_000,
    pinnedSignPub: () => null,
    isRevoked: () => false,
    isDeliverable: () => false,
    supportsRooms: () => true,
    supportsBots: () => true,
    lookupCert: () => null,
    listCerts: () => [],
    saveCert: () => undefined,
    label: () => null,
    enqueue: () => undefined
  }, { flushDelayMs: 60 })
  void store
  void files
  const roomIds = hub.snapshot().rooms.map((room) => room.roomId)
  let errors = 0
  const batches = 40
  const start = performance.now()
  for (let b = 0; b < batches; b++) {
    try {
      for (let r = 0; r < 4; r++) {
        hub.send(roomIds[(b * 4 + r) % ROOM_COUNT]!, `Flush batch ${b} room ${r}: ${BODY}`)
      }
      hub.flush()
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  hub.flush()
  files.flush()
  expect(errors).toBe(0)
  expect(roomIds).toHaveLength(ROOM_COUNT)
  record('peersync_room_flush_16rooms_2000msg_40batches_ms', elapsed, batches * 4, errors, { batches })
})

it('bench: drains outbox across 16 paired peers x 48 queued DM/room/roster frames with relay pacing', () => {
  const peers = outboxPeerIds
  let errors = 0
  let drained = 0
  const runs = 3
  const start = performance.now()
  for (let run = 0; run < runs; run++) {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-bench-outbox-run-'))
    scratchDirs.push(dir)
    cpSync(join(outboxSeedDir, 'outbox.json'), join(dir, 'outbox.json'))
    const files = new PeerFiles(dir)
    let progress = true
    while (progress) {
      progress = false
      for (const peerId of peers) {
        if (files.hasInflight(peerId)) continue
        const next = files.nextOutbox(peerId)
        if (!next) continue
        progress = true
        drained++
        files.markInflight(peerId, next.id)
        if (drained % 7 === 0 && files.listOutbox().length > peers.length) {
          files.deferInflight(peerId, next.id)
        } else {
          files.acknowledge(peerId, next.id)
        }
      }
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(drained).toBeGreaterThan(0)
  record('peersync_outbox_relay_16peers_3drains_ms', elapsed, drained, errors, { runs, drained })
})

it('bench: polls hasInflight and nextOutbox 1,000 times across 16 peers with mixed inflight/deferred lanes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-bench-outbox-poll-'))
  scratchDirs.push(dir)
  cpSync(join(outboxSeedDir, 'outbox.json'), join(dir, 'outbox.json'))
  const files = new PeerFiles(dir)
  const peers = outboxPeerIds
  for (const peerId of peers) {
    const first = files.nextOutbox(peerId)
    if (first) {
      files.markInflight(peerId, first.id)
      files.deferInflight(peerId, first.id)
    }
  }
  let picked = 0
  let errors = 0
  const polls = 1_000
  const start = performance.now()
  for (let i = 0; i < polls; i++) {
    const peerId = peers[i % peers.length]!
    if (files.hasInflight(peerId)) continue
    const item = files.nextOutbox(peerId)
    if (item) picked++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(picked).toBeGreaterThan(0)
  record('peersync_outbox_next_16peers_1000polls_ms', elapsed, polls, errors, { polls, picked })
})
