import { describe, expect, it } from 'vitest'
import type { CollabRoom, RoomBoard, RoomMember } from './model'
import {
  RoomArtifactStore,
  computeArtifactContentHash,
  flagUnsupportedVerifiedClaim,
  hasMinimumProof,
  sha256Hex,
  validateVerificationProof,
  type RoomArtifactInput,
  type VerificationProof
} from './roomArtifacts'
import {
  buildContextPacket,
  buildContextPacketFromRoom,
  formatContextPacketForPrompt
} from './roomContextPacket'

const ROOM = 'room_slice2'
const OTHER_ROOM = 'room_other'

function proof(overrides: Partial<VerificationProof> = {}): VerificationProof {
  return {
    commitSha: 'f733e6b240ec3f234d06de088e44a0c36669615d',
    branch: 'cursor/slice2-artifact-context-store-4f2b',
    prUrl: 'https://github.com/kushagrakshatri/botark/pull/12',
    testResult: { passed: 379, failed: 0, total: 379, command: 'npx vitest run' },
    verifiedByBotId: 'bot_grok',
    verifiedAt: 1_700_000_000_000,
    ...overrides
  }
}

function artifact(overrides: Partial<RoomArtifactInput> = {}): RoomArtifactInput {
  return {
    id: 'art_1',
    roomId: ROOM,
    taskId: 'task_1',
    itemId: 'item_1',
    attemptId: 'attempt_1',
    kind: 'patch',
    title: 'Slice 2 store',
    createdByBotId: 'bot_grok',
    createdAt: 100,
    content: 'export const ready = true\n',
    uri: 'https://github.com/kushagrakshatri/botark/commit/f733e6b',
    ...overrides
  }
}

describe('sha256Hex', () => {
  it('matches NIST vectors used for content hashes', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('VerificationProof validation', () => {
  it('accepts a proof with commit, PR, and test counts', () => {
    expect(hasMinimumProof(proof())).toBe(true)
    expect(validateVerificationProof(proof())).toEqual({ ok: true, reasons: [] })
  })

  it('flags unsupported verified claims that lack structured evidence', () => {
    expect(validateVerificationProof(undefined).ok).toBe(false)
    expect(validateVerificationProof({ verifiedByBotId: 'bot_grok', verifiedAt: 1 }).reasons).toContain('missing-evidence')
    expect(flagUnsupportedVerifiedClaim({ verified: true, proof: { notes: 'trust me' } }).reasons[0]).toBe(
      'unsupported-verified-claim'
    )
    expect(flagUnsupportedVerifiedClaim({ verified: false }).ok).toBe(true)
  })

  it('rejects malformed SHAs, PR URLs, and inconsistent test counts', () => {
    expect(validateVerificationProof(proof({ commitSha: 'not-a-sha' })).reasons).toContain('invalid-commitSha')
    expect(validateVerificationProof(proof({ prUrl: 'javascript:alert(1)' })).reasons).toContain('invalid-prUrl')
    expect(
      validateVerificationProof(
        proof({ testResult: { passed: 10, failed: 5, total: 12, command: 'npm test' } })
      ).reasons
    ).toContain('testResult-counts-exceed-total')
  })

  it('accepts a runtime check with pid or timestamp as minimum evidence', () => {
    expect(
      hasMinimumProof({
        verifiedByBotId: 'bot_dot',
        verifiedAt: 2,
        runtimeCheck: { pid: 4242, timestamp: 99 }
      })
    ).toBe(true)
  })
})

describe('RoomArtifactStore CRUD and correlation', () => {
  it('puts, gets, lists, and removes artifacts', () => {
    const store = new RoomArtifactStore({ now: () => 100 })
    const stored = store.put(artifact())
    expect(stored.id).toBe('art_1')
    expect(stored.contentHash).toBe(
      computeArtifactContentHash({
        kind: 'patch',
        content: stored.content,
        uri: stored.uri
      })
    )
    expect(stored.byteLength).toBeGreaterThan(0)
    expect(store.get('art_1')?.title).toBe('Slice 2 store')
    expect(store.listByRoom(ROOM)).toHaveLength(1)
    expect(store.remove('art_1')).toBe(true)
    expect(store.get('art_1')).toBeUndefined()
    expect(store.remove('missing')).toBe(false)
  })

  it('filters by roomId, taskId, itemId, and kind', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    store.put(artifact({ id: 'a', kind: 'patch', taskId: 'task_1', itemId: 'item_1' }))
    store.put(artifact({ id: 'b', kind: 'pr', taskId: 'task_1', itemId: 'item_2', content: 'pr body', uri: 'https://example.com/pr/2' }))
    store.put(artifact({ id: 'c', kind: 'pr', roomId: OTHER_ROOM, taskId: 'task_9', itemId: 'item_9', content: 'other room' }))
    store.put(artifact({ id: 'd', kind: 'test_result', taskId: 'task_2', itemId: 'item_1', content: '379 passed' }))

    expect(store.listByRoom(ROOM).map((item) => item.id)).toEqual(['a', 'b', 'd'])
    expect(store.listByTask(ROOM, 'task_1').map((item) => item.id)).toEqual(['a', 'b'])
    expect(store.listByItem(ROOM, 'item_1').map((item) => item.id)).toEqual(['a', 'd'])
    expect(store.listByKind(ROOM, 'pr').map((item) => item.id)).toEqual(['b'])
    expect(store.listByRoom(OTHER_ROOM).map((item) => item.id)).toEqual(['c'])
  })
})

describe('RoomArtifactStore idempotent writes', () => {
  it('returns the existing artifact for the same id or the same scoped content hash', () => {
    const store = new RoomArtifactStore({ now: () => 50 })
    const first = store.put(artifact({ id: 'same' }))
    const again = store.put(artifact({ id: 'same' }))
    expect(again).toEqual(first)

    const hashed = store.upsert(artifact({ id: 'other-id', title: 'Different title, same bytes' }))
    expect(hashed.id).toBe('same')
    expect(store.listByRoom(ROOM)).toHaveLength(1)
  })

  it('keeps identical content as distinct records when task/item/attempt provenance differs', () => {
    const store = new RoomArtifactStore({ now: () => 50 })
    const shared = { content: 'same patch bytes', uri: undefined as string | undefined }
    const first = store.put(artifact({ id: 'task-a', taskId: 'task_a', itemId: 'item_a', attemptId: 'att_1', ...shared }))
    const otherTask = store.put(artifact({ id: 'task-b', taskId: 'task_b', itemId: 'item_a', attemptId: 'att_1', ...shared }))
    const otherAttempt = store.upsert(
      artifact({ id: 'att-2', taskId: 'task_a', itemId: 'item_a', attemptId: 'att_2', ...shared })
    )

    expect(first.contentHash).toBe(otherTask.contentHash)
    expect(otherTask.id).toBe('task-b')
    expect(otherAttempt.id).toBe('att-2')
    expect(store.listByRoom(ROOM).map((item) => item.id).sort()).toEqual(['att-2', 'task-a', 'task-b'])
    expect(store.listByTask(ROOM, 'task_a').map((item) => item.id).sort()).toEqual(['att-2', 'task-a'])
    expect(store.get('task-b')?.taskId).toBe('task_b')
    expect(store.get('att-2')?.attemptId).toBe('att_2')
  })

  it('rejects put() when the same id is reused with different content, and upsert replaces it', () => {
    const store = new RoomArtifactStore({ now: () => 50 })
    store.put(artifact({ id: 'mut' }))
    expect(() => store.put(artifact({ id: 'mut', content: 'changed' }))).toThrow(/use upsert/)
    const updated = store.upsert(artifact({ id: 'mut', content: 'changed', title: 'Updated patch' }))
    expect(updated.content).toBe('changed')
    expect(updated.title).toBe('Updated patch')
    expect(store.listByRoom(ROOM)).toHaveLength(1)
  })
})

describe('RoomArtifactStore supersede chains', () => {
  it('keeps history and hides superseded artifacts from default lists', () => {
    const store = new RoomArtifactStore({ now: () => 10 })
    store.put(artifact({ id: 'v1', content: 'version 1', createdAt: 1 }))
    const v2 = store.supersede('v1', artifact({ id: 'v2', content: 'version 2', createdAt: 2, title: 'v2' }))
    const v3 = store.supersede('v2', artifact({ id: 'v3', content: 'version 3', createdAt: 3, title: 'v3' }))

    expect(v2.supersedesId).toBe('v1')
    expect(v3.supersedesId).toBe('v2')
    expect(store.get('v1')?.supersededById).toBe('v2')
    expect(store.listByRoom(ROOM).map((item) => item.id)).toEqual(['v3'])
    expect(store.listByRoom(ROOM, { includeSuperseded: true }).map((item) => item.id)).toEqual(['v1', 'v2', 'v3'])
    expect(store.listSupersedeChain('v2').map((item) => item.id)).toEqual(['v1', 'v2', 'v3'])
    expect(() => store.supersede('v1', artifact({ id: 'v4', content: 'nope' }))).toThrow(/already superseded/)
  })

  it('relinks predecessor and successor when an intermediate version is removed', () => {
    const store = new RoomArtifactStore({ now: () => 10 })
    store.put(artifact({ id: 'v1', content: 'version 1', createdAt: 1 }))
    store.supersede('v1', artifact({ id: 'v2', content: 'version 2', createdAt: 2, title: 'v2' }))
    store.supersede('v2', artifact({ id: 'v3', content: 'version 3', createdAt: 3, title: 'v3' }))
    expect(store.remove('v2')).toBe(true)
    expect(store.get('v1')?.supersededById).toBe('v3')
    expect(store.get('v3')?.supersedesId).toBe('v1')
    expect(store.listByRoom(ROOM).map((item) => item.id)).toEqual(['v3'])
    expect(store.listSupersedeChain('v3').map((item) => item.id)).toEqual(['v1', 'v3'])
  })

  it('round-trips a same-content supersede chain through snapshot hydration', () => {
    const store = new RoomArtifactStore({ now: () => 10 })
    store.put(artifact({ id: 'v1', content: 'same body', createdAt: 1, uri: undefined }))
    store.supersede('v1', artifact({ id: 'v2', content: 'same body', createdAt: 2, title: 'v2', uri: undefined }))
    const restored = RoomArtifactStore.fromSnapshot(store.serialize())
    expect(restored.get('v1')?.supersededById).toBe('v2')
    expect(restored.get('v2')?.supersedesId).toBe('v1')
    expect(restored.listByRoom(ROOM).map((item) => item.id)).toEqual(['v2'])
  })
})

describe('RoomArtifactStore pruning', () => {
  it('evicts unprotected artifacts first and preserves pinned, decision, and proof records', () => {
    const store = new RoomArtifactStore({ now: () => 1, maxArtifactsPerRoom: 3 })
    store.put(artifact({ id: 'sum', kind: 'summary', content: 'chat summary', createdAt: 1 }))
    store.put(artifact({ id: 'file', kind: 'file', content: 'notes', createdAt: 2, uri: undefined }))
    store.put(artifact({ id: 'pin', kind: 'summary', content: 'keep me', createdAt: 3, pinned: true, uri: undefined }))
    store.put(artifact({ id: 'dec', kind: 'decision', content: 'Ship slice 2 independently', createdAt: 4, uri: undefined }))
    store.put(
      artifact({
        id: 'proof',
        kind: 'test_result',
        content: '379/379',
        createdAt: 5,
        uri: undefined,
        proof: proof()
      })
    )

    const result = store.prune(ROOM, { maxArtifacts: 3 })
    const kept = store.listByRoom(ROOM, { includeSuperseded: true }).map((item) => item.id)
    expect(result.kept).toBe(3)
    expect(kept).toEqual(['pin', 'dec', 'proof'])
    expect(store.get('sum')).toBeUndefined()
    expect(store.get('file')).toBeUndefined()
  })

  it('drops superseded unprotected artifacts before current heads', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    store.put(artifact({ id: 'old', kind: 'summary', content: 'old summary', createdAt: 1, uri: undefined }))
    store.supersede('old', artifact({ id: 'new', kind: 'summary', content: 'new summary', createdAt: 2, uri: undefined }))
    store.put(artifact({ id: 'pin', kind: 'file', content: 'pinned file', createdAt: 3, pinned: true, uri: undefined }))
    store.prune(ROOM, { maxArtifacts: 2 })
    expect(store.get('old')).toBeUndefined()
    expect(store.get('new')?.id).toBe('new')
    expect(store.get('pin')?.pinned).toBe(true)
  })

  it('never auto-prunes pinned or verification-proof artifacts even when over the soft cap', () => {
    const store = new RoomArtifactStore({ now: () => 1, maxArtifactsPerRoom: 1 })
    store.put(artifact({ id: 'scratch', kind: 'summary', content: 'drop me', createdAt: 1, uri: undefined }))
    store.put(artifact({ id: 'pin', kind: 'file', content: 'pinned evidence', createdAt: 2, pinned: true, uri: undefined }))
    store.put(
      artifact({
        id: 'proof',
        kind: 'receipt',
        content: 'verified receipt',
        createdAt: 3,
        uri: undefined,
        proof: proof()
      })
    )
    store.put(
      artifact({
        id: 'pin-proof',
        kind: 'test_result',
        content: 'pinned proof',
        createdAt: 4,
        pinned: true,
        uri: undefined,
        proof: proof({ verifiedAt: 2 })
      })
    )

    const result = store.prune(ROOM, { maxArtifacts: 1, maxBytes: 1 })
    expect(store.get('scratch')).toBeUndefined()
    expect(store.get('pin')?.pinned).toBe(true)
    expect(store.get('proof')?.proof?.commitSha).toBe(proof().commitSha)
    expect(store.get('pin-proof')?.pinned).toBe(true)
    expect(result.kept).toBe(3)
    expect(result.removedIds).toEqual(['scratch'])
  })
})

describe('RoomArtifactStore snapshots', () => {
  it('round-trips serialize/hydrate with deterministic JSON', () => {
    const store = new RoomArtifactStore({ now: () => 7 })
    store.put(artifact({ id: 'b', createdAt: 2, content: 'second' }))
    store.put(artifact({ id: 'a', createdAt: 1, content: 'first', uri: undefined }))
    const json = store.serialize()
    expect(json).toBe(store.serialize())
    expect(JSON.parse(json).artifacts.map((item: { id: string }) => item.id)).toEqual(['a', 'b'])

    const restored = RoomArtifactStore.fromSnapshot(json)
    expect(restored.serialize()).toBe(json)
    expect(restored.get('a')?.content).toBe('first')

    const viaHydrate = new RoomArtifactStore()
    viaHydrate.hydrate(store.toSnapshot())
    expect(viaHydrate.listByRoom(ROOM)).toHaveLength(2)
  })

  it('resists malformed and legacy snapshots without throwing', () => {
    const store = new RoomArtifactStore()
    store.fromSnapshot('not-json{')
    expect(store.listByRoom(ROOM)).toEqual([])

    store.fromSnapshot({
      artifacts: [
        null,
        { id: 'bad' },
        artifact({ id: 'legacy', content: 'legacy body', uri: undefined }),
        { ...artifact({ id: 'legacy', content: 'duplicate id' }), extra: true },
        artifact({ id: 'weird', kind: 'not-a-kind' as RoomArtifactInput['kind'], content: 'coerced', uri: undefined })
      ]
    })
    expect(store.get('legacy')?.content).toBe('legacy body')
    expect(store.get('weird')?.kind).toBe('other')
    expect(store.listByRoom(ROOM).map((item) => item.id).sort()).toEqual(['legacy', 'weird'])

    const legacyArray = RoomArtifactStore.hydrate([artifact({ id: 'arr', content: 'from array', uri: undefined })])
    expect(legacyArray.get('arr')?.title).toBe('Slice 2 store')
  })
})

describe('ContextPacket budget and priority', () => {
  const members: RoomMember[] = [
    { botId: 'bot_grok', accountId: 'acc', platform: 'grok', name: 'Grok Bot', cursor: 0 }
  ]

  function roomWithBoard(): CollabRoom {
    const board: RoomBoard = {
      taskId: 'task_1',
      brief: 'Implement shared artifacts and context packets for collaboration rooms.',
      leadBotId: 'bot_grok',
      phase: 'executing',
      wave: 2,
      items: [
        {
          id: 'item_1',
          ownerBotId: 'bot_grok',
          ownerName: 'Grok Bot',
          summary: 'Ship RoomArtifactStore',
          status: 'running',
          artifactUrl: 'https://github.com/kushagrakshatri/botark/pull/12',
          updatedAt: 1,
          taskId: 'task_1'
        }
      ],
      decisions: ['Keep roomStore.ts untouched during Slice 2'],
      openQuestions: ['When should roomStore wire the snapshot?'],
      updatedAt: 1
    }
    return {
      id: ROOM,
      title: 'Slice 2',
      members,
      messages: [],
      mode: 'team',
      limit: 12,
      brief: 'Implement shared artifacts and context packets for collaboration rooms.',
      board
    }
  }

  it('prioritizes goal, decisions, proof, and manifest identifiers over excerpts', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    store.put(
      artifact({
        id: 'pr',
        kind: 'pr',
        title: 'Slice 2 PR',
        content: 'Long pull request description that should become an excerpt only after identifiers are kept. '.repeat(8),
        uri: 'https://github.com/kushagrakshatri/botark/pull/12',
        proof: proof()
      })
    )
    store.put(
      artifact({
        id: 'tests',
        kind: 'test_result',
        title: 'Vitest',
        content: 'verbose test log '.repeat(40),
        uri: undefined,
        payload: { passed: 379, failed: 0, total: 379, command: 'npx vitest run' }
      })
    )

    const packet = buildContextPacketFromRoom(roomWithBoard(), store, { maxChars: 1_200 })
    const prompt = formatContextPacketForPrompt(packet)
    expect(prompt.length).toBeLessThanOrEqual(1_200)
    expect(prompt).toContain('Implement shared artifacts and context packets')
    expect(prompt).toContain('Keep roomStore.ts untouched during Slice 2')
    expect(prompt).toContain('When should roomStore wire the snapshot?')
    expect(prompt).toContain('https://github.com/kushagrakshatri/botark/pull/12')
    expect(prompt).toContain('f733e6b240ec3f234d06de088e44a0c36669615d')
    expect(prompt).toContain('379/379')
    expect(prompt).toContain('npx vitest run')
    expect(packet.artifacts.every((entry) => Boolean(entry.contentHash))).toBe(true)
  })

  it('never silently drops PR URLs, commit SHAs, test counts, or artifact URIs when they fit the budget', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    const uri = 'https://example.com/artifacts/full-patch.diff'
    store.put(
      artifact({
        id: 'patch',
        kind: 'patch',
        title: 'Full patch',
        content: 'diff --git a/file b/file\n'.repeat(80),
        uri,
        proof: proof()
      })
    )
    const packet = buildContextPacket({
      roomId: ROOM,
      goal: 'Ship the artifact store',
      decisions: ['Preserve proof artifacts'],
      openQuestions: ['Is the snapshot wired?'],
      artifacts: store.listByRoom(ROOM),
      maxChars: 900
    })
    const prompt = formatContextPacketForPrompt(packet, { maxChars: 900 })
    expect(prompt.length).toBeLessThanOrEqual(900)
    expect(prompt).toContain(uri)
    expect(prompt).toContain('https://github.com/kushagrakshatri/botark/pull/12')
    expect(prompt).toContain('f733e6b240ec3f234d06de088e44a0c36669615d')
    expect(prompt).toContain('379/379')
    expect(prompt).toContain('Ship the artifact store')
    expect(packet.excerpts.join('').length).toBeLessThan(80 * 'diff --git a/file b/file\n'.length)
  })

  it('never returns a formatted packet longer than a tight or exact character budget', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    store.put(
      artifact({
        id: 'patch',
        kind: 'patch',
        title: 'Full patch',
        content: 'diff --git a/file b/file\n'.repeat(40),
        uri: 'https://example.com/artifacts/full-patch.diff',
        proof: proof()
      })
    )
    const packet = buildContextPacket({
      roomId: ROOM,
      goal: 'Ship the artifact store with a very long human brief that cannot fit in a tiny prompt budget.',
      decisions: ['Preserve proof artifacts', 'Keep identifiers when they fit'],
      openQuestions: ['Is the snapshot wired?'],
      artifacts: store.listByRoom(ROOM),
      maxChars: 4_000
    })

    for (const budget of [0, 1, 8, 16, 32, 64, 120, 280]) {
      const prompt = formatContextPacketForPrompt(packet, { maxChars: budget })
      expect(prompt.length).toBeLessThanOrEqual(budget)
    }

    const exact = formatContextPacketForPrompt(packet, { maxChars: 280 })
    expect(exact.length).toBeLessThanOrEqual(280)
    expect(exact.startsWith('Context packet:') || exact.length < 'Context packet:'.length).toBe(true)
    if (exact.length >= 'Context packet:\nHuman brief / goal: Ship'.length) {
      expect(exact).toContain('Ship the artifact store')
    }
  })

  it('formats a plain-assistant prompt without protocol jargon requirements', () => {
    const packet = buildContextPacket({
      roomId: ROOM,
      goal: 'Answer from evidence',
      decisions: ['Use stored artifacts'],
      artifacts: []
    })
    const plain = formatContextPacketForPrompt(packet, { plainAssistant: true })
    expect(plain.startsWith('Shared work context:')).toBe(true)
    expect(plain).toContain('Goal: Answer from evidence')
    expect(plain).toContain('Use stored artifacts')
  })

  it('selects artifacts for the requested task/item and ignores other tasks in the same room', () => {
    const store = new RoomArtifactStore({ now: () => 1 })
    store.put(artifact({ id: 'task1-patch', taskId: 'task_1', itemId: 'item_1', content: 'task one patch', uri: 'https://example.com/task-1.diff' }))
    store.put(artifact({ id: 'task2-patch', taskId: 'task_2', itemId: 'item_9', content: 'task two patch', uri: 'https://example.com/task-2.diff' }))
    store.put(
      artifact({
        id: 'room-decision',
        kind: 'decision',
        title: 'Room decision',
        taskId: undefined,
        itemId: undefined,
        attemptId: undefined,
        content: 'Keep slices isolated',
        pinned: true,
        uri: undefined
      })
    )
    store.put(
      artifact({
        id: 'explicit',
        taskId: 'task_2',
        itemId: 'item_9',
        content: 'explicitly referenced',
        uri: 'https://example.com/explicit.diff'
      })
    )

    const scoped = buildContextPacket({
      roomId: ROOM,
      taskId: 'task_1',
      artifactIds: ['explicit'],
      goal: 'Finish task one',
      store
    })
    expect(scoped.artifacts.map((entry) => entry.id).sort()).toEqual(['explicit', 'room-decision', 'task1-patch'])
    const prompt = formatContextPacketForPrompt(scoped)
    expect(prompt).toContain('https://example.com/task-1.diff')
    expect(prompt).toContain('https://example.com/explicit.diff')
    expect(prompt).toContain('Keep slices isolated')
    expect(prompt).not.toContain('https://example.com/task-2.diff')
    expect(prompt).not.toContain('task two patch')

    const itemScoped = buildContextPacket({
      roomId: ROOM,
      taskId: 'task_1',
      itemId: 'item_1',
      goal: 'Finish item one',
      store
    })
    expect(itemScoped.artifacts.map((entry) => entry.id).sort()).toEqual(['room-decision', 'task1-patch'])

    const unscoped = buildContextPacket({
      roomId: ROOM,
      goal: 'No task selected',
      store
    })
    expect(unscoped.artifacts.map((entry) => entry.id)).toEqual(['room-decision'])
  })
})
