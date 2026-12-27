import { desktopCopy } from '@/lib/desktopCopy'
import type { CollabRoom } from './model'

export const COORDINATOR_ROOM_SUFFIX = ' · 管理员调度'
export const DEFAULT_THREAD_TITLE = 'Team Thread'

const GENERIC_PLACEHOLDER_TITLES = new Set([
  'new thread',
  'team thread',
  'untitled',
  '新话题',
  '新群聊'
])

const EMAIL_SEGMENT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i
const MEMBER_LIST_SPLIT_RE = /\s*(?:·|,|、|\+)\s*/
const NUMBERED_MEMBER_SUFFIX_RE = /\s*\(\d+\)$/
const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u

/** Localize the auto-generated coordinator-room suffix for display. */
export function roomDisplayTitle(room: Pick<CollabRoom, 'title' | 'coordinatorId'>): string {
  if (!room.coordinatorId || !room.title.endsWith(COORDINATOR_ROOM_SUFFIX)) return room.title
  return room.title.slice(0, -COORDINATOR_ROOM_SUFFIX.length) + desktopCopy(COORDINATOR_ROOM_SUFFIX, ' · Admin-managed')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Returns `true` when a room title is blank, a generic placeholder, or looks like an
 * auto-generated member-list concatenation (even after members were removed or duplicated).
 * Returns `false` for explicit human project titles like "Hearsay" or "Adapt • Hard Team".
 */
export function isGenericRoomTitle(
  title: string,
  members: ReadonlyArray<{ name: string }>
): boolean {
  const trimmed = title.trim()
  if (!trimmed) return true
  if (GENERIC_PLACEHOLDER_TITLES.has(trimmed.toLowerCase())) return true
  if (trimmed.endsWith(COORDINATOR_ROOM_SUFFIX) || trimmed.endsWith(' · Admin-managed')) {
    return false
  }

  const segments = trimmed
    .split(MEMBER_LIST_SPLIT_RE)
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length < 2) return false

  const exactNames = new Set<string>()
  const shortNames = new Set<string>()
  for (const member of members) {
    const raw = member.name.trim().toLowerCase()
    if (!raw) continue
    const base = raw.replace(NUMBERED_MEMBER_SUFFIX_RE, '').trim()
    exactNames.add(raw)
    if (base) exactNames.add(base)

    for (const part of base.split(/\s*·\s*/)) {
      const cleanPart = part.trim()
      if (cleanPart) exactNames.add(cleanPart)
      const firstWord = cleanPart.split(/\s+/)[0]
      if (firstWord && firstWord.length >= 2) shortNames.add(firstWord)
    }

    const firstToken = base.split(/\s+/)[0]
    if (firstToken && firstToken.length >= 2) shortNames.add(firstToken)
  }

  let matchedMemberCount = 0
  let matchedAnyCount = 0
  for (const segment of segments) {
    const norm = segment.toLowerCase()
    const normBase = norm.replace(NUMBERED_MEMBER_SUFFIX_RE, '').trim()
    const botShort = normBase.replace(/\s+(?:bot|ai)$/i, '').trim()
    const isMember =
      exactNames.has(norm) ||
      exactNames.has(normBase) ||
      shortNames.has(norm) ||
      shortNames.has(normBase) ||
      (botShort !== normBase && (exactNames.has(botShort) || shortNames.has(botShort)))
    if (isMember) {
      matchedMemberCount++
      matchedAnyCount++
    } else if (EMAIL_SEGMENT_RE.test(segment)) {
      matchedAnyCount++
    }
  }

  if (matchedAnyCount === segments.length && matchedAnyCount >= 2) return true
  if (trimmed.includes(' · ') && matchedAnyCount >= 2) return true
  if (matchedMemberCount >= 1 && matchedAnyCount >= 2 && matchedAnyCount / segments.length >= 0.5) {
    return true
  }
  return false
}

const ENGLISH_FILLER_RE =
  /^(?:good\s+(?:morning|afternoon|evening)|(?:hey|hi|hello)\s+(?:everyone|team|folks|guys|all|there)|hey|hi|hello|yo|quick\s+(?:question|ask)|(?:can|could|would|will)\s+you\s+please|(?:can|could)\s+we\s+please|(?:can|could|would|will)\s+you|(?:can|could)\s+we|please|pls|plz|help\s+(?:me|us)|i\s+(?:need|want)\s+you\s+to)(?:\b)(?:\s*[,，:：;；!！\-—–]+\s*|\s+|$)/i

const CJK_FILLER_RE =
  /^(?:大家好|各位好|请帮我|请问一下|请问|麻烦帮我|麻烦一下|麻烦|帮我|请)(?:\s*[,，:：;；!！\-—–]*\s*)/

const GENERIC_LEADING_MENTION_RE =
  /^[@＠](?:[^\s@＠,，:：;；!！?？/()]+(?:\s*·\s*[^\s@＠,，:：;；!！?？/()]+)+|[^\s@＠,，:：;；!！?？/()]+\s*\(\d+\)|[^\s@＠,，:：;；!！?？/()]+\s+(?:bot|ai)(?=$|[\s,，:：;；!！?？\-—–/&、])|[^\s@＠,，:：;；!！?？/()]+)(?:\s*[,，:：\-—–&/、]+\s*|\s+|$)/i

function stripLeadingMention(text: string, memberRegexes: readonly RegExp[]): string {
  for (const re of memberRegexes) {
    const match = re.exec(text)
    if (match) return text.slice(match[0].length)
  }
  const generic = GENERIC_LEADING_MENTION_RE.exec(text)
  if (generic) return text.slice(generic[0].length)
  return text
}

function cleanPromptLine(rawLine: string, memberRegexes: readonly RegExp[]): string {
  let line = rawLine.trim()
  if (!line) return ''

  // Strip leading markdown headings, blockquotes, and list bullets.
  line = line.replace(/^(?:\s*(?:>+|#{1,6}|[-*+]|\d+[.)])\s+)+/, '')

  // Convert markdown images / links to their visible label before stripping URLs.
  line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')

  // Remove bare URLs.
  line = line.replace(/\bhttps?:\/\/\S+/gi, ' ')
  line = line.replace(/\bwww\.\S+/gi, ' ')

  // Strip inline markdown formatting without breaking snake_case identifiers.
  line = line.replace(/`([^`]+)`/g, '$1').replace(/`/g, '')
  line = line.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*\*/g, '')
  line = line.replace(/__([^_]+)__/g, '$1').replace(/__/g, '')
  line = line.replace(/~~([^~]+)~~/g, '$1').replace(/~~/g, '')
  line = line.replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/g, '$1$2')
  line = line.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1$2')

  line = line.replace(/\s+/g, ' ').trim()

  // Repeatedly strip leading @mentions and polite filler prefixes (in any order).
  for (let pass = 0; pass < 12 && line; pass++) {
    const before = line
    line = line.replace(/^[\s,，:：;；\-—–·•|/]+/, '')
    line = stripLeadingMention(line, memberRegexes).trimStart()
    line = line.replace(ENGLISH_FILLER_RE, '').trimStart()
    line = line.replace(CJK_FILLER_RE, '').trimStart()
    if (line === before) break
  }

  line = line.replace(/^[\s,，:：;；\-—–·•|/]+/, '').trim()
  if (!line || !MEANINGFUL_CHAR_RE.test(line)) return ''

  // Take the first meaningful sentence from the line.
  const sentenceBreak = /[。！？]|[!?](?=\s|$)|\.(?=\s+[\p{Lu}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\s*$)/u.exec(line)
  if (sentenceBreak) {
    const endIdx = sentenceBreak[0] === '?' ? sentenceBreak.index + 1 : sentenceBreak.index
    const candidate = line.slice(0, endIdx).trim()
    if (candidate && MEANINGFUL_CHAR_RE.test(candidate)) {
      line = candidate
    }
  }

  line = line.replace(/\s+/g, ' ').replace(/[\s.,:;。，：；\-—–]+$/, '').trim()
  return MEANINGFUL_CHAR_RE.test(line) ? line : ''
}

function truncateTitleCleanly(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  if (maxChars <= 1) return '…'.slice(0, maxChars)

  const budget = maxChars - 1
  let sliced = chars.slice(0, budget).join('')
  const nextChar = chars[budget] ?? ''
  if (nextChar && !/\s/.test(nextChar)) {
    const lastSpace = sliced.lastIndexOf(' ')
    if (lastSpace >= Math.floor(budget * 0.4)) {
      sliced = sliced.slice(0, lastSpace)
    }
  }
  sliced = sliced.replace(/[\s.,:;!?\-—–/(&·，。：；、]+$/, '').trim()
  if (!sliced) sliced = chars.slice(0, budget).join('').trim()
  return `${sliced}…`
}

/**
 * Derives a concise, readable room title from a user's first prompt.
 * Strips leading @mentions, markdown formatting, URLs, and polite filler prefixes,
 * trims cleanly on a word boundary to `<= maxChars`, and returns `''` if nothing
 * meaningful remains.
 */
export function deriveRoomTitleFromPrompt(
  prompt: string,
  maxChars = 48,
  members?: ReadonlyArray<{ name: string }>
): string {
  if (!prompt || maxChars <= 0) return ''

  const memberRegexes = (members ?? [])
    .map((m) => m.name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(
      (name) =>
        new RegExp(
          `^[@＠]${escapeRegExp(name)}(?:\\s*[,，:：\\-—–&/、]+\\s*|\\s+|$)`,
          'i'
        )
    )

  // Drop fenced code blocks so pasted snippets don't become room titles.
  const withoutFences = prompt.replace(/```[\s\S]*?```/g, '\n')
  const lines = withoutFences.split(/\r?\n/)

  let chosen = ''
  for (const rawLine of lines) {
    const cleaned = cleanPromptLine(rawLine, memberRegexes)
    if (cleaned) {
      chosen = cleaned
      break
    }
  }
  if (!chosen) return ''

  const truncated = truncateTitleCleanly(chosen, maxChars)
  if (/^[a-z]/.test(truncated)) {
    return truncated[0]!.toUpperCase() + truncated.slice(1)
  }
  return truncated
}
