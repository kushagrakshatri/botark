import type {
  ConductorProviderKind,
  ConductorSettings,
  TeamAdapterCallbackEvent,
  TeamMemberInfo,
  TeamReference,
  TeamRoutingIntentMode,
  TeamUserIntent
} from '@shared/teamEngine'

const ROUTING_MODES = new Set<TeamRoutingIntentMode>(['auto', 'continue', 'team', 'new_goal'])
const FAILED_REASONS = new Set(['crash', 'no_output', 'unavailable', 'cancelled', 'error'])
const PROVIDER_KINDS = new Set<ConductorProviderKind>(['gemini-api', 'agy-cli', 'mock'])

function isNonEmptyString(v: unknown, maxLen = 1024): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

function parseReferences(raw: unknown): TeamReference[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return undefined
  const out: TeamReference[] = []
  for (const item of raw.slice(0, 16)) {
    if (!isRecord(item)) continue
    if (typeof item.label === 'string' && typeof item.text === 'string') {
      out.push({ label: item.label.slice(0, 256), text: item.text.slice(0, 100_000) })
    }
  }
  return out
}

export function validateTeamMembers(raw: unknown): TeamMemberInfo[] | null {
  if (!Array.isArray(raw)) return null
  const out: TeamMemberInfo[] = []
  for (const item of raw) {
    if (!isRecord(item)) return null
    if (
      !isNonEmptyString(item.botId, 256) ||
      !isNonEmptyString(item.accountId, 256) ||
      !isNonEmptyString(item.platform, 64) ||
      !isNonEmptyString(item.name, 256)
    ) {
      return null
    }
    out.push({
      botId: item.botId,
      accountId: item.accountId,
      platform: item.platform,
      name: item.name,
      ...(typeof item.agentId === 'string' && item.agentId ? { agentId: item.agentId } : {}),
      ...(typeof item.sessionId === 'string' && item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(typeof item.hermesSessionKey === 'string' && item.hermesSessionKey
        ? { hermesSessionKey: item.hermesSessionKey }
        : {}),
      ...(typeof item.available === 'boolean' ? { available: item.available } : {}),
      ...(typeof item.capabilities === 'string' && item.capabilities
        ? { capabilities: item.capabilities }
        : {})
    })
  }
  return out
}

/**
 * Strictly validates an IPC TeamUserIntent payload from the renderer.
 */
export function validateTeamUserIntent(raw: unknown): TeamUserIntent | null {
  if (!isRecord(raw)) return null
  const type = raw.type
  const roomId = raw.roomId
  if (typeof type !== 'string' || !isNonEmptyString(roomId, 256)) return null

  switch (type) {
    case 'user_message': {
      if (typeof raw.text !== 'string') return null
      if (raw.routingMode !== undefined && (typeof raw.routingMode !== 'string' || !ROUTING_MODES.has(raw.routingMode as TeamRoutingIntentMode))) {
        return null
      }
      if (raw.messageId !== undefined && !isNonEmptyString(raw.messageId, 256)) return null
      if (raw.author !== undefined && typeof raw.author !== 'string') return null
      const references = parseReferences(raw.references)
      if (raw.references !== undefined && references === undefined) return null
      return {
        type: 'user_message',
        roomId,
        text: raw.text,
        ...(typeof raw.messageId === 'string' ? { messageId: raw.messageId } : {}),
        ...(typeof raw.author === 'string' ? { author: raw.author } : {}),
        ...(raw.routingMode ? { routingMode: raw.routingMode as TeamRoutingIntentMode } : {}),
        ...(references?.length ? { references } : {})
      }
    }
    case 'continue_goal': {
      if (raw.text !== undefined && typeof raw.text !== 'string') return null
      return {
        type: 'continue_goal',
        roomId,
        ...(typeof raw.text === 'string' ? { text: raw.text } : {})
      }
    }
    case 'ask_team': {
      if (typeof raw.text !== 'string' || !raw.text.trim()) return null
      return { type: 'ask_team', roomId, text: raw.text }
    }
    case 'new_goal': {
      if (typeof raw.text !== 'string' || !raw.text.trim()) return null
      return { type: 'new_goal', roomId, text: raw.text }
    }
    case 'retry_peer': {
      if (!isNonEmptyString(raw.botId, 256)) return null
      return { type: 'retry_peer', roomId, botId: raw.botId }
    }
    case 'skip_peer': {
      if (!isNonEmptyString(raw.botId, 256)) return null
      return { type: 'skip_peer', roomId, botId: raw.botId }
    }
    case 'approve': {
      if (!isNonEmptyString(raw.approvalId, 256)) return null
      if (raw.option !== undefined && typeof raw.option !== 'string') return null
      if (raw.note !== undefined && typeof raw.note !== 'string') return null
      return {
        type: 'approve',
        roomId,
        approvalId: raw.approvalId,
        ...(typeof raw.option === 'string' ? { option: raw.option } : {}),
        ...(typeof raw.note === 'string' ? { note: raw.note } : {})
      }
    }
    case 'deny': {
      if (!isNonEmptyString(raw.approvalId, 256)) return null
      if (raw.note !== undefined && typeof raw.note !== 'string') return null
      return {
        type: 'deny',
        roomId,
        approvalId: raw.approvalId,
        ...(typeof raw.note === 'string' ? { note: raw.note } : {})
      }
    }
    case 'freeze_room': {
      if (raw.reason !== undefined && typeof raw.reason !== 'string') return null
      return {
        type: 'freeze_room',
        roomId,
        ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {})
      }
    }
    case 'mark_done': {
      if (raw.reason !== undefined && typeof raw.reason !== 'string') return null
      return {
        type: 'mark_done',
        roomId,
        ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {})
      }
    }
    case 'clear_room':
      return { type: 'clear_room', roomId }
    case 'delete_room':
      return { type: 'delete_room', roomId }
    default:
      return null
  }
}

/**
 * Strictly validates an IPC TeamAdapterCallbackEvent payload from the renderer.
 */
export function validateTeamAdapterEvent(raw: unknown): TeamAdapterCallbackEvent | null {
  if (!isRecord(raw)) return null
  const type = raw.type
  if (
    typeof type !== 'string' ||
    !isNonEmptyString(raw.roomId, 256) ||
    !isNonEmptyString(raw.taskId, 256) ||
    typeof raw.epoch !== 'number' ||
    !Number.isInteger(raw.epoch) ||
    raw.epoch < 0 ||
    !isNonEmptyString(raw.attemptId, 256) ||
    !isNonEmptyString(raw.botId, 256)
  ) {
    return null
  }

  switch (type) {
    case 'heartbeat': {
      if (raw.activityLabel !== undefined && typeof raw.activityLabel !== 'string') return null
      return {
        type: 'heartbeat',
        roomId: raw.roomId,
        taskId: raw.taskId,
        epoch: raw.epoch,
        attemptId: raw.attemptId,
        botId: raw.botId,
        ...(typeof raw.activityLabel === 'string' ? { activityLabel: raw.activityLabel.slice(0, 200) } : {})
      }
    }
    case 'interim': {
      if (
        !isNonEmptyString(raw.botName, 256) ||
        typeof raw.text !== 'string' ||
        (raw.lifecycle !== 'interim' && raw.lifecycle !== 'unknown')
      ) {
        return null
      }
      if (raw.messageId !== undefined && typeof raw.messageId !== 'string') return null
      if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') return null
      return {
        type: 'interim',
        roomId: raw.roomId,
        taskId: raw.taskId,
        epoch: raw.epoch,
        attemptId: raw.attemptId,
        botId: raw.botId,
        botName: raw.botName,
        ...(typeof raw.messageId === 'string' && raw.messageId ? { messageId: raw.messageId } : {}),
        text: raw.text,
        lifecycle: raw.lifecycle,
        ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {})
      }
    }
    case 'completed': {
      if (
        !isNonEmptyString(raw.botName, 256) ||
        !isNonEmptyString(raw.messageId, 256) ||
        typeof raw.text !== 'string' ||
        (raw.lifecycle !== 'completed' && raw.lifecycle !== 'unknown')
      ) {
        return null
      }
      if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') return null
      if (raw.artifacts !== undefined && (!Array.isArray(raw.artifacts) || !raw.artifacts.every((a) => typeof a === 'string'))) {
        return null
      }
      if (raw.media !== undefined && !Array.isArray(raw.media)) return null
      if (raw.widgets !== undefined && !Array.isArray(raw.widgets)) return null
      if (raw.richWidgets !== undefined && !Array.isArray(raw.richWidgets)) return null
      if (raw.tools !== undefined && !Array.isArray(raw.tools)) return null
      return {
        type: 'completed',
        roomId: raw.roomId,
        taskId: raw.taskId,
        epoch: raw.epoch,
        attemptId: raw.attemptId,
        botId: raw.botId,
        botName: raw.botName,
        messageId: raw.messageId,
        text: raw.text,
        lifecycle: raw.lifecycle,
        ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}),
        ...(Array.isArray(raw.artifacts) && raw.artifacts.length ? { artifacts: raw.artifacts as string[] } : {}),
        ...(Array.isArray(raw.media) && raw.media.length ? { media: raw.media } : {}),
        ...(Array.isArray(raw.widgets) && raw.widgets.length ? { widgets: raw.widgets } : {}),
        ...(Array.isArray(raw.richWidgets) && raw.richWidgets.length ? { richWidgets: raw.richWidgets } : {}),
        ...(Array.isArray(raw.tools) && raw.tools.length ? { tools: raw.tools } : {})
      }
    }
    case 'failed': {
      if (!isNonEmptyString(raw.botName, 256) || typeof raw.error !== 'string') return null
      if (raw.reason !== undefined && (typeof raw.reason !== 'string' || !FAILED_REASONS.has(raw.reason))) {
        return null
      }
      return {
        type: 'failed',
        roomId: raw.roomId,
        taskId: raw.taskId,
        epoch: raw.epoch,
        attemptId: raw.attemptId,
        botId: raw.botId,
        botName: raw.botName,
        error: raw.error,
        ...(typeof raw.reason === 'string'
          ? { reason: raw.reason as 'crash' | 'no_output' | 'unavailable' | 'cancelled' | 'error' }
          : {})
      }
    }
    default:
      return null
  }
}

export function validateConductorSettingsPatch(raw: unknown): Partial<ConductorSettings> | null {
  if (!isRecord(raw)) return null
  const out: Partial<ConductorSettings> = {}
  if (raw.provider !== undefined) {
    if (typeof raw.provider !== 'string' || !PROVIDER_KINDS.has(raw.provider as ConductorProviderKind)) {
      return null
    }
    out.provider = raw.provider as ConductorProviderKind
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !raw.model.trim() || raw.model.trim().length > 128) {
      return null
    }
    out.model = raw.model.trim()
  }
  if (raw.agyBinaryPath !== undefined) {
    if (typeof raw.agyBinaryPath !== 'string' || raw.agyBinaryPath.length > 512) {
      return null
    }
    out.agyBinaryPath = raw.agyBinaryPath.trim() || undefined
  }
  return out
}
