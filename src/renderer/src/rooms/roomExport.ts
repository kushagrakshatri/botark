import { buildRoomFinalTranscript, buildRoomTranscript } from '@/lib/conversationExport'
import { saveTranscript, type TranscriptExportOutcome } from '@/services/transcriptExport'
import { usePrefsStore } from '@/store/prefsStore'
import type { CollabRoom } from './model'

export const NEW_ROOM_ID = 'room-create'

export function exportRoomMarkdownFile(room: CollabRoom, finalId?: string): Promise<TranscriptExportOutcome> {
  const locale = usePrefsStore.getState().locale
  // An explicit final message exports just that answer; otherwise the whole room transcript.
  const doc = finalId ? buildRoomFinalTranscript(room, finalId, locale) : buildRoomTranscript(room, locale)
  return saveTranscript(doc, 'md', locale)
}
