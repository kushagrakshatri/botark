import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  ConductorAction,
  ConductorOutput,
  TeamEvent,
  TeamMemberInfo,
  TeamRoomState
} from '../../src/shared/teamEngine'
import {
  buildConductorSystemInstruction,
  buildConductorUserPrompt
} from '../../src/main/team/conductor'
import { createInitialTeamRoomState } from '../../src/main/team/reducer'
import { DEFAULT_CONDUCTOR_MODEL, GeminiConductorProvider } from '../../src/main/team/geminiConductor'
import { CALIBRATION_EVAL_CASES } from './calibrationCases'
import { CONDUCTOR_EVAL_CASES, type ConductorEvalCase } from './cases'

interface RawRoomMessage {
  i: number
  t: string
  a: string
  text: string
}

export type EvalSuiteName = 'historical' | 'calibration' | 'all'

export interface ConductorEvalExpectation {
  accept: ConductorAction[]
  to_inc?: string[]
  to_exact?: string[]
  to_exc?: string[]
  min_to?: number
  max_to?: number
  min_options?: number
}

interface RunnableEvalCase extends ConductorEvalExpectation {
  id: string
  suite: 'historical' | 'calibration'
  build: (now: number) => { state: TeamRoomState; triggerEvent: TeamEvent }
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
  evalCase: ConductorEvalExpectation,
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
  if (evalCase.min_to !== undefined && to.size < evalCase.min_to) {
    return { pass: false, why: `to.size=${to.size} < min_to=${evalCase.min_to} (to=${JSON.stringify([...to].sort())})` }
  }
  if (evalCase.max_to !== undefined && to.size > evalCase.max_to) {
    return { pass: false, why: `to.size=${to.size} > max_to=${evalCase.max_to} (to=${JSON.stringify([...to].sort())})` }
  }
  const optionCount = output.options?.length ?? 0
  if (evalCase.min_options !== undefined && optionCount < evalCase.min_options) {
    return { pass: false, why: `options.length=${optionCount} < min_options=${evalCase.min_options}` }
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

function parseSuiteArg(argv: readonly string[]): EvalSuiteName | null {
  let raw: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--suite') {
      raw = argv[i + 1]
      break
    }
    if (arg?.startsWith('--suite=')) {
      raw = arg.slice('--suite='.length)
      break
    }
  }
  if (raw === undefined) return 'historical'
  if (raw === 'historical' || raw === 'calibration' || raw === 'all') {
    return raw
  }
  return null
}

function loadRunnableCases(
  suite: EvalSuiteName,
  here: string
): { cases: RunnableEvalCase[]; error?: string } {
  const cases: RunnableEvalCase[] = []

  if (suite === 'historical' || suite === 'all') {
    const fixturePath = join(here, 'fixtures', 'rooms3.json')
    const rooms = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, RawRoomMessage[]>
    for (const c of CONDUCTOR_EVAL_CASES) {
      const hist = rooms[c.room]
      if (!Array.isArray(hist) || hist.length <= c.upto) {
        return {
          cases: [],
          error: `Missing fixture history for ${c.id} (${c.room} upto ${c.upto})`
        }
      }
      cases.push({
        id: c.id,
        suite: 'historical',
        accept: c.accept,
        to_inc: c.to_inc,
        to_exact: c.to_exact,
        to_exc: c.to_exc,
        build: () => buildEvalState(c, hist)
      })
    }
  }

  if (suite === 'calibration' || suite === 'all') {
    for (const c of CALIBRATION_EVAL_CASES) {
      cases.push({
        id: c.id,
        suite: 'calibration',
        accept: c.accept,
        to_inc: c.to_inc,
        to_exact: c.to_exact,
        to_exc: c.to_exc,
        min_to: c.min_to,
        max_to: c.max_to,
        min_options: c.min_options,
        build: (now) => c.build(now)
      })
    }
  }

  return { cases }
}

export async function runConductorEval(argv = process.argv.slice(2)): Promise<number> {
  const dryRun = argv.includes('--dry-run')
  const suite = parseSuiteArg(argv)
  if (!suite) {
    console.error(`[eval:conductor] Invalid --suite value. Expected one of: historical, calibration, all.`)
    return 1
  }

  const modelFlagIdx = argv.indexOf('--model')
  const model =
    (modelFlagIdx >= 0 ? argv[modelFlagIdx + 1] : undefined) ||
    process.env.BOTARK_CONDUCTOR_MODEL ||
    DEFAULT_CONDUCTOR_MODEL
  const concFlagIdx = argv.indexOf('--concurrency')
  const concurrency = Math.max(1, Number(concFlagIdx >= 0 ? argv[concFlagIdx + 1] : 4) || 4)

  const here = dirname(fileURLToPath(import.meta.url))
  const loaded = loadRunnableCases(suite, here)
  if (loaded.error) {
    console.error(`[eval:conductor] ${loaded.error}`)
    return 1
  }
  const runnableCases = loaded.cases

  if (dryRun) {
    const now = Date.now()
    let valid = 0
    for (const c of runnableCases) {
      const { state, triggerEvent } = c.build(now)
      if (!state.members.length) {
        console.error(`[dry-run] Case ${c.id} has empty roster`)
        return 1
      }
      buildConductorSystemInstruction(state.members)
      buildConductorUserPrompt({ state, triggerEvent, now })
      valid++
    }
    const histCount = runnableCases.filter((c) => c.suite === 'historical').length
    const calCount = runnableCases.filter((c) => c.suite === 'calibration').length
    const breakdown =
      suite === 'all' ? ` (historical=${histCount}, calibration=${calCount})` : ''
    console.log(
      `[eval:conductor] dry-run OK: ${valid}/${runnableCases.length} cases validated for suite=${suite}${breakdown} (model=${model})`
    )
    return 0
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) {
    console.log(
      `[eval:conductor] GEMINI_API_KEY is not set. Skipping live eval of ${runnableCases.length} cases (suite=${suite}).\n` +
        `Set GEMINI_API_KEY=... and re-run \`npm run eval:conductor\` (optional: --suite ${suite} --model ${DEFAULT_CONDUCTOR_MODEL}).`
    )
    return 0
  }

  const provider = new GeminiConductorProvider({ model, apiKey })
  console.log(
    `[eval:conductor] Running ${runnableCases.length} cases (suite=${suite}) against model=${provider.getModel()} (concurrency=${concurrency})...`
  )

  const results: Array<{
    id: string
    suite: 'historical' | 'calibration'
    pass: boolean
    why: string
    secs: number
    out: ConductorOutput | null
    error?: string
  }> = new Array(runnableCases.length)

  let nextIdx = 0
  const worker = async () => {
    while (nextIdx < runnableCases.length) {
      const idx = nextIdx++
      const c = runnableCases[idx]!
      const now = Date.now()
      const { state, triggerEvent } = c.build(now)
      const started = Date.now()
      try {
        const out = await provider.decide({ state, triggerEvent, now })
        const scored = scoreConductorOutput(c, out)
        results[idx] = {
          id: c.id,
          suite: c.suite,
          pass: scored.pass,
          why: scored.why,
          secs: Number(((Date.now() - started) / 1000).toFixed(2)),
          out
        }
      } catch (err) {
        results[idx] = {
          id: c.id,
          suite: c.suite,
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

  const idPad = Math.max(5, ...runnableCases.map((c) => c.id.length))
  let passed = 0
  for (const r of results) {
    if (r.pass) passed++
    const badge = r.pass ? 'PASS' : 'FAIL'
    const optsSummary =
      r.out?.options?.length ? ` options=${r.out.options.length}` : ''
    const summary = r.out
      ? `${r.out.action} to=${JSON.stringify(r.out.to)}${optsSummary}`
      : r.why
    console.log(`  [${badge}] ${r.id.padEnd(idPad)} (${r.secs.toFixed(2)}s) ${summary} — ${r.why}`)
  }

  if (suite === 'all') {
    for (const s of ['historical', 'calibration'] as const) {
      const sub = results.filter((r) => r.suite === s)
      const subPassed = sub.filter((r) => r.pass).length
      const subPct = sub.length ? ((subPassed / sub.length) * 100).toFixed(1) : '0.0'
      console.log(`  Suite ${s}: ${subPassed}/${sub.length} (${subPct}%)`)
    }
  }

  const pct = ((passed / runnableCases.length) * 100).toFixed(1)
  console.log(`\nScore: ${passed}/${runnableCases.length} (${pct}%) [suite=${suite}, model=${provider.getModel()}]`)
  return passed === runnableCases.length ? 0 : 1
}
