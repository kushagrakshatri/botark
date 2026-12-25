import { describe, expect, it } from 'vitest'
import { stripLiveRunsFromMobileSnapshot, type MobileSyncedRoom, type MobileWorkspaceSnapshot } from '@shared/mobileSync'
import { MobileSnapshotJsonEncoder } from './snapshotJson'

function makeSnapshot(overrides: Partial<MobileWorkspaceSnapshot> = {}): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 1_760_000_000_000,
    hostName: 'Timo’s "Mac" \\ \n',
    selectedBotId: 'bot_"1"',
    groups: [{ id: 'g1', name: '个人智能体 🤖', collapsed: false }],
    bots: [
      {
        id: 'bot_"1"',
        platformId: 'meta-muse',
        name: 'Muse\nBot',
        groupId: 'g1',
        activeAccountId: 'acc_1',
        lastActivityAt: 123
      }
    ],
    accounts: {
      acc_1: { id: 'acc_1', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'busy' }
    },
    messages: {
      '10': [{ id: 'int_key', botId: '10', accountId: 'acc_1', role: 'bot', text: 'numeric key', createdAt: 1 }],
      '2': [{ id: 'int_key_2', botId: '2', accountId: 'acc_1', role: 'bot', text: 'second numeric key', createdAt: 2 }],
      'bot_"1"': [
        {
          id: 'm1',
          botId: 'bot_"1"',
          accountId: 'acc_1',
          role: 'bot',
          text: 'Quote " slash \\ tab \t unicode 中文 🚀',
          createdAt: 3,
          media: [{ kind: 'image', path: 'data:image/png;base64,iVBORw0KGgo=', name: 'dot.png', mimeType: 'image/png' }]
        }
      ]
    },
    approvals: {},
    rooms: [
      {
        id: 'room_1',
        title: '协作 "发布"',
        mode: 'auto',
        goal: '@Muse 审阅',
        isFinal: false,
        running: true,
        speaker: 'Muse',
        turnLimit: 8,
        taskCounts: { open: 1, working: 1, done: 0, failed: 0, total: 1 },
        members: [],
        tasks: [],
        messages: [],
        liveReply: { id: 'live', author: 'Muse', text: 'line1\nline2' },
        updatedAtMs: 10
      }
    ],
    ...overrides
  }
}

describe('MobileSnapshotJsonEncoder', () => {
  it('matches JSON.stringify byte-for-byte across canonical, legacy, and revisioned envelopes', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const withRooms = makeSnapshot()
    expect(encoder.encodeSnapshotEvent(withRooms)).toBe(JSON.stringify({ type: 'snapshot', snapshot: withRooms }))
    expect(encoder.encodeSnapshotEvent(withRooms, 42)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms, snapshotRevision: 42 })
    )

    const legacy = makeSnapshot({ rooms: undefined, selectedBotId: null, messages: {}, approvals: { acc_1: [] } })
    expect(encoder.encodeSnapshotEvent(legacy)).toBe(JSON.stringify({ type: 'snapshot', snapshot: legacy }))

    const emptyRooms = makeSnapshot({ rooms: [] })
    expect(encoder.encodeSnapshotEvent(emptyRooms)).toBe(JSON.stringify({ type: 'snapshot', snapshot: emptyRooms }))

    const capabilities = ['room-create-v1']
    expect(encoder.encodeSnapshotEvent(withRooms, 42, capabilities)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms, snapshotRevision: 42, capabilities })
    )
    expect(encoder.encodeSnapshotEvent(legacy, undefined, capabilities)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: legacy, capabilities })
    )
    expect(encoder.encodeSnapshotEvent(withRooms, undefined, [])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms })
    )
  })

  it('reuses cached fragments for structurally shared sections without serving stale data on replacement', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const first = makeSnapshot()
    expect(encoder.encodeSnapshotEvent(first)).toBe(JSON.stringify({ type: 'snapshot', snapshot: first }))

    const sharedTail = first.messages['bot_"1"']!
    const second: MobileWorkspaceSnapshot = {
      ...first,
      updatedAtMs: first.updatedAtMs + 1000,
      messages: {
        ...first.messages,
        '2': [{ id: 'replaced', botId: '2', accountId: 'acc_1', role: 'bot', text: 'updated', createdAt: 99 }]
      }
    }
    expect(second.messages['bot_"1"']).toBe(sharedTail)
    expect(encoder.encodeSnapshotEvent(second)).toBe(JSON.stringify({ type: 'snapshot', snapshot: second }))

    const third: MobileWorkspaceSnapshot = {
      ...second,
      updatedAtMs: second.updatedAtMs + 1000,
      messages: {
        ...second.messages,
        'bot_"1"': [{ id: 'm2', botId: 'bot_"1"', accountId: 'acc_1', role: 'bot', text: 'new tail', createdAt: 100 }]
      },
      rooms: [{ ...first.rooms![0]!, title: 'Renamed room' }]
    }
    expect(encoder.encodeSnapshotEvent(third)).toBe(JSON.stringify({ type: 'snapshot', snapshot: third }))
  })

  it('encodes decisions-v1 snapshots byte-identically and caches decisions fragments across updates', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const decisions = [
      {
        id: 'hermes:acc_1:req_1',
        source: 'hermes' as const,
        accountId: 'acc_1',
        platformId: 'hermes' as const,
        approvalId: 'req_1',
        title: 'Allow "npm test"?',
        createdAt: 10,
        status: 'pending' as const,
        options: [{ id: 'allow_once', label: 'Allow once', style: 'primary' as const }]
      }
    ]
    const withDecisions = makeSnapshot({ decisions })
    expect(encoder.encodeSnapshotEvent(withDecisions, 3, ['room-create-v1', 'decisions-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withDecisions, snapshotRevision: 3, capabilities: ['room-create-v1', 'decisions-v1'] })
    )

    const noRooms = makeSnapshot({ rooms: undefined, decisions })
    expect(encoder.encodeSnapshotEvent(noRooms)).toBe(JSON.stringify({ type: 'snapshot', snapshot: noRooms }))

    const next = { ...withDecisions, updatedAtMs: withDecisions.updatedAtMs + 500 }
    expect(next.decisions).toBe(decisions)
    expect(encoder.encodeSnapshotEvent(next)).toBe(JSON.stringify({ type: 'snapshot', snapshot: next }))
  })

  it('falls back to JSON.stringify when property order or shape is non-canonical', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const canonical = makeSnapshot()
    const shuffled = {
      hostName: canonical.hostName,
      version: canonical.version,
      messages: canonical.messages,
      updatedAtMs: canonical.updatedAtMs,
      selectedBotId: canonical.selectedBotId,
      groups: canonical.groups,
      bots: canonical.bots,
      accounts: canonical.accounts,
      approvals: canonical.approvals
    } as MobileWorkspaceSnapshot
    expect(encoder.encodeSnapshotEvent(shuffled)).toBe(JSON.stringify({ type: 'snapshot', snapshot: shuffled }))
    expect(encoder.encodeSnapshotEvent(shuffled, 7, ['room-create-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: shuffled, snapshotRevision: 7, capabilities: ['room-create-v1'] })
    )
  })

  it('reuses room sub-fragments and whole sections byte-identically across streaming room and bot updates', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const base = makeSnapshot({
      rooms: [
        {
          id: 'room_full',
          title: 'Room "Full"',
          pinned: true,
          mode: 'auto',
          coordinatorId: 'bot_"1"',
          goal: 'Ship release',
          isFinal: false,
          running: true,
          speaker: 'Muse',
          turn: 2,
          turnLimit: 8,
          error: 'transient',
          taskCounts: { open: 1, working: 1, done: 0, failed: 0, total: 2 },
          members: [{ botId: 'bot_"1"', name: 'Muse', platformId: 'meta-muse', role: 'coordinator', state: 'working' }],
          tasks: [{ id: 't1', assigneeBotId: 'bot_"1"', assigneeName: 'Muse', prompt: 'Review', assignedBy: 'User', state: 'working' }],
          messages: [{ id: 'rm1', author: 'Muse', text: 'Checking "quotes" & 中文', createdAt: 5 }],
          liveReply: { id: 'live_1', author: 'Muse', text: 'Draft 1' },
          memory: {
            coveredCount: 12,
            foldedCount: 12,
            decisions: ['[Muse] Ship "v1"'],
            artifacts: ['docs/spec.md'],
            digest: ['#1 Muse: Started'],
            notes: 'Keep quotes "intact"',
            updatedAtMs: 9
          },
          updatedAtMs: 10
        },
        {
          id: 'room_optional_undefined',
          title: 'Minimal',
          pinned: undefined,
          mode: 'manual',
          goal: 'Goal',
          isFinal: true,
          running: false,
          turnLimit: 4,
          taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
          members: [],
          tasks: [],
          messages: [],
          liveReply: undefined,
          updatedAtMs: 20
        }
      ]
    })
    expect(encoder.encodeSnapshotEvent(base, 1)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: base, snapshotRevision: 1 })
    )

    // Room-only streaming update: fresh room object sharing messages/members/tasks/taskCounts, same messages map ref.
    const roomStream: MobileWorkspaceSnapshot = {
      ...base,
      updatedAtMs: base.updatedAtMs + 1,
      rooms: [
        { ...base.rooms![0]!, turn: 3, liveReply: { id: 'live_1', author: 'Muse', text: 'Draft 2\nline two' } },
        base.rooms![1]!
      ]
    }
    expect(encoder.encodeSnapshotEvent(roomStream, 2)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: roomStream, snapshotRevision: 2 })
    )

    const memoryUpdated: MobileWorkspaceSnapshot = {
      ...roomStream,
      updatedAtMs: roomStream.updatedAtMs + 1,
      rooms: [
        { ...roomStream.rooms![0]!, memory: { ...roomStream.rooms![0]!.memory!, coveredCount: 13, foldedCount: 13 } },
        roomStream.rooms![1]!
      ]
    }
    expect(encoder.encodeSnapshotEvent(memoryUpdated, 22)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: memoryUpdated, snapshotRevision: 22 })
    )

    const teamSnapshot = makeSnapshot({
      rooms: [
        {
          id: 'room_team',
          title: 'Team "War Room"',
          mode: 'team',
          coordinatorId: 'bot_"1"',
          goal: 'Ship Milestone 2',
          isFinal: false,
          running: true,
          speaker: 'Muse',
          activeSpeakers: ['Muse', 'Dot'],
          turn: 2,
          turnLimit: 8,
          taskCounts: { open: 1, working: 1, done: 0, failed: 0, total: 2 },
          members: [{ botId: 'bot_"1"', name: 'Muse', platformId: 'meta-muse', role: 'coordinator', state: 'working' }],
          tasks: [],
          messages: [],
          board: {
            taskId: 't1',
            brief: 'Ship Milestone 2',
            leadBotId: 'bot_"1"',
            phase: 'executing',
            wave: 2,
            items: [
              {
                id: 'item_1',
                ownerBotId: 'bot_"1"',
                ownerName: 'Muse',
                summary: 'Working in bg',
                status: 'background',
                artifactUrl: 'https://example.com/a',
                updatedAt: 10
              }
            ],
            decisions: ['Keep native team mode'],
            openQuestions: [],
            updatedAt: 10
          },
          updatedAtMs: 10
        }
      ]
    })
    expect(encoder.encodeSnapshotEvent(teamSnapshot, 23)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: teamSnapshot, snapshotRevision: 23 })
    )

    // Bot-only update: same rooms array ref, new message tail.
    const botStream: MobileWorkspaceSnapshot = {
      ...roomStream,
      updatedAtMs: roomStream.updatedAtMs + 1,
      messages: {
        ...roomStream.messages,
        'bot_"1"': [{ id: 'm2', botId: 'bot_"1"', accountId: 'acc_1', role: 'bot', text: 'New reply', createdAt: 6 }]
      }
    }
    expect(encoder.encodeSnapshotEvent(botStream, 3)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: botStream, snapshotRevision: 3 })
    )

    // Non-canonical room variants (pinned: false, shuffled keys, non-finite numbers, null entries).
    const shuffledRoom = {
      updatedAtMs: 30,
      messages: [],
      tasks: [],
      members: [],
      taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
      turnLimit: Number.NaN,
      running: false,
      isFinal: false,
      goal: 'Shuffled',
      mode: 'auto',
      pinned: false,
      title: 'Odd',
      id: 'room_odd'
    } as unknown as MobileSyncedRoom
    const odd = makeSnapshot({ rooms: [shuffledRoom, null as unknown as MobileSyncedRoom] })
    expect(encoder.encodeSnapshotEvent(odd, 4)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: odd, snapshotRevision: 4 })
    )

    const valid = base.rooms![0]!
    const undef = undefined as unknown as MobileSyncedRoom
    const withUndefined = makeSnapshot({ rooms: [undef] })
    expect(encoder.encodeSnapshotEvent(withUndefined, 5)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withUndefined, snapshotRevision: 5 })
    )
    const interleaved = makeSnapshot({ rooms: [valid, undef, valid] })
    expect(encoder.encodeSnapshotEvent(interleaved, 6)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: interleaved, snapshotRevision: 6 })
    )
    const sparseRooms = new Array<MobileSyncedRoom>(3)
    sparseRooms[0] = valid
    sparseRooms[2] = valid
    const sparse = makeSnapshot({ rooms: sparseRooms })
    expect(encoder.encodeSnapshotEvent(sparse, 7)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: sparse, snapshotRevision: 7 })
    )
  })

  it('matches JSON.stringify byte-for-byte for rooms with branchOrigin and message references', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const branchOrigin = {
      parentRoomId: 'room_parent',
      parentMessageId: 'rm_"1"',
      parentRoomTitle: '发布 "方案" 🚀\nline2',
      branchedAt: 1_760_000_000_123
    }
    const references = [
      { label: 'spec "v1".md', text: 'Line 1\nLine 2 \\ 中文 🚀' },
      { label: 'notes.txt', text: 'x'.repeat(2_000) }
    ]
    const branchedRoom: MobileSyncedRoom = {
      id: 'room_branch',
      title: 'Branch of 发布',
      mode: 'auto',
      goal: 'Follow up',
      isFinal: false,
      running: false,
      turnLimit: 8,
      taskCounts: { open: 0, working: 0, done: 1, failed: 0, total: 1 },
      members: [
        { botId: 'bot_q', name: 'Qwen', platformId: 'qwen', role: 'member', state: 'done' },
        { botId: 'bot_g', name: 'Gemini', platformId: 'gemini', role: 'member', state: 'idle' }
      ],
      tasks: [],
      messages: [{ id: 'rm1', author: 'User', text: 'See attached', createdAt: 1, references }],
      memory: {
        coveredCount: 2,
        foldedCount: 2,
        decisions: ['[Qwen] Keep v1'],
        artifacts: ['spec "v1".md'],
        notes: 'compact only',
        updatedAtMs: 2
      },
      promptBudget: { preset: 'compact', maxChars: 4_000 },
      branchOrigin,
      updatedAtMs: 3
    }
    const withTitleOmitted: MobileSyncedRoom = {
      ...branchedRoom,
      id: 'room_branch_orphan',
      memory: undefined,
      promptBudget: undefined,
      branchOrigin: { parentRoomId: 'room_gone', parentMessageId: 'rm_9', branchedAt: 42 }
    }
    const snap = makeSnapshot({ rooms: [branchedRoom, withTitleOmitted] })
    // Sanity check that the fast path is actually taken (canonical key order).
    expect(Object.keys(branchedRoom)).toEqual([
      'id', 'title', 'mode', 'goal', 'isFinal', 'running', 'turnLimit', 'taskCounts',
      'members', 'tasks', 'messages', 'memory', 'promptBudget', 'branchOrigin', 'updatedAtMs'
    ])
    expect(encoder.encodeSnapshotEvent(snap, 11, ['room-create-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: snap, snapshotRevision: 11, capabilities: ['room-create-v1'] })
    )

    // Re-encoding the same room object reuses cached branchOrigin/message fragments identically.
    const streamed: MobileWorkspaceSnapshot = {
      ...snap,
      updatedAtMs: snap.updatedAtMs + 5,
      rooms: [{ ...branchedRoom, running: true, speaker: 'Qwen', turn: 1 }, withTitleOmitted]
    }
    expect(streamed.rooms?.[0]?.branchOrigin).toBe(branchOrigin)
    expect(streamed.rooms?.[0]?.messages).toBe(branchedRoom.messages)
    expect(encoder.encodeSnapshotEvent(streamed, 12)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: streamed, snapshotRevision: 12 })
    )

    // Clearing optional fields and replacing branchOrigin stay byte-identical.
    const cleared: MobileWorkspaceSnapshot = {
      ...streamed,
      updatedAtMs: streamed.updatedAtMs + 5,
      rooms: [
        {
          ...branchedRoom,
          branchOrigin: { ...branchOrigin, parentRoomTitle: 'Renamed "parent"' },
          messages: [{ id: 'rm1', author: 'User', text: 'See attached', createdAt: 1 }]
        },
        { ...withTitleOmitted, branchOrigin: undefined }
      ]
    }
    expect(encoder.encodeSnapshotEvent(cleared, 13)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: cleared, snapshotRevision: 13 })
    )

    // Non-canonical branchOrigin position falls back to JSON.stringify safely.
    const branchFirst = { branchOrigin, ...branchedRoom, id: 'room_branch_first' } as MobileSyncedRoom
    expect(Object.keys(branchFirst)[0]).toBe('branchOrigin')
    const oddSnap = makeSnapshot({ rooms: [branchFirst] })
    expect(encoder.encodeSnapshotEvent(oddSnap, 14)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: oddSnap, snapshotRevision: 14 })
    )
  })

  it('fast-path stays byte-identical to JSON.stringify with activeRuns present across all optional-key combinations', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const activeRuns = [
      {
        runId: 'bot:bot_"1"',
        kind: 'bot' as const,
        botId: 'bot_"1"',
        botName: 'Muse "Bot" 🤖\nline',
        platformId: 'meta-muse' as const,
        phase: 'streaming' as const,
        startedAt: 1_760_000_000_000,
        lastActivityAt: 1_760_000_000_500,
        stuck: false,
        lastSummary: 'Streaming reply'
      },
      {
        runId: 'room:room_1',
        kind: 'room' as const,
        botName: '协作 "发布"',
        platformId: 'qwen' as const,
        roomId: 'room_1',
        roomTitle: '协作 "发布"',
        phase: 'waiting_tool' as const,
        startedAt: 1_760_000_000_100,
        lastActivityAt: 1_760_000_000_200,
        stuck: true,
        lastSummary: 'Waiting on tool: read_file \\ 中文'
      },
      {
        runId: 'dispatch:delegated',
        kind: 'bot' as const,
        botId: 'agent_1',
        botName: 'Delegated',
        phase: 'connecting' as const,
        startedAt: 1_760_000_000_300,
        lastActivityAt: 1_760_000_000_300,
        stuck: false
      }
    ]
    const decisions = [
      {
        id: 'hermes:acc_1:req_1',
        source: 'hermes' as const,
        accountId: 'acc_1',
        platformId: 'hermes' as const,
        approvalId: 'req_1',
        title: 'Allow?',
        createdAt: 10,
        status: 'pending' as const,
        options: [{ id: 'allow_once', label: 'Allow once', style: 'primary' as const }]
      }
    ]

    // Non-enumerable `toJSON` trap: the slow path (`JSON.stringify({ type, snapshot })`) would invoke it and throw,
    // proving the canonical fast path actually handled every combination below.
    const assertFastPathByteIdentical = (
      snap: MobileWorkspaceSnapshot,
      revision?: number,
      caps?: readonly string[]
    ) => {
      const expected = JSON.stringify({
        type: 'snapshot',
        snapshot: snap,
        ...(revision !== undefined ? { snapshotRevision: revision } : {}),
        ...(caps && caps.length > 0 ? { capabilities: caps } : {})
      })
      Object.defineProperty(snap, 'toJSON', {
        enumerable: false,
        configurable: true,
        value: () => {
          throw new Error('slow path taken')
        }
      })
      expect(encoder.encodeSnapshotEvent(snap, revision, caps)).toBe(expected)
    }

    const base = makeSnapshot()
    for (const withRooms of [true, false]) {
      for (const withDecisions of [true, false]) {
        const snap: MobileWorkspaceSnapshot = {
          version: 1,
          updatedAtMs: base.updatedAtMs,
          hostName: base.hostName,
          selectedBotId: base.selectedBotId,
          groups: base.groups,
          bots: base.bots,
          accounts: base.accounts,
          messages: base.messages,
          approvals: base.approvals,
          ...(withRooms ? { rooms: base.rooms } : {}),
          ...(withDecisions ? { decisions } : {}),
          activeRuns
        }
        assertFastPathByteIdentical(snap, 7, ['room-create-v1'])
      }
    }

    // Empty list, reused reference across updates, and replaced list.
    const emptyRuns: MobileWorkspaceSnapshot = { ...base, decisions, activeRuns: [] }
    assertFastPathByteIdentical(emptyRuns)

    const first: MobileWorkspaceSnapshot = { ...base, decisions, activeRuns }
    assertFastPathByteIdentical(first, 8)
    const reused: MobileWorkspaceSnapshot = { ...first, updatedAtMs: first.updatedAtMs + 1 }
    expect(reused.activeRuns).toBe(first.activeRuns)
    assertFastPathByteIdentical(reused, 9)
    const replaced: MobileWorkspaceSnapshot = { ...reused, updatedAtMs: reused.updatedAtMs + 1, activeRuns: activeRuns.slice(0, 1) }
    assertFastPathByteIdentical(replaced, 10)

    // Stripped snapshot (no activeRuns key) after a live-runs snapshot on the same encoder.
    const stripped = stripLiveRunsFromMobileSnapshot(replaced)
    expect('activeRuns' in stripped).toBe(false)
    assertFastPathByteIdentical(stripped, 11)

    // Non-canonical optional key order (activeRuns before decisions) falls back safely.
    const misordered = { ...base, activeRuns, decisions } as MobileWorkspaceSnapshot
    expect(encoder.encodeSnapshotEvent(misordered, 12)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: misordered, snapshotRevision: 12 })
    )
  })
})
