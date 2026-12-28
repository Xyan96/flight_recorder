// Actual candidate app/SW, fresh fictional browser contexts, localhost only.
// Source may point at preserved v14 for a negative control. No source edits.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const project = fileURLToPath(new URL('../../', import.meta.url));
const source = path.resolve(process.env.FLIGHT_SW_SOURCE_ROOT || path.join(project, 'restored_webarchive'));
const out = path.resolve(process.env.FLIGHT_SW_OUTPUT_DIR || path.join(project, 'build/integration/sw-boundaries'));
const sha = value => createHash('sha256').update(value).digest('hex');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || (process.env.HOME + '/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
const resourceNames = ['index.html', 'app.js', 'storage.js', 'handwriting.js', 'styles.css', 'sw.js', 'manifest.json', 'icon.svg', 'icon-180.png', 'icon-512.png'];
const resources = new Map(await Promise.all(resourceNames.map(async name => [name, await readFile(path.join(source, name))])));
const sourceBefore = Object.fromEntries([...resources].map(([name, data]) => [name, sha(data)]));
const appSource = resources.get('app.js').toString(), swSource = resources.get('sw.js').toString();
const scriptSHA256 = sha(await readFile(fileURLToPath(import.meta.url)));
const results = [], apiCalls = [];
const fixtureState = { common: { dateUtc: '2099-11-05', flightNo: '9999' }, pages: [{ 'comm-note-1': 'FICTIONAL SCOPE NOTE', unknownPage: { retain: 'FICTIONAL' } }], currentPage: 0 };
const legacy = { 'flight-log-pwa-v1': JSON.stringify(fixtureState), 'flight-log-record-archive-v1': '[]', 'flight-log-pending-records-v1': '[]', 'flight-log-custom-license-v1': '{}', 'flight-log-custom-license-last-sync': null, 'flight-log-theme': 'light', 'flight-log-upgrade-backup-v1.1': null };
const foreignSW = `self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open('fictional-other-offline').then(c=>c.put('/other/',new Response('FICTIONAL OTHER OFFLINE'))));});self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(caches.open('fictional-other-offline').then(c=>c.match('/other/')));});`;
function alphaVersion(text) {
  if (/const CACHE_VERSION/.test(text)) return text.replace(/const CACHE_VERSION = "[^"]+"/, 'const CACHE_VERSION = "1.2-b14"');
  return text.replace(/const CACHE_NAME = "[^"]+"/, 'const CACHE_NAME = "flight-log-cache-1.2-b13"');
}
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost'), pathname = u.pathname;
  res.setHeader('Cache-Control', 'no-store');
  if (pathname === '/seed') { res.setHeader('Content-Type', 'text/html'); return res.end('<!doctype html><title>Fictional isolated seed</title>'); }
  if (pathname === '/other/sw.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(foreignSW); }
  if (pathname === '/other/') return res.end('FICTIONAL OTHER ONLINE');
  if (pathname === '/other/asset.txt') return res.end('FICTIONAL OTHER ASSET');
  const prefix = ['/flight/', '/alpha/', '/beta/'].find(prefix => pathname.startsWith(prefix));
  if (!prefix) return res.writeHead(404).end();
  const name = pathname === prefix ? 'index.html' : pathname.slice(prefix.length);
  if (name === 'flight-records' || name === 'license-archive.json') {
    apiCalls.push({ url: pathname, method: req.method });
    res.setHeader('Content-Type', 'application/json');
    return res.end(name === 'license-archive.json' ? '{}' : req.method === 'POST' ? '{"ok":true,"marker":"FICTIONAL POST SECRET"}' : '{"records":[],"marker":"FICTIONAL GET SECRET"}');
  }
  let data = resources.get(name);
  if (!data) return res.writeHead(404).end();
  if (name === 'sw.js' && prefix === '/alpha/') data = Buffer.from(alphaVersion(data.toString()));
  res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' })[path.extname(name)] || 'application/octet-stream');
  res.end(data);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const namespace = scope => `flight-log-cache-scope:${encodeURIComponent(scope)}:`;
let browser;
async function environment() {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const page = await context.newPage(); page.setDefaultTimeout(10000); page.on('dialog', d => d.accept());
  await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  await page.goto(origin + '/seed');
  return { context, page };
}
async function register(page, prefix) {
  return page.evaluate(async prefix => {
    const r = await navigator.serviceWorker.register(prefix + 'sw.js', { scope: prefix });
    if (!r.active) await new Promise(resolve => { const w = r.installing || r.waiting; w.addEventListener('statechange', () => w.state === 'activated' && resolve()); });
    return r.scope;
  }, prefix);
}
async function ready(page, url) {
  await page.goto(url); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); await page.evaluate(() => flightStorage.flush());
}
async function tryOffline(context, url, isApp = false) {
  const page = await context.newPage(); page.on('dialog', d => d.accept());
  try { await page.goto(url, { timeout: 6000 }); if (isApp) await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true', null, { timeout: 6000 }); return { ok: true, ...(isApp ? { values: await page.evaluate(() => flightStorage.persistedSnapshot()) } : { body: await page.textContent('body') }) }; }
  catch (error) { return { ok: false, error: error.message.split('\n')[0] }; }
  finally { await page.close(); }
}
async function test(name, action) {
  try { const details = await action(); results.push({ name, passed: true, ...details }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, passed: false, error: error.stack, ...(error.evidence ? { evidence: error.evidence } : {}) }); console.error('FAIL ' + name + ': ' + error.message); }
}
function evidenceAssert(value, message, evidence) { if (!value) { const error = new Error(message); error.evidence = evidence; throw error; } }
try {
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell') });
  await test('HTTP local-only preserves unrelated registration and both fresh offline launches without changing records', async () => {
    const e = await environment();
    try {
      await e.page.evaluate(raw => { for (const [key, value] of Object.entries(raw)) if (value !== null) localStorage.setItem(key, value); }, legacy);
      await register(e.page, '/other/'); await register(e.page, '/flight/');
      await e.context.setOffline(true); const otherBefore = await tryOffline(e.context, origin + '/other/'); await e.context.setOffline(false);
      await ready(e.page, origin + '/flight/?local=1');
      // Let the real boot's asynchronous registration/removal settle.
      await e.page.waitForTimeout(400);
      const saved = await e.page.evaluate(() => flightStorage.persistedSnapshot());
      const registrations = await e.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(r => r.scope));
      const rawAfter = await e.page.evaluate(keys => Object.fromEntries(keys.map(k => [k, localStorage.getItem(k)])), Object.keys(legacy));
      await e.page.close(); await e.context.setOffline(true);
      const otherAfter = await tryOffline(e.context, origin + '/other/'), ownAfter = await tryOffline(e.context, origin + '/flight/?local=1', true);
      const details = { registrations, otherBefore, otherAfter, ownOfflineReady: ownAfter.ok, legacyValuesUnchanged: JSON.stringify(rawAfter) === JSON.stringify(legacy), currentValuesUnchangedAfterOfflineReload: ownAfter.ok && JSON.stringify(ownAfter.values) === JSON.stringify(saved) };
      evidenceAssert(otherBefore.ok && otherAfter.ok && ownAfter.ok && registrations.includes(origin + '/other/') && registrations.includes(origin + '/flight/') && details.legacyValuesUnchanged && details.currentValuesUnchangedAfterOfflineReload, 'Local-only mode must retain both workers and exact records for fresh offline launches', details);
      return details;
    } finally { await e.context.close(); }
  });
  await test('online dynamic GET and POST reach the server and business responses never enter shell caches', async () => {
    const e = await environment(); const initial = apiCalls.length;
    try {
      const before = await e.page.evaluate(async () => (await fetch('/flight/flight-records')).json());
      await register(e.page, '/flight/'); await ready(e.page, origin + '/flight/');
      const responses = await e.page.evaluate(async () => {
        const values = {};
        for (const method of ['GET', 'POST']) try { values[method] = { ok: true, data: await (await fetch('/flight/flight-records', { method, ...(method === 'POST' ? { body: 'FICTIONAL REQUEST' } : {}) })).json() }; } catch (error) { values[method] = { ok: false, error: error.message }; }
        const cachedBusinessURLs = [];
        for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) if (/flight-records|license-archive/.test(new URL(request.url).pathname)) cachedBusinessURLs.push(request.url);
        return { values, cachedBusinessURLs };
      });
      const calls = apiCalls.slice(initial);
      evidenceAssert(before.marker === 'FICTIONAL GET SECRET' && responses.values.GET.ok && responses.values.POST.ok && calls.filter(c => c.url.endsWith('flight-records') && c.method === 'GET').length >= 2 && calls.some(c => c.method === 'POST') && !responses.cachedBusinessURLs.length, 'Controlled online pages must keep API reads/writes on network without caching their data', { before, responses, calls });
      return { apiMethodsReachedNetwork: ['GET', 'POST'], cachedBusinessURLs: responses.cachedBusinessURLs };
    } finally { await e.context.close(); }
  });
  await test('two worker scopes and versions cannot delete each other or unattributed legacy caches', async () => {
    const e = await environment();
    try {
      await register(e.page, '/alpha/');
      const before = await e.page.evaluate(() => caches.keys());
      const ownOld = namespace(origin + '/beta/') + '1.2-b14', unknown = 'flight-log-cache-v0-unattributed';
      await e.page.evaluate(async ({ ownOld, unknown }) => { for (const name of [ownOld, unknown]) await (await caches.open(name)).put('/fictional-cache-probe', new Response('FICTIONAL CACHE EVIDENCE')); }, { ownOld, unknown });
      await register(e.page, '/beta/'); await e.page.waitForTimeout(100);
      const after = await e.page.evaluate(() => caches.keys());
      await e.context.setOffline(true); const alphaOffline = await tryOffline(e.context, origin + '/alpha/');
      const details = { cacheNamesBeforeBeta: before, cacheNamesAfterBeta: after, alphaOfflineReady: alphaOffline.ok, ownOldRemoved: !after.includes(ownOld), unattributedLegacyRetained: after.includes(unknown) };
      evidenceAssert(before.every(name => after.includes(name)) && alphaOffline.ok && details.ownOldRemoved && details.unattributedLegacyRetained, 'Activation may delete only older caches belonging to exactly this app scope', details);
      return details;
    } finally { await e.context.close(); }
  });
  await test('static shell ignores a foreign cache collision and leaves foreign assets untouched', async () => {
    const e = await environment();
    try {
      await e.page.evaluate(async () => { await (await caches.open('fictional-unrelated-first-cache')).put('/foreign-marker', new Response('FICTIONAL FOREIGN')); });
      await register(e.page, '/flight/'); await ready(e.page, origin + '/flight/');
      const query = swSource.match(/\.\/app\.js\?v=([^"\s]+)/)[1];
      const asset = origin + '/flight/app.js?v=' + query;
      const values = await e.page.evaluate(async asset => {
        const foreign = await caches.open('fictional-unrelated-first-cache'); await foreign.put(asset, new Response('FICTIONAL WRONG SCRIPT'));
        let ownAsset, foreignNetworkAsset;
        try { ownAsset = await (await fetch(asset)).text(); } catch (error) { ownAsset = 'FETCH_ERROR:' + error.message; }
        try { foreignNetworkAsset = await (await fetch('/other/asset.txt')).text(); } catch (error) { foreignNetworkAsset = 'FETCH_ERROR:' + error.message; }
        return { ownAsset, foreignAsset: await (await foreign.match(asset)).text(), foreignNetworkAsset };
      }, asset);
      evidenceAssert(sha(values.ownAsset) === sourceBefore['app.js'] && values.foreignAsset === 'FICTIONAL WRONG SCRIPT' && values.foreignNetworkAsset === 'FICTIONAL OTHER ASSET', 'Static shell reads must use only its own cache; another cache cannot replace source bytes', { ownAssetSHA256: sha(values.ownAsset), expectedSHA256: sourceBefore['app.js'], servedForeignScript: values.ownAsset === 'FICTIONAL WRONG SCRIPT', foreignNetworkAsset: values.foreignNetworkAsset, foreignAssetUnchanged: values.foreignAsset === 'FICTIONAL WRONG SCRIPT' });
      return { ownAssetSHA256: sha(values.ownAsset), foreignCacheResponseUnchanged: true, foreignNetworkAssetUnchanged: true };
    } finally { await e.context.close(); }
  });
  await test('native and non-HTTP shells never register or unregister service workers', async () => {
    let body;
    if (appSource.includes('function configureOfflineShell()')) body = appSource.slice(appSource.indexOf('function configureOfflineShell()'), appSource.indexOf('async function boot()', appSource.indexOf('function configureOfflineShell()'))) + '\nconfigureOfflineShell();';
    else { const start = appSource.indexOf('  if ("serviceWorker" in navigator)'); body = appSource.slice(start, appSource.indexOf('\n}\n\nboot().catch', start)); }
    const cases = [];
    for (const [protocol, native] of [['https:', true], ['capacitor:', false], ['ionic:', false], ['file:', false]]) {
      const counts = { register: 0, list: 0, unregister: 0 };
      const sw = { register() { counts.register++; return Promise.resolve(); }, getRegistrations() { counts.list++; return Promise.resolve([{ unregister() { counts.unregister++; return Promise.resolve(true); } }]); } };
      vm.runInNewContext(body, { window: { location: { protocol }, Capacitor: { isNativePlatform: () => native } }, navigator: { serviceWorker: sw }, LOCAL_ONLY_MODE: true, URL, Promise });
      await Promise.resolve(); await Promise.resolve(); cases.push({ protocol, native, ...counts });
    }
    evidenceAssert(cases.every(c => !c.register && !c.list && !c.unregister), 'Native/file/capacitor shells must not touch worker registrations', { cases, scope: 'Exact production registration function evaluated with isolated platform transport spies; not a physical engine test' });
    return { cases, nativeProtocolChecksAreVMOnly: true };
  });
} finally {
  await browser?.close(); await new Promise(resolve => server.close(resolve));
  await mkdir(out, { recursive: true });
  const sourceAfter = Object.fromEntries(await Promise.all(resourceNames.map(async name => [name, sha(await readFile(path.join(source, name)))])));
  const priorDiscoveryRecords = [];
  for (const file of ['/tmp/flight-local-sw-boundary.json', '/tmp/flight-sw-online-api.json']) try { priorDiscoveryRecords.push({ file, sha256: sha(await readFile(file)), record: JSON.parse(await readFile(file, 'utf8')) }); } catch { /* Original discovery may not exist on another computer. */ }
  const report = { passed: results.filter(r => r.passed).length, total: results.length, fictionalDataOnly: true, physicalDeviceOperated: false, actualBrowserAndServiceWorkers: true, sourceRoot: source, sourceBefore, sourceAfter, sourceUnchanged: JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter), scriptSHA256, priorDiscoveryRecords, results };
  await writeFile(path.join(out, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.passed, total: report.total, sourceUnchanged: report.sourceUnchanged, report: path.join(out, 'results.json') }));
  if (report.passed !== report.total || !report.sourceUnchanged) process.exitCode = 1;
}
