import { describe, expect, it } from 'vitest'
import { PeerSyncIdentity } from '../../../main/peersync/identity'
import { createInvite } from '../../../main/peersync/invite'
import { findPeerInvite, findPeerInviteAsync, formatInviteCountdown, inviterPeerId, inviteSecondsLeft } from './peerInvite'

const NOW = 1_800_000_000_000
const invite = (exp: string | number) => `botark://peer-invite?v=1&pk=a&spk=b&nonce=c&iat=1&exp=${exp}`

describe('findPeerInvite', () => {
  it('accepts one unexpired invite and trims surrounding whitespace', () => {
    const token = invite(NOW + 1)
    expect(findPeerInvite(`\n ${token} \n`, NOW)).toBe(token)
  })

  it('ignores an expired invite and this desktop\'s own invite', () => {
    const token = invite(NOW + 1000)
    expect(findPeerInvite(invite(NOW), NOW)).toBeNull()
    expect(findPeerInvite(token, NOW, token)).toBeNull()
  })

  it('ignores anything that is not exactly one invite', () => {
    const token = invite(NOW + 1000)
    for (const text of [
      '',
      'hello',
      `see ${token}`,
      `${token} ${token}`,
      token.replace('peer-invite', 'pair'),
      token.replace('botark:', 'https:'),
      invite('soon'),
      `${token}&exp=${NOW + 2000}`,
      `${token}&label=${'x'.repeat(2048)}`
    ]) {
      expect(findPeerInvite(text, NOW), text.slice(0, 60)).toBeNull()
    }
  })
})

describe('self-invite suppression by peerId', () => {
  function withPeer<T>(run: (issue: (nonceByte: number, iat: number, exp: number) => { peerId: string; token: string }) => T): T {
    const id = PeerSyncIdentity.generate({ createdAt: NOW - 120_000 })
    try {
      return run((nonceByte, iat, exp) => {
        const { token } = createInvite({
          staticPublicKey: id.publicKey(),
          signingPublicKey: id.signingPublicKey(),
          nonce: new Uint8Array(32).fill(nonceByte),
          label: 'Desk',
          endpoints: ['192.168.1.20:4242'],
          now: iat,
          ttlMs: exp - iat
        })
        return { peerId: id.peerId, token }
      })
    } finally {
      id.destroy()
    }
  }

  it('derives the same inviter peerId as the main process regardless of parameter order', async () => {
    await withPeer(async (issue) => {
      const self = issue(7, NOW - 10_000, NOW + 500_000)
      await expect(inviterPeerId(self.token)).resolves.toBe(self.peerId)

      const params = new URLSearchParams(self.token.slice('botark://peer-invite?'.length))
      const reordered = `botark://peer-invite?${[...params.entries()].reverse().map(([k, v]) => `${k}=${v}`).join('&')}`
      expect(reordered).not.toBe(self.token)
      await expect(inviterPeerId(reordered)).resolves.toBe(self.peerId)
    })
  })

  it('suppresses rotated and reformatted self-invites while offering another peer\'s invite', async () => {
    await withPeer(async (issueSelf) => {
      await withPeer(async (issueOther) => {
        const oldSelf = issueSelf(1, NOW - 120_000, NOW + 480_000)
        const currentSelf = issueSelf(2, NOW - 10_000, NOW + 590_000)
        const other = issueOther(3, NOW - 10_000, NOW + 590_000)
        expect(oldSelf.peerId).toBe(currentSelf.peerId)
        expect(oldSelf.token).not.toBe(currentSelf.token)
        expect(other.peerId).not.toBe(currentSelf.peerId)

        const params = new URLSearchParams(oldSelf.token.slice('botark://peer-invite?'.length))
        const reformattedOldSelf = `botark://peer-invite?${[...params.entries()].reverse().map(([k, v]) => `${k}=${v}`).join('&')}`

        await expect(findPeerInviteAsync(oldSelf.token, { now: NOW, ownToken: currentSelf.token, ownPeerId: currentSelf.peerId })).resolves.toBeNull()
        await expect(findPeerInviteAsync(reformattedOldSelf, { now: NOW, ownToken: currentSelf.token, ownPeerId: currentSelf.peerId })).resolves.toBeNull()
        await expect(findPeerInviteAsync(oldSelf.token, { now: NOW, ownToken: null, ownPeerId: currentSelf.peerId })).resolves.toBeNull()
        await expect(findPeerInviteAsync(other.token, { now: NOW, ownToken: currentSelf.token, ownPeerId: currentSelf.peerId })).resolves.toBe(other.token)
        await expect(findPeerInviteAsync(oldSelf.token, { now: NOW + 600_000, ownToken: null, ownPeerId: currentSelf.peerId })).resolves.toBeNull()
      })
    })
  })

  it('ignores malformed or ambiguous public keys instead of throwing', async () => {
    await withPeer(async (issueSelf) => {
      await withPeer(async (issueOther) => {
        const self = issueSelf(1, NOW - 10_000, NOW + 500_000)
        const other = issueOther(2, NOW - 10_000, NOW + 500_000)
        for (const bad of [
          'botark://peer-invite?v=1&pk=a&spk=b&exp=9999999999999',
          other.token.replace(/pk=[^&]+/, 'pk=AAAA'),
          `${other.token}&pk=${new URLSearchParams(other.token.slice('botark://peer-invite?'.length)).get('pk')}`
        ]) {
          await expect(inviterPeerId(bad)).resolves.toBeNull()
          await expect(findPeerInviteAsync(bad, { now: NOW, ownPeerId: self.peerId })).resolves.not.toBeNull()
        }
      })
    })
  })
})

describe('invite countdown', () => {
  it('rounds up and never goes negative', () => {
    expect(inviteSecondsLeft(NOW + 600_000, NOW)).toBe(600)
    expect(inviteSecondsLeft(NOW + 1, NOW)).toBe(1)
    expect(inviteSecondsLeft(NOW, NOW)).toBe(0)
    expect(inviteSecondsLeft(NOW - 5000, NOW)).toBe(0)
  })

  it('formats minutes and padded seconds', () => {
    expect(formatInviteCountdown(600)).toBe('10:00')
    expect(formatInviteCountdown(65)).toBe('1:05')
    expect(formatInviteCountdown(0)).toBe('0:00')
  })
})
