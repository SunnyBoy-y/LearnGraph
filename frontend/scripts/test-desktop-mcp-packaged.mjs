import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {readFile,mkdir} from 'node:fs/promises';

const require=createRequire(import.meta.url);
let chromium;
try { ({chromium}=require('playwright')); } catch {
  ({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));
}
const preview=JSON.parse((await readFile('../artifacts/desktop-mcp-preview.jsonl','utf8')).trim().split('\n')[0]);
const output=join(process.cwd(),'../artifacts/desktop-mcp');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
try {
  const page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/settings/tools?tab=extensions&extensionTab=mcp',preview.url).href);
  await page.getByRole('button',{name:'本机启动',exact:true}).click({timeout:120000});
  for (const [width,height] of [[1280,800],[390,844]]) {
    await page.setViewportSize({width,height});
    for (const dark of [false,true]) {
      await page.evaluate(d=>document.documentElement.classList.toggle('dark',d),dark);
      const dialog=page.getByRole('dialog');
      await dialog.evaluate(async el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
      assert.equal(await page.getByText('镜像 SHA256').count(),0);
      assert.equal(await page.getByLabel('工作目录').count(),1);
      assert.equal(await dialog.evaluate(el=>el.scrollWidth>el.clientWidth),false);
      const bounds=await dialog.boundingBox();
      assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width);
      assert.ok(bounds.y>=0&&bounds.y+bounds.height<=height);
      await page.screenshot({path:join(output,`packaged-${width}-${dark?'dark':'light'}.png`)});
    }
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({packaged:true,viewports:[1280,390],themes:['light','dark'],errors}));
} finally {await browser.close();}
