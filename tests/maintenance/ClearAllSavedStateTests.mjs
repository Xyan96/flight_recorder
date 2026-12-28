// Isolated browser checks for business state and asynchronous UI boundaries.
// All data is fictional; storage is real IndexedDB. No native picker is used.
// This does not test UIKit, Apple Pencil, a device, or a real backup.
// PLAYWRIGHT_MODULE_PATH and PLAYWRIGHT_CHROMIUM_EXECUTABLE select local tools.
// FLIGHT_TEST_OUTPUT_DIR defaults to /tmp; FLIGHT_TEST_SOURCE_DIR can select an
// isolated candidate. No production file is rewritten or served with patches.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(process.env.FLIGHT_TEST_SOURCE_DIR || path.join(project, 'restored_webarchive'));
const out = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || path.join(os.tmpdir(), 'flight-recorder-clear-all-saved-state'));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || (process.env.HOME + '/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const K = { draft: 'flight-log-pwa-v1', archive: 'flight-log-record-archive-v1', pending: 'flight-log-pending-records-v1', licenses: 'flight-log-custom-license-v1', sync: 'flight-log-custom-license-last-sync', theme: 'flight-log-theme' };
const resourceNames = ['app.js', 'storage.js', 'handwriting.js', 'index.html', 'styles.css', 'sw.js'];
const resources = new Map(await Promise.all(resourceNames.map(async name => [name, await readFile(path.join(root, name))])));
const sourceBefore = Object.fromEntries([...resources].map(([name, data]) => [name, sha256(data)]));
const scriptSha256 = sha256(await readFile(fileURLToPath(import.meta.url)));
const results = [];
let activeApi = null;

function state(common = {}, page = {}) { return { common: { dateUtc: '2099-11-05', flightNo: '9999', ...common }, pages: [{ ...page }], currentPage: 0 }; }
function record(id, note, extra = {}) { return { id, meta: { dateUtc: '2099-11-05', flightNo: 'CA9999', savedAt: '2099-11-05T00:00:00Z' }, state: state({}, { 'comm-note-1': note }), ...extra }; }
function rawFixture({ draft = state(), archive = [], pending = [], licenses = {} } = {}) {
  return { [K.draft]: JSON.stringify(draft), [K.archive]: JSON.stringify(archive), [K.pending]: JSON.stringify(pending), [K.licenses]: JSON.stringify(licenses), [K.sync]: null, [K.theme]: 'light' };
}

const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/license-archive.json') { res.setHeader('Content-Type', 'application/json'); return res.end('{}'); }
    if (pathname === '/flight-records' || pathname.startsWith('/flight-records/')) {
      if (activeApi) return await activeApi(req, res, pathname);
      res.setHeader('Content-Type', 'application/json'); return res.end('{"records":[]}');
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (name.includes('..') || name.startsWith('/')) return res.writeHead(403).end();
    const data = resources.get(name);
    if (!data) return res.writeHead(404).end();
    res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' })[path.extname(name)] || 'application/octet-stream');
    res.end(data);
  } catch (error) { res.writeHead(500).end(String(error)); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell') });

async function environment(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, acceptDownloads: true, serviceWorkers: 'block', timezoneId: options.timezoneId || 'Pacific/Honolulu' });
  const page = await context.newPage(), errors = [], dialogs = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await (options.confirm === false ? dialog.dismiss() : dialog.accept()); });
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  await page.addInitScript(({ raw, clock }) => {
    if (!sessionStorage.getItem('fictional-fixture-initialized')) {
      for (const [key, value] of Object.entries(raw)) if (value !== null) localStorage.setItem(key, value);
      sessionStorage.setItem('fictional-fixture-initialized', '1');
    }
    if (clock) {
      const NativeDate = Date; window.fixtureTime = NativeDate.parse(clock);
      window.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [window.fixtureTime])); } static now() { return window.fixtureTime; } };
    }
  }, { raw: rawFixture(options), clock: options.clock });
  await page.goto(origin + (options.server ? '/?smoke=1' : '/?local=1&smoke=1'));
  await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
  await page.evaluate(() => save()); await page.evaluate(() => flightStorage.flush());
  return { context, page, errors, dialogs, async close() { await context.close(); } };
}
async function snapshot(page) { return page.evaluate(() => flightStorage.snapshot()); }
async function archive(page) { return page.evaluate(K => JSON.parse(flightStorage.getItem(K.archive) || '[]'), K); }
async function settle(page) { await page.waitForFunction(() => !explicitSaveBusy && !editingBlocks); await page.evaluate(() => flightStorage.flush()); }
async function openArchive(page) { await page.locator('#openArchive').click(); await page.locator('#archivePanel').waitFor({ state: 'visible' }); }

await mkdir(out, { recursive: true });

async function saveRecord(page) { await page.locator('#saveRecord').click(); await settle(page); }
async function reload(page) { await page.reload(); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); await settle(page); }
async function test(name, action) {
  try { const details = await action(); results.push({ name, passed: true, ...details }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, passed: false, error: error.stack }); console.error('FAIL ' + name + ': ' + error.message); }
}
function anonymous(id, note) { return record(id, note, { meta: { dateUtc: '2099-11-05', flightNo: 'CA', savedAt: '2099-11-05T00:00:00Z' }, state: state({ flightNo: '', aircraftNo: '' }, { 'comm-note-1': note }) }); }
async function expectClear(page, enabled, label = 'clear enabled state') { assert.equal(await page.locator('#clearAll').isEnabled(), enabled, label); }
async function clearAndKeepHistory(e) {
  const before = await archive(e.page);
  await e.page.locator('#clearAll').click(); await settle(e.page);
  assert.deepEqual(await archive(e.page), before, 'clear must preserve every archive byte');
  assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), '');
  assert.equal(await e.page.locator('#flightNo').inputValue(), '');
  assert.equal(await e.page.locator('#aircraftNo').inputValue(), '');
  await expectClear(e.page, false, 'fresh unsaved draft must not be clearable');
  await e.page.evaluate(() => clearAllFields()); await settle(e.page);
  assert.deepEqual(await archive(e.page), before, 'repeated clear cannot delete archive');
  return before;
}
try {
  for (const [flightNo, aircraftNo] of [['', ''], ['', '9999'], ['9999', ''], ['9999', '9999']]) {
    await test(`save/clear/restart: flight=${flightNo || 'empty'} aircraft=${aircraftNo || 'empty'}`, async () => {
      const historical = record('fictional-prior-flight', 'FICTIONAL KEEP HISTORY');
      historical.meta.flightNo = 'CA7777'; historical.state.common.flightNo = '7777';
      const e = await environment({ draft: state({ flightNo, aircraftNo }), archive: [historical] });
      try {
        await e.page.locator('.comm-note').nth(1).fill('FICTIONAL CURRENT FLIGHT'); await settle(e.page);
        await expectClear(e.page, false, 'unsaved input stays protected');
        await saveRecord(e.page);
        const saved = await archive(e.page);
        assert.ok(saved.some(r => r.state.pages[0]['comm-note-1'] === 'FICTIONAL CURRENT FLIGHT'), 'save succeeds without identifiers');
        if (!flightNo && !aircraftNo) await e.page.screenshot({ path: path.join(out, 'blank-identifiers-saved.png'), fullPage: true });
        await expectClear(e.page, true, 'confirmed saved content must enable clear');
        await reload(e.page); await expectClear(e.page, true, 'saved content remains clearable after restart');
        const preserved = await clearAndKeepHistory(e);
        assert.ok(preserved.some(r => JSON.stringify(r) === JSON.stringify(historical)));
        await reload(e.page); assert.deepEqual(await archive(e.page), preserved);
        assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), '');
        assert.deepEqual(e.errors, []);
        return { archivedRecords: preserved.length, historyUnchanged: true, restartVerified: true };
      } finally { await e.close(); }
    });
  }
  await test('empty fresh form is protected until explicit save, then clears safely', async () => {
    const e = await environment({ draft: state({ flightNo: '', aircraftNo: '' }) });
    try { await expectClear(e.page, false); await saveRecord(e.page); await expectClear(e.page, true); await clearAndKeepHistory(e); assert.deepEqual(e.errors, []); }
    finally { await e.close(); }
  });
  await test('cancel and edits after saving blank identifiers cannot discard new input', async () => {
    const e = await environment({ draft: state({ flightNo: '', aircraftNo: '' }, { 'comm-note-1': 'FICTIONAL FIRST' }), confirm: false });
    try {
      await saveRecord(e.page); await expectClear(e.page, true);
      const before = await snapshot(e.page); await e.page.locator('#clearAll').click(); await settle(e.page);
      assert.deepEqual(await snapshot(e.page), before, 'cancel is zero-write');
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL UNSAVED EDIT'); await settle(e.page); await expectClear(e.page, false);
      await e.page.evaluate(() => clearAllFields()); assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL UNSAVED EDIT');
      await saveRecord(e.page); await expectClear(e.page, true);
      await e.page.locator('#flightNo').fill('8888'); await settle(e.page); await expectClear(e.page, false, 'identifier edits are also unsaved content');
      await saveRecord(e.page); await expectClear(e.page, true); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
  await test('load old blank-number history, clear, and preserve every other record', async () => {
    const first = anonymous('fictional-blank-a', 'FICTIONAL OLD A'), second = anonymous('fictional-blank-b', 'FICTIONAL OLD B');
    const e = await environment({ draft: state({ flightNo: '' }), archive: [first, second] });
    try {
      await openArchive(e.page); await e.page.locator('[data-record-id="fictional-blank-b"]').click(); await settle(e.page);
      await expectClear(e.page, true); const before = await clearAndKeepHistory(e);
      assert.deepEqual(before, [first, second]); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
  await test('duplicate matching blank history does not hide the saved snapshot on restart', async () => {
    const different = anonymous('fictional-different', 'FICTIONAL DIFFERENT');
    const a = anonymous('fictional-duplicate-a', 'FICTIONAL DUPLICATE'), b = anonymous('fictional-duplicate-b', 'FICTIONAL DUPLICATE');
    const e = await environment({ draft: copy(a.state), archive: [different, a, b] });
    try { await expectClear(e.page, true); await reload(e.page); await expectClear(e.page, true); await clearAndKeepHistory(e); assert.deepEqual(e.errors, []); }
    finally { await e.close(); }
  });
  await test('unrelated blank-number history never authorizes clearing an unsaved draft', async () => {
    const e = await environment({ draft: state({ flightNo: '' }, { 'comm-note-1': 'FICTIONAL UNSAVED' }), archive: [anonymous('fictional-other', 'FICTIONAL OTHER')] });
    try { await expectClear(e.page, false); const before = await snapshot(e.page); await e.page.evaluate(() => clearAllFields()); assert.deepEqual(await snapshot(e.page), before); assert.deepEqual(e.errors, []); }
    finally { await e.close(); }
  });
  await test('deleting unrelated anonymous history does not disable a safely saved current draft', async () => {
    const old = anonymous('fictional-unrelated-delete', 'FICTIONAL UNRELATED');
    const e = await environment({ draft: state({ flightNo: '' }, { 'comm-note-1': 'FICTIONAL CURRENT' }), archive: [old] });
    try {
      await saveRecord(e.page); await openArchive(e.page); await e.page.locator('[data-delete-record="fictional-unrelated-delete"]').click(); await settle(e.page);
      await expectClear(e.page, true, 'current saved snapshot still exists'); assert.equal((await archive(e.page)).length, 1); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
  await test('deleting one of two identical blank-number snapshots keeps clear safe', async () => {
    const a = anonymous('fictional-identical-a', 'FICTIONAL IDENTICAL'), b = anonymous('fictional-identical-b', 'FICTIONAL IDENTICAL');
    const e = await environment({ draft: copy(a.state), archive: [a, b] });
    try {
      await expectClear(e.page, true); await openArchive(e.page);
      await e.page.locator('[data-delete-record="fictional-identical-a"]').click(); await settle(e.page);
      await expectClear(e.page, true); assert.deepEqual(await archive(e.page), [b]);
      await e.page.locator('#closeArchive').click(); await clearAndKeepHistory(e); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
  await test('deleting the only saved blank-number snapshot disables clear and retains live draft', async () => {
    const e = await environment({ draft: state({ flightNo: '' }, { 'comm-note-1': 'FICTIONAL KEEP LIVE' }) });
    try {
      await saveRecord(e.page); await expectClear(e.page, true); await openArchive(e.page); await e.page.locator('[data-delete-record]').click(); await settle(e.page);
      await expectClear(e.page, false); await e.page.evaluate(() => clearAllFields());
      assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL KEEP LIVE'); assert.equal((await archive(e.page)).length, 0); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
  await test('pending or failed explicit save never enables clear for blank identifiers', async () => {
    const e = await environment({ draft: state({ flightNo: '' }, { 'comm-note-1': 'FICTIONAL UNCONFIRMED' }) });
    try {
      await e.page.evaluate(() => { window.originalAtomic = flightStorage.atomic; flightStorage.atomic = async () => new Promise((resolve, reject) => { window.failFictionalSave = reject; }); });
      await e.page.locator('#saveRecord').click(); await e.page.waitForFunction(() => typeof failFictionalSave === 'function');
      await expectClear(e.page, false, 'save is pending'); await e.page.evaluate(() => failFictionalSave(new Error('FICTIONAL_SAVE_FAILURE')));
      await e.page.waitForFunction(() => !explicitSaveBusy); await expectClear(e.page, false, 'failed save');
      await e.page.evaluate(() => clearAllFields()); assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL UNCONFIRMED'); assert.equal((await archive(e.page)).length, 0); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
  });
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve)); await mkdir(out, { recursive: true });
  const sourceAfter = Object.fromEntries(await Promise.all(resourceNames.map(async name => [name, sha256(await readFile(path.join(root, name)))])));
  const sourceStable = JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter);
  const summary = { passed: results.filter(value => value.passed).length, total: results.length, sourceStable, fictionalDataOnly: true, nativeStorage: 'not exercised; real IndexedDB', nativePicker: 'not exercised', visibility: 'synthetic events, not OS suspension', sourceRoot: root, sourceBefore, sourceAfter, scriptSha256, results };
  await writeFile(path.join(out, 'results.json'), JSON.stringify(summary, null, 2) + '\n'); console.log(JSON.stringify({ passed: summary.passed, total: summary.total, sourceStable, output: path.join(out, 'results.json') }, null, 2));
  if (!sourceStable || results.some(value => !value.passed)) process.exitCode = 1;
}
