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

  it('extracts live Muse feed.prompt.get { prompt: { prompt_id, free_text, full_prompt } } shapes', () => {
    expect(
      parseMuseFeedPrompt({
        prompt: {
          prompt_id: '11111111-2222-3333-4444-555555555555',
          slot_values: {},
          free_text: 'Make me a feed about my interests in AI developer tools, Apple hardware, and local agents',
          full_prompt: 'Full prompt text fallback',
          enabled: true,
          created_at_ms: 1798300000000,
          updated_at_ms: 1798300500000
        }
      })
    ).toBe('Make me a feed about my interests in AI developer tools, Apple hardware, and local agents')

    expect(
      parseMuseFeedPrompt({
        prompt: {
          prompt_id: '22222222-2222-3333-4444-555555555555',
          free_text: '',
          full_prompt: 'Fallback to full_prompt when free_text is empty'
        }
      })
    ).toBe('Fallback to full_prompt when free_text is empty')

    expect(parseMuseFeedPrompt({ prompt: { freeText: 'CamelCase freeText' } })).toBe('CamelCase freeText')
    expect(parseMuseFeedPrompt({ prompt: { fullPrompt: 'CamelCase fullPrompt' } })).toBe('CamelCase fullPrompt')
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

  it('parses exact live Muse days[].editions[].units[] schema with fallback metadata and rich text', () => {
    const raw = {
      prompt_id: '11111111-2222-3333-4444-555555555555',
      days: [
        {
          local_date: '2026-12-26',
          editions: [
            {
              kind: 'morning',
              title: 'Morning Briefing',
              generated_at_ms: 1798300800000,
              run_id: 'run_1',
              units: [
                {
                  unit_id: 'unit_rich_1',
                  headline: 'Local AI Agents Hit Desktop Parity',
                  blurb: 'Compact runtime improvements bring instant startup.',
                  attribution: 'AI Weekly',
                  citations: [{ url: 'https://aiweekly.example.com/local-agents' }],
                  media: { handle: 'media_handle_99', url: 'https://cdn.example.com/agent.png' },
                  liked: true
                },
                {
                  id: 'unit_fallback_meta',
                  content: {
                    payload: {
                      card: {
                        title: 'Deeply Nested Unit',
                        paragraphs: [
                          { segments: [{ text: 'First paragraph.' }] },
                          { blocks: [{ text: 'Second block.' }] }
                        ],
                        cta: { label: 'Read more', action: { url: 'https://example.com/deep' } }
                      }
                    }
                  }
                }
              ]
            },
            {
              kind: 'evening',
              generated_at_ms: 1798330000000,
              run_id: 'run_2',
              units: [
                {
                  id: 'unit_date_fallback',
                  title: 'Evening Roundup',
                  summary: 'Falls back to local_date when edition title is omitted.'
                }
              ]
            }
          ]
        }
      ],
      pagination: { next_cursor: 'cur_2', prev_cursor: null }
    }

    const units = parseMuseFeedResponse(raw)
    expect(units).toEqual([
      {
        id: 'unit_rich_1',
        title: 'Local AI Agents Hit Desktop Parity',
        summary: 'Compact runtime improvements bring instant startup.',
        source: 'AI Weekly',
        url: 'https://aiweekly.example.com/local-agents',
        imageUrl: 'https://cdn.example.com/agent.png',
        mediaHandle: 'media_handle_99',
        reaction: 'like',
        updatedAtMs: 1798300800000
      },
      {
        id: 'unit_fallback_meta',
        title: 'Deeply Nested Unit',
        summary: 'First paragraph. Second block.',
        source: 'Morning Briefing',
        url: 'https://example.com/deep',
        updatedAtMs: 1798300800000
      },
      {
        id: 'unit_date_fallback',
        title: 'Evening Roundup',
        summary: 'Falls back to local_date when edition title is omitted.',
        source: '2026-12-26',
        updatedAtMs: 1798330000000
      }
    ])
  })

  it('parses exact live Muse unit0 shape with body_md, kicker, emoji, stats (capped at 4), and inline HTTPS markdown URL extraction', () => {
    const raw = {
      days: [
        {
          local_date: '2026-12-26',
          editions: [
            {
              kind: 'morning',
              title: 'Morning Briefing',
              generated_at_ms: 1798300800000,
              units: [
                {
                  unit_id: '11111111-2222-3333-4444-555555555555',
                  kicker: 'AI DEVELOPER TOOLS',
                  title: 'Local Agent Runtimes Cross 100k Weekly Active Developers',
                  body_md:
                    'New telemetry from [OpenBench](https://openbench.example.com/report/2026) and [GitHub](https://github.com/openbench) shows **local-first agent workspaces** grew 3.4x this quarter with sub-second tool dispatch.',
                  category: 'Developer Tools',
                  stats: [
                    { label: 'Growth', value: '+240% QoQ' },
                    { label: 'Latency', value: '82 ms' },
                    { label: 'Stars', value: '48.2k' },
                    { label: 'License', value: 'Apache-2.0' },
                    { label: 'Ignored Fifth', value: '999' }
                  ],
                  why_did_i_see_this: 'Matches your saved feed prompt on AI developer tools and local agents.',
                  emoji: '⚡',
                  attachment: {
                    kind: 'hero_image',
                    hero_image_url: '/api/v1/feed/media/hero-12345.webp'
                  },
                  created_at_ms: 1798301000000
                },
                {
                  unit_id: 'unit_camel_body_md',
                  title: 'Category Fallback & Unsafe Link Guard',
                  bodyMd:
                    'Skips [unsafe](javascript:alert(1)) and falls back to [secure docs](https://docs.example.com/guide_(v2)).',
                  category: 'Hardware',
                  stats: [{ label: 'Price', value: '$999' }]
                }
              ]
            }
          ]
        }
      ]
    }

    const units = parseMuseFeedResponse(raw)
    expect(units).toEqual([
      {
        id: '11111111-2222-3333-4444-555555555555',
        title: 'Local Agent Runtimes Cross 100k Weekly Active Developers',
        summary:
          'New telemetry from [OpenBench](https://openbench.example.com/report/2026) and [GitHub](https://github.com/openbench) shows **local-first agent workspaces** grew 3.4x this quarter with sub-second tool dispatch.',
        kicker: 'AI DEVELOPER TOOLS',
        emoji: '⚡',
        stats: [
          { label: 'Growth', value: '+240% QoQ' },
          { label: 'Latency', value: '82 ms' },
          { label: 'Stars', value: '48.2k' },
          { label: 'License', value: 'Apache-2.0' }
        ],
        source: 'Developer Tools',
        url: 'https://openbench.example.com/report/2026',
        updatedAtMs: 1798301000000
      },
      {
        id: 'unit_camel_body_md',
        title: 'Category Fallback & Unsafe Link Guard',
        summary:
          'Skips [unsafe](javascript:alert(1)) and falls back to [secure docs](https://docs.example.com/guide_(v2)).',
        kicker: 'Hardware',
        stats: [{ label: 'Price', value: '$999' }],
        source: 'Hardware',
        url: 'https://docs.example.com/guide_(v2)',
        updatedAtMs: 1798300800000
      }
    ])
  })
})
