import { describe, expect, it } from 'vitest'
import type { TeamMemberInfo } from '@shared/teamEngine'
import { LiveMemberAvailability } from './memberAvailability'

/**
 * Live Dec 28 16:44 (scratch room seq 883-887, grok_busyqueue_r80): the user message's roster sync
 * captured Grok with available:false because Grok was busy in a solo chat. The queued dispatch
 * flushed once main saw Grok free, but the stale roster snapshot still said unavailable while the
 * renderer's live availability push no longer listed Grok -> ask_user "offline or unavailable".
 * The live push supersedes the roster snapshot.
 */
const GROK: TeamMemberInfo = { botId: 'grok', accountId: 'acc_grok', agentId: 'ag1', platform: 'grok', name: 'Grok Bot' }

describe('LiveMemberAvailability', () => {
  it('uses the roster snapshot until the renderer has pushed live availability', () => {
    const a = new LiveMemberAvailability()
    expect(a.isUnavailable({ ...GROK, available: false })).toBe(true)
    expect(a.isUnavailable({ ...GROK, available: true })).toBe(false)
  })

  it('a live push that no longer lists the member overrides a stale available:false snapshot (r80)', () => {
    const a = new LiveMemberAvailability()
    a.update(['acc_grok'])
    expect(a.isUnavailable({ ...GROK, available: false })).toBe(true)
    a.update(['acc_other'])
    expect(a.isUnavailable({ ...GROK, available: false })).toBe(false)
  })

  it('matches live keys by bot id, account id or account::agent', () => {
    const a = new LiveMemberAvailability()
    a.update(['acc_grok::ag1'])
    expect(a.isUnavailable(GROK)).toBe(true)
    a.update(['grok'])
    expect(a.isUnavailable(GROK)).toBe(true)
    a.update(['  ', 7 as unknown as string])
    expect(a.isUnavailable(GROK)).toBe(false)
  })

  it('clear (renderer gone) falls back to the roster snapshot', () => {
    const a = new LiveMemberAvailability()
    a.update([])
    expect(a.isUnavailable({ ...GROK, available: false })).toBe(false)
    a.clear()
    expect(a.isUnavailable({ ...GROK, available: false })).toBe(true)
  })
})
