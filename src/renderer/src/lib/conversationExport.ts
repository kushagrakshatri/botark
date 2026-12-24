import { PLATFORMS } from '@adapters/platforms'
import type { AttachmentMeta } from '@adapters/types'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import {
  sanitizeExportFilename,
  serializeTranscriptJson,
  serializeTranscriptMarkdown,
  type TranscriptAttachment,
  type TranscriptDocument,
  type TranscriptMarkdownLabels,
  type TranscriptMessage,
  type TranscriptParticipant
} from '@shared/transcriptExport'
import { translate } from '@/lib/i18n'
import {
  isHumanRoomMessage,
  stripFinalPrefix,
  visibleRoomMessages,
  type CollabRoom,
  type RoomMessage
} from '@/rooms/model'
import { roomDisplayTitle } from '@/rooms/roomTitle'
import type { Locale } from '@/store/prefsStore'
import type { Bot, ChatMediaPart, ChatMessage } from '@/types'

export { sanitizeExportFilename, serializeTranscriptJson, serializeTranscriptMarkdown }
export type { TranscriptDocument }

export function dateLocaleTag(locale: Locale): string {
  return locale === 'zh'
    ? 'zh-CN'
    : locale === 'ja'
      ? 'ja-JP'
      : locale === 'es'
        ? 'es-ES'
        : locale === 'ko'
          ? 'ko-KR'
          : locale === 'ca'
            ? 'ca'
            : 'en'
}

export function transcriptMarkdownLabels(locale: Locale): TranscriptMarkdownLabels {
  return {
    dateLocale: dateLocaleTag(locale),
    exportedOn: (date) => translate(locale, 'Exported on {date}', { date }),
    participants: (names) => translate(locale, 'Participants: {names}', { names }),
    quote: (text) => translate(locale, 'Quote: {text}', { text }),
    tools: translate(locale, 'Tools'),
    attachments: translate(locale, 'Attachments'),
    empty: translate(locale, 'No messages yet'),
    final: translate(locale, 'Final')
  }
}

export function platformDisplayName(platformId: string): string {
  return PLATFORMS.find((platform) => platform.id === platformId)?.name ?? platformId
}

function userAttachment(file: AttachmentMeta): TranscriptAttachment {
  const kind = file.mimeType?.toLowerCase().startsWith('image/') ? 'image' : 'file'
  return {
    kind,
    name: file.name || (kind === 'image' ? 'image' : 'attachment'),
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    ...(Number.isFinite(file.size) && file.size >= 0 ? { size: file.size } : {})
  }
}

/**
 * Derive a display name without leaking VM-local absolute paths, opaque artifact URIs,
 * or inline data URLs into the export.
 */
function mediaDisplayName(rawPath: string | undefined): string {
  if (!rawPath || /^data:/i.test(rawPath)) return ''
  const local = /^file:\/\//i.test(rawPath)
    ? rawPath.replace(/^file:\/\//i, '')
    : /^[a-z][a-z\d+.-]*:\/\//i.test(rawPath)
      ? ''
      : rawPath
  if (!local) return ''
  return local.split(/[\\/]/).filter(Boolean).at(-1)?.split(/[?#]/)[0] ?? ''
}

function mediaAttachment(part: ChatMediaPart): TranscriptAttachment {
  const kind = part.kind === 'image' || part.mimeType?.toLowerCase().startsWith('image/') ? 'image' : 'file'
  return {
    kind,
    // Producers can put full paths or file:// / opaque URIs in `name` too, so both fields
    // go through mediaDisplayName before anything reaches an export.
    name:
      mediaDisplayName(part.name?.trim()) ||
      mediaDisplayName(part.path) ||
      (kind === 'image' ? 'image' : 'attachment'),
    ...(part.mimeType ? { mimeType: part.mimeType } : {})
  }
}

export function buildBotTranscript(
  bot: Pick<Bot, 'name' | 'platformId'>,
  platformName: string,
  messages: readonly ChatMessage[],
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): TranscriptDocument {
  const me = translate(locale, 'Me')
  return {
    kind: 'bot',
    title: translate(locale, '{name} ({platform})', { name: bot.name, platform: platformName }),
    exportedAt: exportedAt.getTime(),
    platform: { id: bot.platformId, name: platformName },
    participants: [
      { name: me, role: 'user' },
      { name: bot.name, role: 'bot', platform: platformName }
    ],
    messages: messages.map((message): TranscriptMessage => {
      const attachments = [
        ...(message.attachments ?? []).map(userAttachment),
        ...(message.media ?? []).map(mediaAttachment)
      ]
      const tools = (message.tools ?? []).map((tool) => ({
        name: tool.name,
        status: tool.status,
        ...(tool.summary ? { summary: tool.summary } : {})
      }))
      return {
        sender: message.role === 'user' ? me : bot.name,
        role: message.role === 'user' ? 'user' : 'assistant',
        timestamp: message.createdAt,
        text: message.text ?? '',
        ...(message.replyQuote ? { quote: message.replyQuote } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(tools.length ? { tools } : {})
      }
    })
  }
}

function roomMessageToTranscript(message: RoomMessage, me: string): TranscriptMessage {
  const human = isHumanRoomMessage(message)
  const attachments = (message.media ?? []).map(mediaAttachment)
  return {
    sender: human && message.author === 'User' ? me : message.author,
    role: human ? 'user' : message.notice ? 'system' : 'assistant',
    ...(message.createdAt !== undefined ? { timestamp: message.createdAt } : {}),
    text: message.final ? stripFinalPrefix(message.text) : message.text,
    ...(attachments.length ? { attachments } : {}),
    ...(message.references?.length
      ? { references: message.references.map((ref) => ({ label: ref.label, text: ref.text })) }
      : {}),
    ...(message.final ? { final: true } : {})
  }
}

export function buildRoomTranscript(
  room: CollabRoom,
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): TranscriptDocument {
  const me = translate(locale, 'Me')
  const participants: TranscriptParticipant[] = [{ name: me, role: 'user' }]
  for (const member of room.members) {
    participants.push({ name: member.name, role: 'bot', platform: platformDisplayName(member.platform) })
  }

  const visible = visibleRoomMessages(room.messages)
  const seenAuthors = new Set(participants.map((participant) => participant.name))
  for (const message of visible) {
    if (!isHumanRoomMessage(message) || message.author === 'User' || seenAuthors.has(message.author)) continue
    seenAuthors.add(message.author)
    participants.push({ name: message.author, role: 'member' })
  }

  return {
    kind: 'room',
    title: roomDisplayTitle(room),
    exportedAt: exportedAt.getTime(),
    participants,
    messages: visible.map((message) => roomMessageToTranscript(message, me))
  }
}

/**
 * Single-message export of a room's final answer, routed through the same sanitizing
 * serializer as full transcripts (inline-data stripping, well-formed UTF-16, fence closing).
 */
export function buildRoomFinalTranscript(
  room: CollabRoom,
  finalId: string | undefined,
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): TranscriptDocument {
  const full = buildRoomTranscript(room, locale, exportedAt)
  const target = visibleRoomMessages(room.messages).find((message) => message.id === finalId)
  if (!target) return full
  const me = translate(locale, 'Me')
  return {
    ...full,
    messages: [{ ...roomMessageToTranscript(target, me), text: stripFinalPrefix(target.text), final: true }]
  }
}

/** Read-only view of a locally displayed PeerSync room transcript. */
export function buildPeerRoomTranscript(
  room: Pick<PeerRoomView, 'title' | 'members' | 'bots'>,
  messages: readonly PeerRoomMessageView[],
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): TranscriptDocument {
  const me = translate(locale, 'Me')
  const memberName = (peerId: string): string =>
    room.members.find((member) => member.peerId === peerId)?.label?.trim() || peerId.slice(0, 8)
  const participants: TranscriptParticipant[] = [{ name: me, role: 'user' }]
  for (const member of room.members) {
    participants.push({ name: memberName(member.peerId), role: 'member' })
  }
  for (const bot of room.bots) {
    participants.push({ name: bot.displayName, role: 'bot' })
  }
  return {
    kind: 'peer-room',
    title: room.title,
    exportedAt: exportedAt.getTime(),
    participants,
    messages: messages.map((message): TranscriptMessage => {
      const outgoing = message.direction === 'out'
      const botName = message.botName?.trim()
      return {
        sender: outgoing ? me : botName || memberName(message.from),
        role: outgoing ? 'user' : botName ? 'assistant' : 'member',
        timestamp: message.at,
        text: message.body
      }
    })
  }
}

export function buildConversationMarkdown(
  bot: Pick<Bot, 'name' | 'platformId'>,
  platformName: string,
  messages: readonly ChatMessage[],
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): string {
  return serializeTranscriptMarkdown(
    buildBotTranscript(bot, platformName, messages, locale, exportedAt),
    transcriptMarkdownLabels(locale)
  )
}

export function buildConversationJson(
  bot: Pick<Bot, 'name' | 'platformId'>,
  platformName: string,
  messages: readonly ChatMessage[],
  exportedAt: Date = new Date(),
  locale: Locale = 'en'
): string {
  return serializeTranscriptJson(buildBotTranscript(bot, platformName, messages, locale, exportedAt))
}

export function buildRoomMarkdown(
  room: CollabRoom,
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): string {
  return serializeTranscriptMarkdown(buildRoomTranscript(room, locale, exportedAt), transcriptMarkdownLabels(locale))
}

export function buildRoomJson(room: CollabRoom, exportedAt: Date = new Date(), locale: Locale = 'en'): string {
  return serializeTranscriptJson(buildRoomTranscript(room, locale, exportedAt))
}

export function buildPeerRoomMarkdown(
  room: Pick<PeerRoomView, 'title' | 'members' | 'bots'>,
  messages: readonly PeerRoomMessageView[],
  locale: Locale = 'zh',
  exportedAt: Date = new Date()
): string {
  return serializeTranscriptMarkdown(
    buildPeerRoomTranscript(room, messages, locale, exportedAt),
    transcriptMarkdownLabels(locale)
  )
}

export function buildPeerRoomJson(
  room: Pick<PeerRoomView, 'title' | 'members' | 'bots'>,
  messages: readonly PeerRoomMessageView[],
  exportedAt: Date = new Date(),
  locale: Locale = 'en'
): string {
  return serializeTranscriptJson(buildPeerRoomTranscript(room, messages, locale, exportedAt))
}

/** Browser fallback used outside Electron (`npm run dev:web`). */
export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  try {
    link.click()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1500)
  }
}
