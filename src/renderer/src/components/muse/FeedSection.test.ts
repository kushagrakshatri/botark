import { describe, expect, it } from 'vitest'
import { parseMuseFeedPrompt, parseMuseFeedResponse } from './FeedSection'

describe('parseMuseFeedPrompt', () => {
  it('extracts prompt text from nested object and array shapes without ever returning [object Object]', () => {
    expect(
      parseMuseFeedPrompt({
        prompt: { id: 'p1', text: 'Make me a feed about AI developer tools' }
      })
    ).toBe('Make me a feed about AI developer tools')

    expect(
      parseMuseFeedPrompt({
        prompts: [{ id: 'p_empty' }, { id: 'p2', content: 'Track robotics & open-source LLMs' }]
      })
    ).toBe('Track robotics & open-source LLMs')

    expect(
      parseMuseFeedPrompt({
        data: {
          active_prompt: {
            instructions: 'Surface Apple hardware deals and local AI releases'
          }
        }
      })
    ).toBe('Surface Apple hardware deals and local AI releases')

    expect(parseMuseFeedPrompt({ customPrompt: 'Daily finance digest' })).toBe('Daily finance digest')
    expect(parseMuseFeedPrompt('  Plain string prompt  ')).toBe('Plain string prompt')
  })

  it('returns empty string instead of [object Object] when prompt objects have no string fields', () => {
    for (const raw of [
      null,
      undefined,
      {},
      { prompt: { id: 'p1', enabled: true, version: 3 } },
      { prompts: [{ meta: { count: 4 } }] },
      { result: { data: { prompt: {} } } }
    ]) {
      const parsed = parseMuseFeedPrompt(raw)
      expect(parsed).toBe('')
      expect(parsed).not.toContain('[object Object]')
    }
  })
})

describe('parseMuseFeedResponse', () => {
  it('parses grouped sections[].units and nested unit.content fields cleanly', () => {
    const raw = {
      sections: [
        {
          id: 'sec_today',
          title: 'Today',
          units: [
            {
              unit_id: 'u_iphone',
              content: {
                headline: 'Buy the iPhone 18 Pro at $0 a month with trade-in',
                body: [
                  { type: 'text', text: 'Carrier trade-in promo drops the monthly payment to $0.' },
                  { type: 'text', text: 'Eligible on qualifying unlimited plans.' }
                ],
                links: [{ label: 'Offer', url: 'https://deals.example.com/iphone-18-pro' }]
              },
              publisher: { name: 'MacDeals' },
              loved: true,
              images: [{ handle: 'img_handle_1', url: 'https://cdn.example.com/iphone.jpg' }],
              published_at: '2026-12-26T15:00:00.000Z'
            },
            {
              id: 'u_qwen',
              payload: {
                title: 'Qwen Code 0.32.0 adds an Agent Team panel',
                markdown: 'Multi-agent coordination now ships directly in the terminal sidebar.',
                canonical_url: 'https://github.com/QwenLM/qwen-code/releases/tag/v0.32.0',
                source: 'GitHub Releases'
              },
              user_reaction: 'disliked'
            }
          ]
        },
        {
          id: 'sec_more',
          title: 'Earlier',
          items: [
            {
              card_id: 'u_lobe',
              card: {
                heading: 'LobeHub 2.3.12 improves MCP plugin discovery',
                snippet: 'Faster cold starts and built-in workspace sync.',
                sources: [{ name: 'LobeHub Blog', url: 'https://lobehub.com/blog/2-3-12' }],
                media: [{ handle: 'media_lobe_1' }]
              }
            }
          ]
        }
      ]
    }

    const units = parseMuseFeedResponse(raw)
    expect(units).toHaveLength(3)

    expect(units[0]).toEqual({
      id: 'u_iphone',
      title: 'Buy the iPhone 18 Pro at $0 a month with trade-in',
      summary: 'Carrier trade-in promo drops the monthly payment to $0. Eligible on qualifying unlimited plans.',
      source: 'MacDeals',
      url: 'https://deals.example.com/iphone-18-pro',
      imageUrl: 'https://cdn.example.com/iphone.jpg',
      mediaHandle: 'img_handle_1',
      reaction: 'like',
      updatedAtMs: Date.parse('2026-12-26T15:00:00.000Z')
    })

    expect(units[1]).toEqual({
      id: 'u_qwen',
      title: 'Qwen Code 0.32.0 adds an Agent Team panel',
      summary: 'Multi-agent coordination now ships directly in the terminal sidebar.',
      source: 'GitHub Releases',
      url: 'https://github.com/QwenLM/qwen-code/releases/tag/v0.32.0',
      reaction: 'dislike'
    })

    expect(units[2]).toEqual({
      id: 'u_lobe',
      title: 'LobeHub 2.3.12 improves MCP plugin discovery',
      summary: 'Faster cold starts and built-in workspace sync.',
      source: 'LobeHub Blog',
      url: 'https://lobehub.com/blog/2-3-12',
      mediaHandle: 'media_lobe_1'
    })
  })

  it('parses feed.units, days[].batches[].cards[], and never outputs [object Object]', () => {
    const nestedFeed = parseMuseFeedResponse({
      feed: {
        units: [
          {
            id: 'f1',
            title: { text: 'Structured Headline' },
            summary: { markdown: 'Structured Body' },
            source: { label: 'ArXiv' },
            url: { href: 'https://arxiv.org/abs/2612.00001' }
          }
        ]
      }
    })
    expect(nestedFeed).toEqual([
      {
        id: 'f1',
        title: 'Structured Headline',
        summary: 'Structured Body',
        source: 'ArXiv',
        url: 'https://arxiv.org/abs/2612.00001'
      }
    ])

    const groupedDays = parseMuseFeedResponse({
      data: {
        days: [
          {
            date: '2026-12-26',
            batches: [
              {
                cards: [
                  {
                    id: 'c1',
                    unit: {
                      subject: 'Daily Digest',
                      copy: 'Everything you missed overnight.',
                      topic: 'Tech'
                    }
                  }
                ]
              }
            ]
          }
        ]
      }
    })
    expect(groupedDays).toEqual([
      {
        id: 'c1',
        title: 'Daily Digest',
        summary: 'Everything you missed overnight.',
        source: 'Tech'
      }
    ])

    const objectOnly = parseMuseFeedResponse({
      feed_units: [{ id: 'bad', title: { foo: 'bar' }, body: { baz: 123 } }]
    })
    expect(objectOnly).toEqual([])
    expect(JSON.stringify(objectOnly)).not.toContain('[object Object]')
  })
})
