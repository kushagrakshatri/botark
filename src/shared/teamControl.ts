/** A deliberately small wire protocol: prose never grants authority or signals completion. */
export type TeamReplyControl = 'result' | 'final' | 'handoff' | 'needs_user' | 'checkpoint' | 'status' | 'tool'
export type TeamBriefIntent = 'new' | 'continue' | 'status' | 'reply'
export type RoomTurnLifecycle = 'completed' | 'pending'

const controls: Record<string, TeamReplyControl> = {
  '[RESULT]': 'result', '[FINAL]': 'final', '[HANDOFF]': 'handoff', '[NEEDS YOU]': 'needs_user',
  '[CHECKPOINT]': 'checkpoint', '[STATUS]': 'status', '[TOOL]': 'tool'
}
export function teamReplyControl(text: string): TeamReplyControl | undefined {
  const line = text.trimStart().split('\n', 1)[0]!.trimEnd()
  for (const [token, control] of Object.entries(controls)) {
    if (line === token || line.startsWith(token + ' ')) return control
  }
}
export function isTerminalTeamReply(text: string): boolean {
  const control = teamReplyControl(text)
  return control === 'result' || control === 'final' || control === 'handoff' || control === 'needs_user' || control === 'tool'
}
export function teamBriefIntent(text: string, explicit?: TeamBriefIntent): TeamBriefIntent {
  if (explicit) return explicit
  const body = text.trimStart()
  for (const [tag, intent] of [['[NEW TASK]', 'new'], ['[NEW GOAL]', 'new'], ['[CONTINUE]', 'continue'], ['[STATUS]', 'status']] as const) {
    if (body === tag || body.startsWith(tag + ' ') || body.startsWith(tag + '\n')) return intent
  }
  return 'reply'
}

/** Exact, previously recorded artifact URIs/IDs on the first protocol line. */
export function finalEvidenceRefs(text: string): string[] | undefined {
  const line = text.trimStart().split('\n', 1)[0]!.trimEnd()
  if (!line.startsWith('[FINAL] ')) return undefined
  const payload = line.slice('[FINAL] '.length)
  if (!payload.startsWith('{')) return undefined // legacy [FINAL] answer syntax
  try {
    const value = JSON.parse(payload) as { evidence?: unknown }
    if (!value || !Array.isArray(value.evidence) || !value.evidence.length || value.evidence.length > 32 ||
      value.evidence.some(v => typeof v !== 'string' || !v || v.length > 2048)) return []
    return value.evidence
  } catch { return [] }
}
