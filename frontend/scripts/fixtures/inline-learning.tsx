import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/index.css'
import { AnswerParts } from '@/components/chat/answer-parts'
import { MessageReading } from '@/components/chat/message-reading'
import { groupPartsForDisplay } from '@/features/chat/chat-message-parts'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import type { MessagePart } from '@/types/sessions'

const params = new URLSearchParams(location.search)
document.documentElement.classList.toggle('dark', params.has('dark'))
const unavailable = async (): Promise<never> => { throw new Error('Preview has no backend') }
const auth: AuthContextValue = {
  authenticated: false, username: '', avatarUrl: null, workspaceId: 'preview', userId: '', workspaceName: '', isSystemAdmin: false,
  effectivePermissions: [], mustChangePassword: null, updateProfile: () => {}, setWorkspaceId: unavailable,
  login: unavailable, demoLogin: unavailable, register: unavailable, changePassword: unavailable, deleteAccount: unavailable, logout: unavailable,
}
const node = (id: string, tag: string, attrs: Record<string, string>, text = '') => ({id, tag, attrs, text})
const nodes = [
  node('reference', 'circle', {cx:'200',cy:'120',r:'100',fill:'none',stroke:'#94a3b8','stroke-dasharray':'5 5'}),
  node('disk','circle',{cx:'200',cy:'120',r:'50',fill:'#14b8a6','fill-opacity':'0.15',stroke:'#0d9488','stroke-width':'2.5'}),
  node('line','line',{x1:'200',y1:'120',x2:'250',y2:'120',stroke:'#0d9488','stroke-width':'2'}),
  node('center','circle',{cx:'200',cy:'120',r:'3.5',fill:'#0d9488'}),
  node('label','text',{x:'223',y:'110',fill:'#0d9488','font-size':'16'},'r'),
  node('guide','text',{x:'322',y:'104',fill:'#768496','font-size':'16'},'参照半径 10 cm'),
  node('formula','text',{x:'322',y:'144',fill:'#0d9488','font-size':'25'},'S = πr²'),
]
const controls = [{kind:'slider',name:'r',label:'半径',min:1,max:10,step:1,value:5,unit:'cm',
  bind:[{target:'disk',attr:'r',expr:['r',10,'*']},{target:'line',attr:'x2',expr:[200,'r',10,'*','+']},{target:'label',attr:'x',expr:[198,'r',5,'*','+']}],
  output:{label:'面积',expr:[Math.PI,'r','*','r','*'],digits:2,unit:'cm²'}}]
const text = (id:string, content:string): MessagePart => ({id, status:'completed', type:'text', content, data:{kind:'final_answer',answer_flow:'ordinal'}})
const circle: MessagePart[] = [
  text('lead','### 半径翻倍，面积为什么变成四倍？\n\n圆的面积由 **半径的平方** 决定。虚线表示半径为 10 cm 的参照圆。'),
  {id:'radius',type:'svg',status:'completed',data:{block_id:'radius',title:'圆的半径与面积',view_box:'0 0 560 240',state:'complete',display_mode:'inline',layout:'inline',nodes,controls}},
  text('end','半径从 5 cm 增加到 10 cm，面积就从 25π cm² 增加到 100π cm²。长度扩大了两倍，面积扩大了 **四倍**。'),
]
const graph: MessagePart[] = [
  text('lead','### 一次数据库查询经过了哪些环节？\n\n应用把查询交给 JDBC，由驱动转换为数据库能理解的请求。'),
  {id:'chain',type:'ui',status:'completed',data:{protocol:'suip/0.1',block_id:'chain',component:'graph',state:'completed',revision:1,props:{title:'请求路径',source_note:'教学简图，省略连接池与事务管理',data_kind:'example'},nodes:['应用程序','JDBC','数据库驱动','数据库'].map((label,i)=>({id:`n${i}`,label})),edges:[0,1,2].map(i=>({id:`e${i}`,source:`n${i}`,target:`n${i+1}`}))}},
  {id:'details',type:'ui',status:'completed',data:{protocol:'suip/0.1',block_id:'details',component:'document',state:'completed',revision:1,props:{title:'查询过程'},blocks:[
    {id:'first',type:'card'}, {id:'h1',parent_id:'first',type:'heading',level:3,text:'统一接口'}, {id:'p1',parent_id:'first',type:'paragraph',text:'Java 代码使用同一组接口建立连接、发送查询和读取结果。'},
    {id:'second',type:'card'}, {id:'h2',parent_id:'second',type:'heading',level:3,text:'驱动适配'}, {id:'p2',parent_id:'second',type:'paragraph',text:'切换数据库时，需要对应的驱动；不同数据库的 SQL 方言仍可能有差异。'},
  ]}},
]
const data = params.has('graph') ? graph : circle
const answer = groupPartsForDisplay(data.map((p,sequence)=>({...p,sequence}))).find(group=>group.kind==='parts')
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient()}><AuthContext.Provider value={auth}><MemoryRouter>
  <main className="is-assistant" style={{maxWidth:744,margin:'auto',padding:'24px 20px 32px'}}>
    <header style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:24}}><strong>LearnGraph</strong><small className="text-muted-foreground">本地渲染预览 · 固定示例</small></header>
    <div data-message-content><MessageReading><div className="message-answer-segment answer-flow"><AnswerParts parts={answer?.parts ?? []}/></div></MessageReading></div>
  </main>
</MemoryRouter></AuthContext.Provider></QueryClientProvider>)
