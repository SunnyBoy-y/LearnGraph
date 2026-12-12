import {fireEvent,screen,waitFor} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {checkUpdates,getUpdateStatus,setDesktopUpdatePolicy,type UpdateStatus} from '@/api/updates'
import {renderWithProviders} from '@/test/render'
import {DesktopUpdatesPage} from './desktop-updates-page'

vi.mock('@/api/updates',()=>({checkUpdates:vi.fn(),getUpdateStatus:vi.fn(),setDesktopUpdatePolicy:vi.fn()}))
const initial:UpdateStatus={enabled:true,runtime_mode:'desktop',current:{version:'0.7.0'},channel:'stable',auto_check:false,auto_install:false,jobs:[]}
beforeEach(()=>{
  vi.mocked(getUpdateStatus).mockResolvedValue(initial)
  vi.mocked(setDesktopUpdatePolicy).mockImplementation(async(channel,auto_check)=>({...initial,channel,auto_check}))
})
describe('desktop update settings',()=>{
  it('persists native channels and check policy without a container installation flow',async()=>{
    const user=userEvent.setup()
    renderWithProviders(<DesktopUpdatesPage/>)
    const select=await screen.findByRole('combobox',{name:'更新通道'})
    fireEvent.change(select,{target:{value:'prerelease'}})
    await waitFor(()=>expect(setDesktopUpdatePolicy).toHaveBeenCalledWith('prerelease',false))
    await waitFor(()=>expect(select).toHaveValue('prerelease'))
    await user.click(screen.getByRole('switch',{name:'自动检查更新'}))
    await waitFor(()=>expect(setDesktopUpdatePolicy).toHaveBeenLastCalledWith('prerelease',true))
    expect(document.body).not.toHaveTextContent('Docker')
    expect(document.body).not.toHaveTextContent('切换版本')
  })
  it('offers the Windows installer as a user-controlled download, not an automatic job',async()=>{
    const url='https://github.com/SunnyBoy-y/LearnGraph/releases/download/v0.8.0/LearnGraph-Setup-0.8.0-x64.exe'
    vi.mocked(checkUpdates).mockResolvedValue({...initial,has_update:true,latest:{version:'0.8.0',notes:'Release notes',published_at:'2026-12-11',url:'https://github.com/SunnyBoy-y/LearnGraph/releases/tag/v0.8.0',download_url:url}})
    const user=userEvent.setup()
    renderWithProviders(<DesktopUpdatesPage/>)
    await user.click(await screen.findByRole('button',{name:'检查更新'}))
    expect(await screen.findByRole('link',{name:'下载 Windows 安装包'})).toHaveAttribute('href',url)
    expect(screen.queryByRole('button',{name:'立即更新'})).not.toBeInTheDocument()
  })
})
