import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let chromium;
try{({chromium}=require('playwright'));}catch{({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));}
const before=process.argv.includes('--before');
const file=before?'desktop-native-input-before.jsonl':'desktop-native-input-after.jsonl';
const preview=JSON.parse((await readFile(join('../artifacts',file),'utf8')).trim().split('\n')[0]);
const proof=JSON.parse(await readFile(join(preview.profile,'native-input-proof.json'),'utf8'));
assert.equal(proof.exists,!before);
if(!before) assert.equal(proof.bytes_match,true);
const output=join(process.cwd(),'../artifacts/desktop-native-inputs');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
let page;
try{
  page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/chat/preview-input-chat',preview.url).href);
  await page.getByText('Prepare the original input for native Windows tools.',{exact:true}).first().waitFor({timeout:60000});
  const expand=page.getByRole('button',{name:/展开右侧工作台|Expand right workspace/});
  if(await expand.count()) await expand.first().click();
  await page.getByRole('button',{name:/打开工作台标签|Open workspace tab/}).click({timeout:60000});
  await page.getByRole('button',{name:/^会话文件$|^Chat files$/}).click();
  const panel=page.getByRole('region',{name:/本机文件树|Local file tree/});
  await panel.getByRole('tree').waitFor({timeout:60000});
  if(before){
    assert.equal(await panel.getByRole('treeitem').count(),0);
  }else{
    const parts=proof.path.split('/');
    for(let i=0;i<parts.length-1;i++) await panel.getByRole('treeitem',{name:parts.slice(0,i+1).join('/'),exact:true}).click();
    await panel.getByRole('treeitem',{name:new RegExp('original-input\\.zip$')}).waitFor();
  }
  for(const [width,height] of [[1280,800],[390,844]]){
    await page.setViewportSize({width,height});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const show=page.getByRole('button',{name:/展开右侧工作台|Expand right workspace/});
    if(await show.count()) await show.first().click();
    await panel.waitFor({state:'visible'});
    for(const dark of [false,true]){
      await page.evaluate(d=>document.documentElement.classList.toggle('dark',d),dark);
      await panel.scrollIntoViewIfNeeded();
      await panel.evaluate(async el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
      assert.equal(await panel.evaluate(el=>el.scrollWidth>el.clientWidth),false);
      await page.screenshot({path:join(output,`${before?'before':'after'}-${width}-${dark?'dark':'light'}.png`)});
    }
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({before,physical_input:proof.exists,bytes_match:proof.bytes_match,
    viewports:[1280,390],themes:['light','dark'],errors}));
}catch(error){
  if(page){
    console.error(JSON.stringify(await page.evaluate(()=>({width:innerWidth,path:location.pathname,
      text:document.body.innerText.slice(0,5000),buttons:[...document.querySelectorAll('button')]
        .filter(el=>el.getBoundingClientRect().width&&getComputedStyle(el).visibility!=='hidden')
        .map(el=>({label:el.getAttribute('aria-label'),text:el.textContent.slice(0,80)}))}))));
    await page.screenshot({path:join(output,`${before?'before':'after'}-inspection.png`)});
  }
  throw error;
}finally{await browser.close();}
