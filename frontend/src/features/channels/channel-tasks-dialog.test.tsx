import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ChannelHubPage } from './channel-hub-page'
import { apiClient } from '@/api/client'
import { channelTasks, type ChannelTaskDetail } from '@/api/channel-tasks'

vi.mock('@/features/auth/auth-context-value', () => ({useAuth:()=>({workspaceId:'ws', user:{id:'u',username:'u'}})}))
vi.mock('@/features/settings/im-channels-settings', () => ({IMChannelsSettings:()=>null}))

function renderRealHub() {
  const queryClient=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={['/w/ws/channels/c1']}>
    <Routes><Route element={<ChannelHubPage/>} path="/w/:workspaceId/channels/:conversationId"/></Routes>
  </MemoryRouter></QueryClientProvider>)
}
describe('channel tasks in channel hub',()=>{
  beforeEach(()=>{
    vi.restoreAllMocks()
    Element.prototype.scrollIntoView=vi.fn()
    vi.spyOn(apiClient,'get').mockImplementation(async (path:string)=>{
      if(path==='/im/hub/conversations')return {conversations:[{id:'c1',platform:'feishu',title:'飞书模拟',bound:true}]}
      if(path.includes('/messages'))return {conversation_id:'c1',messages:[]}
      return []
    })
  })
  it('opens lazily, shows reviewed output and blocker, narrows resources and cancels the same job',async()=>{
    const user=userEvent.setup()
    let detail: ChannelTaskDetail={id:'job',goal:'整理资料',status:'blocked',version:1,delivery_status:'none',updated_at:'2026-12-01',watch_interval_seconds:null,channel:'feishu',conversation_title:'飞书模拟',cycle:1,created_at:'2026-12-01',result:'第三份文件不可读',resources:[{id:'f1',name:'第一份.pdf'},{id:'f3',name:'第三份.pdf'}],completed_files:1,can_change:true}
    const list=vi.spyOn(channelTasks,'list').mockImplementation(async()=>({tasks:[detail]}))
    vi.spyOn(channelTasks,'detail').mockImplementation(async()=>detail)
    const change=vi.spyOn(channelTasks,'revise').mockImplementation(async(_c,_i,body)=>detail={...detail,goal:body.goal,version:detail.version+1,status:'queued',result:'',resources:detail.resources.filter(f=>body.resources?.includes(f.id))})
    const cancel=vi.spyOn(channelTasks,'cancel').mockImplementation(async()=>detail={...detail,version:detail.version+1,status:'cancelled',can_change:false})
    renderRealHub()
    const tools=await screen.findByRole('button',{name:'助手信息'})
    expect(list).not.toHaveBeenCalled()
    await user.click(tools)
    await user.click(await screen.findByRole('button',{name:'后台任务'}))
    const dialog=screen.getByRole('dialog',{name:'后台任务'})
    await user.click(await within(dialog).findByRole('button',{name:/整理资料/}))
    expect(await within(dialog).findByText('第三份文件不可读')).toBeVisible()
    await user.click(within(dialog).getByRole('button',{name:'调整任务'}))
    await user.clear(within(dialog).getByLabelText('新任务目标'))
    await user.type(within(dialog).getByLabelText('新任务目标'),'只总结第一份')
    await user.click(within(dialog).getByRole('checkbox',{name:'第三份.pdf'}))
    await user.click(within(dialog).getByRole('button',{name:'保存调整'}))
    await waitFor(()=>expect(change).toHaveBeenCalledWith('c1','job',expect.objectContaining({goal:'只总结第一份',resources:['f1'],expected_version:1})))
    expect(await within(dialog).findByText('只总结第一份')).toBeVisible()
    await user.click(within(dialog).getByRole('button',{name:'取消任务'}))
    expect(cancel).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button',{name:'确认取消任务'}))
    await waitFor(()=>expect(cancel).toHaveBeenCalledWith('c1','job',expect.objectContaining({expected_version:2})))
    expect(await within(dialog).findByText(/已取消 · 第 3 版/)).toBeVisible()
    expect(within(dialog).queryByRole('button',{name:'调整任务'})).toBeNull()
  })
})
