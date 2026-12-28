import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.HOME + '/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
const root=path.resolve('restored_webarchive');
const S='flight-log-pwa-v1',A='flight-log-record-archive-v1';
const initial={common:{dateUtc:'2099-11-05',flightNo:'1111'},pages:[{}],currentPage:0};
const remote={id:'fictional-remote',meta:{dateUtc:'2099-11-04',flightNo:'CA2222'},state:{common:{dateUtc:'2099-11-04',flightNo:'2222'},pages:[{}],currentPage:0}};
let responseGate, incoming;
const gotIncoming=new Promise(r=>incoming=r);
const server=createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/license-archive.json'){res.setHeader('Content-Type','application/json');return res.end('{}');}
 if(u.pathname==='/flight-records/fictional-remote'){incoming();await new Promise(r=>responseGate=r);res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(remote));}
 if(u.pathname==='/flight-records'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({records:[{id:remote.id,dateUtc:'2099-11-04',flightNo:'CA2222'}]}));}
 const f=path.resolve(root,'.'+u.pathname+(u.pathname==='/'?'index.html':''));
 if(!f.startsWith(root+'/'))return res.writeHead(403).end();
 try{res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json'})[path.extname(f)]||'application/octet-stream');res.end(await readFile(f));}catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:(process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell')});
 const context=await browser.newContext({viewport:{width:1180,height:820},serviceWorkers:'block'}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
 await page.addInitScript(({S,A,initial})=>{localStorage.setItem(S,JSON.stringify(initial));localStorage.setItem(A,'[]');localStorage.setItem('flight-log-pending-records-v1','[]');},{S,A,initial});
 await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');
 await page.evaluate(()=>flightStorage.flush());
 await page.locator('#openArchive').click();
 await page.locator('[data-record-id="fictional-remote"]').click();
 await gotIncoming;
 await page.waitForFunction(()=>editingBlocks===1);
 const waiting=await page.evaluate(()=>({blocks:editingBlocks,saveDisabled:document.querySelector('#saveRecord').disabled,closeDisabled:document.querySelector('#closeArchive').disabled,inkDisabled:document.querySelector('[data-ink-key="comm-note-1"]').disabled,modalOpen:document.querySelector('#handwritingEditor').hasAttribute('open')}));
 assert.equal(waiting.inkDisabled,true);assert.equal(waiting.closeDisabled,true);assert.equal(waiting.modalOpen,false);
 responseGate();await page.waitForFunction(()=>editingBlocks===0&&appState.common.flightNo==='2222');await page.evaluate(()=>flightStorage.flush());
 const loaded=await page.evaluate(()=>({blocks:editingBlocks,flightNo:appState.common.flightNo,inkDisabled:document.querySelector('[data-ink-key="comm-note-1"]').disabled}));
 await page.locator('[data-ink-key="comm-note-1"]').click();const b=await page.locator('#handwritingCanvas').boundingBox();await page.mouse.move(b.x+b.width*.15,b.y+b.height*.3);await page.mouse.down();await page.mouse.move(b.x+b.width*.35,b.y+b.height*.3,{steps:4});
 const guard=await page.evaluate(async()=>{const before=JSON.stringify(appState);let loadError,resetError;try{await loadFlightRecord('fictional-remote',false);}catch(e){loadError=e.message;}try{await resetCurrentFlight();}catch(e){resetError=e.message;}return{loadError,resetError,unchanged:before===JSON.stringify(appState),blocks:editingBlocks,modalOpen:document.querySelector('#handwritingEditor').hasAttribute('open')};});
 await page.mouse.move(b.x+b.width*.5,b.y+b.height*.35,{steps:4});await page.mouse.up();await page.evaluate(()=>flightStorage.flush());const afterStroke=await page.evaluate(()=>({strokes:appState.handwriting.pages[0]['comm-note-1'].strokes.length,points:appState.handwriting.pages[0]['comm-note-1'].strokes[0].length}));
 await page.locator('#collapseHandwriting').click();await page.route('**/flight-records/fictional-fail',r=>r.fulfill({status:500,body:'fictional failure'}));
 const failedLoad=await page.evaluate(async()=>{let error;try{await loadFlightRecord('fictional-fail',false);}catch(e){error=e.message;}return{error,blocks:editingBlocks,flightNo:appState.common.flightNo,saveDisabled:document.querySelector('#saveRecord').disabled,inkDisabled:document.querySelector('[data-ink-key="comm-note-1"]').disabled};});
 const result={waiting,loaded,guard,afterStroke,failedLoad,errors};await writeFile(process.env.FLIGHT_REVIEW_RESULT || '/tmp/review-ink-lock-fixed-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
 assert.equal(loaded.inkDisabled,false);assert.match(guard.loadError,/收起手写/);assert.match(guard.resetError,/收起手写/);assert.equal(guard.unchanged,true);assert.equal(guard.blocks,0);assert.equal(guard.modalOpen,true);assert.equal(afterStroke.strokes,1);assert.ok(afterStroke.points>=2);assert.equal(failedLoad.blocks,0);assert.equal(failedLoad.saveDisabled,false);assert.equal(failedLoad.inkDisabled,false);assert.deepEqual(errors,[]);
}finally{await browser?.close();await new Promise(r=>server.close(r));}
