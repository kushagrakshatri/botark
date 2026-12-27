import { RoomArtifactStore, type RoomArtifact, type RoomArtifactKind } from './roomArtifacts'
import { extractBoardUpdates, stripTeamControlLines } from './teamBoard'

/**
 * Wires the room artifact store (PR #3) into Team mode:
 * - every team reply's links become artifacts scoped to the room and task
 * - the full reply is kept as a `summary` artifact, so later turns can read it untruncated
 * - the store persists across reloads in localStorage, with small per-room caps
 */

const STORAGE_KEY = 'botark.roomArtifacts.v1'
const MAX_ARTIFACTS_PER_ROOM = 64
const MAX_BYTES_PER_ROOM = 256 * 1024
const MAX_SUMMARY_CHARS = 16_000

let store: RoomArtifactStore | undefined

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function roomArtifactStore(): RoomArtifactStore {
  if (store) return store
  const opts = { maxArtifactsPerRoom: MAX_ARTIFACTS_PER_ROOM, maxBytesPerRoom: MAX_BYTES_PER_ROOM }
  let raw: unknown
  try {
    const text = storage()?.getItem(STORAGE_KEY)
    raw = text ? JSON.parse(text) : undefined
  } catch {
    raw = undefined
  }
  store = raw ? RoomArtifactStore.fromSnapshot(raw, opts) : new RoomArtifactStore(opts)
  return store
}

function persist(): void {
  try {
    storage()?.setItem(STORAGE_KEY, roomArtifactStore().serialize())
  } catch {
    /* quota or private mode: artifacts stay in memory for this session */
  }
}

/** Test hook: drop the in-memory store so the next read reloads from storage. */
export function resetRoomArtifactStoreForTests(): void {
  store = undefined
}

function kindForUri(uri: string): RoomArtifactKind {
  if (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(uri)) return 'pr'
  // A CI run or check page is test evidence; a PR or commit link is not.
  if (/github\.com\/[^/]+\/[^/]+\/(?:actions\/runs|runs|commit\/[0-9a-f]{7,40}\/checks)\b/i.test(uri)) return 'test_result'
  if (/github\.com\/[^/]+\/[^/]+\/(?:commit|tree)\//i.test(uri)) return 'git_ref'
  if (/^https?:\/\//i.test(uri)) return 'other'
  return 'file'
}

/** Records a member's reply as artifacts for its room and task. Safe to call more than once. */
export function recordReplyArtifacts(input: {
  roomId: string
  taskId?: string
  itemId?: string
  attemptId?: string
  botId: string
  botName: string
  text: string
}): RoomArtifact[] {
  const s = roomArtifactStore()
  const recorded: RoomArtifact[] = []
  const scope = {
    roomId: input.roomId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.itemId ? { itemId: input.itemId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    createdByBotId: input.botId
  }
  try {
    for (const uri of extractBoardUpdates(input.text).artifactUrls) {
      recorded.push(s.put({ ...scope, kind: kindForUri(uri), title: `${input.botName}: ${uri}`.slice(0, 200), uri }))
    }
    const body = stripTeamControlLines(input.text).trim()
    if (body.length > 0) {
      recorded.push(
        s.put({ ...scope, kind: 'summary', title: `${input.botName} reply`, content: body.slice(0, MAX_SUMMARY_CHARS) })
      )
    }
    s.prune(input.roomId)
    persist()
  } catch {
    /* an artifact write never blocks the room */
  }
  return recorded
}

/**
 * Compact prompt block listing the task's shared artifacts (links in full, never truncated).
 * Empty when the task has none.
 */
export function formatTaskArtifactsForPrompt(roomId: string, taskId: string | undefined, plainAssistant: boolean, maxChars = 900): string {
  if (!taskId) return ''
  let artifacts: RoomArtifact[]
  try {
    artifacts = roomArtifactStore()
      .listByTask(roomId, taskId)
      .filter((a) => a.uri)
  } catch {
    return ''
  }
  if (!artifacts.length) return ''
  const header = plainAssistant ? 'Shared links for this task (full, untruncated):' : 'Task artifacts (full refs):'
  const lines = [header]
  let used = header.length
  for (const a of artifacts.slice(-12).reverse()) {
    const line = `- ${a.kind}: ${a.uri}`
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.length > 1 ? lines.join('\n') : ''
}
