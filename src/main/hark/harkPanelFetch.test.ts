import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearHarkStyleSheetCache,
  fetchHarkStyleSheet,
  HARK_STYLESHEET_ACCEPT_HEADER,
  HarkPanelFetchError,
  isAuthenticatedHarkStyleHost
} from './harkPanelFetch'

describe('harkPanelFetch stylesheet fetching and redirects', () => {
  afterEach(() => {
    clearHarkStyleSheetCache()
  })

  it('recognizes apex hark.com, app.hark.com, and api.hark.com as authenticated hosts', () => {
    expect(isAuthenticatedHarkStyleHost('hark.com')).toBe(true)
    expect(isAuthenticatedHarkStyleHost('app.hark.com')).toBe(true)
    expect(isAuthenticatedHarkStyleHost('api.hark.com')).toBe(true)
    expect(isAuthenticatedHarkStyleHost('assets.hark.com')).toBe(false)
    expect(isAuthenticatedHarkStyleHost('evil.com')).toBe(false)
  })

  it('fetches apex https://hark.com/... with manual redirect and credentials include, and follows safe redirect to https://assets.hark.com/...', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({ url: input, init })
      if (input === 'https://hark.com/widget-styles/latest.json') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://assets.hark.com/widget-styles/v3.json' }
        })
      }
      return new Response(JSON.stringify({ v: 3, rules: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const text = await fetchHarkStyleSheet('https://hark.com/widget-styles/latest.json', {
      fetchImpl,
      bypassCache: true
    })

    expect(JSON.parse(text)).toEqual({ v: 3, rules: [] })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://hark.com/widget-styles/latest.json')
    expect(calls[0]?.init?.redirect).toBe('manual')
    expect(calls[0]?.init?.credentials).toBe('include')
    expect((calls[0]?.init?.headers as Record<string, string>)['Accept']).toBe(
      HARK_STYLESHEET_ACCEPT_HEADER
    )
    expect(calls[1]?.url).toBe('https://assets.hark.com/widget-styles/v3.json')
    expect(calls[1]?.init?.redirect).toBe('manual')
    expect(calls[1]?.init?.credentials).toBe('omit')
  })

  it('allows up to 3 validated redirects on hark.com and rejects a 4th hop', async () => {
    const fetch3 = vi.fn(async (input: string) => {
      if (input.endsWith('/hop0')) return new Response(null, { status: 302, headers: { location: 'https://app.hark.com/hop1' } })
      if (input.endsWith('/hop1')) return new Response(null, { status: 307, headers: { location: '/hop2' } })
      if (input.endsWith('/hop2')) return new Response(null, { status: 301, headers: { location: 'https://assets.hark.com/hop3' } })
      return new Response('/* ok */', { status: 200 })
    })
    await expect(
      fetchHarkStyleSheet('https://hark.com/hop0', { fetchImpl: fetch3, bypassCache: true })
    ).resolves.toBe('/* ok */')
    expect(fetch3).toHaveBeenCalledTimes(4)

    const fetch4 = vi.fn(async (input: string) => {
      if (input.endsWith('/hop0')) return new Response(null, { status: 302, headers: { location: 'https://app.hark.com/hop1' } })
      if (input.endsWith('/hop1')) return new Response(null, { status: 302, headers: { location: 'https://api.hark.com/hop2' } })
      if (input.endsWith('/hop2')) return new Response(null, { status: 302, headers: { location: 'https://assets.hark.com/hop3' } })
      return new Response(null, { status: 302, headers: { location: 'https://assets.hark.com/hop4' } })
    })
    await expect(
      fetchHarkStyleSheet('https://hark.com/hop0', { fetchImpl: fetch4, bypassCache: true })
    ).rejects.toBeInstanceOf(HarkPanelFetchError)
    expect(fetch4).toHaveBeenCalledTimes(4)
  })

  it('blocks redirects to https://evil.com/..., HTTP downgrades, and protocol-relative targets', async () => {
    for (const badLocation of [
      'https://evil.com/style.css',
      'https://hark.com.evil.com/style.css',
      'http://assets.hark.com/style.css',
      '//evil.com/style.css'
    ]) {
      const fetchImpl = vi.fn(async () =>
        new Response(null, { status: 302, headers: { location: badLocation } })
      )
      await expect(
        fetchHarkStyleSheet('https://hark.com/widget-styles/latest.json', {
          fetchImpl,
          bypassCache: true
        })
      ).rejects.toMatchObject({ name: 'HarkPanelFetchError', code: 'invalid_url' })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })
})
