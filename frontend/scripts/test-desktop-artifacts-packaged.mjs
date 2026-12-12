import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let chromium;
try{({chromium}=require('playwright'));}catch{({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));}
const preview=JSON.parse((await readFile('../artifacts/desktop-artifacts-preview.jsonl','utf8')).trim().split('\n')[0]);
const output=join(process.cwd(),'../artifacts/desktop-artifacts');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
  const page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN',acceptDownloads:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/chat/preview-chat',preview.url).href);
  const card=page.locator('section[aria-label="Native project report"]');
  await card.waitFor({timeout:120000});
  for(const [width,height] of [[1280,800],[390,844]]){
    await page.setViewportSize({width,height});
    for(const dark of [false,true]){
      await page.evaluate(d=>document.documentElement.classList.toggle('dark',d),dark);
      await card.scrollIntoViewIfNeeded();
      await card.getByText(/本机文件|Local file/,{exact:true}).waitFor();
      assert.equal(await card.evaluate(el=>el.scrollWidth>el.clientWidth),false);
      await page.screenshot({path:join(output,`packaged-${width}-${dark?'dark':'light'}.png`)});
      const downloaded=page.waitForEvent('download');
      await card.getByRole('button',{name:/下载|Download/}).click();
      const file=await downloaded;
      assert.equal(file.suggestedFilename(),'weekly-study-report.txt');
      assert.match(await readFile(await file.path(),'utf8'),/^NATIVE SNAPSHOT PROOF/);
      await card.getByRole('button',{name:/预览|Preview/}).click();
      const dialog=page.getByRole('dialog');
      await dialog.getByText(/NATIVE SNAPSHOT PROOF/).waitFor();
      assert.equal(await dialog.getByText(/LIVE FILE CHANGED/).count(),0);
      assert.equal(await dialog.evaluate(el=>el.scrollWidth>el.clientWidth),false);
      const bounds=await dialog.boundingBox();
      assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width);
      assert.ok(bounds.y>=0&&bounds.y+bounds.height<=height);
      await page.screenshot({path:join(output,`packaged-preview-${width}-${dark?'dark':'light'}.png`)});
      await dialog.getByRole('button',{name:/^关闭$|^Close$/}).last().click();
    }
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({packaged:true,viewports:[1280,390],themes:['light','dark'],
    download:'original filename and immutable bytes',preview:'snapshot differs from live source',errors}));
}finally{await browser.close();}
