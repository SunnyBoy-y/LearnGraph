import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let chromium;
try {({chromium}=require('playwright'));}
catch {({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));}
const [file,label,mode]=process.argv.slice(2);
assert.ok(file&&['before','after'].includes(label)&&['healthy','unreadable'].includes(mode));
const preview=JSON.parse((await readFile(file,'utf8')).trim().split('\n')[0]);
const output=join(process.cwd(),'../artifacts/native-mcp-preparation');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
let page;
try {
  page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN'});
  const errors=[],mutations=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.method()==='POST'&&request.url().includes('/mcp/servers/'))mutations.push(request.url());});
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/settings/tools?tab=extensions&extensionTab=mcp',preview.url).href);
  await page.getByRole('button',{name:'本机启动',exact:true}).click({timeout:120000});
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('heading',{name:'本机 MCP 启动规范'}).waitFor();
  assert.equal(await dialog.getByText('镜像 SHA256').count(),0);
  if(mode==='healthy') {
    assert.match(await dialog.getByLabel('工作目录').inputValue(),/sample-project$/);
    await dialog.getByText(/已配置：PREVIEW_API_KEY/).waitFor();
  } else {
    assert.equal(await dialog.getByLabel('工作目录').inputValue(),'');
    if(label==='after') {
      await dialog.getByRole('alert').filter({hasText:'暂时不可读取'}).waitFor();
      await dialog.getByText(/已配置：暂不可读/).waitFor();
    } else {
      assert.equal(await dialog.getByRole('alert').count(),0);
      await dialog.getByText(/已配置：无/).waitFor();
    }
  }
  assert.equal((await dialog.innerText()).includes('synthetic-mcp-fixture-secret'),false);
  for(const [width,height] of [[1280,800],[390,844]]) {
    await page.setViewportSize({width,height});
    for(const dark of [false,true]) {
      await page.evaluate(value=>document.documentElement.classList.toggle('dark',value),dark);
      await dialog.evaluate(async element=>Promise.allSettled(element.getAnimations().map(animation=>animation.finished)));
      const bounds=await dialog.boundingBox();
      assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width);
      assert.ok(bounds.y>=0&&bounds.y+bounds.height<=height);
      assert.equal(await dialog.evaluate(element=>element.scrollWidth>element.clientWidth),false);
      await page.screenshot({path:join(output,`${label}-${mode}-${width}-${dark?'dark':'light'}.png`)});
    }
  }
  assert.deepEqual(errors,[]);assert.deepEqual(mutations,[]);
  console.log(JSON.stringify({label,mode,packaged:true,errors,mutations,viewports:[1280,390],themes:['light','dark']}));
} catch(error) {
  if(page) {console.error((await page.locator('body').innerText()).slice(-5000));await page.screenshot({path:join(output,`${label}-${mode}-inspection.png`)});}
  throw error;
} finally {await browser.close();}
