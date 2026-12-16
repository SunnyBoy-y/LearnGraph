import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useRef, useState } from 'react'
import { FolderOpen, FolderTree, HardDrive, LoaderCircle, Plus } from 'lucide-react'
import { chooseProjectDirectory } from '@/api/workflow'
import { fetchDeploymentProfile, type DeploymentProfile } from '@/api/deployment'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import './create-project-dialog.css'

export function CreateProjectDialog({ onCreate, onCreated, onClose }: {
  onCreate: (title: string, localPath?: string) => Promise<string>
  onCreated: (id: string) => void
  onClose: () => void
}) {
  useUiLocale();
  const [name, setName] = useState('')
  const [customName, setCustomName] = useState(false)
  const [profile, setProfile] = useState<DeploymentProfile | null>()
  const [localPath, setLocalPath] = useState('')
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const projectId = useRef<string | null>(null)
  const inFlight = useRef(false)
  const desktop = profile === undefined ? null : profile?.native_project_directories === true
  const directoryHint = profile?.native_runtime === 'macos' ? '~/Documents/LearnGraph'
    : profile?.native_runtime === 'windows' ? 'C:\\Projects\\LearnGraph'
    : translateUi('选择或输入项目目录', 'Choose or enter a project folder')
  const directory = localPath.trim()
  const directoryName = (directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || directory).slice(0, 240)
  const projectName = desktop ? (customName ? name.trim() || directoryName : directoryName) : name.trim()

  useEffect(() => {
    let active = true
    void fetchDeploymentProfile().then(result => {
      if (active) setProfile(result)
    }).catch(() => { if (active) setProfile(null) })
    return () => { active = false }
  }, [])

  async function selectDirectory() {
    if (inFlight.current) return
    inFlight.current = true
    setPicking(true)
    setError('')
    try {
      const result = await chooseProjectDirectory()
      if (result.path) {
        setLocalPath(result.path)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : translateUi('选择文件夹失败', 'Could not select folder'))
    } finally {
      inFlight.current = false
      setPicking(false)
    }
  }

  async function submit() {
    if (inFlight.current || desktop === null || !projectName || (desktop && !directory)) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      projectId.current ??= await (desktop ? onCreate(projectName, directory) : onCreate(projectName))
      onCreated(projectId.current)
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : translateUi("请稍后重试", "Please try again later")
      const prefix = projectId.current ? translateUi('项目已创建，请重试打开。', 'Project created. Try opening it again.') : translateUi('新建项目失败。', 'Could not create project.')
      setError(`${prefix} ${message}`)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose() }}>
    <DialogContent className="create-project-dialog max-h-[calc(100dvh-2rem)] overflow-y-auto" showCloseButton={!busy && !picking} onEscapeKeyDown={event => { if (busy || picking) event.preventDefault() }} onInteractOutside={event => { if (busy || picking) event.preventDefault() }}>
      <DialogHeader className="create-project-dialog__header">
        <span className="create-project-dialog__header-icon" aria-hidden="true"><FolderTree /></span>
        <DialogTitle>{translateUi('新建项目', 'New project')}</DialogTitle>
        <DialogDescription className="sr-only">{desktop ? translateUi('本机项目目录', 'Local project folder') : translateUi('项目名称', 'Project name')}</DialogDescription>
      </DialogHeader>
      <form className="create-project-dialog__form grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        {desktop &&
          <div className="create-project-dialog__source">
            <label htmlFor="new-project-directory">{translateUi('项目目录', 'Project folder')}</label>
            <div className="create-project-dialog__directory">
              <HardDrive aria-hidden="true" className="create-project-dialog__drive-icon" />
              <Input id="new-project-directory" autoFocus required maxLength={1024} placeholder={directoryHint} title={localPath || undefined} value={localPath} disabled={busy || picking || Boolean(projectId.current)} onChange={event => setLocalPath(event.target.value)} />
              <Button type="button" size="icon-sm" variant="ghost" aria-label={translateUi('选择文件夹', 'Choose folder')} title={translateUi('选择文件夹', 'Choose folder')} disabled={busy || picking || Boolean(projectId.current)} onClick={() => void selectDirectory()}>{picking ? <LoaderCircle className="size-4 animate-spin" /> : <FolderOpen aria-hidden="true" className="size-4" />}</Button>
            </div>
          </div>
        }
        {desktop !== null && <div className="create-project-dialog__name">
          <div className="create-project-dialog__field-label"><label htmlFor="new-project-name">{translateUi('项目名称', 'Project name')}</label>{desktop && <span>{translateUi('可选', 'Optional')}</span>}</div>
          <Input id="new-project-name" autoFocus={desktop === false} required={desktop === false} maxLength={240} placeholder={translateUi('项目名称', 'Project name')} value={desktop && !customName ? directoryName : name} disabled={busy || picking || Boolean(projectId.current)} onChange={event => { if (desktop) setCustomName(true); setName(event.target.value) }} />
        </div>}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {busy && <p role="status" className="break-all text-sm text-muted-foreground">{projectId.current ? translateUi('正在打开项目', 'Opening project') : translateUi('正在创建项目', 'Creating project')}</p>}
        <DialogFooter className="create-project-dialog__footer"><Button className="create-project-dialog__cancel" type="button" variant="outline" disabled={busy || picking} onClick={onClose}>{translateUi("取消", "Cancel")}</Button><Button className="create-project-dialog__submit" type="submit" aria-label={projectId.current ? translateUi('重试打开项目', 'Retry opening project') : translateUi('确认新建项目', 'Create project')} disabled={busy || picking || desktop === null || !projectName || Boolean(desktop && !directory)}>{busy ? <LoaderCircle className="size-4 animate-spin" /> : <Plus aria-hidden="true" className="size-4" />}{projectId.current ? translateUi('重试打开', 'Try again') : translateUi('创建项目', 'Create project')}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
