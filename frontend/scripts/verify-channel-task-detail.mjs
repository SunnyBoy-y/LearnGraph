import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const require = createRequire(import.meta.url)
const { chromium } = (()=>{try{return require('playwright')}catch{return createRequire(path.join(process.env.APPDATA,'npm/node_modules/'))('@playwright/cli/node_modules/playwright')}})()
const frontend = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = process.argv[2] || path.join(tmpdir(),'learngraph-channel-tasks-qa')
mkdirSync(out,{recursive:true})
const port = Number(process.env.CHANNEL_TASK_QA_PORT || 48373)
const origin = 'http://127.0.0.1:'+port
const server=spawn(process.execPath,[path.join(frontend,'node_modules/vite/bin/vite.js'),'--host','127.0.0.1','--port',String(port),'--strictPort'],{cwd:frontend,windowsHide:true,stdio:['ignore','pipe','pipe']})
let serverLog=''
server.stdout.on('data',b=>{serverLog+=b});server.stderr.on('data',b=>{serverLog+=b})
const abortAfter=Date.now()+90000
let browser, baselineFile
try {
  while(!serverLog.includes('Local:') && Date.now()<abortAfter && server.exitCode===null){await new Promise(r=>setTimeout(r,300))}
  if(server.exitCode!==null || !serverLog.includes('Local:'))throw new Error('QA server failed: '+serverLog)
  browser=await chromium.launch({executablePath:process.env.LEARNGRAPH_CHROMIUM || undefined})
  const page=await browser.newPage({viewport:{width:1280,height:850}})
  // The preview mounts the real channel page; only platform data and model outputs are synthetic.
  // Fulfill its private harness HTML in memory without touching the production entry or real network.
  await page.route('**/*',async route=>{
    const u=new URL(route.request().url())
    if(u.origin!==origin)return route.abort()
    if(u.pathname!=='/qa-channel-tasks-preview')return route.continue()
    return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@vite/client"></script><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;await import("/channel-hub-preview.tsx")</script></body></html>'})
  })
  if(process.env.CHANNEL_TASK_BASELINE){
    const homeHeader=page.getByTestId('channel-detail-header')
    const ref=process.env.CHANNEL_TASK_BASELINE
    if(!/^[a-f\d]{7,40}$/i.test(ref))throw new Error('Expected baseline commit SHA')
    const name='.qa-hub-baseline-'+randomUUID()+'.tsx'
    baselineFile=path.join(frontend,'src/features/channels',name)
    writeFileSync(baselineFile,execFileSync('git',['show',ref+':frontend/src/features/channels/channel-hub-page.tsx'],{cwd:frontend,maxBuffer:2*1024*1024}),{flag:'wx'})
    const matcher='**/src/features/channels/channel-hub-page.tsx*'
    const previous=async route=>{const response=await route.fetch({url:route.request().url().replace('channel-hub-page.tsx',name)});return route.fulfill({response})}
    await page.route(matcher,previous)
    await page.goto(origin+'/qa-channel-tasks-preview',{timeout:120000})
    await homeHeader.waitFor({timeout:120000})
    assert.equal(await homeHeader.getByRole('button',{name:'后台任务',exact:true}).count(),0)
    await homeHeader.screenshot({path:path.join(out,'before-header.png')})
    await page.unroute(matcher,previous)
  }
  await page.goto(origin+'/qa-channel-tasks-preview',{timeout:120000})
  await page.getByRole('button',{name:'助手信息',exact:true}).waitFor({timeout:120000})
  await page.evaluate(async()=>{
    const {channelTasks}=await import('/src/api/channel-tasks.ts')
    let row={id:'demo-scope',goal:'对比三份复习资料，整理最容易丢分的题',status:'blocked',version:1,delivery_status:'none',updated_at:'2026-12-08',watch_interval_seconds:null,channel:'feishu',conversation_title:'飞书 · 学习助手',cycle:1,result:'第三份是扫描件，暂时无法读取。可以移除它后继续。',created_at:'2026-12-08',resources:[{id:'a',name:'操作系统讲义.pdf'},{id:'b',name:'期末样卷.pdf'},{id:'c',name:'扫描件.pdf'}],completed_files:2,can_change:true}
    channelTasks.list=async()=>({tasks:[row]});channelTasks.detail=async()=>row
    channelTasks.revise=async(_conv,_id,body)=>row={...row,goal:body.goal,version:row.version+1,status:'queued',result:'',resources:row.resources.filter(f=>body.resources.includes(f.id))}
    channelTasks.cancel=async()=>row={...row,version:row.version+1,status:'cancelled',can_change:false}
  })
  await page.getByRole('button',{name:'助手信息',exact:true}).click()
  await page.getByTestId('channel-assistant-info').screenshot({path:path.join(out,'tools.png')})
  await page.getByRole('button',{name:'后台任务',exact:true}).click()
  await page.getByRole('button',{name:/对比三份复习资料/}).click()
  const panel=page.getByRole('dialog',{name:'后台任务'}).or(page.getByRole('dialog',{name:'任务详情'}))
  await panel.getByText('阻塞原因').waitFor()
  await panel.screenshot({path:path.join(out,'detail.png')})
  await panel.getByRole('button',{name:'调整任务'}).click()
  await panel.getByLabel('新任务目标').fill('仅用讲义和样卷，整理易错题')
  await panel.getByRole('checkbox',{name:'扫描件.pdf'}).uncheck()
  await panel.screenshot({path:path.join(out,'revise.png')})
  await panel.getByRole('button',{name:'保存调整'}).click()
  await panel.getByText(/第 2 版/).waitFor()
  await page.setViewportSize({width:390,height:844})
  await panel.getByRole('button',{name:'取消任务'}).click()
  await panel.getByRole('button',{name:'确认取消任务'}).click()
  await panel.getByText(/已取消 · 第 3 版/).waitFor()
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  console.log('PASS: actual channel hub entry, scoped detail, revision with a removed file, confirmed cancellation and 390px viewport. '+out)
} finally { if(browser)await browser.close(); server.kill(); if(baselineFile && existsSync(baselineFile))unlinkSync(baselineFile) }
