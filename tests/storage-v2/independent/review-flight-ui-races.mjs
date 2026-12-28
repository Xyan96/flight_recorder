import {createServer} from 'node:http';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const {chromium}=await import((process.env.HOME + '/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
const root=path.resolve('restored_webarchive');
const S='flight-log-pwa-v1',A='flight-log-record-archive-v1',B='flight-log-upgrade-backup-v1.1',P='flight-log-pending-records-v1',F='flight-log-custom-license-v1',C='flight-log-custom-license-last-sync',T='flight-log-theme';
const copy=x=>JSON.parse(JSON.stringify(x));
const initial={common:{dateUtc:'2099-11-05',flightNo:'9999'},pages:[{'comm-note-1':'FICTIONAL ORIGINAL'}],currentPage:0};
const raw={[S]:JSON.stringify(initial),[A]:'[]',[P]:'[]',[F]:null,[C]:null,[T]:'light'};raw[B]=JSON.stringify({version:1,storage:copy(raw)});
const host={values:copy(raw),revision:0,commits:new Map(),trace:[],mode:'normal',phase:0};let release, startedResolve;let started;
const server=createServer(async(req,res)=>{let name=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';let f=path.resolve(root,name);if(!f.startsWith(root+path.sep))return res.writeHead(403).end();try{res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json'})[path.extname(f)]||'application/octet-stream');res.end(await readFile(f));}catch{res.writeHead(404).end();}});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:(process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell')});
const context=await browser.newContext();const page=await context.newPage(),notices=[],errors=[];
page.on('dialog',async d=>{notices.push(d.message());await d.accept();});page.on('pageerror',e=>errors.push(e.message));await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
await page.exposeBinding('__testNative',async(_,method,request)=>{
 const fail=code=>({error:{code,message:'FICTIONAL INJECTED FAILURE'}});
 if(method==='openStore')return{schema:2,revision:host.revision,values:copy(host.values),legacy:copy(raw)};
 if(method==='status')return host.commits.get(request.token)||{token:request.token,committed:false};
 if(method==='commit'){
  const attempt=host.trace.length+1;host.trace.push({attempt,keys:Object.keys(request.changes),draft:request.changes[S]?JSON.parse(request.changes[S]).pages[0]['comm-note-1']:undefined,archive:request.changes[A]?JSON.parse(request.changes[A]).length:undefined});
  if(host.mode==='fail-followup'&&host.phase===0&&Object.hasOwn(request.changes,A)){host.phase=1;startedResolve();await new Promise(r=>release=r);}
  else if(host.mode==='fail-followup'&&host.phase===1&&Object.hasOwn(request.changes,S)){host.phase=2;return fail('STORE_WRITE_FAILED');}
  if(request.baseRevision!==host.revision)return fail('STORE_REVISION_CONFLICT');Object.assign(host.values,copy(request.changes));const receipt={token:request.token,committed:true,revision:++host.revision};host.commits.set(request.token,receipt);return receipt;
 }
 return fail('UNKNOWN_METHOD');
});
await page.addInitScript(({raw})=>{for(const[k,v]of Object.entries(raw))if(v!==null)localStorage.setItem(k,v);const call=async(method,request)=>{const r=await window.__testNative(method,request);if(r.error)throw Object.assign(new Error(r.error.message),{code:r.error.code});return r;};window.Capacitor={isNativePlatform:()=>true,isPluginAvailable:()=>true,Plugins:{FlightStorage:{openStore:r=>call('openStore',r),commit:r=>call('commit',r),status:r=>call('status',r)}}};},{raw});
try{
 await page.goto(origin+'/?local=1');await page.waitForFunction(()=>document.documentElement.dataset.storageReady==='true');await page.evaluate(()=>flightStorage.flush());
 started=new Promise(r=>startedResolve=r);host.mode='fail-followup';
 await page.evaluate(()=>{window.__saveResult=saveFlightRecord();});await started;
 await page.locator('.comm-note').nth(1).fill('FICTIONAL INPUT DURING SAVE');release();
 await page.waitForFunction(()=>!explicitSaveBusy&&flightStorage.state().error?.code==='STORE_WRITE_FAILED');
 const failed=await page.evaluate(({S,A})=>({result:window.__saveResult,ram:appState,cache:flightStorage.snapshot(),persisted:flightStorage.persistedSnapshot(),state:flightStorage.state(),clearEnabled:!document.querySelector('#clearAll').disabled}),{S,A});delete failed.result;failed.backend=copy(host.values);
 await page.locator('.comm-note').nth(1).fill('FICTIONAL INPUT AFTER FAILURE');await page.evaluate(()=>flightStorage.flush());
 const retried=await page.evaluate(()=>({ram:appState,cache:flightStorage.snapshot(),persisted:flightStorage.persistedSnapshot(),state:flightStorage.state()}));retried.backend=copy(host.values);
 const result={fictionalOnly:true,trace:host.trace,afterFailure:{archiveBackend:JSON.parse(failed.backend[A]).length,archiveCache:JSON.parse(failed.cache[A]).length,draftRam:failed.ram.pages[0]['comm-note-1'],draftCache:JSON.parse(failed.cache[S]).pages[0]['comm-note-1'],markerRam:failed.ram.savedFlightKey,markerCache:JSON.parse(failed.cache[S]).savedFlightKey,error:failed.state.error?.code},afterNextInput:{archiveBackend:JSON.parse(retried.backend[A]).length,archiveCache:JSON.parse(retried.cache[A]).length,draftRam:retried.ram.pages[0]['comm-note-1'],pending:retried.state.pending,error:retried.state.error?.code||null},notices,errors};
 await writeFile(process.env.FLIGHT_REVIEW_RESULT || '/tmp/review-flight-ui-races-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));const expected=process.argv.includes('--expect-fixed')?1:0;assert.equal(result.afterFailure.archiveBackend,1);assert.equal(result.afterFailure.archiveCache,expected);assert.equal(result.afterNextInput.archiveBackend,expected);assert.equal(errors.length,0);
}finally{await context.close();await browser.close();await new Promise(r=>server.close(r));}
