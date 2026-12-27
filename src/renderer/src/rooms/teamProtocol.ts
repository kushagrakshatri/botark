import type { RoomMember } from './model'

/**
 * Display and @mention resolution helpers for collaboration rooms.
 *
 * Team v3: control flow is owned exclusively by the main-process TeamEngine
 * and Conductor. Agent prose markers ([HANDOFF], [FINAL], [CHECKPOINT], [LEAD],
 * [PASS], [TEAM_ACTION], ```botark-team```) are plain message content and NEVER
 * parsed to drive team routing.
 */

export function normalizeMentionName(name: string): string {
  return name.normalize('NFC').replace(/[\p{Zs}\t]+/gu, ' ').replace(/ *[·•・] */g, '·').trim().toLowerCase()
}

export function shortMentionAliases(normalizedName: string): string[] {
  const aliases = new Set<string>()
  const dotIdx = normalizedName.indexOf('·')
  const beforeDot = dotIdx > 0 ? normalizedName.slice(0, dotIdx).trim() : ''
  if (beforeDot) aliases.add(beforeDot)
  for (const base of [normalizedName, beforeDot]) {
    if (!base) continue
    const stripped = base.replace(/ bot$/u, '').trim()
    if (stripped && stripped !== base) aliases.add(stripped)
  }
  aliases.delete(normalizedName)
  return [...aliases]
}

/**
 * Resolves a member reference against `roster` in strict priority order:
 * 1. Exact `member.botId`
 * 2. Normalized full `member.name` (stripping optional leading `@`/`＠`)
 * 3. Unambiguous short alias (prefix before `·`/`•`/`・` or base before trailing ` bot`,
 *    only when unique in `roster`).
 */
export function resolveTeamMemberTarget(
  raw: string,
  roster: ReadonlyArray<RoomMember>
): RoomMember | undefined {
  const trimmed = raw.trim()
  if (!trimmed || !roster.length) return undefined

  // 1. Exact botId match
  for (const member of roster) {
    if (member.botId === trimmed) return member
  }

  // 2. Normalized full display name (optional leading @ / ＠)
  const strippedAt = trimmed.replace(/^[@＠]+/u, '').trim()
  if (!strippedAt) return undefined
  const normalizedTarget = normalizeMentionName(strippedAt)
  if (!normalizedTarget) return undefined

  const fullNames = new Set<string>()
  for (const member of roster) {
    const norm = normalizeMentionName(member.name)
    if (!norm) continue
    fullNames.add(norm)
    if (norm === normalizedTarget) return member
  }

  // 3. Unambiguous short alias
  const aliasCandidates = new Map<string, RoomMember | null>()
  for (const member of roster) {
    const norm = normalizeMentionName(member.name)
    if (!norm) continue
    for (const alias of shortMentionAliases(norm)) {
      if (fullNames.has(alias)) continue
      const existing = aliasCandidates.get(alias)
      if (existing === undefined) aliasCandidates.set(alias, member)
      else if (existing && existing.botId !== member.botId) aliasCandidates.set(alias, null)
    }
  }

  return aliasCandidates.get(normalizedTarget) ?? undefined
}
