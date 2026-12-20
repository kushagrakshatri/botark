import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { CredentialDomainMatchMode } from '@shared/credentialVault'
import { CredentialVaultError } from './errors'

/**
 * Multi-label public suffixes (country-code registries and multi-tenant hosting zones).
 * Without an external PSL dependency we fail closed on these well-known shared zones so
 * `alice.co.uk` / `bob.co.uk` and `alice.github.io` / `bob.github.io` never share an eTLD+1.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // United Kingdom & Commonwealth
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'nhs.uk', 'org.uk', 'plc.uk', 'sch.uk',
  'ac.nz', 'co.nz', 'geek.nz', 'gen.nz', 'govt.nz', 'iwi.nz', 'maori.nz', 'net.nz', 'org.nz', 'school.nz',
  'asn.au', 'com.au', 'edu.au', 'gov.au', 'id.au', 'net.au', 'org.au',
  'ac.za', 'co.za', 'edu.za', 'gov.za', 'net.za', 'org.za', 'web.za',
  'ab.ca', 'bc.ca', 'gc.ca', 'mb.ca', 'nb.ca', 'nf.ca', 'nl.ca', 'ns.ca', 'nt.ca', 'nu.ca', 'on.ca', 'pe.ca', 'qc.ca', 'sk.ca', 'yk.ca',
  // East & South-East Asia
  'ac.jp', 'ad.jp', 'co.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp', 'ne.jp', 'or.jp',
  'ac.cn', 'com.cn', 'edu.cn', 'gov.cn', 'mil.cn', 'net.cn', 'org.cn',
  'ac.hk', 'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'ac.tw', 'club.tw', 'com.tw', 'ebiz.tw', 'edu.tw', 'game.tw', 'gov.tw', 'idv.tw', 'mil.tw', 'net.tw', 'org.tw',
  'ac.kr', 'co.kr', 'es.kr', 'go.kr', 'hs.kr', 'kg.kr', 'mil.kr', 'ms.kr', 'ne.kr', 'or.kr', 'pe.kr', 're.kr', 'sc.kr',
  'ac.in', 'co.in', 'edu.in', 'ernet.in', 'firm.in', 'gen.in', 'gov.in', 'ind.in', 'mil.in', 'net.in', 'nic.in', 'org.in', 'res.in',
  'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg', 'per.sg',
  'com.my', 'edu.my', 'gov.my', 'mil.my', 'name.my', 'net.my', 'org.my',
  'ac.id', 'co.id', 'go.id', 'mil.id', 'my.id', 'net.id', 'or.id', 'sch.id', 'web.id',
  'ac.th', 'co.th', 'go.th', 'in.th', 'mi.th', 'net.th', 'or.th',
  'com.ph', 'edu.ph', 'gov.ph', 'mil.ph', 'net.ph', 'ngo.ph', 'org.ph',
  'com.vn', 'edu.vn', 'gov.vn', 'net.vn', 'org.vn',
  // Americas, Europe, Middle East & Africa
  'adm.br', 'adv.br', 'com.br', 'edu.br', 'gov.br', 'mil.br', 'net.br', 'org.br',
  'com.mx', 'edu.mx', 'gob.mx', 'net.mx', 'org.mx',
  'com.ar', 'edu.ar', 'gob.ar', 'gov.ar', 'int.ar', 'mil.ar', 'net.ar', 'org.ar', 'tur.ar',
  'co.cl', 'gob.cl', 'gov.cl', 'mil.cl',
  'com.co', 'edu.co', 'gov.co', 'mil.co', 'net.co', 'nom.co', 'org.co',
  'com.tr', 'edu.tr', 'gov.tr', 'mil.tr', 'net.tr', 'org.tr',
  'ac.il', 'co.il', 'gov.il', 'idf.il', 'k12.il', 'muni.il', 'net.il', 'org.il',
  'co.ke', 'go.ke', 'or.ke', 'com.ng', 'gov.ng', 'org.ng', 'com.eg', 'edu.eg', 'gov.eg',
  'co.ae', 'gov.ae', 'net.ae', 'org.ae', 'com.sa', 'edu.sa', 'gov.sa', 'net.sa', 'org.sa',
  'com.ua', 'edu.ua', 'gov.ua', 'net.ua', 'org.ua',
  'com.pl', 'edu.pl', 'gov.pl', 'net.pl', 'org.pl',
  'com.ro', 'org.ro', 'com.gr', 'edu.gr', 'gov.gr', 'net.gr', 'org.gr',
  'com.pt', 'edu.pt', 'gov.pt', 'net.pt', 'org.pt',
  'co.hu', 'org.hu', 'com.ru', 'net.ru', 'org.ru', 'pp.ru',
  // Multi-tenant hosting / private suffixes (must not collapse tenants into one eTLD+1)
  'github.io', 'gitlab.io', 'bitbucket.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev',
  'web.app', 'firebaseapp.com', 'herokuapp.com', 'herokussl.com', 'azurewebsites.net', 'cloudapp.net',
  'cloudfront.net', 'elasticbeanstalk.com', 's3.amazonaws.com', 's3-website-us-east-1.amazonaws.com',
  'blogspot.com', 'wordpress.com', 'tumblr.com', 'wixsite.com', 'weebly.com', 'squarespace.com',
  'fly.dev', 'onrender.com', 'railway.app', 'surge.sh', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com',
  'myshopify.com', 'zendesk.com', 'atlassian.net', 'sharepoint.com', 'salesforce.com', 'force.com',
  'eu.org', 'uk.com', 'us.com', 'co.com', 'dyndns.org', 'ddns.net', 'duckdns.org'
])

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function publicSuffixLabelCount(labels: readonly string[]): number {
  if (labels.length >= 3) {
    const last3 = labels.slice(-3).join('.')
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(last3)) return 3
    if (labels[labels.length - 1] === 'us' && labels[labels.length - 2]?.length === 2 && labels[labels.length - 3] === 'k12') {
      return 3
    }
  }
  if (labels.length >= 2) {
    const last2 = labels.slice(-2).join('.')
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(last2)) return 2
  }
  return 1
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.trim().toLowerCase().replace(/\.$/, ''))
  return host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function normalizeDomain(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CredentialVaultError('invalid_domain', 'Domain must be a non-empty hostname without wildcards.')
  }
  let value = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!value || value.length > 253) {
    throw new CredentialVaultError('invalid_domain', 'Domain must be a non-empty hostname without wildcards.')
  }
  if (
    value.includes('*') ||
    value.includes('://') ||
    /[/?#@\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}". Enter a hostname only (no wildcards, scheme, path, or port).`)
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1)
    if (isIP(inner) !== 6) {
      throw new CredentialVaultError('invalid_domain', 'Invalid IPv6 host.')
    }
    return inner
  }
  if (isIP(value) === 6) return value
  if (isIP(value) === 4) {
    const parts = value.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new CredentialVaultError('invalid_domain', 'Invalid IPv4 address.')
    }
    return parts.join('.')
  }
  if (value.includes(':')) {
    throw new CredentialVaultError('invalid_domain', 'Enter a hostname only (no port).')
  }
  const ascii = domainToASCII(value)
  if (!ascii || ascii.length > 253) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}".`)
  }
  const labels = ascii.split('.')
  if (labels.some((label) => !LABEL_RE.test(label))) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}".`)
  }
  if (labels.length === 1 && ascii !== 'localhost') {
    throw new CredentialVaultError('invalid_domain', 'Single-label hostnames and bare top-level domains cannot be used as credential domains.')
  }
  if (labels.length >= 2 && publicSuffixLabelCount(labels) >= labels.length) {
    throw new CredentialVaultError('invalid_domain', `"${ascii}" is a shared public suffix; specify your full site domain instead.`)
  }
  return ascii
}

export function registrableDomain(rawHostname: string): string | undefined {
  let host: string
  try {
    host = normalizeDomain(rawHostname)
  } catch {
    return undefined
  }
  if (isIP(host) !== 0 || host === 'localhost') return undefined
  const labels = host.split('.')
  if (labels.length < 2) return undefined
  const suffixCount = publicSuffixLabelCount(labels)
  if (labels.length <= suffixCount) return undefined
  return labels.slice(-(suffixCount + 1)).join('.')
}

export function normalizeDomainList(domains: readonly string[]): string[] {
  if (!Array.isArray(domains) || domains.length === 0 || domains.length > 32) {
    throw new CredentialVaultError('invalid_domain', 'Provide between 1 and 32 allowed website domains.')
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of domains) {
    const normalized = normalizeDomain(raw)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

export function isDomainAllowed(
  rawHostname: string,
  allowedDomains: readonly string[],
  matchMode: CredentialDomainMatchMode
): boolean {
  let host: string
  try {
    host = normalizeDomain(rawHostname)
  } catch {
    return false
  }
  const hostReg = matchMode === 'etld1' ? registrableDomain(host) : undefined
  for (const candidate of allowedDomains) {
    let allowed: string
    try {
      allowed = normalizeDomain(candidate)
    } catch {
      continue
    }
    if (host === allowed) return true
    if (matchMode === 'etld1' && hostReg) {
      const allowedReg = registrableDomain(allowed)
      if (allowedReg && hostReg === allowedReg) return true
    }
  }
  return false
}

export interface ParsedCredentialTargetUrl {
  url: URL
  origin: string
  hostname: string
  isLoopbackHttp: boolean
}

export function parseCredentialTargetUrl(
  raw: unknown,
  opts: { allowHttpLoopback?: boolean } = {}
): ParsedCredentialTargetUrl {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) {
    throw new CredentialVaultError('invalid_url', 'A valid HTTPS login URL is required.')
  }
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new CredentialVaultError('invalid_url', 'A valid HTTPS login URL is required.')
  }
  if (url.username || url.password) {
    throw new CredentialVaultError('invalid_url', 'Login URLs must not embed usernames or passwords.')
  }
  const bareHost = stripIpv6Brackets(url.hostname)
  const loopback = isLoopbackHostname(bareHost)
  if (url.protocol === 'http:') {
    if (!loopback || opts.allowHttpLoopback === false) {
      throw new CredentialVaultError('invalid_url', 'Credential autofill requires HTTPS (HTTP is allowed only on loopback for local testing).')
    }
  } else if (url.protocol !== 'https:') {
    throw new CredentialVaultError('invalid_url', 'Only HTTPS login pages are eligible for credential autofill.')
  }
  const hostname = normalizeDomain(bareHost)
  return {
    url,
    origin: url.origin,
    hostname,
    isLoopbackHttp: url.protocol === 'http:' && loopback
  }
}

export function domainFromLoginUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  const trimmed = rawUrl.trim()
  if (!trimmed) return undefined
  try {
    return parseCredentialTargetUrl(trimmed).hostname
  } catch {
    try {
      return normalizeDomain(trimmed)
    } catch {
      return undefined
    }
  }
}
