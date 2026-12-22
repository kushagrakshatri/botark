import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { cleanRoomReplyText } from '@/rooms/model'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function buildRoomReply(sections: number, taggedCrlf: boolean): string {
  const parts: string[] = []
  for (let i = 0; i < sections; i++) {
    parts.push(
      `## Section ${i}: Architecture & Protocol Review`,
      '',
      `This paragraph reviews **adapter ${i}** with \`inlineCode(${i})\`, a [reference](https://example.com/doc/${i}), and ~~deprecated~~ notes.`,
      ...(taggedCrlf ? [`<event-ref task_id="task_${i}" event_id="evt_${i}" />`] : []),
      '',
      `- [x] Verify envelope framing for session ${i}`,
      `- [ ] Check reconnect backoff and timeout handling`,
      `- Stream chunk ordering & idempotency key ${i}`,
      '',
      '```ts',
      `export function checkSession${i}(id: string): boolean {`,
      `  return id.length > 0 && id.startsWith('sess_${i}')`,
      `}`,
      '```',
      ''
    )
  }
  const text = parts.join('\n')
  return taggedCrlf
    ? `${text.replace(/\n/g, '\r\n')}\r\n<ElicitationsGroup message="Next step"><Elicitation label="Approve"/><Elicitation label="Revise"/></ElicitationsGroup>`
    : text.trim()
}

function benchLiveReplyStream(full: string, frames: number): { ms: number; cleaned: string; work: number } {
  const slices = Array.from({ length: frames }, (_, i) => full.slice(0, Math.ceil((full.length * (i + 1)) / frames)))
  let cleaned = ''
  let work = 0
  const start = performance.now()
  for (const slice of slices) {
    work += slice.length
    // Matches collectRoomReply() in publishLiveReply: clean each live bubble per stream event.
    cleaned = [slice].filter((m) => m.trim()).map((m) => cleanRoomReplyText(m)).filter((b) => b !== '').join('\n\n')
  }
  return { ms: performance.now() - start, cleaned, work }
}

it('bench: cleans 300 live-preview stream deltas of a growing 35 KB plain markdown room reply', () => {
  const full = buildRoomReply(80, false)
  const frames = 300
  for (let i = 0; i < 20; i++) cleanRoomReplyText(full.slice(0, 500 + i * 100))
  const { ms, cleaned, work } = benchLiveReplyStream(full, frames)
  expect(cleaned).toBe(full)
  record('room_reply_clean_stream_plain_300deltas_ms', ms, work, 0, { frames, bytes: full.length })
})

it('bench: cleans 300 live-preview stream deltas of a growing 38 KB tagged CRLF room reply', () => {
  const full = buildRoomReply(80, true)
  const frames = 300
  for (let i = 0; i < 20; i++) cleanRoomReplyText(full.slice(0, 500 + i * 100))
  const { ms, cleaned, work } = benchLiveReplyStream(full, frames)
  expect(cleaned).not.toContain('<event-ref')
  expect(cleaned.split('```ts')[0]).not.toContain('\r')
  expect(cleaned.endsWith('Next step\n- Approve\n- Revise')).toBe(true)
  record('room_reply_clean_stream_tagged_crlf_300deltas_ms', ms, work, 0, { frames, bytes: full.length })
})
