import { describe, expect, it } from 'vitest'
import type { HarkProject } from './harkProjects'
import {
  filterCleanHarkProjects,
  HARK_WIDGET_HTML_MAX_BYTES,
  parseHarkHomeCards
} from './harkHomeCards'

describe('parseHarkHomeCards', () => {
  it('parses v1 interactive widget cards with title, fallback summary, attribution, bounded HTML, and sanitized actions', () => {
    const oversizedBody = `<div>${'x'.repeat(HARK_WIDGET_HTML_MAX_BYTES + 2_048)}</div>`
    const cards = parseHarkHomeCards({
      cards: [
        {
          id: 'card_weather',
          kind: 'widget',
          dedupKey: 'widget:550e8400-e29b-41d4-a716-446655440000',
          payload: {
            v: 1,
            requiredRuntimeVersion: 3,
            header: {
              species: 'widget',
              title: 'Santa Clara County, CA',
              timestampMs: 1_700_000_000_000,
              attributions: [{ symbol: 'cloud.rain' }, { brand: 'Apple Weather', iconUrl: 'https://example.com/icon.png' }]
            },
            body: oversizedBody,
            actions: [
              {
                id: 'a_prompt',
                placement: 'footer',
                type: 'prompt',
                label: 'Hourly forecast',
                prompt: 'Show hourly weather for Santa Clara County',
                compose: true
              },
              {
                id: 'a_https',
                placement: 'row',
                type: 'open_url',
                label: 'Open radar',
                url: 'https://weather.example.com/radar'
              },
              {
                id: 'a_mailto',
                placement: 'inline',
                type: 'open_url',
                label: 'Email summary',
                url: 'mailto:team@example.com'
              },
              {
                id: 'a_xss',
                placement: 'footer',
                type: 'open_url',
                label: 'Bad JS link',
                url: 'javascript:alert(1)'
              },
              {
                id: 'a_creds',
                placement: 'footer',
                type: 'open_url',
                label: 'Creds link',
                url: 'https://user:secret@example.com/private'
              }
            ],
            fallback: {
              title: 'Weather Fallback',
              text: '56°F · Moderate Rain · Sunset 4:56 PM'
            },
            refreshable: true
          }
        },
        {
          id: 'card_fallback_title',
          kind: 'widget',
          dedupKey: 'widget:11111111-2222-3333-4444-555555555555',
          payload: {
            v: 1,
            header: { title: '' },
            body: '<p>8 / 8 cups</p>',
            fallback: {
              title: 'Water tracker',
              text: '8 of 8 cups logged today'
            },
            actions: []
          }
        }
      ]
    })

    expect(cards).toHaveLength(2)

    const weather = cards[0]!
    expect(weather.id).toBe('card_weather')
    expect(weather.cardKind).toBe('widget')
    expect(weather.title).toBe('Santa Clara County, CA')
    expect(weather.summary).toBe('56°F · Moderate Rain · Sunset 4:56 PM')
    expect(weather.attribution).toBe('Apple Weather')
    expect(weather.timestampMs).toBe(1_700_000_000_000)
    expect(weather.refreshable).toBe(true)
    expect(weather.widgetHtml).toBeDefined()
    expect(new TextEncoder().encode(weather.widgetHtml!).byteLength).toBeLessThanOrEqual(HARK_WIDGET_HTML_MAX_BYTES)
    expect(weather.actions).toEqual([
      {
        id: 'a_prompt',
        placement: 'footer',
        type: 'prompt',
        label: 'Hourly forecast',
        prompt: 'Show hourly weather for Santa Clara County',
        compose: true
      },
      {
        id: 'a_https',
        placement: 'row',
        type: 'open_url',
        label: 'Open radar',
        url: 'https://weather.example.com/radar'
      },
      {
        id: 'a_mailto',
        placement: 'inline',
        type: 'open_url',
        label: 'Email summary',
        url: 'mailto:team@example.com'
      }
    ])

    const water = cards[1]!
    expect(water.title).toBe('Water tracker')
    expect(water.summary).toBe('8 of 8 cups logged today')
    expect(water.widgetHtml).toBe('<p>8 / 8 cups</p>')
    expect(water.refreshable).toBeUndefined()
  })

  it('parses proactive suggestion cards with default Run action or explicit task buttons', () => {
    const cards = parseHarkHomeCards({
      cards: [
        {
          id: 'sug_1',
          kind: 'proactive',
          payload: {
            action: 'Draft',
            sentence: 'weekly summary',
            reason: 'Friday afternoon',
            task: 'Draft the weekly team summary email',
            providers: ['gmail']
          }
        },
        {
          id: 'sug_2',
          kind: 'suggestion',
          payload: {
            title: 'Prep for 1:1',
            description: 'Starts in 30 minutes',
            buttons: [
              { type: 'task', label: 'Create agenda', sentence: 'Create a 1:1 agenda with Alex' }
            ]
          }
        }
      ]
    })

    expect(cards).toEqual([
      {
        id: 'sug_1',
        kind: 'proactive',
        cardKind: 'suggestion',
        title: 'Draft weekly summary',
        subtitle: 'Friday afternoon',
        taskPrompt: 'Draft the weekly team summary email',
        provider: 'gmail',
        actions: [
          {
            id: 'run',
            label: 'Run',
            type: 'prompt',
            prompt: 'Draft the weekly team summary email'
          }
        ]
      },
      {
        id: 'sug_2',
        kind: 'suggestion',
        cardKind: 'suggestion',
        title: 'Prep for 1:1',
        subtitle: 'Starts in 30 minutes',
        taskPrompt: 'Create a 1:1 agenda with Alex',
        actions: [
          {
            id: 'btn_0',
            label: 'Create agenda',
            type: 'prompt',
            prompt: 'Create a 1:1 agenda with Alex'
          }
        ]
      }
    ])
  })

  it('filters out UI-only chrome cards and raw unparsed widget:<uuid> entries', () => {
    const cards = parseHarkHomeCards({
      cards: [
        { id: 'c1', kind: 'create_panel', payload: { title: 'Create a new panel' } },
        { id: 'c2', kind: 'invite_friends', payload: { title: 'Invite your friends' } },
        { id: 'c3', kind: 'setup', payload: { title: 'Connect Gmail' } },
        { id: 'c4', kind: 'promo', payload: { title: '  create a NEW panel  ' } },
        { id: 'c5', kind: 'widget', dedupKey: 'widget:9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', payload: {} },
        {
          id: 'c6',
          kind: 'card',
          dedupKey: 'widget:deadbeef-1234',
          payload: { title: 'widget:deadbeef-1234' }
        },
        {
          id: 'c_real',
          kind: 'widget',
          dedupKey: 'widget:real-1',
          payload: {
            v: 1,
            header: { title: 'Portfolio Watch' },
            fallback: { title: 'Portfolio Watch', text: 'Up 1.4% today' },
            body: '<div>+1.4%</div>',
            actions: []
          }
        }
      ]
    })

    expect(cards.map((c) => c.id)).toEqual(['c_real'])
  })
})

describe('filterCleanHarkProjects', () => {
  it('filters BotArk room-sync threads while preserving Main and real user Hark projects', () => {
    const projects: HarkProject[] = [
      { id: 'p_main', title: 'Main', archived: false, main: true },
      { id: 'p_bulk', title: "Kush's Bulk and Meal Plan", archived: false, main: false },
      { id: 'p_money', title: 'Personal Money Plan', archived: false, main: false },
      { id: 'p_hearsay', title: 'Hearsay', archived: false, main: false },
      { id: 'p_single_dot', title: 'Q2 · Budget', archived: false, main: false },
      { id: 'p_room_exact', title: 'Sprint Review', archived: false, main: false },
      { id: 'p_room_case', title: '  launch   warroom  ', archived: false, main: false },
      { id: 'p_multi_bot', title: 'Muse · Hark · Grok', archived: false, main: false },
      { id: 'p_multi_bot_4', title: 'Muse · Hark · Grok · Hermes', archived: false, main: false }
    ]

    const clean = filterCleanHarkProjects(projects, ['Sprint Review', 'Launch Warroom'])
    expect(clean.map((p) => p.id)).toEqual([
      'p_main',
      'p_bulk',
      'p_money',
      'p_hearsay',
      'p_single_dot'
    ])
  })

  it('never filters out the main conversation even if its title matches a room title', () => {
    const projects: HarkProject[] = [
      { id: 'p_main', title: 'Main', archived: false, main: true },
      { id: 'p_room', title: 'Main', archived: false, main: false }
    ]

    const clean = filterCleanHarkProjects(projects, ['Main'])
    expect(clean.map((p) => p.id)).toEqual(['p_main'])
  })
})
