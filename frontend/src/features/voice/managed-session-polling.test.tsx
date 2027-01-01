import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useManagedSessionTasks } from "./managed-session-tasks";

const api=vi.hoisted(()=>({get:vi.fn()}));
vi.mock("@/api/client",()=>({apiClient:api}));
vi.mock("@/api/voice",()=>({acknowledgeVoiceScene:vi.fn()}));
vi.mock("./voice-task-canvas",()=>({VoiceTaskCanvas:()=>null}));
vi.mock("@/lib/network-quality",()=>({adaptivePollInterval:(delay:number)=>delay}));

let visible=true;
beforeEach(()=>{
 vi.useFakeTimers();visible=true;api.get.mockReset();
 vi.spyOn(document,"visibilityState","get").mockImplementation(()=>visible?"visible":"hidden");
});
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();});
const advance=async(ms=0)=>{await act(async()=>{await vi.advanceTimersByTimeAsync(ms);});};

it("backs off empty sessions and refreshes immediately on returning to the page",async()=>{
 api.get.mockResolvedValue({tasks:[]});
 renderHook(()=>useManagedSessionTasks("parent"));await advance();
 expect(api.get).toHaveBeenCalledTimes(1);
 await advance(29_999);expect(api.get).toHaveBeenCalledTimes(1);
 await advance(1);expect(api.get).toHaveBeenCalledTimes(2);
 visible=false;act(()=>document.dispatchEvent(new Event("visibilitychange")));
 await advance(120_000);expect(api.get).toHaveBeenCalledTimes(2);
 visible=true;act(()=>document.dispatchEvent(new Event("visibilitychange")));await advance();
 expect(api.get).toHaveBeenCalledTimes(3);
});

it("polls running work quickly, backs off completed work and retains stable snapshots",async()=>{
 let status="RUNNING";
 api.get.mockImplementation(async()=>({tasks:[{task_id:"task",status,title:"Work",created_at:"2026-12-30T00:00:00Z",updated_at:"2026-12-30T00:00:00Z"}]}));
 const view=renderHook(()=>useManagedSessionTasks("parent"));await advance();
 const before=view.result.current.tasks;
 await advance(1000);expect(api.get).toHaveBeenCalledTimes(2);
 expect(view.result.current.tasks).toBe(before);
 status="SUCCEEDED";await advance(1000);expect(api.get).toHaveBeenCalledTimes(3);
 await advance(29_999);expect(api.get).toHaveBeenCalledTimes(3);
 await advance(1);expect(api.get).toHaveBeenCalledTimes(4);
});

it("does not publish a response from a previous session or poll after unmount",async()=>{
 let resolve!:(value:{tasks:unknown[]})=>void;
 api.get.mockImplementationOnce(()=>new Promise(done=>{resolve=done;})).mockResolvedValue({tasks:[]});
 const view=renderHook(({id})=>useManagedSessionTasks(id),{initialProps:{id:"old"}});
 view.rerender({id:"new"});await advance();
 await act(async()=>resolve({tasks:[{task_id:"stale",status:"RUNNING"}]}));
 expect(view.result.current.tasks).toEqual([]);
 view.unmount();const count=api.get.mock.calls.length;
 await advance(120_000);expect(api.get).toHaveBeenCalledTimes(count);
});

it("fetches voice snapshots with at most four concurrent requests",async()=>{
 const tasks=Array.from({length:9},(_,i)=>({task_id:"t"+i,status:"SUCCEEDED",title:"Work",
  spec_json:{association:{voice_session_id:"v"+i}}}));
 let active=0,max=0;
 api.get.mockImplementation(async(url:string)=>{
  if(url.startsWith("/sandbox/"))return {tasks};
  if(url.includes("/transcript"))return {turns:[]};
  active++;max=Math.max(max,active);await new Promise(done=>setTimeout(done,10));active--;
  return {session_epoch:1,tasks:[],results:[]};
 });
 renderHook(()=>useManagedSessionTasks("parent"));await advance(50);
 expect(max).toBe(4);
 expect(api.get.mock.calls.filter(([url])=>/^\/voice\/sessions\/v\d+$/.test(String(url)))).toHaveLength(9);
});
