import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE_PATH || (process.env.HOME + '/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
const current = path.resolve('restored_webarchive');
const previous = path.resolve('../flight-recorder-integration/baseline-runtime-1.1/restored_webarchive');
const output = path.resolve(process.env.FLIGHT_SW_TEST_OUTPUT || 'build/storage-v2-offline-tests/results.json');
await mkdir(path.dirname(output), {recursive: true});
let version = 'new';
const fixture = {common: {dateUtc: '2099-11-05', flightNo: '9971', preOil: '17.7'}, pages: [{'comm-note-1': 'FICTIONAL OFFLINE'}, {}, {}, {}, {}], currentPage: 0,
  handwriting: {version: 1, pages: [{'comm-note-2': {strokes: [[[.1, .2], [.3, .4]]], canvasSize: [1200, 351.125]}}]}};
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/seed') return res.end('<!doctype html><title>Isolated test seed</title>');
  if (u.pathname === '/license-archive.json') return res.setHeader('Content-Type', 'application/json').end('{}');
  if (u.pathname.startsWith('/flight-records')) return res.setHeader('Content-Type', 'application/json').end('{"records":[]}');
  const base = version === 'old' ? previous : current;
  const file = path.resolve(base, u.pathname === '/' ? 'index.html' : '.' + u.pathname);
  if (!file.startsWith(base + path.sep)) return res.writeHead(403).end();
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', ({'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml'})[path.extname(file)] || 'application/octet-stream');
    res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell')});
const tests = [];
const namespace = `flight-log-cache-scope:${encodeURIComponent(origin + '/')}:`;
const seededCaches = {
  ownOld: namespace + 'fictional-obsolete-build',
  otherScope: `flight-log-cache-scope:${encodeURIComponent(origin + '/another-app/')}:fictional-build`,
  legacyUnscoped: 'flight-log-cache-1.2-b14',
  unrelated: 'unrelated-feature-cache',
};
async function seedCaches(page) {
  await page.evaluate(async names => {
    for (const [label, name] of Object.entries(names)) {
      const cache = await caches.open(name);
      await cache.put('/fictional-cache-evidence-' + label, new Response('FICTIONAL ' + label));
    }
  }, seededCaches);
}
for (const upgrade of [false, true]) {
  const name = upgrade ? '1.1 service worker upgrades to scoped v2 storage without deleting legacy or other-scope caches' : 'fresh offline shell caches storage.js and cleans only its own scope';
  const context = await browser.newContext({viewport: {width: 1180, height: 820}});
  const page = await context.newPage();
  try {
    version = upgrade ? 'old' : 'new';
    await page.goto(origin + '/seed');
    await page.evaluate(async fixture => {
      localStorage.setItem('flight-log-pwa-v1', JSON.stringify(fixture));
      localStorage.setItem('flight-log-record-archive-v1', '[]');
    }, fixture);
    if (!upgrade) await seedCaches(page);
    await page.goto(origin + '/');
    await page.waitForFunction(() => document.querySelectorAll('.comm-row').length === 8);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.evaluate(async () => {
      const worker = (await navigator.serviceWorker.getRegistration()).active;
      if (worker.state !== 'activated') await new Promise(resolve => worker.addEventListener('statechange', () => { if (worker.state === 'activated') resolve(); }));
    });
    if (upgrade) {
      // The old 1.1 worker itself purges unrelated caches on activation. Seed
      // after that old activation so this assertion measures the new worker.
      await seedCaches(page);
      version = 'new';
      await page.evaluate(async () => {
        const changed = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, {once: true}));
        const registration = await navigator.serviceWorker.getRegistration();
        await registration.update();
        await changed;
        const worker = navigator.serviceWorker.controller;
        if (worker.state !== 'activated') await new Promise(resolve => worker.addEventListener('statechange', () => { if (worker.state === 'activated') resolve(); }));
      });
    }
    await page.waitForFunction(({namespace, old}) => caches.keys().then(keys => keys.filter(key => key.startsWith(namespace)).length === 1 && !keys.includes(old)), {namespace, old: seededCaches.ownOld});
    const cacheProof = await page.evaluate(async ({namespace, names}) => {
      const keys = await caches.keys(), own = keys.filter(key => key.startsWith(namespace));
      const cache = await caches.open(own[0]);
      const assets = await cache.keys();
      const preserved = {};
      for (const label of ['otherScope', 'legacyUnscoped', 'unrelated']) {
        const value = await (await caches.open(names[label])).match('/fictional-cache-evidence-' + label);
        preserved[label] = value ? await value.text() : null;
      }
      return {own, preserved, storageAssetCached: assets.some(request => new URL(request.url).pathname === '/storage.js'), scope: (await navigator.serviceWorker.getRegistration()).scope};
    }, {namespace, names: seededCaches});
    assert.equal(cacheProof.scope, origin + '/');
    assert.equal(cacheProof.own.length, 1, JSON.stringify({namespace, seededCaches, cacheProof}));
    assert.equal(cacheProof.storageAssetCached, true);
    for (const label of ['otherScope', 'legacyUnscoped', 'unrelated']) assert.equal(cacheProof.preserved[label], 'FICTIONAL ' + label);
    const oldRaw = await page.evaluate(() => localStorage.getItem('flight-log-pwa-v1'));
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true', null, {timeout: 6000});
    await page.evaluate(() => flightStorage.flush());
    const data = await page.evaluate(() => ({ink: appState.handwriting, pages: appState.pages.length, raw: localStorage.getItem('flight-log-pwa-v1')}));
    assert.equal(data.pages, 5);
    assert.deepEqual(data.ink, fixture.handwriting);
    assert.equal(data.raw, oldRaw);
    tests.push({name, passed: true, ownScopedCache: cacheProof.own[0], preservedLegacyUnscopedAndOtherScope: true, obsoleteOwnScopedCacheRemoved: true});
    console.log('PASS ' + name);
  } catch (error) { tests.push({name, passed: false, error: error.stack}); console.error('FAIL ' + name + ': ' + error.message); }
  finally { await context.close(); }
}
await browser.close();
await new Promise(resolve => server.close(resolve));
await writeFile(output, JSON.stringify({passed: tests.filter(test => test.passed).length, total: tests.length, userDataUsed: false, realServiceWorkerAndOfflineBrowser: true, tests}, null, 2) + '\n');
if (tests.some(test => !test.passed)) process.exitCode = 1;
