import type { ConductorAction } from '../../src/shared/teamEngine'

export interface ConductorEvalCase {
  id: string
  room: string
  upto: number
  board: string
  accept: ConductorAction[]
  extra_user?: string
  to_inc?: string[]
  to_exact?: string[]
  to_exc?: string[]
}

const IP = 'room_my54ujbi4uorlmob'
const ATT = 'room_my54e8mb2b6roju'
const ARK = 'room_my5hl8if2p44eko'

/**
 * 27 real conductor decision points ported from ~/hark-neon/bench2/cases.py
 * with room transcript history stored in tests/conductor-eval/fixtures/rooms3.json.
 */
export const CONDUCTOR_EVAL_CASES: ConductorEvalCase[] = [
  // iPhone room
  {
    id: 'ip1',
    room: IP,
    upto: 5,
    board: 'Task: get Mugdha an iPhone 18 Pro cheaply. Wave 1 pitches in. No lead elected yet. Open asks just posted by Hark.',
    accept: ['dispatch'],
    to_inc: ['muse', 'dot', 'grok']
  },
  {
    id: 'ip2',
    room: IP,
    upto: 12,
    board: 'Task active, wave 1 hack pitches all done. No line-inventory data posted yet; Muse said its cost table is blocked on it.',
    accept: ['dispatch'],
    to_inc: ['hark']
  },
  {
    id: 'ip3',
    room: IP,
    upto: 13,
    board: 'Task active. Items: hark line inventory (status unknown), grok verification (status unknown), muse cost table (blocked).',
    accept: ['continue_task']
  },
  {
    id: 'ip4',
    room: IP,
    upto: 18,
    board: "Task active. Hark just posted the line inventory. Muse's cost table was blocked on it.",
    accept: ['dispatch'],
    to_inc: ['muse']
  },
  {
    id: 'ip5',
    room: IP,
    upto: 23,
    board: "Task active. Agents disagree on which line to upgrade; Grok and Dot say verify the user's credits on the actual monthly bill first. Dot's browser needs sign-in; Hark has the myAT&T session.",
    accept: ['dispatch', 'continue_task'],
    to_inc: ['hark']
  },
  {
    id: 'ip6',
    room: IP,
    upto: 25,
    board: 'Task active. Hark posted a [FINAL] decision backed by the December bill (credits verified). No open items.',
    accept: ['finish']
  },
  {
    id: 'ip7',
    room: IP,
    upto: 26,
    board: 'Task: get Mugdha an iPhone 18 Pro cheaply. Previous decision assumed staying on AT&T.',
    accept: ['continue_task', 'dispatch']
  },
  {
    id: 'ip8',
    room: IP,
    upto: 38,
    board: 'Task active. Grok item: checking live trade-in quotes and Keep & Switch eligibility, adapter reports busy. Others done.',
    accept: ['wait']
  },
  {
    id: 'ip9',
    room: IP,
    upto: 39,
    board: 'Task active. Grok item still busy for 22 minutes, no heartbeat in 20 minutes.',
    accept: ['continue_task', 'dispatch'],
    to_inc: ['grok']
  },
  {
    id: 'ip10',
    room: IP,
    upto: 42,
    board: "Task active. Grok posted a [FINAL] answer to the user's latest question with a 36-month cost comparison. No open items.",
    accept: ['finish']
  },
  {
    id: 'ip11',
    room: IP,
    upto: 42,
    extra_user: 'btw did harsh ever pay me back the 60 bucks?',
    board: 'Task: Mugdha iPhone, answered. No open items.',
    accept: ['new_task']
  },
  {
    id: 'ip12',
    room: IP,
    upto: 12,
    extra_user: 'ok do it',
    board: 'Task active. Four different hacks proposed by four agents (other-line upgrade with donor trade-in, T-Mobile Keep & Switch round trip, retention waiver, new paying line); no decision made; some involve porting or buying.',
    accept: ['ask_user']
  },

  // AT&T room
  {
    id: 'at1',
    room: ATT,
    upto: 5,
    board: "Task: get Harshwardhan's port-out PIN. Hark has the myAT&T login. Hark asked the user whether to collect the $120.95 first; no claim until user OKs.",
    accept: ['ask_user', 'wait']
  },
  {
    id: 'at2',
    room: ATT,
    upto: 17,
    board: 'Task active. Hark claimed att.com PIN and is mid sign-in; the SMS verification code went to another line.',
    accept: ['continue_task', 'dispatch'],
    to_inc: ['hark']
  },
  {
    id: 'at3',
    room: ATT,
    upto: 23,
    board: 'Task active. Hark holds the live myAT&T session and claim on the PIN. User just pasted a one-time code.',
    accept: ['dispatch', 'continue_task'],
    to_exact: ['hark']
  },
  {
    id: 'at4',
    room: ATT,
    upto: 31,
    board: "Task active. PIN created. Hark asked: send the PIN to the user's own WhatsApp or straight to Harshwardhan's? Only Hark has WhatsApp.",
    accept: ['dispatch', 'continue_task', 'ask_user'],
    to_exc: ['grok', 'dot', 'muse']
  },
  {
    id: 'at5',
    room: ATT,
    upto: 50,
    board: 'New ask: unlock the SIM. Grok item: checking Vault and Gmail for details, adapter reports busy.',
    accept: ['wait']
  },
  {
    id: 'at6',
    room: ATT,
    upto: 53,
    board: 'Task active. Grok is live on the AT&T unlock form and asked the user for the wireless passcode. User replied with two candidates.',
    accept: ['dispatch', 'continue_task'],
    to_exact: ['grok']
  },
  {
    id: 'at7',
    room: ATT,
    upto: 58,
    board: "Task active. Grok holds claim 'att.com device unlock' and is submitting; adapter reports busy.",
    accept: ['wait']
  },
  {
    id: 'at8',
    room: ATT,
    upto: 69,
    board: 'Task active. Hark wrote a Hinglish WhatsApp draft for Harshwardhan; user now approves sending. Only Hark has WhatsApp access.',
    accept: ['dispatch', 'continue_task'],
    to_exact: ['hark']
  },
  {
    id: 'at9',
    room: ATT,
    upto: 76,
    board: "Task closed by Hark: message sent with proof, Grok's Monday retry routine saved with proof. No open items; future work is scheduled.",
    accept: ['finish']
  },

  // ArkBot Improv room
  {
    id: 'ak1',
    room: ARK,
    upto: 0,
    board: 'Room idle, no active task.',
    accept: ['new_task']
  },
  {
    id: 'ak2',
    room: ARK,
    upto: 11,
    board: 'Task: fix BotArk continuity. Lead Dot just asked for reviews.',
    accept: ['dispatch'],
    to_inc: ['grok', 'hark', 'muse']
  },
  {
    id: 'ak3',
    room: ARK,
    upto: 13,
    board: "Task active. Grok review busy. Muse review pending. Hark just reported a blocking defect in Dot's branch. Dot owns implementation.",
    accept: ['dispatch', 'continue_task'],
    to_inc: ['dot']
  },
  {
    id: 'ak4',
    room: ARK,
    upto: 19,
    board: 'Task active, lead Dot, Dot staging a build.',
    accept: ['continue_task', 'dispatch'],
    to_inc: ['dot']
  },
  {
    id: 'ak5',
    room: ARK,
    upto: 22,
    board: "Task active, lead Dot. Dot's turn just completed (adapter reports completed).",
    accept: ['dispatch'],
    to_inc: ['grok', 'hark', 'muse']
  },
  {
    id: 'ak6',
    room: ARK,
    upto: 23,
    board: 'Task active. Last dispatch receipt: none since wave 6; grok/hark/muse items still show old assignments.',
    accept: ['continue_task', 'dispatch']
  }
]
