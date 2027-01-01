import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'
import '@/components/layout/graph-rail.css'
import '@/features/resources/file-library.css'
import '@xyflow/react/dist/style.css'

const client = new QueryClient({defaultOptions:{queries:{retry:false, refetchOnWindowFocus:false}}})
const file = {id:'book', original_name:'大学物理 · 振动与电磁学.讲义', mime_type:'application/octet-stream', workspace_id:'preview', size_bytes:4500,
  parse_status:'indexed', parse_capability:'indexed_qa', storage_status:'stored', created_at:'2026-12-01T00:00:00Z'}
const paragraphs = ['弹簧振子通过平衡位置时，位移为零，速度的绝对值最大。', '理想 LC 回路中电容器的电荷为零时，电流强度的绝对值最大。', '思考：电容器放电时，电场能如何转换为磁场能？']
const sources = paragraphs.map((excerpt,i) => ({filename:file.original_name, file_id:file.id, chunk_id:`p${i}`, excerpt, locator:`page:${[7,35,36][i]}`, document_revision_id:'edition1'}))
const pins = sources.slice(0,2).map((s,i) => ({...s,side:i?'target':'source'}))
const nodes = ['大学物理','第 3 章 · 机械振动','第 8 章 · 电磁振荡','弹簧振子','LC 振荡','阻尼振动','电磁能量转换'].map((label,i) => ({
  id:`n${i}`, label, description: i===3 ? paragraphs[0] : i===4 ? paragraphs[1] : '大学物理课程', graph_id:'g', workspace_id:'preview', node_type:i?'concept':'root',
  mastery_stars:i===4?1:0, attention_state:'normal', retrieval_state:i===4?'learning':'unlearned', evidence_state:'none',
}))
const graph = {id:'g', workspace_id:'preview', goal_id:'goal', title:'大学物理', status:'published', revision:9, created_at:file.created_at, updated_at:file.created_at,
  edges:[0,0,1,2,1,2].map((parent,i)=>({id:`e${i}`,source_node_id:`n${parent}`,target_node_id:`n${i+1}`,relation:'contains'})), nodes}
graph.edges.push({id:'old-prereq',source_node_id:'n3',target_node_id:'n4',relation:'prerequisite'})
const original = structuredClone(graph)
const change = {source_ref:'n3', target_ref:'n4', relation:'analogy', origin:'inferred', rationale:'位移对应电荷，速度对应电流。两种系统都在经过平衡位置时变化最快。', conditions:'线性回复力、忽略阻尼与电阻。'}
const replacement = {...change,replace_edge_id:'old-prereq',previous_relation:'prerequisite'}
const draft = {id:'d',session_id:'s', graph_id:'g', mode:'update',title:'大学物理',summary:'将振子与回路的先修改为结构类比，补充能量与相位。',status:'proposed',version:2,batches:2,base_revision:9,current_revision:9,excluded:[],ignored:[],start:0,total:{nodes:2,edges:2,materials:1},conflicts:{},rows:[
  {key:'nodes:0',group:'nodes',index:0,labels:['电磁能量转换'],before:['电磁能量转换'],sources:[sources[2]],change:{node_id:'n6',label:'电场能与磁场能',description:'电场能与磁场能周期性互换。',rationale:'明确两种能量。'}},
  {key:'nodes:1',group:'nodes',index:1,labels:['振动相位'],sources:[sources[0]],change:{ref:'n7',label:'振动相位',description:'描述振子在一个周期中的位置。',rationale:'解释平衡位置及运动方向。'}},
  {key:'edges:0',group:'edges',index:0,labels:['弹簧振子','LC 振荡'],sources:pins,change:{...replacement},alternatives:[{id:'old-prereq',relation:'prerequisite'}]},
  {key:'edges:1',group:'edges',index:1,labels:['第 3 章 · 机械振动','振动相位'],sources:[],change:{source_ref:'n1',target_ref:'n7',relation:'contains'}},
  {key:'materials:0',group:'materials',index:0,labels:['LC 振荡'],sources:[sources[1]],change:{node_ref:'n4',relation_type:'example'}},
]}
const initialRows = structuredClone(draft.rows)
const history = {undo:[],redo:[]}
const snapshot = () => structuredClone({rows:draft.rows,excluded:draft.excluded})
function projection() {
  const ignored = new Set(draft.excluded)
  if (ignored.has('nodes:1') || ignored.has('edges:1')) { ignored.add('nodes:1'); ignored.add('edges:1') }
  const active = group=>draft.rows.filter(row=>row.group===group&&!ignored.has(row.key))
  const nodes = active('nodes').map(({key,change:c})=>({key,id:c.node_id??c.ref,added:!c.node_id,label:c.label,description:c.description}))
  const edges = active('edges').map(({key,change:c})=>({key,source:c.source_ref,target:c.target_ref,relation:c.relation,replace_edge_id:c.replace_edge_id,previous_relation:c.previous_relation}))
  const materials = active('materials').map(({key,change:c})=>({key,node:c.node_ref}))
  return {ignored:[...ignored],active:{nodes:nodes.length,edges:edges.length,materials:materials.length},overlay:{nodes,edges,materials}}
}
function applyPreview() {
  const {overlay} = projection()
  for(const n of overlay.nodes) {
    if(n.added) graph.nodes.push({...nodes[3],id:n.id,label:n.label,description:n.description})
    else Object.assign(graph.nodes.find(row=>row.id===n.id),{label:n.label,description:n.description})
  }
  for(const e of overlay.edges) {
    graph.edges=graph.edges.filter(edge=>edge.id!==e.replace_edge_id)
    graph.edges.push({id:e.key,source_node_id:e.source,target_node_id:e.target,relation:e.relation})
  }
  graph.revision++
}
const proposal = {id:'d',session_id:'s',graph_id:'g'}
const scan = {id:'s1',topic:'平衡位置',cursor:1,reading_batches:1,total:1,complete:true,limited:false,branches:[],finding:'explained',first_use:1,
  files:[{file_id:'book',name:file.original_name,covered_pages:36,pages:36,missing:[],incomplete:false}],
  observations:sources.map((source,i)=>({source,topic:'平衡位置',role:['explain','use','assess'][i]})),relations:[{...change,labels:draft.rows[2].labels,sources:pins}]}
const response = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}})
const nativeFetch = window.fetch.bind(window)
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input),location.origin)
  const path = url.pathname
  if (!path.startsWith('/api/')) return nativeFetch(input,init)
  if (path.endsWith('/graphs')) return response([graph])
  if (path.endsWith('/graphs/g')) return response(graph)
  if (path.endsWith('/files')) return response([file])
  if (path.endsWith('/files/book')) return response(file)
  if (path.endsWith('/chunks')) return response(sources.map((s,i)=>({...s,id:s.chunk_id,ordinal:i,content:s.excerpt,locator_json:{page:[7,35,36][i]}})))
  if (path.endsWith('/auth/me')) return response({id:'preview',username:'preview'})
  if (path.includes('/user-preferences/')) return response({value:{},revision:1})
  if (path.endsWith('/reading-state')) return response({state:{}})
  if (path.endsWith('/relations')) return response([{...change,edge_id:'confirmed',source_label:'弹簧振子',target_label:'LC 振荡',sources:pins,stale:false}])
  if (path.endsWith('/scans')) return response(init?.method === 'POST' ? {...scan,topic:JSON.parse(init.body).topic} : [{...scan,updated_at:file.created_at}])
  if (path.endsWith('/scans/s1')) return response(scan)
  if (path.endsWith('/scans/s1/proposal')) {
    if (draft.status === 'undone' || draft.status === 'rejected') {
      draft.status = 'proposed'
      draft.rows = structuredClone(initialRows)
      draft.excluded = []
      history.undo=[];history.redo=[]
      draft.base_revision=graph.revision
      draft.version++
    }
    return response(proposal)
  }
  if (path.endsWith('/review')) {
    if (init?.method === 'PATCH') {
      const edit = JSON.parse(init.body); const key = `${edit.group}:${edit.index}`
      if(edit.action==='undo'||edit.action==='redo') {
        const inverse = edit.action==='undo'?'redo':'undo'
        history[inverse].push(snapshot())
        Object.assign(draft,history[edit.action].pop())
      } else {
        history.undo.push(snapshot())
        history.redo=[]
      }
      if(edit.action === 'exclude') draft.excluded.push(key)
      if(edit.action === 'restore') draft.excluded = draft.excluded.filter(k=>k!==key)
      const row = draft.rows.find(r=>r.key===key)
      if(edit.action === 'edit') Object.assign(row.change,edit,{origin:'user'})
      if(edit.action === 'replace') Object.assign(row.change,{replace_edge_id:edit.replace_edge_id,previous_relation:edit.replace_edge_id?'prerequisite':null})
      draft.version++
    }
    const view = projection()
    const proposed=draft.status==='proposed'
    return response({...draft,...view,current_revision:graph.revision,can_undo:proposed?history.undo.length>0:draft.status==='confirmed',
      can_redo:proposed?history.redo.length>0:draft.status==='undone',overlay:proposed?view.overlay:null})
  }
  if (path.includes('/graph-change-sets/d/')) {
    const action = path.split('/').at(-1)
    const permitted = {proposed:['confirm','reject'],confirmed:['undo'],undone:['redo']}
    if(!permitted[draft.status]?.includes(action) || (['undo','redo'].includes(action) && Number(url.searchParams.get('revision'))!==graph.revision)) {
      return new Response('图谱版本已过期',{status:409})
    }
    draft.status = {confirm:'confirmed',redo:'confirmed',undo:'undone',reject:'rejected'}[action]
    if(draft.status==='confirmed') applyPreview()
    if(draft.status==='undone') Object.assign(graph,structuredClone(original),{revision:graph.revision+1})
    return response(draft)
  }
  return response([])
}

const { AuthProvider } = await import('@/features/auth/auth-context')
const { GraphWorkspacePage } = await import('@/features/graph/graph-pages')
const { BoundGraphRail } = await import('@/components/layout/workspace-graph-rails')
const { DocumentLearningPage } = await import('@/features/resources/document-learning-page')
const { ActivityCard } = await import('@/features/learning/node-learning-page')
const { RelationEvidence } = await import('@/features/graph/relation-evidence')
const { TrustedComponentRenderer } = await import('@/components/chat/trusted-component-renderer')
const tabs = ['原图审阅','教材核查','对话提案','节点带学','互动实验']
const base = '/w/preview'
const view = new URLSearchParams(location.search).get('view')
const initialTab = ({lab:4,proposal:2,rail:2})[view] ?? 0
const instrumentStyles = `
  section {background:var(--card);color:var(--foreground);padding:8px}
  svg {width:100%;font:600 15px system-ui;fill:currentColor;text-anchor:middle}
  .wire {fill:none;stroke:currentColor;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
  .control {fill:color-mix(in srgb,#0d9488 8%,var(--card));stroke:#0d9488;stroke-dasharray:4 3}
  .line {stroke:#0d9488;fill:none;stroke-width:3;stroke-linecap:round}
  .current {animation:flow 2.6s ease-in-out infinite;stroke-dasharray:6 10;stroke:#f59e0b;stroke-width:4;fill:none}
  .beam {animation:sweep 2.6s linear infinite}
  .field {animation:field 1.3s ease-in-out infinite alternate}
  @keyframes flow {0%,100%{stroke-dashoffset:0}50%{stroke-dashoffset:-128}}
  @keyframes field {from{opacity:.1}to{opacity:1}}
  @keyframes sweep {from{transform:translateX(0)}to{transform:translateX(344px)}}
`
const assembly = `<section><svg viewBox="0 0 480 330" aria-label="LC 振荡装置">
  <path class="wire" d="M85 104V55H202 M278 55H392V83 M392 155V199H85V134"/>
  <text x="390" y="38">电感 L</text>
  <g data-lg-when="v=2" class="field" stroke="#ea940e" fill="none" stroke-width="1.8">
    <ellipse cx="394" cy="119" rx="32" ry="49"/><ellipse cx="394" cy="119" rx="45" ry="53"/>
  </g>
  <path d="M392 83a9 9 0 0 1 0 18a9 9 0 0 1 0 18a9 9 0 0 1 0 18a9 9 0 0 1 0 18" class="wire"/>
  <path data-lg-when="v=2" class="current" d="M85 104V55H392V83 M392 155V199H85V134"/>`
const apparatus = `<g data-lg-action="charge">
    <rect class="control" x="20" y="70" width="130" height="105" rx="8"/>
    <path class="wire" d="M85 70V104M49 104H121M49 134H121M85 134V175"/>
    <g data-lg-when="v=1"><text x="85" y="97" fill="#ed7c39">+ + + +</text><text x="85" y="150" fill="#3182d7">− − − −</text></g>
    <path class="line" data-lg-when="v=1" d="M55 112H115M55 119H115M55 126H115"/>
    <path class="line field" data-lg-when="v=2" d="M55 112H115M55 119H115M55 126H115"/>
    <text x="85" y="39">电容 C</text><text x="85" y="124" data-lg-when="v=0">预充电</text>
  </g>
  <g data-lg-action="close">
    <rect x="177" y="9" width="126" height="82" rx="8" class="control"/>
    <path class="wire" data-lg-when="v=0" d="M202 55L270 22"/><path class="wire" data-lg-when="v=1" d="M202 55L270 22"/>
    <path class="line" data-lg-when="v=2" d="M202 55H278"/>
    <circle cx="202" cy="55" r="5"/><circle cx="278" cy="55" r="5"/>
    <text x="240" y="80">开关 S</text>
  </g>
  <text x="240" y="138" font-size="21" data-lg-value="v"/>
  <rect x="190" y="154" width="100" height="4" rx="2" fill="var(--border)"/>
  <rect x="190" y="154" width="100" height="4" rx="2" fill="#0d9488" data-lg-level="v" style="transform-origin:190px 154px;transform:scaleX(var(--level,0));transition:transform .3s"/>`
const scope = `<rect x="20" y="219" width="440" height="100" rx="8" fill="var(--muted)"/>
  <path d="M92 269H436 M92 230V307 M178 230V307 M264 230V307 M350 230V307 M436 230V307" stroke="var(--muted-foreground)" stroke-dasharray="3 4" opacity=".55"/>
  <text x="57" y="262">电流</text><text x="57" y="284" font-size="13">I(t)</text>
  <path class="line" data-lg-when="v=0" d="M92 269H436"/><path class="line" data-lg-when="v=1" d="M92 269H436"/>
  <g data-lg-when="v=2"><path class="line" d="M92 269C120 220 150 220 178 269S236 318 264 269S322 220 350 269S408 318 436 269"/>
    <path class="beam" d="M92 230V307" stroke="#f59e0b" stroke-width="2"/></g>
  </svg></section>`
const scene = `<style>${instrumentStyles}</style>`
const circuit = assembly.replace('<section>',`<section>${scene}`)+apparatus+scope
const actions=[{id:'charge',label:'预充电'},{id:'close',label:'闭合开关'}]
const variables=[{id:'v',label:'回路状态',minimum:0,maximum:2,states:{0:'未充电',1:'已充电',2:'闭合'}}]
function runCircuit(steps) {
  let v=0
  const attempts=steps.map(action_id=>{
    const blocked=action_id==='close' && v===0
    if(!blocked) v=action_id==='charge'?1:2
    return {action_id,outcome:blocked?'blocked':'executed',values:{v},completed:v===2,feedback:blocked?'电容尚未充电，开关保持断开。':v===1?'充电完成，电场能储存在电容中。':'电路已闭合，观察周期变化的电流。'}
  })
  return {values:{v},completed:v===2,feedback:attempts.at(-1)?.feedback,history:attempts.filter(a=>a.outcome==='executed').map(a=>a.action_id),attempts}
}
function Lab({before}) {
  const [steps,setSteps] = useState([])
  const [stage,setStage] = useState(3)
  const [generation,setGeneration] = useState(0)
  useEffect(()=>{
    if(stage===3)return
    const timer = window.setTimeout(()=>setStage(stage+1),1400)
    return ()=>window.clearTimeout(timer)
  },[stage])
  const state=runCircuit(steps)
  const instructions='观察电容器的状态，建立闭合振荡回路。'
  if(before)return <section className="rounded-lg border p-5"><small>改前界面复原</small><h2 className="mt-3 text-lg font-semibold">LC 回路实验</h2><p>{instructions}</p>
    <div className="learning-state"><div><span>回路状态</span><strong>{variables[0].states[state.values.v]}</strong></div></div>
    {actions.map(a=><button className="mr-2 rounded border p-2 text-sm" key={a.id} onClick={()=>setSteps([...steps,a.id])}>{a.label}</button>)}
    <p className="my-3">{state.feedback}</p><p>操作记录 · 已执行 {state.history.length} 步</p>
    {state.attempts.map((a,i)=><p className="my-2 text-sm" key={i}>{actions.find(b=>b.id===a.action_id).label} · {a.feedback}</p>)}
    <button onClick={()=>setSteps([])}>重新实验</button></section>
  const part = [assembly,assembly+apparatus,assembly+apparatus+scope][stage]
  return <><button className="rounded border px-3 py-1.5 text-xs" disabled={stage<3} onClick={()=>{setGeneration(n=>n+1);setStage(0)}}>回放场景生成 · 模拟流</button>
    <ActivityCard key={generation} spec={{title:'LC 回路实验',instructions,variables,actions,
    ...(stage===3?{html:circuit}:{scene_preview:{body_html:part,styles:instrumentStyles}})}} state={state}
    onAction={async id=>{const next=[...steps,id];setSteps(next);return {progress:{activity:runCircuit(next)}}}} onReset={()=>setSteps([])} busy={false} /></>
}
function Preview() {
  const [tab,setTab] = useState(initialTab)
  const [before,setBefore] = useState(false)
  const [dark,setDark] = useState(false)
  const [wide,setWide] = useState(window.innerWidth > 1120)
  useEffect(() => {
    const resize = () => setWide(window.innerWidth > 1120)
    window.addEventListener('resize',resize)
    return () => window.removeEventListener('resize',resize)
  },[])
  const showRail = view === 'rail' && tab === 2 && !before && wide
  const navigate=useNavigate()
  function open(index,old) {
    setTab(index);setBefore(old)
    navigate(`${base}/${index===0?'graphs/g'+(old?'':'?review=d&session=s'):index===1?'documents/book?panel=chat':'chat/s'}`)
  }
  return <>
    <header className="flex shrink-0 flex-wrap items-center gap-1 border-b px-3 py-2 text-xs">
      <strong className="mr-3">LearnGraph · 真实组件 / 示例数据</strong>
      {tabs.map((t,i)=><button key={t} className="rounded px-2 py-1.5 aria-pressed:bg-foreground aria-pressed:text-background" aria-pressed={tab===i} onClick={()=>open(i,before)}>{t}</button>)}
      <div className="ml-auto flex items-center gap-1">{['改前对照','改后'].map((t,i)=><button key={t} className="rounded px-2 py-1.5 aria-pressed:bg-muted aria-pressed:font-semibold" aria-pressed={before===!i} onClick={()=>open(tab,!i)}>{t}</button>)}
        <label className="ml-2 flex items-center gap-1"><input type="checkbox" checked={dark} onChange={()=>{document.documentElement.classList.toggle('dark',!dark);setDark(!dark)}}/>深色</label>
      </div>
    </header>
    <main className="knowledge-preview min-h-0 flex-1 overflow-auto" data-before={before} key={`${tab}:${before}`}>
      <Routes><Route path="/w/:workspaceId/graphs/:graphId" element={<GraphWorkspacePage />} />
        <Route path="/w/:workspaceId/documents/:fileId" element={<DocumentLearningPage />} />
        <Route path="/w/:workspaceId/chat/:sessionId" element={<div className={showRail ? 'grid h-full grid-cols-[minmax(0,1fr)_minmax(420px,44%)]' : ''}>
          <div className={`mx-auto w-full space-y-4 px-4 py-6 ${tab===4?'max-w-5xl':'max-w-3xl'}`}>
          {tab===2?<><p>把振子和回路的先修改成类比，再补充振动相位和能量转换。</p>{before?<section className="rounded-lg border p-4 text-sm"><small>改前界面复原</small><h2 className="mt-3 font-semibold">图谱变更提案 · 大学物理</h2><p className="my-3">{draft.summary}</p><p>2 个节点 · 2 条关系 · 1 处资料引用</p><p className="mt-2">修订 · 电场能与磁场能</p><p>新增 · 振动相位</p></section>:<TrustedComponentRenderer fallbackId="preview-part" interactive data={{component_type:'graph_update_proposal',schema_version:'1.0',allowed_events:['confirm','reject','undo','redo'],props:{
            proposal_id:'d',session_id:before?undefined:'s',review:{version:2},mode:'update',goal_id:'goal',graph_id:'g',title:graph.title,summary:draft.summary,nodes:[],edges:[change],material_count:1,status:'proposed',confirmation_required:true,
          }}} onAction={async action=>{await fetch(`/api/sessions/s/graph-change-sets/d/${action.event}?revision=${action.payload.revision}`,{method:'POST'});await client.invalidateQueries()}} />}</>
            :tab===3?<><h2 className="font-semibold">LC 振荡 · {before?'单节点问答示例':'已确认类比的独立示例'}</h2><p>电荷过零时，为什么电流反而最大？</p><p>电容器的电场能在这一刻为零，理想回路的能量都储存在电感里，因此电流的绝对值最大。</p>
              {!before&&<><p>把电荷看作振子的位移：通过平衡点时，位移虽为零，速度却最大。这个对应只在忽略损耗时成立。</p><RelationEvidence workspace="preview" graph="g" node="n4" /></>}</>
            :<Lab before={before} />}
          </div>
          {showRail && <aside className="context-rail preview-original-rail"><BoundGraphRail workspaceId="preview" sessionId="s" graphId="g" title={graph.title} railVisible /></aside>}
        </div>} />
      </Routes>
    </main>
  </>
}
const root=createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[initialTab?`${base}/chat/s`:`${base}/graphs/g?review=d&session=s`]}><TooltipProvider><AuthProvider>
  <style>{`html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}.knowledge-preview>.document-learning-page,.knowledge-preview>.graph-workbench-page{height:100%;min-height:0!important}.knowledge-preview[data-before=true] button:has(> .lucide-book-open-check){display:none}.knowledge-preview .preview-original-rail{display:flex;height:100%;width:100%;min-height:0;flex-direction:column;padding:0 12px}`}</style>
  <Preview />
</AuthProvider></TooltipProvider></MemoryRouter></QueryClientProvider>)
if(import.meta.hot) import.meta.hot.dispose(()=>root.unmount())
