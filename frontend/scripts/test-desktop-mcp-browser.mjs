import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {mkdir} from 'node:fs/promises';

const require=createRequire(import.meta.url);
let chromium;
try { ({chromium}=require('playwright')); } catch {
  ({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));
}
const before=process.argv.includes('--before');
const output=join(process.cwd(),'../artifacts/desktop-mcp');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
try {
  for (const [width,height] of [[1280,800],[390,844]]) {
    for (const dark of [false,true]) {
      const page=await browser.newPage({viewport:{width,height}});
      const errors=[];page.on('pageerror',error=>errors.push(error.message));
      await page.goto(`http://127.0.0.1:5204/scripts/fixtures/desktop-mcp.html?${dark?'dark&':''}${before?'web':''}`);
      await page.getByRole('button',{name:before?'隔离启动':'本机启动'}).click();
      const dialog=page.getByRole('dialog');await dialog.waitFor();
      await dialog.evaluate(async el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
      await page.screenshot({path:join(output,`${before?'before':'after'}-${width}-${dark?'dark':'light'}.png`)});
      const overflow=await dialog.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,
        children:[...el.querySelectorAll('*')].filter(e=>e.getBoundingClientRect().right>el.getBoundingClientRect().right)
          .map(e=>({tag:e.tagName,cls:e.className,width:e.getBoundingClientRect().width,text:e.textContent.slice(0,80)}))}));
      if (overflow.scroll>overflow.width) console.log(JSON.stringify(overflow));
      if (!before) assert.equal(overflow.scroll>overflow.width,false);
      const bounds=await dialog.boundingBox();
      if (!before) assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width);
      if (!before) assert.ok(bounds.y>=0 && bounds.y+bounds.height<=height);
      if (!before) {
        assert.equal(await page.getByLabel('工作目录').inputValue(),'C:\\MCP\\notes');
        assert.equal(await page.getByText('镜像 SHA256').count(),0);
        assert.equal(await page.getByRole('button',{name:'审批已登记规范'}).isDisabled(),true);
      }
      await page.screenshot({path:join(output,`${before?'before':'after'}-${width}-${dark?'dark':'light'}.png`)});
      assert.deepEqual(errors,[]);await page.close();
      console.log(JSON.stringify({before,width,height,dark,errors}));
    }
  }
} finally { await browser.close(); }
