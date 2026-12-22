import { describe, expect, it } from 'vitest'
import {
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  serverCapabilitiesForMobileClient,
  stripSecretInputFromDecisionList,
  stripSecretInputFromMobileSnapshot,
  stripSecretInputFromMobileSnapshotPatch,
  validateMobileDecisionDecideInput,
  type MobileSyncedDecision,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch
} from './mobileSync'

const CANARY = 'MobileSecretCanary!456'

function makeSecretDecision(overrides: Partial<MobileSyncedDecision> = {}): MobileSyncedDecision {
  return {
    id: 'ds-bot-secret:acc-1:req-1',
    source: 'ds-bot-secret',
    accountId: 'acc-1',
    platformId: 'ds-bot',
    approvalId: 'req-1',
    title: 'Chief needs NAS_PASSWORD',
    detail: 'Unlock NAS share',
    createdAt: 1000,
    status: 'pending',
    options: [
      { id: 'fill', label: 'Save', style: 'primary' },
      { id: 'cancel', label: 'Cancel', style: 'danger' }
    ],
    secretInput: {
      requestId: 'req-1',
      name: 'NAS_PASSWORD',
      kind: 'fill',
      delivery: 'vault',
      botName: 'Chief',
      purpose: 'Unlock NAS share',
      minLength: 4,
      allowsScope: true
    },
    ...overrides
  }
}

function makeSnapshot(decisions: MobileSyncedDecision[]): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 1000,
    hostName: 'PC',
    selectedBotId: null,
    groups: [],
    bots: [],
    accounts: {},
    messages: {},
    approvals: {},
    decisions
  }
}

describe('mobileSync secret-input-v1 capability & write-only decide validation', () => {
  it('echoes secret-input-v1 only to clients advertising it alongside decisions-v1', () => {
    expect(serverCapabilitiesForMobileClient({ supportsDecisions: true, supportsSecretInput: true })).toEqual([
      MOBILE_SYNC_DECISIONS_CAPABILITY,
      MOBILE_SYNC_SECRET_INPUT_CAPABILITY
    ])
    expect(serverCapabilitiesForMobileClient({ supportsDecisions: true, supportsSecretInput: false })).toEqual([
      MOBILE_SYNC_DECISIONS_CAPABILITY
    ])
    expect(serverCapabilitiesForMobileClient({ supportsDecisions: false, supportsSecretInput: true })).toBeUndefined()
  })

  it('strips secretInput metadata and fill option for legacy decisions-v1 clients while keeping cancel/allow safe', () => {
    const fill = makeSecretDecision()
    const allow = makeSecretDecision({
      id: 'ds-bot-secret:acc-1:req-2',
      approvalId: 'req-2',
      options: [
        { id: 'allow', label: 'Allow', style: 'primary' },
        { id: 'cancel', label: 'Cancel', style: 'danger' }
      ],
      secretInput: {
        requestId: 'req-2',
        name: 'SAVED_TOKEN',
        kind: 'allow',
        delivery: 'vault',
        botName: 'Chief',
        minLength: 4,
        allowsScope: false
      }
    })
    const hermes: MobileSyncedDecision = {
      id: 'hermes:acc-1:a1',
      source: 'hermes',
      accountId: 'acc-1',
      platformId: 'hermes',
      title: 'Allow bash?',
      createdAt: 1000,
      status: 'pending',
      options: [{ id: 'allow_once', label: 'Allow once', style: 'primary' }]
    }

    const stripped = stripSecretInputFromDecisionList([fill, allow, hermes])
    expect(stripped[0]!.secretInput).toBeUndefined()
    expect(stripped[0]!.options.map((o) => o.id)).toEqual(['cancel'])
    expect(stripped[0]!.detail).toContain('BotArk')
    expect(stripped[1]!.secretInput).toBeUndefined()
    expect(stripped[1]!.options.map((o) => o.id)).toEqual(['allow', 'cancel'])
    expect(stripped[2]).toBe(hermes)
  })

  it('strips secretInput from snapshots and patches without mutating the source', () => {
    const snapshot = makeSnapshot([makeSecretDecision()])
    const next = stripSecretInputFromMobileSnapshot(snapshot)
    expect(next.decisions?.[0]?.secretInput).toBeUndefined()
    expect(snapshot.decisions?.[0]?.secretInput).toBeDefined()

    const patch: MobileWorkspaceSnapshotPatch = {
      epoch: 'e1',
      baseRevision: 1,
      revision: 2,
      updatedAtMs: 2000,
      decisions: [makeSecretDecision()]
    }
    const strippedPatch = stripSecretInputFromMobileSnapshotPatch(patch)
    expect(strippedPatch.decisions?.[0]?.secretInput).toBeUndefined()
    expect(patch.decisions?.[0]?.secretInput).toBeDefined()
  })

  it('validates secretValue and secretScope on decide commands without echoing secret values in errors', () => {
    expect(
      validateMobileDecisionDecideInput({
        optionId: 'fill',
        secretValue: CANARY,
        secretScope: 'bot',
        clientRequestId: 'req_1'
      })
    ).toEqual({
      ok: true,
      optionId: 'fill',
      secretValue: CANARY,
      secretScope: 'bot',
      clientRequestId: 'req_1'
    })

    const short = validateMobileDecisionDecideInput({ optionId: 'fill', secretValue: 'abc' })
    expect(short.ok).toBe(false)
    expect(JSON.stringify(short)).not.toContain('abc')

    const nullByte = validateMobileDecisionDecideInput({ optionId: 'fill', secretValue: `${CANARY}\0x` })
    expect(nullByte.ok).toBe(false)
    expect(JSON.stringify(nullByte)).not.toContain(CANARY)

    const badScope = validateMobileDecisionDecideInput({ optionId: 'fill', secretValue: CANARY, secretScope: CANARY })
    expect(badScope.ok).toBe(false)
    expect(JSON.stringify(badScope)).not.toContain(CANARY)

    expect(validateMobileDecisionDecideInput({ optionId: 'cancel' })).toEqual({ ok: true, optionId: 'cancel' })
  })
})
