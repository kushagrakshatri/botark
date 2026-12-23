import type { NetworkInterfaceInfo } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeerSyncError } from './errors'
import { assertDialableAddress, normalizePeerEndpoint } from './endpoints'
import { dialWebSocketUrl, resolveDialTarget } from './dial'
import { discoverPeerSyncHosts } from './hosts'

const osState = vi.hoisted(() => ({
  interfaces: {} as NodeJS.Dict<NetworkInterfaceInfo[]>
}))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, networkInterfaces: () => osState.interfaces }
})

afterEach(() => {
  osState.interfaces = {}
})

describe('dial-time DNS and IP verification', () => {
  it('rejects loopback, metadata, public, mapped, and NAT64 addresses', () => {
    expect(() => assertDialableAddress('127.0.0.1')).toThrow(/loopback/i)
    expect(() => assertDialableAddress('0.0.0.0')).toThrow(/unspecified/i)
    expect(() => assertDialableAddress('169.254.169.254')).toThrow(/metadata/i)
    expect(() => assertDialableAddress('100.100.100.200')).toThrow(/metadata/i)
    expect(() => assertDialableAddress('8.8.8.8')).toThrow(/public/i)
    expect(() => assertDialableAddress('::ffff:10.0.0.1')).toThrow(/mapped/i)
    expect(() => assertDialableAddress('::ffff:a00:1')).toThrow(/mapped/i)
    expect(() => assertDialableAddress('64:ff9b::a00:1')).toThrow(/NAT64/i)
    expect(() => assertDialableAddress('64:ff9b:1::1')).toThrow(/NAT64/i)
    expect(() => assertDialableAddress('fd00:ec2::254')).toThrow(/metadata/i)
    expect(assertDialableAddress('10.1.2.3')).toBe('10.1.2.3')
    expect(assertDialableAddress('100.64.0.1')).toBe('100.64.0.1')
    expect(assertDialableAddress('127.0.0.1', { allowLoopback: true })).toBe('127.0.0.1')
  })

  it('rejects a hostname when any resolved address fails the allowlist and dials the verified IP', async () => {
    await expect(resolveDialTarget('evil.local:38471', {
      resolveHost: async () => ['10.1.2.3', '8.8.8.8']
    })).rejects.toThrow(/public/i)
    await expect(resolveDialTarget('rebind.local:38471', {
      resolveHost: async () => ['10.1.2.3', '169.254.169.254']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('loop.local:38471', {
      resolveHost: async () => ['127.0.0.1']
    })).rejects.toThrow(/loopback/i)
    await expect(resolveDialTarget('meta.local:38471', {
      resolveHost: async () => ['100.100.100.200']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('aws.local:38471', {
      resolveHost: async () => ['fd00:ec2::254']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('mapped.local:38471', {
      resolveHost: async () => ['::ffff:10.1.2.3']
    })).rejects.toThrow(/mapped/i)
    const target = await resolveDialTarget('peer.local:38471', {
      resolveHost: async () => ['10.9.8.7']
    })
    expect(target.address).toBe('10.9.8.7')
    expect(target.url).toBe('ws://10.9.8.7:38471/peer-sync/v1')
    expect(target.url.includes('peer.local')).toBe(false)
    expect(target.url.includes('?')).toBe(false)
    expect(() => dialWebSocketUrl('10.0.0.1', 19472)).toThrow(/port/i)
  })

  it('does not advertise loopback or bind-all addresses', () => {
    const hosts = discoverPeerSyncHosts({
      lo0: [iface('127.0.0.1', true)],
      en0: [iface('10.0.0.8', false), iface('0.0.0.0', false)],
      utun: [iface('100.64.1.2', false), iface('169.254.1.1', false), iface('100.100.100.200', false)]
    })
    expect(hosts).toEqual(['10.0.0.8', '100.64.1.2'])
  })

  it('excludes bare macOS link-local IPv6 from os.networkInterfaces() and keeps LAN, Tailscale, and ULA', () => {
    osState.interfaces = {
      lo0: [iface('127.0.0.1', true), iface6('::1', true, 1), iface6('fe80::1', true, 1)],
      en0: [iface('192.168.1.23', false), iface6('fe80::1c2b:45ff:fe67:89ab', false, 4)],
      utun3: [iface('100.89.42.7', false), iface6('fe80::a1b2:c3d4:e5f6:7890', false, 15)],
      awdl0: [iface6('fe80::88:66ff:fe55:4433', false, 11)],
      llw0: [iface6('fe80::99:77ff:fe66:5544', false, 12)],
      en5: [iface6('fd7a:115c:a1e0::12', false, 9)]
    }
    expect(discoverPeerSyncHosts()).toEqual(['192.168.1.23', '100.89.42.7', 'fd7a:115c:a1e0::12'])
  })

  it('rejects bare and scoped IPv6 link-local dial targets while keeping ULA and LAN', async () => {
    for (const address of [
      'fe80::1',
      'fe80::1c2b:45ff:fe67:89ab',
      'febf:ffff::1',
      '[fe80::1]',
      'fe80::1%en0',
      '[fe80::1%utun3]'
    ]) {
      expect(() => assertDialableAddress(address), address).toThrow(PeerSyncError)
    }
    expect(() => assertDialableAddress('fe80::1')).toThrow(/link-local/i)
    expect(assertDialableAddress('fd7a:115c:a1e0::1')).toBe('fd7a:115c:a1e0::1')
    expect(assertDialableAddress('192.168.1.23')).toBe('192.168.1.23')
    expect(() => assertDialableAddress('2001:4860:4860::8888')).toThrow(/public/i)
    expect(() => normalizePeerEndpoint('[fe80::1%en0]:38471')).toThrow(PeerSyncError)
    expect(() => normalizePeerEndpoint('[fe80::1%25en0]:38471')).toThrow(PeerSyncError)
    // Older invites, handshakes, and peers.json may still carry bare fe80:: hints; dialing skips them.
    expect(normalizePeerEndpoint('[fe80::1]:38471')).toBe('[fe80::1]:38471')
    await expect(resolveDialTarget('[fe80::1]:38471')).rejects.toThrow(/link-local/i)
    await expect(resolveDialTarget('mac.local:38471', {
      resolveHost: async () => ['192.168.1.23', 'fe80::1']
    })).rejects.toThrow(/link-local/i)
    const ula = await resolveDialTarget('[fd7a:115c:a1e0::1]:38471')
    expect(ula.url).toBe('ws://[fd7a:115c:a1e0::1]:38471/peer-sync/v1')
  })
})

function iface(address: string, internal: boolean): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: null }
}

function iface6(address: string, internal: boolean, scopeid: number): NetworkInterfaceInfo {
  return { address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal, cidr: null, scopeid }
}
