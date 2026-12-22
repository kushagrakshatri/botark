import { afterEach, describe, expect, it } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import {
  can,
  canPeerChangeTrust,
  describePeerActionError,
  isTrustPresetAclError,
  parseContacts,
  parseStatus,
  trustPresetLabel
} from './peersModel'

const ACL_BODY = '{"ok":false,"error":{"code":"forbidden","message":"matched route missing from endpoint ACL"}}'
const IPC_ACL_ERROR = `Error invoking remote method 'bothub:muse:rpc': MuseGatewayError: peers.update: HTTP 403 ${ACL_BODY}`
const MUSE_ENVELOPE_ACL_ERROR =
  'Error invoking remote method \'bothub:muse:rpc\': Error: Muse: {"code":"forbidden","message":"matched route missing from endpoint ACL"}'

describe('peersModel', () => {
  const originalLocale = usePrefsStore.getState().locale

  afterEach(() => {
    usePrefsStore.setState({ locale: originalLocale })
  })

  it('parses peers.status in snake_case, camelCase, and nested envelopes', () => {
    const snake = parseStatus({
      supported: true,
      availability: 'enabled',
      chat_pairing: true,
      allowed_operations: ['list_contacts', 'change_trust_preset'],
      trust_presets: ['restricted', { id: 'collaborator' }, { name: 'trusted' }]
    })
    expect(snake).toMatchObject({
      supported: true,
      availability: 'enabled',
      chatPairing: true,
      allowedOperations: ['list_contacts', 'change_trust_preset'],
      trustPresets: ['restricted', 'collaborator', 'trusted']
    })

    const camel = parseStatus({
      status: {
        supported: true,
        chatPairing: false,
        allowedOperations: ['list_contacts'],
        trustPresets: ['restricted', 'trusted']
      }
    })
    expect(camel).toMatchObject({
      supported: true,
      chatPairing: false,
      allowedOperations: ['list_contacts'],
      trustPresets: ['restricted', 'trusted']
    })

    const fallback = parseStatus({ result: { availability: 'enabled' } })
    expect(fallback.supported).toBe(true)
    expect(fallback.trustPresets).toEqual(['restricted', 'collaborator', 'trusted'])
    expect(parseStatus({ availability: 'disabled' }).supported).toBe(false)
  })

  it('parses contacts and honors per-contact allowed_operations before account-level status ops', () => {
    const contacts = parseContacts({
      peers: [
        { muse_id: 'muse_inherit', display_name: 'Inherit', trust_preset: 'restricted' },
        {
          museId: 'muse_override',
          displayName: 'Override',
          trustPreset: 'collaborator',
          allowed_operations: ['list_contacts']
        },
        {
          muse_id: 'muse_grant',
          display_name: 'Grant',
          allowedOperations: ['list_contacts', 'change_trust_preset']
        }
      ]
    })
    expect(contacts).toHaveLength(3)
    expect(contacts[0]!.allowedOperations).toBeUndefined()
    expect(canPeerChangeTrust(contacts[0]!, ['list_contacts'])).toBe(false)
    expect(canPeerChangeTrust(contacts[0]!, ['list_contacts', 'change_trust_preset'])).toBe(true)
    expect(canPeerChangeTrust(contacts[1]!, ['list_contacts', 'change_trust_preset'])).toBe(false)
    expect(canPeerChangeTrust(contacts[2]!, ['list_contacts'])).toBe(true)

    const withoutAccountOps = parseContacts([{ muse_id: 'muse_plain', trust_preset: 'trusted' }])
    expect(withoutAccountOps[0]?.allowedOperations).toBeUndefined()
    expect(canPeerChangeTrust(withoutAccountOps[0]!, [])).toBe(true)
  })

  it('never fails open on an explicit empty per-contact allowed_operations array', () => {
    const [explicitEmpty, explicitUndefined] = parseContacts([
      { muse_id: 'muse_empty', allowed_operations: [] },
      { muse_id: 'muse_undefined', allowed_operations: undefined }
    ])
    expect(explicitEmpty!.allowedOperations).toEqual([])
    expect(explicitUndefined!.allowedOperations).toBeUndefined()
    expect(canPeerChangeTrust(explicitEmpty!, ['list_contacts', 'change_trust_preset'])).toBe(false)
    expect(canPeerChangeTrust(explicitEmpty!, [])).toBe(false)
    expect(canPeerChangeTrust(explicitUndefined!, [])).toBe(true)
    expect(canPeerChangeTrust(explicitUndefined!, ['list_contacts'])).toBe(false)
    expect(canPeerChangeTrust(explicitUndefined!, ['list_contacts', 'change_trust_preset'])).toBe(true)
  })

  it('gates known operations without failing open when only change_trust_preset is present', () => {
    expect(can([], 'change_trust_preset')).toBe(true)
    expect(can(['future_unknown_operation'], 'change_trust_preset')).toBe(true)
    expect(can(['list_contacts'], 'change_trust_preset')).toBe(false)
    expect(can(['change_trust_preset'], 'list_contacts')).toBe(false)
    expect(can(['list_contacts', 'change_trust_preset'], 'change_trust_preset')).toBe(true)

    for (const known of [
      'list_contacts',
      'list_invitations',
      'list_issued_access',
      'list_requests',
      'create_invitation',
      'accept_invitation',
      'revoke_invitation',
      'read_safety_code',
      'confirm_safety_code',
      'disconnect',
      'share_peer_space'
    ]) {
      expect(can([known], 'change_trust_preset'), known).toBe(false)
      expect(can(['change_trust_preset'], known), known).toBe(false)
    }
  })

  it('maps Electron-wrapped 403 endpoint ACL errors to localized trust guidance without raw JSON or IPC prefixes', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const zh = describePeerActionError(new Error(IPC_ACL_ERROR))
    expect(zh).toBe('Muse 拒绝了修改信任级别请求（HTTP 403）：当前账号或客户端未获此接口权限，请前往 Muse 网页端调整或检查权限')
    expect(describePeerActionError(new Error(MUSE_ENVELOPE_ACL_ERROR), 'trust')).toBe(zh)

    usePrefsStore.setState({ locale: 'en' })
    const en = describePeerActionError(new Error(IPC_ACL_ERROR))
    expect(en).toBe(
      "Muse denied changing the trust level (HTTP 403): this account or client isn't permitted to use that endpoint. Adjust it in Muse web or check permissions."
    )
    expect(describePeerActionError(new Error(MUSE_ENVELOPE_ACL_ERROR), 'trust')).toBe(en)
    expect(en).not.toContain('Error invoking remote method')
    expect(en).not.toContain('endpoint ACL')
    expect(en).not.toContain('{')

    expect(isTrustPresetAclError(new Error(IPC_ACL_ERROR))).toBe(true)
    expect(isTrustPresetAclError(new Error(MUSE_ENVELOPE_ACL_ERROR))).toBe(true)
    expect(isTrustPresetAclError(new Error('peers.update: HTTP 500 internal error'))).toBe(false)
  })

  it('uses generic 403 permission guidance for non-trust Muse error envelopes without peers.update context', () => {
    usePrefsStore.setState({ locale: 'zh' })
    expect(describePeerActionError(new Error(MUSE_ENVELOPE_ACL_ERROR))).toBe(
      'Muse 拒绝了该可信网络操作（HTTP 403）：当前账号或客户端未获此接口权限，请前往 Muse 网页端检查权限'
    )

    usePrefsStore.setState({ locale: 'en' })
    const generic = describePeerActionError(new Error(MUSE_ENVELOPE_ACL_ERROR))
    expect(generic).toBe(
      "Muse denied this Trusted Network action (HTTP 403): this account or client isn't permitted to use that endpoint. Check permissions in Muse web."
    )
    expect(generic).not.toContain('trust level')
  })

  it('unwraps non-403 Muse JSON error messages and localizes 401 re-auth guidance', () => {
    const ipc401 =
      'Error invoking remote method \'bothub:muse:rpc\': MuseGatewayError: peers.invites.create: HTTP 401 {"ok":false,"error":{"code":"unauthorized","message":"session token expired"}}'
    const museEnvelope401 =
      'Error invoking remote method \'bothub:muse:rpc\': Error: Muse: {"code":"unauthenticated","message":"login required"}'
    const badInvite =
      'Error invoking remote method \'bothub:muse:rpc\': Error: Muse: {"code":"invalid_invite","message":"Invite fragment is invalid or expired"}'
    const http500 =
      'peers.update: HTTP 500 {"ok":false,"error":{"code":"internal","message":"daemon failed to persist relationship"}}'

    usePrefsStore.setState({ locale: 'zh' })
    expect(describePeerActionError(new Error(ipc401))).toBe('Muse 登录状态已失效（HTTP 401），请重新登录后重试')
    expect(describePeerActionError(new Error(museEnvelope401))).toBe('Muse 登录状态已失效，请重新登录后重试')

    usePrefsStore.setState({ locale: 'en' })
    expect(describePeerActionError(new Error(ipc401))).toBe('Muse session expired (HTTP 401). Sign in again and retry.')
    expect(describePeerActionError(new Error(museEnvelope401))).toBe('Muse session expired. Sign in again and retry.')
    expect(describePeerActionError(new Error(badInvite))).toBe('Invite fragment is invalid or expired')
    expect(describePeerActionError(new Error(http500))).toBe('daemon failed to persist relationship')
    expect(describePeerActionError(new Error('Muse: "Invite already revoked"'))).toBe('Invite already revoked')
  })

  it('strips the Electron IPC prefix before falling back to cleanSidebarError', () => {
    usePrefsStore.setState({ locale: 'en' })
    expect(
      describePeerActionError(new Error("Error invoking remote method 'bothub:muse:rpc': Error: Connection reset by peer"))
    ).toBe('Connection reset by peer')
  })

  it('localizes trust preset labels while keeping wire values untouched', () => {
    usePrefsStore.setState({ locale: 'zh' })
    expect(trustPresetLabel('restricted')).toBe('受限')
    expect(trustPresetLabel('collaborator')).toBe('协作者')
    expect(trustPresetLabel('trusted')).toBe('可信')
    expect(trustPresetLabel('custom')).toBe('custom')

    usePrefsStore.setState({ locale: 'en' })
    expect(trustPresetLabel('restricted')).toBe('Restricted')
    expect(trustPresetLabel('collaborator')).toBe('Collaborator')
    expect(trustPresetLabel('trusted')).toBe('Trusted')
  })
})
