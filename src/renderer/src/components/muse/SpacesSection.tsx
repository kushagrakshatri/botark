import { useCallback, useEffect, useState } from 'react'
import { Eye, Globe } from 'lucide-react'
import { asObj, str } from '@shared/parse'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/muse/RefreshButton'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { cleanSidebarError, isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'

export interface MuseSpaceEntry {
  slug: string
  title: string
  description?: string
  updatedAtMs?: number
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function extractSpacesArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const root = asObj(raw)
  if (!root) return []
  for (const key of ['spaces', 'items', 'results', 'entries']) {
    if (Array.isArray(root[key])) return root[key] as unknown[]
  }
  const nested = asObj(root['data'] ?? root['result'])
  if (nested) {
    for (const key of ['spaces', 'items', 'results', 'entries']) {
      if (Array.isArray(nested[key])) return nested[key] as unknown[]
    }
  }
  return []
}

/** Defensively parses Muse `spaces.list` payloads across `{ spaces | items }` shapes. */
export function parseMuseSpacesResponse(raw: unknown): MuseSpaceEntry[] {
  const list = extractSpacesArray(raw)
  const out: MuseSpaceEntry[] = []
  const seen = new Set<string>()
  for (const row of list) {
    const o = asObj(row)
    if (!o) continue
    const slug = str(o['slug'] ?? o['id'] ?? o['space_id'] ?? o['spaceId'] ?? '').trim()
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const title = str(o['title'] ?? o['name'] ?? slug).trim() || slug
    const description = str(o['description'] ?? o['summary'] ?? o['subtitle'] ?? '').trim()
    const updatedAtMs = parseTimestampMs(
      o['updated_at'] ?? o['updatedAt'] ?? o['created_at'] ?? o['createdAt']
    )
    out.push({
      slug,
      title,
      ...(description ? { description } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {})
    })
  }
  return out
}

function decodeBase64Utf8(b64: string): string {
  try {
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(b64, 'base64').toString('utf8')
    }
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return ''
  }
}

/** Extracts HTML text or base64 payload returned by `spaces.export_html` / `spaces.cvm.render`. */
export function extractMuseSpaceHtml(raw: unknown): {
  html?: string
  dataBase64?: string
  mimeType: string
  truncated?: boolean
} {
  if (typeof raw === 'string') {
    return { html: raw, mimeType: 'text/html' }
  }
  const o = asObj(raw)
  if (!o) return { mimeType: 'text/html' }
  const mimeType = str(o['contentType'] ?? o['mimeType'] ?? o['content_type']) || 'text/html'
  const truncated = o['truncated'] === true
  if (typeof o['html'] === 'string' && o['html']) {
    return { html: o['html'], mimeType, ...(truncated ? { truncated: true } : {}) }
  }
  if (typeof o['content'] === 'string' && o['content']) {
    return { html: o['content'], mimeType, ...(truncated ? { truncated: true } : {}) }
  }
  if (typeof o['text'] === 'string' && o['text']) {
    return { html: o['text'], mimeType, ...(truncated ? { truncated: true } : {}) }
  }
  const b64 =
    typeof o['dataBase64'] === 'string'
      ? o['dataBase64']
      : typeof o['data_base64'] === 'string'
        ? o['data_base64']
        : undefined
  if (b64) {
    return {
      html: decodeBase64Utf8(b64),
      dataBase64: b64,
      mimeType,
      ...(truncated ? { truncated: true } : {})
    }
  }
  return { mimeType }
}

export function SpacesSection({ accountId }: { accountId: string }) {
  useDesktopLocale()
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)
  const [spaces, setSpaces] = useState<MuseSpaceEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [openingSlug, setOpeningSlug] = useState<string | null>(null)
  const [error, setError] = useState<string>()

  const refresh = useCallback(async () => {
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    setLoading(true)
    setError(undefined)
    try {
      const raw = await muse.rpc({ accountId, method: 'spaces.list', params: {} })
      setSpaces(parseMuseSpacesResponse(raw))
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
  }, [refresh, connected])

  const openSpacePreview = async (space: MuseSpaceEntry) => {
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    setOpeningSlug(space.slug)
    setError(undefined)
    try {
      let raw: unknown
      try {
        raw = await muse.rpc({
          accountId,
          method: 'spaces.export_html',
          params: { slug: space.slug }
        })
      } catch {
        raw = await muse.rpc({
          accountId,
          method: 'spaces.cvm.render',
          params: { slug: space.slug }
        })
      }
      const extracted = extractMuseSpaceHtml(raw)
      if (!extracted.html) {
        setError(desktopCopy('Space 预览内容为空', 'Space returned empty HTML'))
        return
      }
      setActiveDocument({
        accountId,
        title: space.title,
        html: extracted.html,
        mimeType: 'text/html',
        platformId: 'meta-muse'
      })
    } catch (err) {
      setError(cleanSidebarError(err))
    } finally {
      setOpeningSlug(null)
    }
  }

  return (
    <Section
      title={desktopCopy('Muse Spaces', 'Muse Spaces')}
      count={spaces.length || undefined}
      action={<RefreshButton loading={loading} onClick={() => void refresh()} />}
    >
      <div className="flex flex-col gap-2 text-[12px]">
        {error && <p className="text-status-error">{desktopNotice(error)}</p>}
        {spaces.length === 0 ? (
          <EmptyLine>{desktopCopy('暂无已保存或创建的 Muse Space', 'No Muse Spaces yet')}</EmptyLine>
        ) : (
          <ul className="divide-y divide-line">
            {spaces.map((space) => (
              <li key={space.slug} className="flex items-center justify-between gap-2 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-hover text-ink-secondary">
                    <Globe className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate font-medium text-ink">{space.title}</p>
                    {space.description && (
                      <p className="truncate text-[11px] text-ink-muted">{space.description}</p>
                    )}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={openingSlug === space.slug}
                  onClick={() => void openSpacePreview(space)}
                  title={desktopCopy('预览 Space', 'Preview Space')}
                >
                  <Eye className="size-3.5" aria-hidden />
                  {openingSlug === space.slug ? desktopCopy('加载中…', 'Loading…') : desktopCopy('预览', 'Preview')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  )
}
