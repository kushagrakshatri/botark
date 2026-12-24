import type { ReactNode } from 'react'
import { Copy, FileBraces, FileText } from 'lucide-react'
import type { TranscriptDocument, TranscriptExportFormat } from '@shared/transcriptExport'
import { ArkExportDocSvg } from '@/components/ui/ArkGlyphs'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { useT } from '@/lib/i18n'
import { copyTranscriptMarkdown, saveTranscript } from '@/services/transcriptExport'
import { usePrefsStore } from '@/store/prefsStore'

export interface TranscriptExportMenuProps {
  /** Build the transcript lazily when an action runs so header renders stay cheap. */
  getDocument: () => TranscriptDocument | null
  /** Extra items rendered below a separator (e.g. "Share conversation"). */
  children?: ReactNode
  disabled?: boolean
}

/** Header dropdown shared by bot chats, local collaboration rooms, and PeerSync rooms. */
export function TranscriptExportMenu({ getDocument, children, disabled = false }: TranscriptExportMenuProps) {
  const t = useT()
  const locale = usePrefsStore((s) => s.locale)

  const runSave = (format: TranscriptExportFormat) => {
    const doc = getDocument()
    if (doc) void saveTranscript(doc, format, locale)
  }

  const runCopy = () => {
    const doc = getDocument()
    if (doc) void copyTranscriptMarkdown(doc, locale)
  }

  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('Export conversation')} disabled={disabled}>
          <ArkExportDocSvg />
        </IconButton>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem onSelect={() => runSave('md')}>
          <FileText aria-hidden />
          {t('Export as Markdown (.md)')}
        </MenuItem>
        <MenuItem onSelect={() => runSave('json')}>
          <FileBraces aria-hidden />
          {t('Export as JSON (.json)')}
        </MenuItem>
        <MenuItem onSelect={runCopy}>
          <Copy aria-hidden />
          {t('Copy as Markdown')}
        </MenuItem>
        {children ? (
          <>
            <MenuSeparator />
            {children}
          </>
        ) : null}
      </MenuContent>
    </Menu>
  )
}
