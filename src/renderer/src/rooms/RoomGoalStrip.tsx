import { useMemo, useState } from 'react'
import { Check, ChevronDown, ChevronUp, CircleDashed, ExternalLink, Loader2, OctagonX, Sparkles, Target, XCircle } from 'lucide-react'
import { ArkConsensusSealSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import {
  deriveRoomTasks,
  type RoomMemberStatus,
  type RoomTask,
  type RoomTaskSnapshot,
  type RoomTaskState
} from '@/workspace/roomTasks'
import type { CollabRoom, RoomBoardItem, RoomBoardPhase, RoomMember } from './model'
import { focusRoomMessage } from './roomFocus'
import { effectiveRoomActiveSpeakers } from './teamEngineView'
import {
  continueRoomGoal,
  freezeRoom,
  markRoomGoalDone,
  resolveRoomPendingApproval,
  retryRoomBoardMember,
  skipRoomBoardMemberAndResume,
  useRooms
} from './roomStore'

export const MAX_VISIBLE_ROOM_TASKS = 8

export type RoomStripChip =
  | { kind: 'working'; count: number; label: string }
  | { kind: 'open'; count: number; label: string }
  | { kind: 'waiting'; count: number; label: string }
  | { kind: 'failed'; count: number; label: string }
  | { kind: 'final'; label: string }

export interface RoomStripSummary {
  goal: string
  chips: RoomStripChip[]
  visibleTasks: RoomTask[]
  hiddenTaskCount: number
  isFinal: boolean
}

const stripCollapsedByRoom = new Map<string, boolean>()

export function collectOnlineBotIds(
  accounts: Readonly<Record<string, BotAccount>>,
  bots: readonly Bot[]
): Set<string> {
  const online = new Set<string>()
  for (const bot of bots) {
    if (isOnlineAccountStatus(accounts[bot.activeAccountId]?.status)) online.add(bot.id)
  }
  return online
}

export function summarizeRoomStrip(snapshot: RoomTaskSnapshot): RoomStripSummary {
  const chips: RoomStripChip[] = []
  const { counts } = snapshot

  if (counts.working > 0) {
    chips.push({
      kind: 'working',
      count: counts.working,
      label: desktopCopy('{0} 进行中', '{0} working', [counts.working])
    })
  } else if (counts.open > 0) {
    chips.push({
      kind: 'open',
      count: counts.open,
      label: desktopCopy('{0} 待处理', '{0} open', [counts.open])
    })
  }

  const waitingCount = snapshot.members.filter((member) => member.state === 'waiting').length
  if (waitingCount > 0) {
    chips.push({
      kind: 'waiting',
      count: waitingCount,
      label: desktopCopy('{0} 待回复', '{0} waiting', [waitingCount])
    })
  }

  if (counts.failed > 0) {
    chips.push({
      kind: 'failed',
      count: counts.failed,
      label: desktopCopy('{0} 失败', '{0} failed', [counts.failed])
    })
  }

  if (snapshot.isFinal) {
    chips.push({
      kind: 'final',
      label: desktopCopy('定稿', 'Final')
    })
  }

  const visibleTasks = snapshot.tasks.slice(-MAX_VISIBLE_ROOM_TASKS)
  return {
    goal: snapshot.goal,
    chips,
    visibleTasks,
    hiddenTaskCount: snapshot.tasks.length - visibleTasks.length,
    isFinal: snapshot.isFinal
  }
}

export function formatTaskAssignedBy(assignedBy: string): string {
  const trimmed = assignedBy.trim()
  const isPlainAuthor = trimmed === 'User' || trimmed === 'BotArk' || trimmed.startsWith('Slack ')
  const author = isPlainAuthor ? trimmed : `@${trimmed.replace(/^@+/, '')}`
  return desktopCopy('来自 {0}', 'from {0}', [author])
}

export function memberLiveStatusText(member: RoomMemberStatus): string | undefined {
  switch (member.state) {
    case 'working':
      return desktopCopy('正在工作…', 'Working…')
    case 'waiting':
      return desktopCopy('任务排队中', 'Task queued')
    case 'done':
      return desktopCopy('已完成', 'Done')
    case 'failed':
      return desktopCopy('失败', 'Failed')
    case 'idle':
      return member.role === 'coordinator'
        ? desktopCopy('管理员 · 决定由谁回复', 'Coordinator · picks who answers')
        : undefined
    default: {
      const _exhaustive: never = member.state
      return _exhaustive
    }
  }
}

function StripChip({ chip }: { chip: RoomStripChip }) {
  switch (chip.kind) {
    case 'working':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-1.5 py-0.5 text-[11px] font-medium text-accent-600">
          <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent-600" />
          <span className="shimmer-text">{chip.label}</span>
        </span>
      )
    case 'open':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary tabular-nums">
          {chip.label}
        </span>
      )
    case 'waiting':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-sunken px-1.5 py-0.5 text-[11px] text-ink-muted tabular-nums">
          {chip.label}
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-status-error/10 px-1.5 py-0.5 text-[11px] font-medium text-status-error tabular-nums">
          {chip.label}
        </span>
      )
    case 'final':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-online/10 px-1.5 py-0.5 text-[11px] font-medium text-status-online-ink">
          <ArkConsensusSealSvg className="size-3" />
          {chip.label}
        </span>
      )
    default: {
      const _exhaustive: never = chip
      return _exhaustive
    }
  }
}

export function RoomTaskStateBadge({ state }: { state: RoomTaskState }) {
  switch (state) {
    case 'working':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-600">
          <Loader2 aria-hidden className="size-3 animate-spin text-accent-600" />
          <span className="shimmer-text">{desktopCopy('进行中', 'Working')}</span>
        </span>
      )
    case 'queued':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
          <CircleDashed aria-hidden className="size-3" />
          {desktopCopy('排队中', 'Queued')}
        </span>
      )
    case 'done':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 text-[11px] font-medium text-status-online-ink">
          <Check aria-hidden className="size-3" />
          {desktopCopy('已完成', 'Done')}
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[11px] font-medium text-status-error">
          <XCircle aria-hidden className="size-3" />
          {desktopCopy('失败', 'Failed')}
        </span>
      )
    default: {
      const _exhaustive: never = state
      return _exhaustive
    }
  }
}

function RoomTaskRow({
  roomId,
  task,
  bot,
  member,
  status
}: {
  roomId: string
  task: RoomTask
  bot?: Bot
  member?: RoomMember
  status?: BotAccount['status']
}) {
  return (
    <li>
      <button
        type="button"
        onClick={() => focusRoomMessage(roomId, task.responseMessageId ?? task.triggerMessageId)}
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-hover"
      >
        <BotAvatar
          seed={bot?.id ?? task.assigneeBotId}
          avatar={bot?.avatar}
          avatarShape={bot?.avatarShape}
          avatarColor={bot?.avatarColor}
          platformId={member?.platform ?? bot?.platformId}
          status={status}
          isWorking={task.state === 'working'}
          size="xs"
          ringClassName="ring-surface"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] leading-[17px] text-ink">{task.prompt}</span>
          <span className="block truncate text-[11px] leading-[15px] text-ink-muted">
            {task.assigneeName} · {formatTaskAssignedBy(task.assignedBy)}
          </span>
        </span>
        <RoomTaskStateBadge state={task.state} />
      </button>
    </li>
  )
}

function teamPhaseLabel(phase: RoomBoardPhase): string {
  switch (phase) {
    case 'kickoff':
      return desktopCopy('启动提案', 'Kickoff')
    case 'executing':
      return desktopCopy('并行执行', 'Executing')
    case 'reviewing':
      return desktopCopy('交叉评审', 'Reviewing')
    case 'done':
      return desktopCopy('已完成', 'Done')
  }
}

function teamStatusChip(item: RoomBoardItem): { label: string; className: string } {
  if (item.noOutput) {
    return {
      label: desktopCopy('无结果', 'No result'),
      className: 'bg-status-error/10 text-status-error'
    }
  }
  if (item.timedOut) {
    return {
      label: desktopCopy('已超时', 'Timed out'),
      className: 'bg-status-error/10 text-status-error'
    }
  }
  if (item.passed) {
    return {
      label: desktopCopy('已跳过', 'Passed'),
      className: 'bg-sunken text-ink-secondary'
    }
  }
  switch (item.status) {
    case 'running':
      return {
        label: desktopCopy('运行中', 'running'),
        className: 'bg-accent-50 text-accent-600'
      }
    case 'background':
      return {
        label: desktopCopy('后台中', 'bg'),
        className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
      }
    case 'done':
      return {
        label: desktopCopy('完成', 'done'),
        className: 'bg-status-online/10 text-status-online-ink'
      }
    case 'failed':
      return {
        label: desktopCopy('失败', 'failed'),
        className: 'bg-status-error/10 text-status-error'
      }
    case 'skipped':
      return {
        label: desktopCopy('跳过', 'skipped'),
        className: 'bg-sunken text-ink-muted'
      }
    case 'pending':
      return {
        label: desktopCopy('待定', 'pending'),
        className: 'bg-hover text-ink-secondary'
      }
  }
}

function TeamBoardStrip({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const rawActiveSpeakers = useRooms((s) => s.activeSpeakers[room.id])
  const { activeSpeakers } = effectiveRoomActiveSpeakers(room, undefined, rawActiveSpeakers)
  const board = room.board
  const [toggle, setToggle] = useState<{ roomId: string; collapsed: boolean } | null>(null)
  const collapsed =
    toggle?.roomId === room.id
      ? toggle.collapsed
      : (stripCollapsedByRoom.get(room.id) ?? false)

  if (!board && room.messages.length === 0) return null

  const toggleCollapsed = () => {
    const next = !collapsed
    stripCollapsedByRoom.set(room.id, next)
    setToggle({ roomId: room.id, collapsed: next })
  }

  const artifacts = (board?.items ?? [])
    .filter((item): item is typeof item & { artifactUrl: string } => Boolean(item.artifactUrl))
    .map((item) => ({ ownerName: item.ownerName, url: item.artifactUrl }))

  return (
    <div className="shrink-0 px-6">
      <div
        data-testid="team-board-strip"
        className="mx-auto mt-2 w-full max-w-[780px] rounded-xl border border-line bg-surface/80 text-[12.5px]"
      >
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <Target aria-hidden className="size-3.5 shrink-0 text-accent-600" />
            <span className="shrink-0 font-medium text-ink">
              {desktopCopy('团队看板', 'Team Board')}
            </span>
            {board && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary tabular-nums">
                {desktopCopy('第 {0} 波 · {1}', 'Wave {0} · {1}', [
                  board.wave,
                  board.frozen
                    ? desktopCopy('已冻结', 'Frozen')
                    : board.checkpoint
                      ? board.checkpoint.kind === 'needs_user'
                        ? desktopCopy('等你决定', 'Waiting for you')
                        : desktopCopy('本轮结束 · 任务继续', 'Round ended · work continues')
                      : teamPhaseLabel(board.phase)
                ])}
              </span>
            )}
            {board && board.phase === 'done' && !board.checkpoint && board.verificationNotes && board.verificationNotes.length > 0 && (
              <span
                data-testid="team-board-unverified-chip"
                title={board.verificationNotes.join('; ')}
                className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                {desktopCopy('待核验', 'Unverified')}
              </span>
            )}
            {activeSpeakers && activeSpeakers.length >= 2 && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-600">
                <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent-600" />
                <span className="shimmer-text">
                  {desktopCopy('并行: {0}', 'Parallel: {0}', [activeSpeakers.join(', ')])}
                </span>
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink-muted">
              {board?.brief || room.brief || room.title}
            </span>
            {collapsed ? (
              <ChevronDown aria-hidden className="size-3.5 shrink-0 text-ink-muted" />
            ) : (
              <ChevronUp aria-hidden className="size-3.5 shrink-0 text-ink-muted" />
            )}
          </button>

          {board?.checkpoint && (
            <div
              className="inline-flex shrink-0 items-center gap-1"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  void continueRoomGoal(room.id)
                }}
                className="inline-flex items-center rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-600 transition-colors hover:bg-accent-100"
              >
                {desktopCopy('继续', 'Continue')}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  markRoomGoalDone(room.id)
                }}
                className="inline-flex items-center rounded-full border border-line bg-main px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
              >
                {desktopCopy('标记完成', 'Mark done')}
              </button>
            </div>
          )}

          <span
            data-testid="team-board-conductor-badge"
            title={board?.conductorFlag || desktopCopy('由主进程指挥官调度', 'Orchestrated by main-process Conductor')}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-main px-2 py-0.5 text-[11px] text-ink-secondary"
          >
            <Sparkles aria-hidden className="size-3 text-accent-600" />
            <span className="font-medium">
              {board?.conductorFallback
                ? desktopCopy('指挥官（兜底）', 'Conductor (fallback)')
                : desktopCopy('指挥官', 'Conductor')}
            </span>
          </span>

          {board && !board.frozen && board.phase !== 'done' && (
            <button
              type="button"
              data-testid="freeze-room-btn"
              onClick={(e) => {
                e.stopPropagation()
                void freezeRoom(room.id)
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-status-error/30 bg-status-error/10 px-2 py-0.5 text-[11px] font-medium text-status-error transition-colors hover:bg-status-error/15"
            >
              <OctagonX aria-hidden className="size-3" />
              {desktopCopy('冻结房间', 'Freeze')}
            </button>
          )}
        </div>

        {board?.pendingApproval && (
          <div
            data-testid="team-board-approval-card"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[12px]"
          >
            <div className="min-w-0 flex-1 text-ink">
              <span className="font-semibold text-amber-700 dark:text-amber-300">
                {desktopCopy('等你决定 · {0}', 'Waiting on you · {0}', [board.pendingApproval.ownerName])}:
              </span>{' '}
              <span className="break-words">{board.pendingApproval.summary}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {board.pendingApproval.options?.map((option, idx) => (
                <button
                  key={`${option}-${idx}`}
                  type="button"
                  onClick={() => {
                    void resolveRoomPendingApproval(room.id, {
                      approvalId: board.pendingApproval!.id,
                      approved: true,
                      option
                    })
                  }}
                  className="inline-flex items-center rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[11px] font-medium text-accent-600 transition-colors hover:bg-accent-100"
                >
                  {option}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  void resolveRoomPendingApproval(room.id, {
                    approvalId: board.pendingApproval!.id,
                    approved: true
                  })
                }}
                className="inline-flex items-center rounded-full bg-accent-600 px-2.5 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-accent-700"
              >
                {board.pendingApproval.actionLabel || desktopCopy('批准', 'Approve')}
              </button>
              <button
                type="button"
                onClick={() => {
                  void resolveRoomPendingApproval(room.id, {
                    approvalId: board.pendingApproval!.id,
                    approved: false
                  })
                }}
                className="inline-flex items-center rounded-full border border-line bg-main px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
              >
                {desktopCopy('拒绝', 'Deny')}
              </button>
            </div>
          </div>
        )}

        {!collapsed && board && (
          <div className="space-y-2 border-t border-line px-3 py-2">
            {board.lastDispatch && (
              <div
                data-testid="team-board-dispatch-receipt"
                className={`truncate text-[11.5px] ${
                  board.lastDispatch.dispatched.length === 0
                    ? 'font-medium text-amber-700 dark:text-amber-300'
                    : 'text-ink-secondary'
                }`}
              >
                {board.lastDispatch.dispatched.length > 0
                  ? desktopCopy('第 {0} 波已调度：{1}', 'Wave {0} called: {1}', [
                      board.lastDispatch.wave,
                      board.lastDispatch.dispatched.map((d) => d.name).join(', ')
                    ])
                  : desktopCopy('第 {0} 波：未触达任何成员', 'Wave {0}: 0 peers reached', [
                      board.lastDispatch.wave
                    ])}
                {board.lastDispatch.skipped.length > 0 && (
                  <span>
                    {' · '}
                    {desktopCopy('已跳过：{0}', 'Skipped: {0}', [
                      board.lastDispatch.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')
                    ])}
                  </span>
                )}
                {board.lastDispatch.unresolved && board.lastDispatch.unresolved.length > 0 && (
                  <span>
                    {' · '}
                    {desktopCopy('未解析：{0}', 'Unresolved: {0}', [
                      board.lastDispatch.unresolved.join(', ')
                    ])}
                  </span>
                )}
              </div>
            )}

            {board.items.length > 0 && (
              <div className="flex flex-wrap gap-1.5" aria-label={desktopCopy('成员任务状态', 'Member task statuses')}>
                {board.items.map((item) => {
                  const chip = teamStatusChip(item)
                  return (
                    <span
                      key={item.id}
                      title={item.summary}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-line/70 bg-main/70 px-2 py-1 text-[11.5px]"
                    >
                      <span className="font-medium text-ink">{item.ownerName}</span>
                      <span className={`rounded-full px-1.5 py-0.2 text-[10.5px] font-medium ${chip.className}`}>
                        {chip.label}
                      </span>
                      {(item.activity || item.summary) && (
                        <span className="max-w-[200px] truncate text-ink-muted">
                          {item.activity || item.summary}
                        </span>
                      )}
                      {item.status === 'failed' && (
                        <>
                          <button
                            type="button"
                            data-testid="retry-peer-btn"
                            onClick={() => {
                              void retryRoomBoardMember(room.id, item.ownerBotId)
                            }}
                            className="inline-flex items-center rounded-full bg-accent-50 px-1.5 py-0.2 text-[10.5px] font-medium text-accent-600 transition-colors hover:bg-accent-100"
                          >
                            {desktopCopy('重试', 'Retry')}
                          </button>
                          <button
                            type="button"
                            data-testid="skip-peer-btn"
                            onClick={() => {
                              void skipRoomBoardMemberAndResume(room.id, item.ownerBotId)
                            }}
                            className="inline-flex items-center rounded-full border border-line bg-surface px-1.5 py-0.2 text-[10.5px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                          >
                            {desktopCopy('跳过', 'Skip')}
                          </button>
                        </>
                      )}
                      {item.status === 'background' && (
                        <button
                          type="button"
                          data-testid="skip-peer-btn"
                          onClick={() => {
                            void skipRoomBoardMemberAndResume(room.id, item.ownerBotId)
                          }}
                          className="inline-flex items-center rounded-full border border-line bg-surface px-1.5 py-0.2 text-[10.5px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                        >
                          {desktopCopy('跳过', 'Skip')}
                        </button>
                      )}
                    </span>
                  )
                })}
              </div>
            )}

            {board.checkpoint && board.checkpoint.reasons.length > 0 && (
              <div className="text-[11.5px]" data-testid="team-board-checkpoint-reasons">
                <p className="font-medium text-amber-700 dark:text-amber-300">
                  {board.checkpoint.kind === 'needs_user'
                    ? desktopCopy('需要你确认', 'Needs your input')
                    : desktopCopy('检查点说明', 'Checkpoint notes')}
                </p>
                <ul className="mt-0.5 space-y-0.5 pl-3 text-ink-secondary">
                  {board.checkpoint.reasons.map((reason, i) => (
                    <li key={i} className="list-disc break-words">
                      {reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {board.phase === 'done' && !board.checkpoint && board.verificationNotes && board.verificationNotes.length > 0 && (
              <div className="text-[11.5px]" data-testid="team-board-verification-notes">
                <p className="font-medium text-amber-700 dark:text-amber-300">
                  {desktopCopy('待核验说明', 'Verification notes')}
                </p>
                <ul className="mt-0.5 space-y-0.5 pl-3 text-ink-secondary">
                  {board.verificationNotes.map((note, i) => (
                    <li key={i} className="list-disc break-words">
                      {note}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {board.decisions.length > 0 && (
              <div className="text-[11.5px]">
                <p className="font-medium text-ink-secondary">{desktopCopy('已达成决策', 'Decisions')}</p>
                <ul className="mt-0.5 space-y-0.5 pl-3 text-ink">
                  {board.decisions.slice(-5).map((d, i) => (
                    <li key={i} className="list-disc break-words">
                      {d}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {board.openQuestions.length > 0 && (
              <div className="text-[11.5px]">
                <p className="font-medium text-ink-secondary">{desktopCopy('待确认问题', 'Open questions')}</p>
                <ul className="mt-0.5 space-y-0.5 pl-3 text-ink-secondary">
                  {board.openQuestions.slice(-4).map((q, i) => (
                    <li key={i} className="list-disc break-words">
                      {q}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {artifacts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                <span className="font-medium text-ink-secondary">{desktopCopy('产出物', 'Artifacts')}:</span>
                {artifacts.map((art, i) =>
                  /^https?:\/\//i.test(art.url) ? (
                    <a
                      key={i}
                      href={art.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11px] text-accent-600 hover:underline"
                    >
                      <span>{art.ownerName}</span>
                      <ExternalLink className="size-3" />
                    </a>
                  ) : (
                    <span
                      key={i}
                      className="inline-flex items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary"
                    >
                      {art.ownerName}: {art.url}
                    </span>
                  )
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function RoomGoalStrip({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const speaker = useRooms((s) => s.speakers[room.id])
  const error = useRooms((s) => s.errors[room.id])
  const accounts = useBotStore((s) => s.accounts)
  const bots = useBotStore((s) => s.bots)

  const onlineBotIds = useMemo(() => collectOnlineBotIds(accounts, bots), [accounts, bots])
  const snapshot = useMemo(
    () => deriveRoomTasks(room, { speaker, error, onlineBotIds }),
    [room, speaker, error, onlineBotIds]
  )
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const membersById = useMemo(() => new Map(room.members.map((m) => [m.botId, m])), [room.members])

  const [toggle, setToggle] = useState<{ roomId: string; collapsed: boolean } | null>(null)
  const collapsed =
    toggle?.roomId === room.id
      ? toggle.collapsed
      : (stripCollapsedByRoom.get(room.id) ?? snapshot.tasks.length === 0)

  if (room.mode === 'team' && !room.coordinatorId) {
    return <TeamBoardStrip room={room} />
  }

  if (room.messages.length === 0) return null

  const summary = summarizeRoomStrip(snapshot)
  const toggleCollapsed = () => {
    const next = !collapsed
    stripCollapsedByRoom.set(room.id, next)
    setToggle({ roomId: room.id, collapsed: next })
  }

  if (collapsed) {
    return (
      <div className="shrink-0 px-6">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={false}
          className="mx-auto mt-2 flex w-full max-w-[780px] items-center gap-2 rounded-xl border border-line bg-surface/80 px-3 py-2 text-left text-[12.5px] transition-colors hover:bg-surface"
        >
          <Target aria-hidden className="size-3.5 shrink-0 text-accent-600" />
          <span className="shrink-0 font-medium text-ink-muted">{desktopCopy('目标', 'Goal')}</span>
          <span className="min-w-0 flex-1 truncate text-ink">{summary.goal}</span>
          <span className="flex shrink-0 items-center gap-1">
            {summary.chips.map((chip) => (
              <StripChip key={chip.kind} chip={chip} />
            ))}
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-ink-muted" />
        </button>
      </div>
    )
  }

  return (
    <div className="shrink-0 px-6">
      <div className="mx-auto mt-2 w-full max-w-[780px] rounded-xl border border-line bg-surface/80 text-[12.5px]">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={true}
          className="flex w-full items-start gap-2 px-3 py-2 text-left"
        >
          <Target aria-hidden className="mt-0.5 size-3.5 shrink-0 text-accent-600" />
          <span className="min-w-0 flex-1">
            <span className="block text-[11px] font-medium text-ink-muted">{desktopCopy('目标', 'Goal')}</span>
            <span className="line-clamp-2 break-words text-ink">{summary.goal}</span>
          </span>
          {summary.chips.length > 0 && (
            <span className="flex shrink-0 items-center gap-1 pt-0.5">
              {summary.chips.map((chip) => (
                <StripChip key={chip.kind} chip={chip} />
              ))}
            </span>
          )}
          <ChevronUp aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
        </button>

        {summary.visibleTasks.length === 0 ? (
          <p className="border-t border-line px-3 py-2.5 text-[12px] text-ink-muted">
            {desktopCopy('暂无任务', 'No tasks yet')}
          </p>
        ) : (
          <ul
            aria-label={desktopCopy('任务清单', 'Task checklist')}
            className="max-h-[224px] space-y-0.5 overflow-y-auto border-t border-line px-2 py-1.5"
          >
            {summary.visibleTasks.map((task) => {
              const bot = botsById.get(task.assigneeBotId)
              return (
                <RoomTaskRow
                  key={task.id}
                  roomId={room.id}
                  task={task}
                  bot={bot}
                  member={membersById.get(task.assigneeBotId)}
                  status={bot ? accounts[bot.activeAccountId]?.status : undefined}
                />
              )
            })}
          </ul>
        )}

        {summary.hiddenTaskCount > 0 && (
          <p className="border-t border-line px-3 py-1.5 text-[11px] text-ink-muted tabular-nums">
            {desktopCopy(
              '显示最近 {0} 项任务 · 另有 {1} 项较早任务',
              'Showing latest {0} tasks · {1} earlier',
              [summary.visibleTasks.length, summary.hiddenTaskCount]
            )}
          </p>
        )}
      </div>
    </div>
  )
}
