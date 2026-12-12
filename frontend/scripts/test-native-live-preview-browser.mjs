import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let chromium;
try{({chromium}=require('playwright'));}catch{({chromium}=require(join(process.env.APPDATA,'npm/node_modules/@playwright/cli/node_modules/playwright')));}
const before=process.argv.includes('--before');
const preview=JSON.parse((await readFile(`../artifacts/native-live-${before?'before':'after'}.jsonl`,'utf8')).trim().split('\n')[0]);
const output=join(process.cwd(),'../artifacts/native-live-preview');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});
let page;
try{
  page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN',acceptDownloads:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let rangeBytes=0,rangeResponses=0,fullPreviewFailures=0;
  page.on('response',response=>{
    const url=new URL(response.url());
    if(url.pathname.includes('/files/workspace-')){
      if(response.status()===206){rangeResponses++;rangeBytes+=Number(response.headers()['content-length']||0);}
      if(response.status()===413) fullPreviewFailures++;
    }
  });
  await page.goto(preview.url,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(sessionStorage.getItem('learngraph.access_token')),null,{timeout:120000});
  await page.goto(new URL('/w/admin-workspace/chat/preview-chat',preview.url).href);
  await page.locator('section[aria-label="Native project report"]').waitFor({timeout:60000});
  const expand=page.getByRole('button',{name:/展开右侧工作台|Expand right workspace/});
  if(await expand.count()) await expand.first().click();
  await page.getByRole('button',{name:/打开工作台标签|Open workspace tab/}).click();
  await page.getByRole('button',{name:/^会话文件$|^Chat files$/}).click();
  const tree=page.getByRole('region',{name:/本机文件树|Local file tree/});
  await tree.getByRole('treeitem',{name:/预览 large-live\.pdf$|Preview large-live\.pdf$/}).click();
  const pdf=page.getByRole('region',{name:'文件预览：large-live.pdf'});
  await pdf.waitFor();
  if(before){
    await pdf.getByText(/文件超过在线预览限制/).waitFor();
    assert.ok(fullPreviewFailures>=1);
  }else{
    await pdf.getByText('Native live PDF proof',{exact:true}).first().waitFor({timeout:120000});
    assert.ok(rangeResponses>0 && rangeBytes>0 && rangeBytes<8*1024*1024,{rangeResponses,rangeBytes});
    assert.equal(fullPreviewFailures,0);
    const pixels=await pdf.locator('canvas').first().evaluate(canvas=>{
      const context=canvas.getContext('2d');
      if(!context||!canvas.width||!canvas.height)return 0;
      const image=context.getImageData(0,0,canvas.width,canvas.height).data;
      let ink=0;for(let i=0;i<image.length;i+=4)if(image[i+3]>0&&(image[i]<230||image[i+1]<230||image[i+2]<230))ink++;
      return ink;
    });
    assert.ok(pixels>100,'The native PDF canvas must contain real rendered content');
  }
  for(const [width,height] of [[1280,800],[390,844]]){
    await page.setViewportSize({width,height});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const show=page.getByRole('button',{name:/展开右侧工作台|Expand right workspace/});
    if(await show.count())await show.first().click();
    await pdf.waitFor({state:'visible'});
    for(const dark of [false,true]){
      await page.evaluate(d=>document.documentElement.classList.toggle('dark',d),dark);
      await page.screenshot({path:join(output,`${before?'before':'after'}-${width}-${dark?'dark':'light'}.png`)});
    }
  }
  if(!before){
    await page.setViewportSize({width:1280,height:800});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const show=page.getByRole('button',{name:/展开右侧工作台|Expand right workspace/});if(await show.count())await show.first().click();
    await page.getByRole('tab',{name:/^会话文件$|^Chat files$/}).click();
    await tree.getByRole('treeitem',{name:/预览 live-note\.txt$|Preview live-note\.txt$/}).click();
    const note=page.getByRole('region',{name:'文件预览：live-note.txt'});
    await note.getByText('LIVE VERSION ONE',{exact:true}).waitFor();
    const location=join(preview.profile,'sample-project','live-note.txt');
    const original=await stat(location);
    const updated=(await readFile(location,'utf8')).replace('LIVE VERSION ONE','LIVE VERSION TWO');
    await writeFile(location,updated);
    assert.equal((await stat(location)).size,original.size);
    await note.getByRole('button',{name:/刷新本机文件|Refresh live file/}).click();
    await note.getByText('LIVE VERSION TWO',{exact:true}).waitFor();
    const downloaded=page.waitForEvent('download');
    await note.getByRole('button',{name:/下载文件|Download file/}).click();
    const file=await downloaded;
    assert.equal(file.suggestedFilename(),'live-note.txt');
    assert.equal(await readFile(await file.path(),'utf8'),updated);
    await page.screenshot({path:join(output,'live-refresh-1280.png')});
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({before,rangeResponses,rangeBytes,fullPreviewFailures,errors}));
}catch(error){
  if(page){console.error((await page.locator('body').innerText()).slice(0,5000));await page.screenshot({path:join(output,`${before?'before':'after'}-inspection.png`)});}
  throw error;
}finally{await browser.close();}
