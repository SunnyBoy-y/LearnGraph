import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let chromium;
try{({chromium}=require('playwright'));}catch{({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));}
const before=process.argv.includes('--before');
const output=join(process.cwd(),'../artifacts/desktop-artifacts');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
  for(const [width,height] of [[1280,800],[390,844]]){
    for(const dark of [false,true]){
      const page=await browser.newPage({viewport:{width,height},locale:'zh-CN',acceptDownloads:true});
      const errors=[];page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/api/v1/files/native-preview-file/**',route=>{
        const path=new URL(route.request().url()).pathname;
        if(path.endsWith('/stream-ticket')) return route.fulfill({json:{ticket:'synthetic-preview-only'}});
        if(path.endsWith('/text')) return route.fulfill({json:{text:'A stable native report snapshot.',chunks:[],truncated:false}});
        return route.fulfill({contentType:'text/plain',body:'A stable native report snapshot.'});
      });
      await page.goto(`http://127.0.0.1:5206/scripts/fixtures/desktop-artifacts.html${dark?'?dark':''}`);
      assert.equal(await page.title(),'LearnGraph Native File Delivery Preview');
      await page.getByRole('button',{name:/下载/}).waitFor();
      await page.screenshot({path:join(output,`${before?'before':'after'}-${width}-${dark?'dark':'light'}.png`)});
      const geometry=await page.locator('section').evaluate(el=>({scroll:document.documentElement.scrollWidth,
        width:innerWidth,card:el.getBoundingClientRect().toJSON(),overflow:el.scrollWidth>el.clientWidth}));
      if(!before){
        assert.equal(await page.getByText('本机文件',{exact:true}).count(),1);
        assert.equal(await page.getByText('沙箱产物',{exact:true}).count(),0);
        assert.equal(geometry.overflow,false);assert.ok(geometry.scroll<=geometry.width);
        const download=page.waitForEvent('download');
        await page.getByRole('button',{name:/下载/}).click();
        assert.equal((await download).suggestedFilename(),'weekly-study-report.txt');
        await page.getByRole('button',{name:/预览 /}).click();
        const dialog=page.getByRole('dialog');
        await dialog.getByText('A stable native report snapshot.',{exact:true}).waitFor();
        assert.equal(await dialog.evaluate(el=>el.scrollWidth>el.clientWidth),false);
        const bounds=await dialog.boundingBox();
        assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width);
        assert.ok(bounds.y>=0&&bounds.y+bounds.height<=height);
        await page.screenshot({path:join(output,`preview-${width}-${dark?'dark':'light'}.png`)});
      }
      assert.deepEqual(errors,[]);
      console.log(JSON.stringify({before,width,height,dark,geometry,errors}));
      await page.close();
    }
  }
  if(!before) for(const width of [1280,390]) for(const phase of ['publishing','failed']){
    const page=await browser.newPage({viewport:{width,height:844},locale:'zh-CN'});
    await page.goto(`http://127.0.0.1:5206/scripts/fixtures/desktop-artifacts.html?phase=${phase}`);
    await page.getByRole(phase==='publishing'?'status':'alert').waitFor();
    assert.equal(await page.getByRole('button',{name:/下载/}).isDisabled(),true);
    assert.equal(await page.locator('section').evaluate(el=>el.scrollWidth>el.clientWidth),false);
    await page.screenshot({path:join(output,`${phase}-${width}.png`)});
    await page.close();
  }
}finally{await browser.close();}
