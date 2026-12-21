import {act,fireEvent,screen,waitFor} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {getDesktopAttachments,getNativeDirectory,openNativeDirectory,type NativeDirectory} from '@/api/desktop-files'
import {renderWithProviders} from '@/test/render'
import {DesktopFileExplorer} from './desktop-file-explorer'

vi.mock('@/api/desktop-files',()=>({getNativeDirectory:vi.fn(),getDesktopAttachments:vi.fn(),openNativeDirectory:vi.fn()}))
vi.mock('./session-file-preview',()=>({SessionFilePreview:({file}:{file:{filename:string}})=><p>预览内容 {file.filename}</p>}))
const folder={name:'src',path:'src',kind:'directory' as const,hidden:false,size_bytes:0,mime_type:null,modified_at:'2026-12-11T00:00:00Z'}
const file={...folder,name:'index.ts',path:'src/index.ts',kind:'file' as const,mime_type:'text/plain',size_bytes:12}
const page=(path='',entries:NativeDirectory['entries']=[]):NativeDirectory=>({root:'C:/project',root_name:'project',scope_key:'project:one',path,entries,has_more:false,next_offset:null,scan_truncated:false,can_reveal:true})
beforeEach(()=>{
  localStorage.removeItem('lg-native-tree:ws:project:one')
  localStorage.removeItem('learngraph:session-files-sort:v1')
  vi.mocked(getDesktopAttachments).mockResolvedValue([])
  vi.mocked(openNativeDirectory).mockResolvedValue({opened:true})
  vi.mocked(getNativeDirectory).mockImplementation(async(_id,path)=>path==='src'?page('src',[file]):page('',[folder,{...folder,name:'empty',path:'empty'}]))
})

describe('desktop file tree',()=>{
  it('requires a saved conversation rather than requiring a project',()=>{
    const calls=vi.mocked(getNativeDirectory).mock.calls.length
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="new"/>)
    expect(screen.getByText('选择已保存会话后显示本机目录。')).toBeInTheDocument()
    expect(vi.mocked(getNativeDirectory).mock.calls.length).toBe(calls)
  })
  it('stops automatic reads after a drive error until an explicit retry',async()=>{
    vi.useFakeTimers()
    vi.mocked(getNativeDirectory).mockRejectedValue(new Error('Drive unavailable'))
    const initial=vi.mocked(getNativeDirectory).mock.calls.length
    const view=renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="offline-one"/>)
    try{
      await act(async()=>{await vi.advanceTimersByTimeAsync(1)})
      const query=view.queryClient.getQueryCache().getAll().find(item=>item.queryKey.includes('native-directory'))
      expect(query?.state.status).toBe('error')
      expect(vi.mocked(getNativeDirectory).mock.calls.length).toBe(initial+1)
      await act(async()=>{await vi.advanceTimersByTimeAsync(30_000)})
      expect(vi.mocked(getNativeDirectory).mock.calls.length).toBe(initial+1)
    }finally{
      view.unmount();view.queryClient.clear();vi.useRealTimers()
    }
  })
  it('loads child directories only after expansion and keeps the existing preview callback',async()=>{
    const open=vi.fn()
    const user=userEvent.setup()
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one" onOpenFile={open}/>)
    const src=await screen.findByRole('treeitem',{name:'src'})
    expect(vi.mocked(getNativeDirectory).mock.calls.some(([,path])=>path==='src')).toBe(false)
    await user.click(src)
    await user.click(await screen.findByRole('treeitem',{name:'预览 src/index.ts'}))
    expect(open).toHaveBeenCalledWith('one',expect.objectContaining({path:'src/index.ts',file_id:null}))
    await user.click(screen.getByRole('button',{name:'折叠全部目录'}))
    expect(screen.queryByRole('treeitem',{name:'预览 src/index.ts'})).not.toBeInTheDocument()
  })
  it('supports keyboard expansion and preserves per-project expansion state',async()=>{
    const user=userEvent.setup()
    const first=renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one"/>)
    const folderRow=await screen.findByRole('treeitem',{name:'src'})
    folderRow.focus()
    await user.keyboard('{ArrowRight}')
    const child=await screen.findByRole('treeitem',{name:'预览 src/index.ts'})
    await user.keyboard('{ArrowRight}')
    expect(child).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(folderRow).toHaveFocus()
    first.unmount()
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one"/>)
    expect(await screen.findByRole('treeitem',{name:'预览 src/index.ts'})).toBeInTheDocument()
  })
  it('opens the current root in File Explorer and disables opening unavailable roots',async()=>{
    const user=userEvent.setup()
    const view=renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one"/>)
    await screen.findByRole('treeitem',{name:'src'})
    await user.click(screen.getByRole('button',{name:'在资源管理器中打开'}))
    await waitFor(()=>expect(openNativeDirectory).toHaveBeenCalledWith('one'))
    view.unmount()
    vi.mocked(getNativeDirectory).mockResolvedValue({...page(),can_reveal:false})
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="missing"/>)
    await waitFor(()=>expect(screen.getByRole('button',{name:'在资源管理器中打开'})).toBeDisabled())
  })
  it('can refresh hidden files and preserves conversation attachments',async()=>{
    vi.mocked(getDesktopAttachments).mockResolvedValue([{file_id:'original-attachment',filename:'paper.pdf'} as never])
    const open=vi.fn()
    const user=userEvent.setup()
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one" onOpenFile={open}/>)
    await screen.findByRole('treeitem',{name:'src'})
    await user.click(screen.getByRole('switch',{name:'显示隐藏文件'}))
    await waitFor(()=>expect(vi.mocked(getNativeDirectory).mock.calls.some(([,path,hidden])=>path===''&&hidden)).toBe(true))
    fireEvent.click(screen.getByText(/会话附件/))
    await user.click(await screen.findByRole('button',{name:'paper.pdf'}))
    expect(open).toHaveBeenCalledWith('one',expect.objectContaining({file_id:'original-attachment'}))
  })
  it('sorts desktop entries while keeping directories before files',async()=>{
    vi.mocked(getNativeDirectory).mockResolvedValue(page('',[
      {...file,name:'b.txt',path:'b.txt',size_bytes:100,modified_at:'2026-12-10T00:00:00Z'},
      {...folder,name:'z-dir',path:'z-dir'},
      {...file,name:'a.md',path:'a.md',size_bytes:500,modified_at:'2026-12-12T00:00:00Z'},
    ]))
    const user=userEvent.setup()
    renderWithProviders(<DesktopFileExplorer workspaceId="ws" sessionId="one"/>)
    const labels=()=>screen.getAllByRole('treeitem').map(el=>el.getAttribute('aria-label'))
    await waitFor(()=>expect(labels()).toEqual(['z-dir','预览 a.md','预览 b.txt']))

    await user.click(screen.getByRole('button',{name:'排序会话文件'}))
    await user.click(screen.getByRole('menuitemradio',{name:'文件大小'}))
    await waitFor(()=>expect(labels()).toEqual(['z-dir','预览 b.txt','预览 a.md']))
  })
})
