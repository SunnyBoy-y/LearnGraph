import { useState } from 'react'
import { Download, FileText, FileType2 } from 'lucide-react'
import { apiClient } from '@/api/client'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { downloadBlobInBrowser } from '@/lib/browser-download'
import { saveBlobViaNative } from '@/lib/native-download'
import { tx } from '@/lib/i18n'
import { toast } from '@/lib/notifications'

export type NoteExportFormat = 'pdf' | 'docx'

export function noteExportFilename(title: string | undefined, format: NoteExportFormat): string {
  const stem = (title || '').trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '')
  return `${(stem || tx('学习笔记', 'Study Note')).slice(0, 120)}.${format}`
}

export async function downloadStudyNote(noteId: string, title: string | undefined, format: NoteExportFormat): Promise<void> {
  const endpoint = `/study-notes/${encodeURIComponent(noteId)}/export?format=${format}`
  const filename = noteExportFilename(title, format)
  const blob = await apiClient.getBlob(endpoint)
  if (!await saveBlobViaNative(blob, filename)) {
    downloadBlobInBrowser(blob, filename, 10_000)
  }
}

type ExportMenuProps = {
  noteId: string
  getTitle: () => string | undefined
  disabled?: boolean
  beforeExport?: () => Promise<boolean>
  showLabel?: boolean
}

export function ExportNoteMenu({ noteId, getTitle, disabled, beforeExport, showLabel }: ExportMenuProps) {
  const [exporting, setExporting] = useState(false)

  async function handleExport(format: NoteExportFormat) {
    if (exporting || disabled) return
    setExporting(true)
    try {
      if (beforeExport && !await beforeExport()) return
      await downloadStudyNote(noteId, getTitle(), format)
    } catch (error) {
      toast.error(error as Error)
    } finally {
      setExporting(false)
    }
  }

  const label = exporting ? tx('正在导出…', 'Exporting…') : tx('下载', 'Download')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={tx('下载笔记 (PDF / DOCX)', 'Download note (PDF / DOCX)')}
          aria-label={tx('下载笔记', 'Download note')}
          disabled={disabled || exporting}
        >
          <Download />
          {showLabel && <span>{label}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="z-[120] w-max min-w-48">
        <DropdownMenuItem className="whitespace-nowrap" disabled={exporting} onSelect={() => void handleExport('pdf')}>
          <FileText className="rounded-[3px] bg-[#f9eae9] text-[#9c413e]" />
          <span>{tx('导出为 PDF (.pdf)', 'Export as PDF (.pdf)')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem className="whitespace-nowrap" disabled={exporting} onSelect={() => void handleExport('docx')}>
          <FileType2 className="rounded-[3px] bg-[#eaf1fa] text-[#315f9b]" />
          <span>{tx('导出为 Word (.docx)', 'Export as Word (.docx)')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
