import { useMemo, useState, type ReactNode } from 'react'
import { Brain, CalendarClock, Compass, FolderOpen, Link2, Sparkles } from 'lucide-react'
import {
  HarkConnectorsSection,
  HarkConversationsSection,
  HarkHomeCardsSection,
  HarkLibrarySection,
  HarkScheduledTasksSection
} from '@/components/hark/HarkInfoSections'
import { ConnectorsSection } from '@/components/muse/ConnectorsSection'
import { FilesSection } from '@/components/muse/FilesSection'
import { GoalsSection } from '@/components/muse/GoalsSection'
import { IdeaCardsSection } from '@/components/muse/IdeaCardsSection'
import { MemorySection } from '@/components/muse/MemorySection'
import { SchedulesSection } from '@/components/muse/SchedulesSection'
import { SkillsSection } from '@/components/muse/SkillsSection'
import { ScheduledPromptsCard } from '@/components/schedules/ScheduledPromptsCard'
import { Button } from '@/components/ui/Button'
import { ErrorBoundary } from '@/components/ui/ErrorBoundary'
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useBotStore } from '@/store/botStore'
import type { ArtifactItem } from '@/workspace/canvasModel'
import { ArtifactsGallery } from './ArtifactsGallery'
import type { ConnectedAgentSurface } from './canvasView'

function useSelectedSurface(entries: readonly ConnectedAgentSurface[]): [
  ConnectedAgentSurface | undefined,
  (accountId: string) => void
] {
  const [chosenId, setChosenId] = useState<string>('')
  const selected = useMemo(
    () => entries.find((entry) => entry.accountId === chosenId) ?? entries[0],
    [entries, chosenId]
  )
  return [selected, setChosenId]
}

function SurfaceAccountSelector({
  entries,
  selectedAccountId,
  onSelect
}: {
  entries: readonly ConnectedAgentSurface[]
  selectedAccountId: string
  onSelect: (accountId: string) => void
}) {
  if (entries.length === 0) return null
  if (entries.length === 1) {
    const only = entries[0]!
    return (
      <span className="inline-flex max-w-[180px] items-center gap-1.5 rounded-full bg-sunken/70 px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
        <span
          className={cn('size-1.5 shrink-0 rounded-full', only.online ? 'bg-status-online' : 'bg-ink-faint')}
          aria-hidden
        />
        <span className="truncate">{only.botName}</span>
      </span>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label={desktopCopy('切换账号', 'Switch account')}>
      {entries.map((entry) => {
        const active = entry.accountId === selectedAccountId
        return (
          <button
            key={entry.accountId}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(entry.accountId)}
            className={cn(
              'press inline-flex h-6 max-w-[160px] items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors',
              active
                ? 'border-accent-300 bg-accent-50 text-accent-700'
                : 'border-line bg-sunken/50 text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <span
              className={cn('size-1.5 shrink-0 rounded-full', entry.online ? 'bg-status-online' : 'bg-ink-faint')}
              aria-hidden
            />
            <span className="truncate">{entry.botName}</span>
          </button>
        )
      })}
    </div>
  )
}

function SurfaceCard({
  title,
  icon,
  entries,
  selectedAccountId,
  onSelectAccount,
  boundarySurface,
  resetKey,
  children,
  testId
}: {
  title: string
  icon: ReactNode
  entries: readonly ConnectedAgentSurface[]
  selectedAccountId: string
  onSelectAccount: (accountId: string) => void
  boundarySurface: string
  resetKey: string
  children: ReactNode
  testId?: string
}) {
  return (
    <section
      data-testid={testId}
      className="flex min-w-0 flex-col rounded-2xl border border-line bg-surface p-3.5 shadow-soft"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex shrink-0 items-center text-accent-600">{icon}</span>
          <h3 className="truncate text-[13.5px] font-semibold text-ink">{title}</h3>
        </div>
        <SurfaceAccountSelector
          entries={entries}
          selectedAccountId={selectedAccountId}
          onSelect={onSelectAccount}
        />
      </div>
      <ErrorBoundary surface={boundarySurface} resetKey={resetKey}>
        <div className="-mx-3 -mb-1 flex flex-col">{children}</div>
      </ErrorBoundary>
    </section>
  )
}

function NoConnectedAgentsCard({
  icon,
  title,
  description
}: {
  icon: ReactNode
  title: string
  description: string
}) {
  const openConnections = () => useBotStore.getState().setSettingsOpen(true, 'bot-connections')
  return (
    <section className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-surface/60 px-6 py-10 text-center shadow-soft">
      <span className="grid size-11 place-items-center rounded-full bg-sunken text-ink-muted">{icon}</span>
      <h3 className="mt-3 text-[14px] font-semibold text-ink">{title}</h3>
      <p className="mt-1 max-w-[380px] text-[12.5px] leading-5 text-ink-muted">{description}</p>
      <Button size="sm" variant="secondary" className="mt-4" onClick={openConnections}>
        {desktopCopy('前往连接账号', 'Connect accounts')}
      </Button>
    </section>
  )
}

export interface AgentSurfacesProps {
  hark: readonly ConnectedAgentSurface[]
  muse: readonly ConnectedAgentSurface[]
}

export function AgentHomeSurfaces({ hark, muse }: AgentSurfacesProps) {
  useDesktopLocale()
  const [selectedHark, setSelectedHark] = useSelectedSurface(hark)
  const [selectedMuse, setSelectedMuse] = useSelectedSurface(muse)

  if (!selectedHark && !selectedMuse) return null

  const hasBoth = Boolean(selectedHark && selectedMuse)

  return (
    <div
      data-testid="agent-home-surfaces"
      className={cn('grid items-start gap-4', hasBoth ? 'lg:grid-cols-2' : 'grid-cols-1')}
    >
      {selectedHark && (
        <SurfaceCard
          testId="hark-home-surface"
          title={desktopCopy('Hark 首页与项目', 'Hark Home & Projects')}
          icon={<Compass className="size-4" aria-hidden />}
          entries={hark}
          selectedAccountId={selectedHark.accountId}
          onSelectAccount={setSelectedHark}
          boundarySurface={desktopCopy('Hark 首页', 'Hark Home')}
          resetKey={`hark-home:${selectedHark.accountId}`}
        >
          <HarkHomeCardsSection accountId={selectedHark.accountId} botId={selectedHark.botId} />
          <HarkConversationsSection
            accountId={selectedHark.accountId}
            botId={selectedHark.botId}
            hideRoomThreads
          />
        </SurfaceCard>
      )}
      {selectedMuse && (
        <SurfaceCard
          testId="muse-home-surface"
          title={desktopCopy('Muse 灵感与目标', 'Muse Ideas & Goals')}
          icon={<Sparkles className="size-4" aria-hidden />}
          entries={muse}
          selectedAccountId={selectedMuse.accountId}
          onSelectAccount={setSelectedMuse}
          boundarySurface={desktopCopy('Muse 灵感与目标', 'Muse Ideas & Goals')}
          resetKey={`muse-home:${selectedMuse.accountId}`}
        >
          <IdeaCardsSection accountId={selectedMuse.accountId} />
          <GoalsSection accountId={selectedMuse.accountId} />
        </SurfaceCard>
      )}
    </div>
  )
}

export function UnifiedSchedulesView({ hark, muse }: AgentSurfacesProps) {
  useDesktopLocale()
  const [selectedHark, setSelectedHark] = useSelectedSurface(hark)
  const [selectedMuse, setSelectedMuse] = useSelectedSurface(muse)
  const hasBoth = Boolean(selectedHark && selectedMuse)

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
      <div className="mx-auto flex max-w-[1080px] flex-col gap-5">
        <div>
          <h2 className="text-[18px] leading-6 font-semibold tracking-tight text-ink">
            {desktopCopy('定时任务', 'Schedules')}
          </h2>
          <p className="mt-0.5 text-[12.5px] text-ink-muted">
            {desktopCopy(
              '统一查看与管理 BotArk、Hark 和 Muse 的自动化与定时任务。',
              'Manage scheduled prompts and recurring automations across BotArk, Hark, and Muse.'
            )}
          </p>
        </div>

        <ErrorBoundary surface={desktopCopy('BotArk 定时提示', 'BotArk Schedules')} resetKey="botark-schedules">
          <ScheduledPromptsCard />
        </ErrorBoundary>

        {selectedHark || selectedMuse ? (
          <div className={cn('grid items-start gap-4', hasBoth ? 'lg:grid-cols-2' : 'grid-cols-1')}>
            {selectedHark && (
              <SurfaceCard
                testId="hark-schedules-surface"
                title={desktopCopy('Hark 定时任务', 'Hark Scheduled Tasks')}
                icon={<CalendarClock className="size-4" aria-hidden />}
                entries={hark}
                selectedAccountId={selectedHark.accountId}
                onSelectAccount={setSelectedHark}
                boundarySurface={desktopCopy('Hark 定时任务', 'Hark Scheduled Tasks')}
                resetKey={`hark-schedules:${selectedHark.accountId}`}
              >
                <HarkScheduledTasksSection accountId={selectedHark.accountId} />
              </SurfaceCard>
            )}
            {selectedMuse && (
              <SurfaceCard
                testId="muse-schedules-surface"
                title={desktopCopy('Muse 定时任务', 'Muse Schedules')}
                icon={<CalendarClock className="size-4" aria-hidden />}
                entries={muse}
                selectedAccountId={selectedMuse.accountId}
                onSelectAccount={setSelectedMuse}
                boundarySurface={desktopCopy('Muse 定时任务', 'Muse Schedules')}
                resetKey={`muse-schedules:${selectedMuse.accountId}`}
              >
                <SchedulesSection accountId={selectedMuse.accountId} />
              </SurfaceCard>
            )}
          </div>
        ) : (
          <NoConnectedAgentsCard
            icon={<CalendarClock className="size-5" aria-hidden />}
            title={desktopCopy('尚未连接 Hark 或 Muse 账号', 'No Hark or Muse accounts connected')}
            description={desktopCopy(
              '连接 Hark 或 Muse 后，它们的原生定时任务会在这里统一展示和管理。',
              'Connect a Hark or Muse account to view and manage their native scheduled tasks alongside BotArk schedules.'
            )}
          />
        )}
      </div>
    </div>
  )
}

type FilesSubTab = 'artifacts' | 'hark' | 'muse'

export function UnifiedFilesView({
  artifacts,
  hark,
  muse
}: AgentSurfacesProps & { artifacts: readonly ArtifactItem[] }) {
  useDesktopLocale()
  const [selectedHark, setSelectedHark] = useSelectedSurface(hark)
  const [selectedMuse, setSelectedMuse] = useSelectedSurface(muse)
  const [chosenTab, setChosenTab] = useState<FilesSubTab>('artifacts')

  const activeTab: FilesSubTab =
    chosenTab === 'hark' && !selectedHark
      ? 'artifacts'
      : chosenTab === 'muse' && !selectedMuse
        ? 'artifacts'
        : chosenTab

  const hasAgentFiles = Boolean(selectedHark || selectedMuse)

  const subTabOptions = useMemo<ReadonlyArray<SegmentedOption<FilesSubTab>>>(() => {
    const opts: SegmentedOption<FilesSubTab>[] = [
      {
        value: 'artifacts',
        label: desktopCopy('全部产物', 'Workspace Artifacts'),
        badge: (
          <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[10px] leading-3 font-semibold text-ink-secondary tabular-nums">
            {artifacts.length}
          </span>
        )
      }
    ]
    if (selectedHark) {
      opts.push({ value: 'hark', label: desktopCopy('Hark 文件库', 'Hark Library') })
    }
    if (selectedMuse) {
      opts.push({ value: 'muse', label: desktopCopy('Muse 文件', 'Muse Files') })
    }
    return opts
  }, [artifacts.length, selectedHark, selectedMuse])

  if (!hasAgentFiles) {
    return <ArtifactsGallery artifacts={artifacts} />
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface/50 px-5 py-2">
        <SegmentedControl
          size="xs"
          value={activeTab}
          onValueChange={setChosenTab}
          options={subTabOptions}
          aria-label={desktopCopy('文件来源', 'File source')}
        />
      </div>

      {activeTab === 'artifacts' ? (
        <ArtifactsGallery artifacts={artifacts} />
      ) : activeTab === 'hark' && selectedHark ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto max-w-[1080px]">
            <SurfaceCard
              testId="hark-files-surface"
              title={desktopCopy('Hark 文件库', 'Hark Library')}
              icon={<FolderOpen className="size-4" aria-hidden />}
              entries={hark}
              selectedAccountId={selectedHark.accountId}
              onSelectAccount={setSelectedHark}
              boundarySurface={desktopCopy('Hark 文件库', 'Hark Library')}
              resetKey={`hark-library:${selectedHark.accountId}:${selectedHark.botId}`}
            >
              <HarkLibrarySection accountId={selectedHark.accountId} botId={selectedHark.botId} />
            </SurfaceCard>
          </div>
        </div>
      ) : selectedMuse ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto max-w-[1080px]">
            <SurfaceCard
              testId="muse-files-surface"
              title={desktopCopy('Muse 文件与产物', 'Muse Files')}
              icon={<FolderOpen className="size-4" aria-hidden />}
              entries={muse}
              selectedAccountId={selectedMuse.accountId}
              onSelectAccount={setSelectedMuse}
              boundarySurface={desktopCopy('Muse 文件', 'Muse Files')}
              resetKey={`muse-files:${selectedMuse.accountId}`}
            >
              <FilesSection accountId={selectedMuse.accountId} />
            </SurfaceCard>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function UnifiedMemorySkillsView({ hark, muse }: AgentSurfacesProps) {
  useDesktopLocale()
  const [selectedHark, setSelectedHark] = useSelectedSurface(hark)
  const [selectedMuse, setSelectedMuse] = useSelectedSurface(muse)
  const hasBothConnectors = Boolean(selectedMuse && selectedHark)

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
      <div className="mx-auto flex max-w-[1080px] flex-col gap-5">
        <div>
          <h2 className="text-[18px] leading-6 font-semibold tracking-tight text-ink">
            {desktopCopy('记忆、技能与连接器', 'Memory, Skills & Connectors')}
          </h2>
          <p className="mt-0.5 text-[12.5px] text-ink-muted">
            {desktopCopy(
              '集中管理 Muse 记忆、技能以及 Muse 与 Hark 的外部连接器。',
              'Browse and manage Muse memory, skills, and connected integrations across Muse and Hark.'
            )}
          </p>
        </div>

        {!selectedMuse && !selectedHark ? (
          <NoConnectedAgentsCard
            icon={<Brain className="size-5" aria-hidden />}
            title={desktopCopy('尚未连接 Muse 或 Hark 账号', 'No Muse or Hark accounts connected')}
            description={desktopCopy(
              '连接 Muse 或 Hark 账号后，可在这里统一管理长期记忆、技能开关和第三方连接器。',
              'Connect a Muse or Hark account to inspect memory, toggle skills, and manage external connectors here.'
            )}
          />
        ) : (
          <>
            {selectedMuse && (
              <div className="grid items-start gap-4 lg:grid-cols-2">
                <SurfaceCard
                  testId="muse-memory-surface"
                  title={desktopCopy('Muse 记忆', 'Muse Memory')}
                  icon={<Brain className="size-4" aria-hidden />}
                  entries={muse}
                  selectedAccountId={selectedMuse.accountId}
                  onSelectAccount={setSelectedMuse}
                  boundarySurface={desktopCopy('Muse 记忆', 'Muse Memory')}
                  resetKey={`muse-memory:${selectedMuse.accountId}`}
                >
                  <MemorySection accountId={selectedMuse.accountId} />
                </SurfaceCard>
                <SurfaceCard
                  testId="muse-skills-surface"
                  title={desktopCopy('Muse 技能', 'Muse Skills')}
                  icon={<Sparkles className="size-4" aria-hidden />}
                  entries={muse}
                  selectedAccountId={selectedMuse.accountId}
                  onSelectAccount={setSelectedMuse}
                  boundarySurface={desktopCopy('Muse 技能', 'Muse Skills')}
                  resetKey={`muse-skills:${selectedMuse.accountId}`}
                >
                  <SkillsSection accountId={selectedMuse.accountId} />
                </SurfaceCard>
              </div>
            )}

            <div className={cn('grid items-start gap-4', hasBothConnectors ? 'lg:grid-cols-2' : 'grid-cols-1')}>
              {selectedMuse && (
                <SurfaceCard
                  testId="muse-connectors-surface"
                  title={desktopCopy('Muse 连接器', 'Muse Connectors')}
                  icon={<Link2 className="size-4" aria-hidden />}
                  entries={muse}
                  selectedAccountId={selectedMuse.accountId}
                  onSelectAccount={setSelectedMuse}
                  boundarySurface={desktopCopy('Muse 连接器', 'Muse Connectors')}
                  resetKey={`muse-connectors:${selectedMuse.accountId}`}
                >
                  <ConnectorsSection accountId={selectedMuse.accountId} />
                </SurfaceCard>
              )}
              {selectedHark && (
                <SurfaceCard
                  testId="hark-connectors-surface"
                  title={desktopCopy('Hark 连接器', 'Hark Connectors')}
                  icon={<Link2 className="size-4" aria-hidden />}
                  entries={hark}
                  selectedAccountId={selectedHark.accountId}
                  onSelectAccount={setSelectedHark}
                  boundarySurface={desktopCopy('Hark 连接器', 'Hark Connectors')}
                  resetKey={`hark-connectors:${selectedHark.accountId}`}
                >
                  <HarkConnectorsSection accountId={selectedHark.accountId} />
                </SurfaceCard>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
