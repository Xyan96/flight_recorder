import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE_PATH||'playwright');
const root=path.resolve('restored_webarchive'), output=path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || 'build/handwriting-tests'), pictures=path.resolve(process.env.FLIGHT_TEST_PICTURES_DIR || 'output/playwright/handwriting-H5');
await mkdir(output,{recursive:true});await mkdir(pictures,{recursive:true});
const server=createServer(async(req,res)=>{const n=new URL(req.url,'http://localhost').pathname;const p=path.resolve(root,n==='/'?'index.html':'.'+n);if(!p.startsWith(root+path.sep))return res.writeHead(403).end();try{res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json'})[path.extname(p)]||'application/octet-stream');res.end(await readFile(p));}catch{res.writeHead(404).end();}});
await new Promise((resolve,reject)=>{server.on('error',reject);server.listen(0,'127.0.0.1',resolve);});
const origin=`http://127.0.0.1:${server.address().port}`;
const results=[];const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||undefined});
const sizes=[{name:'portrait',width:820,height:1180},{name:'landscape',width:1180,height:820},{name:'windowed',width:620,height:900}];
const inkKey='flight-log-pwa-v1';
const entry=(page,key)=>page.locator(`[data-ink-key="${key}"]`);
const state=page=>page.evaluate(k=>JSON.parse(flightStorage.getItem(k)),inkKey);
const ink=async(page,p=0,key='comm-note-1')=>(await state(page))?.handwriting?.pages[p]?.[key]?.strokes||[];
async function ready(page){await page.goto(origin+'/?local=1&smoke=1');await page.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(page,'comm-note-7').waitFor();}
async function open(page,key='comm-note-1'){await entry(page,key).click();await page.locator('#handwritingEditor').waitFor({state:'visible'});}
async function close(page){await page.locator('#collapseHandwriting').click();assert.equal(await page.locator('#handwritingEditor').evaluate(e=>e.open),false);}
async function draw(page,points=[[.1,.3],[.25,.7],[.45,.25],[.8,.65]],type='mouse'){
 const box=await page.locator('#handwritingCanvas').boundingBox();
 if(type==='mouse'){
  await page.mouse.move(box.x+box.width*points[0][0],box.y+box.height*points[0][1]);await page.mouse.down();
  for(const [x,y] of points.slice(1))await page.mouse.move(box.x+box.width*x,box.y+box.height*y,{steps:6});
  await page.mouse.up();
 }else{
  const cdp=await page.context().newCDPSession(page);
  if(type==='touch'){
   await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+box.width*points[0][0],y:box.y+box.height*points[0][1],id:1}]});
   for(const [x,y] of points.slice(1))await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:box.x+box.width*x,y:box.y+box.height*y,id:1}]});
   await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }else{
   for(let i=0;i<points.length;i++)await cdp.send('Input.dispatchMouseEvent',{type:i?'mouseMoved':'mousePressed',x:box.x+box.width*points[i][0],y:box.y+box.height*points[i][1],button:'left',buttons:1,clickCount:i?0:1,pointerType:'pen',force:.5});
   const [x,y]=points.at(-1);await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:box.x+box.width*x,y:box.y+box.height*y,button:'left',buttons:0,clickCount:1,pointerType:'pen'});
  }
  await cdp.detach();
 }
 await page.waitForFunction(k=>Boolean(JSON.parse(flightStorage.getItem(k))?.handwriting),inkKey);
}
async function check(size,name,fn,initial){
 if(process.env.FLIGHT_TEST_PATTERN && !new RegExp(process.env.FLIGHT_TEST_PATTERN).test(name))return;
 const context=await browser.newContext({viewport:{width:size.width,height:size.height},hasTouch:true,isMobile:true,deviceScaleFactor:2,acceptDownloads:true});
 const page=await context.newPage(),errors=[],external=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',r=>{if(!r.request().url().startsWith(origin+'/')){external.push(r.request().url());return r.abort();}return r.continue();});
 if(initial)await page.addInitScript(({key,value})=>{if(localStorage.getItem(key)===null)localStorage.setItem(key,JSON.stringify(value));},{key:inkKey,value:initial});
 try{await ready(page);await fn(page);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);results.push({size:size.name,test:name,passed:true});console.log('PASS '+size.name+': '+name);}
 catch(e){results.push({size:size.name,test:name,passed:false,error:e.stack});console.error('FAIL '+size.name+': '+name+': '+e.message);if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await page.screenshot({path:path.join(pictures,size.name+'-'+results.length+'-failure.png')});}
 finally{await context.close();}
}
try{
for(const size of sizes){
 await check(size,'iPad window controls move only the aircraft caption and restore it in full screen',async p=>{
  const layout = inset => p.evaluate(left => {
   document.documentElement.style.setProperty('--window-corner-left', left + 'px');
   const field = document.querySelector('#aircraftNo');
   const caption = document.createRange();
   caption.selectNodeContents(field.labels[0].querySelector('.aircraft-caption'));
   const {left: start, right: end} = caption.getBoundingClientRect();
   return {start, end, input: field.getBoundingClientRect().toJSON(), header: field.closest('header').getBoundingClientRect().toJSON()};
  }, inset);
  const full = await layout(0);
  const floating = await layout(66);
  assert.ok(floating.start >= 66 && floating.end <= floating.input.right);
  assert.deepEqual(floating.input, full.input);
  assert.deepEqual(floating.header, full.header);
  await p.locator('.aircraft-caption').click();
  assert.equal(await p.locator('#aircraftNo').evaluate(el => el === document.activeElement), true);
  assert.deepEqual(await layout(0), full);
 });
 await check(size,'original field structure and typed-input exclusion',async p=>{
  assert.equal(await p.locator('.comm-row').count(),8);assert.equal(await p.locator('.check-card').count(),5);assert.equal(await p.locator('.handwriting-entry').count(),9);
  assert.equal(await p.locator('.utc-time').count(),8);assert.equal(await p.locator('.vhf-rest').count(),8);assert.equal(await p.locator('#todo').count(),1);assert.equal(await entry(p,'todo').count(),1);assert.equal(await p.locator('[data-ink-key^="utc-time"],[data-ink-key^="vhf-rest"]').count(),0);
  for(const [key,selector] of [['comm-note-0','.comm-note']]){
   const field=p.locator(selector).first();await field.fill(key==='vhf-rest-0'?'125300':key==='utc-time-0'?'1230Z':' ');
   assert.equal(await entry(p,key).isDisabled(),true);await field.fill('');assert.equal(await entry(p,key).isEnabled(),true);
  }
  await p.locator('.comm-note').nth(2).fill('hello');assert.equal(await p.locator('.comm-note').nth(2).inputValue(),'HELLO');assert.match(await p.locator('.utc-time').nth(2).inputValue(),/^\d{4}Z$/);assert.match(await p.locator('.utc-time').nth(2).inputValue(),/^\d{4}Z$/);
 });
 await check(size,'editable ink, undo, clear, explicit collapse and no mixed typing',async p=>{
  await open(p);await draw(p);const first=await ink(p);assert.equal(first.length,1);await draw(p,[[.15,.8],[.8,.2]]);assert.equal((await ink(p)).length,2);
  await p.locator('#undoHandwriting').click();assert.deepEqual(await ink(p),first);await p.locator('#clearHandwriting').click();assert.deepEqual(await ink(p),[]);await p.locator('#undoHandwriting').click();assert.deepEqual(await ink(p),first);
  await p.keyboard.press('Escape');assert.equal(await p.locator('#handwritingEditor').evaluate(e=>e.open),true);
  await p.mouse.click(2,2);assert.equal(await p.locator('#handwritingEditor').evaluate(e=>e.open),true);assert.equal(await p.locator('#archivePanel').isVisible(),false);
  await close(p);const field=p.locator('.comm-note').nth(1);assert.equal(await field.isVisible(),false);assert.equal(await field.evaluate(e=>e.readOnly),true);assert.equal(await p.locator('.handwriting-preview').nth(1).isVisible(),true);
  const thumb=p.locator('.handwriting-preview').nth(1);const light=await thumb.evaluate(e=>e.toDataURL());await p.locator('#themeToggle').click();assert.notEqual(await thumb.evaluate(e=>e.toDataURL()),light);assert.deepEqual(await ink(p),first);await p.locator('#themeToggle').click();
  await open(p);assert.deepEqual(await ink(p),first);await p.locator('#clearHandwriting').click();await close(p);assert.equal(await field.isVisible(),true);await field.fill('AFTER INK');assert.equal(await entry(p,'comm-note-1').isDisabled(),true);
 });
 await check(size,'draft reload, stable pages/rows/columns and rotation',async p=>{
  await open(p);await draw(p);const original=await ink(p);await close(p);await p.locator('#nextPage').click();assert.deepEqual(await ink(p,1),[]);
  await open(p,'comm-note-6');await draw(p,[[.2,.4],[.7,.6]]);const second=await ink(p,1,'comm-note-6');await close(p);
  await p.evaluate(()=>flightStorage.flush());await p.reload();await p.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(p,'comm-note-7').waitFor();assert.deepEqual(await ink(p,0),original);assert.deepEqual(await ink(p,1,'comm-note-6'),second);
  await p.locator('#prevPage').click();await open(p);await p.setViewportSize({width:1180,height:820});assert.deepEqual(await ink(p),original);await p.setViewportSize({width:620,height:900});assert.deepEqual(await ink(p),original);await close(p);
  if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await p.screenshot({path:path.join(pictures,size.name+'-ink-saved.png')});
 });
 await check(size,'native browser touch and pen do not scroll the underlying sheet',async p=>{
  await open(p);const before=await p.evaluate(()=>({x:scrollX,y:scrollY,check:document.querySelector('#checkRows').scrollTop}));await draw(p,undefined,'touch');assert.equal((await ink(p)).length,1);await draw(p,[[.2,.4],[.7,.6]],'pen');assert.equal((await ink(p)).length,2);
  assert.deepEqual(await p.evaluate(()=>({x:scrollX,y:scrollY,check:document.querySelector('#checkRows').scrollTop})),before);assert.equal(await p.locator('#quickPhraseDock').isVisible(),false);if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await p.screenshot({path:path.join(pictures,size.name+'-editor.png')});await close(p);if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await p.screenshot({path:path.join(pictures,size.name+'-sheet.png')});
 });
 await check(size,'time, communication target and notes retain original typed input',async p=>{
  await p.locator('.utc-time').nth(1).fill('1234Z');await p.locator('.vhf-rest').nth(1).fill('125300');await p.locator('#todo').fill('FICTIONAL NOTES');await open(p);await draw(p);await close(p);
  assert.equal(await p.locator('.utc-time').nth(1).inputValue(),'1234Z');assert.equal(await p.locator('.vhf-rest').nth(1).inputValue(),'125.300');assert.equal(await p.locator('#todo').inputValue(),'FICTIONAL NOTES');assert.equal(await p.locator('#todo').isEditable(),true);assert.equal(await p.locator('.utc-time').nth(1).isEditable(),true);
  await p.locator('.comm-note').nth(3).fill('ROW FOUR');assert.match(await p.locator('.utc-time').nth(3).inputValue(),/^\d{4}Z$/);
 });
 await check(size,'fuel, cruise, oxygen, custom captain FN and history survive handwriting',async p=>{
  await p.locator('#flightNo').fill('9876');await p.locator('#dateUtc').fill('2099-12-30');await p.locator('#aircraftNo').fill('9988');await p.locator('#sectorFrom').fill('tst');await p.locator('#sectorTo').fill('app');await p.locator('#captain').fill('虚构测试机长');await p.locator('#captainFn').fill('87654321');await p.locator('#oxygen').fill('1850');await p.locator('#actualFuel').fill('13200');await p.locator('#releaseFuel').fill('12800');await p.locator('#preOil').fill('18.5');
  const card=p.locator('.check-card').first();for(const [sel,v]of [['.oil-l','17.2'],['.oil-r','17'],['.used-fuel','2200'],['.onboard-fuel','11000'],['.wind-dir','270'],['.wind-speed','45']])await card.locator(sel).fill(v);
  assert.equal(await card.locator('.total-fuel').textContent(),'13200');assert.equal(await card.locator('.fuel-diff').textContent(),'0');assert.equal(await card.locator('.takeoff-copy').textContent(),'13200');assert.match(await card.locator('.check-time').getAttribute('data-base-time'),/^\d{4}z$/);assert.match(await card.locator('.next-check').textContent(),/^\(\d{4}z\)$/);
  await card.locator('.onboard-fuel').fill('10800');assert.equal(await card.locator('.fuel-diff').textContent(),'200');await open(p);await draw(p);const expected=await ink(p);await close(p);await p.locator('#saveRecord').click();await p.waitForFunction(()=>!explicitSaveBusy);await p.evaluate(()=>flightStorage.flush());
  p.once('dialog',d=>d.accept());await p.locator('#clearAll').click();await p.waitForFunction(()=>document.querySelector('#oxygen').value==='');assert.deepEqual(await ink(p),[]);assert.equal(await p.locator('#oxygen').inputValue(),'');
  await p.locator('#openArchive').click();await p.locator('#archiveFlightNo').fill('9876');await p.locator('#searchArchive').click();assert.equal(await p.locator('[data-record-id]').count(),1);await p.locator('[data-record-id]').first().click();await p.locator('#archivePanel').waitFor({state:'hidden'});
  assert.deepEqual(await ink(p),expected);assert.equal(await p.locator('#oxygen').inputValue(),'1850');assert.equal(await p.evaluate(()=>licenseForCaptain(Object.keys(LICENSE_ARCHIVE)[0])===Object.values(LICENSE_ARCHIVE)[0]),true);assert.equal(await p.evaluate(()=>minutesAfterUtcStamp('2350z',30)),'0020z');assert.equal(await p.locator('#captainFn').inputValue(),'87654321');assert.equal(await p.locator('#sectorFrom').inputValue(),'TST');assert.equal(await card.locator('.fuel-diff').textContent(),'200');
  await card.locator('.clear-check').click();assert.equal(await card.locator('.oil-l').inputValue(),'');assert.equal(await card.locator('.check-time').getAttribute('data-base-time'),'');assert.deepEqual(await ink(p),expected);
 });
 await check(size,'backup export/import round trip includes editable ink and old records',async p=>{
  await p.locator('#flightNo').fill('9876');await p.locator('#dateUtc').fill('2099-12-30');await open(p);await draw(p);const expected=await ink(p);await close(p);await p.locator('#saveRecord').click();await p.waitForFunction(()=>!explicitSaveBusy);await p.evaluate(()=>flightStorage.flush());await p.locator('#openArchive').click();
  const download=p.waitForEvent('download');await p.locator('#exportLocalRecords').click();const d=await download;const payload=JSON.parse(await readFile(await d.path(),'utf8'));assert.equal(payload.version,2);assert.deepEqual(payload.records[0].state.handwriting.pages[0]['comm-note-1'].strokes,expected);
  const old={id:'fictional-old-record',meta:{dateUtc:'2099-01-01',flightNo:'CA0001',savedAt:'2099-01-01T00:00:00Z'},state:{common:{dateUtc:'2099-01-01',flightNo:'0001',oxygen:'1700'},pages:[{'comm-note-1':'LEGACY TEXT','wind-0':'240/30'}],currentPage:0}};
  await p.evaluate(()=>flightStorage.removeItem('flight-log-record-archive-v1'));
  await p.locator('#importLocalRecords').setInputFiles({name:'fictional-backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({...payload,records:[...payload.records,old]}))});await p.waitForFunction(()=>document.querySelectorAll('[data-record-id]').length===3);assert.equal(await p.locator('[data-record-id]').count(),3);
  await p.locator('[data-record-id="fictional-old-record"]').click();await p.locator('#archivePanel').waitFor({state:'hidden'});assert.equal(await p.locator('.comm-note').nth(1).inputValue(),'LEGACY TEXT');assert.equal(await p.locator('.wind-dir').first().inputValue(),'240');assert.equal(await p.locator('.wind-speed').first().inputValue(),'30');assert.equal(await p.locator('#oxygen').inputValue(),'1700');assert.deepEqual(await ink(p),[]);
  await p.locator('#openArchive').click();await p.locator(`[data-record-id="${payload.records[0].id}"]`).click();await p.locator("#archivePanel").waitFor({state:"hidden"});assert.deepEqual(await ink(p),expected);await open(p);await draw(p,[[.3,.6],[.7,.4]]);assert.equal((await ink(p)).length,2);
 });
 await check(size,'storage failure keeps unsaved ink in RAM with visible error and retry',async p=>{
  await open(p);await p.evaluate(()=>{window.originalSetItem=flightStorage.setItem;flightStorage.setItem=function(k,v){if(k==='flight-log-pwa-v1')throw new Error('FICTIONAL STORE FAILURE');return window.originalSetItem(k,v);};});
  const b=await p.locator('#handwritingCanvas').boundingBox();await p.mouse.move(b.x+20,b.y+30);await p.mouse.down();await p.mouse.move(b.x+100,b.y+80);await p.mouse.up();await p.locator('#collapseHandwriting').click();assert.equal(await p.locator('#handwritingEditor').evaluate(e=>e.open),false);assert.equal(await p.locator('#storageStatus').getAttribute('data-state'),'error');assert.equal(await p.evaluate(()=>appState.handwriting.pages[0]['comm-note-1'].strokes.length),1);
  await p.evaluate(()=>{flightStorage.setItem=window.originalSetItem;return save();});assert.equal((await ink(p)).length,1);
 });
 await check(size,'rotation during a stroke, scale changes and cancelled touch retain ink',async p=>{
  await open(p);const box=await p.locator('#handwritingCanvas').boundingBox();await p.mouse.move(box.x+box.width*.2,box.y+box.height*.4);await p.mouse.down();await p.mouse.move(box.x+box.width*.6,box.y+box.height*.6,{steps:6});await p.setViewportSize({width:900,height:700});await p.mouse.up();await p.waitForFunction(k=>Boolean(JSON.parse(flightStorage.getItem(k))?.handwriting),inkKey);const before=await ink(p);assert.equal(before.length,1);
  await p.evaluate(()=>document.documentElement.style.zoom='1.25');await p.waitForTimeout(100);assert.deepEqual(await ink(p),before);await p.evaluate(()=>document.documentElement.style.zoom='1');
  const b=await p.locator('#handwritingCanvas').boundingBox(),cdp=await p.context().newCDPSession(p);await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:b.x+b.width*.3,y:b.y+b.height*.3,id:1}]});await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:b.x+b.width*.7,y:b.y+b.height*.6,id:1},{x:b.x+b.width*.6,y:b.y+b.height*.5,id:2}]});await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});await cdp.detach();assert.equal((await ink(p)).length,2);await close(p);
 });
 await check(size,'toolbar-coordinate pointer retargeted to canvas activates Undo once without adding ink',async p=>{
  await open(p);await draw(p);const before=await ink(p);await p.locator('#clearHandwriting').click();const target=await p.locator('#undoHandwriting').boundingBox();const event={pointerId:99,pointerType:'touch',isPrimary:true,button:0,clientX:target.x+target.width/2,clientY:target.y+target.height/2};
  await p.locator('#handwritingCanvas').dispatchEvent('pointerdown',event);await p.locator('#handwritingCanvas').dispatchEvent('pointerup',event);assert.deepEqual(await ink(p),before);await p.locator('#undoHandwriting').dispatchEvent('click',{detail:1,clientX:event.clientX,clientY:event.clientY});assert.deepEqual(await ink(p),before);await close(p);
 });
 await check(size,'lower-canvas pointer retargeted to dialog still starts ink while outside dialog taps do not',async p=>{
  await open(p);const b=await p.locator('#handwritingCanvas').boundingBox();const d=await p.locator('#handwritingEditor').boundingBox();
  const outside={pointerId:101,pointerType:'pen',isPrimary:true,button:0,clientX:d.x+8,clientY:d.y+8};
  await p.locator('#handwritingEditor').dispatchEvent('pointerdown',outside);await p.locator('#handwritingEditor').dispatchEvent('pointerup',outside);assert.deepEqual(await ink(p),[]);
  const start={pointerId:102,pointerType:'pen',isPrimary:true,button:0,clientX:b.x+b.width*.2,clientY:b.y+b.height*.9};
  const end={...start,clientX:b.x+b.width*.75,clientY:b.y+b.height*.92};
  await p.locator('#handwritingEditor').dispatchEvent('pointerdown',start);await p.locator('#handwritingEditor').dispatchEvent('pointermove',end);await p.locator('#handwritingEditor').dispatchEvent('pointerup',end);
  const strokes=await ink(p);assert.equal(strokes.length,1);assert.ok(strokes[0].length>=2 && strokes[0][0][1]>.85 && strokes[0].at(-1)[1]>.85);await close(p);
 });
 await check(size,'notes handwriting excludes text and never becomes a communication shortcut field',async p=>{
  const note=p.locator('#todo');assert.equal(await note.evaluate(e=>e.classList.contains('comm-note')),false);await note.fill('Fictional note');assert.equal(await entry(p,'todo').isDisabled(),true);await note.fill('');await open(p,'todo');await draw(p,[[.3,.35],[.6,.6]],'touch');const original=await ink(p,0,'todo');await close(p);
  assert.equal(await note.isVisible(),false);assert.equal(await p.locator('.utc-time').first().inputValue(),'');assert.equal(await p.locator('#quickPhraseDock').isVisible(),false);await open(p,'todo');await draw(p,[[.2,.6],[.7,.4]]);await p.locator('#undoHandwriting').click();assert.deepEqual(await ink(p,0,'todo'),original);await p.locator('#clearHandwriting').click();await p.locator('#undoHandwriting').click();assert.deepEqual(await ink(p,0,'todo'),original);await close(p);
  await p.evaluate(()=>flightStorage.flush());await p.reload();await p.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(p,'todo').waitFor();assert.deepEqual(await ink(p,0,'todo'),original);await open(p,'todo');await p.locator('#clearHandwriting').click();await close(p);await note.fill('Typed again');assert.equal(await note.inputValue(),'Typed again');assert.equal(await p.locator('#quickPhraseDock').isVisible(),false);
 });
 await check(size,'preview preserves full-canvas position and all original points',async p=>{
  await open(p);await draw(p,[[.42,.4],[.58,.6]]);const original=await ink(p);await close(p);await p.waitForTimeout(80);
  async function pixels(){return p.locator('.handwriting-preview').nth(1).evaluate(c=>{const w=c.width,h=c.height,d=c.getContext('2d').getImageData(0,0,w,h).data;let x0=w,y0=h,x1=-1,y1=-1;for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(d[(y*w+x)*4+3]>16){x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);}const t=c.getContext('2d').getTransform();return {w,h,x0,y0,x1,y1,scaleX:t.a,scaleY:t.d,dpr:Math.min(devicePixelRatio,3)};});}
  const b=await pixels();assert.ok(b.x1>b.x0&&b.y1>b.y0);assert.ok(b.x0>=0&&b.y0>=0&&b.x1<b.w-1&&b.y1<b.h-1,'Preview clips a stroke');assert.ok(b.x0/b.w>.39&&b.x1/b.w<.61,'Central ink moved or expanded');assert.ok((b.x1-b.x0+1)/(b.w-4*b.dpr)<.2,'Ink width no longer matches original canvas proportion');
  await p.setViewportSize({width:1180,height:820});await p.waitForTimeout(80);await p.evaluate(()=>document.documentElement.style.zoom='1.2');await p.waitForTimeout(80);const resized=await pixels();assert.ok(Number.isFinite(resized.scaleX)&&Number.isFinite(resized.scaleY)&&resized.scaleX>0&&resized.scaleY>0);assert.deepEqual(await ink(p),original);await p.evaluate(()=>document.documentElement.style.zoom='1');await open(p);assert.deepEqual(await ink(p),original);await close(p);if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await p.screenshot({path:path.join(pictures,size.name+'-H5-position-preview.png')});
 });
 await check(size,'fifth cruise appends index four and preserves all four legacy groups over history and backup',async p=>{
  const expected=[];for(let i=0;i<4;i++){const card=p.locator('.check-card').nth(i);const v={'.oil-l':String(16+i/10),'.oil-r':String(17+i/10),'.used-fuel':String(1000+i*500),'.onboard-fuel':String(12000-i*500),'.wind-dir':String(220+i*10),'.wind-speed':String(20+i)};for(const [sel,x]of Object.entries(v))await card.locator(sel).fill(x);expected.push(v);}
  const check4=async()=>{for(let i=0;i<4;i++)for(const [sel,x]of Object.entries(expected[i]))assert.equal(await p.locator('.check-card').nth(i).locator(sel).inputValue(),x);};
  await p.locator('#preOil').fill('18.5');assert.equal(await p.locator('#preOil').isEditable(),true);await p.locator('#actualFuel').fill('13200');await p.locator('#flightNo').fill('9875');await p.locator('#dateUtc').fill('2099-12-29');const fifth=p.locator('.check-card').nth(4);assert.equal(await fifth.getAttribute('data-index'),'4');
  for(const [sel,x]of Object.entries({'.oil-l':'17.7','.oil-r':'17.8','.used-fuel':'2500','.onboard-fuel':'10500','.wind-dir':'300','.wind-speed':'40'}))await fifth.locator(sel).fill(x);assert.equal(await fifth.locator('.total-fuel').textContent(),'13000');assert.equal(await fifth.locator('.fuel-diff').textContent(),'200');assert.match(await fifth.locator('.check-time').getAttribute('data-base-time'),/^\d{4}z$/);await check4();await p.locator('#saveRecord').click();await p.waitForFunction(()=>!explicitSaveBusy);await p.evaluate(()=>flightStorage.flush());
  p.once('dialog',d=>d.accept());await p.locator('#clearAll').click();await p.waitForFunction(()=>document.querySelector('#oxygen').value==='');await p.locator('#openArchive').click();await p.locator('[data-record-id]').first().click();await p.locator('#archivePanel').waitFor({state:'hidden'});await check4();assert.equal(await fifth.locator('.oil-l').inputValue(),'17.7');assert.equal(await p.locator('#preOil').inputValue(),'18.5');await p.evaluate(()=>flightStorage.flush());await p.reload();await p.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(p,'todo').waitFor();await check4();assert.equal(await fifth.locator('.fuel-diff').textContent(),'200');
  await p.locator('#openArchive').click();const dl=p.waitForEvent('download');await p.locator('#exportLocalRecords').click();const exported=JSON.parse(await readFile(await(await dl).path(),'utf8'));assert.equal(exported.records[0].state.pages[0]['oil-l-4'],'17.7');assert.equal(exported.records[0].state.common.preOil,'18.5');await p.evaluate(()=>flightStorage.removeItem('flight-log-record-archive-v1'));await p.locator('#importLocalRecords').setInputFiles({name:'fictional-five-groups.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(exported))});await p.waitForFunction(()=>document.querySelectorAll('[data-record-id]').length===2);await p.locator(`[data-record-id="${exported.records[0].id}"]`).click();await p.locator("#archivePanel").waitFor({state:"hidden"});await check4();assert.equal(await fifth.locator('.onboard-fuel').inputValue(),'10500');await fifth.locator('.clear-check').click();assert.equal(await fifth.locator('.oil-l').inputValue(),'');await check4();
 });
 await check(size,'two pages of notes and communication ink survive draft, history and complete backup round trip',async p=>{
  await p.locator('#flightNo').fill('9874');await p.locator('#dateUtc').fill('2099-12-28');await p.locator('#preOil').fill('18.5');
  for(let pageNo=0;pageNo<2;pageNo++){
   if(pageNo)await p.locator('#nextPage').click();await p.locator('.comm-note').nth(4).fill('PAGE '+(pageNo+1)+' TYPED');
   await open(p,'todo');await draw(p,pageNo?[[.2,.6],[.7,.3]]:[[.1,.2],[.8,.4]]);await close(p);await open(p,'comm-note-'+pageNo);await draw(p,pageNo?[[.3,.2],[.6,.7]]:[[.2,.3],[.7,.5]]);await close(p);
   await p.locator('.check-card').nth(4).locator('.oil-l').fill(pageNo?'16.2':'17.1');
  }
  const saved=await state(p),original=structuredClone(saved.handwriting);await p.locator('#saveRecord').click();await p.waitForFunction(()=>!explicitSaveBusy);await p.evaluate(()=>flightStorage.flush());await p.evaluate(()=>flightStorage.flush());await p.reload();await p.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(p,'todo').waitFor();assert.deepEqual((await state(p)).handwriting,original);assert.equal(await p.locator('.check-card').nth(4).locator('.oil-l').inputValue(),'16.2');
  await p.locator('#prevPage').click();assert.deepEqual(await ink(p,0,'todo'),original.pages[0].todo.strokes);assert.equal(await p.locator('.comm-note').nth(4).inputValue(),'PAGE 1 TYPED');await p.locator('#nextPage').click();assert.equal(await p.locator('.comm-note').nth(4).inputValue(),'PAGE 2 TYPED');
  await p.locator('#openArchive').click();await p.locator('[data-record-id]').first().click();await p.locator('#archivePanel').waitFor({state:'hidden'});assert.deepEqual((await state(p)).handwriting,original);
  p.once('dialog',d=>d.accept());await p.locator('#clearAll').click();await p.waitForFunction(()=>document.querySelector('#oxygen').value==='');await p.locator('#openArchive').click();await p.locator('[data-record-id]').first().click();await p.locator('#archivePanel').waitFor({state:'hidden'});assert.deepEqual((await state(p)).handwriting,original);assert.equal(await p.locator('#preOil').inputValue(),'18.5');await p.locator('#openArchive').click();const dl=p.waitForEvent('download');await p.locator('#exportLocalRecords').click();const exported=JSON.parse(await readFile(await(await dl).path(),'utf8'));assert.deepEqual(exported.records[0].state.handwriting,original);assert.equal(exported.records[0].state.pages[1]['oil-l-4'],'16.2');
  await p.evaluate(()=>flightStorage.removeItem('flight-log-record-archive-v1'));await p.locator('#importLocalRecords').setInputFiles({name:'fictional-two-pages.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(exported))});await p.waitForFunction(()=>document.querySelectorAll('[data-record-id]').length===2);await p.locator(`[data-record-id="${exported.records[0].id}"]`).click();await p.locator("#archivePanel").waitFor({state:"hidden"});assert.deepEqual((await state(p)).handwriting,original);await p.locator('#prevPage').click();assert.equal(await p.locator('.check-card').nth(4).locator('.oil-l').inputValue(),'17.1');assert.equal(await p.locator('.comm-note').nth(4).inputValue(),'PAGE 1 TYPED');await open(p,'todo');await draw(p,[[.3,.4],[.8,.6]]);assert.equal((await ink(p,0,'todo')).length,2);
 });
 await check(size,'old four-group fields draft and original preOil retain their exact behavior',async p=>{
  assert.equal(await p.locator('#preOil').inputValue(),'18.5');assert.equal(await p.locator('#preOil').isEditable(),true);assert.equal(await p.locator('#todo').inputValue(),'LEGACY NOTE');assert.equal(await entry(p,'todo').isDisabled(),true);
  for(let i=0;i<4;i++)assert.equal(await p.locator('.check-card').nth(i).locator('.oil-l').inputValue(),String(17+i/10));assert.equal(await p.locator('.check-card').nth(4).locator('.oil-l').inputValue(),'');await p.locator('#nextPage').click();await p.locator('#prevPage').click();await p.evaluate(()=>flightStorage.flush());await p.reload();await p.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await entry(p,'todo').waitFor();assert.equal(await p.locator('#preOil').inputValue(),'18.5');assert.equal(await p.locator('#todo').inputValue(),'LEGACY NOTE');assert.equal((await state(p)).common.preOil,'18.5');for(let i=0;i<4;i++)assert.equal(await p.locator('.check-card').nth(i).locator('.oil-l').inputValue(),String(17+i/10));await p.locator('#saveRecord').click();await p.waitForFunction(()=>!explicitSaveBusy);await p.evaluate(()=>flightStorage.flush());await p.locator('#openArchive').click();await p.locator('[data-record-id]').first().click();await p.locator('#archivePanel').waitFor({state:'hidden'});assert.equal(await p.locator('#preOil').inputValue(),'18.5');for(let i=0;i<4;i++)assert.equal(await p.locator('.check-card').nth(i).locator('.oil-l').inputValue(),String(17+i/10));
 },{fields:{flightNo:'9873',dateUtc:'2099-12-27',preOil:'18.5',todo:'LEGACY NOTE','oil-l-0':'17','oil-l-1':'17.1','oil-l-2':'17.2','oil-l-3':'17.3'}});
 await check(size,'legacy single-page draft has no ink and retains old fields',async p=>{assert.equal(await p.locator('.comm-note').nth(1).inputValue(),'OLD DRAFT');assert.equal(await p.locator('#oxygen').inputValue(),'1600');assert.equal(await p.locator('.wind-speed').first().inputValue(),'25');assert.equal(await p.locator('.handwriting-preview:visible').count(),0);}, {fields:{flightNo:'0002',dateUtc:'2099-01-02',oxygen:'1600','comm-note-1':'OLD DRAFT','wind-0':'230/25'}});
}
}finally{await writeFile(path.join(output,'results.json'),JSON.stringify(results,null,2)+'\n');await browser.close();await new Promise(r=>server.close(r));}
console.log(`${results.filter(x=>x.passed).length}/${results.length} handwriting and original-flow checks passed.`);
if(results.some(x=>!x.passed))process.exitCode=1;
