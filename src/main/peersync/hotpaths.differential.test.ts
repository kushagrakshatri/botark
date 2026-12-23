import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerRoomMessageView, PeerRoomView, PeerSyncStateView } from '@shared/peerSync'
import { signBotCert, type BotCert } from './bot-cert'
import { MAX_REMOTE_CERTS_PER_OWNER } from './bot-cert-store'
import { MAX_REVOKED_CERT_IDS, type PeerFrame } from './envelope'
import { PeerFiles, type OutboxItem } from './files'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { assertEd25519PublicKey, bytesToBase64Url, ed25519KeyObjectFromSeed, ed25519PublicKeyFromSeed } from './keys'
import { ROSTER_OUTBOX_PER_PEER } from './limits'
import { OutboundApprovalGate } from './outbound-approval'
import { PeerStore } from './peer-store'
import {
  adminOf,
  compareRoomOrder,
  hashRoster,
  signRoomMessage,
  signRoster,
  signBotRoomMessage,
  type RoomRoster
} from './room'
import { RoomHub, type RoomIo } from './room-hub'
import { VIEW_MAX, RoomStore, type StoredRoom } from './room-store'
import { PeerSyncService } from './service'

const NOW = 1_700_000_000_000
const scratch: Array<() => void | Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of scratch.splice(0).reverse()) await cleanup()
})

function trackDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function memoryBox(): IdentitySecretBox {
  return {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([9]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
}

function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

// ---------------------------------------------------------------------------
// origin/main reference: RoomHub.snapshot() (full sort + fresh view objects)
// ---------------------------------------------------------------------------
function referenceRoomSnapshot(
  rooms: readonly StoredRoom[],
  io: Pick<RoomIo, 'selfId' | 'isRevoked' | 'label' | 'isDeliverable' | 'supportsRooms'>
): { rooms: PeerRoomView[]; transcripts: Record<string, PeerRoomMessageView[]> } {
  const canDeliver = (peerId: string) => peerId !== io.selfId && !io.isRevoked(peerId) && io.isDeliverable(peerId) && io.supportsRooms(peerId)
  const views: PeerRoomView[] = []
  const transcripts: Record<string, PeerRoomMessageView[]> = {}
  for (const room of rooms) {
    const current = room.epochs[room.epochs.length - 1]!
    const self = current.roster.members.find((member) => member.peerId === io.selfId)
    const admin = adminOf(current.roster)
    views.push({
      roomId: room.roomId,
      title: current.roster.title,
      epoch: current.epoch,
      joinedEpoch: room.joinedEpoch,
      role: self?.role ?? 'member',
      muted: room.muted,
      archived: room.archived,
      left: room.left || !self,
      adminRevoked: io.isRevoked(admin.peerId),
      conflict: room.conflict ? { epoch: room.conflict.epoch } : null,
      members: current.roster.members.map((member) => ({
        peerId: member.peerId,
        role: member.role,
        joinedEpoch: member.joinedEpoch,
        label: io.label(member.peerId),
        linked: member.peerId === io.selfId || canDeliver(member.peerId)
      })),
      bots: current.roster.bots.map((bot) => ({
        botRef: bot.botRef,
        ownerPeerId: bot.ownerPeerId,
        displayName: bot.displayName,
        certId: bot.certId
      }))
    })
    const ordered = [...room.messages].sort(compareRoomOrder).slice(-VIEW_MAX)
    transcripts[room.roomId] = ordered.map((message) => ({
      id: message.id,
      roomId: message.roomId,
      epoch: message.epoch,
      lamport: message.lamport,
      from: message.from,
      body: message.body,
      at: message.at,
      direction: message.direction,
      ...(message.certId ? { certId: message.certId } : {}),
      ...(message.botName ? { botName: message.botName } : {})
    }))
  }
  views.sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0))
  return { rooms: views, transcripts }
}

// ---------------------------------------------------------------------------
// origin/main reference: affine Edwards25519 validation with modular inverses
// ---------------------------------------------------------------------------
const P = 2n ** 255n - 19n
const refField = (v: bigint): bigint => {
  const r = v % P
  return r >= 0n ? r : r + P
}
function refModPow(base: bigint, exp: bigint): bigint {
  let result = 1n
  let factor = refField(base)
  let remaining = exp
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) result = refField(result * factor)
    remaining >>= 1n
    factor = refField(factor * factor)
  }
  return result
}
const refInv = (v: bigint): bigint => {
  const r = refField(v)
  if (r === 0n) throw new Error('Ed25519 public key is not on the curve')
  return refModPow(r, P - 2n)
}
const REF_D = refField(-121665n * refInv(121666n))
const REF_SQRT_M1 = refModPow(2n, (P - 1n) / 4n)
const REF_X_EXP = (P - 5n) / 8n

function referenceEd25519Error(publicKey: Uint8Array): string | null {
  try {
    if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) return 'Ed25519 public key must be 32 bytes'
    const signBit = (publicKey[31]! & 0x80) !== 0
    let y = 0n
    for (let i = 0; i < 32; i += 1) {
      const byte = i === 31 ? publicKey[31]! & 0x7f : publicKey[i]!
      y |= BigInt(byte) << BigInt(8 * i)
    }
    if (y >= P) return 'Ed25519 public key is non-canonical'
    const y2 = refField(y * y)
    const u = refField(y2 - 1n)
    const v = refField(REF_D * y2 + 1n)
    if (v === 0n) return 'Ed25519 public key is not on the curve'
    const v3 = refField(refField(v * v) * v)
    const v7 = refField(refField(v3 * v3) * v)
    let x = refField(refField(u * v3) * refModPow(refField(u * v7), REF_X_EXP))
    const vx2 = refField(v * refField(x * x))
    if (vx2 === refField(-u)) {
      x = refField(x * REF_SQRT_M1)
      if (refField(v * refField(x * x)) !== u) return 'Ed25519 public key is not on the curve'
    } else if (vx2 !== u) {
      return 'Ed25519 public key is not on the curve'
    }
    if (x === 0n && signBit) return 'Ed25519 public key is non-canonical'
    if (signBit !== ((x & 1n) === 1n)) x = refField(-x)
    let px = x
    let py = y
    for (let step = 0; step < 3; step += 1) {
      const x2 = refField(px * px)
      const yy2 = refField(py * py)
      const dxy = refField(REF_D * refField(x2 * yy2))
      const nx = refField(refField(2n * px * py) * refInv(refField(1n + dxy)))
      const ny = refField(refField(yy2 + x2) * refInv(refField(1n - dxy)))
      px = nx
      py = ny
    }
    if (px === 0n && py === 1n) return 'Ed25519 public key is a small-order point'
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function optimizedEd25519Error(publicKey: Uint8Array): string | null {
  try {
    assertEd25519PublicKey(publicKey)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

describe('Ed25519 validation differential vs origin/main', () => {
  it('matches affine reference across valid keys, negations, torsion, non-canonical, off-curve, and >512-key churn', () => {
    const cases: Uint8Array[] = []
    for (let i = 0; i < 120; i += 1) {
      const key = ed25519PublicKeyFromSeed(new Uint8Array(randomBytes(32)))
      cases.push(key)
      const negated = new Uint8Array(key)
      negated[31] = negated[31]! ^ 0x80
      cases.push(negated)
    }
    const smallOrder = [
      '00'.repeat(32),
      '00'.repeat(31) + '80',
      '01' + '00'.repeat(31),
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
      'ec' + 'ff'.repeat(30) + '7f'
    ]
    for (const point of smallOrder) cases.push(new Uint8Array(Buffer.from(point, 'hex')))
    cases.push(
      new Uint8Array(Buffer.from('ed' + 'ff'.repeat(30) + '7f', 'hex')),
      new Uint8Array(Buffer.from('ed' + 'ff'.repeat(31), 'hex')),
      new Uint8Array(Buffer.from('01' + '00'.repeat(30) + '80', 'hex')),
      new Uint8Array(32).fill(0x42),
      new Uint8Array(31)
    )
    const rand = prng(0xed25519)
    for (let i = 0; i < 160; i += 1) {
      const raw = new Uint8Array(32)
      for (let b = 0; b < 32; b += 1) raw[b] = Math.floor(rand() * 256)
      cases.push(raw)
    }
    // More than 512 distinct valid keys to force FIFO eviction, then replay all cases.
    for (let i = 0; i < 600; i += 1) {
      assertEd25519PublicKey(ed25519PublicKeyFromSeed(new Uint8Array(randomBytes(32))))
    }
    for (const candidate of cases) {
      expect(optimizedEd25519Error(candidate)).toBe(referenceEd25519Error(candidate))
    }
  })

  it('does not alias a validated key when the caller mutates its Uint8Array afterwards', () => {
    const key = ed25519PublicKeyFromSeed(new Uint8Array(randomBytes(32)))
    assertEd25519PublicKey(key)
    key.fill(0)
    expect(() => assertEd25519PublicKey(key)).toThrow(/small-order/)
    expect(optimizedEd25519Error(key)).toBe(referenceEd25519Error(key))
  })
})

interface TestNetwork {
  dir: string
  self: PeerSyncIdentity
  members: PeerSyncIdentity[]
  hub: RoomHub
  store: RoomStore
  revoked: Set<string>
  deliverable: Set<string>
  roomsCaps: Set<string>
  labels: Map<string, string>
  directoryRev: number
  io: RoomIo
}

function makeNetwork(memberCount: number, withDirectoryRevision = true): TestNetwork {
  const dir = trackDir('peersync-diff-hub-')
  const self = PeerSyncIdentity.generate({ createdAt: NOW })
  const members = Array.from({ length: memberCount }, (_, i) => PeerSyncIdentity.generate({ createdAt: NOW + i + 1 }))
  const revoked = new Set<string>()
  const deliverable = new Set<string>(members.map((m) => m.peerId))
  const roomsCaps = new Set<string>(members.map((m) => m.peerId))
  const labels = new Map<string, string>(members.map((m, i) => [m.peerId, `Peer ${i}`]))
  const certs = new Map<string, { cert: Parameters<RoomIo['saveCert']>[0]; sig: string }>()
  const net: TestNetwork = {
    dir,
    self,
    members,
    revoked,
    deliverable,
    roomsCaps,
    labels,
    directoryRev: 1,
    store: null as unknown as RoomStore,
    hub: null as unknown as RoomHub,
    io: {
      selfId: self.peerId,
      signPub: bytesToBase64Url(self.signingPublicKey()),
      signingKey: () => self.signingKeyObject(),
      now: () => NOW,
      pinnedSignPub: (peerId) => {
        const m = members.find((item) => item.peerId === peerId)
        return m && !revoked.has(peerId) ? bytesToBase64Url(m.signingPublicKey()) : null
      },
      isRevoked: (peerId) => revoked.has(peerId),
      isDeliverable: (peerId) => deliverable.has(peerId),
      supportsRooms: (peerId) => roomsCaps.has(peerId),
      supportsBots: () => true,
      lookupCert: (certId) => certs.get(certId) ?? null,
      listCerts: () => [...certs.values()],
      saveCert: (cert, sig) => { certs.set(cert.certId, { cert, sig }) },
      label: (peerId) => labels.get(peerId) ?? null,
      enqueue: () => undefined,
      ...(withDirectoryRevision ? { directoryRevision: () => net.directoryRev } : {})
    }
  }
  net.hub = new RoomHub(dir, net.io, { flushDelayMs: 60_000 })
  net.store = (net.hub as unknown as { store: RoomStore }).store
  return net
}

function assertStoreFilesMatchReference(dir: string, store: RoomStore, referenceSeen: readonly string[]): void {
  for (const room of store.list()) {
    const onDisk = readFileSync(join(dir, 'rooms', `${room.roomId}.json`), 'utf8')
    expect(onDisk).toBe(JSON.stringify({ version: 1, room }, null, 2))
  }
  const seenOnDisk = readFileSync(join(dir, 'rooms', 'seen.json'), 'utf8')
  expect(seenOnDisk).toBe(JSON.stringify({ version: 1, ids: referenceSeen }, null, 2))
}

describe('RoomHub / RoomStore differential vs origin/main', () => {
  it('matches reference snapshots and byte-identical files across appends, out-of-order lamports, 2,000-msg eviction, epochs, quarantine, revoke, and restart', () => {
    const net = makeNetwork(3)
    const [bob, carol, dave] = net.members
    const roomA = net.hub.create('Alpha')
    const roomB = net.hub.create('Beta')
    const roomC = net.hub.create('Gamma')
    for (const roomId of [roomA, roomB, roomC]) {
      net.hub.addMember(roomId, bob!.peerId)
      net.hub.addMember(roomId, carol!.peerId)
    }
    net.hub.addMember(roomA, dave!.peerId)

    const referenceSeen: string[] = []
    const checkAll = () => {
      net.hub.flush()
      const expected = referenceRoomSnapshot(net.store.list(), net.io)
      expect(net.hub.snapshot()).toEqual(expected)
      for (const roomId of [roomA, roomB, roomC]) {
        expect(net.hub.roomView(roomId)).toEqual(expected.rooms.find((r) => r.roomId === roomId) ?? null)
      }
      const trimmed = referenceSeen.slice(-8192)
      assertStoreFilesMatchReference(net.dir, net.store, trimmed)
      for (const id of trimmed) expect(net.store.hasSeen(id)).toBe(true)
    }
    const noteRef = (id: string) => {
      if (!referenceSeen.includes(id)) referenceSeen.push(id)
    }
    const signedInbound = (author: PeerSyncIdentity, roomId: string, epoch: number, lamport: number, id: string, body: string, directTo?: string): Extract<PeerFrame, { type: 'room.msg' }> => {
      const msg = { roomId, epoch, lamport, from: author.peerId, id, body }
      return { v: 1, type: 'room.msg', ...msg, ...(directTo ? { directTo } : {}), sig: signRoomMessage(author.signingKeyObject(), msg) }
    }

    // Fill roomA to 2,000+ messages (steady state + eviction), roomB with out-of-order + tied lamports, roomC sparse.
    for (let i = 1; i <= 2_015; i += 1) {
      const id = net.hub.send(roomA, `alpha turn ${i} with "quotes", \\backslash\\, \nnewline, and unicode 🚀`)
      noteRef(id)
    }
    checkAll()
    expect(net.store.get(roomA)!.messages).toHaveLength(2_000)
    expect(net.hub.snapshot().transcripts[roomA]).toHaveLength(VIEW_MAX)

    // Out-of-order arrival inside the visible window and equal-lamport tie-break from two authors.
    const epochA = net.hub.roomView(roomA)!.epoch
    const baseLamport = net.store.get(roomA)!.lamport
    const tieB1 = signedInbound(bob!, roomA, epochA, baseLamport + 10, 'tie_bob_01', 'from bob at L+10')
    const tieC1 = signedInbound(carol!, roomA, epochA, baseLamport + 10, 'tie_carol_01', 'from carol at L+10')
    const lateLower = signedInbound(bob!, roomA, epochA, baseLamport + 3, 'late_bob_03', 'arrives after L+20')
    const higher = signedInbound(carol!, roomA, epochA, baseLamport + 20, 'high_carol_20', 'at L+20')
    // Admin forwards member frames via directTo when hop is not the author; direct admin link from bob/carol is direct author hop.
    for (const [author, frame] of [[carol, higher], [bob, tieB1], [carol, tieC1], [bob, lateLower]] as const) {
      expect(net.hub.ingest(author.peerId, frame).disposition).toBe('applied')
      noteRef(frame.id)
      checkAll()
    }
    // Out-of-order arrival below the tail boundary must still sort identically to full reference sort.
    const belowWindow = signedInbound(bob!, roomA, epochA, 500, 'old_lamport_500', 'inside retained 2000 but outside newest 200')
    expect(net.hub.ingest(bob!.peerId, belowWindow).disposition).toBe('applied')
    noteRef(belowWindow.id)
    checkAll()
    expect(net.store.get(roomA)!.messages.some((m) => m.id === belowWindow.id)).toBe(true)
    expect(net.hub.snapshot().transcripts[roomA]!.some((m) => m.id === belowWindow.id)).toBe(false)

    // Forwarded equal-lamport frame arriving from a remote admin (bob) via directTo.
    const bobRoster: RoomRoster = {
      roomId: 'room_bob_admin_01',
      title: 'Bob Ops',
      epoch: 1,
      prevHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      members: [
        { peerId: bob!.peerId, role: 'admin', joinedEpoch: 1, signPub: bytesToBase64Url(bob!.signingPublicKey()) },
        { peerId: carol!.peerId, role: 'member', joinedEpoch: 1, signPub: bytesToBase64Url(carol!.signingPublicKey()) },
        { peerId: net.self.peerId, role: 'member', joinedEpoch: 1, signPub: bytesToBase64Url(net.self.signingPublicKey()) }
      ],
      bots: []
    }
    const joinFrame: PeerFrame = {
      v: 1,
      type: 'room.roster',
      id: 'join_bob_room',
      ...bobRoster,
      sig: signRoster(bob!.signingKeyObject(), bobRoster)
    }
    expect(net.hub.ingest(bob!.peerId, joinFrame).disposition).toBe('applied')
    noteRef(joinFrame.id)
    const forwarded = signedInbound(carol!, bobRoster.roomId, 1, 10, 'tie_carol_relay', 'relayed carol at L10', net.self.peerId)
    const directCarol = signedInbound(bob!, bobRoster.roomId, 1, 10, 'tie_bob_direct', 'direct bob at L10')
    expect(net.hub.ingest(bob!.peerId, forwarded).disposition).toBe('applied')
    noteRef(forwarded.id)
    expect(net.hub.ingest(bob!.peerId, directCarol).disposition).toBe('applied')
    noteRef(directCarol.id)
    checkAll()
    expect(net.hub.snapshot().transcripts[bobRoster.roomId]!.map((m) => m.id)).toEqual(
      ['tie_carol_relay', 'tie_bob_direct'].sort((a, b) => {
        const ra = [forwarded, directCarol].find((f) => f.id === a)!
        const rb = [forwarded, directCarol].find((f) => f.id === b)!
        return compareRoomOrder(ra, rb)
      })
    )

    // Roster metadata and bot epochs.
    net.hub.rename(roomB, 'Aardvark')
    net.hub.setMuted(roomB, true)
    net.hub.setArchived(roomC, true)
    checkAll()
    expect(net.hub.snapshot().rooms.map((r) => r.roomId)).toEqual([roomB, roomA, bobRoster.roomId, roomC])

    // Prompt window matches newest-first byte budget semantics against reference ordering.
    const refWindow = referenceRoomSnapshot(net.store.list(), net.io).transcripts[roomA]!
    const expectedPrompt: { roomId: string; from: string; body: string }[] = []
    let bytes = 0
    for (const msg of [...refWindow].reverse()) {
      bytes += Buffer.byteLength(msg.body, 'utf8')
      if (bytes > 64 * 1024) break
      expectedPrompt.push({ roomId: roomA, from: msg.from, body: msg.body })
    }
    expect(net.hub.promptMessages(roomA)).toEqual(expectedPrompt.reverse())

    // Peer label / link / revocation invalidation.
    net.labels.set(bob!.peerId, 'Bobby')
    net.deliverable.delete(carol!.peerId)
    net.directoryRev += 1
    checkAll()
    net.revoked.add(dave!.peerId)
    net.directoryRev += 1
    net.hub.onPeerRevoked(dave!.peerId)
    checkAll()

    // Equivocation quarantine: remote admin bob signs two conflicting epoch-2 rosters.
    const epoch2Roster: RoomRoster = { ...bobRoster, title: 'Bob Ops v2', epoch: 2, prevHash: hashRoster(bobRoster) }
    const epoch2Frame: PeerFrame = {
      v: 1,
      type: 'room.roster',
      id: 'bob_epoch2_a',
      ...epoch2Roster,
      sig: signRoster(bob!.signingKeyObject(), epoch2Roster)
    }
    expect(net.hub.ingest(bob!.peerId, epoch2Frame).disposition).toBe('applied')
    noteRef(epoch2Frame.id)
    const forkRoster: RoomRoster = { ...epoch2Roster, title: 'Bob Ops Fork' }
    const forkFrame: PeerFrame = {
      v: 1,
      type: 'room.roster',
      id: 'bob_epoch2_b',
      ...forkRoster,
      sig: signRoster(bob!.signingKeyObject(), forkRoster)
    }
    expect(hashRoster(forkRoster) !== hashRoster(epoch2Roster)).toBe(true)
    expect(net.hub.ingest(bob!.peerId, forkFrame).disposition).toBe('applied')
    noteRef(forkFrame.id)
    checkAll()
    expect(net.hub.roomView(bobRoster.roomId)!.conflict).toEqual({ epoch: 2 })
    expect(net.hub.ingest(bob!.peerId, signedInbound(bob!, bobRoster.roomId, 2, 11, 'after_fork_1', 'blocked')).disposition).toBe('permanent')
    net.hub.leave(bobRoster.roomId)
    checkAll()

    // Fill seen FIFO beyond SEEN_MAX=8192 across roomB to verify exact bounded seen eviction.
    for (let i = 0; i < 6_300; i += 1) {
      const id = net.hub.send(roomB, `seen filler ${i}`)
      noteRef(id)
    }
    checkAll()
    expect(referenceSeen.slice(-8192)).toHaveLength(8192)
    expect(net.store.hasSeen(referenceSeen[0]!)).toBe(false)

    // Restart from disk: fresh RoomStore + RoomHub produce identical snapshots and seen state.
    const reopenedHub = new RoomHub(net.dir, net.io, { flushDelayMs: 60_000 })
    expect(reopenedHub.snapshot()).toEqual(referenceRoomSnapshot(net.store.list(), net.io))
    const reopenedStore = (reopenedHub as unknown as { store: RoomStore }).store
    for (const id of referenceSeen.slice(-8192)) expect(reopenedStore.hasSeen(id)).toBe(true)
  })

  it('matches reference across bot cert publish, admission, bot replies, monotonic hop, recall, and revoke', () => {
    const net = makeNetwork(1)
    const bob = net.members[0]!
    const roomId = net.hub.create('Bot Room')
    net.hub.addMember(roomId, bob.peerId)
    const botSeed = new Uint8Array(randomBytes(32))
    const botKey = ed25519KeyObjectFromSeed(botSeed)
    const cert: BotCert = {
      certId: 'bot_cert_0001',
      roomId,
      ownerPeerId: net.self.peerId,
      botPubKey: bytesToBase64Url(ed25519PublicKeyFromSeed(botSeed)),
      displayName: 'Helper',
      label: 'Helper',
      iat: NOW - 1_000,
      exp: NOW + 86_400_000
    }
    const sig = signBotCert(net.self.signingKeyObject(), cert)
    const check = () => {
      net.hub.flush()
      expect(net.hub.snapshot()).toEqual(referenceRoomSnapshot(net.store.list(), net.io))
      const live = net.store.get(roomId)!
      expect(readFileSync(join(net.dir, 'rooms', `${roomId}.json`), 'utf8')).toBe(JSON.stringify({ version: 1, room: live }, null, 2))
    }
    net.hub.publishCert(cert, sig)
    net.hub.admitBot(roomId, 'helper_ref', cert.certId)
    check()
    expect(net.hub.nextBotHop(roomId)).toBe(1)
    const reply1 = net.hub.publishBotReply({
      roomId,
      body: 'approved bot reply 1',
      hop: net.hub.nextBotHop(roomId),
      cert,
      certSig: sig,
      botKey,
      approvalEpoch: net.hub.roomView(roomId)!.epoch
    })
    check()
    expect(net.hub.snapshot().transcripts[roomId]!.find((m) => m.id === reply1)).toMatchObject({
      certId: cert.certId,
      botName: 'Helper',
      direction: 'out'
    })
    expect(net.hub.nextBotHop(roomId)).toBe(2)

    // Remote owner bob publishes and admits a second bot, then sends a hop-2 inbound bot message.
    const bobSeed = new Uint8Array(randomBytes(32))
    const bobBotKey = ed25519KeyObjectFromSeed(bobSeed)
    const bobCert: BotCert = { ...cert, certId: 'bot_cert_0002', ownerPeerId: bob.peerId, botPubKey: bytesToBase64Url(ed25519PublicKeyFromSeed(bobSeed)), displayName: 'BobBot', label: 'BobBot' }
    const bobSig = signBotCert(bob.signingKeyObject(), bobCert)
    const certFrame: PeerFrame = { v: 1, type: 'bot.cert', id: bobCert.certId, ...bobCert, sig: bobSig }
    expect(net.hub.ingest(bob.peerId, certFrame).disposition).toBe('applied')
    net.hub.admitBot(roomId, 'bobbot_ref', bobCert.certId)
    const epoch = net.hub.roomView(roomId)!.epoch
    const botMsg = { roomId, epoch, lamport: 10, from: bob.peerId, id: 'bot_inbound_1', body: 'remote bot reply', certId: bobCert.certId, hop: 2 }
    expect(net.hub.ingest(bob.peerId, { v: 1, type: 'room.msg', ...botMsg, sig: signBotRoomMessage(bobBotKey, botMsg) }).disposition).toBe('applied')
    check()
    expect(net.hub.nextBotHop(roomId)).toBe(3)

    // Human message resets hop to 1; recall and revoke update roster epochs without touching transcripts.
    net.hub.send(roomId, 'human reset')
    expect(net.hub.nextBotHop(roomId)).toBe(1)
    const beforeRecall = net.hub.snapshot().transcripts[roomId]
    net.hub.recallBot(roomId, cert.certId)
    check()
    expect(net.hub.snapshot().transcripts[roomId]).toBe(beforeRecall)
    net.hub.revokeBotCert(roomId, bobCert.certId)
    check()
    expect(net.hub.roomView(roomId)!.bots).toEqual([])
  })

  it('keeps byte-identical room files on roster-only saves, non-canonical key order, and depth rebuilds', () => {
    const net = makeNetwork(1, false)
    const roomId = net.hub.create('Canonical')
    const room = net.store.get(roomId)!
    delete (room as Partial<StoredRoom>).botHop
    net.store.save(room)
    expect(readFileSync(join(net.dir, 'rooms', `${roomId}.json`), 'utf8')).toBe(JSON.stringify({ version: 1, room }, null, 2))

    // Reordered keys must fall back to exact JSON.stringify output.
    const reordered: StoredRoom = {
      messages: room.messages,
      epochs: room.epochs,
      rosterAck: {},
      conflict: null,
      left: false,
      archived: false,
      muted: false,
      lamport: 0,
      joinedEpoch: 1,
      anchorEpoch: 1,
      roomId
    }
    net.store.save(reordered)
    expect(readFileSync(join(net.dir, 'rooms', `${roomId}.json`), 'utf8')).toBe(JSON.stringify({ version: 1, room: reordered }, null, 2))

    // >64 incremental appends exercise periodic rope-depth rebuilds.
    for (let i = 0; i < 150; i += 1) {
      net.hub.send(roomId, `depth ${i}`)
      if (i % 3 === 0) net.store.save(reopenedRoom(net.store, roomId))
      net.hub.flush()
      const live = net.store.get(roomId)!
      expect(readFileSync(join(net.dir, 'rooms', `${roomId}.json`), 'utf8')).toBe(JSON.stringify({ version: 1, room: live }, null, 2))
    }
  })
})

function reopenedRoom(store: RoomStore, roomId: string): StoredRoom {
  return store.get(roomId)!
}

describe('PeerSyncService referential stability, immutability, and lifecycle', () => {
  it('preserves unchanged room/view references across publishes and leaves zero timers after flush/stop', async () => {
    vi.useFakeTimers()
    const dir = trackDir('peersync-ref-stability-')
    const identity = PeerSyncIdentity.open(dir, memoryBox())
    const store = new PeerStore(dir)
    const peer = PeerSyncIdentity.generate({ createdAt: NOW })
    store.addPeer({ staticPublicKey: peer.publicKey(), signingPublicKey: peer.signingPublicKey(), label: 'Peer 0', now: NOW })
    const states: PeerSyncStateView[] = []
    const service = new PeerSyncService({
      directory: dir,
      identity,
      store,
      flushDelayMs: 50,
      completeIsolated: async () => 'reply',
      onState: (s) => states.push(s)
    })
    const files = (service as unknown as { files: PeerFiles }).files
    files.setRemoteAccepted(peer.peerId, true)
    files.setCaps(peer.peerId, ['room.v1', 'bot.v1'])
    const roomA = service.createRoom('Room A').roomId
    const roomB = service.createRoom('Room B').roomId
    service.addRoomMember(roomA, peer.peerId)
    service.addRoomMember(roomB, peer.peerId)

    const s1 = service.getState()
    const a1 = s1.roomTranscripts[roomA]!
    const b1 = s1.roomTranscripts[roomB]!
    const bView1 = s1.rooms.find((r) => r.roomId === roomB)!
    service.sendRoom(roomA, 'first in A')
    const s2 = service.getState()
    expect(s2.rooms.find((r) => r.roomId === roomB)).toBe(bView1)
    expect(s2.roomTranscripts[roomB]).toBe(b1)
    expect(s2.rooms.find((r) => r.roomId === roomA)).toBe(s1.rooms.find((r) => r.roomId === roomA))
    expect(s2.roomTranscripts[roomA]).not.toBe(a1)
    expect(a1).toHaveLength(0)
    expect(s2.roomTranscripts[roomA]).toHaveLength(1)

    service.sendRoom(roomA, 'second in A')
    const s3 = service.getState()
    expect(s3.roomTranscripts[roomA]![0]).toBe(s2.roomTranscripts[roomA]![0])
    expect(s2.roomTranscripts[roomA]).toHaveLength(1)
    expect(s3.roomTranscripts[roomB]).toBe(b1)

    service.renameRoom(roomA, 'Room A renamed')
    const s4 = service.getState()
    expect(s4.rooms.find((r) => r.roomId === roomA)).not.toBe(s3.rooms.find((r) => r.roomId === roomA))
    expect(s4.roomTranscripts[roomA]).toBe(s3.roomTranscripts[roomA])
    expect(s4.rooms.find((r) => r.roomId === roomB)).toBe(bView1)

    store.revokePeer(peer.peerId, NOW + 1)
    const s5 = service.getState()
    expect(s5.rooms.find((r) => r.roomId === roomA)!.members.find((m) => m.peerId === peer.peerId)!.linked).toBe(false)
    expect(s5.rooms.find((r) => r.roomId === roomB)!.members.find((m) => m.peerId === peer.peerId)!.linked).toBe(false)
    expect(s5.roomTranscripts[roomA]).toBe(s4.roomTranscripts[roomA])

    const hub = (service as unknown as { rooms: RoomHub }).rooms
    const cache = (hub as unknown as { roomCache: Map<string, unknown> }).roomCache
    expect(cache.size).toBe(2)
    // Simulate room deletion and confirm snapshot() prunes stale cache entries.
    ;(hub as unknown as { store: { rooms: Map<string, StoredRoom> } }).store.rooms.delete(roomB)
    service.getState()
    expect(cache.size).toBe(1)

    const stopPromise = service.stop()
    await vi.runAllTimersAsync()
    await stopPromise
    expect(vi.getTimerCount()).toBe(0)
    expect(service.handshakeSlots).toBe(0)
  })

  it('rebuilds member metadata on every snapshot when RoomIo omits directoryRevision', () => {
    const net = makeNetwork(1, false)
    const peer = net.members[0]!
    const roomId = net.hub.create('NoRev')
    net.hub.addMember(roomId, peer.peerId)
    expect(net.hub.snapshot().rooms[0]!.members.find((m) => m.peerId === peer.peerId)!.linked).toBe(true)
    net.revoked.add(peer.peerId)
    const next = net.hub.snapshot()
    expect(next.rooms[0]!.members.find((m) => m.peerId === peer.peerId)!.linked).toBe(false)
    expect(next.rooms[0]!.adminRevoked).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// origin/main reference: PeerFiles outbox selection and lane parsing
// ---------------------------------------------------------------------------
function refLaneOf(item: OutboxItem): { name: string; ordered: boolean } {
  if (item.channel === undefined) return { name: 'dm', ordered: true }
  try {
    const parsed = JSON.parse(item.body) as { type?: unknown; roomId?: unknown; certId?: unknown }
    return { name: `room:${String(parsed.roomId)}`, ordered: parsed.type !== 'bot.cert' && parsed.certId === undefined }
  } catch {
    return { name: 'room:', ordered: false }
  }
}

function refNextOutbox(outbox: readonly OutboxItem[], peerId: string, inflight: Set<string>, deferred: Set<string>): OutboxItem | null {
  const key = (id: string) => `${peerId}\0${id}`
  const queued = outbox.filter((item) => item.peerId === peerId)
  const pick = (): OutboxItem | null => {
    const blocked = new Set<string>()
    for (const item of queued) {
      if (inflight.has(key(item.id))) continue
      if (deferred.has(key(item.id))) {
        const lane = refLaneOf(item)
        if (lane.ordered) blocked.add(lane.name)
        continue
      }
      if (blocked.size > 0 && blocked.has(refLaneOf(item).name)) continue
      return item
    }
    return null
  }
  const next = pick()
  if (next) return next
  if (queued.some((item) => inflight.has(key(item.id)))) return null
  for (const k of [...deferred]) if (k.startsWith(`${peerId}\0`)) deferred.delete(k)
  return pick()
}

function refHasInflight(peerId: string, inflight: Set<string>): boolean {
  for (const key of inflight) if (key.startsWith(`${peerId}\0`)) return true
  return false
}

describe('PeerFiles outbox differential vs origin/main', () => {
  it('matches reference selection, pacing, roster slotting, quotas, and byte-identical outbox.json across 600 mixed operations and restart', () => {
    const dir = trackDir('peersync-diff-outbox-')
    let files = new PeerFiles(dir)
    const peers = Array.from({ length: 16 }, (_, index) => 'p'.repeat(41) + String(index).padStart(2, '0'))
    const rand = prng(0x264)
    const refOutbox: OutboxItem[] = []
    const refInflight = new Set<string>()
    const refDeferred = new Set<string>()
    let seq = 0
    let nonRosterCount = new Map<string, number>()
    let rosterCount = new Map<string, number>()

    const assertOutboxFile = () => {
      const path = join(dir, 'outbox.json')
      if (!existsSync(path)) expect(refOutbox).toEqual([])
      else expect(readFileSync(path, 'utf8')).toBe(JSON.stringify({ version: 1, items: refOutbox }, null, 2))
      expect(files.listOutbox()).toEqual(refOutbox)
    }
    assertOutboxFile()

    for (let step = 0; step < 600; step += 1) {
      const peerId = peers[Math.floor(rand() * peers.length)]!
      const op = Math.floor(rand() * 7)
      if (op <= 1) {
        // enqueue DM, human room msg, bot room msg, bot cert, roster, or malformed room body
        const kind = Math.floor(rand() * 6)
        const id = `frame_${seq++}_${step % 5 === 0 ? 'dup' : step}`
        const roster = kind === 4
        const channel: OutboxItem['channel'] = kind === 0 ? undefined : roster ? 'room-roster' : 'room'
        const roomId = `room_${Math.floor(rand() * 3)}`
        const epoch = 1 + Math.floor(rand() * 5)
        const bodies = [
          `plain dm ${step} "quoted" \n newline`,
          JSON.stringify({ v: 1, type: 'room.msg', roomId, epoch, id }),
          JSON.stringify({ v: 1, type: 'room.msg', roomId, epoch, id, certId: 'cert1', hop: 1 }),
          JSON.stringify({ v: 1, type: 'bot.cert', roomId, epoch, certId: 'cert2', id }),
          JSON.stringify({ v: 1, type: 'room.roster', roomId, epoch, id }),
          step % 2 === 0 ? '{broken' : step % 3 === 0 ? 'null' : '42'
        ]
        const item: OutboxItem = { id, peerId, body: bodies[kind]!, createdAt: NOW + step, ...(channel ? { channel } : {}) }
        const used = (nonRosterCount.get(peerId) ?? 0) + (roster ? 0 : 0)
        const rUsed = rosterCount.get(peerId) ?? 0
        const cap = roster ? ROSTER_OUTBOX_PER_PEER : 32
        const count = roster ? rUsed : used
        let threw = false
        try {
          files.enqueue(item)
        } catch {
          threw = true
        }
        if (!refOutbox.some((e) => e.peerId === peerId && e.id === id)) {
          if (count >= cap) {
            expect(threw).toBe(true)
          } else {
            expect(threw).toBe(false)
            refOutbox.push(item)
            if (roster) rosterCount.set(peerId, rUsed + 1)
            else nonRosterCount.set(peerId, used + 1)
          }
        }
        assertOutboxFile()
      } else if (op === 2) {
        const next = files.nextOutbox(peerId)
        const expected = refNextOutbox(refOutbox, peerId, refInflight, refDeferred)
        expect(next).toEqual(expected)
        if (next) {
          files.markInflight(peerId, next.id)
          refInflight.add(`${peerId}\0${next.id}`)
        }
      } else if (op === 3) {
        const candidates = refOutbox.filter((item) => item.peerId === peerId && refInflight.has(`${peerId}\0${item.id}`))
        if (candidates.length > 0) {
          const target = candidates[Math.floor(rand() * candidates.length)]!
          if (rand() < 0.5) {
            files.deferInflight(peerId, target.id)
            refInflight.delete(`${peerId}\0${target.id}`)
            refDeferred.add(`${peerId}\0${target.id}`)
          } else {
            const acked = files.acknowledge(peerId, target.id)
            expect(acked).toEqual(target)
            refInflight.delete(`${peerId}\0${target.id}`)
            refDeferred.delete(`${peerId}\0${target.id}`)
            const idx = refOutbox.indexOf(target)
            refOutbox.splice(idx, 1)
            nonRosterCount.set(peerId, refOutbox.filter((e) => e.peerId === peerId && e.channel !== 'room-roster').length)
            rosterCount.set(peerId, refOutbox.filter((e) => e.peerId === peerId && e.channel === 'room-roster').length)
            assertOutboxFile()
          }
        }
      } else if (op === 4) {
        const epoch = 1 + Math.floor(rand() * 4)
        const roomId = `room_${Math.floor(rand() * 3)}`
        const item: OutboxItem = {
          id: `slot_${seq++}`,
          peerId,
          body: JSON.stringify({ v: 1, type: 'room.roster', roomId, epoch }),
          createdAt: NOW + step,
          channel: 'room-roster'
        }
        let threw = false
        try {
          files.enqueueRosterInOrder(item)
        } catch {
          threw = true
        }
        const rUsed = rosterCount.get(peerId) ?? 0
        if (!refOutbox.some((e) => e.peerId === peerId && e.id === item.id)) {
          if (rUsed >= ROSTER_OUTBOX_PER_PEER) {
            expect(threw).toBe(true)
          } else {
            expect(threw).toBe(false)
            const index = refOutbox.findIndex((entry) => {
              if (entry.peerId !== peerId || (entry.channel !== 'room' && entry.channel !== 'room-roster')) return false
              try {
                const other = JSON.parse(entry.body) as { roomId?: unknown; epoch?: unknown }
                if (other.roomId !== roomId || typeof other.epoch !== 'number') return false
                return entry.channel === 'room-roster' ? other.epoch > epoch : other.epoch >= epoch
              } catch {
                return false
              }
            })
            if (index < 0) refOutbox.push(item)
            else refOutbox.splice(index, 0, item)
            rosterCount.set(peerId, rUsed + 1)
            assertOutboxFile()
          }
        }
      } else if (op === 5) {
        files.clearInflight(peerId)
        for (const k of [...refInflight]) if (k.startsWith(`${peerId}\0`)) refInflight.delete(k)
        for (const k of [...refDeferred]) if (k.startsWith(`${peerId}\0`)) refDeferred.delete(k)
      } else {
        files.dropPeer(peerId)
        for (const k of [...refInflight]) if (k.startsWith(`${peerId}\0`)) refInflight.delete(k)
        for (const k of [...refDeferred]) if (k.startsWith(`${peerId}\0`)) refDeferred.delete(k)
        for (let i = refOutbox.length - 1; i >= 0; i -= 1) {
          if (refOutbox[i]!.peerId === peerId) refOutbox.splice(i, 1)
        }
        nonRosterCount.set(peerId, 0)
        rosterCount.set(peerId, 0)
        assertOutboxFile()
      }
      for (const p of peers) {
        expect(files.hasInflight(p)).toBe(refHasInflight(p, refInflight))
      }
      for (const item of refOutbox.slice(0, 4)) {
        expect(files.hasQueued(item.peerId, item.id)).toBe(true)
      }
      if (step === 300) {
        files = new PeerFiles(dir)
        refInflight.clear()
        refDeferred.clear()
        nonRosterCount = new Map()
        rosterCount = new Map()
        for (const p of peers) {
          nonRosterCount.set(p, refOutbox.filter((e) => e.peerId === p && e.channel !== 'room-roster').length)
          rosterCount.set(p, refOutbox.filter((e) => e.peerId === p && e.channel === 'room-roster').length)
        }
        assertOutboxFile()
      }
    }
  })
})

describe('Guardrails and limits remain unchanged', () => {
  it('keeps bot slot, revoked-cert cap, and single-use approval invariants intact', () => {
    expect(MAX_REMOTE_CERTS_PER_OWNER).toBe(4)
    expect(MAX_REVOKED_CERT_IDS).toBe(1024)
    const gate = new OutboundApprovalGate(() => NOW)
    const created = gate.create({ roomId: 'room1234', rosterEpoch: 1, certId: 'cert1234', displayName: 'Bot', body: 'hello', hop: 1 })
    const binding = {
      approvalId: created.approvalId,
      nonce: created.nonce,
      roomId: created.roomId,
      rosterEpoch: created.rosterEpoch,
      certId: created.certId,
      body: created.body
    }
    expect(gate.take(binding)?.body).toBe('hello')
    expect(gate.take(binding)).toBeNull()
  })
})
