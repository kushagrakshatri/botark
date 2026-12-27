import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  HARK_PANEL_FRAME_SCRIPT_URL,
  isSafeExternalHttpsUrl,
  mapHarkPanelAppOutcome,
  validateHarkAssetUrl,
  type HarkPanelAppResult,
  type HarkPanelPayload
} from '@shared/harkHomeCards'
import { asObj } from '@shared/parse'
import { getBridge } from '@/lib/bridge'
import { usePrefsStore } from '@/store/prefsStore'

const PANEL_FRAME_KIND = 'hark.panelFrame'
export const HARK_PANEL_FRAME_URL = 'hark-panel://frame'
export const PANEL_READY_TIMEOUT_MS = 12_000
const MIN_PANEL_HEIGHT_PX = 72
const MAX_PANEL_HEIGHT_PX = 520
const DEFAULT_PANEL_HEIGHT_PX = 140

export function shouldUseProtocolFrame(): boolean {
  if (typeof window === 'undefined') return false
  return window.location?.protocol === 'file:' || Boolean(getBridge()?.hark)
}

const rendererStyleSheetCache = new Map<string, string>()

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function buildPanelFrameSrcDoc(frameScriptUrl?: string): string {
  const safeUrl = validateHarkAssetUrl(frameScriptUrl) ?? HARK_PANEL_FRAME_SCRIPT_URL
  const escapedUrl = escapeHtmlAttr(safeUrl)
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src https://assets.hark.com 'unsafe-eval'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'none'; frame-src 'none';"/><style>html,body{margin:0;padding:0;background:transparent;overflow-x:hidden;}</style></head><body><div id="root"></div><script src="${escapedUrl}"></script></body></html>`
}

function resolveColorScheme(theme: 'system' | 'light' | 'dark'): 'light' | 'dark' {
  if (theme !== 'system') return theme
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark'
  }
  return 'light'
}

function usePanelColorScheme(): 'light' | 'dark' {
  const theme = usePrefsStore((s) => s.theme)
  const [scheme, setScheme] = useState<'light' | 'dark'>(() => resolveColorScheme(theme))

  useEffect(() => {
    setScheme(resolveColorScheme(theme))
    if (theme !== 'system' || typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setScheme(mq.matches ? 'dark' : 'light')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [theme])

  return scheme
}

async function loadHarkStyleSheetText(accountId: string, url: string): Promise<string | null> {
  const validUrl = validateHarkAssetUrl(url)
  if (!validUrl) return null
  const cached = rendererStyleSheetCache.get(validUrl)
  if (cached !== undefined) return cached
  const hark = getBridge()?.hark
  if (!hark?.rpc) return null
  const res = await hark.rpc({ accountId, op: 'fetchStyleSheet', url: validUrl })
  if (!res.ok) return null
  const dataObj = asObj(res.data)
  const text = typeof dataObj?.['text'] === 'string' ? dataObj['text'] : ''
  if (!text) return null
  rendererStyleSheetCache.set(validUrl, text)
  return text
}

async function invokeHarkPanelApp(
  accountId: string,
  cardId: string,
  action: string | undefined,
  input: unknown
): Promise<HarkPanelAppResult> {
  const hark = getBridge()?.hark
  if (!hark?.rpc) return { ok: false, reason: 'unreachable' }

  const path = `/panel/${encodeURIComponent(cardId)}`
  const isLoad = action === undefined
  const res = await hark.rpc(
    isLoad
      ? { accountId, op: 'call', method: 'GET', path }
      : {
          accountId,
          op: 'call',
          method: 'POST',
          path,
          body: { action, ...(input !== undefined ? { input } : {}) }
        }
  )
  if (!res.ok) {
    return { ok: false, reason: res.status === 0 ? 'unreachable' : 'crashed' }
  }

  let raw = res.data
  if (isLoad) {
    const obj = asObj(raw)
    if (obj && typeof obj['data_url'] === 'string') {
      const dataUrl = obj['data_url'].trim()
      if (!isSafeExternalHttpsUrl(dataUrl)) {
        return { ok: false, reason: 'unreachable' }
      }
      const dataRes = await hark.rpc({ accountId, op: 'fetchPanelData', url: dataUrl })
      if (!dataRes.ok) {
        return { ok: false, reason: 'unreachable' }
      }
      raw = {
        outcome: 'saved',
        data: dataRes.data,
        ...(typeof obj['duration_ms'] === 'number' ? { duration_ms: obj['duration_ms'] } : {})
      }
    }
  }

  return mapHarkPanelAppOutcome(raw)
}

export interface HarkPanelFrameProps {
  accountId: string
  panel: HarkPanelPayload
  title: string
  onAction?: (actionId: string) => void
  onFailed?: (what?: string) => void
}

export function HarkPanelFrame({
  accountId,
  panel,
  title,
  onAction,
  onFailed
}: HarkPanelFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const readyRef = useRef(false)
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastLoggedHeightRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const onActionRef = useRef(onAction)
  const onFailedRef = useRef(onFailed)
  onActionRef.current = onAction
  onFailedRef.current = onFailed

  const colorScheme = usePanelColorScheme()
  const [height, setHeight] = useState(DEFAULT_PANEL_HEIGHT_PX)
  const [failed, setFailed] = useState(false)

  const useProtocolFrame = shouldUseProtocolFrame()
  const srcDoc = useMemo(
    () => (useProtocolFrame ? undefined : buildPanelFrameSrcDoc(panel.frameScriptUrl)),
    [useProtocolFrame, panel.frameScriptUrl]
  )
  const frameKey = useProtocolFrame ? HARK_PANEL_FRAME_URL : (srcDoc ?? '')

  const logPanelEvent = useCallback(
    (
      event: 'mount' | 'ready' | 'styleSheet' | 'layout' | 'failed',
      extra?: { what?: string; height?: number; hasStyleSheet?: boolean }
    ) => {
      const hark = getBridge()?.hark
      if (!hark?.rpc) return
      void hark
        .rpc({
          accountId,
          op: 'logPanelEvent',
          event,
          ...(extra?.what !== undefined ? { what: extra.what } : {}),
          ...(extra?.height !== undefined ? { height: extra.height } : {}),
          useProtocolFrame,
          hasStyleSheet: extra?.hasStyleSheet ?? Boolean(panel.styleSheet?.url),
          bodyLen: panel.body.length
        })
        .catch(() => undefined)
    },
    [accountId, panel.body.length, panel.styleSheet?.url, useProtocolFrame]
  )
  const logPanelEventRef = useRef(logPanelEvent)
  logPanelEventRef.current = logPanelEvent

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    readyRef.current = false
    lastLoggedHeightRef.current = null
    logPanelEventRef.current('mount')
  }, [frameKey])

  useEffect(() => {
    if (failed || readyRef.current) return
    const timer = setTimeout(() => {
      if (!mountedRef.current || readyRef.current) return
      setFailed(true)
      logPanelEventRef.current('failed', { what: 'timeout' })
      onFailedRef.current?.('timeout')
    }, PANEL_READY_TIMEOUT_MS)
    readyTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (readyTimerRef.current === timer) readyTimerRef.current = null
    }
  }, [frameKey, failed])

  const postToFrame = useCallback((payload: Record<string, unknown>) => {
    const target = iframeRef.current?.contentWindow
    if (!target) return
    target.postMessage({ kind: PANEL_FRAME_KIND, ...payload }, '*')
  }, [])

  const sendRender = useCallback(() => {
    postToFrame({
      type: 'render',
      render: {
        body: panel.body,
        renderId: panel.renderId,
        colorScheme,
        variables: {},
        ...(panel.styleSheet ? { styleSheet: panel.styleSheet } : {}),
        contentHorizontalPadding: 0,
        nowMs: Date.now(),
        pendingActionIds: [],
        offline: false
      }
    })
  }, [colorScheme, panel.body, panel.renderId, panel.styleSheet, postToFrame])

  useEffect(() => {
    if (readyRef.current && !failed) {
      sendRender()
    }
  }, [sendRender, failed])

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || event.source !== win) return
      const msg = asObj(event.data)
      if (!msg || msg['kind'] !== PANEL_FRAME_KIND) return

      const type = msg['type']
      if (type === 'ready') {
        readyRef.current = true
        if (readyTimerRef.current !== null) {
          clearTimeout(readyTimerRef.current)
          readyTimerRef.current = null
        }
        logPanelEvent('ready')
        sendRender()
        return
      }

      if (type === 'layout') {
        const rawHeight = msg['height']
        if (typeof rawHeight === 'number' && Number.isFinite(rawHeight)) {
          const clamped = Math.max(
            MIN_PANEL_HEIGHT_PX,
            Math.min(MAX_PANEL_HEIGHT_PX, Math.ceil(rawHeight))
          )
          setHeight(clamped)
          if (lastLoggedHeightRef.current !== clamped) {
            lastLoggedHeightRef.current = clamped
            logPanelEvent('layout', { height: clamped })
          }
        }
        return
      }

      if (type === 'styleSheet') {
        const id = msg['id']
        const url =
          (typeof msg['url'] === 'string' && msg['url'].trim()) || panel.styleSheet?.url || ''
        void loadHarkStyleSheetText(accountId, url)
          .catch(() => null)
          .then((text) => {
            if (!mountedRef.current) return
            logPanelEvent('styleSheet', {
              what: text ? 'loaded' : 'empty',
              hasStyleSheet: Boolean(text)
            })
            postToFrame({ type: 'styleSheet', id, text: text || null })
          })
        return
      }

      if (type === 'app') {
        const id = msg['id']
        const action = typeof msg['action'] === 'string' ? msg['action'] : undefined
        const input = msg['input']
        void invokeHarkPanelApp(accountId, panel.cardId, action, input)
          .catch((): HarkPanelAppResult => ({ ok: false, reason: 'unreachable' }))
          .then((result) => {
            if (!mountedRef.current) return
            postToFrame({ type: 'appResult', id, result, offline: false })
          })
        return
      }

      if (type === 'action') {
        if (typeof msg['id'] === 'string' && msg['id']) {
          onActionRef.current?.(msg['id'])
        }
        return
      }

      if (type === 'brandMark') {
        postToFrame({ type: 'brandMark', id: msg['id'], image: null })
        return
      }

      if (type === 'photo') {
        postToFrame({ type: 'photo', id: msg['id'], image: null })
        return
      }

      if (type === 'failed') {
        const what = typeof msg['what'] === 'string' ? msg['what'] : undefined
        setFailed(true)
        logPanelEvent('failed', { what: what ?? 'frame_failed' })
        onFailedRef.current?.(what)
      }
    }

    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [accountId, logPanelEvent, panel.cardId, panel.styleSheet?.url, postToFrame, sendRender])

  if (failed) return null

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      {...(useProtocolFrame ? { src: HARK_PANEL_FRAME_URL } : { srcDoc })}
      style={{ height: `${height}px` }}
      className="mt-1.5 w-full rounded-md border-0 bg-transparent"
    />
  )
}
