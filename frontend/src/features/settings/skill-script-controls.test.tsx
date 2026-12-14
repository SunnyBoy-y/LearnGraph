import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {fireEvent,screen,waitFor} from '@testing-library/react'
import {apiClient} from '@/api/client'
import {listSkillFiles} from '@/api/extensions'
import {useDesktopDeployment} from '@/lib/deployment-profile'
import {renderWithProviders} from '@/test/render'
import type {Skill} from '@/types/extensions'
import {SkillScriptControls} from './skill-script-controls'

vi.mock('@/api/extensions',()=>({listSkillFiles:vi.fn()}))
vi.mock('@/lib/deployment-profile',()=>({
  useDesktopDeployment:vi.fn(),isNativeDesktop:(profile?:{native_runtime?:string})=>profile?.native_runtime==='windows'||profile?.native_runtime==='macos',
}))
const skill={id:'skill',name:'Example',has_scripts:true} as Skill
beforeEach(()=>{
  vi.mocked(useDesktopDeployment).mockReturnValue({data:{native_runtime:'windows'},error:null} as never)
  vi.mocked(listSkillFiles).mockResolvedValue({files:[{relative_path:'scripts/run.py',is_directory:false}]} as never)
})
afterEach(()=>vi.restoreAllMocks())

describe('Skill script deployment boundaries',()=>{
  it('shows native consent limits and waits for the final desktop result',async()=>{
    const post=vi.spyOn(apiClient,'post').mockResolvedValue({status:'succeeded',available:true,runtime_mode:'windows_native',invocation_id:'run'})
    vi.spyOn(apiClient,'get').mockResolvedValue({status:'succeeded',result_json:{runtime_mode:'windows_native'},error_message:null})
    renderWithProviders(<SkillScriptControls skill={skill} workspaceId="ws"/>)
    fireEvent.click(screen.getByRole('button',{name:'运行包内脚本'}))
    expect(screen.getByText(/当前本机用户权限/)).toHaveTextContent('可访问当前用户的文件和网络')
    expect(screen.getByText(/当前本机用户权限/)).toHaveTextContent('脚本执行最长 60 秒，文件准备另计')
    await waitFor(()=>expect(screen.getByRole('button',{name:'运行原始脚本'})).toBeEnabled())
    fireEvent.click(screen.getByRole('button',{name:'运行原始脚本'}))
    await waitFor(()=>expect(post).toHaveBeenCalledWith('/skills/skill/sandbox-run',{
      script_path:'scripts/run.py',argv_extra:[],cwd_mode:'package',yield_time_ms:0,
    },{timeoutMs:250000}))
    expect(await screen.findByText('状态：成功')).toBeInTheDocument()
  })
  it('keeps the existing server sandbox request and warning',async()=>{
    vi.mocked(useDesktopDeployment).mockReturnValue({data:{profile:'self_hosted_team'},error:null} as never)
    const post=vi.spyOn(apiClient,'post').mockResolvedValue({status:'unavailable',available:false,invocation_id:null})
    renderWithProviders(<SkillScriptControls skill={skill} workspaceId="ws"/>)
    fireEvent.click(screen.getByRole('button',{name:'运行包内脚本'}))
    expect(screen.getByText(/仅在隔离沙箱中运行/)).toBeInTheDocument()
    await waitFor(()=>expect(screen.getByRole('button',{name:'运行原始脚本'})).toBeEnabled())
    fireEvent.click(screen.getByRole('button',{name:'运行原始脚本'}))
    await waitFor(()=>expect(post).toHaveBeenCalledWith('/skills/skill/sandbox-run',{
      script_path:'scripts/run.py',argv_extra:[],cwd_mode:'package',yield_time_ms:0,
    }))
    expect(await screen.findByText('状态：沙箱不可用')).toBeInTheDocument()
  })
  it('does not dispatch until deployment identity is available',async()=>{
    vi.mocked(useDesktopDeployment).mockReturnValue({data:undefined,error:null} as never)
    const post=vi.spyOn(apiClient,'post')
    renderWithProviders(<SkillScriptControls skill={skill} workspaceId="ws"/>)
    fireEvent.click(screen.getByRole('button',{name:'运行包内脚本'}))
    expect(screen.getByText('正在读取执行环境…')).toBeInTheDocument()
    await screen.findByRole('option',{name:'scripts/run.py'})
    expect(screen.getByRole('button',{name:'运行原始脚本'})).toBeDisabled()
    expect(post).not.toHaveBeenCalled()
  })
})
