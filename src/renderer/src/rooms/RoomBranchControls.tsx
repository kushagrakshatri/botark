import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpLeft, Check, GitBranch, Send } from 'lucide-react'
import { ArkSlackWeaveSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { CollabRoom, RoomMessageBranchSource } from './model'
import {
  buildBranchConclusionMessage,
  defaultBranchConclusionId,
  listBranchConclusionCandidates
} from './roomBranch'
import { focusRoomMessage } from './roomFocus'
import { roomSlackDestination, sendBranchConclusionToParent, useRooms } from './roomStore'
import { roomDisplayTitle } from './roomTitle'

function openRoomMessage(roomId: string, messageId?: string): void {
  useBotStore.getState().selectBot(roomId)
  if (messageId && typeof window !== 'undefined') {
    focusRoomMessage(roomId, messageId)
  }
}

/** Subtle header strip in a branched room linking back to the parent room (#272). */
export function RoomBranchBanner({
  room,
  sentTo,
  onOpenSendConclusion
}: {
  room: CollabRoom
  sentTo?: { parentRoomId: string; title: string } | null
  onOpenSendConclusion: () => void
}) {
  const t = useT()
  const origin = room.branchOrigin
  const parent = useRooms((s) =>
    origin ? s.rooms.find((r) => r.id === origin.parentRoomId) : undefined
  )
  const hasCandidates = useMemo(() => listBranchConclusionCandidates(room).length > 0, [room])

  if (!origin) return null
  const parentTitle = parent ? roomDisplayTitle(parent) : (origin.parentRoomTitle ?? t('Parent room'))

  return (
    <div
      data-testid="room-branch-banner"
      className="mx-auto mt-2 flex w-full max-w-[780px] flex-wrap items-center justify-between gap-2 px-4"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-muted">
        <GitBranch aria-hidden className="size-3.5 shrink-0 text-accent-600" />
        {parent ? (
          <button
            type="button"
            data-testid="room-branch-parent-link"
            onClick={() => openRoomMessage(parent.id, origin.parentMessageId)}
            title={t('Open parent room')}
            className="press min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            {t('Branched from {room}', { room: parentTitle })}
          </button>
        ) : (
          <span
            data-testid="room-branch-parent-missing"
            className="min-w-0 truncate px-1.5 py-0.5 text-[12px] text-ink-muted"
          >
            {t('Branched from {room} (deleted)', { room: parentTitle })}
          </span>
        )}
        <span className="shrink-0 text-[11px] text-ink-faint tabular-nums">
          {t('{count} messages', { count: origin.branchedAtMessageCount })}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {sentTo && sentTo.parentRoomId === parent?.id && (
          <span
            data-testid="room-branch-sent-notice"
            className="inline-flex items-center gap-1.5 rounded-full bg-status-online/10 px-2.5 py-0.5 text-[11.5px] font-medium text-status-online-ink"
          >
            <Check aria-hidden className="size-3 text-status-online" />
            <span className="max-w-40 truncate">{t('Sent to {room}', { room: sentTo.title })}</span>
            <button
              type="button"
              data-testid="room-branch-view-parent"
              onClick={() => openRoomMessage(sentTo.parentRoomId)}
              className="press underline decoration-status-online/40 underline-offset-2 hover:decoration-status-online"
            >
              {t('View parent room')}
            </button>
          </span>
        )}
        <button
          type="button"
          data-testid="room-branch-send-conclusion"
          disabled={!parent || !hasCandidates}
          title={
            !parent
              ? t('The parent room no longer exists.')
              : !hasCandidates
                ? t('No assistant replies in this branch yet.')
                : t('Send conclusion to parent room')
          }
          onClick={onOpenSendConclusion}
          className={cn(
            'press inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] font-medium text-ink-secondary',
            'hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40'
          )}
        >
          <ArrowUpLeft aria-hidden className="size-3" />
          {t('Send conclusion…')}
        </button>
      </div>
    </div>
  )
}

/** Explicit user-confirmed dialog for posting a branch conclusion back to its parent room. */
export function SendConclusionDialog({
  branch,
  open,
  initialMessageId,
  onOpenChange,
  onSent
}: {
  branch: CollabRoom
  open: boolean
  initialMessageId?: string
  onOpenChange: (open: boolean) => void
  onSent?: (parentRoomId: string, parentTitle: string) => void
}) {
  const t = useT()
  const liveBranch = useRooms((s) => s.rooms.find((r) => r.id === branch.id)) ?? branch
  const parent = useRooms((s) =>
    liveBranch.branchOrigin
      ? s.rooms.find((r) => r.id === liveBranch.branchOrigin!.parentRoomId)
      : undefined
  )
  const slackDestinations = useRooms((s) => s.slackDestinations)
  const branchId = branch.id
  const candidates = useMemo(() => listBranchConclusionCandidates(liveBranch), [liveBranch])
  const [selectedId, setSelectedId] = useState('')
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  // Radix keeps the dialog mounted during its 160ms exit animation with pointer-events
  // re-enabled, so guard synchronously against rapid double-clicks dispatching twice.
  const sentRef = useRef(false)

  useEffect(() => {
    if (!open) return
    sentRef.current = false
    setSending(false)
    setError('')
    const current = useRooms.getState().rooms.find((r) => r.id === branchId)
    if (!current) {
      setSelectedId('')
      return
    }
    const available = listBranchConclusionCandidates(current)
    const preferred =
      initialMessageId && available.some((c) => c.message.id === initialMessageId)
        ? initialMessageId
        : defaultBranchConclusionId(current)
    setSelectedId(preferred ?? '')
  }, [open, initialMessageId, branchId])

  const effectiveSelectedId = candidates.some((c) => c.message.id === selectedId)
    ? selectedId
    : (defaultBranchConclusionId(liveBranch) ?? '')

  const preview = useMemo(() => {
    if (!effectiveSelectedId) return ''
    const built = buildBranchConclusionMessage(liveBranch, effectiveSelectedId)
    return built.ok ? built.message.text : ''
  }, [liveBranch, effectiveSelectedId])

  const parentTitle = parent
    ? roomDisplayTitle(parent)
    : (liveBranch.branchOrigin?.parentRoomTitle ?? t('Parent room'))
  const parentSlackChannel = useMemo(() => {
    if (!parent || !slackDestinations[parent.slackParent ?? parent.id]) return undefined
    return roomSlackDestination(parent)?.channel?.trim() || undefined
  }, [parent, slackDestinations])

  const confirm = () => {
    if (!open || sentRef.current) return
    sentRef.current = true
    setSending(true)
    setError('')
    const result = sendBranchConclusionToParent(liveBranch.id, effectiveSelectedId)
    if (!result.ok) {
      sentRef.current = false
      setSending(false)
      setError(
        result.reason === 'parent-missing'
          ? t('The parent room no longer exists.')
          : t('Could not send this conclusion.')
      )
      return
    }
    const targetTitle = parent ? roomDisplayTitle(parent) : parentTitle
    onOpenChange(false)
    onSent?.(result.parentRoomId, targetTitle)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('Send conclusion to parent room')}
      description={t('Post a selected reply from this branch into {room} as a message from you.', {
        room: parentTitle
      })}
      showDescription
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="room-branch-confirm-send"
            disabled={!open || sending || !parent || !effectiveSelectedId || !preview}
            onClick={confirm}
          >
            <Send aria-hidden />
            {t('Send conclusion to parent room')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {!parent ? (
          <p
            role="alert"
            data-testid="room-branch-parent-deleted-error"
            className="rounded-xl border border-status-error/25 bg-status-error/5 px-3.5 py-2.5 text-[12.5px] text-status-error"
          >
            {t('The parent room no longer exists.')}
          </p>
        ) : candidates.length === 0 ? (
          <p className="rounded-xl border border-line bg-sunken/40 px-3.5 py-3 text-[12.5px] text-ink-muted">
            {t('No assistant replies in this branch yet.')}
          </p>
        ) : (
          <>
            {candidates.length > 1 && (
              <label className="flex flex-col gap-1.5 text-[12px] font-medium text-ink-secondary">
                <span>{t('Conclusion message')}</span>
                <Select
                  value={effectiveSelectedId}
                  onValueChange={setSelectedId}
                  aria-label={t('Conclusion message')}
                  size="sm"
                  options={candidates.map((candidate) => {
                    const snippet = candidate.body.replace(/\s+/g, ' ').slice(0, 72)
                    const isFinal = candidate.message.final === true || candidate.message.id === liveBranch.finalId
                    return {
                      value: candidate.message.id,
                      label: `${candidate.message.author} · ${snippet}`,
                      ...(isFinal
                        ? {
                            badge: (
                              <span className="rounded-full bg-status-online/10 px-1.5 py-0.5 text-[10px] font-medium text-status-online-ink">
                                {t('Finalized')}
                              </span>
                            )
                          }
                        : {})
                    }
                  })}
                />
              </label>
            )}
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-ink-secondary">{t('Preview')}</span>
              <pre
                data-testid="room-branch-conclusion-preview"
                className="max-h-56 overflow-y-auto rounded-xl border border-line bg-sunken/45 px-3.5 py-2.5 font-sans text-[13px] leading-[20px] whitespace-pre-wrap break-words text-ink"
              >
                {preview}
              </pre>
            </div>
          </>
        )}
        {parent && parentSlackChannel && (
          <p
            data-testid="room-branch-slack-warning"
            className="flex items-start gap-2 rounded-xl border border-line bg-sunken/50 px-3.5 py-2.5 text-[12px] leading-[18px] text-ink-secondary"
          >
            <ArkSlackWeaveSvg aria-hidden className="mt-0.5 size-3.5 shrink-0 text-accent-600" />
            <span>
              {t('This parent room is linked to Slack ({channel}); sending will also post this conclusion to that channel.', {
                channel: parentSlackChannel
              })}
            </span>
          </p>
        )}
        {error && (
          <p role="alert" className="text-[12.5px] text-status-error">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  )
}

/** Provenance pill shown above a user-attributed conclusion in the parent room. */
export function BranchSourceBadge({ source }: { source: RoomMessageBranchSource }) {
  const t = useT()
  const branchExists = useRooms((s) => s.rooms.some((r) => r.id === source.roomId))
  const label = t('From branch: {room}', { room: source.roomTitle })
  if (!branchExists) {
    return (
      <span
        data-testid="room-branch-source-badge"
        className="inline-flex items-center gap-1 px-1 text-[11px] text-ink-muted"
      >
        <GitBranch aria-hidden className="size-3" />
        <span className="truncate">{label}</span>
      </span>
    )
  }
  return (
    <button
      type="button"
      data-testid="room-branch-source-link"
      onClick={() => openRoomMessage(source.roomId, source.messageId)}
      title={t('Open branch room')}
      className="press inline-flex max-w-full items-center gap-1 rounded-md px-1 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
    >
      <GitBranch aria-hidden className="size-3 shrink-0 text-accent-600" />
      <span className="truncate">{label}</span>
    </button>
  )
}
