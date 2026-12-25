import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerBotApprovalView, PeerSyncStateView } from '@shared/peerSync'
import { DecisionInbox } from '@/components/workspace/DecisionInbox'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePrefsStore } from '@/store/prefsStore'
import { createDecisionSourceRegistry, toMobileSyncedDecision, type DecisionItem } from './decisionsModel'
import {
  createPeerSyncDecisionSource,
  mapPeerBotApprovalToDecision,
  PEER_SYNC_DECISION_SOURCE_NAME,
  peerSyncDecisionSourceName
} from './peerSyncDecisionSource'

const originalLocale = usePrefsStore.getState().locale
const NOW = 1_800_000_060_000

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
  usePeerSyncState.setState({ state: null })
  vi.unstubAllGlobals()
})

function sampleApproval(overrides: Partial<PeerBotApprovalView> = {}): PeerBotApprovalView {
  return {
    approvalId: 'appr_1',
    nonce: 'nonce_1',
    roomId: 'peer_room_1',
    rosterEpoch: 3,
    certId: 'cert_1',
    displayName: 'Helper',
    body: 'Here is the drafted release summary.',
    expiresAt: NOW + 30_000,
    ...overrides
  }
}

function sampleState(approvals: PeerBotApprovalView[] = [sampleApproval()]): PeerSyncStateView {
  return {
    peerId: 'peer_self',
    running: true,
    disabledReason: null,
    port: 19480,
    hosts: ['192.168.1.2'],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [
      {
        peerId: 'peer_bob',
        label: 'Bob’s MacBook',
        status: 'paired',
        sas: null,
        remoteAccepted: true,
        connected: true,
        endpoints: [],
        caps: []
      }
    ],
    transcripts: {},
    rooms: [
      {
        roomId: 'peer_room_1',
        title: 'Ops',
        epoch: 3,
        joinedEpoch: 1,
        role: 'admin',
        muted: false,
        archived: false,
        left: false,
        adminRevoked: false,
        conflict: null,
        members: [
          { peerId: 'peer_self', role: 'admin', joinedEpoch: 1, label: 'Me', linked: true },
          { peerId: 'peer_bob', role: 'member', joinedEpoch: 2, label: 'Bob', linked: true }
        ],
        bots: []
      }
    ],
    roomTranscripts: {},
    localBots: [],
    pendingBots: [],
    botApprovals: approvals,
    relay: { enabled: false, url: null, status: 'off', error: null }
  }
}

describe('peerSyncDecisionSource', () => {
  it('maps outbound bot approvals into internal DecisionItems with Peer Sync sourceName and peer callerLabel', () => {
    usePrefsStore.setState({ locale: 'en' })
    const item = mapPeerBotApprovalToDecision(sampleApproval(), sampleState(), NOW, NOW - 2_000)
    expect(item).toMatchObject({
      id: 'peer-sync:appr_1',
      source: 'internal',
      sourceName: PEER_SYNC_DECISION_SOURCE_NAME,
      roomId: 'peer_room_1',
      accountId: '',
      approvalId: 'appr_1',
      callerLabel: 'Bob',
      title: 'Send Helper reply to Ops?',
      detail: 'Here is the drafted release summary.',
      createdAt: NOW - 2_000,
      expiresAt: NOW + 30_000,
      status: 'pending'
    })
    expect(item.options.map((o) => o.id)).toEqual(['approve', 'deny'])
    expect(peerSyncDecisionSourceName(item)).toContain('Bob')

    const wire = toMobileSyncedDecision(item)
    expect(wire).toMatchObject({
      id: 'peer-sync:appr_1',
      source: 'internal',
      sourceName: 'Peer Sync',
      callerLabel: 'Bob',
      roomId: 'peer_room_1',
      detail: 'Here is the drafted release summary.'
    })

    const html = renderToStaticMarkup(
      createElement(DecisionInbox, {
        items: [item],
        onDecide: async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'approve' }),
        sourceName: peerSyncDecisionSourceName,
        now: NOW
      })
    )
    expect(html).toContain('Bob')
    expect(html).toContain('Helper')
    expect(html).toContain('data-decision-option="approve"')
    expect(html).toContain('data-decision-option="deny"')
  })

  it('falls back to the paired peer label when the room member has no label, and marks expired approvals', () => {
    usePrefsStore.setState({ locale: 'en' })
    const state = sampleState([sampleApproval({ expiresAt: NOW - 1 })])
    const rooms = state.rooms.map((room) => ({
      ...room,
      members: room.members.map((m) => (m.peerId === 'peer_bob' ? { ...m, label: null } : m))
    }))
    const item = mapPeerBotApprovalToDecision(state.botApprovals[0]!, { ...state, rooms }, NOW)
    expect(item.callerLabel).toBe('Bob’s MacBook')
    expect(item.status).toBe('expired')
  })

  it('lists from the peerSync bridge and resolves approve & deny with the signed approval fields', async () => {
    let approvals = [sampleApproval(), sampleApproval({ approvalId: 'appr_2', nonce: 'nonce_2', certId: 'cert_2' })]
    const getState = vi.fn(async () => sampleState(approvals))
    const approveBot = vi.fn(async () => ({ id: 'sent_1' }))
    const denyBot = vi.fn(async () => sampleState(approvals))
    vi.stubGlobal('window', { electron: { peerSync: { getState, approveBot, denyBot } } })

    const registry = createDecisionSourceRegistry([createPeerSyncDecisionSource()])
    const items = await registry.list()
    expect(items.map((i) => i.id)).toEqual(['peer-sync:appr_1', 'peer-sync:appr_2'])
    // First-seen timestamp stays stable across polls.
    const again = await registry.list()
    expect(again[0]!.createdAt).toBe(items[0]!.createdAt)

    const approved = await registry.decide(items[0] as DecisionItem, 'approve', NOW)
    expect(approved).toEqual({ ok: true, status: 'resolved', optionId: 'approve' })
    expect(approveBot).toHaveBeenCalledWith(
      'appr_1',
      'nonce_1',
      'peer_room_1',
      3,
      'cert_1',
      'Here is the drafted release summary.'
    )

    const denied = await registry.decide(items[1] as DecisionItem, 'deny', NOW)
    expect(denied).toEqual({ ok: true, status: 'resolved', optionId: 'deny' })
    expect(denyBot).toHaveBeenCalledWith('appr_2')

    approvals = []
    expect(await registry.list()).toEqual([])
  })

  it('classifies bridge errors and reports unavailable when peerSync is missing', async () => {
    const source = createPeerSyncDecisionSource()
    const registry = createDecisionSourceRegistry([source])
    const item = mapPeerBotApprovalToDecision(sampleApproval(), sampleState(), NOW)

    vi.stubGlobal('window', { electron: {} })
    expect(await registry.decide(item, 'approve', NOW)).toMatchObject({ ok: false, code: 'unavailable' })

    vi.stubGlobal('window', {
      electron: {
        peerSync: {
          getState: async () => sampleState([sampleApproval()]),
          approveBot: async () => { throw new Error('approval expired') },
          denyBot: async () => sampleState([])
        }
      }
    })
    expect(await registry.decide(item, 'approve', NOW)).toMatchObject({ ok: false, code: 'decision_expired' })

    vi.stubGlobal('window', {
      electron: {
        peerSync: {
          getState: async () => sampleState([]),
          approveBot: vi.fn(),
          denyBot: vi.fn()
        }
      }
    })
    expect(await registry.decide(item, 'approve', NOW)).toMatchObject({ ok: false, code: 'unknown_decision' })
  })
})
