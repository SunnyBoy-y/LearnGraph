import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { downloadBlobInBrowser } from '@/lib/browser-download'
import { saveBlobViaNative } from '@/lib/native-download'
import { ExportNoteMenu, noteExportFilename } from './export'

vi.mock('@/api/client', () => ({
  apiClient: {
    getBlob: vi.fn(),
  },
}))
vi.mock('@/lib/browser-download', () => ({
  downloadBlobInBrowser: vi.fn(),
}))
vi.mock('@/lib/native-download', () => ({
  saveBlobViaNative: vi.fn(async () => false),
}))

describe('ExportNoteMenu', () => {
  beforeEach(() => {
    vi.mocked(apiClient.getBlob).mockReset()
    vi.mocked(downloadBlobInBrowser).mockReset()
    vi.mocked(saveBlobViaNative).mockReset().mockResolvedValue(false)
  })

  it('sanitizes export filenames', () => {
    expect(noteExportFilename('高数/第一章: 极限', 'pdf')).toBe('高数_第一章_ 极限.pdf')
    expect(noteExportFilename('', 'docx')).toMatch(/\.(docx)$/)
  })

  it('downloads PDF and DOCX when selected from menu', async () => {
    const user = userEvent.setup()
    const pdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const docxBlob = new Blob(['PK'], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    vi.mocked(apiClient.getBlob).mockResolvedValueOnce(pdfBlob).mockResolvedValueOnce(docxBlob)
    const beforeExport = vi.fn(async () => true)

    render(<ExportNoteMenu noteId="note-1" getTitle={() => '线性代数笔记'} beforeExport={beforeExport} />)

    await user.click(screen.getByRole('button', { name: /下载笔记|Download note/ }))
    await user.click(await screen.findByText(/PDF \(\.pdf\)/))

    await waitFor(() => expect(downloadBlobInBrowser).toHaveBeenCalledWith(pdfBlob, '线性代数笔记.pdf', 10_000))
    expect(beforeExport).toHaveBeenCalledTimes(1)
    expect(apiClient.getBlob).toHaveBeenCalledWith('/study-notes/note-1/export?format=pdf')

    await user.click(screen.getByRole('button', { name: /下载笔记|Download note/ }))
    await user.click(await screen.findByText(/Word \(\.docx\)/))

    await waitFor(() => expect(downloadBlobInBrowser).toHaveBeenCalledWith(docxBlob, '线性代数笔记.docx', 10_000))
    expect(apiClient.getBlob).toHaveBeenCalledWith('/study-notes/note-1/export?format=docx')
  })

  it('aborts download if beforeExport returns false', async () => {
    const user = userEvent.setup()
    const beforeExport = vi.fn(async () => false)

    render(<ExportNoteMenu noteId="note-2" getTitle={() => '笔记'} beforeExport={beforeExport} />)

    await user.click(screen.getByRole('button', { name: /下载笔记|Download note/ }))
    await user.click(await screen.findByText(/PDF \(\.pdf\)/))

    await waitFor(() => expect(beforeExport).toHaveBeenCalledTimes(1))
    expect(apiClient.getBlob).not.toHaveBeenCalled()
    expect(downloadBlobInBrowser).not.toHaveBeenCalled()
  })
})
