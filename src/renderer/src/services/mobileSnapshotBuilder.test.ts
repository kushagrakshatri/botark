import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesApprovalView } from '@shared/ipc'
import {
  applyMobileSnapshotPatch,
  diffMobileSnapshots,
  MOBILE_ALL_PLATFORM_IDS,
  mobilePlatformsForCapabilities,
  stripDecisionsFromMobileSnapshot,
  stripOrcaFromMobileSnapshot,
  stripRoomMemoryFromMobileSnapshot,
  stripUnsupportedPlatformsFromMobileSnapshot,
  type MobilePlatformId,
  type MobileSyncedAccount,
  type MobileSyncedRoom,
  type MobileSyncedRoomMessage,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch
} from '@shared/mobileSync'
import type { CollabRoom } from '@/rooms/model'
import { advanceRoomMemory } from '@/rooms/roomMemory'
import { clearRoomTranscript, updateRoomMemoryNotes, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage, ChatOptionWidget, ChatRichWidget } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import {
  createMobileSnapshotBuilder,
  mapActiveSpeakersForMobile,
  mapRoomBoardForMobile,
  mapRoomReferencesForMobile,
  MAX_MOBILE_WIDGET_HTML_CHARS,
  resolveMediaForMobile,
  sanitizeMobileOptionWidgets,
  sanitizeMobileRichWidgets
} from './mobileSnapshotBuilder'

const MOBILE_PLATFORMS = new Set<string>(MOBILE_ALL_PLATFORM_IDS)
const IMAGE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

/** Unoptimized reference mapping preserved from the original full-rebuild snapshot builder. */
function buildReferenceSnapshot(approvals: Record<string, HermesApprovalView[]>): MobileWorkspaceSnapshot {
  const s = useBotStore.getState()
  const accounts: Record<string, MobileSyncedAccount> = {}
  for (const [id, acc] of Object.entries(s.accounts)) {
    accounts[id] = {
      id: acc.id,
      platformId: acc.platformId,
      displayName: acc.displayName,
      handle: acc.handle,
      status: acc.status,
      statusDetail: acc.statusDetail
    }
  }
  const bots = s.bots.map((b) => {
    const botMsgs = s.messages[b.id] ?? []
    const lastMsgAt = botMsgs.length ? botMsgs[botMsgs.length - 1]!.createdAt : b.createdAt
    return {
      id: b.id,
      platformId: b.platformId as MobilePlatformId,
      name: b.name,
      avatar: b.avatar,
      avatarShape: b.avatarShape,
      avatarColor: b.avatarColor,
      emoji: b.emoji,
      groupId: b.groupId,
      pinned: b.pinned,
      activeAccountId: b.activeAccountId,
      activeSessionId: b.activeSessionId,
      lastActivityAt: lastMsgAt
    }
  })
  const messages: MobileWorkspaceSnapshot['messages'] = {}
  for (const [botId, list] of Object.entries(s.messages)) {
    messages[botId] = list.slice(-60).map((m) => ({
      id: m.id,
      botId: m.botId,
      accountId: m.accountId,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
      delivery: m.delivery,
      error: m.error,
      tools: m.tools,
      media: resolveMediaForMobile(m.accountId, m.media, m.attachments)
    }))
  }

  const roomState = useRooms.getState()
  const roomsById = new Map(roomState.rooms.map((r) => [r.id, r]))
  const onlineBotIds = new Set(
    s.bots
      .filter((bot) => {
        const status = s.accounts[bot.activeAccountId]?.status
        return status === 'online' || status === 'attention' || status === 'busy'
      })
      .map((bot) => bot.id)
  )
  const mapRoomMsg = (message: CollabRoom['messages'][number]): MobileSyncedRoomMessage => {
    const media = message.media?.length
      ? resolveMediaForMobile(message.mediaSource?.accountId ?? '', message.media, undefined)
      : undefined
    const references = mapRoomReferencesForMobile(message.references)
    return {
      id: message.id,
      author: message.author,
      ...(message.authorBotId ? { authorBotId: message.authorBotId } : {}),
      text: message.text,
      ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
      ...(message.notice ? { notice: true } : {}),
      ...(message.final ? { final: true } : {}),
      ...(message.handoffBotIds?.length ? { handoffBotIds: message.handoffBotIds } : {}),
      ...(media ? { media } : {}),
      ...(references ? { references } : {})
    }
  }
  const rooms: MobileSyncedRoom[] = roomState.rooms.map((room) => {
    const speaker = roomState.speakers[room.id]
    const activeSpeakers = mapActiveSpeakersForMobile(roomState.activeSpeakers[room.id])
    const error = roomState.errors[room.id]
    const turnProgress = roomState.turnProgress[room.id]
    const liveReply = roomState.liveReplies[room.id]
    const taskSnapshot = deriveRoomTasks(room, { speaker, error, onlineBotIds })
    const lastMessage = room.messages.at(-1)
    const parentTitle = room.branchOrigin
      ? (roomsById.get(room.branchOrigin.parentRoomId)?.title || room.branchOrigin.parentRoomTitle || undefined)
      : undefined
    const wireCoordinatorId = room.board?.leadBotId ?? room.coordinatorId
    const board = mapRoomBoardForMobile(room.board)
    return {
      id: room.id,
      title: room.title,
      ...(room.pinned ? { pinned: true } : {}),
      mode: room.mode,
      ...(wireCoordinatorId ? { coordinatorId: wireCoordinatorId } : {}),
      goal: taskSnapshot.goal,
      isFinal: taskSnapshot.isFinal,
      running: Boolean(speaker || activeSpeakers?.length || liveReply || turnProgress),
      ...(speaker ? { speaker } : {}),
      ...(activeSpeakers ? { activeSpeakers } : {}),
      ...(turnProgress ? { turn: turnProgress.turn } : {}),
      turnLimit: turnProgress?.limit ?? room.limit,
      ...(error ? { error } : {}),
      taskCounts: taskSnapshot.counts,
      members: taskSnapshot.members.map((member) => {
        const platformId = room.members.find((m) => m.botId === member.botId)?.platform ??
          s.bots.find((b) => b.id === member.botId)?.platformId ??
          'meta-muse'
        const mobilePlatform = MOBILE_PLATFORMS.has(platformId) ? (platformId as MobilePlatformId) : undefined
        return {
          botId: member.botId,
          name: member.name,
          ...(mobilePlatform ? { platformId: mobilePlatform } : {}),
          role: member.role,
          state: member.state,
          ...(member.detail ? { detail: member.detail } : {})
        }
      }),
      tasks: taskSnapshot.tasks.slice(-40),
      messages: room.messages.slice(-60).map(mapRoomMsg),
      ...(liveReply ? { liveReply: mapRoomMsg(liveReply) } : {}),
      ...(room.memory ? {
        memory: {
          coveredCount: room.memory.coveredCount,
          foldedCount: room.memory.foldedCount,
          decisions: room.memory.decisions.map((d) => `[${d.author}] ${d.text}`),
          artifacts: room.memory.artifacts.map((a) => a.ref),
          ...(room.memory.notes ? { notes: room.memory.notes } : {}),
          updatedAtMs: room.memory.updatedAt
        }
      } : {}),
      ...(room.promptBudget ? { promptBudget: { ...room.promptBudget, preset: room.promptBudget.preset ?? 'default' } } : {}),
      ...(room.branchOrigin ? {
        branchOrigin: {
          parentRoomId: room.branchOrigin.parentRoomId,
          parentMessageId: room.branchOrigin.parentMessageId,
          ...(parentTitle ? { parentRoomTitle: parentTitle } : {}),
          branchedAt: room.branchOrigin.branchedAt
        }
      } : {}),
      ...(board ? { board } : {}),
      updatedAtMs: lastMessage?.createdAt ?? room.createdAt ?? 0
    }
  })

  return {
    version: 1,
    updatedAtMs: Date.now(),
    hostName: 'BotArk Desktop',
    selectedBotId: s.selectedBotId,
    groups: s.groups.map((g) => ({ id: g.id, name: g.name, collapsed: Boolean(s.collapsedGroups[g.id]) })),
    bots,
    accounts,
    messages,
    approvals: Object.fromEntries(Object.entries(approvals).filter(([accountId]) => Object.hasOwn(accounts, accountId))),
    rooms
  }
}

function seedWorkspace() {
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = []
  const messages: Record<string, ChatMessage[]> = {}
  for (let i = 0; i < 6; i++) {
    const botId = `bot_${i}`
    const accountId = `acc_${i}`
    accounts[accountId] = {
      id: accountId,
      platformId: i % 2 === 0 ? 'meta-muse' : 'hermes',
      displayName: `Bot ${i}`,
      handle: `b${i}`,
      status: i === 0 ? 'busy' : 'online'
    }
    bots.push({
      id: botId,
      name: `Bot ${i}`,
      emoji: '🤖',
      description: '',
      platformId: accounts[accountId]!.platformId,
      groupId: 'grp',
      accountIds: [accountId],
      activeAccountId: accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    })
    messages[botId] = Array.from({ length: 70 }, (_, k): ChatMessage => ({
      id: `m_${i}_${k}`,
      botId,
      accountId,
      role: k % 2 === 0 ? 'user' : 'bot',
      text: `Message ${k} from ${botId}`,
      createdAt: 100 + k,
      ...(k === 68 && i === 2
        ? { attachments: [{ id: `att_${i}`, name: 'pic.png', mimeType: 'image/png', size: 68, dataBase64: IMAGE_B64 }] }
        : {})
    }))
  }
  const rooms: CollabRoom[] = Array.from({ length: 3 }, (_, r) => ({
    id: `room_${r}`,
    title: `Room ${r}`,
    mode: 'auto',
    limit: 8,
    brief: `Brief ${r}`,
    coordinatorId: 'bot_0',
    createdAt: 10,
    members: [
      { botId: 'bot_0', accountId: 'acc_0', platform: 'meta-muse', name: 'Bot 0', cursor: 0 },
      { botId: 'bot_1', accountId: 'acc_1', platform: 'hermes', name: 'Bot 1', cursor: 0 }
    ],
    messages: [
      { id: `rm_${r}_0`, author: 'User', text: `@Bot 0 plan room ${r}`, createdAt: 20 },
      { id: `rm_${r}_1`, author: 'Bot 0', authorBotId: 'bot_0', text: '@Bot 1 please review', createdAt: 30 },
      { id: `rm_${r}_2`, author: 'Bot 1', authorBotId: 'bot_1', text: 'Reviewed', createdAt: 40 }
    ]
  }))
  useBotStore.setState({ accounts, bots, messages, groups: [{ id: 'grp', name: 'Group' }], collapsedGroups: {}, selectedBotId: 'bot_0' })
  useRooms.setState({ rooms, speakers: {}, activeSpeakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
}

describe('createMobileSnapshotBuilder', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_760_000_000_000)
    seedWorkspace()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('matches the full-rebuild reference across 200 streaming deltas and preserves structural sharing + patch parity', () => {
    const build = createMobileSnapshotBuilder()
    let approvals: Record<string, HermesApprovalView[]> = {}
    let previous = build(undefined, approvals)
    let patched = previous
    let revision = 1
    expect(previous).toEqual(buildReferenceSnapshot(approvals))

    for (let step = 1; step <= 200; step++) {
      vi.advanceTimersByTime(50)
      const botText = `Streaming bot answer ${'#'.repeat(step)}`
      useBotStore.getState().applyMessageDelta('live_msg', 'bot_0', 'acc_0', botText)
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, room_0: 'Bot 0' },
        turnProgress: { ...s.turnProgress, room_0: { turn: 1, limit: 8 } },
        liveReplies: {
          ...s.liveReplies,
          room_0: { id: 'live_room', author: 'Bot 0', authorBotId: 'bot_0', text: `Room draft ${step}` }
        }
      }))
      if (step === 50) approvals = { acc_1: [{ id: 'ap1', status: 'pending', title: 'Approve' }] }
      if (step === 100) useBotStore.getState().toggleGroup('grp')
      if (step === 150) {
        useRooms.setState((s) => ({
          rooms: s.rooms.map((r) => r.id === 'room_0'
            ? { ...r, messages: [...r.messages, { id: 'done_msg', author: 'Bot 0', authorBotId: 'bot_0', text: '[FINAL]\nDone', final: true, createdAt: 999 }], finalId: 'done_msg' }
            : r),
          speakers: {},
          liveReplies: {},
          turnProgress: {}
        }))
      }

      const next = build(undefined, approvals)
      expect(next).toEqual(buildReferenceSnapshot(approvals))

      // Unchanged sections share references with the previous snapshot.
      expect(next.messages.bot_1).toBe(previous.messages.bot_1)
      expect(next.messages.bot_2).toBe(previous.messages.bot_2)
      expect(next.rooms?.[1]).toBe(previous.rooms?.[1])
      expect(next.rooms?.[2]).toBe(previous.rooms?.[2])
      expect(next.accounts).toBe(previous.accounts)

      const patch = diffMobileSnapshots(previous, next, 'epoch', revision, revision + 1)
      expect(patch).not.toBeNull()
      const wirePatch = JSON.parse(JSON.stringify(patch)) as MobileWorkspaceSnapshotPatch
      patched = applyMobileSnapshotPatch(patched, wirePatch)
      expect(patched).toEqual(next)

      if (step < 50) expect(patch?.approvals).toBeUndefined()
      if (step < 100) expect(patch?.groups).toBeUndefined()
      if (step < 150) {
        expect(patch?.rooms?.upsert).toHaveLength(1)
        expect(patch?.rooms?.upsert[0]?.id).toBe('room_0')
        expect('messages' in patch!.rooms!.upsert[0]!).toBe(false)
      }

      previous = next
      revision++
    }
  })

  it('revalidates unresolved Muse media once background preview resolves into a data URL', async () => {
    let resolvePreview!: (value: { mimeType: string; dataBase64: string; byteLength: number }) => void
    const previewWorkspaceFile = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolvePreview = resolve })
    )
    vi.stubGlobal('window', { electron: { muse: { previewWorkspaceFile } } })
    useBotStore.setState((s) => ({
      messages: {
        ...s.messages,
        bot_0: [
          {
            id: 'muse_img',
            botId: 'bot_0',
            accountId: 'acc_0',
            role: 'bot',
            text: 'Here is the chart',
            createdAt: 500,
            media: [{ kind: 'image', path: 'workspace/chart.png', name: 'chart.png' }]
          }
        ]
      }
    }))
    const build = createMobileSnapshotBuilder()
    const onResolved = vi.fn()
    const first = build(onResolved, {})
    expect(first.messages.bot_0?.[0]?.media?.[0]?.path).toBe('workspace/chart.png')

    resolvePreview({ mimeType: 'image/png', dataBase64: IMAGE_B64, byteLength: 68 })
    await vi.advanceTimersByTimeAsync(0)
    expect(onResolved).toHaveBeenCalledOnce()

    const second = build(onResolved, {})
    expect(second.messages.bot_0?.[0]?.media?.[0]?.path).toBe(`data:image/png;base64,${IMAGE_B64}`)
    expect(second).toEqual(buildReferenceSnapshot({}))
    const patch = diffMobileSnapshots(first, second, 'epoch', 1, 2)
    expect(applyMobileSnapshotPatch(first, patch!)).toEqual(second)
  })

  it('syncs orca and all five extended platforms, leaving per-client stripping to the server', () => {
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'Orcy @ local', status: 'online' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', displayName: 'Gem', handle: '@gem', status: 'online' },
        acc_gw: { id: 'acc_gw', platformId: 'gemini-web', displayName: 'GW', handle: '@gw', status: 'online' },
        acc_qwen: { id: 'acc_qwen', platformId: 'qwen', displayName: 'Qwen', handle: '@qwen', status: 'online' },
        acc_doubao: { id: 'acc_doubao', platformId: 'doubao', displayName: 'Doubao', handle: '@doubao', status: 'online' },
        acc_today: { id: 'acc_today', platformId: 'today', displayName: 'Today', handle: '@today', status: 'online' }
      },
      bots: [
        ...s.bots,
        ...([
          ['bot_orca', 'acc_orca', 'orca', 'Orcy'],
          ['bot_gem', 'acc_gem', 'gemini', 'Gem'],
          ['bot_gw', 'acc_gw', 'gemini-web', 'GW'],
          ['bot_qwen', 'acc_qwen', 'qwen', 'Qwen'],
          ['bot_doubao', 'acc_doubao', 'doubao', 'Doubao'],
          ['bot_today', 'acc_today', 'today', 'Today']
        ] as const).map(([id, accountId, platformId, name]) => ({
          id, name, emoji: '', description: '', platformId, groupId: 'grp',
          accountIds: [accountId], activeAccountId: accountId, memory: [], notes: '', createdAt: 1, unread: 0
        }))
      ],
      messages: {
        ...s.messages,
        bot_orca: [{ id: 'om1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'From Orca', createdAt: 600 }],
        bot_gem: [{ id: 'gm1', botId: 'bot_gem', accountId: 'acc_gem', role: 'bot', text: 'From Gemini', createdAt: 600 }],
        bot_qwen: [{ id: 'qm1', botId: 'bot_qwen', accountId: 'acc_qwen', role: 'bot', text: 'From Qwen', createdAt: 600 }]
      },
      selectedBotId: 'bot_qwen'
    }))
    useRooms.setState((s) => ({
      rooms: s.rooms.map((room, index) =>
        index === 0
          ? {
              ...room,
              members: [
                ...room.members,
                { botId: 'bot_orca', accountId: 'acc_orca', platform: 'orca' as const, name: 'Orcy', cursor: 0 },
                { botId: 'bot_gem', accountId: 'acc_gem', platform: 'gemini' as const, name: 'Gem', cursor: 0 },
                { botId: 'bot_qwen', accountId: 'acc_qwen', platform: 'qwen' as const, name: 'Qwen', cursor: 0 }
              ]
            }
          : room
      )
    }))

    const snapshot = createMobileSnapshotBuilder()(undefined, {})
    expect(snapshot).toEqual(buildReferenceSnapshot({}))
    expect(snapshot.bots.map((bot) => bot.platformId)).toEqual(expect.arrayContaining([
      'orca', 'gemini', 'gemini-web', 'qwen', 'doubao', 'today'
    ]))
    expect(snapshot.accounts['acc_orca']).toMatchObject({ platformId: 'orca', status: 'online' })
    expect(snapshot.accounts['acc_gem']).toMatchObject({ platformId: 'gemini' })
    expect(snapshot.messages['bot_orca']?.[0]?.text).toBe('From Orca')
    expect(snapshot.messages['bot_gem']?.[0]?.text).toBe('From Gemini')
    expect(snapshot.selectedBotId).toBe('bot_qwen')
    const members = snapshot.rooms?.[0]?.members ?? []
    expect(members.find((member) => member.botId === 'bot_orca')?.platformId).toBe('orca')
    expect(members.find((member) => member.botId === 'bot_gem')?.platformId).toBe('gemini')
    expect(members.find((member) => member.botId === 'bot_qwen')?.platformId).toBe('qwen')

    // A client with orca-platform-v1 but without extended-platforms-v1 keeps Orca only.
    const orcaOnly = stripUnsupportedPlatformsFromMobileSnapshot(
      snapshot,
      mobilePlatformsForCapabilities({ supportsOrcaPlatform: true })
    )
    expect(orcaOnly.bots.some((b) => b.platformId === 'orca')).toBe(true)
    expect(orcaOnly.bots.some((b) => ['qwen', 'doubao', 'today', 'gemini', 'gemini-web'].includes(b.platformId))).toBe(false)
    expect(orcaOnly.selectedBotId).toBeNull()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_gem')?.platformId).toBeUndefined()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_qwen')?.platformId).toBeUndefined()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_orca')?.platformId).toBe('orca')
  })

  it('syncs bounded per-room memory across snapshot patches, legacy strips, and transcript resets', () => {
    const build = createMobileSnapshotBuilder()
    const initial = build(undefined, {})
    expect(initial.rooms?.[0]?.memory).toBeUndefined()

    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0'
        ? advanceRoomMemory({
            ...r,
            messages: [
              ...r.messages,
              { id: 'mem_1', author: 'Bot 0', authorBotId: 'bot_0', text: '[DECISION] Keep schema v1.\nArtifact: `docs/schema-v1.md`', createdAt: 50 }
            ]
          }, { now: 60 })
        : r)
    }))
    updateRoomMemoryNotes('room_0', 'Preserve mobile compatibility')
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0' ? { ...r, promptBudget: { preset: 'compact', maxChars: 4_000 } } : r)
    }))
    const withMemory = build(undefined, {})
    const syncedMemory = withMemory.rooms?.[0]?.memory
    expect(syncedMemory).toEqual({
      coveredCount: 4,
      foldedCount: 4,
      decisions: ['[Bot 0] Keep schema v1.'],
      artifacts: ['docs/schema-v1.md'],
      notes: 'Preserve mobile compatibility',
      updatedAtMs: 1_760_000_000_000
    })
    // Compact wire form omits verbose digest / archivedDecisions.
    expect(syncedMemory && 'digest' in syncedMemory).toBe(false)
    expect(syncedMemory && 'archivedDecisions' in syncedMemory).toBe(false)
    expect(withMemory.rooms?.[0]?.promptBudget).toEqual({ preset: 'compact', maxChars: 4_000 })
    expect(withMemory).toEqual(buildReferenceSnapshot({}))

    const patch1 = diffMobileSnapshots(initial, withMemory, 'epoch', 1, 2)
    expect(patch1?.rooms?.upsert[0]).toMatchObject({ id: 'room_0', memory: syncedMemory })
    expect(applyMobileSnapshotPatch(initial, patch1!)).toEqual(withMemory)

    // Legacy clients without room-memory-v1 get rooms with both memory and promptBudget omitted.
    const legacyStripped = stripRoomMemoryFromMobileSnapshot(
      stripDecisionsFromMobileSnapshot(stripOrcaFromMobileSnapshot(withMemory))
    )
    expect(legacyStripped.rooms?.[0]?.memory).toBeUndefined()
    expect(legacyStripped.rooms?.[0]?.promptBudget).toBeUndefined()
    expect(legacyStripped.rooms?.[0] && 'memory' in legacyStripped.rooms[0]).toBe(false)
    expect(legacyStripped.rooms?.[0] && 'promptBudget' in legacyStripped.rooms[0]).toBe(false)
    expect(legacyStripped.rooms?.[1]).toBe(withMemory.rooms?.[1])

    // Streaming-only update reuses the exact mapped room object and memory reference.
    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_0: 'Bot 1' } }))
    const streamed = build(undefined, {})
    expect(streamed.rooms?.[0]?.memory).toBe(syncedMemory)
    expect(streamed.rooms?.[1]).toBe(withMemory.rooms?.[1])

    // Memory-only notes edits reuse derived tasks, members, and message tails instead of re-running deriveRoomTasks.
    const beforeNotes = streamed.rooms?.[0]
    updateRoomMemoryNotes('room_0', 'Updated pinned note only')
    const afterNotes = build(undefined, {})
    expect(afterNotes.rooms?.[0]?.members).toBe(beforeNotes?.members)
    expect(afterNotes.rooms?.[0]?.tasks).toBe(beforeNotes?.tasks)
    expect(afterNotes.rooms?.[0]?.messages).toBe(beforeNotes?.messages)
    expect(afterNotes.rooms?.[0]?.memory?.notes).toBe('Updated pinned note only')

    // Clearing the transcript removes memory; patch falls back to a full room upsert so phone state clears too.
    clearRoomTranscript('room_0')
    const cleared = build(undefined, {})
    expect(cleared.rooms?.[0]?.memory).toBeUndefined()
    expect(cleared).toEqual(buildReferenceSnapshot({}))
    const patch2 = diffMobileSnapshots(afterNotes, cleared, 'epoch', 3, 4)
    expect(patch2?.rooms?.upsert[0]).toMatchObject({ id: 'room_0', title: 'Room 0' })
    expect(applyMobileSnapshotPatch(afterNotes, patch2!)).toEqual(cleared)
  })

  it('mirrors room message references bounded to 12 items and 2,000 chars each', () => {
    const longText = `${'x'.repeat(1_999)}🚀tail`
    const references = [
      { label: 'spec.md', text: longText },
      { label: 'blank.txt', text: '   ' },
      ...Array.from({ length: 15 }, (_, i) => ({ label: `note-${i}.txt`, text: `body ${i}` }))
    ]
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0'
        ? {
            ...r,
            messages: [
              { id: 'rm_ref', author: 'User', text: 'Review these', createdAt: 25, references },
              ...r.messages.slice(1)
            ]
          }
        : r)
    }))
    const build = createMobileSnapshotBuilder()
    const snap = build(undefined, {})
    const mapped = snap.rooms?.[0]?.messages[0]?.references
    expect(mapped).toHaveLength(12)
    expect(mapped?.[0]?.label).toBe('spec.md')
    // 2,000 UTF-16 code units without splitting the surrogate pair at the boundary.
    expect(mapped?.[0]?.text).toBe('x'.repeat(1_999))
    expect(mapped?.some((ref) => ref.label === 'blank.txt')).toBe(false)
    expect(mapped?.at(-1)?.label).toBe('note-10.txt')
    expect(snap).toEqual(buildReferenceSnapshot({}))
    expect(mapRoomReferencesForMobile([])).toBeUndefined()
    expect(mapRoomReferencesForMobile(undefined)).toBeUndefined()
  })

  it('maps branchOrigin with the live parent title, updates on parent rename, and falls back after parent deletion', () => {
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_1'
        ? {
            ...r,
            branchOrigin: {
              parentRoomId: 'room_0',
              parentMessageId: 'rm_0_1',
              branchedAtMessageCount: 2,
              branchedAt: 1234,
              parentRoomTitle: 'Stale title'
            }
          }
        : r)
    }))
    const build = createMobileSnapshotBuilder()
    const first = build(undefined, {})
    expect(first.rooms?.[1]?.branchOrigin).toEqual({
      parentRoomId: 'room_0',
      parentMessageId: 'rm_0_1',
      parentRoomTitle: 'Room 0',
      branchedAt: 1234
    })
    expect(first).toEqual(buildReferenceSnapshot({}))
    // Unrelated update reuses the exact branchOrigin and room object references.
    useBotStore.getState().toggleGroup('grp')
    const unchanged = build(undefined, {})
    expect(unchanged.rooms?.[1]).toBe(first.rooms?.[1])
    expect(unchanged.rooms?.[1]?.branchOrigin).toBe(first.rooms?.[1]?.branchOrigin)

    // Renaming the parent updates only branchOrigin on the branch and diffs cleanly.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0' ? { ...r, title: 'Room 0 Renamed' } : r)
    }))
    const renamed = build(undefined, {})
    expect(renamed.rooms?.[1]?.branchOrigin?.parentRoomTitle).toBe('Room 0 Renamed')
    const patch = diffMobileSnapshots(first, renamed, 'epoch', 1, 2)
    expect(patch?.rooms?.upsert.find((u) => u.id === 'room_1')).toEqual({
      id: 'room_1',
      branchOrigin: renamed.rooms?.[1]?.branchOrigin
    })
    expect(applyMobileSnapshotPatch(first, patch!)).toEqual(renamed)

    // Deleting the parent falls back to the title captured at branch time.
    useRooms.setState((s) => ({ rooms: s.rooms.filter((r) => r.id !== 'room_0') }))
    const orphaned = build(undefined, {})
    expect(orphaned.rooms?.[0]?.branchOrigin?.parentRoomTitle).toBe('Stale title')
    expect(orphaned).toEqual(buildReferenceSnapshot({}))
  })

  it('emits native team mode, activeSpeakers, and bounded Living Team Board with structural sharing and patch parity', () => {
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_0'
          ? {
              ...r,
              mode: 'team',
              coordinatorId: undefined,
              board: {
                taskId: 'task_team_1',
                brief: 'Build Milestone 2 wire protocol and Android UI',
                leadBotId: 'bot_1',
                phase: 'executing',
                wave: 2,
                items: [
                  {
                    id: 'i1',
                    ownerBotId: 'bot_0',
                    ownerName: 'Bot 0',
                    summary: 'Implementing desktop snapshot builder',
                    status: 'running',
                    updatedAt: 500
                  },
                  {
                    id: 'i2',
                    ownerBotId: 'bot_1',
                    ownerName: 'Bot 1',
                    summary: 'Long-running audit in background',
                    status: 'background',
                    artifactUrl: 'https://example.com/report',
                    updatedAt: 501
                  }
                ],
                decisions: ['Preserve mode="team" on wire'],
                openQuestions: ['Default collapsed on Android?'],
                updatedAt: 501
              }
            }
          : r
      ),
      speakers: { room_0: 'Bot 0' },
      activeSpeakers: { room_0: ['Bot 0', 'Bot 1'] }
    }))

    const build = createMobileSnapshotBuilder()
    const first = build(undefined, {})
    const room0 = first.rooms?.[0]
    expect(room0?.mode).toBe('team')
    expect(room0?.coordinatorId).toBe('bot_1')
    expect(room0?.running).toBe(true)
    expect(room0?.activeSpeakers).toEqual(['Bot 0', 'Bot 1'])
    expect(room0?.board).toEqual({
      taskId: 'task_team_1',
      brief: 'Build Milestone 2 wire protocol and Android UI',
      leadBotId: 'bot_1',
      phase: 'executing',
      wave: 2,
      items: [
        {
          id: 'i1',
          ownerBotId: 'bot_0',
          ownerName: 'Bot 0',
          summary: 'Implementing desktop snapshot builder',
          status: 'running',
          updatedAt: 500
        },
        {
          id: 'i2',
          ownerBotId: 'bot_1',
          ownerName: 'Bot 1',
          summary: 'Long-running audit in background',
          status: 'background',
          artifactUrl: 'https://example.com/report',
          updatedAt: 501
        }
      ],
      decisions: ['Preserve mode="team" on wire'],
      openQuestions: ['Default collapsed on Android?'],
      updatedAt: 501
    })
    expect(first).toEqual(buildReferenceSnapshot({}))

    // Unrelated update shares exact activeSpeakers, board, and room references.
    useBotStore.getState().toggleGroup('grp')
    const unchanged = build(undefined, {})
    expect(unchanged.rooms?.[0]).toBe(first.rooms?.[0])
    expect(unchanged.rooms?.[0]?.activeSpeakers).toBe(first.rooms?.[0]?.activeSpeakers)
    expect(unchanged.rooms?.[0]?.board).toBe(first.rooms?.[0]?.board)

    // Updating board items without changing leadBotId reuses members/tasks/messages and emits compact delta patch.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_0'
          ? {
              ...r,
              board: {
                ...r.board!,
                phase: 'reviewing',
                wave: 3,
                updatedAt: 600
              }
            }
          : r
      )
    }))
    const wave3 = build(undefined, {})
    expect(wave3.rooms?.[0]?.members).toBe(first.rooms?.[0]?.members)
    expect(wave3.rooms?.[0]?.tasks).toBe(first.rooms?.[0]?.tasks)
    expect(wave3.rooms?.[0]?.messages).toBe(first.rooms?.[0]?.messages)
    expect(wave3.rooms?.[0]?.board?.wave).toBe(3)
    expect(wave3.rooms?.[0]?.board?.phase).toBe('reviewing')
    const patchWave = diffMobileSnapshots(first, wave3, 'epoch', 1, 2)
    expect(patchWave?.rooms?.upsert).toEqual([{ id: 'room_0', board: wave3.rooms?.[0]?.board }])
    expect(applyMobileSnapshotPatch(first, patchWave!)).toEqual(wave3)

    // Clearing activeSpeakers and speaker stops running and clears activeSpeakers via patch.
    useRooms.setState({ speakers: {}, activeSpeakers: {} })
    const stopped = build(undefined, {})
    expect(stopped.rooms?.[0]?.running).toBe(false)
    expect(stopped.rooms?.[0]?.activeSpeakers).toBeUndefined()
    const patchStop = diffMobileSnapshots(wave3, stopped, 'epoch', 2, 3)
    expect(applyMobileSnapshotPatch(wave3, patchStop!)).toEqual(stopped)
  })

  it('serializes board.checkpoint and board.verificationNotes with clamping and omits them when absent', () => {
    const longReason = 'r'.repeat(300)
    const manyReasons = Array.from({ length: 14 }, (_, i) => (i === 0 ? longReason : `Reason ${i}`))
    const manyNotes = Array.from({ length: 12 }, (_, i) => (i === 0 ? 'n'.repeat(280) : `Note ${i}`))

    const mapped = mapRoomBoardForMobile({
      taskId: 'task_cp',
      brief: 'Verify release',
      leadBotId: 'bot_1',
      phase: 'executing',
      wave: 2,
      items: [],
      decisions: [],
      openQuestions: [],
      checkpoint: { kind: 'needs_user', at: 12345, reasons: ['', '  ', ...manyReasons] },
      verificationNotes: ['   ', ...manyNotes],
      updatedAt: 12346
    })

    expect(mapped?.checkpoint).toEqual({
      kind: 'needs_user',
      at: 12345,
      reasons: ['r'.repeat(240), 'Reason 1', 'Reason 2', 'Reason 3', 'Reason 4', 'Reason 5', 'Reason 6', 'Reason 7', 'Reason 8', 'Reason 9']
    })
    expect(mapped?.verificationNotes).toEqual([
      'n'.repeat(240),
      'Note 1',
      'Note 2',
      'Note 3',
      'Note 4',
      'Note 5',
      'Note 6',
      'Note 7',
      'Note 8',
      'Note 9'
    ])

    // Omitted cleanly when absent or empty.
    const withoutExtras = mapRoomBoardForMobile({
      taskId: 'task_plain',
      brief: 'Done',
      phase: 'done',
      wave: 1,
      items: [],
      decisions: [],
      openQuestions: [],
      verificationNotes: ['   '],
      updatedAt: 12347
    })
    expect(withoutExtras).toBeDefined()
    expect('checkpoint' in withoutExtras!).toBe(false)
    expect('verificationNotes' in withoutExtras!).toBe(false)

    // Snapshot builder propagates checkpoint & verificationNotes and clears them cleanly on patch.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_0'
          ? {
              ...r,
              mode: 'team',
              board: {
                taskId: 'task_cp_2',
                brief: 'Ship',
                leadBotId: 'bot_1',
                phase: 'executing',
                wave: 1,
                items: [],
                decisions: [],
                openQuestions: [],
                checkpoint: { kind: 'checkpoint', at: 999, reasons: ['Waiting on CI'] },
                verificationNotes: ['Unverified claim in draft'],
                updatedAt: 1000
              }
            }
          : r
      )
    }))
    const build = createMobileSnapshotBuilder()
    const snapWithCp = build(undefined, {})
    expect(snapWithCp.rooms?.[0]?.board?.checkpoint).toEqual({
      kind: 'checkpoint',
      at: 999,
      reasons: ['Waiting on CI']
    })
    expect(snapWithCp.rooms?.[0]?.board?.verificationNotes).toEqual(['Unverified claim in draft'])

    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_0' && r.board
          ? { ...r, board: { ...r.board, checkpoint: undefined, verificationNotes: undefined, phase: 'done', updatedAt: 1001 } }
          : r
      )
    }))
    const snapDone = build(undefined, {})
    expect(snapDone.rooms?.[0]?.board?.checkpoint).toBeUndefined()
    expect(snapDone.rooms?.[0]?.board?.verificationNotes).toBeUndefined()
    const patch = diffMobileSnapshots(snapWithCp, snapDone, 'epoch', 1, 2)
    expect(applyMobileSnapshotPatch(snapWithCp, patch!)).toEqual(snapDone)
  })

  it('sanitizes all rich widget kinds and option widgets, capping HTML and stripping unsafe URLs and credentials', () => {
    const oversizedHtml = `<div>${'A'.repeat(MAX_MOBILE_WIDGET_HTML_CHARS + 10_000)}</div>`
    const allKinds: ChatRichWidget[] = [
      {
        kind: 'shopping_results',
        widgetId: 'shop_1',
        products: [
          {
            name: 'Mechanical Keyboard',
            url: 'https://shop.example.com/item?id=42&access_token=secret123&X-Amz-Signature=deadbeef',
            imageUrl: 'javascript:alert(1)',
            price: '$149',
            retailer: 'KeyShop'
          },
          {
            name: 'Unsafe Link Item',
            url: 'data:text/html,<script>alert(1)</script>',
            imageUrl: 'https://user:pass@cdn.example.com/kb.png?api_key=leak&size=sm'
          }
        ]
      },
      {
        kind: 'shopping_results_v2',
        widgetId: 'shop_2',
        products: [{ name: 'Desk Mat', url: 'https://shop.example.com/mat?q=felt' }]
      },
      {
        kind: 'shopping_cart',
        widgetId: 'cart_1',
        retailerName: 'KeyShop',
        subtotal: '$149',
        items: [{ id: 'i1', name: 'Mechanical Keyboard', quantity: 1, linePrice: '$149' }]
      },
      {
        kind: 'local_map',
        widgetId: 'map_1',
        html: oversizedHtml,
        places: [{ id: 'p1', name: 'Blue Bottle', latitude: 37.776, longitude: -122.423, category: 'Coffee' }]
      },
      {
        kind: 'marketplace_map',
        widgetId: 'mkt_1',
        listings: [{ id: 'l1', name: 'Bike', price: '$300', url: 'https://mkt.example.com/l1?sig=abc&ref=nav', latitude: 37.77, longitude: -122.42 }]
      },
      { kind: 'html', widgetId: 'html_1', html: oversizedHtml, downloadable: true },
      { kind: 'slides', widgetId: 'slides_1', label: 'Q4 Deck', path: 'workspace/deck.pptx', slug: 'q4-deck' },
      {
        kind: 'image_options',
        widgetId: 'imgopt_1',
        images: [
          { path: 'workspace/img1.png', imageId: 'im1' },
          { path: 'javascript:alert(1)' }
        ],
        multiSelect: true,
        selectedIndices: [0],
        baseVersion: 1
      },
      {
        kind: 'text_with_button',
        widgetId: 'twb_1',
        text: 'Connect your calendar to sync meetings.',
        buttons: [
          { label: 'Open Docs', url: 'https://docs.example.com/cal?token=secret&hl=en' },
          { label: 'Bad JS Link', url: 'javascript:void(0)', actionText: 'Continue' }
        ]
      },
      {
        kind: 'generic_list',
        widgetId: 'list_1',
        title: 'Next Steps',
        items: [{ id: 'g1', title: 'Review PR', subtitle: '#42', sendText: 'Review PR #42' }]
      },
      {
        kind: 'voice_options',
        widgetId: 'voice_1',
        voices: [{ id: 'v1', name: 'Nova', description: 'Warm', selected: true }]
      },
      { kind: 'markdown', widgetId: 'md_1', title: 'Architecture', markdown: '# System Design\nDetails here.', path: 'workspace/arch.md' },
      {
        kind: 'hotel_results',
        widgetId: 'hotel_1',
        hotels: [
          {
            name: 'Hotel Nikko',
            price: '$280',
            rating: '4.7',
            url: 'https://hotels.example.com/nikko?checkin=2026-05-01&auth_token=xyz',
            location: 'Union Square'
          }
        ]
      },
      {
        kind: 'idea_cards',
        widgetId: 'idea_1',
        cards: [{ id: 'ic1', title: 'Audit logs', subtitle: 'Check errors', prompt: 'Audit the latest logs' }]
      },
      {
        kind: 'grok_form',
        widgetId: 'form_1',
        formKind: 'user-form',
        entryId: 'entry_1',
        title: 'Deploy Config',
        fields: [{ id: 'env', label: 'Environment', required: true, options: [{ id: 'prod', label: 'Production' }] }]
      },
      {
        kind: 'session_card',
        widgetId: 'sess_1',
        cardType: 'browser',
        title: 'Cloud Browser',
        status: 'running',
        url: 'https://browser.example.com/view?session_id=secret99&tab=1'
      },
      { kind: 'google_search', widgetId: 'gsearch_1', html: oversizedHtml }
    ]

    // Sanitizer handles all 17 kinds (check in two batches so MAX_MOBILE_RICH_WIDGETS_PER_MESSAGE=16 doesn't drop #17)
    const firstBatch = sanitizeMobileRichWidgets(allKinds.slice(0, 10))!
    const secondBatch = sanitizeMobileRichWidgets(allKinds.slice(10))!
    const combined = [...firstBatch, ...secondBatch]
    expect(combined.map((w) => w.kind)).toEqual(allKinds.map((w) => w.kind))

    const shop1 = combined[0]!
    expect(shop1.kind).toBe('shopping_results')
    if (shop1.kind === 'shopping_results') {
      expect(shop1.products[0]?.url).toBe('https://shop.example.com/item?id=42')
      expect(shop1.products[0]?.imageUrl).toBeUndefined()
      expect(shop1.products[1]?.url).toBeUndefined()
      expect(shop1.products[1]?.imageUrl).toBe('https://cdn.example.com/kb.png?size=sm')
    }

    const htmlWidget = combined.find((w) => w.kind === 'html')
    expect(htmlWidget && htmlWidget.kind === 'html' && htmlWidget.html.length).toBe(MAX_MOBILE_WIDGET_HTML_CHARS)

    const gSearch = combined.find((w) => w.kind === 'google_search')
    expect(gSearch && gSearch.kind === 'google_search' && gSearch.html.length).toBe(MAX_MOBILE_WIDGET_HTML_CHARS)

    const imgOpt = combined.find((w) => w.kind === 'image_options')
    expect(imgOpt && imgOpt.kind === 'image_options' && imgOpt.images).toEqual([{ path: 'workspace/img1.png', imageId: 'im1' }])

    const twb = combined.find((w) => w.kind === 'text_with_button')
    expect(twb && twb.kind === 'text_with_button' && twb.buttons).toEqual([
      { label: 'Open Docs', url: 'https://docs.example.com/cal?hl=en' },
      { label: 'Bad JS Link', actionText: 'Continue' }
    ])

    const hotel = combined.find((w) => w.kind === 'hotel_results')
    expect(hotel && hotel.kind === 'hotel_results' && hotel.hotels[0]?.url).toBe(
      'https://hotels.example.com/nikko?checkin=2026-05-01'
    )

    const sessionCard = combined.find((w) => w.kind === 'session_card')
    expect(sessionCard && sessionCard.kind === 'session_card' && sessionCard.url).toBe(
      'https://browser.example.com/view?tab=1'
    )

    const optionWidgets: ChatOptionWidget[] = [
      {
        kind: 'option',
        widgetId: 'opt_1',
        options: ['Ship it', 'Hold'],
        optionValues: ['ship', 'hold'],
        buttonStyle: 'center_aligned_filled',
        baseVersion: 3
      }
    ]
    expect(sanitizeMobileOptionWidgets(optionWidgets)).toEqual(optionWidgets)
  })

  it('includes sanitized richWidgets and widgets on both DM and Room messages and propagates patches', () => {
    const dmRichWidgets: ChatRichWidget[] = [
      {
        kind: 'text_with_button',
        widgetId: 'dm_twb',
        text: 'Approve deployment?',
        buttons: [{ label: 'Docs', url: 'https://example.com/deploy?token=leak' }]
      },
      { kind: 'markdown', widgetId: 'dm_md', title: 'Release Notes', markdown: '# v2.0' }
    ]
    const dmOptionWidgets: ChatOptionWidget[] = [
      { kind: 'option', widgetId: 'dm_opt', options: ['Approve', 'Cancel'], buttonStyle: 'dotted_lines', baseVersion: 1 }
    ]
    const roomRichWidgets: ChatRichWidget[] = [
      {
        kind: 'idea_cards',
        widgetId: 'rm_idea',
        cards: [{ id: 'c1', title: 'Benchmark sync', prompt: 'Run sync benchmark' }]
      },
      {
        kind: 'hotel_results',
        widgetId: 'rm_hotel',
        hotels: [{ name: 'Grand Hotel', price: '$199', url: 'javascript:alert(1)' }]
      }
    ]
    const roomOptionWidgets: ChatOptionWidget[] = [
      { kind: 'option', widgetId: 'rm_opt', options: ['Go', 'Wait'], buttonStyle: 'center_aligned_filled', baseVersion: 2 }
    ]

    useBotStore.setState((s) => ({
      messages: {
        ...s.messages,
        bot_0: [
          {
            id: 'dm_rich_1',
            botId: 'bot_0',
            accountId: 'acc_0',
            role: 'bot',
            text: 'Check this card',
            createdAt: 1000,
            richWidgets: dmRichWidgets,
            widgets: dmOptionWidgets
          }
        ]
      }
    }))
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === 'room_0'
          ? {
              ...r,
              messages: [
                ...r.messages,
                {
                  id: 'rm_rich_1',
                  author: 'Bot 0',
                  authorBotId: 'bot_0',
                  text: '',
                  richWidgets: roomRichWidgets,
                  widgets: roomOptionWidgets,
                  createdAt: 1001
                }
              ]
            }
          : r
      ),
      liveReplies: {
        room_0: {
          id: 'rm_live_rich',
          author: 'Bot 0',
          authorBotId: 'bot_0',
          text: 'Streaming cards…',
          richWidgets: [{ kind: 'html', widgetId: 'live_h', html: '<b>' + 'z'.repeat(40_000) + '</b>' }]
        }
      }
    }))

    const build = createMobileSnapshotBuilder()
    const snap1 = build(undefined, {})

    const dmMsg = snap1.messages.bot_0?.[0]
    expect(dmMsg?.richWidgets).toEqual([
      {
        kind: 'text_with_button',
        widgetId: 'dm_twb',
        text: 'Approve deployment?',
        buttons: [{ label: 'Docs', url: 'https://example.com/deploy' }]
      },
      { kind: 'markdown', widgetId: 'dm_md', title: 'Release Notes', markdown: '# v2.0' }
    ])
    expect(dmMsg?.widgets).toEqual(dmOptionWidgets)

    const roomMsg = snap1.rooms?.[0]?.messages.at(-1)
    expect(roomMsg?.richWidgets).toEqual([
      {
        kind: 'idea_cards',
        widgetId: 'rm_idea',
        cards: [{ id: 'c1', title: 'Benchmark sync', prompt: 'Run sync benchmark' }]
      },
      {
        kind: 'hotel_results',
        widgetId: 'rm_hotel',
        hotels: [{ name: 'Grand Hotel', price: '$199' }]
      }
    ])
    expect(roomMsg?.widgets).toEqual(roomOptionWidgets)

    const liveHtml = snap1.rooms?.[0]?.liveReply?.richWidgets?.[0]
    expect(liveHtml?.kind).toBe('html')
    if (liveHtml?.kind === 'html') {
      expect(liveHtml.html.length).toBe(MAX_MOBILE_WIDGET_HTML_CHARS)
    }

    // Mutate richWidgets on DM message and room liveReply and verify diffMobileSnapshots propagates both.
    useBotStore.setState((s) => ({
      messages: {
        ...s.messages,
        bot_0: [
          {
            ...s.messages.bot_0![0]!,
            widgets: [{ kind: 'option', widgetId: 'dm_opt', options: ['Approve', 'Cancel'], selectedText: 'Approve', buttonStyle: 'dotted_lines', baseVersion: 2 }]
          }
        ]
      }
    }))
    useRooms.setState(() => ({
      liveReplies: {
        room_0: {
          id: 'rm_live_rich',
          author: 'Bot 0',
          authorBotId: 'bot_0',
          text: 'Streaming cards…',
          richWidgets: [{ kind: 'markdown', widgetId: 'live_md', title: 'Draft', markdown: 'Updated' }]
        }
      }
    }))

    const snap2 = build(undefined, {})
    const patch = diffMobileSnapshots(snap1, snap2, 'epoch', 1, 2)
    expect(patch).not.toBeNull()
    expect(patch?.messages?.upsert.bot_0?.[0]?.widgets?.[0]?.selectedText).toBe('Approve')
    expect(patch?.rooms?.upsert[0]?.liveReply?.richWidgets).toEqual([
      { kind: 'markdown', widgetId: 'live_md', title: 'Draft', markdown: 'Updated' }
    ])
    expect(applyMobileSnapshotPatch(snap1, JSON.parse(JSON.stringify(patch)))).toEqual(snap2)
  })
})
