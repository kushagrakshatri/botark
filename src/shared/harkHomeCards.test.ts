import { describe, expect, it } from 'vitest'
import type { HarkProject } from './harkProjects'
import {
  filterCleanHarkProjects,
  HARK_WIDGET_HTML_MAX_BYTES,
  isRenderableWidgetHtml,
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

  it('reads Hark v1 widgets from top-level c.presentation (and payload.presentation) even when payload is empty', () => {
    const cards = parseHarkHomeCards({
      cards: [
        {
          id: 'card_water_live',
          kind: 'widget',
          dedupKey: 'widget:123e4567-e89b-12d3-a456-426614174000',
          payload: {},
          presentation: {
            v: 1,
            requiredRuntimeVersion: 3,
            header: {
              title: 'Water tracker',
              timestampMs: 1_700_000_000_500,
              attributions: [{ brand: 'Hark Health' }]
            },
            body: '<section><h3>Water</h3><p>0 of 3 bottles</p></section>',
            actions: [
              {
                id: 'log_bottle',
                placement: 'footer',
                type: 'prompt',
                label: 'Log 1 bottle',
                prompt: 'Log 1 bottle of water'
              }
            ],
            fallback: {
              title: 'Water tracker',
              text: '0 of 3 bottles'
            },
            refreshable: true
          }
        },
        {
          id: 'card_nested_presentation',
          kind: 'widget',
          payload: {
            presentation: {
              v: 1,
              header: { title: 'Weather Nested' },
              body: '<div><span>62°F</span></div>',
              fallback: { title: 'Weather Nested', text: '62°F · Clear' },
              actions: [
                {
                  id: 'open_radar',
                  type: 'open_url',
                  label: 'Radar',
                  url: 'https://weather.example.com'
                }
              ]
            }
          }
        }
      ]
    })

    expect(cards).toEqual([
      {
        id: 'card_water_live',
        kind: 'widget',
        cardKind: 'widget',
        title: 'Water tracker',
        summary: '0 of 3 bottles',
        attribution: 'Hark Health',
        timestampMs: 1_700_000_000_500,
        widgetHtml: '<section><h3>Water</h3><p>0 of 3 bottles</p></section>',
        refreshable: true,
        actions: [
          {
            id: 'log_bottle',
            placement: 'footer',
            type: 'prompt',
            label: 'Log 1 bottle',
            prompt: 'Log 1 bottle of water'
          }
        ]
      },
      {
        id: 'card_nested_presentation',
        kind: 'widget',
        cardKind: 'widget',
        title: 'Weather Nested',
        summary: '62°F · Clear',
        widgetHtml: '<div><span>62°F</span></div>',
        actions: [
          {
            id: 'open_radar',
            type: 'open_url',
            label: 'Radar',
            url: 'https://weather.example.com/'
          }
        ]
      }
    ])
  })

  it('preserves renderable HTML widget bodies while omitting widgetHtml for JSX, React, JS, JSON, and plain text bodies', () => {
    expect(isRenderableWidgetHtml('<div class="card"><p>Hello</p></div>')).toBe(true)
    expect(isRenderableWidgetHtml('<svg viewBox="0 0 10 10"><style>.a{fill:red}</style></svg>')).toBe(true)
    expect(isRenderableWidgetHtml('<!doctype html><html><body><h1>Hi</h1></body></html>')).toBe(true)

    expect(isRenderableWidgetHtml('')).toBe(false)
    expect(isRenderableWidgetHtml('0 of 3 bottles')).toBe(false)
    expect(isRenderableWidgetHtml('{"type":"vstack","children":[{"html":"<div>hi</div>"}]}')).toBe(false)
    expect(isRenderableWidgetHtml('[{"type":"text","value":"<p>hi</p>"}]')).toBe(false)
    expect(isRenderableWidgetHtml('import React from "react"\nexport default () => <div>Hi</div>')).toBe(false)
    expect(isRenderableWidgetHtml('export default function Widget() { return <div>Hi</div> }')).toBe(false)
    expect(isRenderableWidgetHtml('function Widget() { return <div>Hi</div> }')).toBe(false)
    expect(isRenderableWidgetHtml('const Widget = () => <div>Hi</div>')).toBe(false)
    expect(isRenderableWidgetHtml('<div><ProgressBar value={0} /></div>')).toBe(false)
    expect(isRenderableWidgetHtml('<div className="water-card">0 of 3</div>')).toBe(false)
    expect(isRenderableWidgetHtml('<div><button onClick={handleAdd}>+1</button></div>')).toBe(false)

    const cards = parseHarkHomeCards({
      cards: [
        {
          id: 'card_html',
          kind: 'widget',
          dedupKey: 'widget:html-1',
          payload: {},
          presentation: {
            v: 1,
            requiredRuntimeVersion: 3,
            header: { title: 'Weather' },
            body: '<div class="temp"><span>58°F</span></div>',
            fallback: { title: 'Weather', text: '58°F · Sunny' },
            actions: [{ id: 'a1', type: 'prompt', label: 'Details', prompt: 'Show weather details' }],
            refreshable: true
          }
        },
        {
          id: 'card_jsx',
          kind: 'widget',
          dedupKey: 'widget:jsx-1',
          payload: {},
          presentation: {
            v: 1,
            requiredRuntimeVersion: 3,
            header: { title: 'Water tracker' },
            body: 'export default function WaterWidget() { return <VStack><div className="count">0 / 3</div></VStack> }',
            fallback: { title: 'Water tracker', text: '0 of 3 bottles' },
            actions: [
              { id: 'add_1', placement: 'footer', type: 'prompt', label: '+1 bottle', prompt: 'Add 1 bottle' }
            ],
            refreshable: true
          }
        },
        {
          id: 'card_json',
          kind: 'widget',
          dedupKey: 'widget:json-1',
          payload: {},
          presentation: {
            v: 1,
            requiredRuntimeVersion: 3,
            header: { title: 'Sleep score' },
            body: '{"type":"metric","value":84}',
            fallback: { title: 'Sleep score', text: '84 · Good' },
            actions: [{ id: 'sleep_1', type: 'prompt', label: 'Breakdown', prompt: 'Show sleep breakdown' }]
          }
        }
      ]
    })

    expect(cards).toHaveLength(3)

    expect(cards[0]).toMatchObject({
      id: 'card_html',
      title: 'Weather',
      summary: '58°F · Sunny',
      widgetHtml: '<div class="temp"><span>58°F</span></div>',
      refreshable: true
    })

    expect(cards[1]).toEqual({
      id: 'card_jsx',
      kind: 'widget',
      cardKind: 'widget',
      title: 'Water tracker',
      summary: '0 of 3 bottles',
      refreshable: true,
      actions: [
        {
          id: 'add_1',
          placement: 'footer',
          type: 'prompt',
          label: '+1 bottle',
          prompt: 'Add 1 bottle'
        }
      ]
    })
    expect(cards[1]!.widgetHtml).toBeUndefined()

    expect(cards[2]).toEqual({
      id: 'card_json',
      kind: 'widget',
      cardKind: 'widget',
      title: 'Sleep score',
      summary: '84 · Good',
      actions: [
        {
          id: 'sleep_1',
          type: 'prompt',
          label: 'Breakdown',
          prompt: 'Show sleep breakdown'
        }
      ]
    })
    expect(cards[2]!.widgetHtml).toBeUndefined()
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
