import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { createTestQueryClient } from '@/test/render'
import * as knowledge from '@/api/knowledge'
import * as files from '@/api/files'
import { DraftCard } from './draft-review'
import { KnowledgeScanPanel } from './knowledge-scan'
import { ActivityCard } from '@/features/learning/node-learning-page'
import { TrustedComponentRenderer } from '@/components/chat/trusted-component-renderer'

afterEach(() => vi.restoreAllMocks())

it('keeps a streaming suggestion locked, then resolves a legacy update to a managed chat control', async()=>{
  const counts = {nodes:0,edges:1,materials:0}
  const read = vi.spyOn(knowledge,'readReview').mockResolvedValue({
    id:'d',session_id:'s',graph_id:'g',mode:'update',title:'物理',summary:'跨章',status:'proposed',version:3,batches:2,
    ignored:[],excluded:[],base_revision:9,current_revision:9,active:counts,total:counts,conflicts:{},can_undo:false,start:0,rows:[],
    overlay:{nodes:[],edges:[{key:'edges:0',source:'a',target:'b',relation:'analogy',previous_relation:'prerequisite',replace_edge_id:'old'}]},
  })
  const data = {component_type:'graph_update_proposal',schema_version:'1.0',allowed_events:['confirm','reject'],
    props:{proposal_id:'d',mode:'update',goal_id:'goal',graph_id:'g',title:'物理',summary:'跨章',nodes:[],edges:[],status:'proposed',confirmation_required:true}}
  const client = createTestQueryClient()
  const onAction = vi.fn(() => new Promise<void>(() => {}))
  const renderPart = (interactive:boolean) => <QueryClientProvider client={client}><MemoryRouter initialEntries={['/w/w/chat/s']}>
    <Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<TrustedComponentRenderer data={data} fallbackId="d" interactive={interactive} onAction={onAction} />} /></Routes>
  </MemoryRouter></QueryClientProvider>
  const view=render(renderPart(false))
  expect(read).not.toHaveBeenCalled()
  expect(screen.queryByText('确认全部 1 项')).toBeNull()
  view.rerender(renderPart(true))
  expect(await screen.findByRole('link', { name: '变更明细' })).toHaveAttribute('href','/w/w/graphs/g?review=d&session=s')
  expect(read).toHaveBeenCalledWith('s','d',0)
  expect(screen.getByText('删除 1')).toBeVisible()
  expect(screen.getByText('新增 1')).toBeVisible()
  const apply = screen.getByRole('button', { name: '确认全部 1 项' })
  fireEvent.click(apply)
  expect(onAction).toHaveBeenCalledWith(expect.objectContaining({event:'confirm',payload:{proposal_id:'d',version:3}}))
  expect(apply).toBeDisabled()
  fireEvent.click(apply)
  expect(onAction).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('确认写入')).toBeNull()
})

it('sends the edited version, not the version embedded in the message', async () => {
  const decide = vi.fn()
  const counts = { nodes: 0, edges: 1, materials: 0 }
  const draft: knowledge.DraftReview = {
    id: 'd', session_id: 's', graph_id: 'g', mode: 'update', title: '电学', summary: '跨章联系', status: 'proposed',
    version: 2, batches: 2, ignored: [], excluded: [], base_revision: 3, current_revision: 3,
    active: counts, total: counts, conflicts: {}, can_undo: false, start: 0, rows: [
      { group: 'edges', index: 0, key: 'edges:0', labels: ['振子', '回路'], change: { relation: 'related', rationale: '方程对应' }, sources: [] },
    ],
  }
  const edited: knowledge.DraftReview = { ...draft, can_undo:true, version: 3,
    rows: [{ ...draft.rows[0], change: { relation: 'contrast', origin: 'user', rationale: '方程对应' } }] }
  const read = vi.spyOn(knowledge, 'readReview').mockResolvedValueOnce(draft).mockResolvedValueOnce(edited)
    .mockResolvedValueOnce({...draft,version:4,can_redo:true}).mockResolvedValue({...edited, version:5})
  render(<QueryClientProvider client={createTestQueryClient()}><MemoryRouter>
    <DraftCard session="s" id="d" onDecision={decide} allowed={['confirm', 'reject']} />
  </MemoryRouter></QueryClientProvider>)
  await screen.findByText('变更明细')
  expect(screen.queryByText('修改关系')).toBeNull()
  fireEvent.click(screen.getByText('变更明细'))
  const details = within(await screen.findByRole('dialog'))
  fireEvent.click(details.getByText('修改关系'))
  fireEvent.change(screen.getByLabelText('关系类型'), { target: { value: 'contrast' } })
  fireEvent.click(screen.getByText('保存修改'))
  await screen.findByText('对比 · 人工修订')
  expect(read).toHaveBeenLastCalledWith('s', 'd', 0, expect.objectContaining({ version: 2, action: 'edit', relation: 'contrast' }))
  fireEvent.click(details.getByText('修改关系'))
  expect(fireEvent.keyDown(screen.getByLabelText('判断理由'), {key:'z',ctrlKey:true})).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  fireEvent.click(details.getByText('取消'))
  fireEvent.keyDown(screen.getByRole('dialog'), {key:'z', ctrlKey:true})
  await details.findByText('相关')
  expect(read).toHaveBeenLastCalledWith('s','d',0,{version:3,action:'undo'})
  expect(details.getByRole('button',{name:'撤销'})).toBeDisabled()
  fireEvent.keyDown(screen.getByRole('dialog'), {key:'Z', shiftKey:true,metaKey:true})
  await details.findByText('对比 · 人工修订')
  expect(read).toHaveBeenLastCalledWith('s','d',0,{version:4,action:'redo'})
  expect(read).toHaveBeenCalledTimes(4)
  expect(decide).not.toHaveBeenCalled()
  fireEvent.click(details.getByText('确认全部 1 项'))
  expect(decide).toHaveBeenCalledWith('confirm', 5)
  expect(decide).toHaveBeenCalledTimes(1)
})

it('targets only the active proposal, uses graph revisions, and leaves text editing alone', async () => {
  const counts = {nodes:1,edges:0,materials:0}
  vi.spyOn(knowledge,'readReview').mockImplementation(async (session,id)=>({
    id,session_id:session,graph_id:id,mode:'update',title:id,summary:'',status:id==='first'?'confirmed':'undone',
    version:2,batches:1,ignored:[],excluded:[],base_revision:9,current_revision:id==='first'?10:11,
    active:counts,total:counts,conflicts:{},can_undo:id==='first',can_redo:id!=='first',start:0,rows:[],
  }))
  const first=vi.fn(),second=vi.fn()
  render(<QueryClientProvider client={createTestQueryClient()}><MemoryRouter>
    <DraftCard session="s" id="first" onDecision={first} allowed={['undo']} />
    <DraftCard session="s" id="second" onDecision={second} allowed={['redo']} />
    <div contentEditable role="textbox" />
  </MemoryRouter></QueryClientProvider>)
  await screen.findByText('first')
  await screen.findByText('second')
  const [a,b]=screen.getAllByLabelText('图谱变更控件')
  fireEvent.keyDown(screen.getByRole('textbox'), {key:'z',ctrlKey:true})
  fireEvent.keyDown(b,{key:'z',ctrlKey:true})
  fireEvent.keyDown(a,{key:'z',ctrlKey:true,repeat:true})
  expect(first).not.toHaveBeenCalled()
  expect(second).not.toHaveBeenCalled()
  fireEvent.keyDown(a,{key:'z',metaKey:true})
  expect(first).toHaveBeenCalledWith('undo',2,10)
  fireEvent.keyDown(b,{key:'y',ctrlKey:true})
  expect(second).toHaveBeenCalledWith('redo',2,11)
  await waitFor(()=>expect(within(b).getByRole('button',{name:'重做'})).toBeEnabled())
  fireEvent.click(within(b).getByRole('button',{name:'重做'}))
  expect(first).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(2)
})

it('shows missing pages instead of treating a partial parse as absence', async () => {
  vi.spyOn(knowledge, 'listScans').mockResolvedValue([])
  vi.spyOn(files, 'listFiles').mockResolvedValue([])
  const start = vi.spyOn(knowledge, 'startScan').mockResolvedValue({
    id: 'partial', complete: true, total: 0, reading_batches: 0, cursor: 0, limited: false, topic: '电容', first_use: null,
    relations: [], observations: [], branches: [], proposal: null, finding: 'unknown', files: [
      { file_id: 'f', name: '教材', incomplete: true, pages: 8, covered_pages: 5, segments: 5, missing: [6,7,8] },
    ],
  })
  render(<QueryClientProvider client={createTestQueryClient()}>
    <KnowledgeScanPanel workspace="w" file={{ id: 'f', original_name: '教材' }} onClose={vi.fn()} />
  </QueryClientProvider>)
  fireEvent.change(screen.getByLabelText('核查知识点'), { target: { value: '电容' } })
  fireEvent.click(screen.getByText('开始核查'))
  await screen.findByText(/暂不能判断/)
  expect(screen.getByText(/第 6、7、8 页/)).toBeTruthy()
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ file_ids: ['f'], topic: '电容' }))
  const renew = vi.spyOn(knowledge, 'readScan').mockRejectedValue(new Error('该版本无权访问'))
  fireEvent.focus(window)
  await screen.findByText('该版本无权访问')
  expect(renew).toHaveBeenCalledWith('partial')
  expect(screen.queryByText(/第 6、7、8 页/)).toBeNull()
})

it('shows only recorded corrections, without rewinding the current experiment', () => {
  const act = vi.fn()
  render(<ActivityCard spec={{ title: '实验', instructions: '观察', variables: [{id:'v', label:'电压'}],
    actions: [{id:'on', label:'闭合'}, {id:'load', label:'预充电'}] }} state={{ values:{v:2}, history:['load','on'], attempts:[
      { action_id:'on', outcome:'blocked', feedback:'条件不满足', completed:false, values:{v:0} },
      { action_id:'load', outcome:'executed', feedback:'已充电', completed:false, values:{v:2} },
      { action_id:'on', outcome:'executed', feedback:'成功', completed:true, values:{v:2} },
    ] }} busy={false} onAction={act} onReset={vi.fn()} />)
  fireEvent.click(screen.getByText('未执行'))
  expect(screen.getByText(/先执行「预充电」/)).toBeTruthy()
  expect(within(screen.getByLabelText('历史快照')).getByText('0')).toBeTruthy()
  expect(within(screen.getByLabelText('实验当前状态')).getByText('2')).toBeTruthy()
  expect(act).not.toHaveBeenCalled()
})
