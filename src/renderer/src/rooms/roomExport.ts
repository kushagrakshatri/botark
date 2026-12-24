import { buildRoomJson, buildRoomTranscript } from '@/lib/conversationExport'
import { saveTranscript, saveTranscriptContent, type TranscriptExportOutcome } from '@/services/transcriptExport'
import { usePrefsStore } from '@/store/prefsStore'
import { roomMarkdown, type CollabRoom } from './model'
import { roomDisplayTitle } from './roomTitle'

export const NEW_ROOM_ID = 'room-create'

export function exportRoomMarkdownFile(room: CollabRoom, finalId?: string): Promise<TranscriptExportOutcome> {
  // An explicit final message exports just that answer; otherwise the whole room transcript.
  if (finalId && room.messages.some((message) => message.id === finalId)) {
    return saveTranscriptContent(roomDisplayTitle(room), 'md', roomMarkdown(room, finalId))
  }
  const locale = usePrefsStore.getState().locale
  return saveTranscript(buildRoomTranscript(room, locale), 'md', locale)
}

export function exportRoomJsonFile(room: CollabRoom): Promise<TranscriptExportOutcome> {
  const locale = usePrefsStore.getState().locale
  return saveTranscriptContent(roomDisplayTitle(room), 'json', buildRoomJson(room, new Date(), locale))
}
