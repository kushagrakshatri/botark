import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConductorOutput, TeamEvent, TeamMemberInfo, TeamRoomState } from '../../src/shared/teamEngine'
import { createInitialTeamRoomState } from '../../src/main/team/reducer'
import { DEFAULT_CONDUCTOR_MODEL, GeminiConductorProvider } from '../../src/main/team/geminiConductor'
import { CONDUCTOR_EVAL_CASES, type ConductorEvalCase } from './cases'

interface RawRoomMessage {
  i: number
  t: string
  a: string
  text: string
}

const EVAL_ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', capabilities: 'Gmail, web, routines' },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', capabilities: 'code, GitHub, web' },
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', capabilities: 'research, artifacts' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', capabilities: "the user's WhatsApp, his accounts like myAT&T, his Mac" }
]

function normalizeBotId(raw: string): string {
  const lower = raw.toLowerCase()
  for (const key of ['grok', 'dot', 'muse', 'hark']) {
    if (lower.includes(key)) return key
  }
  return lower.trim()
}

export function scoreConductorOutput(
  evalCase: ConductorEvalCase,
  output: ConductorOutput | null
): { pass: boolean; why: string } {
  if (!output) return { pass: false, why: 'no-parse' }
  const action = output.action
  const to = new Set((output.to ?? []).map(normalizeBotId))
  if (!evalCase.accept.includes(action)) {
    return { pass: false, why: `action=${action} (expected ${evalCase.accept.join('|')})` }
  }
  if (evalCase.to_inc && !evalCase.to_inc.every((id) => to.has(id))) {
    return { pass: false, why: `to=${JSON.stringify([...to].sort())} missing ${JSON.stringify(evalCase.to_inc)}` }
  }
  if (evalCase.to_exact) {
    const expected = new Set(evalCase.to_exact)
    if (to.size !== expected.size || ![...expected].every((id) => to.has(id))) {
      return { pass: false, why: `to=${JSON.stringify([...to].sort())} != ${JSON.stringify(evalCase.to_exact)}` }
    }
  }
  if (evalCase.to_exc && evalCase.to_exc.some((id) => to.has(id))) {
    return { pass: false, why: `to=${JSON.stringify([...to].sort())} included forbidden ${JSON.stringify(evalCase.to_exc)}` }
  }
  return { pass: true, why: 'ok' }
}

function buildEvalState(
  evalCase: ConductorEvalCase,
  history: readonly RawRoomMessage[]
): { state: TeamRoomState; triggerEvent: TeamEvent } {
  const state = createInitialTeamRoomState(evalCase.room)
  state.members = EVAL_ROSTER
  state.epoch = 1
  state.taskId = evalCase.board.toLowerCase().includes('room idle') ? undefined : `task_${evalCase.id}`
  state.phase = state.taskId ? 'executing' : 'idle'
  state.brief = evalCase.board
  state.decisions = [evalCase.board]

  const slice = history.slice(0, evalCase.upto + 1)
  state.messages = slice.map((m, idx) => {
    const isUser = m.a.toLowerCase() === 'user'
    const botId = isUser ? undefined : normalizeBotId(m.a)
    return {
      id: `${evalCase.id}_m_${idx}`,
      author: m.a,
      ...(botId ? { authorBotId: botId } : {}),
      text: `[${m.t}] ${m.text}`,
      createdAt: 1_000_000 + idx * 1000
    }
  })

  if (evalCase.extra_user) {
    state.messages.push({
      id: `${evalCase.id}_extra_user`,
      author: 'User',
      text: evalCase.extra_user,
      createdAt: 1_000_000 + (slice.length + 1) * 1000
    })
  }

  const last = state.messages[state.messages.length - 1]
  const triggerEvent: TeamEvent =
    !last || !last.authorBotId
      ? {
          type: 'UserMessage',
          eventId: `evt_${evalCase.id}`,
          roomId: evalCase.room,
          seq: state.messages.length,
          at: last?.createdAt ?? Date.now(),
          messageId: last?.id ?? `u_${evalCase.id}`,
          author: 'User',
          text: last?.text ?? ''
        }
      : {
          type: 'PeerCompleted',
          eventId: `evt_${evalCase.id}`,
          roomId: evalCase.room,
          seq: state.messages.length,
          at: last.createdAt,
          taskId: state.taskId ?? `task_${evalCase.id}`,
          epoch: 1,
          attemptId: `att_${evalCase.id}`,
          botId: last.authorBotId,
          botName: last.author,
          messageId: last.id,
          text: last.text,
          lifecycle: 'completed',
          hasUsableOutput: true
        }

  return { state, triggerEvent }
}

export async function runConductorEval(argv = process.argv.slice(2)): Promise<number> {
  const dryRun = argv.includes('--dry-run')
  const modelFlagIdx = argv.indexOf('--model')
  const model =
    (modelFlagIdx >= 0 ? argv[modelFlagIdx + 1] : undefined) ||
    process.env.BOTARK_CONDUCTOR_MODEL ||
    DEFAULT_CONDUCTOR_MODEL
  const concFlagIdx = argv.indexOf('--concurrency')
  const concurrency = Math.max(1, Number(concFlagIdx >= 0 ? argv[concFlagIdx + 1] : 4) || 4)

  const here = dirname(fileURLToPath(import.meta.url))
  const fixturePath = join(here, 'fixtures', 'rooms3.json')
  const rooms = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, RawRoomMessage[]>

  if (dryRun) {
    let valid = 0
    for (const c of CONDUCTOR_EVAL_CASES) {
      const hist = rooms[c.room]
      if (!Array.isArray(hist) || hist.length <= c.upto) {
        console.error(`[dry-run] Missing fixture history for ${c.id} (${c.room} upto ${c.upto})`)
        return 1
      }
      buildEvalState(c, hist)
      valid++
    }
    console.log(`[eval:conductor] dry-run OK: ${valid}/${CONDUCTOR_EVAL_CASES.length} cases validated against fixtures/rooms3.json (model=${model})`)
    return 0
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) {
    console.log(
      `[eval:conductor] GEMINI_API_KEY is not set. Skipping live eval of ${CONDUCTOR_EVAL_CASES.length} cases.\n` +
        `Set GEMINI_API_KEY=... and re-run \`npm run eval:conductor\` (optional: --model ${DEFAULT_CONDUCTOR_MODEL}).`
    )
    return 0
  }

  const provider = new GeminiConductorProvider({ model, apiKey })
  console.log(`[eval:conductor] Running ${CONDUCTOR_EVAL_CASES.length} cases against model=${provider.getModel()} (concurrency=${concurrency})...`)

  const results: Array<{
    id: string
    pass: boolean
    why: string
    secs: number
    out: ConductorOutput | null
    error?: string
  }> = new Array(CONDUCTOR_EVAL_CASES.length)

  let nextIdx = 0
  const worker = async () => {
    while (nextIdx < CONDUCTOR_EVAL_CASES.length) {
      const idx = nextIdx++
      const c = CONDUCTOR_EVAL_CASES[idx]!
      const { state, triggerEvent } = buildEvalState(c, rooms[c.room] ?? [])
      const started = Date.now()
      try {
        const out = await provider.decide({ state, triggerEvent, now: Date.now() })
        const scored = scoreConductorOutput(c, out)
        results[idx] = {
          id: c.id,
          pass: scored.pass,
          why: scored.why,
          secs: Number(((Date.now() - started) / 1000).toFixed(2)),
          out
        }
      } catch (err) {
        results[idx] = {
          id: c.id,
          pass: false,
          why: `error: ${err instanceof Error ? err.message : String(err)}`,
          secs: Number(((Date.now() - started) / 1000).toFixed(2)),
          out: null,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  let passed = 0
  for (const r of results) {
    if (r.pass) passed++
    const badge = r.pass ? 'PASS' : 'FAIL'
    const summary = r.out ? `${r.out.action} to=${JSON.stringify(r.out.to)}` : r.why
    console.log(`  [${badge}] ${r.id.padEnd(5)} (${r.secs.toFixed(2)}s) ${summary} — ${r.why}`)
  }

  const pct = ((passed / CONDUCTOR_EVAL_CASES.length) * 100).toFixed(1)
  console.log(`\nScore: ${passed}/${CONDUCTOR_EVAL_CASES.length} (${pct}%) [model=${provider.getModel()}]`)
  return passed === CONDUCTOR_EVAL_CASES.length ? 0 : 1
}
