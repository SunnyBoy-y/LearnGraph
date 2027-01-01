let mode="SUCCEEDED";
export const counters={page:0,statistics:0,tasks:0};
const records=Array.from({length:125},(_,i)=>({id:String(i+1),workspace_id:"performance-preview",original_name:"notes-"+String(i+1).padStart(3,"0")+".md",size_bytes:1024+i,sha256:"0".repeat(64),mime_type:"text/markdown",storage_status:"stored",parse_status:i%4?"indexed":"pending",parse_capability:"built_in",source:"library_upload",origin:"learning",directories:[],created_at:new Date(Date.UTC(2026,11,1,0,i)).toISOString()}));
const originalFetch=window.fetch.bind(window);
window.fetch=async(input,init)=>{
 const url=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url,location.href);
 if(!url.pathname.startsWith("/api/v1/"))return originalFetch(input,init);
 let data:unknown=[];
 const path=url.pathname.slice(7);
 if(path==="/files/library/page"){
  counters.page++;
  const filtered=records.filter(row=>!url.searchParams.get("q")||row.original_name.includes(url.searchParams.get("q")!)).sort((a,b)=>b.created_at.localeCompare(a.created_at));
  const size=Number(url.searchParams.get("page_size")||20),page=Math.min(Number(url.searchParams.get("page")||1),Math.max(1,Math.ceil(filtered.length/size)));
  data={items:filtered.slice((page-1)*size,page*size),total_count:filtered.length,page,page_size:size};
 }else if(path==="/files/library/stats"){
  counters.statistics++;data={counts:{all:125,indexed:93,pending:32},origin_counts:{all:125,learning:125},total_bytes:records.reduce((sum,row)=>sum+row.size_bytes,0),directories:[]};
 }else if(path.startsWith("/sandbox/agent-tasks")){
  counters.tasks++;data={tasks:[{task_id:"preview-task",title:"??????",status:mode,created_at:"2026-12-30T00:00:00Z",updated_at:"2026-12-30T00:00:00Z"}]};
 }else if(path.includes("/sessions/page"))data={items:[],has_more:false,total_count:0};
 else if(path.endsWith("/capabilities"))data={};
 if(init?.method && init.method!=="GET")return new Response(JSON.stringify({detail:"Read-only verification preview"}),{status:405});
 window.dispatchEvent(new Event("preview-request"));
 return new Response(JSON.stringify(data),{headers:{"Content-Type":"application/json"}});
};

export const setMode=(value:string)=>{mode=value;};
