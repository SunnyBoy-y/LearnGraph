import assert from 'node:assert/strict';
const tab = (await (await fetch('http://127.0.0.1:9237/json/list')).json()).find(t=>t.type==='page');
const ws=new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(resolve=>ws.addEventListener('open',resolve,{once:true}));
let id=0;
const pending=new Map(), errors=[];
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);} if(m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);});
async function send(method,params={}){const i=++id; const r=await new Promise(resolve=>{pending.set(i,resolve);ws.send(JSON.stringify({id:i,method,params}));});assert(!r.error,JSON.stringify(r.error));return r.result;}
async function evaluate(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});assert(!r.exceptionDetails,r.exceptionDetails?.exception?.description);return r.result.value;}
async function until(expression){for(let i=0;i<120;i++){if(await evaluate(expression))return;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error(expression);}
async function viewport(width,height,mobile=false){await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});await send('Emulation.setTouchEmulationEnabled',{enabled:mobile});}
try {
await send('Runtime.enable'); await send('Page.enable'); await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled',{enabled:true}); await viewport(1380,900);
await send('Page.navigate',{url:'http://127.0.0.1:5187/visualization-preview.html'});
await until("document.querySelectorAll('.visualization-frame__title').length===8 && document.querySelectorAll('.recharts-pie-sector').length===4");
const measure=`({titles:[...document.querySelectorAll('.visualization-frame__title')].map(h=>[h.textContent,getComputedStyle(h).fontSize,getComputedStyle(h.parentElement).backgroundColor]), graphHeights:[...document.querySelectorAll('.stream-ui__graph-scroll')].map(g=>g.clientHeight), viewport:innerWidth, documentWidth:document.documentElement.scrollWidth, plotHeights:[...document.querySelectorAll('.visualization-frame__plot')].map(e=>e.clientHeight), palette:getComputedStyle(document.querySelector('.chart-legend i')).backgroundColor})`;
const desktop=await evaluate(measure);console.log('desktop',desktop);
assert(desktop.titles.every(([,size,bg])=>size==='16px'&&bg==='rgba(0, 0, 0, 0)'));
assert(desktop.documentWidth===desktop.viewport);
assert(await evaluate(`!document.querySelector('[aria-label="各模块学习投入时长"] .stream-ui__chart-context').textContent.includes('%')`));
await evaluate(`document.querySelector('.stream-ui__data-point').focus()`);
await until(`!!document.querySelector('.stream-ui__guide') && document.querySelector('.chart-tooltip').textContent.includes('68')`);
await evaluate(`document.activeElement.blur();document.querySelector('[data-ui-component="metric"] button[aria-label="让 AI 解释"]').click()`);
assert(await evaluate(`document.querySelector('output').textContent.includes('核心学习指标')`));
await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent==='切换主题').click();[...document.querySelectorAll('button')].find(b=>b.textContent==='左边栏').click();[...document.querySelectorAll('button')].find(b=>b.textContent==='右边栏').click()`);
await until("document.documentElement.classList.contains('dark') && document.querySelectorAll('aside').length===2");
const narrow=await evaluate(measure);console.log('narrow/dark',narrow);assert(narrow.palette!==desktop.palette);
await evaluate(`document.querySelector('[aria-label="放大预览 学习闭环流程图"]').click()`);
await until(`!!document.querySelector('.stream-ui__graph[data-expanded] input[type=search], .stream-ui__graph[data-expanded] [aria-label="查找节点"]')`);
const opened=await evaluate(`({ panel:document.querySelector('.fullscreen-preview--expanded')?.getBoundingClientRect().width, center:document.querySelector('.chat-canvas-page').clientWidth, nodes:document.querySelectorAll('.stream-ui__graph[data-expanded] [data-graph-node]').length })`);
assert(Math.abs(opened.panel-opened.center)<=2);assert.equal(opened.nodes,6);
await evaluate(`(()=>{const svg=document.querySelector('.stream-ui__graph[data-expanded] svg[role=group]');svg.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,cancelable:true}));})()`);
await until(`!document.querySelector('.stream-ui__graph[data-expanded] [data-graph-camera]').getAttribute('transform').includes('scale(1)')`);
const camera=await evaluate(`document.querySelector('.stream-ui__graph[data-expanded] [data-graph-camera]').getAttribute('transform')`);
await evaluate(`document.querySelector('[data-preview-exit]').click()`);
await until(`!document.querySelector('.stream-ui__graph[data-expanded]')`);
assert(await evaluate(`document.querySelector('[aria-label="学习闭环流程图"] [data-graph-camera]').getAttribute('transform')`)===camera);
await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent==='左边栏').click();[...document.querySelectorAll('button')].find(b=>b.textContent==='右边栏').click()`);
await viewport(390,844,true);
await until(`innerWidth===390 && matchMedia('(pointer: coarse)').matches`);
const mobile=await evaluate(measure);console.log('mobile',mobile);assert.equal(mobile.documentWidth,390);
await until(`(()=>{const actions=document.querySelector('.inline-content__actions--floating');return actions && getComputedStyle(actions).opacity==='1';})()`);
const more=await evaluate(`(()=>{const b=document.querySelector('[aria-label="更多操作：学习闭环流程图"]');b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[more]});await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
await until(`!!document.querySelector('[role=menu]')`);
assert(await evaluate(`[...document.querySelectorAll('[role=menuitem]')].some(e=>e.textContent==='全屏')`));
await viewport(1280, 880);
await send('Page.navigate', {url:'http://127.0.0.1:5187/genui-preview.html'});
await until(`!!document.querySelector('.rich-doc .visualization-frame .stream-ui__chart')`);
await evaluate(`(()=>{const s=document.querySelector('[aria-label="生成阶段"]');s.value='0';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
await until(`!document.querySelector('.rich-doc .stream-ui__chart')`);
await evaluate(`(()=>{const s=document.querySelector('[aria-label="生成阶段"]');s.value='2';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
await until(`!!document.querySelector('.rich-doc .visualization-frame .stream-ui__chart')`);
assert.deepEqual(errors,[]);
console.log('Browser checks passed');
} finally {ws.close();}
