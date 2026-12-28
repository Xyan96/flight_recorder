// Isolated browser checks for business state and asynchronous UI boundaries.
// All data is fictional. Native file-pickers are mocked; storage is real
// IndexedDB. This does not test UIKit, Apple Pencil, a device, or a real backup.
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
const out = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || path.join(os.tmpdir(), 'flight-recorder-business-boundaries'));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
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
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });

async function environment(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, acceptDownloads: true, timezoneId: options.timezoneId || 'Pacific/Honolulu' });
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
  // The global input listener saves the live draft even for a file-input event.
  // Normalize this valid fixture once before taking zero-write baselines, so a
  // rejected file cannot be blamed for adding the ordinary empty DOM fields.
  await page.evaluate(() => save()); await page.evaluate(() => flightStorage.flush());
  return { context, page, errors, dialogs, async close() { await context.close(); } };
}
async function snapshot(page) { return page.evaluate(() => flightStorage.snapshot()); }
async function archive(page) { return page.evaluate(K => JSON.parse(flightStorage.getItem(K.archive) || '[]'), K); }
async function settle(page) { await page.waitForFunction(() => !explicitSaveBusy && !editingBlocks); await page.evaluate(() => flightStorage.flush()); }
async function openArchive(page) { await page.locator('#openArchive').click(); await page.locator('#archivePanel').waitFor({ state: 'visible' }); }
async function importFile(page, payload) {
  await page.locator('#importLocalRecords').setInputFiles({ name: 'fictional-business-boundary.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(payload)) });
  await page.waitForFunction(() => document.querySelector('#importLocalRecords').value === '');
  await settle(page);
}
async function saveRecord(page) { await page.locator('#saveRecord').click(); await settle(page); }
async function mockBackup(page) {
  // Storage was opened through the unmodified browser backend. Only the backup
  // transport is replaced, with the same single-operation guard as UIKit.
  await page.evaluate(() => {
    window.fixtureBackup = { calls: [], pending: null };
    const begin = (method, request) => {
      const host = window.fixtureBackup;
      if (host.pending) return Promise.reject(new Error('FICTIONAL_PICKER_BUSY'));
      host.calls.push({ method, request });
      return new Promise((resolve, reject) => { host.pending = { method, resolve, reject }; });
    };
    window.Capacitor = { isNativePlatform: () => true, isPluginAvailable: name => name === 'FlightBackup', Plugins: { FlightBackup: { exportBackup: request => begin('export', request), importBackup: () => begin('import') } } };
    document.querySelector('#importNativeBackup').hidden = false; document.querySelector('#importWebBackup').hidden = true;
  });
}
async function finishBackup(page, result) {
  await page.evaluate(result => { const host = fixtureBackup, pending = host.pending; host.pending = null; pending.resolve(result); }, result);
  await page.waitForFunction(() => !document.querySelector('#exportLocalRecords').disabled && !document.querySelector('#importNativeBackup').disabled);
  await settle(page);
}
async function visibility(page, hidden) {
  await page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
}
async function test(name, action) {
  activeApi = null;
  try { const details = await action(); results.push({ name, passed: true, ...details }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, passed: false, error: error.stack, ...(error.evidence ? { evidence: error.evidence } : {}) }); console.error('FAIL ' + name + ': ' + error.message); }
  finally { activeApi = null; }
}

try {
  await test('historical captain FN survives a conflicting current dictionary and another save', async () => {
    const historical = record('fictional-history', 'FICTIONAL HISTORICAL NOTE'); historical.state.common = { ...historical.state.common, captain: 'FICTIONAL', captainFn: '00123456' };
    const e = await environment({ draft: state({ flightNo: '' }), licenses: { FICTIONAL: '00999999' } });
    try {
      await openArchive(e.page); await importFile(e.page, { version: 1, records: [historical] });
      await e.page.locator('[data-record-id="fictional-history"]').click(); await settle(e.page);
      assert.equal(await e.page.locator('#captainFn').inputValue(), '00123456');
      await saveRecord(e.page); const saved = await archive(e.page);
      assert.equal(saved.length, 1); assert.equal(saved[0].state.common.captainFn, '00123456');
      await e.page.reload(); await e.page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
      assert.equal(await e.page.locator('#captainFn').inputValue(), '00123456'); assert.deepEqual(e.errors, []);
      return { originalFN: '00123456', currentDictionaryFN: '00999999', restoredFN: saved[0].state.common.captainFn };
    } finally { await e.close(); }
  });

  await test('legacy server upload receipt cannot authorize clearing newer same-flight input', async () => {
    const old = record('fictional-pending-upload', 'FICTIONAL UPLOADED OLD CONTENT'); let release, startedResolve; const started = new Promise(r => startedResolve = r), posted = [];
    activeApi = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method !== 'POST') return res.end('{"records":[]}');
      let body = ''; for await (const part of req) body += part; posted.push(JSON.parse(body)); startedResolve(); await new Promise(r => release = r);
      res.end(JSON.stringify({ ok: true, record: posted.at(-1).meta }));
    };
    const e = await environment({ server: true, draft: old.state, archive: [old] });
    try {
      await e.page.evaluate(async () => { await flightStorage.atomic(() => { const a = localRecordArchive(); a[0].meta.pending = true; writeLocalRecordArchive(a); }); });
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL NEW BEFORE UPLOAD'); await openArchive(e.page);
      await e.page.locator('[data-upload-record]').click({ noWaitAfter: true }); await started;
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL NEW DURING UPLOAD'); await e.page.evaluate(() => flightStorage.flush());
      assert.equal(await e.page.locator('#clearAll').isDisabled(), true); release();
      await e.page.waitForFunction(() => JSON.parse(localStorage.getItem('flight-log-smoke-alerts') || '[]').some(s => s.startsWith('已上传'))); await settle(e.page);
      assert.equal(posted[0].state.pages[0]['comm-note-1'], 'FICTIONAL UPLOADED OLD CONTENT');
      assert.equal(await e.page.locator('#clearAll').isDisabled(), true);
      await e.page.evaluate(() => clearAllFields()); await settle(e.page);
      assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL NEW DURING UPLOAD'); assert.deepEqual(e.errors, []);
      return { branch: 'legacy server only', postedNote: posted[0].state.pages[0]['comm-note-1'], newDraftPreserved: true };
    } finally { release?.(); await e.close(); }
  });

  for (const [start, afterMidnight] of [['2096-02-28T23:50:00Z', '2096-02-29T00:05:00Z'], ['2096-02-29T23:50:00Z', '2096-03-01T00:05:00Z'], ['2099-12-31T23:50:00Z', '2100-01-01T00:05:00Z']]) {
    await test(`UTC midnight ${start.slice(0, 10)} preserves the flight date and starts the next draft on ${afterMidnight.slice(0, 10)}`, async () => {
      const e = await environment({ draft: state({ dateUtc: start.slice(0, 10) }), clock: start });
      try {
        const card = e.page.locator('.check-card').first();
        for (const [selector, value] of [['.oil-l', '17.2'], ['.oil-r', '17.3'], ['.used-fuel', '1200'], ['.onboard-fuel', '11800'], ['.wind-dir', '270'], ['.wind-speed', '30']]) await card.locator(selector).fill(value);
        assert.equal(await card.locator('.check-time').getAttribute('data-base-time'), '2350z'); assert.equal(await card.locator('.next-check').textContent(), '(0020z)');
        await e.page.evaluate(value => { fixtureTime = Date.parse(value); }, afterMidnight); await e.page.locator('.comm-note').nth(3).fill('FICTIONAL AFTER UTC MIDNIGHT');
        assert.equal(await e.page.locator('.utc-time').nth(3).inputValue(), '0005Z'); assert.equal(await e.page.locator('#dateUtc').inputValue(), start.slice(0, 10));
        assert.equal(await card.locator('.check-time').getAttribute('data-base-time'), '2350z');
        await saveRecord(e.page); assert.equal((await archive(e.page))[0].meta.dateUtc, start.slice(0, 10));
        await e.page.locator('#clearAll').click(); await settle(e.page); assert.equal(await e.page.locator('#dateUtc').inputValue(), afterMidnight.slice(0, 10)); assert.deepEqual(e.errors, []);
        return { browserTimezone: 'Pacific/Honolulu', archivedFlightDate: start.slice(0, 10), nextDraftDate: afterMidnight.slice(0, 10) };
      } finally { await e.close(); }
    });
  }

  await test('unknown envelope, metadata, common, page and handwriting fields survive edit, export and isolated restore', async () => {
    const r = record('fictional-unknown-fields', 'FICTIONAL ORIGINAL'); r.unknownEnvelope = { token: ['FICTIONAL', 1] }; r.meta.unknownMeta = { keep: true };
    r.state.unknownState = { mode: 'FICTIONAL_EXTENSION' }; r.state.common.unknownCommon = { count: 7 }; r.state.pages[0].unknownAttachment = { name: 'fictional.bin', bytes: 'AAECAw==' };
    r.state.handwriting = { version: 1, unknownInk: { retain: true }, pages: [{ todo: { strokes: [[[0.1, 0.2], [0.3, 0.4]]], canvasSize: [1200, 240], unknownCell: { retain: 'FICTIONAL' } } }] };
    const e = await environment({ draft: state({ flightNo: '' }) }); let exported;
    const check = value => { assert.deepEqual(value.unknownEnvelope, r.unknownEnvelope); assert.deepEqual(value.meta.unknownMeta, r.meta.unknownMeta); assert.deepEqual(value.state.unknownState, r.state.unknownState); assert.deepEqual(value.state.common.unknownCommon, r.state.common.unknownCommon); assert.deepEqual(value.state.pages[0].unknownAttachment, r.state.pages[0].unknownAttachment); assert.deepEqual(value.state.handwriting, r.state.handwriting); };
    try {
      await openArchive(e.page); await importFile(e.page, { version: 1, records: [r] }); await e.page.locator('[data-record-id="fictional-unknown-fields"]').click(); await settle(e.page);
      await e.page.locator('#oxygen').fill('1600'); await saveRecord(e.page); check((await archive(e.page))[0]);
      await openArchive(e.page); const downloaded = e.page.waitForEvent('download'); await e.page.locator('#exportLocalRecords').click(); exported = JSON.parse(await readFile(await (await downloaded).path(), 'utf8'));
      check(exported.records[0]); assert.deepEqual(e.errors, []);
    } finally { await e.close(); }
    const target = await environment({ draft: state({ flightNo: '' }) });
    try { await openArchive(target.page); await importFile(target.page, exported); const records = await archive(target.page); check(records.find(value => value.id === exported.records[0].id)); assert.deepEqual(target.errors, []); return { genuineBrowserDownload: true, freshRestoreContext: true, retainedFields: 6 }; }
    finally { await target.close(); }
  });

  const exceptional = [
    ['invalid calendar date', value => { value.meta.dateUtc = '2099-02-29'; value.state.common.dateUtc = '2099-02-29'; }],
    ['object in known common scalar field', value => { value.state.common.oxygen = { original: 'FICTIONAL 1600 PSI' }; }],
    ['array in known page text field', value => { value.state.pages[0]['comm-note-1'] = ['FICTIONAL OPAQUE ORIGINAL', { original: true }]; }],
  ];
  for (const [label, mutate] of exceptional) await test(`exceptional import: ${label} is rejected or keeps its original source through load/save`, async () => {
    const r = record('fictional-exceptional', 'FICTIONAL EXCEPTIONAL RECORD'); mutate(r);
    const e = await environment({ draft: state({ flightNo: '' }) });
    try {
      const before = await snapshot(e.page); await openArchive(e.page); await importFile(e.page, { version: 1, records: [r] }); const imported = await archive(e.page);
      if (!imported.length) { assert.deepEqual(await snapshot(e.page), before); assert.deepEqual(e.errors, []); return { disposition: 'rejected with zero storage changes' }; }
      const originalSignature = JSON.stringify(r.state); assert.ok(imported.some(value => JSON.stringify(value.state) === originalSignature));
      await e.page.locator('[data-record-id="fictional-exceptional"]').click(); await settle(e.page);
      const domAfterLoad = await e.page.evaluate(() => ({ dateUtc: document.querySelector('#dateUtc').value, oxygen: document.querySelector('#oxygen').value, note: document.querySelectorAll('.comm-note')[1].value })); await saveRecord(e.page);
      const after = await archive(e.page);
      if (!after.some(value => JSON.stringify(value.state) === originalSignature)) {
        const error = new Error('Accepted unrepresentable source was overwritten by DOM coercion; reject before import/load, or preserve the original record before normalizing it.');
        error.evidence = { original: r, afterImport: imported, domAfterLoad, afterSave: after, messages: await e.page.evaluate(() => JSON.parse(localStorage.getItem('flight-log-smoke-alerts') || '[]')) }; throw error;
      }
      assert.deepEqual(e.errors, []); return { disposition: 'accepted and original exceptional source preserved' };
    } finally { await e.close(); }
  });

  await test('structurally malformed imports cause zero writes and visible failure', async () => {
    const original = record('fictional-original', 'FICTIONAL SAFE ORIGINAL'), e = await environment({ archive: [original] });
    try {
      await openArchive(e.page); const before = await snapshot(e.page);
      const good = record('fictional-good-in-bad-batch', 'FICTIONAL MUST NOT PARTIALLY IMPORT');
      for (const malformed of [{ version: 1, records: [good, { meta: [], state: state() }] }, { version: 1, records: [good, { meta: {}, state: { common: [], pages: [{}] } }] }, { version: 1, records: [good, { meta: {}, state: { common: {}, pages: [null] } }] }, { version: 900, records: [good] }]) {
        await importFile(e.page, malformed); assert.deepEqual(await snapshot(e.page), before);
      }
      const messages = await e.page.evaluate(() => JSON.parse(localStorage.getItem('flight-log-smoke-alerts') || '[]')); assert.equal(messages.filter(message => message.startsWith('导入失败')).length, 4); assert.deepEqual(e.errors, []);
      return { rejectedBatches: 4, partialWrites: 0 };
    } finally { await e.close(); }
  });

  await test('concurrent imports preserve a conflicting record and remain idempotent', async () => {
    const original = record('fictional-shared-id', 'FICTIONAL ORIGINAL'), changed = copy(original); changed.state.pages[0]['comm-note-1'] = 'FICTIONAL CONFLICT'; changed.unknownEnvelope = { source: 'FICTIONAL OTHER COPY' };
    const e = await environment({ archive: [original] });
    try {
      await openArchive(e.page); await e.page.evaluate(async payload => Promise.all([importBackupText(payload), importBackupText(payload), importBackupText(payload)]), JSON.stringify({ version: 1, records: [changed] })); await settle(e.page);
      const after = await archive(e.page); assert.equal(after.length, 2); assert.ok(after.some(value => JSON.stringify(value) === JSON.stringify(original))); assert.ok(after.some(value => value.state.pages[0]['comm-note-1'] === 'FICTIONAL CONFLICT'));
      await e.page.reload(); await e.page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); assert.deepEqual(await archive(e.page), after); assert.deepEqual(e.errors, []);
      return { simultaneousImports: 3, resultingRecords: 2, restartStable: true };
    } finally { await e.close(); }
  });

  await test('cancelled pickers, cancelled delete, closed panel and background return preserve the correct records', async () => {
    const a = record('fictional-delete-a', 'FICTIONAL DELETE A'), b = record('fictional-keep-b', 'FICTIONAL KEEP B'), c = record('fictional-import-c', 'FICTIONAL IMPORT C');
    const e = await environment({ draft: state({}, { 'comm-note-2': 'FICTIONAL LIVE DRAFT' }), archive: [a, b], pending: [a] });
    try {
      await mockBackup(e.page); await openArchive(e.page); const before = await snapshot(e.page);
      await e.page.locator('#importNativeBackup').click(); await e.page.waitForFunction(() => fixtureBackup.pending?.method === 'import'); await finishBackup(e.page, { status: 'cancelled' }); assert.deepEqual(await snapshot(e.page), before);
      await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureBackup.pending?.method === 'export');
      const prepared = await e.page.evaluate(() => JSON.parse(fixtureBackup.calls.at(-1).request.data)); assert.equal(prepared.liveDraftSnapshot.state.pages[0]['comm-note-2'], 'FICTIONAL LIVE DRAFT');
      await visibility(e.page, true); await finishBackup(e.page, { status: 'cancelled' }); await visibility(e.page, false); assert.deepEqual(await snapshot(e.page), before);
      await e.page.evaluate(() => { window.confirm = () => false; }); await e.page.locator('[data-delete-record="fictional-delete-a"]').click(); await settle(e.page); assert.deepEqual(await snapshot(e.page), before);
      await e.page.evaluate(() => { window.confirm = () => true; }); await e.page.locator('[data-delete-record="fictional-delete-a"]').click(); await settle(e.page); assert.deepEqual((await archive(e.page)).map(value => value.id), ['fictional-keep-b']);
      await e.page.locator('#importNativeBackup').click(); await e.page.waitForFunction(() => fixtureBackup.pending?.method === 'import'); await e.page.locator('#closeArchive').click(); await visibility(e.page, true);
      await finishBackup(e.page, { status: 'selected', data: JSON.stringify({ version: 1, records: [b, c] }) }); await visibility(e.page, false);
      assert.equal(await e.page.locator('#archivePanel').isHidden(), true); assert.equal(await e.page.locator('.comm-note').nth(2).inputValue(), 'FICTIONAL LIVE DRAFT');
      assert.deepEqual((await archive(e.page)).map(value => value.id).sort(), ['fictional-import-c', 'fictional-keep-b']);
      await e.page.reload(); await e.page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); assert.deepEqual((await archive(e.page)).map(value => value.id).sort(), ['fictional-import-c', 'fictional-keep-b']); assert.equal(await e.page.locator('.comm-note').nth(2).inputValue(), 'FICTIONAL LIVE DRAFT'); assert.deepEqual(e.errors, []);
      return { nativePicker: 'mocked; one operation at a time', visibilityEvents: 'synthetic; not OS suspension', cancelledOperations: ['import', 'export', 'delete'], deletedPendingRecordDidNotReappear: true };
    } finally { await e.close(); }
  });
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve)); await mkdir(out, { recursive: true });
  const sourceAfter = Object.fromEntries(await Promise.all(resourceNames.map(async name => [name, sha256(await readFile(path.join(root, name)))])));
  const sourceStable = JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter);
  const summary = { passed: results.filter(value => value.passed).length, total: results.length, sourceStable, fictionalDataOnly: true, nativeStorage: 'not exercised; real IndexedDB', nativePicker: 'mocked', visibility: 'synthetic events, not OS suspension', sourceRoot: root, sourceBefore, sourceAfter, scriptSha256, results };
  await writeFile(path.join(out, 'results.json'), JSON.stringify(summary, null, 2) + '\n'); console.log(JSON.stringify({ passed: summary.passed, total: summary.total, sourceStable, output: path.join(out, 'results.json') }, null, 2));
  if (!sourceStable || results.some(value => !value.passed)) process.exitCode = 1;
}
