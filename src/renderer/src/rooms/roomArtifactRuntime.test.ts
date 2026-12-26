import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatTaskArtifactsForPrompt, recordReplyArtifacts, resetRoomArtifactStoreForTests, roomArtifactStore } from './roomArtifactRuntime'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    length: 0
  } as unknown as Storage
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetRoomArtifactStoreForTests()
})

describe('room artifact runtime', () => {
  it('records links and the full reply, scoped to the task, and lists links untruncated in the prompt', () => {
    vi.stubGlobal('localStorage', memoryStorage())
    const longUrl = `https://github.com/kushagrakshatri/botark/pull/4/files/${'a'.repeat(120)}`
    recordReplyArtifacts({ roomId: 'r1', taskId: 't1', botId: 'bot_hark', botName: 'Hark', text: `Opened ${longUrl}\n[DECISION] ship it` })
    recordReplyArtifacts({ roomId: 'r1', taskId: 't2', botId: 'bot_dot', botName: 'Dot', text: 'Other task https://example.com/other' })
    const t1 = roomArtifactStore().listByTask('r1', 't1')
    expect(t1.map((a) => a.kind).sort()).toEqual(['pr', 'summary'])
    expect(t1.find((a) => a.kind === 'summary')?.content).toContain('Opened')
    const prompt = formatTaskArtifactsForPrompt('r1', 't1', true)
    expect(prompt).toContain(longUrl)
    expect(prompt).not.toContain('example.com/other')
  })

  it('is idempotent and survives a reload', () => {
    vi.stubGlobal('localStorage', memoryStorage())
    const reply = { roomId: 'r1', taskId: 't1', botId: 'bot_hark', botName: 'Hark', text: 'PR https://github.com/a/b/pull/9' }
    recordReplyArtifacts(reply)
    recordReplyArtifacts(reply)
    expect(roomArtifactStore().listByTask('r1', 't1')).toHaveLength(2)
    resetRoomArtifactStoreForTests()
    expect(roomArtifactStore().listByTask('r1', 't1')).toHaveLength(2)
    expect(formatTaskArtifactsForPrompt('r1', 't1', false)).toContain('pr: https://github.com/a/b/pull/9')
  })

  it('stays silent with no artifacts or no storage', () => {
    expect(formatTaskArtifactsForPrompt('r1', 'none', true)).toBe('')
    expect(formatTaskArtifactsForPrompt('r1', undefined, true)).toBe('')
    expect(() => recordReplyArtifacts({ roomId: 'r2', botId: 'b', botName: 'B', text: 'hi' })).not.toThrow()
  })
})
