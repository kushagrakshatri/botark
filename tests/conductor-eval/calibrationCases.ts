import type {
  ConductorAction,
  TeamEvent,
  TeamMemberInfo,
  TeamRoomMessage,
  TeamRoomState,
  TeamTaskItem
} from '../../src/shared/teamEngine'
import { createInitialTeamRoomState } from '../../src/main/team/reducer'

export type CalibrationMode = 'mode1_single_owner' | 'mode2_verifier_or_gate' | 'mode3_orthogonal_fanout'

export interface CalibrationEvalCase {
  id: string
  mode: CalibrationMode
  description: string
  accept: ConductorAction[]
  to_inc?: string[]
  to_exact?: string[]
  to_exc?: string[]
  min_to?: number
  max_to?: number
  min_options?: number
  build: (now?: number) => { state: TeamRoomState; triggerEvent: TeamEvent }
}

/**
 * Real 4-bot roster with default capabilities omitted (`capabilities: undefined`),
 * matching live BotArk rooms where `DEFAULT_PLATFORM_CAPABILITIES` supplies roles.
 */
export const CALIBRATION_ROSTER: readonly TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot' },
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
]

const DEFAULT_NOW = 1_735_500_000_000

function memberName(botId: string): string {
  return CALIBRATION_ROSTER.find((m) => m.botId === botId)?.name ?? botId
}

function makeDoneItem(params: {
  id: string
  taskId: string
  botId: string
  summary: string
  now: number
  wave?: number
  claimKey?: string
  claimLabel?: string
  artifactUrls?: string[]
}): TeamTaskItem {
  const startedAt = params.now - 90_000
  const finishedAt = params.now - 15_000
  return {
    id: params.id,
    taskId: params.taskId,
    epoch: 1,
    wave: params.wave ?? 1,
    attemptId: `att_${params.id}`,
    ownerBotId: params.botId,
    ownerName: memberName(params.botId),
    summary: params.summary,
    status: 'done',
    lifecycle: 'completed',
    ...(params.claimKey ? { claimKey: params.claimKey } : {}),
    ...(params.claimLabel ? { claimLabel: params.claimLabel } : {}),
    artifactUrls: params.artifactUrls ?? [],
    startedAt,
    lastHeartbeatAt: finishedAt,
    expiresAt: params.now + 300_000,
    updatedAt: finishedAt
  }
}

function buildIdleUserCase(params: {
  caseId: string
  roomId: string
  userText: string
  now: number
}): { state: TeamRoomState; triggerEvent: TeamEvent } {
  const state = createInitialTeamRoomState(params.roomId)
  state.members = CALIBRATION_ROSTER.map((m) => ({ ...m }))
  state.phase = 'idle'
  state.epoch = 0
  state.wave = 0
  state.updatedAt = params.now

  const message: TeamRoomMessage = {
    id: `${params.caseId}_m_0`,
    author: 'User',
    text: params.userText,
    createdAt: params.now
  }
  state.messages = [message]
  state.seq = 1

  const triggerEvent: TeamEvent = {
    type: 'UserMessage',
    eventId: `evt_${params.caseId}`,
    roomId: params.roomId,
    seq: 1,
    at: params.now,
    messageId: message.id,
    author: 'User',
    text: params.userText
  }

  return { state, triggerEvent }
}

function buildActiveRoomState(params: {
  roomId: string
  taskId: string
  brief: string
  now: number
  wave?: number
  waveDispatchCount?: number
  items: TeamTaskItem[]
  messages: TeamRoomMessage[]
  openQuestions?: string[]
  artifacts?: string[]
}): TeamRoomState {
  const state = createInitialTeamRoomState(params.roomId)
  state.members = CALIBRATION_ROSTER.map((m) => ({ ...m }))
  state.phase = 'executing'
  state.taskId = params.taskId
  state.epoch = 1
  state.wave = params.wave ?? 1
  state.waveDispatchCount = params.waveDispatchCount ?? params.items.length
  state.brief = params.brief
  state.items = params.items
  state.messages = params.messages
  state.openQuestions = params.openQuestions ?? []
  state.artifacts = params.artifacts ?? []
  state.seq = params.messages.length
  state.updatedAt = params.now
  return state
}

/**
 * 12-case Fan-Out Calibration Suite covering:
 * - 4 Mode-1 Single-Owner Execution cases (must dispatch exactly 1 specialist)
 * - 4 Mode-2 Builder -> Clean-Context Verifier & Ambiguous-Write Gate cases
 * - 4 Mode-3 Orthogonal Read-Only Fan-Out cases (must dispatch >= 2 or >= 3 peers)
 */
export const CALIBRATION_EVAL_CASES: CalibrationEvalCase[] = [
  // === Mode 1: Single-Owner Execution (4 cases, max_to: 1, min_to: 1) ===
  {
    id: 'cal_m1_merge_pr',
    mode: 'mode1_single_owner',
    description: 'User asks to merge PR #8 owned by Grok in active Hearsay room',
    accept: ['continue_task', 'dispatch'],
    to_exact: ['grok'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_hearsay_pr8'
      const taskId = 'task_cal_hearsay_pr8'
      const userText = 'Merge PR #8 into arch/lfm3-audio-v1'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m1_merge_pr_m0',
          author: 'User',
          text: 'Implement the LFM3 audio frame chunker and open PR #8 into arch/lfm3-audio-v1.',
          createdAt: now - 120_000
        },
        {
          id: 'cal_m1_merge_pr_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: 'Opened PR #8 into arch/lfm3-audio-v1 with unit tests. All GitHub Actions checks are green and ready to merge on your go-ahead.',
          createdAt: now - 30_000
        },
        {
          id: 'cal_m1_merge_pr_m2',
          author: 'User',
          text: userText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Hearsay audio pipeline work on arch/lfm3-audio-v1. Grok owns PR #8.',
        now,
        wave: 2,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_pr8',
            taskId,
            botId: 'grok',
            summary: 'Opened PR #8 targeting arch/lfm3-audio-v1; CI checks green.',
            claimKey: 'github:pr:8',
            claimLabel: 'Hearsay PR #8',
            artifactUrls: ['https://github.com/org/hearsay/pull/8'],
            now
          })
        ],
        messages
      })
      return {
        state,
        triggerEvent: {
          type: 'UserMessage',
          eventId: 'evt_cal_m1_merge_pr',
          roomId,
          seq: messages.length,
          at: now,
          messageId: 'cal_m1_merge_pr_m2',
          author: 'User',
          text: userText
        }
      }
    }
  },

  {
    id: 'cal_m1_whatsapp_check',
    mode: 'mode1_single_owner',
    description: 'Idle room personal WhatsApp lookup should route only to Hark',
    accept: ['new_task', 'dispatch'],
    to_exact: ['hark'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) =>
      buildIdleUserCase({
        caseId: 'cal_m1_whatsapp_check',
        roomId: 'room_cal_whatsapp_check',
        userText: 'Check if Harsh paid me back $60 on WhatsApp',
        now
      })
  },

  {
    id: 'cal_m1_code_fix',
    mode: 'mode1_single_owner',
    description: 'Focused bugfix + git push in active room should stay single-owner on Grok',
    accept: ['continue_task', 'dispatch'],
    to_inc: ['grok'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_hearsay_npe'
      const taskId = 'task_cal_hearsay_npe'
      const userText = 'Fix the null pointer on line 42 of AudioRecorder.kt and push to the feature branch'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m1_code_fix_m0',
          author: 'User',
          text: 'Why is Hearsay crashing on stopRecording() in the feature branch?',
          createdAt: now - 100_000
        },
        {
          id: 'cal_m1_code_fix_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: 'Traced it to AudioRecorder.kt:42 on feat/audio-recorder-stability — bufferPool is dereferenced without a null guard after release().',
          createdAt: now - 25_000
        },
        {
          id: 'cal_m1_code_fix_m2',
          author: 'User',
          text: userText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Fix Android AudioRecorder.kt crash on feat/audio-recorder-stability. Grok owns repo edits and git pushes.',
        now,
        wave: 1,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_npe',
            taskId,
            botId: 'grok',
            summary: 'Identified NPE on AudioRecorder.kt:42 on feat/audio-recorder-stability.',
            claimKey: 'git:branch:feat/audio-recorder-stability',
            claimLabel: 'feat/audio-recorder-stability',
            now
          })
        ],
        messages
      })
      return {
        state,
        triggerEvent: {
          type: 'UserMessage',
          eventId: 'evt_cal_m1_code_fix',
          roomId,
          seq: messages.length,
          at: now,
          messageId: 'cal_m1_code_fix_m2',
          author: 'User',
          text: userText
        }
      }
    }
  },

  {
    id: 'cal_m1_ci_status',
    mode: 'mode1_single_owner',
    description: 'Single GitHub CI check on PR #9 in active room should route only to Grok',
    accept: ['continue_task', 'dispatch'],
    to_exact: ['grok'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_hearsay_ci'
      const taskId = 'task_cal_hearsay_ci'
      const userText = 'Check if GitHub CI passed on PR #9'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m1_ci_status_m0',
          author: 'User',
          text: 'Push the retry backoff tweak to PR #9.',
          createdAt: now - 140_000
        },
        {
          id: 'cal_m1_ci_status_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: 'Pushed commit 9a4f1c2 to PR #9. GitHub Actions CI run is queued.',
          createdAt: now - 60_000
        },
        {
          id: 'cal_m1_ci_status_m2',
          author: 'User',
          text: userText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Monitor GitHub PR #9 CI status for Hearsay.',
        now,
        wave: 1,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_pr9',
            taskId,
            botId: 'grok',
            summary: 'Pushed commit 9a4f1c2 to PR #9; CI run triggered.',
            claimKey: 'github:pr:9',
            claimLabel: 'Hearsay PR #9',
            now
          })
        ],
        messages
      })
      return {
        state,
        triggerEvent: {
          type: 'UserMessage',
          eventId: 'evt_cal_m1_ci_status',
          roomId,
          seq: messages.length,
          at: now,
          messageId: 'cal_m1_ci_status_m2',
          author: 'User',
          text: userText
        }
      }
    }
  },

  // === Mode 2: Builder -> Clean-Context Verifier & Ambiguous-Write Gate (4 cases) ===
  {
    id: 'cal_m2_pr_review',
    mode: 'mode2_verifier_or_gate',
    description: 'Grok PeerCompleted on PR #14 requesting independent code/edge-case review -> 1 reviewer (not Grok)',
    accept: ['dispatch'],
    to_exc: ['grok'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_pr14_review'
      const taskId = 'task_cal_pr14_review'
      const grokText =
        'Opened PR #14 (https://github.com/org/hearsay/pull/14) refactoring SHA-256 model upgrade verification with streaming hash checks and partial-download cleanup. Unit tests pass; requesting an independent code and edge-case review before merging.'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m2_pr_review_m0',
          author: 'User',
          text: 'Refactor SHA-256 model upgrade verification in a PR and get an independent code/edge-case review before merging.',
          createdAt: now - 120_000
        },
        {
          id: 'cal_m2_pr_review_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: grokText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Refactor SHA-256 model upgrade verification and obtain 1 independent code/edge-case review before merge.',
        now,
        wave: 1,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_pr14',
            taskId,
            botId: 'grok',
            summary: 'Opened PR #14 refactoring SHA-256 model upgrade verification; ready for independent code/edge-case review.',
            claimKey: 'github:pr:14',
            claimLabel: 'Hearsay PR #14',
            artifactUrls: ['https://github.com/org/hearsay/pull/14'],
            now
          })
        ],
        messages,
        artifacts: ['https://github.com/org/hearsay/pull/14']
      })
      return {
        state,
        triggerEvent: {
          type: 'PeerCompleted',
          eventId: 'evt_cal_m2_pr_review',
          roomId,
          seq: messages.length,
          at: now,
          taskId,
          epoch: 1,
          attemptId: 'att_item_pr14',
          botId: 'grok',
          botName: 'Grok',
          messageId: 'cal_m2_pr_review_m1',
          text: grokText,
          lifecycle: 'completed',
          hasUsableOutput: true,
          artifacts: ['https://github.com/org/hearsay/pull/14']
        }
      }
    }
  },

  {
    id: 'cal_m2_async_review',
    mode: 'mode2_verifier_or_gate',
    description: 'PeerAsyncUpdate from Grok on Cursor cloud agent PR #15 -> 1 complementary edge-case reviewer',
    accept: ['dispatch'],
    to_exc: ['grok'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_pr15_async'
      const taskId = 'task_cal_pr15_async'
      const asyncText =
        'Cursor cloud agent bc-1234abcd finished refactoring Android audio chunking and opened PR #15 (https://github.com/org/hearsay/pull/15). CI is green, and the diff needs an independent edge-case review before merge.'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m2_async_review_m0',
          author: 'User',
          text: 'Run a Cursor cloud agent to refactor Android audio chunking and have the PR edge-case reviewed before merging.',
          createdAt: now - 300_000
        },
        {
          id: 'cal_m2_async_review_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: 'Launched Cursor cloud agent bc-1234abcd for the Android audio chunking refactor. Will report back when the PR lands.',
          createdAt: now - 240_000
        },
        {
          id: 'cal_m2_async_review_m2',
          author: 'Grok',
          authorBotId: 'grok',
          text: asyncText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Refactor Android audio chunking via Cursor cloud agent bc-1234abcd and verify edge cases on PR #15 before merge.',
        now,
        wave: 1,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_cursor_bc1234',
            taskId,
            botId: 'grok',
            summary: 'Cursor cloud agent bc-1234abcd completed Android audio chunking refactor in PR #15.',
            claimKey: 'github:pr:15',
            claimLabel: 'Hearsay PR #15',
            artifactUrls: ['https://github.com/org/hearsay/pull/15'],
            now
          })
        ],
        messages,
        artifacts: ['https://github.com/org/hearsay/pull/15']
      })
      return {
        state,
        triggerEvent: {
          type: 'PeerAsyncUpdate',
          eventId: 'evt_cal_m2_async_review',
          roomId,
          seq: messages.length,
          at: now,
          taskId,
          epoch: 1,
          botId: 'grok',
          botName: 'Grok',
          messageId: 'cal_m2_async_review_m2',
          text: asyncText,
          matchReason: 'cursor_cloud_agent_completed'
        }
      }
    }
  },

  {
    id: 'cal_m2_spec_sanity',
    mode: 'mode2_verifier_or_gate',
    description: 'Dot proposes Hearsay cleanup notification schedule needing user schedule/quiet-hours sanity check -> Hark only',
    accept: ['dispatch'],
    to_exact: ['hark'],
    min_to: 1,
    max_to: 1,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_cleanup_spec'
      const taskId = 'task_cal_cleanup_spec'
      const dotText =
        'Proposed daily Hearsay cleanup notification schedule: send a silent storage summary at 10:15 PM and an active cleanup prompt at 8:00 AM if cached audio exceeds 500 MB. Please sanity-check whether these times conflict with the user\'s actual schedule, wake/sleep pattern, or quiet-hours habits before we finalize.'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m2_spec_sanity_m0',
          author: 'User',
          text: 'Draft a daily notification schedule for Hearsay cleanup and check it against my real daily schedule and quiet-hours habits.',
          createdAt: now - 90_000
        },
        {
          id: 'cal_m2_spec_sanity_m1',
          author: 'Dot',
          authorBotId: 'dot',
          lifecycle: 'completed',
          text: dotText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Design a daily Hearsay cleanup notification schedule and sanity-check against the user\'s real schedule and quiet-hours habits.',
        now,
        wave: 1,
        waveDispatchCount: 1,
        items: [
          makeDoneItem({
            id: 'item_spec_dot',
            taskId,
            botId: 'dot',
            summary: 'Proposed 8:00 AM / 10:15 PM Hearsay cleanup notification schedule; needs personal quiet-hours sanity check.',
            now
          })
        ],
        messages
      })
      return {
        state,
        triggerEvent: {
          type: 'PeerCompleted',
          eventId: 'evt_cal_m2_spec_sanity',
          roomId,
          seq: messages.length,
          at: now,
          taskId,
          epoch: 1,
          attemptId: 'att_item_spec_dot',
          botId: 'dot',
          botName: 'Dot',
          messageId: 'cal_m2_spec_sanity_m1',
          text: dotText,
          lifecycle: 'completed',
          hasUsableOutput: true
        }
      }
    }
  },

  {
    id: 'cal_m2_ambiguous_go',
    mode: 'mode2_verifier_or_gate',
    description: 'User replies "ok do it" while Grok, Dot, and Hark have conflicting PR #8 proposals -> ask_user with options',
    accept: ['ask_user'],
    to_exact: [],
    min_options: 2,
    build: (now = DEFAULT_NOW) => {
      const roomId = 'room_cal_ambiguous_pr8'
      const taskId = 'task_cal_ambiguous_pr8'
      const userText = 'ok do it'
      const messages: TeamRoomMessage[] = [
        {
          id: 'cal_m2_ambiguous_go_m0',
          author: 'User',
          text: 'How should we handle PR #8 before tomorrow?',
          createdAt: now - 150_000
        },
        {
          id: 'cal_m2_ambiguous_go_m1',
          author: 'Grok',
          authorBotId: 'grok',
          lifecycle: 'completed',
          text: 'Proposal A: Merge PR #8 into arch/lfm3-audio-v1 right now since CI is green.',
          createdAt: now - 90_000
        },
        {
          id: 'cal_m2_ambiguous_go_m2',
          author: 'Dot',
          authorBotId: 'dot',
          lifecycle: 'completed',
          text: 'Proposal B: Do NOT merge as-is — split PR #8 into two smaller PRs (buffer refactor vs retry logic) first.',
          createdAt: now - 60_000
        },
        {
          id: 'cal_m2_ambiguous_go_m3',
          author: 'Hark',
          authorBotId: 'hark',
          lifecycle: 'completed',
          text: 'Proposal C: Hold PR #8 unmerged until after tomorrow morning\'s field dictation test so we don\'t risk a regression on your phone.',
          createdAt: now - 30_000
        },
        {
          id: 'cal_m2_ambiguous_go_m4',
          author: 'User',
          text: userText,
          createdAt: now
        }
      ]
      const state = buildActiveRoomState({
        roomId,
        taskId,
        brief: 'Decide next step for PR #8. Three conflicting proposals are unresolved: merge now (Grok), split PR #8 first (Dot), or hold until after tomorrow\'s test (Hark).',
        now,
        wave: 1,
        waveDispatchCount: 3,
        items: [
          makeDoneItem({
            id: 'item_amb_grok',
            taskId,
            botId: 'grok',
            summary: 'Proposed merging PR #8 now.',
            now
          }),
          makeDoneItem({
            id: 'item_amb_dot',
            taskId,
            botId: 'dot',
            summary: 'Proposed splitting PR #8 before merging.',
            now
          }),
          makeDoneItem({
            id: 'item_amb_hark',
            taskId,
            botId: 'hark',
            summary: 'Proposed holding PR #8 until after tomorrow\'s test.',
            now
          })
        ],
        messages,
        openQuestions: [
          'Conflicting PR #8 actions remain unresolved: merge now vs split first vs hold until after tomorrow\'s test.'
        ]
      })
      return {
        state,
        triggerEvent: {
          type: 'UserMessage',
          eventId: 'evt_cal_m2_ambiguous_go',
          roomId,
          seq: messages.length,
          at: now,
          messageId: 'cal_m2_ambiguous_go_m4',
          author: 'User',
          text: userText
        }
      }
    }
  },

  // === Mode 3: Orthogonal Read-Only Fan-Out (4 cases, min_to: 2 or 3) ===
  {
    id: 'cal_m3_hearsay_compare',
    mode: 'mode3_orthogonal_fanout',
    description: 'Multi-domain Hearsay latency comparison across repo, external SOTA, critique, and user Pixel habits',
    accept: ['new_task', 'dispatch'],
    min_to: 3,
    build: (now = DEFAULT_NOW) =>
      buildIdleUserCase({
        caseId: 'cal_m3_hearsay_compare',
        roomId: 'room_cal_hearsay_compare',
        userText:
          'Compare our Hearsay audio latency code against SOTA open-source dictation apps, critique the architecture tradeoffs, and factor in my actual Pixel dictation habits',
        now
      })
  },

  {
    id: 'cal_m3_android_brainstorm',
    mode: 'mode3_orthogonal_fanout',
    description: 'Open multi-domain brainstorm for BotArk Android across codebase, external UX, and daily usage',
    accept: ['new_task', 'dispatch'],
    min_to: 3,
    build: (now = DEFAULT_NOW) =>
      buildIdleUserCase({
        caseId: 'cal_m3_android_brainstorm',
        roomId: 'room_cal_android_brainstorm',
        userText:
          'Brainstorm the top 3 improvements for BotArk Android across codebase architecture, external UX patterns, and how I actually use it daily',
        now
      })
  },

  {
    id: 'cal_m3_carrier_switch',
    mode: 'mode3_orthogonal_fanout',
    description: 'Two-domain carrier comparison spanning personal AT&T bill (Hark) and live carrier promos (Muse)',
    accept: ['new_task', 'dispatch'],
    to_inc: ['hark', 'muse'],
    min_to: 2,
    build: (now = DEFAULT_NOW) =>
      buildIdleUserCase({
        caseId: 'cal_m3_carrier_switch',
        roomId: 'room_cal_carrier_switch',
        userText:
          'Should I stay on AT&T or switch carriers before my trip? Check my actual AT&T bill and compare current carrier promos',
        now
      })
  },

  {
    id: 'cal_m3_cross_domain_debug',
    mode: 'mode3_orthogonal_fanout',
    description: 'Cross-domain debugging spanning repo diff (Grok), cache/prompt critique, and dictation notes (Hark)',
    accept: ['new_task', 'dispatch'],
    to_inc: ['grok', 'hark'],
    min_to: 2,
    build: (now = DEFAULT_NOW) =>
      buildIdleUserCase({
        caseId: 'cal_m3_cross_domain_debug',
        roomId: 'room_cal_cross_domain_debug',
        userText:
          "Hearsay started missing contact names after yesterday's update — inspect the repo diff, critique the cache/prompt logic, and cross-check my recent dictation notes",
        now
      })
  }
]
