import { describe, expect, it } from 'vitest'
import {
  isDomainAllowed,
  isLoopbackHostname,
  normalizeDomain,
  parseCredentialTargetUrl,
  registrableDomain
} from './domainPolicy'

describe('credential domainPolicy', () => {
  it('normalizes domains, converts IDN to punycode, and strips trailing dots', () => {
    expect(normalizeDomain('  Login.Example.COM. ')).toBe('login.example.com')
    expect(normalizeDomain('bücher.example')).toBe('xn--bcher-kva.example')
    expect(normalizeDomain('localhost')).toBe('localhost')
    expect(normalizeDomain('127.0.0.1')).toBe('127.0.0.1')
  })

  it('rejects wildcards, bare TLDs, public suffixes, URLs, credentials, and malformed hosts', () => {
    for (const bad of [
      '',
      '*',
      '*.example.com',
      'example.*',
      'com',
      'co.uk',
      'github.io',
      'https://example.com',
      'example.com/login',
      'user@example.com',
      'example.com:443',
      'exa mple.com',
      '-bad.example.com',
      'bad-.example.com',
      'example..com'
    ]) {
      expect(() => normalizeDomain(bad), bad).toThrow()
    }
  })

  it('computes registrable domains (eTLD+1) including multi-part and multi-tenant suffixes', () => {
    expect(registrableDomain('example.com')).toBe('example.com')
    expect(registrableDomain('deep.login.example.com')).toBe('example.com')
    expect(registrableDomain('app.example.co.uk')).toBe('example.co.uk')
    expect(registrableDomain('login.example.com.cn')).toBe('example.com.cn')
    expect(registrableDomain('alice.github.io')).toBe('alice.github.io')
    expect(registrableDomain('bob.github.io')).toBe('bob.github.io')
    expect(registrableDomain('127.0.0.1')).toBeUndefined()
    expect(registrableDomain('localhost')).toBeUndefined()
    expect(registrableDomain('co.uk')).toBeUndefined()
  })

  it('enforces exact host matching without subdomain or suffix spoofing', () => {
    expect(isDomainAllowed('login.example.com', ['login.example.com'], 'exact')).toBe(true)
    expect(isDomainAllowed('LOGIN.EXAMPLE.COM.', ['login.example.com'], 'exact')).toBe(true)
    expect(isDomainAllowed('example.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('sub.login.example.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('login.example.com.evil.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('evil-example.com', ['example.com'], 'exact')).toBe(false)
  })

  it('enforces eTLD+1 matching without cross-site or lookalike leakage', () => {
    expect(isDomainAllowed('example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('sso.example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('a.b.example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('example.com', ['login.example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('example.com.evil.com', ['example.com'], 'etld1')).toBe(false)
    expect(isDomainAllowed('notexample.com', ['example.com'], 'etld1')).toBe(false)
    expect(isDomainAllowed('alice.co.uk', ['bob.co.uk'], 'etld1')).toBe(false)
    expect(isDomainAllowed('alice.github.io', ['bob.github.io'], 'etld1')).toBe(false)
    expect(isDomainAllowed('sub.alice.github.io', ['alice.github.io'], 'etld1')).toBe(true)
    expect(isDomainAllowed('127.0.0.1', ['0.0.1'], 'etld1')).toBe(false)
  })

  it('requires HTTPS except explicit loopback HTTP and strips query/fragment from origin', () => {
    expect(parseCredentialTargetUrl('https://login.example.com/auth?next=%2Fhome#top')).toMatchObject({
      origin: 'https://login.example.com',
      hostname: 'login.example.com',
      isLoopbackHttp: false
    })
    expect(parseCredentialTargetUrl('http://127.0.0.1:8765/login?token=secret')).toMatchObject({
      origin: 'http://127.0.0.1:8765',
      hostname: '127.0.0.1',
      isLoopbackHttp: true
    })
    expect(parseCredentialTargetUrl('http://[::1]:8080/login').isLoopbackHttp).toBe(true)
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('example.com')).toBe(false)

    for (const bad of [
      'http://login.example.com/login',
      'https://user:pass@login.example.com/',
      'javascript:alert(1)',
      'data:text/html,<input type=password>',
      'file:///etc/passwd',
      'about:blank',
      'not a url'
    ]) {
      expect(() => parseCredentialTargetUrl(bad), bad).toThrow()
    }
  })
})
