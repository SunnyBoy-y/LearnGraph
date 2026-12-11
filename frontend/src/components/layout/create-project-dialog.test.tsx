import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadFile, linkFileToProject } from '@/api/files'
import { CreateProjectDialog } from './create-project-dialog'

vi.mock('@/api/files', () => ({ uploadFile: vi.fn(), linkFileToProject: vi.fn() }))

function setup() {
  const onCreate = vi.fn().mockResolvedValue('project-1')
  const onCreated = vi.fn()
  const onClose = vi.fn()
  render(<CreateProjectDialog onCreate={onCreate} onCreated={onCreated} onClose={onClose} />)
  fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '  网络复习  ' } })
  return { onCreate, onCreated, onClose }
}

describe('create project dialog', () => {
  beforeEach(() => { vi.resetAllMocks(); vi.mocked(linkFileToProject).mockResolvedValue({} as never) })

  it('creates a trimmed project without requiring files', async () => {
    const { onCreate, onCreated, onClose } = setup()
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledWith('网络复习')
    expect(uploadFile).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('deduplicates selected files, supports removal, and links every upload to the project', async () => {
    const { onCreated } = setup()
    const first = new File(['a'], 'notes.md')
    const second = new File(['b'], 'lesson.pdf')
    const input = screen.getByLabelText('导入项目文件')
    fireEvent.change(input, { target: { files: [first, second] } })
    fireEvent.change(input, { target: { files: [first] } })
    expect(screen.getAllByText('notes.md')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '移除文件 lesson.pdf' }))
    vi.mocked(uploadFile).mockResolvedValue({ id: 'file-1' } as never)
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalled())
    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(linkFileToProject).toHaveBeenCalledWith('file-1', 'project-1')
  })

  it('retries linking without recreating the project or re-uploading completed files', async () => {
    const { onCreate, onCreated } = setup()
    const files = [new File(['a'], 'one.md'), new File(['b'], 'two.md')]
    fireEvent.change(screen.getByLabelText('导入项目文件'), { target: { files } })
    vi.mocked(uploadFile).mockResolvedValueOnce({ id: 'file-1' } as never).mockResolvedValueOnce({ id: 'file-2' } as never)
    vi.mocked(linkFileToProject).mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('网络错误')).mockResolvedValueOnce({} as never)
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await screen.findByRole('alert')
    expect(onCreated).not.toHaveBeenCalled()
    expect(screen.queryByText('one.md')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(uploadFile).toHaveBeenCalledTimes(2)
    expect(linkFileToProject).toHaveBeenLastCalledWith('file-2', 'project-1')
  })

  it('keeps the form open on creation failure and blocks duplicate submissions while pending', async () => {
    const { onCreate, onClose } = setup()
    let reject!: (reason: Error) => void
    onCreate.mockImplementationOnce(() => new Promise((_resolve, failure) => { reject = failure }))
    const form = screen.getByRole('textbox', { name: '项目名称' }).closest('form')!
    fireEvent.submit(form)
    fireEvent.submit(form)
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    reject(new Error('创建失败'))
    await screen.findByRole('alert')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveValue('  网络复习  ')
  })
})
