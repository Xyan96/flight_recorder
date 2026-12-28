import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

// Headless integration only. No desktop input, visible browser or screenshots.
// API removal is a targeted compatibility simulation, not an old iPadOS runtime.
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = path.resolve(process.env.FLIGHT_WEB_ROOT || 'restored_webarchive');
const output = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || 'build/ipados15-compat-tests');
await mkdir(output, {recursive: true});
const S = 'flight-log-pwa-v1', A = 'flight-log-record-archive-v1';
const B = 'flight-log-upgrade-backup-v1.1', F = 'flight-log-custom-license-v1';
const original = {
  common: {flightNo:'9872', aircraftNo:'0002', dateUtc:'2099-10-25', preOil:'17.7', oxygen:'1600', unknownCommon:{keep:true}},
  pages: [{'comm-note-0':'FICTIONAL LEGACY', unknownAttachment:{id:'test-only', bytes:'FICTIONAL'}}, {'comm-note-7':'SECOND PAGE'}],
  currentPage: 0, unknownTop: {keep:'test-only'},
  handwriting: {version:1, pages:[{
    'comm-note-2':{canvasSize:[1200,240], strokes:[[[.12,.25],[.6,.75]]]},
    todo:{canvasSize:[1200,100], strokes:[[[.2,.3],[.7,.8]]]}
  }]}
};
const record = {id:'compat-old-record', meta:{flightNo:'CA9872', dateUtc:'2099-10-25', savedAt:'2099-10-25T00:00:00Z'}, state:original};
const fixture = {[S]:JSON.stringify(original), [A]:JSON.stringify([record]), 'flight-log-pending-records-v1':'[]',
  [F]:JSON.stringify({FICTIONAL:'00887766'}), 'flight-log-custom-license-last-sync':'2099-10-25T00:00:00Z', 'flight-log-theme':'light'};
const server = createServer(async (req,res) => {
  const name = new URL(req.url,'http://localhost').pathname;
  const file = path.resolve(root, name === '/' ? 'index.html' : '.'+name);
  if (!file.startsWith(root+path.sep)) return res.writeHead(403).end();
  try {
    res.setHeader('Content-Type', ({'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'})[path.extname(file)] || 'application/octet-stream');
    res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve,reject) => {server.on('error',reject); server.listen(0,'127.0.0.1',resolve);});
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({headless:true, chromiumSandbox:true, executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
const results = [];
const configurations = [
  {name:'native', at:false, modal:false, close:false, inert:false},
  {name:'no-array-at', at:true, modal:false, close:false, inert:false},
  {name:'no-dialog', at:false, modal:true, close:false, inert:false},
  {name:'no-dialog-close', at:false, modal:false, close:true, inert:false},
  {name:'legacy-all', at:true, modal:true, close:true, inert:true},
];
const landscape = {width:1180,height:820};
const scenarios = configurations.map(mode => ({mode, size:'landscape', viewport:landscape}));
for (const [size,viewport] of [['portrait',{width:820,height:1180}],['short-window',{width:620,height:420}]]) {
  scenarios.push({mode:configurations[4],size,viewport});
}

async function environment(scenario, seed=true) {
  const context = await browser.newContext({viewport:scenario.viewport, hasTouch:true, isMobile:true, acceptDownloads:true});
  await context.addInitScript(({mode,fixture,seed,S}) => {
    if (mode.at) Object.defineProperty(Array.prototype,'at',{value:undefined,configurable:true,writable:true});
    if (mode.modal) {
      Object.defineProperty(HTMLDialogElement.prototype,'showModal',{value:undefined,configurable:true});
      delete HTMLDialogElement.prototype.open;
    }
    if (mode.close) Object.defineProperty(HTMLDialogElement.prototype,'close',{value:undefined,configurable:true});
    if (mode.inert) {
      delete HTMLElement.prototype.inert;
      const set = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name,value) {
        if (name === 'inert') return; // Also disable modern Chromium's native inert behavior.
        return set.call(this,name,value);
      };
    }
    if (seed && localStorage.getItem(S) === null) for (const [key,value] of Object.entries(fixture)) localStorage.setItem(key,value);
  }, {mode:scenario.mode,fixture,seed,S});
  const page = await context.newPage(), errors=[], external=[];
  page.setDefaultTimeout(6000);
  page.screenshot = () => { throw new Error('Screenshots are prohibited in this run'); };
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => {
    if (!r.request().url().startsWith(origin+'/')) {external.push(r.request().url()); return r.abort();}
    return r.continue();
  });
  await page.goto(origin+'/?local=1&smoke=1'); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
  if (errors.length) throw new Error('Page initialization: '+errors.join('; '));
  await page.locator('[data-ink-key="todo"]').waitFor();
  if (seed) await page.waitForFunction(() => document.querySelector('#preOil').value === '17.7');
  return {context,page,errors,external};
}
async function check(scenario,name,action) {
  const label = `${scenario.mode.name} ${scenario.size} / ${name}`;
  if (process.env.FLIGHT_COMPAT_TEST_PATTERN && !new RegExp(process.env.FLIGHT_COMPAT_TEST_PATTERN).test(label)) return;
  let env;
  try {
    env = await environment(scenario); await action(env,scenario);
    assert.deepEqual(env.errors,[]); assert.deepEqual(env.external,[]);
    results.push({name:label,passed:true}); console.log('PASS '+label);
  } catch(e) {results.push({name:label,passed:false,error:e.stack}); console.error('FAIL '+label+': '+e.message);}
  finally {if (env) await env.context.close();}
}
const entry = (p,key) => p.locator(`[data-ink-key="${key}"]`);
const ink = p => p.evaluate(() => appState.handwriting);
async function open(p,key) {
  await entry(p,key).click();
  await p.waitForFunction(() => document.querySelector('#handwritingEditor').hasAttribute('open'));
}
async function close(p) {
  await p.locator('#collapseHandwriting').click();
  assert.equal(await p.locator('#handwritingEditor').getAttribute('open'),null);
}
async function draw(p) {
  const b = await p.locator('#handwritingCanvas').boundingBox();
  assert.ok(b && b.width>20 && b.height>10);
  await p.mouse.move(b.x+b.width*.2,b.y+b.height*.25); await p.mouse.down();
  await p.mouse.move(b.x+b.width*.75,b.y+b.height*.7,{steps:8}); await p.mouse.up();
  await p.waitForFunction(() => appState.handwriting?.pages?.[0]?.['comm-note-1']?.strokes?.length > 0);
}
try {
  if (process.env.FLIGHT_COMPAT_BASELINE !== '1') assert.doesNotMatch(await readFile(path.join(root,'styles.css'),'utf8'), /\b\d+(?:\.\d+)?dvh\b/);
  for (const scenario of scenarios) {
    await check(scenario,'boot restore and event binding',async ({page:p}) => {
      assert.equal(await p.locator('.check-card').count(),5);
      assert.equal(await p.locator('.handwriting-entry').count(),9);
      assert.equal(await p.locator('#preOil').inputValue(),'17.7');
      assert.deepEqual(await ink(p),original.handwriting);
      assert.deepEqual(await p.evaluate(k=>JSON.parse(flightStorage.getItem(k)).storage,B),fixture);
      assert.deepEqual(await p.evaluate(k=>JSON.parse(flightStorage.getItem(k)),A),[record]);
      await p.locator('.comm-note').nth(1).fill('bound');
      assert.equal(await p.locator('.comm-note').nth(1).inputValue(),'BOUND');
      assert.match(await p.locator('.utc-time').nth(1).inputValue(),/^\d{4}Z$/);
      const theme = await p.locator('html').getAttribute('data-theme'); await p.locator('#themeToggle').click();
      assert.notEqual(await p.locator('html').getAttribute('data-theme'),theme);
    });
    await check(scenario,'modal isolation ink undo collapse and reload',async ({page:p},s) => {
      await p.locator('main').first().evaluate(e=>e.setAttribute('aria-hidden','false'));
      await open(p,'comm-note-1');
      const fallback = s.mode.modal || s.mode.close;
      assert.equal(await p.locator('.handwriting-overlay').count(),fallback?1:0);
      if (fallback) {
        assert.equal(await p.locator('main').first().getAttribute('aria-hidden'),'true');
        await p.locator('#clearAll').evaluate(e=>e.focus());
        assert.equal(await p.evaluate(()=>document.activeElement.id),'collapseHandwriting');
        await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab');
        assert.equal(await p.evaluate(()=>document.querySelector('#handwritingEditor').contains(document.activeElement)),true);
      }
      await p.keyboard.press('Escape'); await p.mouse.click(2,2);
      assert.notEqual(await p.locator('#handwritingEditor').getAttribute('open'),null);
      await draw(p); await p.locator('#undoHandwriting').click();
      assert.equal((await ink(p)).pages[0]['comm-note-1']?.strokes?.length || 0,0);
      await draw(p); const expected = await ink(p);
      const cell=expected.pages[0]['comm-note-1'], b=await p.locator('#handwritingCanvas').boundingBox();
      assert.ok(Math.abs(b.width/b.height-cell.canvasSize[0]/cell.canvasSize[1])<.02);
      assert.ok(b.y>=0 && b.y+b.height<=s.viewport.height+1);
      await close(p); await p.evaluate(() => flightStorage.flush());
      assert.equal(await p.locator('main').first().getAttribute('aria-hidden'),'false');
      assert.equal(await p.locator('main').first().getAttribute('inert'),null);
      assert.equal(await entry(p,'comm-note-1').evaluate(e=>e===document.activeElement),true);
      await open(p,'todo'); await close(p);
      assert.deepEqual(await ink(p),expected);
      await p.reload(); await p.waitForFunction(()=>document.querySelector('#preOil').value==='17.7');
      assert.deepEqual(await ink(p),expected);
      assert.deepEqual(expected.pages[0]['comm-note-2'],original.handwriting.pages[0]['comm-note-2']);
      assert.deepEqual(expected.pages[0].todo,original.handwriting.pages[0].todo);
    });
    await check(scenario,'record save downloaded backup isolated restore',async ({page:p},s) => {
      await p.locator('#saveRecord').click(); await p.waitForFunction(() => !explicitSaveBusy); await p.evaluate(() => flightStorage.flush()); await p.locator('#openArchive').click();
      const pending = p.waitForEvent('download'); await p.locator('#exportLocalRecords').click();
      const download = await pending, backup = JSON.parse(await readFile(await download.path(),'utf8'));
      assert.deepEqual(backup.upgradeRecovery.storage,fixture);
      assert.equal(backup.records.length,1);
      assert.deepEqual(backup.records[0].state.handwriting,original.handwriting);
      assert.deepEqual(backup.records[0].state.unknownTop,original.unknownTop);
      assert.deepEqual(backup.records[0].state.pages[0].unknownAttachment,original.pages[0].unknownAttachment);
      const target = await environment(s,false);
      try {
        const before=await target.page.evaluate(k=>flightStorage.getItem(k),S);
        await target.page.evaluate(payload=>importBackupText(JSON.stringify(payload)),backup);
        assert.equal(await target.page.evaluate(k=>flightStorage.getItem(k),S),before);
        const restored=await target.page.evaluate(k=>JSON.parse(flightStorage.getItem(k)),A);
        for (const r of backup.records) assert.deepEqual(restored.find(x=>x.id===r.id),r);
        assert.equal(await target.page.evaluate(k=>JSON.parse(flightStorage.getItem(k)).FICTIONAL,F),'00887766');
        await target.page.reload(); await target.page.locator('#openArchive').click();
        await target.page.locator('[data-record-id]').first().click(); await target.page.locator('#archivePanel').waitFor({state:'hidden'});
        assert.equal(await target.page.locator('#preOil').inputValue(),'17.7');
        assert.deepEqual(await ink(target.page),original.handwriting);
        assert.deepEqual(target.errors,[]); assert.deepEqual(target.external,[]);
      } finally { await target.context.close(); }
    });
  }
} finally {
  await browser.close(); await new Promise(resolve=>server.close(resolve));
  await writeFile(path.join(output,'results.json'),JSON.stringify(results,null,2)+'\n');
}
const summary = {candidate:'repair1.2(13)',
  engine:'Existing Chromium headless; missing APIs simulated, not iPadOS15 runtime',
  passed:results.filter(r=>r.passed).length,total:results.length,headless:true,
  desktopMouseOrKeyboardInput:false,screenshotsCaptured:false,visibleBrowserOrSimulatorStarted:false,
  realUserDataUsed:false,nativeFilesPickerTested:false};
await writeFile(path.join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify(summary,null,2)); if(results.some(r=>!r.passed)) process.exitCode=1;
