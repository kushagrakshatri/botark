import { useCallback, useEffect, useState } from 'react'
import { ExternalLink, RefreshCw, Sparkles, ThumbsDown, ThumbsUp, UsersRound } from 'lucide-react'
import { asObj, str } from '@shared/parse'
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

export interface MuseFeedUnit {
  id: string
  title: string
  summary?: string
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

function extractFeedArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const root = asObj(raw)
  if (!root) return []
  for (const key of ['units', 'items', 'feed', 'entries', 'results']) {
    if (Array.isArray(root[key])) return root[key] as unknown[]
  }
  const nested = asObj(root['data'] ?? root['result'])
  if (nested) {
    for (const key of ['units', 'items', 'feed', 'entries', 'results']) {
      if (Array.isArray(nested[key])) return nested[key] as unknown[]
    }
  }
  return []
}

/** Defensively parses Muse `feed.list` payloads across `{ units | items | feed | entries }` shapes. */
export function parseMuseFeedResponse(raw: unknown): MuseFeedUnit[] {
  const list = extractFeedArray(raw)
  const out: MuseFeedUnit[] = []
  const seen = new Set<string>()
  for (let i = 0; i < list.length; i++) {
    const o = asObj(list[i])
    if (!o) continue
    const id = str(o['id'] ?? o['unit_id'] ?? o['unitId'] ?? o['uuid'] ?? '').trim()
    const title = str(
      o['title'] ?? o['headline'] ?? o['name'] ?? o['topic'] ?? o['summary'] ?? ''
    ).trim()
    const summary = str(
      o['summary'] ?? o['body'] ?? o['text'] ?? o['description'] ?? o['snippet'] ?? ''
    ).trim()
    const resolvedId = id || `feed_${i}`
    const resolvedTitle = title || summary.slice(0, 120)
    if (!resolvedTitle || seen.has(resolvedId)) continue
    seen.add(resolvedId)

    const source = str(o['source'] ?? o['topic'] ?? o['category'] ?? o['provider'] ?? o['domain'] ?? '').trim()
    const url = str(o['url'] ?? o['link'] ?? o['source_url'] ?? o['sourceUrl'] ?? '').trim()
    const imageUrl = str(
      o['image_url'] ?? o['imageUrl'] ?? o['thumbnail_url'] ?? o['thumbnailUrl'] ?? ''
    ).trim()
    let mediaHandle = str(o['media_handle'] ?? o['mediaHandle'] ?? '').trim()
    if (!mediaHandle && Array.isArray(o['media']) && o['media'].length > 0) {
      const firstMedia = asObj(o['media'][0])
      mediaHandle = str(firstMedia?.['handle'] ?? firstMedia?.['id'] ?? '').trim()
    }
    const reaction = str(o['reaction'] ?? o['user_reaction'] ?? o['userReaction'] ?? '').trim()
    const updatedAtMs = parseTimestampMs(
      o['updated_at'] ?? o['updatedAt'] ?? o['created_at'] ?? o['createdAt'] ?? o['published_at'] ?? o['publishedAt']
    )

    out.push({
      id: resolvedId,
      title: resolvedTitle,
      ...(summary && summary !== resolvedTitle ? { summary } : {}),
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

/** Extracts the active feed prompt from Muse `feed.prompt.get`. */
export function parseMuseFeedPrompt(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  const root = asObj(raw)
  if (!root) return ''
  const direct = str(root['prompt'] ?? root['text'] ?? root['instructions'] ?? root['value'] ?? '').trim()
  if (direct) return direct
  const nested = asObj(root['data'] ?? root['result'])
  if (!nested) return ''
  return str(nested['prompt'] ?? nested['text'] ?? nested['instructions'] ?? nested['value'] ?? '').trim()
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
      setUnits(parseMuseFeedResponse(feedRaw))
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
      await muse.rpc({
        accountId,
        method: 'feed.unit.reaction',
        params: { unit_id: unit.id, reaction: nextReaction }
      })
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
    if (!muse?.rpc) return
    setBusyKey('regenerate')
    setError(undefined)
    setHint(undefined)
    try {
      await muse.rpc({ accountId, method: 'feed.regenerate', params: {} })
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
    if (!muse?.rpc || !nextPrompt) return
    setBusyKey('prompt')
    setError(undefined)
    setHint(undefined)
    try {
      await muse.rpc({
        accountId,
        method: 'feed.prompt.update',
        params: { prompt: nextPrompt }
      })
      setPrompt(nextPrompt)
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
                      <p className="text-[13px] leading-5 font-medium text-ink">{unit.title}</p>
                      {unit.source && (
                        <span className="mt-0.5 inline-block rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
                          {unit.source}
                        </span>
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
                    <p className="line-clamp-3 text-[12px] leading-[18px] text-ink-secondary">
                      {unit.summary}
                    </p>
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
