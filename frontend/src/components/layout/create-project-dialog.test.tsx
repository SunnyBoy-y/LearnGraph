import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadFile, linkFileToProject } from '@/api/files'
import { CreateProjectDialog } from './create-project-dialog'
import { fetchDeploymentProfile } from '@/api/deployment'
import { chooseProjectDirectory } from '@/api/workflow'

vi.mock('@/api/files', () => ({ uploadFile: vi.fn(), linkFileToProject: vi.fn() }))
vi.mock('@/api/deployment', () => ({ fetchDeploymentProfile: vi.fn() }))
vi.mock('@/api/workflow', () => ({ chooseProjectDirectory: vi.fn() }))

async function setup(desktop = false) {
  const onCreate = vi.fn().mockResolvedValue('project-1')
  const onCreated = vi.fn()
  const onClose = vi.fn()
  render(<CreateProjectDialog onCreate={onCreate} onCreated={onCreated} onClose={onClose} />)
  if (desktop) {
    await screen.findByRole('textbox', { name: '项目目录' })
  } else {
    fireEvent.change(await screen.findByRole('textbox', { name: '项目名称' }), { target: { value: '  网络复习  ' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '确认新建项目' })).toBeEnabled())
  }
  return { onCreate, onCreated, onClose }
}

describe('create project dialog', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ deployment_profile: 'self_hosted_team' } as never)
  })

  it('creates a trimmed project without requiring files', async () => {
    const { onCreate, onCreated, onClose } = await setup()
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledWith('网络复习')
    expect(uploadFile).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('uses the shared compact dialog with only a required name on the web', async () => {
    await setup()
    expect(screen.getByRole('dialog')).toHaveClass('create-project-dialog')
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(screen.getByRole('textbox', { name: '项目名称' })).toBeRequired()
    expect(screen.queryByLabelText('导入项目文件')).not.toBeInTheDocument()
    expect(document.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByRole('button', { name: '选择文件', exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText('项目文件')).not.toBeInTheDocument()
    expect(screen.queryByText('可选')).not.toBeInTheDocument()
    expect(screen.queryByText(/添加项目资料/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()
    expect(uploadFile).not.toHaveBeenCalled()
    expect(linkFileToProject).not.toHaveBeenCalled()
  })

  it('retries a failed web creation without any file operations', async () => {
    const { onCreate, onCreated } = await setup()
    onCreate.mockRejectedValueOnce(new Error('网络错误'))
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    expect(await screen.findByRole('alert')).not.toHaveTextContent('导入')
    expect(onCreated).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledTimes(2)
    expect(onCreate).toHaveBeenLastCalledWith('网络复习')
    expect(uploadFile).not.toHaveBeenCalled()
    expect(linkFileToProject).not.toHaveBeenCalled()
  })

  it('retries opening an already created project without creating it twice', async () => {
    const { onCreate, onCreated, onClose } = await setup()
    onCreated.mockImplementationOnce(() => { throw new Error('暂时无法切换项目') })
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('项目已创建，请重试打开。')
    expect(screen.queryByText('继续导入')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试打开项目' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onCreate).toHaveBeenCalledExactlyOnceWith('网络复习')
    expect(onCreated).toHaveBeenCalledTimes(2)
    expect(uploadFile).not.toHaveBeenCalled()
    expect(linkFileToProject).not.toHaveBeenCalled()
  })

  it('keeps the form open on creation failure and blocks duplicate submissions while pending', async () => {
    const { onCreate, onClose } = await setup()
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

  it('does not offer local folders on the web', async () => {
    await setup()
    expect(screen.queryByRole('textbox', { name: '项目目录' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '选择文件夹' })).not.toBeInTheDocument()
  })

  it('shows a macOS example and submits the actual folder returned by the picker', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ native_runtime: 'macos', native_project_directories: true } as never)
    const { onCreate } = await setup(true)
    const field = screen.getByRole('textbox', { name: '项目目录' })
    expect(field).toHaveAttribute('placeholder', '~/Documents/LearnGraph')
    expect(field).toHaveValue('')
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()

    const path = '/Users/lin/Documents/我的项目/网络 复习'
    vi.mocked(chooseProjectDirectory).mockResolvedValue({ path })
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }))
    await waitFor(() => expect(field).toHaveValue(path))
    expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveValue('网络 复习')
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledExactlyOnceWith('网络 复习', path))
  })

  it('sends an absolute Windows project path and retains it after failure', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ native_runtime: 'windows', native_project_directories: true } as never)
    const { onCreate, onCreated } = await setup(true)
    expect(screen.getByRole('textbox', { name: '项目目录' })).toHaveAttribute('placeholder', 'C:\\Projects\\LearnGraph')
    const path = 'D:\\Projects\\网络复习'
    fireEvent.change(screen.getByRole('textbox', { name: '项目目录' }), { target: { value: ` ${path} ` } })
    onCreate.mockRejectedValueOnce(new Error('目录不可用'))
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await screen.findByRole('alert')
    expect(onCreated).not.toHaveBeenCalled()
    expect(onCreate).toHaveBeenCalledWith('网络复习', path)
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledTimes(2)
  })

  it('requires only a folder on desktop and never offers or uploads individual files', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ native_project_directories: true } as never)
    const { onCreate, onCreated } = await setup(true)
    expect(screen.getAllByRole('textbox')).toHaveLength(2)
    expect(screen.getByRole('textbox', { name: '项目名称' })).not.toBeRequired()
    expect(screen.getByRole('textbox', { name: '项目目录' })).toBeRequired()
    expect(screen.getByRole('textbox', { name: '项目目录' })).toHaveAttribute('placeholder', '选择或输入项目目录')
    expect(screen.getByRole('textbox', { name: '项目目录' }).compareDocumentPosition(screen.getByRole('textbox', { name: '项目名称' })) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(screen.getByRole('button', { name: '选择文件夹' })).toHaveAttribute('title', '选择文件夹')
    expect(screen.queryByLabelText('导入项目文件')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '选择文件', exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText('项目文件')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '可选名称' } })
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '' } })
    fireEvent.submit(screen.getByRole('textbox', { name: '项目目录' }).closest('form')!)
    expect(onCreate).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('textbox', { name: '项目目录' }), { target: { value: 'D:\\Projects\\数据结构\\' } })
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('project-1'))
    expect(onCreate).toHaveBeenCalledWith('数据结构', 'D:\\Projects\\数据结构\\')
    expect(uploadFile).not.toHaveBeenCalled()
    expect(linkFileToProject).not.toHaveBeenCalled()
  })

  it('uses the native picker, disables submission while open, and derives the name from its folder', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ deployment_profile: 'personal_desktop', native_project_directories: true } as never)
    const { onCreate } = await setup(true)
    let done!: (value: { path: string | null }) => void
    vi.mocked(chooseProjectDirectory).mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }))
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    done({ path: 'D:\\Projects\\网络复习' })
    await waitFor(() => expect(screen.getByRole('textbox', { name: '项目目录' })).toHaveValue('D:\\Projects\\网络复习'))
    expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveValue('网络复习')
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('网络复习', 'D:\\Projects\\网络复习'))
  })

  it('keeps the selected path when the native picker is cancelled', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ deployment_profile: 'personal_desktop', native_project_directories: true } as never)
    await setup(true)
    vi.mocked(chooseProjectDirectory).mockResolvedValue({ path: null })
    fireEvent.change(screen.getByRole('textbox', { name: '项目目录' }), { target: { value: 'D:\\existing' } })
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '选择文件夹' })).toBeEnabled())
    expect(screen.getByRole('textbox', { name: '项目目录' })).toHaveValue('D:\\existing')
  })

  it('keeps an optional custom name while changing the project folder', async () => {
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({ native_project_directories: true } as never)
    const { onCreate } = await setup(true)
    fireEvent.change(screen.getByRole('textbox', { name: '项目目录' }), { target: { value: 'D:\\Projects\\网络复习' } })
    expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveValue('网络复习')
    fireEvent.change(screen.getByRole('textbox', { name: '项目名称' }), { target: { value: '  期末复习  ' } })
    fireEvent.change(screen.getByRole('textbox', { name: '项目目录' }), { target: { value: 'D:\\Projects\\期末资料' } })
    expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveValue('  期末复习  ')
    fireEvent.click(screen.getByRole('button', { name: '确认新建项目' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('期末复习', 'D:\\Projects\\期末资料'))
  })
})
