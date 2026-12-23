/**
 * Room rosters and transcripts under `userData/peer-sync/rooms/`.
 * Writes are atomic and mode 0600. This directory is not collaboration
 * rooms and not mobile sync.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'
import {
  hashRoster,
  verifyRosterSignature,
  type RoomBot,
  type RoomMember,
  type RoomRoster
} from './room'

const SEEN_MAX = 8192
/** Amortizes FIFO compaction; `seen` still evicts immediately at `SEEN_MAX`. */
const SEEN_SLACK = 256
const MESSAGE_MAX = 2000
/** IPC tail. Matches the DM transcript window. */
export const VIEW_MAX = 200
const FLUSH_MS = 50

export interface StoredEpoch {
  epoch: number
  prevHash: string
  hash: string
  sig: string
  signerPeerId: string
  signerSignPub: string
  roster: RoomRoster
}

export interface StoredRoomMessage {
  id: string
  roomId: string
  epoch: number
  lamport: number
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
  certId?: string
  hop?: number
  botName?: string
}

export interface StoredConflict {
  epoch: number
  keptHash: string
  otherHash: string
  at: number
}

export interface StoredRoom {
  roomId: string
  anchorEpoch: number
  joinedEpoch: number
  lamport: number
  /** Bot hops since the last human message. Survives transcript eviction. Absent on older files. */
  botHop?: number
  muted: boolean
  archived: boolean
  left: boolean
  conflict: StoredConflict | null
  /** Highest roster epoch this member has ACKed. Absent until the first ack. */
  rosterAck: Record<string, number>
  epochs: StoredEpoch[]
  messages: StoredRoomMessage[]
}

export interface RoomStoreOptions {
  /** Debounce for message rows. Roster and conflict writes flush immediately. */
  flushDelayMs?: number
  onDurable?: () => void
}

export class RoomStore {
  private readonly dir: string
  private readonly seenPath: string
  private readonly flushDelayMs: number
  private readonly onDurable?: () => void
  private readonly rooms = new Map<string, StoredRoom>()
  private seen = new Set<string>()
  private seenOrder: string[] = []
  private readonly dirty = new Set<string>()
  private readonly pendingIds = new Set<string>()
  private seenDirty = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string, options?: RoomStoreOptions) {
    this.dir = join(directory, 'rooms')
    this.seenPath = join(this.dir, 'seen.json')
    this.flushDelayMs = options?.flushDelayMs ?? FLUSH_MS
    this.onDurable = options?.onDurable
    this.loadSeen()
    this.loadRooms()
  }

  /** Live rooms. Callers mutate them and then `save` or `noteMessage`. */
  list(): StoredRoom[] {
    return [...this.rooms.values()]
  }

  get(roomId: string): StoredRoom | null {
    return this.rooms.get(roomId) ?? null
  }

  hasSeen(id: string): boolean {
    return this.seen.has(id)
  }

  isPending(id: string): boolean {
    return this.pendingIds.has(id)
  }

  /**
   * Roster, membership, and conflict updates. Written before the call returns
   * so an ACK cannot outrun the checkpoint.
   */
  save(room: StoredRoom, seenId?: string): void {
    this.keep(room, seenId, true)
  }

  /** Chat row. The transcript file and seen ids are written by the next flush. */
  noteMessage(room: StoredRoom, seenId: string): void {
    this.keep(room, seenId, false)
  }

  /** Write dirty rooms, then seen ids. `stop()` calls this. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const rooms = [...this.dirty]
    const writeSeen = this.seenDirty
    if (rooms.length === 0 && !writeSeen) {
      this.onDurable?.()
      return
    }
    for (const roomId of rooms) {
      const room = this.rooms.get(roomId)
      if (room) writeTextAtomic(roomPath(this.dir, roomId), serializeRoomFile(room), 0o600)
    }
    this.dirty.clear()
    if (writeSeen) {
      this.persistSeen()
      this.seenDirty = false
    }
    this.pendingIds.clear()
    this.onDurable?.()
  }

  private keep(room: StoredRoom, seenId: string | undefined, critical: boolean): void {
    if (!room.rosterAck) room.rosterAck = {}
    assertRoom(room)
    this.rooms.set(room.roomId, room)
    this.dirty.add(room.roomId)
    if (seenId && !this.seen.has(seenId)) {
      this.seen.add(seenId)
      this.seenOrder.push(seenId)
      if (this.seen.size > SEEN_MAX) {
        const start = this.seenOrder.length - this.seen.size
        const dropCount = this.seen.size - SEEN_MAX
        for (let index = 0; index < dropCount; index += 1) this.seen.delete(this.seenOrder[start + index]!)
      }
      if (this.seenOrder.length > SEEN_MAX + SEEN_SLACK) {
        this.seenOrder.splice(0, this.seenOrder.length - SEEN_MAX)
      }
      this.seenDirty = true
      if (!critical) this.pendingIds.add(seenId)
    }
    if (critical || this.flushDelayMs === 0) this.flush()
    else this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.flushDelayMs)
    this.timer.unref?.()
  }

  private persistSeen(): void {
    const ids = this.seenOrder.length > SEEN_MAX ? this.seenOrder.slice(-SEEN_MAX) : this.seenOrder
    writeJsonAtomic(this.seenPath, { version: 1, ids }, 0o600)
  }

  private loadSeen(): void {
    let raw: unknown
    try {
      raw = readJson(this.seenPath)
    } catch (error) {
      quarantineCorruptFile(this.seenPath, error)
      return
    }
    if (raw === null) return
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.ids) || raw.ids.some((id) => typeof id !== 'string')) {
      quarantineCorruptFile(this.seenPath, null)
      return
    }
    this.seenOrder = [...raw.ids]
    this.seen = new Set(this.seenOrder)
  }

  private loadRooms(): void {
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-corrupt', 'PeerSync rooms are unreadable', { cause: error })
    }
    for (const name of names) {
      if (name === 'seen.json' || !name.endsWith('.json')) continue
      const roomId = name.slice(0, -'.json'.length)
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) continue
      const path = join(this.dir, name)
      let room: StoredRoom
      try {
        room = readRoom(path, roomId)
      } catch (error) {
        quarantineCorruptFile(path, error)
        continue
      }
      if (!room.rosterAck) room.rosterAck = {}
      this.rooms.set(roomId, room)
      for (const message of room.messages) {
        if (this.seen.has(message.id)) continue
        this.seen.add(message.id)
        this.seenOrder.push(message.id)
      }
    }
  }
}

function roomPath(dir: string, roomId: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) {
    throw new PeerSyncError('room-invalid', 'Room id is invalid')
  }
  return join(dir, `${roomId}.json`)
}

function readRoom(path: string, roomId: string): StoredRoom {
  const raw = readJson(path)
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.room)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  const room = parseRoom(raw.room, roomId)
  assertRoom(room)
  return room
}

function parseRoom(raw: Record<string, unknown>, roomId: string): StoredRoom {
  if (raw.roomId !== roomId) throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  if (!Array.isArray(raw.epochs) || raw.epochs.length === 0) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  const epochs = raw.epochs.map((epoch) => parseEpoch(epoch, roomId))
  const messages = Array.isArray(raw.messages) ? raw.messages.map((message) => parseMessage(message, roomId)) : null
  if (!messages) throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  if (
    typeof raw.anchorEpoch !== 'number'
    || typeof raw.joinedEpoch !== 'number'
    || typeof raw.lamport !== 'number'
    || typeof raw.muted !== 'boolean'
    || typeof raw.archived !== 'boolean'
    || typeof raw.left !== 'boolean'
  ) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  return {
    roomId,
    anchorEpoch: raw.anchorEpoch,
    joinedEpoch: raw.joinedEpoch,
    lamport: raw.lamport,
    botHop: parseBotHop(raw.botHop, messages),
    muted: raw.muted,
    archived: raw.archived,
    left: raw.left,
    conflict: parseConflict(raw.conflict),
    rosterAck: parseRosterAck(raw.rosterAck),
    epochs,
    messages
  }
}

function parseRosterAck(raw: unknown): Record<string, number> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room ack map is invalid')
  const acks: Record<string, number> = {}
  for (const [peerId, epoch] of Object.entries(raw)) {
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) {
      throw new PeerSyncError('store-corrupt', 'PeerSync room ack map is invalid')
    }
    acks[peerId] = epoch
  }
  return acks
}

function parseEpoch(raw: unknown, roomId: string): StoredEpoch {
  if (!isRecord(raw) || !isRecord(raw.roster)) throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  const keys = Object.keys(raw)
  const allowed = ['epoch', 'prevHash', 'hash', 'sig', 'signerPeerId', 'signerSignPub', 'roster']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  if (typeof raw.epoch !== 'number' || typeof raw.prevHash !== 'string' || typeof raw.hash !== 'string' || typeof raw.sig !== 'string' || typeof raw.signerPeerId !== 'string' || typeof raw.signerSignPub !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  const roster = parseRoster(raw.roster, roomId)
  if (roster.epoch !== raw.epoch || roster.prevHash !== raw.prevHash) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  if (raw.hash !== hashRoster(roster)) throw new PeerSyncError('store-corrupt', 'PeerSync room roster hash does not match')
  if (!verifyRosterSignature(raw.signerSignPub, roster, raw.sig)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster signature does not match')
  }
  return {
    epoch: raw.epoch,
    prevHash: raw.prevHash,
    hash: raw.hash,
    sig: raw.sig,
    signerPeerId: raw.signerPeerId,
    signerSignPub: raw.signerSignPub,
    roster
  }
}

function parseRoster(raw: Record<string, unknown>, roomId: string): RoomRoster {
  const keys = Object.keys(raw)
  const allowed = ['roomId', 'title', 'epoch', 'prevHash', 'members', 'bots', 'revokedCertIds']
  const required = ['roomId', 'title', 'epoch', 'prevHash', 'members', 'bots']
  if (keys.some((key) => !allowed.includes(key)) || required.some((key) => !keys.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  if (raw.roomId !== roomId || typeof raw.title !== 'string' || typeof raw.epoch !== 'number' || typeof raw.prevHash !== 'string' || !Array.isArray(raw.members) || !Array.isArray(raw.bots)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  const revoked = raw.revokedCertIds === undefined ? undefined : parseRevokedIds(raw.revokedCertIds)
  return {
    roomId,
    title: raw.title,
    epoch: raw.epoch,
    prevHash: raw.prevHash,
    members: raw.members.map((member) => parseMember(member)),
    bots: raw.bots.map((bot) => parseBot(bot)),
    ...(revoked && revoked.length > 0 ? { revokedCertIds: revoked } : {})
  }
}

function parseMember(raw: unknown): RoomMember {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  const keys = Object.keys(raw)
  const allowed = ['peerId', 'role', 'joinedEpoch', 'signPub']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  }
  if (typeof raw.peerId !== 'string' || (raw.role !== 'admin' && raw.role !== 'member') || typeof raw.joinedEpoch !== 'number' || typeof raw.signPub !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  }
  return { peerId: raw.peerId, role: raw.role, joinedEpoch: raw.joinedEpoch, signPub: raw.signPub }
}

function parseBot(raw: unknown): RoomBot {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  if (Object.hasOwn(raw, 'sessionId') || Object.hasOwn(raw, 'hermesSessionKey') || Object.hasOwn(raw, 'accountId') || Object.hasOwn(raw, 'botId')) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot carries a forbidden field')
  }
  const keys = Object.keys(raw)
  const allowed = ['botRef', 'ownerPeerId', 'displayName', 'certId']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  }
  if (typeof raw.botRef !== 'string' || typeof raw.ownerPeerId !== 'string' || typeof raw.displayName !== 'string' || typeof raw.certId !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  }
  return { botRef: raw.botRef, ownerPeerId: raw.ownerPeerId, displayName: raw.displayName, certId: raw.certId }
}

function parseMessage(raw: unknown, roomId: string): StoredRoomMessage {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  if (
    typeof raw.id !== 'string'
    || raw.roomId !== roomId
    || typeof raw.epoch !== 'number'
    || typeof raw.lamport !== 'number'
    || typeof raw.from !== 'string'
    || typeof raw.body !== 'string'
    || typeof raw.at !== 'number'
    || (raw.direction !== 'in' && raw.direction !== 'out')
  ) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.certId !== undefined && typeof raw.certId !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.hop !== undefined && (typeof raw.hop !== 'number' || !Number.isSafeInteger(raw.hop))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.botName !== undefined && typeof raw.botName !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  return {
    id: raw.id,
    roomId,
    epoch: raw.epoch,
    lamport: raw.lamport,
    from: raw.from,
    body: raw.body,
    at: raw.at,
    direction: raw.direction,
    ...(typeof raw.certId === 'string' ? { certId: raw.certId } : {}),
    ...(typeof raw.hop === 'number' ? { hop: raw.hop } : {}),
    ...(typeof raw.botName === 'string' ? { botName: raw.botName } : {})
  }
}

function parseBotHop(raw: unknown, messages: StoredRoomMessage[]): number {
  if (raw !== undefined && (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot hop is invalid')
  }
  if (typeof raw === 'number') return raw
  let hop = 0
  for (const message of messages) {
    hop = message.hop === undefined ? 0 : Math.max(hop, message.hop)
  }
  return hop
}

function parseRevokedIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  return [...raw]
}

function parseConflict(raw: unknown): StoredConflict | null {
  if (raw === null) return null
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  const keys = Object.keys(raw)
  const allowed = ['epoch', 'keptHash', 'otherHash', 'at']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  }
  if (typeof raw.epoch !== 'number' || typeof raw.keptHash !== 'string' || typeof raw.otherHash !== 'string' || typeof raw.at !== 'number') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  }
  return { epoch: raw.epoch, keptHash: raw.keptHash, otherHash: raw.otherHash, at: raw.at }
}

function assertRoom(room: StoredRoom): void {
  if (room.messages.length > MESSAGE_MAX) {
    room.messages.splice(0, room.messages.length - MESSAGE_MAX)
  }
  let ascending = true
  for (let index = 1; index < room.epochs.length; index += 1) {
    if (room.epochs[index - 1]!.epoch >= room.epochs[index]!.epoch) {
      ascending = false
      break
    }
  }
  if (ascending) return
  const epochs = [...room.epochs].sort((a, b) => a.epoch - b.epoch)
  const seenEpochs = new Set<number>()
  for (const epoch of epochs) {
    if (seenEpochs.has(epoch.epoch)) {
      throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is duplicated')
    }
    seenEpochs.add(epoch.epoch)
  }
  room.epochs = epochs
}

const ROOM_KEYS_WITH_HOP = [
  'roomId',
  'anchorEpoch',
  'joinedEpoch',
  'lamport',
  'botHop',
  'muted',
  'archived',
  'left',
  'conflict',
  'rosterAck',
  'epochs',
  'messages'
] as const
const ROOM_KEYS_WITHOUT_HOP = ROOM_KEYS_WITH_HOP.filter((key) => key !== 'botHop')

interface CachedRoomMessages {
  array: StoredRoomMessage[]
  refs: StoredRoomMessage[]
  fragments: string[]
  head: number
  json: string
  depth: number
}

const MESSAGES_OPEN = '[\n      '
const MESSAGES_SEP = ',\n      '
const MESSAGES_CLOSE = '\n    ]'
/** Rebuild from fragments periodically so V8 concatenation ropes stay shallow. */
const MESSAGES_MAX_DEPTH = 64

const roomMessagesJson = new WeakMap<StoredRoom, CachedRoomMessages>()

/**
 * Byte-for-byte identical to `JSON.stringify({ version: 1, room }, null, 2)`.
 * Reuses cached message fragments so roster-only saves and small appends do not
 * re-serialize all 2,000 transcript rows. Falls back to `JSON.stringify` if a
 * room ever carries non-canonical keys or prototypes.
 */
function serializeRoomFile(room: StoredRoom): string {
  if (!hasCanonicalRoomShape(room)) return JSON.stringify({ version: 1, room }, null, 2)
  const head = JSON.stringify({
    roomId: room.roomId,
    anchorEpoch: room.anchorEpoch,
    joinedEpoch: room.joinedEpoch,
    lamport: room.lamport,
    ...(room.botHop !== undefined ? { botHop: room.botHop } : {}),
    muted: room.muted,
    archived: room.archived,
    left: room.left,
    conflict: room.conflict,
    rosterAck: room.rosterAck
  }, null, 2)
  const epochs = JSON.stringify(room.epochs, null, 2).replace(/\n/g, '\n    ')
  return '{\n  "version": 1,\n  "room": {\n  '
    + head.slice(2, -2).replace(/\n/g, '\n  ')
    + ',\n    "epochs": '
    + epochs
    + ',\n    "messages": '
    + serializeRoomMessages(room)
    + '\n  }\n}'
}

function messageFragment(message: StoredRoomMessage): string {
  return JSON.stringify(message, null, 2).replace(/\n/g, '\n      ')
}

function serializeRoomMessages(room: StoredRoom): string {
  const messages = room.messages
  const length = messages.length
  const cached = roomMessagesJson.get(room)
  if (!cached || cached.array !== messages) {
    return rebuildRoomMessages(room, 0, length)
  }
  const prevLength = cached.fragments.length - cached.head
  const first = length > 0 ? messages[0] : undefined
  const last = length > 0 ? messages[length - 1] : undefined
  if (
    length === prevLength
    && (length === 0 || (first === cached.refs[cached.head] && last === cached.refs[cached.fragments.length - 1]))
  ) {
    return cached.json
  }
  const minLength = Math.min(prevLength, length)
  let removed = 0
  while (removed < minLength && cached.refs[cached.head + removed] !== first) removed += 1
  const kept = prevLength - removed
  const appended = length - kept
  const tailMatches = appended === 0
    ? last === cached.refs[cached.fragments.length - 1]
    : messages[kept - 1] === cached.refs[cached.fragments.length - 1]
  if (
    removed >= prevLength
    || appended < 0
    || kept <= 0
    || !tailMatches
    || cached.depth >= MESSAGES_MAX_DEPTH
  ) {
    return rebuildRoomMessages(room, 0, length)
  }
  let cut = MESSAGES_OPEN.length
  for (let index = 0; index < removed; index += 1) {
    cut += cached.fragments[cached.head + index]!.length + MESSAGES_SEP.length
  }
  const middle = cached.json.slice(cut, cached.json.length - MESSAGES_CLOSE.length)
  const tail: string[] = new Array(appended)
  for (let index = 0; index < appended; index += 1) {
    const message = messages[kept + index]!
    cached.refs.push(message)
    tail[index] = messageFragment(message)
  }
  if (appended > 0) {
    for (const fragment of tail) cached.fragments.push(fragment)
  }
  cached.head += removed
  cached.json = MESSAGES_OPEN + middle + (appended > 0 ? MESSAGES_SEP + tail.join(MESSAGES_SEP) : '') + MESSAGES_CLOSE
  cached.depth += 1
  if (cached.head >= 1024) {
    cached.refs = cached.refs.slice(cached.head)
    cached.fragments = cached.fragments.slice(cached.head)
    cached.head = 0
  }
  return cached.json
}

function rebuildRoomMessages(room: StoredRoom, from: number, to: number): string {
  const refs = room.messages.slice(from, to)
  const fragments = refs.map(messageFragment)
  const json = fragments.length === 0 ? '[]' : MESSAGES_OPEN + fragments.join(MESSAGES_SEP) + MESSAGES_CLOSE
  roomMessagesJson.set(room, { array: room.messages, refs, fragments, head: 0, json, depth: 0 })
  return json
}

function hasCanonicalRoomShape(room: StoredRoom): boolean {
  const proto: unknown = Object.getPrototypeOf(room)
  if (proto !== Object.prototype && proto !== null) return false
  const expected = room.botHop !== undefined ? ROOM_KEYS_WITH_HOP : ROOM_KEYS_WITHOUT_HOP
  const keys = Object.keys(room)
  if (keys.length !== expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (keys[index] !== expected[index]) return false
  }
  return Array.isArray(room.epochs) && Array.isArray(room.messages)
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is unreadable', { cause: error })
  }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
