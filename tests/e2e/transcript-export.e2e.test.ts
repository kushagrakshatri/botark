import { mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import {
  TRANSCRIPT_EXPORT_CHANNEL,
  type TranscriptExportSaveRequest,
  type TranscriptExportSaveResult
} from '@shared/transcriptExport'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import { registerTranscriptExportIpc } from '@main/transcriptExportIpc'
import { buildBotTranscript, buildPeerRoomTranscript, buildRoomTranscript } from '@/lib/conversationExport'
import { usePrefsStore } from '@/store/prefsStore'
import { useToastStore } from '@/store/toastStore'
import { copyTranscriptMarkdown, saveTranscript } from '@/services/transcriptExport'
import type { CollabRoom } from '@/rooms/model'
import type { Bot, ChatMessage } from '@/types'

const AT = Date.UTC(2026, 10, 27, 8, 35, 0)

const bot: Bot = {
  id: 'bot-1',
  name: 'Hermes Reviewer',
  emoji: '✦',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-secret'],
  activeAccountId: 'acc-secret',
  activeSessionId: 'sess-secret',
  memory: [],
  notes: '',
  createdAt: AT,
  unread: 0
}

const botMessages: ChatMessage[] = [
  {
    id: 'm1',
    botId: 'bot-1',
    accountId: 'acc-secret',
    role: 'user',
    text: 'Summarize the patch.\n```ts\nconst x = 1\n```',
    createdAt: AT,
    attachments: [{ id: 'a1', name: 'diff.patch', size: 120, mimeType: 'text/plain', dataBase64: 'SECRET_BASE64_BLOB' }]
  },
  {
    id: 'm2',
    botId: 'bot-1',
    accountId: 'acc-secret',
    role: 'bot',
    text: 'Looks good —  LGTM.',
    createdAt: AT + 5_000,
    tools: [
      { id: 't1', name: 'read_file', status: 'completed', summary: '2 files' },
      { id: 't2', name: 'request_secret', status: 'completed', summary: 'OPENAI_API_KEY' }
    ],
    media: [{ kind: 'image', path: '/home/vm/private/diagram.png' }]
  }
]

const room: CollabRoom = {
  id: 'room-1',
  title: 'Release / Room',
  mode: 'auto',
  limit: 4,
  brief: 'Ship review',
  finalId: 'r-final',
  members: [
    { botId: 'bot-1', accountId: 'acc-secret', platform: 'hermes', name: 'Hermes Reviewer', cursor: 9, sessionId: 'sess-secret' },
    { botId: 'bot-2', accountId: 'acc-two', platform: 'dot', name: 'Dot Critic', cursor: 3, hermesSessionKey: 'hk-secret' }
  ],
  messages: [
    { id: 'r0', author: 'Tool', text: '[TOOL] internal call', createdAt: AT - 1 },
    { id: 'r1', author: 'User', text: 'Please review the release plan', createdAt: AT },
    { id: 'r2', author: 'Dot Critic', authorBotId: 'bot-2', text: 'Risk: rollback script untested.', createdAt: AT + 1_000 },
    {
      id: 'r-final',
      author: 'Hermes Reviewer',
      authorBotId: 'bot-1',
      text: '[FINAL] Approved with rollback note.',
      final: true,
      createdAt: AT + 2_000,
      references: [{ label: 'Dot Critic', text: '```sh\n./rollback.sh\n```' }],
      mediaSource: { accountId: 'acc-secret', platform: 'hermes', sessionId: 'sess-secret' }
    }
  ]
}

const peerRoom: Pick<PeerRoomView, 'title' | 'members' | 'bots'> = {
  title: '跨设备评审',
  members: [
    { peerId: '1111222233334444', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true },
    { peerId: '5555666677778888', role: 'member', joinedEpoch: 1, label: 'Lin', linked: true }
  ],
  bots: [{ botRef: 'botref-secret', ownerPeerId: '1111222233334444', certId: 'cert-secret', displayName: 'Gemini 纪要员' }]
}

const peerMessages: PeerRoomMessageView[] = [
  { id: 'p1', roomId: 'pr-1', epoch: 2, lamport: 1, from: '1111222233334444', body: '请审阅草案', at: AT, direction: 'out' },
  { id: 'p2', roomId: 'pr-1', epoch: 2, lamport: 2, from: '5555666677778888', body: '收到，马上看', at: AT + 1_000, direction: 'in' },
  {
    id: 'p3',
    roomId: 'pr-1',
    epoch: 2,
    lamport: 3,
    from: '1111222233334444',
    botName: 'Gemini 纪要员',
    body: '已整理 3 条结论',
    at: AT + 2_000,
    direction: 'in',
    certId: 'cert-secret'
  }
]

describe('E2E: transcript export (Markdown / JSON) & copy as Markdown', () => {
  let dir: string
  const clipboard: string[] = []
  const initialLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    electronHarness.reset()
    const win = electronHarness.ensurePrimaryWindow()
    registerTranscriptExportIpc(() => win as unknown as Electron.BrowserWindow)
    dir = mkdtempSync(join(tmpdir(), 'botark-e2e-export-'))
    clipboard.length = 0
    useToastStore.getState().clear()
    usePrefsStore.setState({ locale: 'en' })
    vi.stubGlobal('window', {
      electron: {
        platform: 'darwin',
        transcriptExport: {
          save: (request: TranscriptExportSaveRequest) =>
            electronHarness.invokeIpc<TranscriptExportSaveResult>(TRANSCRIPT_EXPORT_CHANNEL, request)
        }
      }
    })
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          clipboard.push(text)
        }
      }
    })
  })

  afterEach(() => {
    useToastStore.getState().clear()
    usePrefsStore.setState({ locale: initialLocale })
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  })

  it('exports a bot conversation to Markdown via the native save dialog without secrets or base64 blobs', async () => {
    const target = join(dir, 'review-notes')
    electronHarness.showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: target })

    const outcome = await saveTranscript(
      buildBotTranscript(bot, 'Hermes', botMessages, 'en', new Date(AT)),
      'md',
      'en'
    )

    expect(outcome).toEqual({ status: 'saved', filename: 'review-notes.md' })
    expect(electronHarness.showSaveDialogMock.mock.calls[0]?.[1]).toMatchObject({
      defaultPath: 'Hermes-Reviewer-Hermes.md'
    })
    const written = readFileSync(join(dir, 'review-notes.md'), 'utf8')
    expect(written).toContain('# Hermes Reviewer (Hermes)')
    expect(written).toContain('```ts\nconst x = 1\n```')
    expect(written).toContain('- [Attachment: diff.patch]')
    expect(written).toContain('- [Image]')
    expect(written).toContain('- read_file (completed) — 2 files')
    for (const secret of ['SECRET_BASE64_BLOB', 'acc-secret', 'sess-secret', 'request_secret', '/home/vm/private']) {
      expect(written).not.toContain(secret)
    }
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'success',
      text: 'Transcript saved to review-notes.md'
    })
  })

  it('exports a multi-member collaboration room to whitelisted JSON that round-trips', async () => {
    const target = join(dir, 'release.exe')
    electronHarness.showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: target })

    const outcome = await saveTranscript(buildRoomTranscript(room, 'en', new Date(AT)), 'json', 'en')

    expect(outcome).toEqual({ status: 'saved', filename: 'release.json' })
    const raw = readFileSync(join(dir, 'release.json'), 'utf8')
    const parsed = JSON.parse(raw)
    expect(parsed.kind).toBe('room')
    expect(parsed.participants.map((p: { name: string }) => p.name)).toEqual(['Me', 'Hermes Reviewer', 'Dot Critic'])
    expect(parsed.messages).toHaveLength(3)
    expect(parsed.messages[2]).toMatchObject({
      sender: 'Hermes Reviewer',
      final: true,
      text: 'Approved with rollback note.',
      references: [{ label: 'Dot Critic', text: '```sh\n./rollback.sh\n```' }]
    })
    for (const forbidden of ['[TOOL]', 'sess-secret', 'hk-secret', 'acc-secret', 'mediaSource', 'cursor']) {
      expect(raw).not.toContain(forbidden)
    }
  })

  it('exports a locally displayed PeerSync room transcript read-only and copies Markdown to the clipboard', async () => {
    const target = join(dir, 'peer-room.md')
    electronHarness.showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: target })
    const doc = buildPeerRoomTranscript(peerRoom, peerMessages, 'en', new Date(AT))

    const saved = await saveTranscript(doc, 'md', 'en')
    expect(saved.status).toBe('saved')
    const written = readFileSync(target, 'utf8')
    expect(written).toContain('# 跨设备评审')
    expect(written).toContain('Participants: Me, Ada, Lin, Gemini 纪要员')
    expect(written).toContain('### Gemini 纪要员 ·')
    expect(written).toContain('已整理 3 条结论')
    for (const forbidden of ['cert-secret', 'botref-secret', 'lamport']) {
      expect(written).not.toContain(forbidden)
    }

    const copied = await copyTranscriptMarkdown(doc, 'en')
    expect(copied.ok).toBe(true)
    expect(clipboard).toEqual([written])
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ kind: 'success', text: 'Copied Markdown' })
  })

  it('reports cancel and write failures with localized toasts and leaves no temp files', async () => {
    usePrefsStore.setState({ locale: 'zh' })
    electronHarness.showSaveDialogMock.mockResolvedValueOnce({ canceled: true, filePath: undefined })
    const doc = buildBotTranscript(bot, 'Hermes', botMessages, 'zh', new Date(AT))

    expect(await saveTranscript(doc, 'md', 'zh')).toEqual({ status: 'canceled' })
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ kind: 'info', text: '已取消导出' })
    expect(readdirSync(dir)).toEqual([])

    const blocked = join(dir, 'blocked.md')
    mkdirSync(blocked)
    electronHarness.showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: blocked })
    const failed = await saveTranscript(doc, 'md', 'zh')
    expect(failed.status).toBe('failed')
    const last = useToastStore.getState().toasts.at(-1)
    expect(last?.kind).toBe('error')
    expect(last?.text).toContain('无法导出对话记录：')
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})
