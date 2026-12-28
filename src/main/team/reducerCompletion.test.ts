import { describe, expect, it } from 'vitest'
import type { TeamEvent, TeamRoomMessage } from '@shared/teamEngine'
import { createInitialTeamRoomState, reduceTeamEvent } from './reducer'

const preview: TeamRoomMessage = {
  id: 'bubble', author: 'Grok', authorBotId: 'grok', text: 'Interim', createdAt: 10,
  attemptId: 'attempt', epoch: 1, lifecycle: 'interim'
}

const event: Extract<TeamEvent, { type: 'PeerCompleted' }> = {
  eventId: 'done_event', roomId: 'room', seq: 2, at: 20, type: 'PeerCompleted',
  taskId: 'task', epoch: 1, attemptId: 'attempt', botId: 'grok', botName: 'Grok',
  messageId: 'bubble', text: 'Full response', lifecycle: 'completed', hasUsableOutput: true,
  artifacts: [], media: [{ kind: 'file', path: 'attachment' }]
}
function stateWith(...messages: TeamRoomMessage[]) {
  return { ...createInitialTeamRoomState('room'), epoch: 1, messages }
}
describe('PeerCompleted reducer', () => {
  it('upgrades the same attempt/provider bubble in place rather than ignoring authoritative final output', () => {
    const earlier = { ...preview, id: 'earlier' }
    const state = reduceTeamEvent(stateWith(earlier, preview), event)
    expect(state.messages).toEqual([earlier, expect.objectContaining({
      id: 'bubble', text: 'Full response', lifecycle: 'completed', createdAt: 10, media: event.media
    })])
  })

  it('does not replace an unrelated message sharing the same provider ID', () => {
    const foreign = { ...preview, attemptId: 'other', text: 'Other attempt' }
    const state = reduceTeamEvent(stateWith(foreign), event)
    expect(state.messages).toEqual([foreign])
  })

  it('does not replace prior completed text on a duplicate completion', () => {
    const first = reduceTeamEvent(stateWith(preview), event)
    expect(reduceTeamEvent(first, { ...event, seq: 3, text: 'Incorrect duplicate' }).messages).toEqual(first.messages)
  })
})
