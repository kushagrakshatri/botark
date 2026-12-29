/**
 * Zero-Server Local / Tailscale Companion Sync Bridge for BotArk iOS.
 *
 * Runs strictly inside BotArk Desktop (opt-in, no cloud relay server):
 * - Discovers LAN Wi-Fi & Tailscale IPv4 addresses automatically
 * - Issues short-lived 256-bit QR pairing tokens (`botark://pair?...`)
 * - Authenticates paired iOS devices with SHA-256 hashed Bearer tokens stored in `mobile-sync-devices.json` (`0600`)
 * - Streams live workspace snapshots, message deltas, tool calls, typing, status & approvals over WebSocket
 * - Relays iOS user sends / stop / new-session / approval decisions into BotArk Desktop's native adapters
 * - Optionally exports AES-256-GCM encrypted Hermes direct-connect credentials (or standalone `.botark-sync` AirDrop bundle)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  overlayTeamStateOnMobileRoom,
  overlayTeamStatesOnMobileRooms
} from '../team/projection'
import { KeyedThrottler } from '../team/throttle'
import type { TeamRoomState } from '@shared/teamEngine'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import {
  applyMobileSnapshotPatch,
  buildPairingUri,
  isMobileSurfaceSection,
  MOBILE_HARK_STYLESHEET_MAX_BYTES,
  MOBILE_LIVE_RUNS_MAX_ENTRIES,
  MOBILE_ROOM_CONCLUSION_MESSAGE_ID_MAX_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS,
  MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_LIVE_RUNS_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES,
  mobilePlatformsForCapabilities,
  sanitizeMobileSyncJson,
  serverCapabilitiesForMobileClient,
  stripDecisionsFromApprovalList,
  stripDecisionsFromMobileSnapshot,
  stripDecisionsFromMobileSnapshotPatch,
  stripLiveRunsFromMobileSnapshot,
  stripLiveRunsFromMobileSnapshotPatch,
  stripRoomMemoryFromMobileSnapshot,
  stripRoomMemoryFromMobileSnapshotPatch,
  stripSecretInputFromDecisionList,
  stripSecretInputFromMobileSnapshot,
  stripSecretInputFromMobileSnapshotPatch,
  stripUnsupportedPlatformsFromMobileSnapshot,
  validateMobileDecisionDecideInput,
  validateMobileDotGoalInput,
  validateMobileExecuteIdeaCardInput,
  validateMobileGrokScheduleToggleInput,
  validateMobileHarkCardActionInput,
  validateMobileHarkPanelAppInput,
  validateMobileHarkStyleSheetInput,
  validateMobileManageId,
  validateMobileMuseFeedActionInput,
  validateMobileRoomCreateInput,
  validateMobileRoomPinInput,
  validateMobileRoomRenameInput,
  validateMobileSurfaceFilePreviewInput,
  type DirectHermesCredential,
  type MobileBridgeLiveEvent,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileDotGoalCommand,
  type MobileDotGoalResult,
  type MobileExecuteIdeaCardCommand,
  type MobileExecuteIdeaCardResult,
  type MobileGrokScheduleToggleCommand,
  type MobileGrokScheduleToggleResult,
  type MobileHarkCardActionCommand,
  type MobileHarkCardActionResult,
  type MobileHarkPanelAppCommand,
  type MobileHarkPanelAppResult,
  type MobileHarkStyleSheetCommand,
  type MobileHarkStyleSheetResult,
  type MobileLiveRunStopResult,
  type MobileManageCommand,
  type MobileManageResult,
  type MobileMuseFeedActionCommand,
  type MobileMuseFeedActionResult,
  type MobilePlatformId,
  type MobilePromptTemplate,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSurfaceFilePreviewCommand,
  type MobileSurfaceFilePreviewKind,
  type MobileSurfaceFilePreviewResult,
  type MobileSurfacesCommand,
  type MobileSurfacesResult,
  type MobileSyncedDecision,
  type MobileSyncedLiveRun,
  type MobileSyncedRoom,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch,
  type PairedMobileDeviceView
} from '@shared/mobileSync'
import { capUtf8String } from '@shared/harkHomeCards'
import {
  fetchHarkStyleSheet,
  HARK_STYLESHEET_TIMEOUT_MS,
  HarkPanelFetchError
} from '../hark/harkPanelFetch'
import {
  clampTranscriptContentBytes,
  isTranscriptExportFormat,
  sanitizeExportFilename,
  transcriptExportMimeType,
  type TranscriptExportFormat
} from '@shared/transcriptExport'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { sanitizeMobilePromptTemplates } from './mobilePromptTemplates'
import {
  encryptAesGcmCombined,
  fingerprintFromKey,
  generateAes256KeyBase64Url,
  generateRandomToken,
  safeEqualText,
  sha256Hex
} from './mobileSyncCrypto'
import { MobileSnapshotJsonEncoder } from './snapshotJson'

const DEFAULT_PORT = 19472
const PAIR_TTL_MS = 10 * 60 * 1000
const MAX_BODY_BYTES = 16 * 1024 * 1024
const DEVICE_SEEN_UPDATE_MS = 60_000
export const SEND_RETRY_TTL_MS = 2 * 60 * 1000
const SEND_ACK_TIMEOUT_MS = 5_000
const SURFACES_TIMEOUT_MS = 12_000
const MAX_SEND_RECORDS = 512
const MAX_ROOM_CREATE_RECORDS = 256
const MAX_CONCLUSION_RECORDS = 256
const MAX_DECISION_RECORDS = 256
const RESOLVED_DECISION_TTL_MS = 10 * 60 * 1000
const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024
const HEARTBEAT_INTERVAL_MS = 15_000
const WS_HEARTBEAT_PAYLOAD = 'botark'

/** Lazily UTF-8 encoded once per distinct outbound frame and shared across fan-out sockets. */
interface OutboundFrame {
  text: string
  bytes?: Buffer
}

interface ClientSocket {
  deviceId: string
  awaitingPong: boolean
  /** Consecutive heartbeat intervals without a pong (mobile sleep/background tolerance). */
  missedPongs: number
  ready: boolean
  supportsSnapshotPatch: boolean
  /**
   * Advertised `orca-platform-v1`: this client's platform enum decodes
   * `'orca'`. Clients without it get Orca stripped from every snapshot,
   * never receive snapshot patches (a patch could reintroduce Orca
   * entries), and never receive live events for Orca bots/accounts.
   */
  supportsOrcaPlatform: boolean
  /**
   * Advertised `extended-platforms-v1`: this client's platform enum decodes
   * `'qwen'`, `'doubao'`, `'today'`, `'gemini'`, and `'gemini-web'`. Same
   * gating rules as `supportsOrcaPlatform`.
   */
  supportsExtendedPlatforms: boolean
  /** Advertised `room-memory-v1`: receives compact `room.memory` and `room.promptBudget`. */
  supportsRoomMemory: boolean
  /** Advertised `room-create-v1`: receives desktop server capabilities in snapshots. */
  supportsRoomCreate: boolean
  /** Advertised `decisions-v1`: receives unified decisions and enriched approval option metadata. */
  supportsDecisions: boolean
  /** Advertised `secret-input-v1`: receives masked secret-input decision metadata. */
  supportsSecretInput: boolean
  /** Advertised `live-runs-v1`: receives `activeRuns` in snapshots and patches. */
  supportsLiveRuns: boolean
}

/** Per-client decode/render capabilities that shape snapshot and live-event payloads. */
interface ClientPayloadCapabilities {
  supportsOrcaPlatform?: boolean
  supportsExtendedPlatforms?: boolean
  supportsRoomMemory?: boolean
  supportsDecisions?: boolean
  supportsSecretInput?: boolean
  supportsLiveRuns?: boolean
}

/** Parses a `caps=a,b` query value into a capability set. */
function parseCapabilities(raw: string | null | undefined): Set<string> {
  return new Set(
    (raw || '')
      .split(',')
      .map((cap) => cap.trim())
      .filter(Boolean)
  )
}

/** Bounds `activeRuns` on the wire while keeping the original reference when already within the cap. */
function capActiveRuns(runs: readonly MobileSyncedLiveRun[] | undefined): MobileSyncedLiveRun[] | undefined {
  if (runs === undefined) return undefined
  return runs.length > MOBILE_LIVE_RUNS_MAX_ENTRIES
    ? runs.slice(0, MOBILE_LIVE_RUNS_MAX_ENTRIES)
    : (runs as MobileSyncedLiveRun[])
}

function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

interface PendingSend {
  fingerprint: string
  result?: MobileSendResult
  waiters: Set<(result: MobileSendResult) => void>
  expiresAt: number
}

interface PendingRoomCreate {
  fingerprint: string
  result?: MobileRoomCreateResult
  waiters: Set<(result: MobileRoomCreateResult) => void>
  expiresAt: number
}

interface PendingConclusion {
  fingerprint: string
  result?: MobileRoomSendConclusionResult
  waiters: Set<(result: MobileRoomSendConclusionResult) => void>
  expiresAt: number
}

interface PendingDecision {
  fingerprint: string
  result?: MobileDecisionDecideResult
  waiters: Set<(result: MobileDecisionDecideResult) => void>
  expiresAt: number
}

interface StoredDeviceRecord {
  deviceId: string
  deviceName: string
  deviceModel?: string
  tokenHash: string
  pairedAtMs: number
  lastSeenAtMs: number
}

interface StoredDeviceFile {
  devices: StoredDeviceRecord[]
}

export interface MobileSyncServerOptions {
  storePath?: string
  defaultPort?: number
  hostName?: string
  appVersion?: string
  getDirectCredentials?: () => DirectHermesCredential[]
  onCommand?: (command: MobileRelayCommand) => void
  onSendMessage?: (command: MobileSendCommand) => Promise<MobileSendResult>
  onSendRoomMessage?: (command: MobileRoomSendCommand) => Promise<MobileSendResult>
  onCreateRoom?: (command: MobileRoomCreateCommand) => Promise<MobileRoomCreateResult>
  onSendConclusion?: (command: MobileRoomSendConclusionCommand) => Promise<MobileRoomSendConclusionResult>
  onDecideDecision?: (command: MobileDecisionDecideCommand) => Promise<MobileDecisionDecideResult>
  /** Stop an in-flight run via the liveness-checked desktop abort path (`POST /live-runs/:runId/stop`). */
  onStopLiveRun?: (runId: string) => Promise<MobileLiveRunStopResult>
  /** Read-only prompt template library (`GET /prompt-templates`); absent/throwing yields an empty list. */
  listPromptTemplates?: () => readonly MobilePromptTemplate[]
  /** Optional main-process TeamEngine lookup so mobile rooms always reflect authoritative engine state. */
  getTeamRoomState?: (roomId: string) => TeamRoomState | null
  /** Render a whitelisted transcript export (`GET /bots/:id/export`, `GET /rooms/:id/export`). */
  onExportTranscript?: (command: MobileTranscriptExportCommand) => Promise<MobileTranscriptExportResult>
  /** Fetch normalized Workspace agent surfaces (`GET /api/mobile/v1/surfaces`). */
  onGetSurfaces?: (command: MobileSurfacesCommand) => Promise<MobileSurfacesResult>
  /** Execute a Muse Idea Card (`POST /api/mobile/v1/surfaces/idea-cards/execute`). */
  onExecuteIdeaCard?: (command: MobileExecuteIdeaCardCommand) => Promise<MobileExecuteIdeaCardResult>
  /** Preview a Muse/Hark/BotArk file or artifact (`GET /api/mobile/v1/surfaces/file-preview`). */
  onSurfaceFilePreview?: (command: MobileSurfaceFilePreviewCommand) => Promise<MobileSurfaceFilePreviewResult>
  /** Perform a Hark home card action (`POST /api/mobile/v1/surfaces/hark-card-action`). */
  onHarkCardAction?: (command: MobileHarkCardActionCommand) => Promise<MobileHarkCardActionResult>
  /** Load/invoke an interactive Hark panel app (`POST /api/mobile/v1/surfaces/hark-panel-app`). */
  onHarkPanelApp?: (command: MobileHarkPanelAppCommand) => Promise<MobileHarkPanelAppResult>
  /** Optional override for fetching a Hark widget stylesheet (`GET /api/mobile/v1/surfaces/hark-stylesheet`). */
  onHarkStyleSheet?: (command: MobileHarkStyleSheetCommand) => Promise<MobileHarkStyleSheetResult>
  /** Perform a Muse Feed or Ideas feedback action (`POST /api/mobile/v1/surfaces/muse-feed-action`). */
  onMuseFeedAction?: (command: MobileMuseFeedActionCommand) => Promise<MobileMuseFeedActionResult>
  /** Toggle a Grok automation or routine (`POST /api/mobile/v1/surfaces/grok-schedule-toggle`). */
  onGrokScheduleToggle?: (command: MobileGrokScheduleToggleCommand) => Promise<MobileGrokScheduleToggleResult>
  /** Set or clear Dot's Long-Term Goal (`POST /api/mobile/v1/surfaces/dot-goal`). */
  onDotGoal?: (command: MobileDotGoalCommand) => Promise<MobileDotGoalResult>
  /** Manage room/bot lifecycle (pin/rename/delete room, delete bot). */
  onManage?: (command: MobileManageCommand) => Promise<MobileManageResult>
  sendAckTimeoutMs?: number
  surfacesTimeoutMs?: number
  heartbeatIntervalMs?: number
  refreshSnapshot?: () => Promise<void>
  onStateChange?: (state: MobileSyncStateView) => void
}

export const MOBILE_SEND_UNCONFIRMED = {
  ok: false,
  status: 503,
  message: 'Desktop did not confirm that it queued the message'
} as const

export const MOBILE_ROOM_CREATE_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm room creation'
} as const

export const MOBILE_SEND_CONCLUSION_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm sending the conclusion'
} as const

export const MOBILE_DECISION_DECIDE_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the decision'
} as const

export const MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the transcript export'
} as const

export const MOBILE_SURFACES_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the surfaces request'
} as const

export const MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm executing the idea card'
} as const

export const MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the file preview request'
} as const

export const MOBILE_HARK_CARD_ACTION_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Hark card action'
} as const

export const MOBILE_HARK_PANEL_APP_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Hark panel app request'
} as const

export const MOBILE_HARK_STYLESHEET_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Hark stylesheet request'
} as const

export const MOBILE_MUSE_FEED_ACTION_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Muse feed action'
} as const

export const MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Grok schedule toggle'
} as const

export const MOBILE_DOT_GOAL_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the Dot goal update'
} as const

export const MOBILE_MANAGE_UNCONFIRMED = {
  ok: false,
  status: 503,
  code: 'unavailable',
  message: 'Desktop did not confirm the management action'
} as const

/**
 * Rank local IPv4 addresses for iPhone reachability:
 * 1. Primary LAN Wi-Fi (`en0` / `192.168.*` / `10.*` / `172.16-31.*`)
 * 2. Tailscale / CGNAT overlay (`100.64.0.0/10`)
 * Excludes loopback (`127.*`) and link-local (`169.254.*`).
 */
export function discoverReachableLanHosts(): string[] {
  const ifaces = networkInterfaces()
  const scored: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      const ip = entry.address
      if (!ip || seen.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) continue
      seen.add(ip)

      let score = 50
      if (name === 'en0' || name === 'Wi-Fi' || name === 'wlan0') score = 10
      else if (ip.startsWith('192.168.')) score = 20
      else if (ip.startsWith('10.')) score = 25
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score = 30
      else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ip)) score = 35 // Tailscale CGNAT
      scored.push({ ip, score })
    }
  }

  scored.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip))
  return scored.length > 0 ? scored.map((s) => s.ip) : ['127.0.0.1']
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = sanitizeMobileSyncJson(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('Payload too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON object expected')
  }
  return parsed as Record<string, unknown>
}

export class MobileSyncServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private lifecycle = Promise.resolve<unknown>(undefined)
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly teamBroadcastThrottler = new KeyedThrottler<void>(250, () => {
    this.broadcastSnapshot()
  })
  private port: number | null = null
  private hosts: string[] = []
  private pairToken: string | null = null
  private pairKey: string | null = null
  private pairExpiresAtMs: number | null = null
  private includeDirectCredentials = true
  private latestSnapshot: MobileWorkspaceSnapshot
  private botPlatformsRef: MobileWorkspaceSnapshot['bots'] | undefined
  private readonly botPlatformById = new Map<string, MobilePlatformId>()
  /** Cached filtered views of `latestSnapshot`, keyed by its identity. */
  private readonly filteredSnapshotCache = new Map<
    string,
    { source: MobileWorkspaceSnapshot; filtered: MobileWorkspaceSnapshot }
  >()
  private syncEpoch: string | undefined
  private syncRevision = 0
  private readonly snapshotJson = new MobileSnapshotJsonEncoder()
  private readonly legacySnapshotJson = new MobileSnapshotJsonEncoder()
  private readonly devices = new Map<string, StoredDeviceRecord>()
  private readonly sockets = new Map<WebSocket, ClientSocket>()
  private readonly sends = new Map<string, PendingSend>()
  private readonly roomCreates = new Map<string, PendingRoomCreate>()
  private readonly conclusionRequests = new Map<string, PendingConclusion>()
  private readonly decisionRequests = new Map<string, PendingDecision>()
  private readonly inFlightDecisions = new Map<
    string,
    { optionId: string; submissionDigest?: string; promise: Promise<MobileDecisionDecideResult> }
  >()
  /** In-memory negotiated capabilities per deviceId (from /pair, WS caps, or WS hello). */
  private readonly deviceNegotiatedCaps = new Map<string, Set<string>>()
  private readonly resolvedDecisions = new Map<string, { optionId: string; expiresAt: number }>()
  private readonly knownDecisionIds = new Map<string, number>()
  /** Metadata-only decisions recently pushed via live events, bridging the snapshot debounce window. */
  private readonly liveDecisionsById = new Map<string, { decision: MobileSyncedDecision; expiresAt: number }>()
  private readonly options: MobileSyncServerOptions
  private readonly hostLabel: string
  private readonly appVersion: string

  constructor(options: MobileSyncServerOptions = {}) {
    this.options = options
    this.hostLabel = (options.hostName || hostname() || 'BotArk Desktop').replace(/\.local$/i, '')
    this.appVersion = options.appVersion || '0.8.0'
    this.latestSnapshot = {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: this.hostLabel,
      selectedBotId: null,
      groups: [],
      bots: [],
      accounts: {},
      messages: {},
      approvals: {}
    }
    this.loadDevicesFromDisk()
  }

  private loadDevicesFromDisk(): void {
    if (!this.options.storePath) return
    const file = readJsonFile<StoredDeviceFile>(
      this.options.storePath,
      { devices: [] },
      (raw) => Boolean(raw) && typeof raw === 'object' && Array.isArray((raw as StoredDeviceFile).devices)
    )
    this.devices.clear()
    for (const rec of file.devices) {
      if (rec?.deviceId && rec?.tokenHash) {
        this.devices.set(rec.deviceId, rec)
      }
    }
  }

  private persistDevicesToDisk(): void {
    if (!this.options.storePath) return
    writeJsonAtomic(this.options.storePath, { devices: [...this.devices.values()] }, 0o600)
  }

  private emitState(): void {
    this.options.onStateChange?.(this.getState())
  }

  private authenticateToken(rawToken: string | null | undefined): StoredDeviceRecord | null {
    const clean = (rawToken ?? '').trim()
    if (!clean) return null
    const hash = sha256Hex(clean)
    for (const rec of this.devices.values()) {
      if (safeEqualText(rec.tokenHash, hash)) {
        const now = Date.now()
        if (now - rec.lastSeenAtMs >= DEVICE_SEEN_UPDATE_MS) {
          rec.lastSeenAtMs = now
          this.persistDevicesToDisk()
        }
        return rec
      }
    }
    return null
  }

  private authenticateRequest(req: IncomingMessage): StoredDeviceRecord | null {
    const auth = req.headers['authorization'] || ''
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return this.authenticateToken(auth.slice(7))
    }
    return null
  }

  private rotatePairingSecretsInternal(): void {
    this.pairToken = generateRandomToken(24)
    this.pairKey = generateAes256KeyBase64Url()
    this.pairExpiresAtMs = Date.now() + PAIR_TTL_MS
  }

  getState(): MobileSyncStateView {
    const connectedIds = new Set([...this.sockets.values()].map((client) => client.deviceId))
    const devices: PairedMobileDeviceView[] = [...this.devices.values()]
      .sort((a, b) => b.lastSeenAtMs - a.lastSeenAtMs)
      .map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        deviceModel: d.deviceModel,
        pairedAtMs: d.pairedAtMs,
        lastSeenAtMs: d.lastSeenAtMs,
        connected: connectedIds.has(d.deviceId)
      }))

    const running = Boolean(this.server && this.port)
    const fp = this.pairKey ? fingerprintFromKey(this.pairKey) : '--------'
    const pairUri =
      running && this.port && this.pairToken && this.pairKey && this.hosts.length > 0
        ? buildPairingUri({
            version: 1,
            hosts: this.hosts,
            port: this.port,
            token: this.pairToken,
            key: this.pairKey,
            name: this.hostLabel,
            fp
          })
        : null

    return {
      running,
      port: this.port,
      hosts: [...this.hosts],
      primaryHost: this.hosts[0] ?? null,
      hostName: this.hostLabel,
      fingerprint: fp,
      pairUri,
      pairExpiresAtMs: this.pairExpiresAtMs,
      includeDirectCredentials: this.includeDirectCredentials,
      devices
    }
  }

  start(): Promise<MobileSyncStateView> {
    return this.queueLifecycle(() => this.startListening())
  }

  stop(): Promise<MobileSyncStateView> {
    return this.queueLifecycle(() => this.stopListening())
  }

  private queueLifecycle(operation: () => Promise<MobileSyncStateView>): Promise<MobileSyncStateView> {
    const pending = this.lifecycle.then(operation)
    this.lifecycle = pending.catch(() => undefined)
    return pending
  }

  private async startListening(): Promise<MobileSyncStateView> {
    if (this.server && this.port) {
      this.hosts = discoverReachableLanHosts()
      if (!this.pairToken || !this.pairExpiresAtMs || Date.now() > this.pairExpiresAtMs) {
        this.rotatePairingSecretsInternal()
      }
      this.emitState()
      return this.getState()
    }

    this.hosts = discoverReachableLanHosts()
    this.rotatePairingSecretsInternal()

    const preferredPort = this.options.defaultPort ?? DEFAULT_PORT
    const srv = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })

    srv.on('upgrade', (req, socket, head) => {
      if (this.server !== srv) {
        socket.destroy()
        return
      }
      try {
        const u = new URL(req.url || '/', 'http://localhost')
        if (u.pathname !== '/api/mobile/v1/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
          socket.destroy()
          return
        }
        const tokenFromQuery = u.searchParams.get('token')
        const device = this.authenticateRequest(req) ?? this.authenticateToken(tokenFromQuery)
        if (!device) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
          socket.destroy()
          return
        }
        const caps = parseCapabilities(u.searchParams.get('caps'))
        wss.handleUpgrade(req, socket, head, (ws) => {
          void this.connectSocket(ws, device.deviceId, {
            supportsSnapshotPatch: caps.has(MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY),
            supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
            supportsExtendedPlatforms: caps.has(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY),
            supportsRoomMemory: caps.has(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY),
            supportsRoomCreate: caps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY),
            supportsDecisions: caps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
            supportsSecretInput: caps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY),
            supportsLiveRuns: caps.has(MOBILE_SYNC_LIVE_RUNS_CAPABILITY)
          })
        })
      } catch {
        socket.destroy()
      }
    })

    const listenOn = (p: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          srv.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          srv.off('error', onError)
          const addr = srv.address()
          resolve(typeof addr === 'object' && addr ? addr.port : p)
        }
        srv.once('error', onError)
        srv.once('listening', onListening)
        srv.listen(p, '0.0.0.0')
      })

    try {
      this.port = await listenOn(preferredPort)
    } catch {
      try {
        this.port = await listenOn(0)
      } catch (error) {
        wss.close()
        throw error
      }
    }

    this.server = srv
    this.wss = wss
    this.heartbeat = setInterval(() => {
      // Keep advertised hosts fresh when Wi-Fi/Tailscale addresses change.
      try {
        const nextHosts = discoverReachableLanHosts()
        if (nextHosts.join(',') !== this.hosts.join(',')) {
          this.hosts = nextHosts
          this.emitState()
        }
      } catch {
        /* ignore */
      }
      for (const [ws, client] of this.sockets) {
        if (ws.bufferedAmount >= MAX_WS_BUFFERED_BYTES) {
          this.dropSocket(ws)
          continue
        }
        if (ws.readyState !== WebSocket.OPEN) continue
        if (client.awaitingPong) {
          client.missedPongs += 1
          // Phones commonly sleep/background for >15s; only drop after 6 missed intervals (~90s).
          if (client.missedPongs >= 6) {
            this.dropSocket(ws)
            continue
          }
        }
        client.awaitingPong = true
        ws.ping(WS_HEARTBEAT_PAYLOAD, undefined, (error) => { if (error) this.dropSocket(ws) })
      }
    }, this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
    this.heartbeat.unref()
    this.emitState()
    return this.getState()
  }

  private async stopListening(): Promise<MobileSyncStateView> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    this.teamBroadcastThrottler.dispose()
    this.sockets.clear()
    if (this.wss) {
      for (const ws of this.wss.clients) ws.terminate()
      this.wss.close()
      this.wss = null
    }
    const server = this.server
    this.server = null
    this.port = null
    this.pairToken = null
    this.pairKey = null
    this.pairExpiresAtMs = null
    this.syncEpoch = undefined
    this.syncRevision = 0
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
    this.emitState()
    return this.getState()
  }

  rotatePairing(): MobileSyncStateView {
    this.hosts = discoverReachableLanHosts()
    this.rotatePairingSecretsInternal()
    this.emitState()
    return this.getState()
  }

  setIncludeDirectCredentials(enabled: boolean): MobileSyncStateView {
    this.includeDirectCredentials = Boolean(enabled)
    this.emitState()
    return this.getState()
  }

  revokeDevice(deviceId: string): MobileSyncStateView {
    const cleanId = (deviceId ?? '').trim()
    if (cleanId === '*') {
      this.devices.clear()
      this.deviceNegotiatedCaps.clear()
    } else if (cleanId) {
      this.devices.delete(cleanId)
      this.deviceNegotiatedCaps.delete(cleanId)
    }
    for (const [ws, client] of this.sockets) {
      if (cleanId !== '*' && client.deviceId !== cleanId) continue
      this.sockets.delete(ws)
      ws.close(4001, 'Revoked')
    }
    this.persistDevicesToDisk()
    this.emitState()
    return this.getState()
  }

  listSnapshotAccountIds(platformId: MobilePlatformId): string[] {
    const ordered: string[] = []
    const seen = new Set<string>()
    const push = (id: string | undefined) => {
      const trimmed = id?.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        ordered.push(trimmed)
      }
    }
    const accounts = Object.values(this.latestSnapshot.accounts ?? {})
    for (const acc of accounts) {
      if (acc?.platformId === platformId && (acc.status === 'online' || acc.status === 'busy')) {
        push(acc.id)
      }
    }
    for (const acc of accounts) {
      if (acc?.platformId === platformId) {
        push(acc.id)
      }
    }
    for (const bot of this.latestSnapshot.bots ?? []) {
      if (bot?.platformId === platformId) {
        push(bot.activeAccountId)
      }
    }
    return ordered
  }

  updateSnapshot(
    snapshot: MobileWorkspaceSnapshot,
    publish = true,
    sync?: { epoch?: string; revision?: number }
  ): void {
    const nextDecisions = snapshot.decisions?.map((decision) => {
      const resolved = this.resolvedDecisions.get(decision.id)
      if (resolved && resolved.expiresAt > Date.now() && decision.status === 'pending') {
        return { ...decision, status: 'resolved' as const, resolvedOptionId: resolved.optionId }
      }
      return decision
    })
    const activeRuns = capActiveRuns(snapshot.activeRuns)
    const rooms =
      snapshot.rooms !== undefined
        ? this.options.getTeamRoomState
          ? overlayTeamStatesOnMobileRooms(snapshot.rooms, this.options.getTeamRoomState)
          : snapshot.rooms
        : undefined
    this.latestSnapshot = {
      version: 1,
      updatedAtMs: Date.now(),
      hostName: this.hostLabel,
      selectedBotId: snapshot.selectedBotId,
      groups: snapshot.groups,
      bots: snapshot.bots,
      accounts: snapshot.accounts,
      messages: snapshot.messages,
      approvals: snapshot.approvals,
      ...(rooms !== undefined ? { rooms } : {}),
      ...(nextDecisions !== undefined ? { decisions: nextDecisions } : {}),
      ...(activeRuns !== undefined ? { activeRuns } : {})
    }
    this.syncEpoch = sync?.epoch
    this.syncRevision = sync?.revision ?? this.syncRevision + 1
    this.rememberKnownDecisions()
    if (publish) this.broadcastSnapshot()
  }

  applySnapshotPatch(patch: MobileWorkspaceSnapshotPatch): void {
    if (
      !patch ||
      typeof patch !== 'object' ||
      typeof patch.epoch !== 'string' ||
      !Number.isInteger(patch.baseRevision) ||
      !Number.isInteger(patch.revision) ||
      patch.revision <= patch.baseRevision
    ) {
      return
    }
    if (this.syncEpoch !== patch.epoch || this.syncRevision !== patch.baseRevision) {
      // The server restarted or missed a base snapshot; ask the renderer for a full resync.
      void this.options.refreshSnapshot?.()
      return
    }
    const cappedPatch = patch.activeRuns !== undefined
      ? { ...patch, activeRuns: capActiveRuns(patch.activeRuns)! }
      : patch
    const applied = applyMobileSnapshotPatch(this.latestSnapshot, cappedPatch)
    const decisions = applied.decisions?.map((decision) => {
      const resolved = this.resolvedDecisions.get(decision.id)
      if (resolved && resolved.expiresAt > Date.now() && decision.status === 'pending') {
        return { ...decision, status: 'resolved' as const, resolvedOptionId: resolved.optionId }
      }
      return decision
    })
    const overlaidRooms =
      applied.rooms !== undefined && this.options.getTeamRoomState
        ? overlayTeamStatesOnMobileRooms(applied.rooms, this.options.getTeamRoomState)
        : applied.rooms
    this.latestSnapshot = {
      ...applied,
      ...(overlaidRooms !== undefined ? { rooms: overlaidRooms } : {}),
      hostName: this.hostLabel,
      updatedAtMs: Date.now(),
      ...(decisions !== undefined ? { decisions } : {})
    }
    this.syncRevision = patch.revision
    this.rememberKnownDecisions()
    this.broadcastSnapshot(decisions !== undefined && cappedPatch.decisions ? { ...cappedPatch, decisions } : cappedPatch)
  }

  /** Push a main-process TeamEngine room state update to connected mobile clients (throttled ~250ms). */
  syncTeamRoomState(engineState: TeamRoomState): void {
    const rooms = this.latestSnapshot.rooms
    if (!rooms || rooms.length === 0) return
    const idx = rooms.findIndex(
      (r) => r.id === engineState.roomId && r.mode === 'team' && !r.coordinatorId
    )
    if (idx < 0) return
    const nextRoom = overlayTeamStateOnMobileRoom(rooms[idx]!, engineState)
    const nextRooms = [...rooms]
    nextRooms[idx] = nextRoom
    this.latestSnapshot = {
      ...this.latestSnapshot,
      rooms: nextRooms,
      updatedAtMs: Date.now()
    }
    this.teamBroadcastThrottler.push('snapshot', undefined)
  }

  /** Remove a deleted team room from the latest mobile snapshot immediately. */
  removeTeamRoom(roomId: string): void {
    const rooms = this.latestSnapshot.rooms
    if (!rooms || rooms.length === 0) return
    const nextRooms = rooms.filter((r) => r.id !== roomId)
    if (nextRooms.length === rooms.length) return
    this.latestSnapshot = {
      ...this.latestSnapshot,
      rooms: nextRooms,
      updatedAtMs: Date.now()
    }
    this.teamBroadcastThrottler.push('snapshot', undefined, { immediate: true })
  }

  private rememberKnownDecisions(): void {
    const now = Date.now()
    const expiresAt = now + RESOLVED_DECISION_TTL_MS
    for (const [id, exp] of this.knownDecisionIds) {
      if (exp <= now) this.knownDecisionIds.delete(id)
    }
    for (const decision of this.latestSnapshot.decisions ?? []) {
      this.knownDecisionIds.set(decision.id, expiresAt)
    }
    this.rememberLiveDecisions(this.latestSnapshot.decisions ?? [])
    for (const id of this.liveDecisionsById.keys()) {
      if ((this.latestSnapshot.decisions ?? []).some((d) => d.id === id)) {
        this.liveDecisionsById.delete(id)
      }
    }
    for (const [accountId, list] of Object.entries(this.latestSnapshot.approvals)) {
      const platformId = this.latestSnapshot.accounts[accountId]?.platformId ?? 'meta-muse'
      for (const approval of list) {
        this.knownDecisionIds.set(`approval:${platformId}:${accountId}:${approval.id}`, expiresAt)
        this.knownDecisionIds.set(`${platformId}:${accountId}:${approval.id}`, expiresAt)
        this.knownDecisionIds.set(`hermes:${accountId}:${approval.id}`, expiresAt)
        this.knownDecisionIds.set(`muse-sentinel:${accountId}:${approval.id}`, expiresAt)
      }
    }
    if (this.knownDecisionIds.size > MAX_DECISION_RECORDS * 2) {
      const excess = this.knownDecisionIds.size - MAX_DECISION_RECORDS * 2
      let removed = 0
      for (const id of this.knownDecisionIds.keys()) {
        this.knownDecisionIds.delete(id)
        if (++removed >= excess) break
      }
    }
  }

  private rememberLiveDecisions(decisions: readonly MobileSyncedDecision[]): void {
    const now = Date.now()
    const incomingIds = new Set(decisions.map((d) => d.id))
    for (const [id, entry] of this.liveDecisionsById) {
      if (entry.expiresAt <= now || !incomingIds.has(id)) this.liveDecisionsById.delete(id)
    }
    for (const decision of decisions) {
      if (decision.status !== 'pending' || this.resolvedDecisions.has(decision.id)) {
        this.liveDecisionsById.delete(decision.id)
        continue
      }
      this.liveDecisionsById.set(decision.id, { decision, expiresAt: now + RESOLVED_DECISION_TTL_MS })
    }
    while (this.liveDecisionsById.size > MAX_DECISION_RECORDS * 2) {
      const oldest = this.liveDecisionsById.keys().next().value
      if (oldest === undefined) break
      this.liveDecisionsById.delete(oldest)
    }
  }

  private rememberResolvedDecision(decisionId: string, optionId: string): void {
    const now = Date.now()
    this.resolvedDecisions.set(decisionId, { optionId, expiresAt: now + RESOLVED_DECISION_TTL_MS })
    if (!this.latestSnapshot.decisions) return
    let changed = false
    const decisions = this.latestSnapshot.decisions.map((decision) => {
      if (decision.id !== decisionId || decision.status === 'resolved') return decision
      changed = true
      return { ...decision, status: 'resolved' as const, resolvedOptionId: optionId }
    })
    if (changed) {
      this.latestSnapshot = { ...this.latestSnapshot, decisions }
      this.broadcastLiveEvent({ type: 'decisions', decisions })
    }
  }

  private evaluateDecisionRequest(
    decisionId: string,
    optionId: string,
    fallback?: { accountId?: string; approvalId?: string }
  ): MobileDecisionDecideResult | { ok: true; pending: MobileSyncedDecision } {
    const now = Date.now()
    for (const [id, entry] of this.resolvedDecisions) {
      if (entry.expiresAt <= now) this.resolvedDecisions.delete(id)
    }
    const remembered = this.resolvedDecisions.get(decisionId)
    if (remembered) {
      return remembered.optionId === optionId
        ? { ok: true, decisionId, optionId, status: 'resolved', alreadyResolved: true }
        : { ok: false, status: 409, code: 'already_resolved', message: 'Decision was already resolved with another option' }
    }

    let decision = (this.latestSnapshot.decisions ?? []).find((item) => item.id === decisionId)
    if (!decision) {
      const live = this.liveDecisionsById.get(decisionId)
      if (live && live.expiresAt > now) decision = live.decision
      else if (live) this.liveDecisionsById.delete(decisionId)
    }
    if (!decision && fallback?.accountId && fallback.approvalId) {
      const approval = this.latestSnapshot.approvals[fallback.accountId]?.find((a) => a.id === fallback.approvalId)
      if (approval) {
        const platformId = this.latestSnapshot.accounts[fallback.accountId]?.platformId ?? 'meta-muse'
        const rawOptions =
          approval.decisionOptionDetails?.map((o, index) => ({
            id: `${o.kind}${o.scope ? `:${o.scope}` : ''}` || `option_${index}`,
            label: o.label ?? o.kind,
            decision: o.kind
          })) ??
          approval.decisionOptions?.map((kind) => ({ id: kind, label: kind, decision: kind })) ??
          [
            { id: 'allow_once', label: 'Allow once', decision: 'allow_once' },
            { id: 'allow_session', label: 'Allow for this task', decision: 'allow_session' },
            { id: 'allow_always', label: 'Always allow', decision: 'allow_always' },
            { id: 'deny', label: 'Deny', decision: 'deny' }
          ]
        decision = {
          id: decisionId,
          source: platformId === 'hermes' ? 'hermes' : 'muse-sentinel',
          accountId: fallback.accountId,
          platformId,
          approvalId: approval.id,
          title: approval.title,
          createdAt: approval.createdAt ?? now,
          ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {}),
          status: /^(?:timed_out|expired)$/i.test(approval.status)
            ? 'expired'
            : /^(?:approved|allowed|denied|rejected|cancelled|canceled|resolved|decided)$/i.test(approval.status)
              ? 'resolved'
              : 'pending',
          options: rawOptions
        }
      }
    }

    if (!decision) {
      if (this.knownDecisionIds.has(decisionId)) {
        return { ok: false, status: 409, code: 'already_resolved', message: 'Decision is no longer pending' }
      }
      return { ok: false, status: 404, code: 'unknown_decision', message: 'Decision not found on the desktop' }
    }
    if (decision.status === 'expired' || (typeof decision.expiresAt === 'number' && decision.expiresAt <= now)) {
      return { ok: false, status: 410, code: 'decision_expired', message: 'This decision has expired' }
    }
    if (decision.status === 'resolved') {
      return decision.resolvedOptionId === optionId
        ? { ok: true, decisionId, optionId, status: 'resolved', alreadyResolved: true }
        : { ok: false, status: 409, code: 'already_resolved', message: 'Decision was already resolved' }
    }
    if (!decision.options.some((option) => option.id === optionId)) {
      return { ok: false, status: 400, code: 'invalid_option', message: 'Option is not valid for this decision' }
    }
    return { ok: true, pending: decision }
  }

  private recordDeviceCapabilities(
    deviceId: string,
    caps: { supportsDecisions?: boolean; supportsSecretInput?: boolean }
  ): void {
    if (!deviceId) return
    let set = this.deviceNegotiatedCaps.get(deviceId)
    if (!set) {
      set = new Set()
      this.deviceNegotiatedCaps.set(deviceId, set)
    }
    if (caps.supportsDecisions) set.add(MOBILE_SYNC_DECISIONS_CAPABILITY)
    if (caps.supportsDecisions && caps.supportsSecretInput) set.add(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
  }

  private async decideDecision(
    deviceId: string,
    decisionId: string,
    rawBody: unknown,
    fallback?: { accountId?: string; approvalId?: string }
  ): Promise<MobileDecisionDecideResult> {
    const parsed = validateMobileDecisionDecideInput(rawBody)
    if (!parsed.ok) {
      return { ok: false, status: 400, code: parsed.code, message: parsed.message }
    }
    const negotiated = this.deviceNegotiatedCaps.get(deviceId)
    if (!negotiated?.has(MOBILE_SYNC_DECISIONS_CAPABILITY)) {
      return { ok: false, status: 400, code: 'unavailable', message: 'This device has not negotiated decisions-v1' }
    }
    const { optionId, secretValue, secretScope, clientRequestId } = parsed
    const now = Date.now()
    for (const [id, entry] of this.decisionRequests) {
      if (entry.expiresAt <= now) this.decisionRequests.delete(id)
    }
    // Transient in-memory digest only: the plaintext value is never persisted or logged.
    const submissionDigest =
      secretValue !== undefined ? sha256Hex(JSON.stringify([optionId, secretValue, secretScope ?? null])) : undefined
    const fingerprint = sha256Hex(JSON.stringify([decisionId, optionId, secretScope ?? null, submissionDigest ?? null]))
    const key = clientRequestId ? JSON.stringify([deviceId, clientRequestId]) : undefined
    if (key) {
      const previous = this.decisionRequests.get(key)
      if (previous) {
        return previous.fingerprint === fingerprint
          ? this.waitForDecisionAcknowledgment(previous)
          : { ok: false, status: 409, code: 'duplicate_request', message: 'Request ID is already in use' }
      }
    }

    const evaluated = this.evaluateDecisionRequest(decisionId, optionId, fallback)
    if (!('pending' in evaluated)) return evaluated
    const pendingDecision = evaluated.pending
    const input = pendingDecision.secretInput
    const isSecretReplace = optionId === 'replace'
    const isSecretFill = optionId === 'fill' || isSecretReplace
    if (secretValue !== undefined || secretScope !== undefined || isSecretFill) {
      if (!input) {
        return { ok: false, status: 400, code: 'invalid_request', message: 'This decision does not accept a secret value' }
      }
      if (!negotiated.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)) {
        return { ok: false, status: 400, code: 'unavailable', message: 'Update the mobile app to submit secrets securely' }
      }
      const validSecretOption = isSecretReplace
        ? input.kind === 'allow' && input.delivery === 'vault'
        : optionId === 'fill' && input.kind === 'fill'
      if (!validSecretOption) {
        return { ok: false, status: 400, code: 'invalid_request', message: 'Secret value is only valid for fill or replace submissions' }
      }
      if (secretValue === undefined) {
        return { ok: false, status: 400, code: 'invalid_request', message: 'Secret value is required' }
      }
      if (secretScope !== undefined && (isSecretReplace || !input.allowsScope)) {
        return { ok: false, status: 400, code: 'invalid_request', message: 'This secret request does not accept a scope' }
      }
    }
    if (input && optionId !== 'cancel' && optionId !== input.kind && !(input.kind === 'allow' && isSecretReplace)) {
      return { ok: false, status: 400, code: 'invalid_option', message: 'Option is not valid for this secret request' }
    }
    if (input?.locked && optionId !== 'cancel') {
      return { ok: false, status: 503, code: 'unavailable', message: 'The DS Bot secrets store is locked' }
    }
    if (input?.readOnly) {
      return { ok: false, status: 503, code: 'unavailable', message: 'DS Bot is currently read-only' }
    }
    const dispatch = this.options.onDecideDecision
    if (!dispatch) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    }
    const command: MobileDecisionDecideCommand = {
      deviceId,
      decisionId,
      accountId: pendingDecision.accountId || fallback?.accountId || '',
      ...(pendingDecision.approvalId ?? fallback?.approvalId
        ? { approvalId: pendingDecision.approvalId ?? fallback?.approvalId }
        : {}),
      ...(pendingDecision.platformId ? { platformId: pendingDecision.platformId } : {}),
      optionId,
      ...(isSecretFill && secretValue !== undefined ? { secretValue } : {}),
      ...(isSecretFill && secretScope !== undefined ? { secretScope } : {}),
      ...(clientRequestId !== undefined ? { clientRequestId } : {})
    }

    const settleKeyedEntry = (entry: PendingDecision, entryKey: string, result: MobileDecisionDecideResult) => {
      if (result.ok || result === MOBILE_DECISION_DECIDE_UNCONFIRMED || result.status === 409 || result.status === 410) {
        entry.result = result
        entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
      } else {
        this.decisionRequests.delete(entryKey)
      }
      for (const waiter of entry.waiters) waiter(result)
    }

    const ensureKeyedEntry = (entryKey: string): PendingDecision => {
      const existing = this.decisionRequests.get(entryKey)
      if (existing) return existing
      if (this.decisionRequests.size >= MAX_DECISION_RECORDS) {
        const oldest = this.decisionRequests.keys().next().value
        if (oldest !== undefined) this.decisionRequests.delete(oldest)
      }
      const created: PendingDecision = { fingerprint, waiters: new Set(), expiresAt: Infinity }
      this.decisionRequests.set(entryKey, created)
      return created
    }

    // Per-decision lock across devices and requestIds: coalesce identical submissions
    // (same option and, for secret fills, same transient digest) and reject conflicts with 409.
    const inFlight = this.inFlightDecisions.get(decisionId)
    if (inFlight) {
      if (inFlight.optionId !== optionId || inFlight.submissionDigest !== submissionDigest) {
        return {
          ok: false,
          status: 409,
          code: 'already_resolved',
          message: 'Decision is already being resolved with another submission'
        }
      }
      if (!key) return inFlight.promise
      const entry = ensureKeyedEntry(key)
      if (entry.result || entry.waiters.size > 0) return this.waitForDecisionAcknowledgment(entry)
      void inFlight.promise.then((result) => settleKeyedEntry(entry, key, result))
      return this.waitForDecisionAcknowledgment(entry)
    }

    const startDispatch = (): Promise<MobileDecisionDecideResult> => {
      const promise = Promise.resolve()
        .then(() => dispatch(command))
        .catch((): MobileDecisionDecideResult => MOBILE_DECISION_DECIDE_UNCONFIRMED)
        .then((result) => {
          if (result.ok) this.rememberResolvedDecision(decisionId, optionId)
          return result
        })
      this.inFlightDecisions.set(decisionId, {
        optionId,
        ...(submissionDigest !== undefined ? { submissionDigest } : {}),
        promise
      })
      const cleanup = () => {
        if (this.inFlightDecisions.get(decisionId)?.promise === promise) {
          this.inFlightDecisions.delete(decisionId)
        }
      }
      void promise.then(cleanup, cleanup)
      return promise
    }

    if (!key) {
      return startDispatch()
    }

    const entry = ensureKeyedEntry(key)
    void startDispatch().then((result) => settleKeyedEntry(entry, key, result))
    return this.waitForDecisionAcknowledgment(entry)
  }

  private waitForDecisionAcknowledgment(entry: PendingDecision): Promise<MobileDecisionDecideResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileDecisionDecideResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_DECISION_DECIDE_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }

  private filterSnapshotForClient(
    source: MobileWorkspaceSnapshot,
    capabilities: ClientPayloadCapabilities
  ): MobileWorkspaceSnapshot {
    const {
      supportsOrcaPlatform = false,
      supportsExtendedPlatforms = false,
      supportsRoomMemory = false,
      supportsDecisions = false,
      supportsSecretInput = false,
      supportsLiveRuns = false
    } = capabilities
    const allPlatforms = supportsOrcaPlatform && supportsExtendedPlatforms
    if (
      allPlatforms &&
      supportsRoomMemory &&
      supportsDecisions &&
      supportsSecretInput &&
      supportsLiveRuns
    ) {
      return source
    }
    const kind = `${supportsOrcaPlatform ? 'orca' : 'no-orca'}:${
      supportsExtendedPlatforms ? 'ext' : 'no-ext'
    }:${supportsRoomMemory ? 'mem' : 'no-mem'}:${
      supportsDecisions ? (supportsSecretInput ? 'secrets' : 'decisions') : 'legacy'
    }:${supportsLiveRuns ? 'live' : 'no-live'}`
    const cached = this.filteredSnapshotCache.get(kind)
    if (cached?.source === source) return cached.filtered
    let filtered = allPlatforms
      ? source
      : stripUnsupportedPlatformsFromMobileSnapshot(
          source,
          mobilePlatformsForCapabilities({ supportsOrcaPlatform, supportsExtendedPlatforms })
        )
    if (!supportsDecisions) filtered = stripDecisionsFromMobileSnapshot(filtered)
    else if (!supportsSecretInput) filtered = stripSecretInputFromMobileSnapshot(filtered)
    if (!supportsRoomMemory) filtered = stripRoomMemoryFromMobileSnapshot(filtered)
    if (!supportsLiveRuns) filtered = stripLiveRunsFromMobileSnapshot(filtered)
    this.filteredSnapshotCache.set(kind, { source, filtered })
    return filtered
  }

  /** Snapshot as a client may see it: unsupported platforms, decisions, room memory, and live runs stripped unless advertised. */
  private snapshotForClient(capabilities: ClientPayloadCapabilities = {}): MobileWorkspaceSnapshot {
    return this.filterSnapshotForClient(this.latestSnapshot, capabilities)
  }

  /** Full-snapshot frame for one client (revision only for patch-capable clients, as before). */
  private encodeSnapshotForClient(client: ClientSocket): string {
    const encoder = client.supportsDecisions && client.supportsLiveRuns ? this.snapshotJson : this.legacySnapshotJson
    return encoder.encodeSnapshotEvent(
      this.snapshotForClient(client),
      client.supportsSnapshotPatch ? this.syncRevision : undefined,
      serverCapabilitiesForMobileClient(client)
    )
  }

  /** Patches are only safe when the client decodes every gated platform (Orca + extended). */
  private clientAcceptsPatches(client: ClientSocket): boolean {
    return client.supportsSnapshotPatch && client.supportsOrcaPlatform && client.supportsExtendedPlatforms
  }

  private patchForClient(
    patch: MobileWorkspaceSnapshotPatch,
    client: Pick<ClientSocket, 'supportsDecisions' | 'supportsSecretInput' | 'supportsRoomMemory' | 'supportsLiveRuns'>
  ): MobileWorkspaceSnapshotPatch {
    let outgoing = client.supportsDecisions ? patch : stripDecisionsFromMobileSnapshotPatch(patch)
    if (!client.supportsSecretInput) outgoing = stripSecretInputFromMobileSnapshotPatch(outgoing)
    if (!client.supportsRoomMemory) outgoing = stripRoomMemoryFromMobileSnapshotPatch(outgoing)
    if (!client.supportsLiveRuns) outgoing = stripLiveRunsFromMobileSnapshotPatch(outgoing)
    return outgoing
  }

  private broadcastSnapshot(patch?: MobileWorkspaceSnapshotPatch): void {
    const encodedByClientKind = new Map<string, OutboundFrame>()
    for (const [ws, client] of this.sockets) {
      if (!client.ready) continue
      // Clients without Orca or extended-platform capabilities always get a full
      // filtered snapshot: a patch could reintroduce bots/accounts/messages
      // their closed platform enum cannot decode.
      if (this.clientAcceptsPatches(client) && patch) {
        const kind = `patch:${client.supportsDecisions ? (client.supportsSecretInput ? 'secrets' : 'decisions') : 'legacy'}:${
          client.supportsRoomMemory ? 'mem' : 'no-mem'
        }:${client.supportsLiveRuns ? 'live' : 'no-live'}`
        let patchEncoded = encodedByClientKind.get(kind)
        if (patchEncoded === undefined) {
          const outgoing = this.patchForClient(patch, client)
          patchEncoded = { text: JSON.stringify({ type: 'snapshot_patch', patch: outgoing }) }
          encodedByClientKind.set(kind, patchEncoded)
        }
        this.sendWs(ws, patchEncoded)
      } else {
        const kind = `${client.supportsOrcaPlatform ? 'orca' : 'legacy'}:${
          client.supportsExtendedPlatforms ? 'ext' : 'no-ext'
        }:${client.supportsRoomMemory ? 'mem' : 'no-mem'}:${
          client.supportsSnapshotPatch ? 'versioned' : 'plain'
        }:${client.supportsRoomCreate ? 'room-create' : 'base'}:${
          client.supportsDecisions ? (client.supportsSecretInput ? 'secrets' : 'decisions') : 'no-decisions'
        }:${client.supportsLiveRuns ? 'live' : 'no-live'}`
        let encoded = encodedByClientKind.get(kind)
        if (encoded === undefined) {
          encoded = { text: this.encodeSnapshotForClient(client) }
          encodedByClientKind.set(kind, encoded)
        }
        this.sendWs(ws, encoded)
      }
    }
  }

  private platformOfBot(botId: string): MobilePlatformId | undefined {
    const bots = this.latestSnapshot.bots
    if (this.botPlatformsRef !== bots) {
      this.botPlatformById.clear()
      for (const bot of bots) {
        if (!this.botPlatformById.has(bot.id)) this.botPlatformById.set(bot.id, bot.platformId)
      }
      this.botPlatformsRef = bots
    }
    return this.botPlatformById.get(botId)
  }

  private platformOfAccount(accountId: string): MobilePlatformId | undefined {
    return this.latestSnapshot.accounts[accountId]?.platformId
  }

  /** True when a bot or account is known to live on a platform this client cannot decode. */
  private hasUnsupportedTarget(
    allowedPlatforms: ReadonlySet<MobilePlatformId>,
    botIds: readonly (string | undefined)[],
    accountIds: readonly (string | undefined)[]
  ): boolean {
    for (const botId of botIds) {
      if (!botId) continue
      const platform = this.platformOfBot(botId)
      if (platform !== undefined && !allowedPlatforms.has(platform)) return true
    }
    for (const accountId of accountIds) {
      if (!accountId) continue
      const platform = this.platformOfAccount(accountId)
      if (platform !== undefined && !allowedPlatforms.has(platform)) return true
    }
    return false
  }

  private isDecisionSupported(
    decision: MobileSyncedDecision,
    allowedPlatforms: ReadonlySet<MobilePlatformId>
  ): boolean {
    if (this.hasUnsupportedTarget(allowedPlatforms, [decision.botId], [decision.accountId])) return false
    // Applies to internal sources too (e.g. a room-targeted stop_run on a
    // Qwen-coordinated room carries platformId 'qwen' with no accountId/botId).
    return allowedPlatforms.has(decision.platformId)
  }

  /** True when a live event belongs only to bots/accounts on platforms this client cannot decode. */
  private isUnsupportedPlatformLiveEvent(
    event: MobileBridgeLiveEvent,
    allowedPlatforms: ReadonlySet<MobilePlatformId>
  ): boolean {
    switch (event.type) {
      case 'message_delta':
        return this.hasUnsupportedTarget(allowedPlatforms, [event.botId], [event.accountId])
      case 'message':
        return this.hasUnsupportedTarget(
          allowedPlatforms,
          [event.botId, event.message.botId],
          [event.message.accountId]
        )
      case 'typing':
        return this.hasUnsupportedTarget(allowedPlatforms, [event.botId], [])
      case 'status':
      case 'approvals':
        return this.hasUnsupportedTarget(allowedPlatforms, [], [event.accountId])
      case 'decisions':
        // Never drop the frame for decisions-v1 clients: filterLiveDecisions
        // shapes the per-client list (possibly empty) so stale cards clear
        // immediately when the only remaining decisions are on hidden platforms.
        return false
      case 'snapshot':
      case 'snapshot_patch':
        return false
    }
  }

  private filterLiveDecisions(
    decisions: readonly MobileSyncedDecision[],
    allowedPlatforms: ReadonlySet<MobilePlatformId>,
    supportsSecretInput = true
  ): MobileSyncedDecision[] {
    const platformFiltered = decisions.filter((decision) => this.isDecisionSupported(decision, allowedPlatforms))
    return supportsSecretInput ? platformFiltered : stripSecretInputFromDecisionList(platformFiltered)
  }

  broadcastLiveEvent(event: MobileBridgeLiveEvent): void {
    if (event.type === 'decisions') this.rememberLiveDecisions(event.decisions)
    const encodedByKind = new Map<string, OutboundFrame>()
    const unsupportedByPlatforms = new Map<ReadonlySet<MobilePlatformId>, boolean>()
    for (const [ws, client] of this.sockets) {
      if (!client.ready) continue
      if (event.type === 'decisions' && !client.supportsDecisions) continue
      const allowedPlatforms = mobilePlatformsForCapabilities(client)
      if (event.type === 'snapshot_patch') {
        // Same rule as broadcastSnapshot: no patch without Orca + extended platforms.
        if (!this.clientAcceptsPatches(client)) continue
      } else {
        let unsupported = unsupportedByPlatforms.get(allowedPlatforms)
        if (unsupported === undefined) {
          unsupported = this.isUnsupportedPlatformLiveEvent(event, allowedPlatforms)
          unsupportedByPlatforms.set(allowedPlatforms, unsupported)
        }
        if (unsupported) continue
      }
      if (event.type === 'snapshot') {
        const kind = `${client.supportsOrcaPlatform ? 'orca' : 'legacy'}:${
          client.supportsExtendedPlatforms ? 'ext' : 'no-ext'
        }:${client.supportsRoomMemory ? 'mem' : 'no-mem'}:${
          client.supportsRoomCreate ? 'room-create' : 'base'
        }:${client.supportsDecisions ? (client.supportsSecretInput ? 'secrets' : 'decisions') : 'no-decisions'}:${
          client.supportsLiveRuns ? 'live' : 'no-live'
        }`
        let encoded = encodedByKind.get(kind)
        if (encoded === undefined) {
          const capabilities = serverCapabilitiesForMobileClient(client)
          encoded = {
            text: JSON.stringify({
              ...event,
              snapshot: this.filterSnapshotForClient(event.snapshot, client),
              ...(capabilities ? { capabilities } : {})
            })
          }
          encodedByKind.set(kind, encoded)
        }
        this.sendWs(ws, encoded)
        continue
      }
      if (event.type === 'snapshot_patch') {
        const patchKind = `patch:${!client.supportsDecisions ? 'legacy' : client.supportsSecretInput ? 'secrets' : 'no-secrets'}:${
          client.supportsRoomMemory ? 'mem' : 'no-mem'
        }:${client.supportsLiveRuns ? 'live' : 'no-live'}`
        let encoded = encodedByKind.get(patchKind)
        if (encoded === undefined) {
          const outgoing = this.patchForClient(event.patch, client)
          encoded = { text: JSON.stringify({ ...event, patch: outgoing }) }
          encodedByKind.set(patchKind, encoded)
        }
        this.sendWs(ws, encoded)
        continue
      }
      if (event.type === 'approvals' && !client.supportsDecisions) {
        let encoded = encodedByKind.get('approvals:legacy')
        if (encoded === undefined) {
          encoded = { text: JSON.stringify({ ...event, pending: stripDecisionsFromApprovalList(event.pending) }) }
          encodedByKind.set('approvals:legacy', encoded)
        }
        this.sendWs(ws, encoded)
        continue
      }
      if (event.type === 'decisions') {
        const kind = `decisions:${client.supportsOrcaPlatform ? 'orca' : 'no-orca'}:${
          client.supportsExtendedPlatforms ? 'ext' : 'no-ext'
        }:${client.supportsSecretInput ? 'secrets' : 'no-secrets'}`
        let encoded = encodedByKind.get(kind)
        if (encoded === undefined) {
          encoded = {
            text: JSON.stringify({
              ...event,
              decisions: this.filterLiveDecisions(event.decisions, allowedPlatforms, client.supportsSecretInput)
            })
          }
          encodedByKind.set(kind, encoded)
        }
        this.sendWs(ws, encoded)
        continue
      }
      let encoded = encodedByKind.get('event')
      if (encoded === undefined) {
        encoded = { text: JSON.stringify(event) }
        encodedByKind.set('event', encoded)
      }
      this.sendWs(ws, encoded)
    }
  }

  private async connectSocket(
    ws: WebSocket,
    deviceId: string,
    capabilities: {
      supportsSnapshotPatch?: boolean
      supportsOrcaPlatform?: boolean
      supportsExtendedPlatforms?: boolean
      supportsRoomMemory?: boolean
      supportsRoomCreate?: boolean
      supportsDecisions?: boolean
      supportsSecretInput?: boolean
      supportsLiveRuns?: boolean
    } = {}
  ): Promise<void> {
    const client: ClientSocket = {
      deviceId,
      ready: false,
      awaitingPong: false,
      missedPongs: 0,
      supportsSnapshotPatch: Boolean(capabilities.supportsSnapshotPatch),
      supportsOrcaPlatform: Boolean(capabilities.supportsOrcaPlatform),
      supportsExtendedPlatforms: Boolean(capabilities.supportsExtendedPlatforms),
      supportsRoomMemory: Boolean(capabilities.supportsRoomMemory),
      supportsRoomCreate: Boolean(capabilities.supportsRoomCreate),
      supportsDecisions: Boolean(capabilities.supportsDecisions),
      supportsSecretInput: Boolean(capabilities.supportsDecisions && capabilities.supportsSecretInput),
      supportsLiveRuns: Boolean(capabilities.supportsLiveRuns)
    }
    this.recordDeviceCapabilities(deviceId, client)
    ws.on('error', () => this.dropSocket(ws))
    ws.on('close', () => {
      if (this.sockets.delete(ws)) this.emitState()
    })
    ws.on('pong', (payload) => {
      if (payload.toString() === WS_HEARTBEAT_PAYLOAD) {
        client.awaitingPong = false
        client.missedPongs = 0
      }
    })
    ws.on('message', (raw) => {
      if (!this.sockets.has(ws)) return
      // Any inbound traffic proves the phone is alive (some clients answer app-level ping only).
      client.awaitingPong = false
      client.missedPongs = 0
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; capabilities?: unknown }
        if (msg?.type === 'ping') {
          this.sendWs(ws, { text: JSON.stringify({ type: 'pong', ts: Date.now() }) })
        } else if (msg?.type === 'hello' && Array.isArray(msg.capabilities)) {
          // Capability upgrade after connect: resend a full snapshot in the
          // newly negotiated form (with Orca and/or a patch revision).
          let upgraded = false
          if (
            msg.capabilities.includes(MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY) &&
            !client.supportsSnapshotPatch
          ) {
            client.supportsSnapshotPatch = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY) &&
            !client.supportsOrcaPlatform
          ) {
            client.supportsOrcaPlatform = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY) &&
            !client.supportsExtendedPlatforms
          ) {
            client.supportsExtendedPlatforms = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY) &&
            !client.supportsRoomMemory
          ) {
            client.supportsRoomMemory = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_ROOM_CREATE_CAPABILITY) &&
            !client.supportsRoomCreate
          ) {
            client.supportsRoomCreate = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_DECISIONS_CAPABILITY) &&
            !client.supportsDecisions
          ) {
            client.supportsDecisions = true
            upgraded = true
          }
          if (
            client.supportsDecisions &&
            msg.capabilities.includes(MOBILE_SYNC_SECRET_INPUT_CAPABILITY) &&
            !client.supportsSecretInput
          ) {
            client.supportsSecretInput = true
            upgraded = true
          }
          if (
            msg.capabilities.includes(MOBILE_SYNC_LIVE_RUNS_CAPABILITY) &&
            !client.supportsLiveRuns
          ) {
            client.supportsLiveRuns = true
            upgraded = true
          }
          if (upgraded) this.recordDeviceCapabilities(client.deviceId, client)
          if (upgraded && client.ready) {
            this.sendWs(ws, { text: this.encodeSnapshotForClient(client) })
          }
        }
      } catch {
        /* ignore malformed client ping */
      }
    })
    // TCP keepalive so a vanished mobile NAT entry is detected even without app traffic.
    try {
      const rawSocket = (ws as unknown as { _socket?: import('node:net').Socket })._socket
      rawSocket?.setKeepAlive(true, 20_000)
      rawSocket?.setNoDelay?.(true)
    } catch {
      /* ignore */
    }
    this.sockets.set(ws, client)
    try {
      const device = this.devices.get(deviceId)
      if (device) {
        device.lastSeenAtMs = Date.now()
        this.persistDevicesToDisk()
      }
      this.emitState()
      await this.options.refreshSnapshot?.()
      if (this.sockets.get(ws) !== client) return
      client.ready = true
      this.sendWs(ws, { text: this.encodeSnapshotForClient(client) })
    } catch {
      this.dropSocket(ws)
    }
  }

  private dropSocket(ws: WebSocket): void {
    const removed = this.sockets.delete(ws)
    ws.terminate()
    if (removed) this.emitState()
  }

  private sendWs(ws: WebSocket, frame: OutboundFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return
    const bytes = (frame.bytes ??= Buffer.from(sanitizeMobileSyncJson(frame.text), 'utf8'))
    // A snapshot can include large inline files. Allow one large frame while
    // the write queue is empty and enforce the cap on subsequent queued data.
    const queued = ws.bufferedAmount
    if (queued > 0 && queued + bytes.byteLength >= MAX_WS_BUFFERED_BYTES) {
      this.dropSocket(ws)
      return
    }
    try {
      ws.send(bytes, { binary: false }, (error) => { if (error) this.dropSocket(ws) })
    } catch {
      this.dropSocket(ws)
    }
  }

  /**
   * Build an AES-256-GCM encrypted offline transfer bundle (`.botark-sync`)
   * so users can AirDrop it directly to BotArk iOS without even needing the same Wi-Fi LAN.
   */
  createOfflineEncryptedBundle(): { bundleJson: string; transferKey: string; fingerprint: string } {
    const transferKey = generateAes256KeyBase64Url()
    const fp = fingerprintFromKey(transferKey)
    const directCredentials = this.includeDirectCredentials
      ? (this.options.getDirectCredentials?.() ?? [])
      : []
    const innerPayload = JSON.stringify({
      version: 1,
      exportedAtMs: Date.now(),
      hostName: this.hostLabel,
      // No capability handshake on bundle import: strip Orca, extended
      // platforms, decisions, and room memory so older companion builds can
      // still decode the bundle (live sync re-adds each for clients that
      // advertise the matching capability).
      snapshot: this.snapshotForClient({}),
      directCredentials
    })
    const ciphertext = encryptAesGcmCombined(innerPayload, transferKey)
    const outer = {
      format: 'botark-sync-v1',
      cipher: 'AES-256-GCM',
      hostName: this.hostLabel,
      fingerprint: fp,
      exportedAtMs: Date.now(),
      payload: ciphertext
    }
    return {
      bundleJson: JSON.stringify(outer, null, 2),
      transferKey,
      fingerprint: fp
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    let searchParams = new URLSearchParams()
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      pathname = url.pathname
      searchParams = url.searchParams
    } catch {
      sendJson(res, 400, { ok: false, message: 'Bad URL' })
      return
    }

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/pair')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>BotArk Mobile Sync</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0d1117;color:#f8fafc;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}
.card{max-width:360px;background:#161b22;border:1px solid #30363d;border-radius:20px;padding:28px}</style></head><body><div class="card">
<h2>BotArk Mobile Sync is running</h2>
<p>To pair a phone, open Mobile Sync in BotArk Desktop settings. Scan the pairing QR code from the BotArk mobile app.</p>
</div></body></html>`)
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/ping') {
        const pingCaps = parseCapabilities(searchParams.get('caps'))
        sendJson(res, 200, {
          ok: true,
          app: 'botark',
          version: this.appVersion,
          hostName: this.hostLabel,
          fp: this.pairKey ? fingerprintFromKey(this.pairKey) : '',
          capabilities: [
            MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
            ...(pingCaps.has(MOBILE_SYNC_DECISIONS_CAPABILITY) ? [MOBILE_SYNC_DECISIONS_CAPABILITY] : [])
          ]
        })
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/pair') {
        const body = await readJsonBody(req)
        const token = typeof body['pairToken'] === 'string' ? body['pairToken'].trim() : ''
        if (
          !this.pairToken ||
          !this.pairKey ||
          !this.pairExpiresAtMs ||
          Date.now() > this.pairExpiresAtMs ||
          !safeEqualText(token, this.pairToken)
        ) {
          sendJson(res, 401, { ok: false, message: '配对码无效或已过期，请在电脑端刷新二维码重试' })
          return
        }

        const prefix = String(body.deviceModel || '').toLowerCase().includes('android') ? 'and' : 'ios'
        const deviceId = `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const deviceToken = generateRandomToken(32)
        const deviceName =
          typeof body['deviceName'] === 'string' && body['deviceName'].trim()
            ? body['deviceName'].trim().slice(0, 64)
            : 'iPhone'
        const deviceModel =
          typeof body['deviceModel'] === 'string' && body['deviceModel'].trim()
            ? body['deviceModel'].trim().slice(0, 64)
            : 'iOS'

        const now = Date.now()
        this.devices.set(deviceId, {
          deviceId,
          deviceName,
          deviceModel,
          tokenHash: sha256Hex(deviceToken),
          pairedAtMs: now,
          lastSeenAtMs: now
        })
        this.persistDevicesToDisk()

        // Encrypt direct-connect Hermes credentials with the ephemeral QR AES-256-GCM key when allowed
        let directCredentialsEnc: string | undefined
        if (this.includeDirectCredentials) {
          const creds = this.options.getDirectCredentials?.() ?? []
          if (creds.length > 0) {
            directCredentialsEnc = encryptAesGcmCombined(JSON.stringify(creds), this.pairKey)
          }
        }

        const fp = fingerprintFromKey(this.pairKey)
        // Rotate pairing token immediately after successful single-use pairing!
        this.rotatePairingSecretsInternal()
        this.emitState()

        await this.options.refreshSnapshot?.()
        if (!this.devices.has(deviceId)) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        // Include gated platforms, decisions, and room memory only when the
        // pairing client advertised them via `?caps=` (or a `capabilities`
        // body field); older builds send neither and get the filtered
        // snapshot they can decode.
        const pairCaps = parseCapabilities(searchParams.get('caps'))
        if (Array.isArray(body['capabilities'])) {
          for (const cap of body['capabilities']) {
            if (typeof cap === 'string') pairCaps.add(cap.trim())
          }
        }
        this.recordDeviceCapabilities(deviceId, {
          supportsDecisions: pairCaps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
          supportsSecretInput: pairCaps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
        })
        const serverCaps = serverCapabilitiesForMobileClient({
          supportsRoomCreate: pairCaps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY),
          supportsDecisions: pairCaps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
          supportsSecretInput: pairCaps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
        })
        sendJson(res, 200, {
          ok: true,
          deviceId,
          deviceToken,
          hostName: this.hostLabel,
          fp,
          snapshot: this.snapshotForClient({
            supportsOrcaPlatform: pairCaps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
            supportsExtendedPlatforms: pairCaps.has(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY),
            supportsRoomMemory: pairCaps.has(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY),
            supportsDecisions: pairCaps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
            supportsSecretInput: pairCaps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY),
            supportsLiveRuns: pairCaps.has(MOBILE_SYNC_LIVE_RUNS_CAPABILITY)
          }),
          ...(serverCaps ? { capabilities: serverCaps } : {}),
          ...(directCredentialsEnc ? { directCredentialsEnc } : {})
        })
        return
      }

      // All endpoints below require an authenticated paired device Bearer token
      const device = this.authenticateRequest(req)
      if (!device) {
        sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
        return
      }
      if (method === 'GET' && pathname === '/api/mobile/v1/snapshot') {
        await this.options.refreshSnapshot?.()
        if (this.devices.has(device.deviceId)) {
          // Gated platforms / room memory only for `?caps=` or
          // `X-Botark-Capabilities`; no caps (older builds) is the safe
          // filtered default.
          const caps = parseCapabilities(searchParams.get('caps'))
          const headerCaps = req.headers['x-botark-capabilities']
          if (typeof headerCaps === 'string') {
            for (const cap of parseCapabilities(headerCaps)) caps.add(cap)
          }
          this.recordDeviceCapabilities(device.deviceId, {
            supportsDecisions: caps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
            supportsSecretInput: caps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
          })
          const serverCaps = serverCapabilitiesForMobileClient({
            supportsRoomCreate: caps.has(MOBILE_SYNC_ROOM_CREATE_CAPABILITY),
            supportsDecisions: caps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
            supportsSecretInput: caps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
          })
          // Patch-capable clients fall back here after an epoch/revision gap;
          // returning the exact server tracker values lets them accept the next
          // continuous `snapshot_patch` instead of refetching on every patch.
          // Omitted without `snapshot-patch-v1` (legacy clients stay byte-identical)
          // or before an epoch exists.
          const includeSyncCursor =
            caps.has(MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY) && this.syncEpoch !== undefined
          sendJson(res, 200, {
            ok: true,
            snapshot: this.snapshotForClient({
              supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
              supportsExtendedPlatforms: caps.has(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY),
              supportsRoomMemory: caps.has(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY),
              supportsDecisions: caps.has(MOBILE_SYNC_DECISIONS_CAPABILITY),
              supportsSecretInput: caps.has(MOBILE_SYNC_SECRET_INPUT_CAPABILITY),
              supportsLiveRuns: caps.has(MOBILE_SYNC_LIVE_RUNS_CAPABILITY)
            }),
            ...(includeSyncCursor
              ? { snapshotRevision: this.syncRevision, snapshotEpoch: this.syncEpoch }
              : {}),
            ...(serverCaps ? { capabilities: serverCaps } : {})
          })
        } else {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
        }
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/prompt-templates') {
        if (!this.devices.has(device.deviceId)) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        sendJson(res, 200, { ok: true, templates: this.readPromptTemplates() })
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/surfaces') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const rawSection = searchParams.get('section')
        const section = rawSection === null || rawSection === '' ? 'all' : rawSection
        if (!isMobileSurfaceSection(section)) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: 'section must be "all", "home", "feed", "schedules", "files", or "memory"'
          })
          return
        }
        const result = await this.getSurfaces({ section })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, result)
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/idea-cards/execute') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileExecuteIdeaCardInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.executeIdeaCard(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, ...(result.message ? { message: result.message } : {}) })
        }
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/surfaces/file-preview') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const parsed = validateMobileSurfaceFilePreviewInput({
          provider: searchParams.get('provider'),
          accountId: searchParams.get('accountId'),
          agentId: searchParams.get('agentId'),
          path: searchParams.get('path'),
          artifactId: searchParams.get('artifactId'),
          name: searchParams.get('name'),
          mimeType: searchParams.get('mimeType')
        })
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.getSurfaceFilePreview(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, result)
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/hark-card-action') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileHarkCardActionInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.runHarkCardAction(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, ...(result.message ? { message: result.message } : {}) })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/hark-panel-app') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileHarkPanelAppInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.runHarkPanelApp(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, result: result.result })
        }
        return
      }

      if (method === 'GET' && pathname === '/api/mobile/v1/surfaces/hark-stylesheet') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const parsed = validateMobileHarkStyleSheetInput({ url: searchParams.get('url') })
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.getHarkStyleSheet(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, text: result.text })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/muse-feed-action') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileMuseFeedActionInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.runMuseFeedAction(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, {
            ok: true,
            ...(result.prompt !== undefined ? { prompt: result.prompt } : {}),
            ...(result.message ? { message: result.message } : {})
          })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/grok-schedule-toggle') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileGrokScheduleToggleInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.runGrokScheduleToggle(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, {
            ok: true,
            isEnabled: result.isEnabled,
            ...(result.message ? { message: result.message } : {})
          })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/surfaces/dot-goal') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileDotGoalInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.runDotGoal(parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, {
            ok: true,
            goal: result.goal,
            ...(result.message ? { message: result.message } : {})
          })
        }
        return
      }

      const liveRunStopMatch = /^\/api\/mobile\/v1\/live-runs\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && liveRunStopMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const runId = safeDecodePathSegment(liveRunStopMatch[1]!)
        if (runId === null) {
          sendJson(res, 404, { ok: false, code: 'run_not_found', message: 'Live run not found' })
          return
        }
        const stop = this.options.onStopLiveRun
        if (!stop) {
          sendJson(res, 503, { ok: false, code: 'unavailable', message: 'Desktop is unavailable' })
          return
        }
        const result = await stop(runId)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, stopped: result.stopped })
        }
        return
      }

      const botExportMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/export$/.exec(pathname)
      const roomExportMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/export$/.exec(pathname)
      if (method === 'GET' && (botExportMatch || roomExportMatch)) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const rawFormat = searchParams.get('format')
        const format = rawFormat === null || rawFormat === '' ? 'md' : rawFormat
        if (!isTranscriptExportFormat(format)) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: 'format must be "md" or "json"'
          })
          return
        }
        const targetId = safeDecodePathSegment((botExportMatch ?? roomExportMatch)![1]!)?.trim() ?? ''
        const caps = this.requestCapabilities(req, searchParams)
        const allowedPlatforms = mobilePlatformsForCapabilities({
          supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
          supportsExtendedPlatforms: caps.has(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY)
        })
        if (botExportMatch) {
          const platform = targetId ? this.platformOfBot(targetId) : undefined
          // A bot on a platform this client cannot decode is stripped from its snapshot; treat it as absent.
          if (!targetId || (platform !== undefined && !allowedPlatforms.has(platform))) {
            sendJson(res, 404, { ok: false, code: 'not_found', message: 'Bot not found' })
            return
          }
        } else if (!targetId) {
          sendJson(res, 404, { ok: false, code: 'not_found', message: 'Room not found' })
          return
        }
        const result = await this.exportTranscript({
          target: botExportMatch ? { kind: 'bot', botId: targetId } : { kind: 'room', roomId: targetId },
          format,
          allowedPlatforms: [...allowedPlatforms]
        })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, result)
        }
        return
      }

      const sendMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && sendMatch) {
        const botId = decodeURIComponent(sendMatch[1]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
        const rawAttachments = Array.isArray(body['attachments']) ? body['attachments'] : []
        const attachments: NonNullable<MobileSendCommand['attachments']> = []
        for (const item of rawAttachments.slice(0, 6)) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const name = typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : 'attachment'
          const mimeType =
            typeof rec['mimeType'] === 'string' && rec['mimeType'].trim()
              ? rec['mimeType'].trim()
              : 'application/octet-stream'
          const dataUrl = typeof rec['dataUrl'] === 'string' ? rec['dataUrl'].trim() : ''
          if (!dataUrl.startsWith('data:')) continue
          const size = typeof rec['size'] === 'number' && Number.isFinite(rec['size']) ? rec['size'] : undefined
          attachments.push({ name, mimeType, dataUrl, size })
        }
        if (!text && attachments.length === 0) {
          sendJson(res, 400, { ok: false, message: 'Message text or attachment is required' })
          return
        }
        const id = body['clientMessageId']
        if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
          sendJson(res, 400, { ok: false, message: 'Invalid client message ID' })
          return
        }
        const result = await this.queueSend(
          device.deviceId,
          {
            botId,
            text,
            clientMessageId: id ?? `mobile_${randomUUID()}`,
            ...(attachments.length > 0 ? { attachments } : {})
          },
          this.options.onSendMessage
        )
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, messageId: result.messageId, acceptedAt: Date.now() })
        }
        return
      }

      const stopMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && stopMatch) {
        const botId = decodeURIComponent(stopMatch[1]!)
        this.options.onCommand?.({ kind: 'stopGeneration', botId })
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'POST' && pathname === '/api/mobile/v1/rooms') {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let rawBody: Record<string, unknown>
        try {
          rawBody = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileRoomCreateInput(rawBody)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.createRoom(device.deviceId, parsed.command)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 201, {
            ok: true,
            roomId: result.roomId,
            ...(result.room ? { room: this.filterRoomForClient(result.room, this.requestCapabilities(req, searchParams)) } : {})
          })
        }
        return
      }

      const roomPinMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/pin$/.exec(pathname)
      if (method === 'POST' && roomPinMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = validateMobileManageId(safeDecodePathSegment(roomPinMatch[1]!))
        if (!roomId) {
          sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid room ID' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileRoomPinInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.manageEntity({
          kind: 'pinRoom',
          roomId,
          ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {})
        })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else if (result.kind === 'pinRoom') {
          sendJson(res, 200, { ok: true, roomId: result.roomId, pinned: result.pinned })
        } else {
          sendJson(res, 503, { ok: false, code: 'unavailable', message: MOBILE_MANAGE_UNCONFIRMED.message })
        }
        return
      }

      const roomRenameMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/rename$/.exec(pathname)
      if (method === 'POST' && roomRenameMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = validateMobileManageId(safeDecodePathSegment(roomRenameMatch[1]!))
        if (!roomId) {
          sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid room ID' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const parsed = validateMobileRoomRenameInput(body)
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
          return
        }
        const result = await this.manageEntity({ kind: 'renameRoom', roomId, title: parsed.title })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else if (result.kind === 'renameRoom') {
          sendJson(res, 200, { ok: true, roomId: result.roomId, title: result.title })
        } else {
          sendJson(res, 503, { ok: false, code: 'unavailable', message: MOBILE_MANAGE_UNCONFIRMED.message })
        }
        return
      }

      const roomDeleteMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)$/.exec(pathname)
      if (method === 'DELETE' && roomDeleteMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = validateMobileManageId(safeDecodePathSegment(roomDeleteMatch[1]!))
        if (!roomId) {
          sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid room ID' })
          return
        }
        const result = await this.manageEntity({ kind: 'deleteRoom', roomId })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else if (result.kind === 'deleteRoom') {
          sendJson(res, 200, { ok: true, roomId: result.roomId })
        } else {
          sendJson(res, 503, { ok: false, code: 'unavailable', message: MOBILE_MANAGE_UNCONFIRMED.message })
        }
        return
      }

      const botDeleteMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)$/.exec(pathname)
      if (method === 'DELETE' && botDeleteMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const botId = validateMobileManageId(safeDecodePathSegment(botDeleteMatch[1]!))
        if (!botId) {
          sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid bot ID' })
          return
        }
        const result = await this.manageEntity({ kind: 'deleteBot', botId })
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else if (result.kind === 'deleteBot') {
          sendJson(res, 200, { ok: true, botId: result.botId })
        } else {
          sendJson(res, 503, { ok: false, code: 'unavailable', message: MOBILE_MANAGE_UNCONFIRMED.message })
        }
        return
      }

      const roomSendMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && roomSendMatch) {
        const roomId = decodeURIComponent(roomSendMatch[1]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
        if (!text) {
          sendJson(res, 400, { ok: false, message: 'Message text is required' })
          return
        }
        const id = body['clientMessageId']
        if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
          sendJson(res, 400, { ok: false, message: 'Invalid client message ID' })
          return
        }
        const rawRoutingMode = body['routingMode']
        const routingMode =
          rawRoutingMode === 'auto' ||
          rawRoutingMode === 'continue' ||
          rawRoutingMode === 'team' ||
          rawRoutingMode === 'new_goal'
            ? rawRoutingMode
            : undefined
        const result = await this.queueSend(
          device.deviceId,
          {
            roomId,
            text,
            clientMessageId: id ?? `mobile_${randomUUID()}`,
            ...(routingMode ? { routingMode } : {})
          },
          this.options.onSendRoomMessage
        )
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, message: result.message })
        } else {
          sendJson(res, 200, { ok: true, messageId: result.messageId, acceptedAt: Date.now() })
        }
        return
      }

      const roomStopMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && roomStopMatch) {
        const roomId = decodeURIComponent(roomStopMatch[1]!)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        this.options.onCommand?.({ kind: 'stopRoom', roomId })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomGoalDoneMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/goal-done$/.exec(pathname)
      if (method === 'POST' && roomGoalDoneMatch) {
        const roomId = safeDecodePathSegment(roomGoalDoneMatch[1]!)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        if (!roomId) {
          sendJson(res, 400, { ok: false, message: 'Invalid room ID' })
          return
        }
        this.options.onCommand?.({ kind: 'markRoomGoalDone', roomId })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomGoalContinueMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/goal-continue$/.exec(pathname)
      if (method === 'POST' && roomGoalContinueMatch) {
        const roomId = safeDecodePathSegment(roomGoalContinueMatch[1]!)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        if (!roomId) {
          sendJson(res, 400, { ok: false, message: 'Invalid room ID' })
          return
        }
        this.options.onCommand?.({ kind: 'continueRoomGoal', roomId })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomPeerRetryMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/peers\/([^/]+)\/retry$/.exec(pathname)
      if (method === 'POST' && roomPeerRetryMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = safeDecodePathSegment(roomPeerRetryMatch[1]!)
        const botId = safeDecodePathSegment(roomPeerRetryMatch[2]!)
        if (!roomId || !botId) {
          sendJson(res, 400, { ok: false, message: 'Invalid room or bot ID' })
          return
        }
        this.options.onCommand?.({ kind: 'retryRoomPeer', roomId, botId })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomPeerSkipMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/peers\/([^/]+)\/skip$/.exec(pathname)
      if (method === 'POST' && roomPeerSkipMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = safeDecodePathSegment(roomPeerSkipMatch[1]!)
        const botId = safeDecodePathSegment(roomPeerSkipMatch[2]!)
        if (!roomId || !botId) {
          sendJson(res, 400, { ok: false, message: 'Invalid room or bot ID' })
          return
        }
        this.options.onCommand?.({ kind: 'skipRoomPeer', roomId, botId })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomApprovalMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/approval$/.exec(pathname)
      if (method === 'POST' && roomApprovalMatch) {
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        const roomId = safeDecodePathSegment(roomApprovalMatch[1]!)
        if (!roomId) {
          sendJson(res, 400, { ok: false, message: 'Invalid room ID' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const approvalId = typeof body['approvalId'] === 'string' ? body['approvalId'].trim() : ''
        const approved = body['approved']
        if (!approvalId || typeof approved !== 'boolean') {
          sendJson(res, 400, { ok: false, message: 'approvalId (non-empty string) and approved (boolean) are required' })
          return
        }
        if (body['option'] !== undefined && typeof body['option'] !== 'string') {
          sendJson(res, 400, { ok: false, message: 'option must be a string' })
          return
        }
        if (body['note'] !== undefined && typeof body['note'] !== 'string') {
          sendJson(res, 400, { ok: false, message: 'note must be a string' })
          return
        }
        const option = typeof body['option'] === 'string' && body['option'].trim() ? body['option'].trim() : undefined
        const note = typeof body['note'] === 'string' && body['note'].trim() ? body['note'].trim() : undefined
        this.options.onCommand?.({
          kind: 'resolveRoomApproval',
          roomId,
          approvalId,
          approved,
          ...(option ? { option } : {}),
          ...(note ? { note } : {})
        })
        sendJson(res, 200, { ok: true })
        return
      }

      const roomConclusionMatch = /^\/api\/mobile\/v1\/rooms\/([^/]+)\/send-conclusion$/.exec(pathname)
      if (method === 'POST' && roomConclusionMatch) {
        const roomId = decodeURIComponent(roomConclusionMatch[1]!)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: error instanceof Error ? error.message : 'Invalid JSON body'
          })
          return
        }
        const rawMessageId = body['messageId']
        const messageId = typeof rawMessageId === 'string' ? rawMessageId.trim() : ''
        if (!messageId || messageId.length > MOBILE_ROOM_CONCLUSION_MESSAGE_ID_MAX_CHARS) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: 'messageId must be a non-empty string'
          })
          return
        }
        // Optional idempotency key (body `clientRequestId` or `Idempotency-Key` header)
        // so retried requests never append a duplicate conclusion to the parent room.
        const headerKey = req.headers['idempotency-key']
        const rawRequestId = body['clientRequestId'] ?? (typeof headerKey === 'string' ? headerKey : undefined)
        if (
          rawRequestId !== undefined &&
          (typeof rawRequestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(rawRequestId))
        ) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_request',
            message: 'Invalid client request ID'
          })
          return
        }
        const result = await this.sendConclusion(device.deviceId, { roomId, messageId }, rawRequestId)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, { ok: true })
        }
        return
      }

      const newSessionMatch = /^\/api\/mobile\/v1\/bots\/([^/]+)\/new-session$/.exec(pathname)
      if (method === 'POST' && newSessionMatch) {
        const botId = decodeURIComponent(newSessionMatch[1]!)
        this.options.onCommand?.({ kind: 'newSession', botId })
        sendJson(res, 200, { ok: true })
        return
      }

      const decisionMatch = /^\/api\/mobile\/v1\/decisions\/([^/]+)\/decide$/.exec(pathname)
      if (method === 'POST' && decisionMatch) {
        const decisionId = decodeURIComponent(decisionMatch[1]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, code: 'unavailable', message: '设备未授权或已被电脑端移除' })
          return
        }
        const result = await this.decideDecision(device.deviceId, decisionId, body)
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
        } else {
          sendJson(res, 200, {
            ok: true,
            decisionId: result.decisionId,
            optionId: result.optionId,
            status: result.status,
            ...(result.alreadyResolved ? { alreadyResolved: true } : {})
          })
        }
        return
      }

      const approvalMatch = /^\/api\/mobile\/v1\/approvals\/([^/]+)\/([^/]+)$/.exec(pathname)
      if (method === 'POST' && approvalMatch) {
        const accountId = decodeURIComponent(approvalMatch[1]!)
        const approvalId = decodeURIComponent(approvalMatch[2]!)
        const body = await readJsonBody(req)
        if (!this.devices.has(device.deviceId) || !this.server) {
          sendJson(res, 401, { ok: false, message: '设备未授权或已被电脑端移除' })
          return
        }
        if (body['optionId'] !== undefined) {
          const account = this.latestSnapshot.accounts[accountId]
          const fallbackId = `approval:${account?.platformId ?? 'meta-muse'}:${accountId}:${approvalId}`
          const matched = (this.latestSnapshot.decisions ?? []).find(
            (d) => d.accountId === accountId && (d.approvalId === approvalId || d.id === approvalId || d.id === fallbackId)
          )
          const result = await this.decideDecision(device.deviceId, matched?.id ?? fallbackId, body, {
            accountId,
            approvalId
          })
          if (!result.ok) {
            sendJson(res, result.status, { ok: false, code: result.code, message: result.message })
          } else {
            sendJson(res, 200, {
              ok: true,
              decisionId: result.decisionId,
              optionId: result.optionId,
              status: result.status,
              ...(result.alreadyResolved ? { alreadyResolved: true } : {})
            })
          }
          return
        }
        const platformId = String(body['platformId'] ?? 'meta-muse') as MobileRelayCommand & {
          kind: 'decideApproval'
        } extends { platformId: infer P }
          ? P
          : never
        const decision = String(body['decision'] ?? 'deny') as
          | 'allow_once'
          | 'allow_session'
          | 'allow_always'
          | 'deny'
          | 'deny_always'
        const scope = typeof body['scope'] === 'string' && body['scope'].trim() ? body['scope'].trim() : undefined
        const rawUrl = typeof body['opensUrl'] === 'string' ? body['opensUrl'].trim() : ''
        const opensUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : undefined
        this.options.onCommand?.({
          kind: 'decideApproval',
          accountId,
          platformId,
          approvalId,
          decision,
          ...(scope ? { scope } : {}),
          ...(opensUrl ? { opensUrl } : {})
        })
        sendJson(res, 200, { ok: true })
        return
      }

      sendJson(res, 404, { ok: false, message: 'Not found' })
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      sendJson(res, 500, {
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private requestCapabilities(req: IncomingMessage, searchParams: URLSearchParams): Set<string> {
    const caps = parseCapabilities(searchParams.get('caps'))
    const headerCaps = req.headers['x-botark-capabilities']
    if (typeof headerCaps === 'string') {
      for (const cap of parseCapabilities(headerCaps)) caps.add(cap)
    }
    return caps
  }

  /** Prompt templates for `GET /prompt-templates`; an unavailable or failing store yields an empty list. */
  private readPromptTemplates(): MobilePromptTemplate[] {
    try {
      return sanitizeMobilePromptTemplates(this.options.listPromptTemplates?.())
    } catch {
      return []
    }
  }

  /**
   * Dispatches a transcript export to the renderer and re-applies every wire invariant in main:
   * requested format, sanitized filename, format MIME type, and the surrogate-safe 2 MiB cap.
   */
  private async exportTranscript(command: MobileTranscriptExportCommand): Promise<MobileTranscriptExportResult> {
    const dispatch = this.options.onExportTranscript
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileTranscriptExportResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED),
        this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileTranscriptExportResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileTranscriptExportResult => MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED
    if (!raw.ok) {
      const status = raw.status === 400 || raw.status === 404 ? raw.status : 503
      const code = status === 400 ? 'invalid_request' : status === 404 ? 'not_found' : 'unavailable'
      return { ok: false, status, code, message: typeof raw.message === 'string' ? raw.message : 'Export failed' }
    }
    const format: TranscriptExportFormat = command.format
    const clamped = clampTranscriptContentBytes(
      typeof raw.content === 'string' ? raw.content : '',
      MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES
    )
    return {
      ok: true,
      format,
      filename: sanitizeExportFilename(typeof raw.filename === 'string' ? raw.filename : '', format),
      mimeType: transcriptExportMimeType(format),
      content: clamped.content,
      truncated: clamped.truncated || raw.truncated === true
    }
  }

  private async getSurfaces(command: MobileSurfacesCommand): Promise<MobileSurfacesResult> {
    const dispatch = this.options.onGetSurfaces
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileSurfacesResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_SURFACES_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileSurfacesResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileSurfacesResult => MOBILE_SURFACES_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_SURFACES_UNCONFIRMED
    if (!raw.ok) {
      const status = raw.status === 400 || raw.status === 500 ? raw.status : 503
      const code = status === 400 ? 'invalid_request' : status === 500 ? 'failed' : 'unavailable'
      return { ok: false, status, code, message: typeof raw.message === 'string' ? raw.message : 'Failed to load surfaces' }
    }
    return {
      ok: true,
      fetchedAtMs: typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : Date.now(),
      home: Array.isArray(raw.home) ? raw.home : [],
      ...(Array.isArray(raw.feed) ? { feed: raw.feed } : {}),
      schedules: Array.isArray(raw.schedules) ? raw.schedules : [],
      files: Array.isArray(raw.files) ? raw.files : [],
      memory: Array.isArray(raw.memory) ? raw.memory : []
    }
  }

  private async executeIdeaCard(command: MobileExecuteIdeaCardCommand): Promise<MobileExecuteIdeaCardResult> {
    const dispatch = this.options.onExecuteIdeaCard
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileExecuteIdeaCardResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileExecuteIdeaCardResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileExecuteIdeaCardResult => MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_EXECUTE_IDEA_CARD_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to execute idea card'
      }
    }
    return {
      ok: true,
      ...(typeof raw.message === 'string' && raw.message.trim() ? { message: raw.message.trim() } : {})
    }
  }

  private async getSurfaceFilePreview(
    command: MobileSurfaceFilePreviewCommand
  ): Promise<MobileSurfaceFilePreviewResult> {
    const dispatch = this.options.onSurfaceFilePreview
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileSurfaceFilePreviewResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileSurfaceFilePreviewResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileSurfaceFilePreviewResult => MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_SURFACE_FILE_PREVIEW_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to load file preview'
      }
    }

    let kind: MobileSurfaceFilePreviewKind =
      raw.kind === 'html' ||
      raw.kind === 'markdown' ||
      raw.kind === 'text' ||
      raw.kind === 'image' ||
      raw.kind === 'binary'
        ? raw.kind
        : 'binary'
    let truncated = raw.truncated === true
    let text: string | undefined
    let html: string | undefined
    let dataBase64: string | undefined

    if (typeof raw.text === 'string') {
      const capped = capUtf8String(raw.text, MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
      text = capped.value
      if (capped.truncated) truncated = true
    }
    if (typeof raw.html === 'string') {
      const capped = capUtf8String(raw.html, MOBILE_SURFACE_FILE_PREVIEW_MAX_TEXT_BYTES)
      html = capped.value
      if (capped.truncated) truncated = true
    }
    if (typeof raw.dataBase64 === 'string') {
      if (raw.dataBase64.length > MOBILE_SURFACE_FILE_PREVIEW_MAX_IMAGE_BASE64_CHARS) {
        if (kind === 'image') kind = 'binary'
        truncated = true
      } else {
        dataBase64 = raw.dataBase64
      }
    }

    return {
      ok: true,
      name: typeof raw.name === 'string' && raw.name ? raw.name : command.name || 'file',
      mimeType: typeof raw.mimeType === 'string' && raw.mimeType ? raw.mimeType : 'application/octet-stream',
      kind,
      ...(text !== undefined ? { text } : {}),
      ...(html !== undefined ? { html } : {}),
      ...(dataBase64 !== undefined ? { dataBase64 } : {}),
      ...(truncated ? { truncated: true } : {})
    }
  }

  private async runHarkCardAction(
    command: MobileHarkCardActionCommand
  ): Promise<MobileHarkCardActionResult> {
    const dispatch = this.options.onHarkCardAction
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileHarkCardActionResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_HARK_CARD_ACTION_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileHarkCardActionResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileHarkCardActionResult => MOBILE_HARK_CARD_ACTION_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_HARK_CARD_ACTION_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to execute Hark card action'
      }
    }
    return {
      ok: true,
      ...(typeof raw.message === 'string' && raw.message.trim() ? { message: raw.message.trim() } : {})
    }
  }

  private async runHarkPanelApp(
    command: MobileHarkPanelAppCommand
  ): Promise<MobileHarkPanelAppResult> {
    const dispatch = this.options.onHarkPanelApp
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileHarkPanelAppResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_HARK_PANEL_APP_UNCONFIRMED),
        Math.max(this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS, HARK_STYLESHEET_TIMEOUT_MS)
      )
      timer.unref?.()
    })
    let raw: MobileHarkPanelAppResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileHarkPanelAppResult => MOBILE_HARK_PANEL_APP_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_HARK_PANEL_APP_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to execute Hark panel app'
      }
    }
    return { ok: true, result: raw.result }
  }

  private async getHarkStyleSheet(
    command: MobileHarkStyleSheetCommand
  ): Promise<MobileHarkStyleSheetResult> {
    if (this.options.onHarkStyleSheet) {
      const dispatch = this.options.onHarkStyleSheet
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<MobileHarkStyleSheetResult>((resolve) => {
        timer = setTimeout(
          () => resolve(MOBILE_HARK_STYLESHEET_UNCONFIRMED),
          this.options.surfacesTimeoutMs ?? HARK_STYLESHEET_TIMEOUT_MS
        )
        timer.unref?.()
      })
      let raw: MobileHarkStyleSheetResult
      try {
        raw = await Promise.race([
          Promise.resolve()
            .then(() => dispatch(command))
            .catch((): MobileHarkStyleSheetResult => MOBILE_HARK_STYLESHEET_UNCONFIRMED),
          timeout
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (!raw || typeof raw !== 'object') return MOBILE_HARK_STYLESHEET_UNCONFIRMED
      if (!raw.ok) {
        const status = raw.status === 400 || raw.status === 500 || raw.status === 502 ? raw.status : 503
        const code = status === 400 ? 'invalid_request' : status === 503 ? 'unavailable' : 'failed'
        return {
          ok: false,
          status,
          code,
          message: typeof raw.message === 'string' ? raw.message : 'Failed to load stylesheet'
        }
      }
      return {
        ok: true,
        text: capUtf8String(typeof raw.text === 'string' ? raw.text : '', MOBILE_HARK_STYLESHEET_MAX_BYTES).value
      }
    }

    try {
      const text = await fetchHarkStyleSheet(command.url, {
        timeoutMs: this.options.surfacesTimeoutMs ?? HARK_STYLESHEET_TIMEOUT_MS,
        maxBytes: MOBILE_HARK_STYLESHEET_MAX_BYTES
      })
      return { ok: true, text }
    } catch (error) {
      if (error instanceof HarkPanelFetchError && error.code === 'invalid_url') {
        return { ok: false, status: 400, code: 'invalid_request', message: error.message }
      }
      return {
        ok: false,
        status: 502,
        code: 'failed',
        message: error instanceof Error ? error.message : 'Failed to fetch Hark stylesheet'
      }
    }
  }

  private async runMuseFeedAction(
    command: MobileMuseFeedActionCommand
  ): Promise<MobileMuseFeedActionResult> {
    const dispatch = this.options.onMuseFeedAction
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileMuseFeedActionResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_MUSE_FEED_ACTION_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileMuseFeedActionResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileMuseFeedActionResult => MOBILE_MUSE_FEED_ACTION_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_MUSE_FEED_ACTION_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to execute Muse feed action'
      }
    }
    return {
      ok: true,
      ...(typeof raw.prompt === 'string' ? { prompt: raw.prompt } : {}),
      ...(typeof raw.message === 'string' && raw.message.trim() ? { message: raw.message.trim() } : {})
    }
  }

  private async runGrokScheduleToggle(
    command: MobileGrokScheduleToggleCommand
  ): Promise<MobileGrokScheduleToggleResult> {
    const dispatch = this.options.onGrokScheduleToggle
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileGrokScheduleToggleResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileGrokScheduleToggleResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileGrokScheduleToggleResult => MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_GROK_SCHEDULE_TOGGLE_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to toggle Grok schedule'
      }
    }
    return {
      ok: true,
      isEnabled: typeof raw.isEnabled === 'boolean' ? raw.isEnabled : command.isEnabled,
      ...(typeof raw.message === 'string' && raw.message.trim() ? { message: raw.message.trim() } : {})
    }
  }

  private async runDotGoal(
    command: MobileDotGoalCommand
  ): Promise<MobileDotGoalResult> {
    const dispatch = this.options.onDotGoal
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileDotGoalResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_DOT_GOAL_UNCONFIRMED),
        this.options.surfacesTimeoutMs ?? SURFACES_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileDotGoalResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileDotGoalResult => MOBILE_DOT_GOAL_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_DOT_GOAL_UNCONFIRMED
    if (!raw.ok) {
      const status =
        raw.status === 400 || raw.status === 404 || raw.status === 500 || raw.status === 502
          ? raw.status
          : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500 || status === 502
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Failed to update Dot goal'
      }
    }
    return {
      ok: true,
      goal: typeof raw.goal === 'string' ? raw.goal : command.goal,
      ...(typeof raw.message === 'string' && raw.message.trim() ? { message: raw.message.trim() } : {})
    }
  }

  private async manageEntity(command: MobileManageCommand): Promise<MobileManageResult> {
    const dispatch = this.options.onManage
    if (!dispatch) return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<MobileManageResult>((resolve) => {
      timer = setTimeout(
        () => resolve(MOBILE_MANAGE_UNCONFIRMED),
        this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      timer.unref?.()
    })
    let raw: MobileManageResult
    try {
      raw = await Promise.race([
        Promise.resolve()
          .then(() => dispatch(command))
          .catch((): MobileManageResult => MOBILE_MANAGE_UNCONFIRMED),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!raw || typeof raw !== 'object') return MOBILE_MANAGE_UNCONFIRMED
    if (!raw.ok) {
      const status = raw.status === 400 || raw.status === 404 || raw.status === 500 ? raw.status : 503
      const code =
        status === 400
          ? 'invalid_request'
          : status === 404
            ? 'not_found'
            : status === 500
              ? 'failed'
              : 'unavailable'
      return {
        ok: false,
        status,
        code,
        message: typeof raw.message === 'string' ? raw.message : 'Management action failed'
      }
    }
    return raw
  }

  /** Shapes a single room echoed by `POST /rooms` to what this client can decode/render. */
  private filterRoomForClient(room: MobileSyncedRoom, caps: ReadonlySet<string>): MobileSyncedRoom {
    const allowedPlatforms = mobilePlatformsForCapabilities({
      supportsOrcaPlatform: caps.has(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY),
      supportsExtendedPlatforms: caps.has(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY)
    })
    let out = room
    if (room.members.some((m) => m.platformId !== undefined && !allowedPlatforms.has(m.platformId))) {
      out = {
        ...out,
        members: out.members.map((member) => {
          if (member.platformId === undefined || allowedPlatforms.has(member.platformId)) return member
          const { platformId: _omitted, ...rest } = member
          return rest
        })
      }
    }
    if (!caps.has(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY) && (out.memory !== undefined || out.promptBudget !== undefined)) {
      const { memory: _memory, promptBudget: _promptBudget, ...rest } = out
      out = rest
    }
    return out
  }

  private async sendConclusion(
    deviceId: string,
    command: MobileRoomSendConclusionCommand,
    clientRequestId?: string
  ): Promise<MobileRoomSendConclusionResult> {
    const dispatch = this.options.onSendConclusion
    if (!dispatch) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    }
    const run = async (): Promise<MobileRoomSendConclusionResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<MobileRoomSendConclusionResult>((resolve) => {
        timer = setTimeout(() => resolve(MOBILE_SEND_CONCLUSION_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS)
      })
      try {
        return await Promise.race([
          Promise.resolve().then(() => dispatch(command)).catch((): MobileRoomSendConclusionResult => MOBILE_SEND_CONCLUSION_UNCONFIRMED),
          timeout
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (!clientRequestId) return run()

    const now = Date.now()
    for (const [id, entry] of this.conclusionRequests) {
      if (entry.expiresAt <= now) this.conclusionRequests.delete(id)
    }
    const key = JSON.stringify([deviceId, command.roomId, clientRequestId])
    const fingerprint = sha256Hex(JSON.stringify([command.roomId, command.messageId]))
    const previous = this.conclusionRequests.get(key)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? this.waitForConclusionAcknowledgment(previous)
        : { ok: false, status: 409, code: 'duplicate_request', message: 'Request ID is already in use' }
    }
    if (this.conclusionRequests.size >= MAX_CONCLUSION_RECORDS) {
      const oldest = this.conclusionRequests.keys().next().value
      if (oldest !== undefined) this.conclusionRequests.delete(oldest)
    }

    const entry: PendingConclusion = { fingerprint, waiters: new Set(), expiresAt: Infinity }
    this.conclusionRequests.set(key, entry)
    void run().then((result) => {
      if (result.ok || result === MOBILE_SEND_CONCLUSION_UNCONFIRMED) {
        entry.result = result
        entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
      } else {
        this.conclusionRequests.delete(key)
      }
      for (const waiter of entry.waiters) waiter(result)
    })
    return this.waitForConclusionAcknowledgment(entry)
  }

  private waitForConclusionAcknowledgment(entry: PendingConclusion): Promise<MobileRoomSendConclusionResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileRoomSendConclusionResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_SEND_CONCLUSION_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }

  private async createRoom(
    deviceId: string,
    command: MobileRoomCreateCommand
  ): Promise<MobileRoomCreateResult> {
    const dispatch = this.options.onCreateRoom
    if (!dispatch) {
      return { ok: false, status: 503, code: 'unavailable', message: 'Desktop is unavailable' }
    }
    const dispatched: MobileRoomCreateCommand = { ...command, deviceId }
    if (!command.clientRequestId) {
      try {
        return await dispatch(dispatched)
      } catch {
        return MOBILE_ROOM_CREATE_UNCONFIRMED
      }
    }

    const now = Date.now()
    for (const [id, entry] of this.roomCreates) {
      if (entry.expiresAt <= now) this.roomCreates.delete(id)
    }
    const key = JSON.stringify([deviceId, command.clientRequestId])
    const fingerprint = sha256Hex(JSON.stringify([
      command.title ?? '',
      command.goal ?? '',
      command.memberIds,
      command.mode ?? 'auto',
      command.turnLimit ?? 8,
      command.pinned ?? false
    ]))
    const previous = this.roomCreates.get(key)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? this.waitForRoomCreateAcknowledgment(previous)
        : { ok: false, status: 409, code: 'duplicate_request', message: 'Request ID is already in use' }
    }
    if (this.roomCreates.size >= MAX_ROOM_CREATE_RECORDS) {
      const oldest = this.roomCreates.keys().next().value
      if (oldest !== undefined) this.roomCreates.delete(oldest)
    }

    const entry: PendingRoomCreate = { fingerprint, waiters: new Set(), expiresAt: Infinity }
    this.roomCreates.set(key, entry)
    void Promise.resolve()
      .then(() => dispatch(dispatched))
      .catch(() => MOBILE_ROOM_CREATE_UNCONFIRMED as MobileRoomCreateResult)
      .then((result) => {
        if (result.ok) {
          entry.result = { ok: true, roomId: result.roomId }
          entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
        } else {
          this.roomCreates.delete(key)
        }
        for (const waiter of entry.waiters) waiter(result)
      })
    return this.waitForRoomCreateAcknowledgment(entry)
  }

  private waitForRoomCreateAcknowledgment(entry: PendingRoomCreate): Promise<MobileRoomCreateResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileRoomCreateResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_ROOM_CREATE_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }

  private async queueSend<T extends MobileSendCommand | MobileRoomSendCommand>(
    deviceId: string,
    command: T,
    dispatch: ((command: T) => Promise<MobileSendResult>) | undefined
  ): Promise<MobileSendResult> {
    const now = Date.now()
    for (const [id, entry] of this.sends) {
      if (entry.expiresAt <= now) this.sends.delete(id)
    }
    const key = JSON.stringify([deviceId, command.clientMessageId])
    const targetId = 'botId' in command ? `bot:${command.botId}` : `room:${command.roomId}`
    const attSig = ('attachments' in command ? command.attachments ?? [] : []).map((a) => [
      a.name,
      a.mimeType,
      sha256Hex(a.dataUrl)
    ])
    const routingSig = 'routingMode' in command && command.routingMode ? command.routingMode : undefined
    const fingerprint = sha256Hex(
      JSON.stringify(routingSig ? [targetId, command.text, attSig, routingSig] : [targetId, command.text, attSig])
    )
    const previous = this.sends.get(key)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? this.waitForSendAcknowledgment(previous)
        : { ok: false, status: 409, message: 'Message ID is already in use' }
    }
    if (!dispatch || this.sends.size >= MAX_SEND_RECORDS) {
      return { ok: false, status: 503, message: 'Desktop is unavailable' }
    }

    const entry: PendingSend = { fingerprint, waiters: new Set(), expiresAt: Infinity }
    this.sends.set(key, entry)
    void Promise.resolve().then(() => dispatch(command)).catch(() => MOBILE_SEND_UNCONFIRMED).then((result) => {
      entry.result = result
      if (result.ok || result === MOBILE_SEND_UNCONFIRMED) entry.expiresAt = Date.now() + SEND_RETRY_TTL_MS
      else this.sends.delete(key)
      for (const waiter of entry.waiters) waiter(result)
    })
    return this.waitForSendAcknowledgment(entry)
  }

  private waitForSendAcknowledgment(entry: PendingSend): Promise<MobileSendResult> {
    if (entry.result) return Promise.resolve(entry.result)
    return new Promise((resolve) => {
      const finish = (result: MobileSendResult) => {
        clearTimeout(timer)
        entry.waiters.delete(finish)
        resolve(result)
      }
      const timer = setTimeout(
        () => finish(MOBILE_SEND_UNCONFIRMED), this.options.sendAckTimeoutMs ?? SEND_ACK_TIMEOUT_MS
      )
      entry.waiters.add(finish)
    })
  }
}

export function defaultMobileSyncDevicesPath(userDataDir: string): string {
  return join(userDataDir, 'mobile-sync-devices.json')
}
