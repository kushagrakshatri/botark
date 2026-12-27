import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, RefreshCw, Sparkles, ThumbsDown, ThumbsUp, UsersRound } from 'lucide-react'
import { asObj } from '@shared/parse'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/muse/RefreshButton'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { cn } from '@/lib/cn'
import { getBridge } from '@/lib/bridge'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { cleanSidebarError, isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { selectDefaultCollabBots } from '@/rooms/model'
import { addRoom, submitBrief } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'

export interface MuseFeedStat {
  label: string
  value: string
}

export interface MuseFeedUnit {
  id: string
  title: string
  summary?: string
  kicker?: string
  emoji?: string
  stats?: MuseFeedStat[]
  source?: string
  url?: string
  imageUrl?: string
  mediaHandle?: string
  reaction?: string
  updatedAtMs?: number
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

const PROMPT_KEYS = [
  'free_text',
  'full_prompt',
  'freeText',
  'fullPrompt',
  'prompt',
  'text',
  'content',
  'instructions',
  'body',
  'value',
  'description',
  'custom_prompt',
  'customPrompt',
  'active_prompt',
  'activePrompt',
  'prompts',
  'data',
  'result'
] as const

const DIRECT_UNIT_ARRAY_KEYS = [
  'units',
  'items',
  'feed',
  'entries',
  'results',
  'cards',
  'posts',
  'feed_units',
  'feedUnits'
] as const

const GROUPED_COLLECTION_KEYS = [
  'editions',
  'sections',
  'groups',
  'batches',
  'days',
  'buckets'
] as const
const ALL_COLLECTION_KEYS = [...DIRECT_UNIT_ARRAY_KEYS, ...GROUPED_COLLECTION_KEYS] as const
const WRAPPER_OBJECT_KEYS = ['data', 'result', 'feed', 'payload', 'response'] as const
const UNIT_SUB_OBJECT_KEYS = ['content', 'payload', 'card', 'data', 'unit', 'item', 'article'] as const
const TEXT_SPAN_KEYS = [
  'body_md',
  'bodyMd',
  'text',
  'value',
  'content',
  'markdown',
  'plain_text',
  'plainText',
  'body',
  'summary',
  'blurb',
  'paragraphs',
  'blocks',
  'segments',
  'spans',
  'children',
  'headline',
  'label',
  'name',
  'title'
] as const
const URL_FIELD_KEYS = [
  'url',
  'href',
  'link',
  'canonical_url',
  'canonicalUrl',
  'source_url',
  'sourceUrl',
  'target_url',
  'targetUrl',
  'action_url',
  'actionUrl',
  'uri',
  'cta',
  'action',
  'source'
] as const

function safeText(val: unknown, depth = 0): string {
  if (typeof val === 'string') return val.trim()
  if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  if (depth >= 5 || val == null) return ''
  if (Array.isArray(val)) {
    const parts: string[] = []
    for (const item of val) {
      const piece = safeText(item, depth + 1)
      if (piece) parts.push(piece)
    }
    return parts.join(' ').trim()
  }
  const obj = asObj(val)
  if (!obj) return ''
  for (const key of TEXT_SPAN_KEYS) {
    if (key in obj) {
      const piece = safeText(obj[key], depth + 1)
      if (piece) return piece
    }
  }
  return ''
}

function safeId(val: unknown): string {
  if (typeof val === 'string') return val.trim()
  if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  return ''
}

function safeUrl(val: unknown, depth = 0): string {
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return /^https?:\/\//i.test(trimmed) ? trimmed : ''
  }
  if (depth >= 5 || val == null) return ''
  if (Array.isArray(val)) {
    for (const item of val) {
      const found = safeUrl(item, depth + 1)
      if (found) return found
    }
    return ''
  }
  const obj = asObj(val)
  if (!obj) return ''
  for (const key of URL_FIELD_KEYS) {
    if (key in obj) {
      const found = safeUrl(obj[key], depth + 1)
      if (found) return found
    }
  }
  return ''
}

function extractPromptText(val: unknown, depth = 0): string {
  if (typeof val === 'string') return val.trim()
  if (depth >= 5 || val == null) return ''
  if (Array.isArray(val)) {
    for (const item of val) {
      const found = extractPromptText(item, depth + 1)
      if (found) return found
    }
    return ''
  }
  const obj = asObj(val)
  if (!obj) return ''
  for (const key of PROMPT_KEYS) {
    if (key in obj) {
      const found = extractPromptText(obj[key], depth + 1)
      if (found) return found
    }
  }
  return ''
}

interface FeedUnitContext {
  generatedAtMs?: number
  editionTitle?: string
  localDate?: string
}

interface CollectedFeedUnit {
  unit: Record<string, unknown>
  context: FeedUnitContext
}

function isObjectCollectionArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false
  if (value.length === 0) return true
  return value.some((entry) => entry !== null && typeof entry === 'object')
}

function mergeContainerContext(
  obj: Record<string, unknown>,
  parent: FeedUnitContext
): FeedUnitContext {
  const generatedAtMs =
    parseTimestampMs(
      obj['generated_at_ms'] ??
        obj['generatedAtMs'] ??
        obj['generated_at'] ??
        obj['generatedAt']
    ) ?? parent.generatedAtMs
  const ownTitle = safeText(obj['title'] ?? obj['edition_title'] ?? obj['editionTitle'])
  const editionTitle = ownTitle || parent.editionTitle
  const ownLocalDate =
    typeof obj['local_date'] === 'string' && obj['local_date'].trim()
      ? obj['local_date'].trim()
      : typeof obj['localDate'] === 'string' && obj['localDate'].trim()
        ? obj['localDate'].trim()
        : ''
  const localDate = ownLocalDate || parent.localDate
  if (
    generatedAtMs === parent.generatedAtMs &&
    editionTitle === parent.editionTitle &&
    localDate === parent.localDate
  ) {
    return parent
  }
  return {
    ...(generatedAtMs !== undefined ? { generatedAtMs } : {}),
    ...(editionTitle ? { editionTitle } : {}),
    ...(localDate ? { localDate } : {})
  }
}

function extractFeedUnits(raw: unknown): CollectedFeedUnit[] {
  const out: CollectedFeedUnit[] = []
  const visited = new WeakSet<object>()

  const walk = (node: unknown, depth: number, context: FeedUnitContext): void => {
    if (depth > 6 || node == null || typeof node !== 'object') return
    if (visited.has(node)) return
    visited.add(node)

    if (Array.isArray(node)) {
      for (const item of node) {
        if (Array.isArray(item)) {
          walk(item, depth + 1, context)
          continue
        }
        const obj = asObj(item)
        if (!obj) continue
        let isContainer = false
        for (const key of ALL_COLLECTION_KEYS) {
          if (isObjectCollectionArray(obj[key])) {
            isContainer = true
            walk(obj[key], depth + 1, mergeContainerContext(obj, context))
          }
        }
        if (!isContainer) {
          out.push({ unit: obj, context })
        }
      }
      return
    }

    const obj = asObj(node)
    if (!obj) return
    let foundCollection = false
    for (const key of ALL_COLLECTION_KEYS) {
      if (isObjectCollectionArray(obj[key])) {
        foundCollection = true
        walk(obj[key], depth + 1, mergeContainerContext(obj, context))
      }
    }
    if (!foundCollection) {
      for (const key of WRAPPER_OBJECT_KEYS) {
        if (asObj(obj[key])) {
          walk(obj[key], depth + 1, mergeContainerContext(obj, context))
        }
      }
    }
  }

  walk(raw, 0, {})
  return out
}

function collectUnitSources(o: Record<string, unknown>): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = []
  const seen = new Set<Record<string, unknown>>([o])
  const queue: Array<{ obj: Record<string, unknown>; depth: number }> = [{ obj: o, depth: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()!
    sources.push(current.obj)
    if (current.depth >= 5) continue
    for (const key of UNIT_SUB_OBJECT_KEYS) {
      const sub = asObj(current.obj[key])
      if (sub && !seen.has(sub)) {
        seen.add(sub)
        queue.push({ obj: sub, depth: current.depth + 1 })
      }
    }
  }
  return sources
}

function pickId(sources: readonly Record<string, unknown>[], keys: readonly string[]): string {
  for (const key of keys) {
    for (const src of sources) {
      if (key in src) {
        const value = safeId(src[key])
        if (value) return value
      }
    }
  }
  return ''
}

function pickText(sources: readonly Record<string, unknown>[], keys: readonly string[]): string {
  for (const key of keys) {
    for (const src of sources) {
      if (key in src) {
        const value = safeText(src[key])
        if (value) return value
      }
    }
  }
  return ''
}

function pickUrl(sources: readonly Record<string, unknown>[], keys: readonly string[]): string {
  for (const key of keys) {
    for (const src of sources) {
      if (key in src) {
        const value = safeUrl(src[key])
        if (value) return value
      }
    }
  }
  return ''
}

function extractMediaHandle(sources: readonly Record<string, unknown>[]): string {
  const direct = pickId(sources, ['media_handle', 'mediaHandle'])
  if (direct) return direct
  for (const key of ['media', 'images', 'image'] as const) {
    for (const src of sources) {
      const raw = src[key]
      const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
      for (const entry of entries) {
        const obj = asObj(entry)
        if (!obj) continue
        const handle = safeId(
          obj['handle'] ?? obj['media_handle'] ?? obj['mediaHandle'] ?? obj['id']
        )
        if (handle) return handle
      }
    }
  }
  return ''
}

function extractReaction(sources: readonly Record<string, unknown>[]): string {
  let raw = pickText(sources, ['reaction', 'user_reaction', 'userReaction']).toLowerCase()
  if (!raw) {
    for (const key of ['reaction', 'user_reaction', 'userReaction'] as const) {
      for (const src of sources) {
        const obj = asObj(src[key])
        if (!obj) continue
        const candidate = safeText(obj['type'] ?? obj['kind'] ?? obj['state'] ?? obj['status']).toLowerCase()
        if (candidate) {
          raw = candidate
          break
        }
      }
      if (raw) break
    }
  }
  if (raw) {
    if (raw === 'none' || raw === 'neutral') return ''
    if (raw === 'like' || raw === 'liked' || raw === 'love' || raw === 'loved' || raw === 'thumbs_up') {
      return 'like'
    }
    if (raw === 'dislike' || raw === 'disliked' || raw === 'thumbs_down') {
      return 'dislike'
    }
    return raw
  }
  for (const src of sources) {
    if (src['loved'] === true || src['liked'] === true) return 'like'
    if (src['disliked'] === true) return 'dislike'
  }
  return ''
}

function extractSourceLabel(sources: readonly Record<string, unknown>[]): string {
  const direct = pickText(sources, [
    'source',
    'attribution',
    'publisher',
    'author',
    'domain',
    'topic',
    'category',
    'provider',
    'source_name',
    'sourceName',
    'site_name',
    'siteName',
    'byline'
  ])
  if (direct) return direct
  for (const key of ['sources', 'attributions', 'citations'] as const) {
    for (const src of sources) {
      const raw = src[key]
      const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
      for (const entry of entries) {
        const obj = asObj(entry)
        if (!obj) continue
        const label = safeText(
          obj['name'] ??
            obj['publisher'] ??
            obj['source'] ??
            obj['brand'] ??
            obj['domain'] ??
            obj['title'] ??
            obj['label']
        )
        if (label) return label
      }
    }
  }
  return ''
}

function extractTimestampMs(sources: readonly Record<string, unknown>[]): number | undefined {
  for (const key of [
    'updated_at_ms',
    'updatedAtMs',
    'updated_at',
    'updatedAt',
    'created_at_ms',
    'createdAtMs',
    'created_at',
    'createdAt',
    'published_at_ms',
    'publishedAtMs',
    'published_at',
    'publishedAt',
    'generated_at_ms',
    'generatedAtMs',
    'generated_at',
    'generatedAt',
    'timestamp_ms',
    'timestampMs',
    'timestamp'
  ] as const) {
    for (const src of sources) {
      if (key in src) {
        const ts = parseTimestampMs(src[key])
        if (ts !== undefined) return ts
      }
    }
  }
  return undefined
}

function museRpcFailure(raw: unknown): string | undefined {
  const seen = new Set<Record<string, unknown>>()
  const inspect = (value: unknown): string | undefined => {
    const root = asObj(value)
    if (!root || seen.has(root)) return undefined
    seen.add(root)
    if (root['ok'] === false || root['success'] === false || Boolean(root['error'])) {
      const detail =
        safeText(root['error']) ||
        safeText(root['message']) ||
        safeText(root['detail']) ||
        safeText(root['reason'])
      return detail || 'Request failed'
    }
    if ('result' in root) return inspect(root['result'])
    return undefined
  }
  return inspect(raw)
}

const MAX_FEED_STATS = 4
const MARKDOWN_HTTPS_LINK_RE = /\[[^\]]+\]\((https:\/\/(?:[^\s()]+|\([^\s()]*\))+)\)/i
const INLINE_MD_TOKEN_RE =
  /\[([^\]]+)\]\(((?:[^\s()]+|\([^\s()]*\))+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g

function extractStats(sources: readonly Record<string, unknown>[]): MuseFeedStat[] {
  const out: MuseFeedStat[] = []
  for (const key of ['stats', 'metrics'] as const) {
    for (const src of sources) {
      const raw = src[key]
      if (!Array.isArray(raw)) continue
      for (const entry of raw) {
        if (out.length >= MAX_FEED_STATS) return out
        const obj = asObj(entry)
        if (!obj) continue
        const label = safeText(obj['label'] ?? obj['name'] ?? obj['key'] ?? obj['title'])
        const value = safeText(obj['value'] ?? obj['val'] ?? obj['text'] ?? obj['amount'] ?? obj['metric'])
        if (label && value) out.push({ label, value })
      }
      if (out.length > 0) return out
    }
  }
  return out
}

function extractFirstHttpsMarkdownUrl(markdown: string): string {
  if (!markdown) return ''
  const match = MARKDOWN_HTTPS_LINK_RE.exec(markdown)
  if (!match?.[1]) return ''
  try {
    const parsed = new URL(match[1])
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

function renderInlineMarkdown(text: string): ReactNode {
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let tokenIndex = 0
  INLINE_MD_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_MD_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const [, linkLabel, linkHref, boldText, codeText] = match
    if (linkLabel !== undefined && linkHref !== undefined) {
      const safeHref = safeUrl(linkHref)
      if (safeHref) {
        nodes.push(
          <a
            key={`md-link-${tokenIndex++}`}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-ink underline decoration-line underline-offset-2 hover:decoration-ink"
          >
            {linkLabel}
          </a>
        )
      } else {
        nodes.push(linkLabel)
      }
    } else if (boldText !== undefined) {
      nodes.push(
        <strong key={`md-bold-${tokenIndex++}`} className="font-medium text-ink">
          {boldText}
        </strong>
      )
    } else if (codeText !== undefined) {
      nodes.push(
        <code
          key={`md-code-${tokenIndex++}`}
          className="rounded bg-sunken px-1 py-0.5 font-mono text-[11px] text-ink"
        >
          {codeText}
        </code>
      )
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes.length > 0 ? nodes : text
}

/**
 * Defensively parses Muse `feed.list` payloads across flat, nested (`data`/`result`/`feed`),
 * and grouped (`days[].editions[].units[]`, `sections`/`groups`/`batches`/`days`/`buckets`)
 * shapes without ever coercing objects to `[object Object]`.
 */
export function parseMuseFeedResponse(raw: unknown): MuseFeedUnit[] {
  const list = extractFeedUnits(raw)
  const out: MuseFeedUnit[] = []
  const seen = new Set<string>()
  for (let i = 0; i < list.length; i++) {
    const { unit: o, context } = list[i]!
    const sources = collectUnitSources(o)

    const id = pickId(sources, ['id', 'unit_id', 'unitId', 'uuid', 'card_id', 'cardId'])
    const title = pickText(sources, ['title', 'headline', 'heading', 'name', 'subject'])
    const bodyMd = pickText(sources, ['body_md', 'bodyMd'])
    let summary =
      bodyMd ||
      pickText(sources, [
        'summary',
        'body',
        'blurb',
        'markdown',
        'paragraphs',
        'blocks',
        'segments',
        'text',
        'description',
        'snippet',
        'copy',
        'preview'
      ])
    if (!summary) {
      for (const src of sources) {
        const rawContent = src['content']
        if (typeof rawContent === 'string' || Array.isArray(rawContent)) {
          const text = safeText(rawContent)
          if (text) {
            summary = text
            break
          }
        }
      }
    }

    const resolvedId = id || `feed_${i}`
    const resolvedTitle = title || summary.slice(0, 120)
    if (!resolvedTitle || seen.has(resolvedId)) continue
    seen.add(resolvedId)

    const emoji = pickText(sources, ['emoji', 'icon_emoji', 'iconEmoji'])
    const kicker = pickText(sources, ['kicker', 'category'])
    const source = extractSourceLabel(sources) || context.editionTitle || context.localDate || kicker || ''
    const stats = extractStats(sources)
    const directUrl = pickUrl(sources, [
      'url',
      'link',
      'source_url',
      'sourceUrl',
      'canonical_url',
      'canonicalUrl',
      'href',
      'links',
      'citations',
      'sources',
      'cta',
      'action',
      'actions'
    ])
    const url = directUrl || extractFirstHttpsMarkdownUrl(bodyMd || summary)
    const imageUrl = pickUrl(sources, [
      'image_url',
      'imageUrl',
      'thumbnail_url',
      'thumbnailUrl',
      'cover_url',
      'coverUrl',
      'image',
      'thumbnail',
      'images',
      'media'
    ])
    const mediaHandle = extractMediaHandle(sources)
    const reaction = extractReaction(sources)
    const updatedAtMs = extractTimestampMs(sources) ?? context.generatedAtMs

    out.push({
      id: resolvedId,
      title: resolvedTitle,
      ...(summary && summary !== resolvedTitle ? { summary } : {}),
      ...(kicker ? { kicker } : {}),
      ...(emoji ? { emoji } : {}),
      ...(stats.length > 0 ? { stats } : {}),
      ...(source ? { source } : {}),
      ...(url ? { url } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(mediaHandle ? { mediaHandle } : {}),
      ...(reaction ? { reaction } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {})
    })
  }
  return out
}

/** Extracts the active feed prompt from Muse `feed.prompt.get` without ever returning `[object Object]`. */
export function parseMuseFeedPrompt(raw: unknown): string {
  return extractPromptText(raw, 0)
}

export function FeedSection({ accountId, botId }: { accountId: string; botId?: string }) {
  useDesktopLocale()
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const [units, setUnits] = useState<MuseFeedUnit[]>([])
  const [prompt, setPrompt] = useState('')
  const [promptDraft, setPromptDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  const [hint, setHint] = useState<string>()

  const refresh = useCallback(async () => {
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    setLoading(true)
    setError(undefined)
    try {
      const [feedRaw, promptRaw] = await Promise.all([
        muse.rpc({ accountId, method: 'feed.list', params: {} }),
        muse.rpc({ accountId, method: 'feed.prompt.get', params: {} }).catch(() => null)
      ])
      const parsedUnits = parseMuseFeedResponse(feedRaw)
      setUnits(parsedUnits)
      const feedFailure = museRpcFailure(feedRaw)
      if (feedFailure && parsedUnits.length === 0) {
        setError(cleanSidebarError(feedFailure))
      }
      const fetchedPrompt = parseMuseFeedPrompt(promptRaw)
      setPrompt(fetchedPrompt)
      setPromptDraft(fetchedPrompt)
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
  }, [refresh, connected])

  const handleReact = async (unit: MuseFeedUnit, reaction: 'like' | 'dislike') => {
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    const nextReaction = unit.reaction === reaction ? 'none' : reaction
    setBusyKey(`react:${unit.id}`)
    setError(undefined)
    try {
      const res = await muse.rpc({
        accountId,
        method: 'feed.unit.reaction',
        params: { unit_id: unit.id, reaction: nextReaction }
      })
      const failure = museRpcFailure(res)
      if (failure) {
        setError(cleanSidebarError(failure))
        return
      }
      setUnits((prev) =>
        prev.map((item) =>
          item.id === unit.id
            ? { ...item, reaction: nextReaction === 'none' ? undefined : nextReaction }
            : item
        )
      )
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRegenerate = async () => {
    const muse = getBridge()?.muse
    if (!muse?.rpc || busyKey !== null) return
    setBusyKey('regenerate')
    setError(undefined)
    setHint(undefined)
    try {
      const res = await muse.rpc({ accountId, method: 'feed.regenerate', params: {} })
      const failure = museRpcFailure(res)
      if (failure) {
        setError(cleanSidebarError(failure))
        return
      }
      setHint(desktopCopy('已请求重新生成 Feed', 'Requested feed regeneration'))
      await refresh()
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSavePrompt = async () => {
    const muse = getBridge()?.muse
    const nextPrompt = promptDraft.trim()
    if (!muse?.rpc || busyKey !== null || !nextPrompt || nextPrompt === prompt) return
    setBusyKey('prompt')
    setError(undefined)
    setHint(undefined)
    try {
      const res = await muse.rpc({
        accountId,
        method: 'feed.prompt.update',
        params: { free_text: nextPrompt, prompt: nextPrompt }
      })
      const failure = museRpcFailure(res)
      if (failure) {
        setError(cleanSidebarError(failure))
        return
      }
      setPrompt(nextPrompt)
      setPromptDraft(nextPrompt)
      setHint(desktopCopy('已更新 Feed 关注主题', 'Updated feed prompt'))
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleDiscussWithTeam = (unit: MuseFeedUnit) => {
    const state = useBotStore.getState()
    const brief = [
      `Discuss this Feed item: ${unit.title}`,
      unit.summary ? unit.summary : '',
      unit.url ? `Source: ${unit.url}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    const squad = selectDefaultCollabBots(state.bots, state.accounts, 5)
    if (squad.length >= 2) {
      try {
        const room = addRoom(
          unit.title.slice(0, 80),
          squad.map((b) => b.id),
          'team',
          8
        )
        state.selectBot(room.id)
        void submitBrief(room.id, brief, { author: 'User' })
        return
      } catch {
        /* Fall back to direct bot */
      }
    }

    const targetBotId =
      botId ??
      state.bots.find((b) => b.platformId === 'meta-muse' && b.activeAccountId === accountId)?.id
    if (targetBotId) {
      state.selectBot(targetBotId)
      void state.sendMessage(targetBotId, brief)
    }
  }

  return (
    <Section
      title={desktopCopy('Muse 资讯流', 'Muse Feed')}
      count={units.length || undefined}
      action={
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={busyKey !== null}
            onClick={() => void handleRegenerate()}
            title={desktopCopy('重新生成 Feed', 'Regenerate feed')}
          >
            <RefreshCw className={cn('size-3.5', busyKey === 'regenerate' && 'animate-spin')} />
            {desktopCopy('重新生成', 'Regenerate')}
          </Button>
          <RefreshButton loading={loading} onClick={() => void refresh()} />
        </div>
      }
    >
      <div className="flex flex-col gap-2.5 text-[12px]">
        {error && <p className="text-status-error">{desktopNotice(error)}</p>}
        {hint && <p className="text-status-online-ink">{desktopNotice(hint)}</p>}

        <div className="flex items-center gap-1.5">
          <TextInput
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder={desktopCopy('自定义 Feed 关注主题与偏好…', 'Customize your Feed prompt & interests…')}
            aria-label={desktopCopy('Feed 提示词', 'Feed prompt')}
            className="h-7 flex-1 text-[12px]"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={busyKey !== null || !promptDraft.trim() || promptDraft.trim() === prompt}
            onClick={() => void handleSavePrompt()}
          >
            <Sparkles className="size-3.5" aria-hidden />
            {desktopCopy('保存主题', 'Save prompt')}
          </Button>
        </div>

        {units.length === 0 ? (
          <EmptyLine>{desktopCopy('暂无 Feed 内容，可点击重新生成或调整主题。', 'No feed items yet. Try regenerating or setting a feed prompt.')}</EmptyLine>
        ) : (
          <ul className="flex flex-col gap-2">
            {units.map((unit) => {
              const reacting = busyKey === `react:${unit.id}`
              return (
                <li
                  key={unit.id}
                  data-feed-unit={unit.id}
                  className="flex flex-col gap-1.5 rounded-xl border border-line bg-surface p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] leading-5 font-medium text-ink">
                        {unit.emoji && (
                          <span className="mr-1.5 inline-block" aria-hidden>
                            {unit.emoji}
                          </span>
                        )}
                        {unit.title}
                      </p>
                      {(unit.kicker || unit.source) && (
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {unit.kicker && (
                            <span className="inline-block rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                              {unit.kicker}
                            </span>
                          )}
                          {unit.source && unit.source.toLowerCase() !== unit.kicker?.toLowerCase() && (
                            <span className="inline-block rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
                              {unit.source}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    {unit.url && /^https?:\/\//i.test(unit.url) && (
                      <a
                        href={unit.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                        title={desktopCopy('打开来源链接', 'Open source link')}
                      >
                        <ExternalLink className="size-3.5" aria-hidden />
                      </a>
                    )}
                  </div>

                  {unit.summary && (
                    <p className="line-clamp-4 text-[12px] leading-[18px] text-ink-secondary">
                      {renderInlineMarkdown(unit.summary)}
                    </p>
                  )}

                  {unit.stats && unit.stats.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {unit.stats.map((stat, idx) => (
                        <span
                          key={`${stat.label}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-md border border-line bg-sunken/70 px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
                        >
                          <span className="text-ink-muted">{stat.label}:</span>
                          <span className="font-medium text-ink">{stat.value}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant={unit.reaction === 'like' ? 'primary' : 'ghost'}
                      disabled={reacting}
                      onClick={() => void handleReact(unit, 'like')}
                      title={desktopCopy('喜欢', 'Like')}
                    >
                      <ThumbsUp className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                      size="sm"
                      variant={unit.reaction === 'dislike' ? 'primary' : 'ghost'}
                      disabled={reacting}
                      onClick={() => void handleReact(unit, 'dislike')}
                      title={desktopCopy('减少此类推荐', 'Dislike')}
                    >
                      <ThumbsDown className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="ml-auto"
                      onClick={() => handleDiscussWithTeam(unit)}
                    >
                      <UsersRound className="size-3.5" aria-hidden />
                      {desktopCopy('团队讨论', 'Discuss with Team')}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Section>
  )
}
