import {counters,setMode} from "./performance-repairs-mock";
﻿import {useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {MemoryRouter,Routes,Route} from "react-router-dom";
import {AuthContext,type AuthContextValue} from "@/features/auth/auth-context-value";
import {TooltipProvider} from "@/components/ui/tooltip";
import {ContextMenuProvider} from "@/components/shared/context-menu";
import {SourcesPage} from "@/features/resources/resource-pages";
import {useManagedSessionTasks} from "@/features/voice/managed-session-tasks";
import {conversationTaskRows} from "@/features/voice/task-rounds";
import type {Message} from "@/types/sessions";
import type {VoiceTask} from "@/features/voice/voice-tasks";
import "@/index.css";
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
const auth={authenticated:true,username:"preview",workspaceId:"performance-preview",userId:"preview",workspaceName:"????",effectivePermissions:["*"],isSystemAdmin:true,mustChangePassword:false,avatarUrl:null,updateProfile:()=>{}} as AuthContextValue;
export function Preview(){
 const [counts,setCounts]=useState({...counters}),[elapsed,setElapsed]=useState<string>("");
 const {tasks}=useManagedSessionTasks("preview-parent");
 useEffect(()=>{const changed=()=>setCounts({...counters});window.addEventListener("preview-request",changed);changed();return()=>window.removeEventListener("preview-request",changed);},[]);
 const measure=()=>{
  const messages=Array.from({length:5000},(_,i)=>({id:"m"+i,role:i%2?"assistant":"user",created_at:"2026-12-30T00:00:00Z",provider_trace:{}})) as Message[];
  const work=Array.from({length:50},(_,i)=>({taskId:"t"+i,parentMessageId:"m"+(4998-i*2)})) as VoiceTask[];
  const start=performance.now();const rows=conversationTaskRows(messages,work);setElapsed((performance.now()-start).toFixed(2)+" ms / "+rows.length+" rows");
 };
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column"}}>
  <header style={{padding:12,borderBottom:"1px solid var(--border)",display:"flex",flexWrap:"wrap",gap:12,alignItems:"center"}}>
   <strong>性能修复验证预览</strong><span>隔离样本 · 使用真实资料库组件，不访问真实数据</span>
   <output data-testid="request-counts">翻页 {counts.page} / 统计 {counts.statistics} / 任务 {counts.tasks}</output>
   <button onClick={()=>{setMode("RUNNING");window.dispatchEvent(new Event("focus"));}}>运行任务</button>
   <button onClick={()=>{setMode("SUCCEEDED");window.dispatchEvent(new Event("focus"));}}>完成任务</button>
   <span data-testid="task-status">{tasks[0]?.status??"loading"}</span>
   <button onClick={measure}>测量长会话任务匹配</button><output data-testid="matching-time">{elapsed}</output>
  </header>
  <section style={{flex:1,minHeight:0}}><SourcesPage/></section>
 </main>;
}
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><TooltipProvider><ContextMenuProvider><MemoryRouter initialEntries={["/w/performance-preview/sources"]}><Routes><Route path="/w/:workspaceId/sources" element={<Preview/>}/></Routes></MemoryRouter></ContextMenuProvider></TooltipProvider></AuthContext.Provider></QueryClientProvider>);
