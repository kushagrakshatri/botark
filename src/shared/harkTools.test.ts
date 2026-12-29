import { describe, expect, it } from 'vitest'
import { hasInFlightTools } from './teamEngine'
import {
  hasRunningHarkTools,
  isHarkToolRunning,
  isHarkToolWaitingForInput,
  mapHarkToolCalls
} from './harkTools'

describe('harkTools status classification', () => {
  it('classifies waiting_for_input and awaiting_input as waiting for input, not running', () => {
    for (const status of ['waiting_for_input', 'WAITING_FOR_INPUT', ' awaiting_input ', 'Awaiting_Input']) {
      expect(isHarkToolWaitingForInput(status)).toBe(true)
      expect(isHarkToolRunning(status)).toBe(false)
    }
    for (const status of ['running', 'pending', 'active', 'started', 'in_progress', 'queued']) {
      expect(isHarkToolWaitingForInput(status)).toBe(false)
      expect(isHarkToolRunning(status)).toBe(true)
    }
    expect(isHarkToolWaitingForInput('completed')).toBe(false)
    expect(isHarkToolRunning('completed')).toBe(false)
  })

  it('does not treat waiting_for_input tools as running or in-flight when mapped for TeamEngine', () => {
    const raw = [
      { dispatchId: 'd1', name: 'browser', status: 'waiting_for_input', url: 'https://example.com' },
      { dispatchId: 'd2', name: 'shell', status: 'awaiting_input' }
    ]
    expect(hasRunningHarkTools(raw)).toBe(false)

    const mapped = mapHarkToolCalls(raw)
    expect(mapped).toEqual([
      { id: 'd1', name: 'browser', status: 'completed', summary: 'https://example.com' },
      { id: 'd2', name: 'shell', status: 'completed', summary: undefined }
    ])
    expect(hasInFlightTools(mapped)).toBe(false)
    expect(hasInFlightTools(raw)).toBe(false)
  })
})
