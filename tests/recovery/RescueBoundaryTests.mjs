// Real hidden Chromium + IndexedDB, with fictional data in fresh contexts.
// Native mocks verify only the JS bridge contract, not UIKit/SQLite/raw-file
// streaming. Visibility is a synthetic event, not an OS suspension test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(process.env.FLIGHT_TEST_SOURCE_DIR || path.join(project, 'restored_webarchive'));
const out = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || path.join(project, 'build/recovery/rescue-boundaries'));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const names = ['app.js', 'storage.js', 'handwriting.js', 'index.html', 'styles.css', 'sw.js'];
const resources = new Map(await Promise.all(names.map(async name => [name, await readFile(path.join(root, name))])));
const sourceBefore = Object.fromEntries([...resources].map(([name, data]) => [name, sha256(data)]));
const scriptSha256 = sha256(await readFile(fileURLToPath(import.meta.url)));
const K = { draft: 'flight-log-pwa-v1', archive: 'flight-log-record-archive-v1', pending: 'flight-log-pending-records-v1', licenses: 'flight-log-custom-license-v1', sync: 'flight-log-custom-license-last-sync', theme: 'flight-log-theme', checkpoint: 'flight-log-upgrade-backup-v1.1' };
const copy = value => JSON.parse(JSON.stringify(value));
const makeState = note => ({ common: { dateUtc: '2099-11-05', flightNo: '9999' }, pages: [{ 'comm-note-1': note }], currentPage: 0 });
const makeRecord = (id, note) => ({ id, meta: { dateUtc: '2099-11-05', flightNo: 'CA9999', savedAt: '2099-11-05T00:00:00Z' }, state: makeState(note) });
function values(note, archive = []) {
  const result = { [K.draft]: JSON.stringify(makeState(note)), [K.archive]: JSON.stringify(archive), [K.pending]: '[]', [K.licenses]: '{}', [K.sync]: null, [K.theme]: 'light' };
  result[K.checkpoint] = JSON.stringify({ version: 1, createdAt: '2099-11-05T00:00:00Z', storage: { ...result } }); return result;
}
const webkit = values('FICTIONAL OLD WEBKIT DRAFT', [makeRecord('fictional-old-webkit', 'FICTIONAL OLD WEBKIT ARCHIVE')]);
const databaseLegacy = values('FICTIONAL OLDER DATABASE LEGACY', [makeRecord('fictional-db-legacy', 'FICTIONAL OLDER DB ARCHIVE')]);
function brokenCurrent() { const v = values('FICTIONAL LATEST CURRENT DRAFT'); v[K.archive] = '{"fictional-latest-current-corrupt":'; return v; }

const server = createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/fixture') { res.setHeader('Content-Type', 'text/html'); return res.end('<!doctype html><title>Fictional isolated fixture</title>'); }
  const name = pathname === '/' ? 'index.html' : pathname.slice(1), data = resources.get(name);
  if (!data) return res.writeHead(404).end();
  res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' })[path.extname(name)] || 'application/octet-stream'); res.end(data);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
let browser; const results = [];

// This dump is independent of production recovery encoding. It reads every
// store through a real readonly transaction and serializes structured values
// so before/after equality includes Blob and typed-array bytes.
async function databaseDump(page) {
  return page.evaluate(async () => {
    const encode = async (value, seen = new Map()) => {
      if (value === null) return ['null'];
      if (typeof value !== 'object') return [typeof value, typeof value === 'bigint' ? String(value) : typeof value === 'number' && !Number.isFinite(value) ? String(value) : Object.is(value, -0) ? '-0' : value];
      if (seen.has(value)) return ['reference', seen.get(value)]; const id = seen.size; seen.set(value, id);
      if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        const bytes = value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        return [value.constructor.name, id, [...bytes], ...(value instanceof Blob ? [value.type] : []), ...(value instanceof File ? [value.name, value.lastModified] : []), ...(ArrayBuffer.isView(value) ? [value.byteOffset, value.byteLength, value.length ?? null, await encode(value.buffer, seen)] : [])];
      }
      if (value instanceof Date) return ['Date', id, value.getTime()];
      if (value instanceof Map) { const entries = []; for (const [k, v] of value) entries.push([await encode(k, seen), await encode(v, seen)]); return ['Map', id, entries]; }
      if (value instanceof Set) { const entries = []; for (const v of value) entries.push(await encode(v, seen)); return ['Set', id, entries]; }
      if (Array.isArray(value)) { const properties = []; for (const name of Object.keys(value)) properties.push([name, await encode(value[name], seen)]); return ['Array', id, value.length, properties]; }
      const entries = []; for (const [k, v] of Object.entries(value)) entries.push([k, await encode(v, seen)]); return ['Object', id, entries];
    };
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open('flight-recorder-store-v2'); r.onupgradeneeded = () => r.transaction.abort(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    try {
      const names = [...db.objectStoreNames], stores = [];
      await new Promise((resolve, reject) => { const tx = db.transaction(names, 'readonly'); for (const name of names) { const objectStore = tx.objectStore(name), store = { name, keyPath: objectStore.keyPath, autoIncrement: objectStore.autoIncrement, rows: [] }; stores.push(store); const r = objectStore.openCursor(); r.onsuccess = () => { const cursor = r.result; if (cursor) { store.rows.push([cursor.key, cursor.value]); cursor.continue(); } }; } tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || new Error('fixture-dump-aborted')); });
      const output = []; for (const store of stores) { const rows = []; for (const [key, value] of store.rows) rows.push([await encode(key), await encode(value)]); output.push({ ...store, rows }); } return { version: db.version, stores: output };
    } finally { db.close(); }
  });
}

async function seedDatabase(page, options) {
  await page.evaluate(async ({ current, legacy, version, missing, structured, extraValues, extraLegacy, extraStore, orphan }) => {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open('flight-recorder-store-v2', version); r.onupgradeneeded = () => { for (const name of ['meta', 'values', 'legacy', 'commits', ...(structured || extraStore ? ['fictional-future-store'] : [])]) r.result.createObjectStore(name); }; r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([...db.objectStoreNames], 'readwrite'), meta = tx.objectStore('meta');
        if (orphan) {
          if (orphan === 'meta') meta.put('FICTIONAL ORPHAN META', 'fictional-orphan-meta');
          else tx.objectStore('commits').put({ hash: 'FICTIONAL ORPHAN RECEIPT', revision: 17 }, 'fictional-orphan-token');
          tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || new Error('fixture-orphan-seed-aborted')); return;
        }
        meta.put(2, 'active'); meta.put(17, 'revision'); meta.put('FICTIONAL ORIGINAL META', 'fictional-extra-meta');
        for (const [key, value] of Object.entries(current)) if (!missing.includes(key)) tx.objectStore('values').put(value, key);
        for (const [key, value] of Object.entries(legacy)) tx.objectStore('legacy').put(value, key);
        tx.objectStore('commits').put({ hash: 'FICTIONAL ORIGINAL RECEIPT', revision: 17 }, 'fictional-original-token');
        for (const [key, value] of Object.entries(extraValues || {})) tx.objectStore('values').put(value, key);
        for (const [key, value] of Object.entries(extraLegacy || {})) tx.objectStore('legacy').put(value, key);
        if (extraStore) tx.objectStore('fictional-future-store').put('FICTIONAL FUTURE STORE VALUE', 'fictional-future-key');
        if (structured) {
          const bytes = new Uint8Array([0, 255, 65, 66, 0, 128]), blob = new Blob([bytes], { type: 'application/x-fictional' });
          tx.objectStore('values').put(blob, 'flight-log-theme');
          const object = { label: 'FICTIONAL STRUCTURED ORIGINAL', blob, typed: new Uint16Array([1, 65535]), arrayBuffer: bytes.buffer, date: new Date('2096-02-29T23:59:59Z'), bigint: 1234567890123456789n, map: new Map([['fictional-key', 'fictional-value']]), set: new Set(['FICTIONAL']), negativeZero: -0, nan: NaN, undefinedValue: undefined }; object.self = object;
          tx.objectStore('values').put(object, 'fictional-unknown-key'); tx.objectStore('values').put(undefined, 'fictional-existing-undefined'); tx.objectStore('values').put('FICTIONAL\u0000RAW STRING', 'fictional-nul-key');
          tx.objectStore('values').put(blob, 'fictional-unknown-blob');
          tx.objectStore('values').put(new File([bytes], 'fictional-original-record.dat', { type: 'application/x-fictional-file', lastModified: Date.parse('2099-11-05T00:00:00Z') }), 'fictional-file-metadata');
          const sharedBuffer = new ArrayBuffer(12); new Uint8Array(sharedBuffer).set([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
          const first = new Uint8Array(sharedBuffer, 2, 4), second = new Uint16Array(sharedBuffer, 4, 3), dataView = new DataView(sharedBuffer, 1, 5);
          tx.objectStore('values').put({ first, second, dataView, sharedBuffer, aliasOfFirst: first }, 'fictional-shared-views');
          const sparse = new Array(5), sharedEntry = { marker: 'FICTIONAL SPARSE ENTRY' }; sparse[1] = undefined; sparse[3] = sharedEntry; sparse.fictionalAlias = sharedEntry; sparse['01'] = 'FICTIONAL LEADING ZERO KEY'; sparse['-1'] = 'FICTIONAL NEGATIVE KEY'; sparse['4294967295'] = 'FICTIONAL NON INDEX UINT32 KEY';
          tx.objectStore('values').put(sparse, 'fictional-sparse-array');
          tx.objectStore('fictional-future-store').put(blob, ['FICTIONAL COMPOUND KEY', 7]);
        }
        tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || new Error('fixture-seed-aborted'));
      });
    } finally { db.close(); }
  }, { current: options.current, legacy: options.legacy, version: options.version || 1, missing: options.missing || [], structured: Boolean(options.structured), extraValues: options.extraValues, extraLegacy: options.extraLegacy, extraStore: options.extraStore, orphan: options.orphan });
}

async function environment(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, acceptDownloads: true }), page = await context.newPage(), errors = [];
  page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message)); await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  await page.goto(origin + '/fixture'); await page.evaluate(raw => { for (const [key, value] of Object.entries(raw)) if (value !== null) localStorage.setItem(key, value); }, options.webkit || webkit);
  if (!options.native) await seedDatabase(page, { current: options.current || brokenCurrent(), legacy: options.legacy || databaseLegacy, version: options.version, missing: options.missing, structured: options.structured, extraValues: options.extraValues, extraLegacy: options.extraLegacy, extraStore: options.extraStore, orphan: options.orphan });
  const before = options.native ? null : await databaseDump(page);
  if (options.readonlyFailure) await page.addInitScript(() => { const original = IDBDatabase.prototype.transaction; window.fixtureBlockReadonly = true; IDBDatabase.prototype.transaction = function (names, mode, ...rest) { if (window.fixtureBlockReadonly && mode === 'readonly') throw new Error('FICTIONAL_READONLY_CAPTURE_FAILURE'); return original.call(this, names, mode, ...rest); }; });
  if (options.native) await page.addInitScript(({ captures, missingRecovery, openValidationFailure, deferFirstRefresh }) => {
    const host = window.fixtureNative = { openCalls: [], recoverCalls: [], exportCalls: [], normalExportCalls: 0, commitCalls: 0, statusCalls: 0, refreshIndex: 0, pendingRecovery: null, pendingExport: null };
    const resolveCapture = response => { if (response?.fixtureError) throw Object.assign(new Error('FICTIONAL CAPTURE FAILURE'), { code: response.fixtureError }); return structuredClone(response); };
    const plugin = {
      openStore: async request => { host.openCalls.push(structuredClone(request)); if (openValidationFailure) return { schema: 2, revision: 17, values: { ...captures[0].currentValues, 'flight-log-record-archive-v1': 'FICTIONAL INVALID OPEN RESPONSE' }, legacy: {} }; throw Object.assign(new Error('FICTIONAL CURRENT SQLITE INVALID'), { code: 'STORE_INVALID_DATABASE' }); },
      commit: async () => { host.commitCalls++; throw new Error('FICTIONAL UNEXPECTED WRITE'); }, status: async () => { host.statusCalls++; throw new Error('FICTIONAL UNEXPECTED STATUS'); },
    };
    if (!missingRecovery) plugin.recoverStore = async request => {
      host.recoverCalls.push(structuredClone(request));
      if (!request.refresh) return resolveCapture(captures[0]);
      const response = captures[Math.min(++host.refreshIndex, captures.length - 1)];
      if (deferFirstRefresh && host.refreshIndex === 1) return new Promise((resolve, reject) => { host.pendingRecovery = { resolve: () => { host.pendingRecovery = null; try { resolve(resolveCapture(response)); } catch (error) { reject(error); } } }; });
      return resolveCapture(response);
    };
    window.Capacitor = { isNativePlatform: () => true, isPluginAvailable: name => ['FlightStorage', 'FlightBackup'].includes(name), Plugins: { FlightStorage: plugin, FlightBackup: {
      exportBackup: async () => { host.normalExportCalls++; throw new Error('FICTIONAL WRONG EXPORT METHOD'); },
      exportRescue: request => { host.exportCalls.push(structuredClone(request)); return new Promise((resolve, reject) => { host.pendingExport = { resolve, reject }; }); },
    } } };
  }, { captures: options.captures || [], missingRecovery: Boolean(options.missingRecovery), openValidationFailure: Boolean(options.openValidationFailure), deferFirstRefresh: Boolean(options.deferFirstRefresh) });
  await page.goto(origin + '/?local=1&smoke=1'); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
  if (options.healthy) { await page.evaluate(() => save()); await page.evaluate(() => flightStorage.flush()); }
  return { context, page, errors, before, async close() { await context.close(); } };
}
async function messages(page) { return page.evaluate(() => JSON.parse(localStorage.getItem('flight-log-smoke-alerts') || '[]')); }
async function openArchive(page) { await page.locator('#openArchive').click(); }
async function download(page) { await openArchive(page); const event = page.waitForEvent('download'); await page.locator('#exportLocalRecords').click(); const item = await event; const text = await readFile(await item.path(), 'utf8'); return { filename: item.suggestedFilename(), text, payload: JSON.parse(text) }; }
function row(evidence, storeName, key) { return evidence.stores.find(store => store.name === storeName)?.rows.find(row => row.key.type === 'string' && row.key.value === key); }
function entry(encodedObject, key) { return encodedObject.entries.find(([name]) => name === key)?.[1]; }
async function assertDatabaseUnchanged(e) { if (await e.page.evaluate(() => Boolean(window.fixtureBlockReadonly))) await e.page.evaluate(() => { fixtureBlockReadonly = false; }); assert.deepEqual(await databaseDump(e.page), e.before); }
async function visibility(page, hidden) { await page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden); }
async function nativeOutcome(page, result, errorCode) { await page.evaluate(({ result, errorCode }) => { const pending = fixtureNative.pendingExport; fixtureNative.pendingExport = null; if (errorCode) pending.reject(Object.assign(new Error(errorCode), { code: errorCode })); else pending.resolve(result); }, { result, errorCode }); await page.waitForFunction(() => !document.querySelector('#exportLocalRecords').disabled); }
async function test(name, action) { try { const details = await action(); results.push({ name, passed: true, ...details }); console.log('PASS ' + name); } catch (error) { results.push({ name, passed: false, error: error.stack, ...(error.evidence ? { evidence: error.evidence } : {}) }); console.error('FAIL ' + name + ': ' + error.message); } }

function nativeCapture(index, ids, current = brokenCurrent()) {
  return { id: ids[index], captureID: ids[index], captureIDs: ids.slice(0, index + 1), status: 'partial', createdAt: `2099-11-05T00:00:0${index}Z`, manifest: { name: 'manifest.json', state: 'written' }, sourceStability: { status: 'stable', method: 'before-captured-after-sha256', atomicSnapshotGuaranteed: false }, sourceFiles: [{ name: 'store-v2.sqlite3', role: 'database', captured: true, sha256: 'a'.repeat(64), bytes: 1234 }], tables: [{ name: 'kv', status: 'read', rowCount: 7 }], quickCheck: { status: 'read', values: ['ok'] }, userVersion: '2', currentProjection: { keys: Object.keys(current), ambiguousKeys: [], missingOrUnprojectableKeys: [], authoritative: false }, legacyProjection: { keys: Object.keys(databaseLegacy), ambiguousKeys: [], missingOrUnprojectableKeys: [], authoritative: false }, missingExpectedTables: [], issues: [{ code: 'FICTIONAL_INVALID_JSON' }], automaticRestoreVerified: false, completeness: 'notGuaranteed', currentValues: current, legacyValues: databaseLegacy };
}

try {
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  await test('browser rescue exports current bad JSON separately from older database and WebKit sources without writes', async () => {
    const current = brokenCurrent(), e = await environment({ current });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); assert.match(await e.page.locator('#storageStatusText').textContent(), /只读/); assert.equal(await e.page.locator('#exportLocalRecords').textContent(), '导出救援文件');
      const { filename, payload } = await download(e.page); assert.match(filename, /^flight-log-rescue-.*\.json$/); assert.equal(payload.version, 3); assert.equal(payload.kind, 'flight-log-rescue'); assert.equal(payload.automaticRestoreVerified, false); assert.equal(payload.completeness, 'not-guaranteed'); assert.equal(Object.hasOwn(payload, 'records'), false);
      assert.equal(payload.sources.currentProjection.storage[K.archive], current[K.archive]); assert.equal(payload.sources.currentProjection.storage[K.draft], current[K.draft]); assert.equal(payload.sources.webKitLegacy.values[K.draft], webkit[K.draft]); assert.equal(payload.sources.recoveryEvidence.legacyValues[K.draft], databaseLegacy[K.draft]);
      assert.equal(row(payload.sources.recoveryEvidence, 'values', K.archive).value.value, current[K.archive]); assert.equal(payload.sources.liveDraft.state.pages[0]['comm-note-1'], 'FICTIONAL LATEST CURRENT DRAFT');
      await e.page.locator('#closeArchive').click(); await e.page.locator('.comm-note').nth(1).fill('FICTIONAL UNSAVED READONLY RAM'); await e.page.locator('#saveRecord').click(); await e.page.waitForFunction(() => !explicitSaveBusy); await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []);
      return { native: false, sourceSeparation: true, rawBadJSONRetained: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('browser capture distinguishes missing/null/undefined and preserves unknown stores, cycles, Blob and typed bytes', async () => {
    const current = brokenCurrent(); current[K.licenses] = null; const e = await environment({ current, missing: [K.pending], structured: true });
    try {
      const { payload } = await download(e.page), evidence = payload.sources.recoveryEvidence, projection = payload.sources.currentProjection.storage;
      assert.equal(evidence.status, 'captured'); assert.equal(evidence.physicalFilesAvailable, false); assert.equal(evidence.automaticRestoreVerified, false); assert.equal(Object.hasOwn(projection, K.pending), false); assert.equal(Object.hasOwn(projection, K.theme), false); assert.equal(Object.hasOwn(projection, K.licenses), true); assert.equal(projection[K.licenses], null);
      assert.equal(row(evidence, 'values', K.pending), undefined); assert.equal(row(evidence, 'values', K.licenses).value.type, 'null'); assert.equal(row(evidence, 'values', 'fictional-existing-undefined').value.type, 'undefined');
      const blob = row(evidence, 'values', K.theme).value; assert.equal(blob.type, 'Blob'); assert.equal(blob.base64, Buffer.from([0, 255, 65, 66, 0, 128]).toString('base64')); assert.equal(blob.bytes, 6); assert.equal(blob.mimeType, 'application/x-fictional');
      const structured = row(evidence, 'values', 'fictional-unknown-key').value; assert.equal(entry(structured, 'blob').base64, blob.base64); assert.equal(entry(structured, 'typed').type, 'Uint16Array'); assert.equal(entry(structured, 'bigint').value, '1234567890123456789'); assert.equal(entry(structured, 'self').type, 'reference'); assert.equal(entry(structured, 'self').id, structured.id); assert.equal(entry(structured, 'negativeZero').negativeZero, true); assert.equal(entry(structured, 'nan').value, 'NaN'); assert.equal(entry(structured, 'map').type, 'map'); assert.equal(entry(structured, 'set').type, 'set');
      assert.equal(row(evidence, 'values', 'fictional-nul-key').value.value, 'FICTIONAL\u0000RAW STRING'); assert.equal(evidence.stores.find(store => store.name === 'fictional-future-store').rows[0].value.base64, blob.base64);
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { missingKeyRemainsAbsent: true, explicitNullPreserved: true, structuredValuesRetained: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('real browser File retains name, lastModified, MIME type and exact bytes in downloaded rescue', async () => {
    const e = await environment({ structured: true });
    try {
      assert.equal(await e.page.evaluate(() => typeof File), 'function'); const { payload } = await download(e.page), file = row(payload.sources.recoveryEvidence, 'values', 'fictional-file-metadata').value;
      assert.equal(file.type, 'File'); assert.equal(file.name, 'fictional-original-record.dat'); assert.equal(file.lastModified, Date.parse('2099-11-05T00:00:00Z')); assert.equal(file.mimeType, 'application/x-fictional-file'); assert.equal(file.bytes, 6); assert.equal(file.base64, Buffer.from([0, 255, 65, 66, 0, 128]).toString('base64'));
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { realGlobalFile: true, name: file.name, lastModified: file.lastModified, MIMEType: file.mimeType, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('shared typed views retain offsets, backing-buffer aliases and sparse-array holes and non-index properties', async () => {
    const e = await environment({ structured: true });
    try {
      const { payload } = await download(e.page), evidence = payload.sources.recoveryEvidence, shared = row(evidence, 'values', 'fictional-shared-views').value;
      const first = entry(shared, 'first'), second = entry(shared, 'second'), dataView = entry(shared, 'dataView'), buffer = first.buffer;
      assert.equal(first.type, 'Uint8Array'); assert.equal(first.byteOffset, 2); assert.equal(first.byteLength, 4); assert.equal(first.length, 4); assert.equal(first.base64, Buffer.from([12, 13, 14, 15]).toString('base64'));
      assert.equal(buffer.type, 'ArrayBuffer'); assert.equal(buffer.bytes, 12); assert.equal(buffer.base64, Buffer.from([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]).toString('base64'));
      assert.equal(second.type, 'Uint16Array'); assert.equal(second.byteOffset, 4); assert.equal(second.byteLength, 6); assert.equal(second.length, 3); assert.deepEqual(second.buffer, { type: 'reference', id: buffer.id });
      assert.equal(dataView.type, 'DataView'); assert.equal(dataView.byteOffset, 1); assert.equal(dataView.byteLength, 5); assert.equal(Object.hasOwn(dataView, 'length'), false); assert.deepEqual(dataView.buffer, { type: 'reference', id: buffer.id }); assert.deepEqual(entry(shared, 'sharedBuffer'), { type: 'reference', id: buffer.id }); assert.deepEqual(entry(shared, 'aliasOfFirst'), { type: 'reference', id: first.id });
      const sparse = row(evidence, 'values', 'fictional-sparse-array').value; assert.equal(sparse.type, 'array'); assert.equal(sparse.entries.length, 5); assert.deepEqual([sparse.entries[0].type, sparse.entries[1].type, sparse.entries[2].type, sparse.entries[3].type, sparse.entries[4].type], ['hole', 'undefined', 'hole', 'object', 'hole']);
      const property = name => sparse.properties.find(([key]) => key === name)?.[1]; assert.deepEqual(property('fictionalAlias'), { type: 'reference', id: sparse.entries[3].id }); assert.equal(property('01').value, 'FICTIONAL LEADING ZERO KEY'); assert.equal(property('-1').value, 'FICTIONAL NEGATIVE KEY'); assert.equal(property('4294967295').value, 'FICTIONAL NON INDEX UINT32 KEY');
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { sharedBackingBufferPreserved: true, typedViewIdentityPreserved: true, sparseArrayHolesDistinctFromUndefined: true, nonIndexPropertiesRetained: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  for (const table of ['values', 'legacy']) await test(`healthy browser JSON plus an unknown ${table} key enters read-only rescue and retains the extra row`, async () => {
    const healthy = values('FICTIONAL HEALTHY CURRENT BEFORE UNKNOWN KEY'), extra = { 'fictional-future-key': 'FICTIONAL UNKNOWN ROW MUST SURVIVE' };
    const e = await environment({ current: healthy, legacy: databaseLegacy, ...(table === 'values' ? { extraValues: extra } : { extraLegacy: extra }) });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); const { payload } = await download(e.page), evidence = payload.sources.recoveryEvidence;
      assert.equal(payload.version, 3); assert.equal(payload.kind, 'flight-log-rescue'); assert.equal(evidence.status, 'captured'); assert.equal(payload.sources.currentProjection.storage[K.draft], healthy[K.draft]); assert.equal(row(evidence, table, 'fictional-future-key').value.value, extra['fictional-future-key']);
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { knownJSONValid: true, unknownRowTable: table, readOnlyRescue: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('healthy browser JSON plus a future object store enters rescue and retains its schema and rows', async () => {
    const healthy = values('FICTIONAL HEALTHY CURRENT BEFORE UNKNOWN STORE'), e = await environment({ current: healthy, extraStore: true });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); const { payload } = await download(e.page), store = payload.sources.recoveryEvidence.stores.find(store => store.name === 'fictional-future-store');
      assert.equal(payload.version, 3); assert.equal(store.keyPath, null); assert.equal(store.autoIncrement, false); assert.equal(store.rows.length, 1); assert.equal(store.rows[0].key.value, 'fictional-future-key'); assert.equal(store.rows[0].value.value, 'FICTIONAL FUTURE STORE VALUE');
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { knownJSONValid: true, unknownStoreRetained: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  for (const orphan of ['meta', 'commits']) await test(`inactive browser database with orphan ${orphan} is not overwritten by a new WebKit migration`, async () => {
    const e = await environment({ orphan });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); assert.deepEqual(await e.page.evaluate(() => flightStorage.persistedSnapshot()), {});
      const { payload } = await download(e.page), evidence = payload.sources.recoveryEvidence; assert.equal(payload.version, 3); assert.deepEqual(evidence.currentValues, {}); assert.deepEqual(evidence.legacyValues, {}); assert.equal(evidence.stores.find(store => store.name === 'values').rows.length, 0); assert.equal(evidence.stores.find(store => store.name === 'legacy').rows.length, 0); assert.equal(evidence.stores.find(store => store.name === orphan).rows.length, 1);
      if (orphan === 'meta') assert.equal(row(evidence, 'meta', 'fictional-orphan-meta').value.value, 'FICTIONAL ORPHAN META');
      else assert.equal(entry(row(evidence, 'commits', 'fictional-orphan-token').value, 'hash').value, 'FICTIONAL ORPHAN RECEIPT');
      assert.equal(row(evidence, 'meta', 'active'), undefined); assert.equal(row(evidence, 'meta', 'revision'), undefined); assert.equal(payload.sources.webKitLegacy.values[K.draft], webkit[K.draft]);
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { orphanTable: orphan, migrationBlocked: true, oldWebKitNotWrittenIntoIDB: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('future browser database version is captured read-only without downgrade or replacement', async () => {
    const e = await environment({ version: 2 });
    try { const { payload } = await download(e.page); assert.equal(payload.sources.recoveryEvidence.databaseVersion, 2); assert.equal(payload.sources.recoveryEvidence.status, 'captured'); assert.equal(payload.sources.currentProjection.storage[K.archive], brokenCurrent()[K.archive]); await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { databaseVersionRetained: 2, ready: false }; }
    finally { await e.close(); }
  });

  await test('readonly capture failure exports unavailable evidence and never substitutes old WebKit or mutates IDB', async () => {
    const e = await environment({ readonlyFailure: true });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); assert.deepEqual(await e.page.evaluate(() => flightStorage.persistedSnapshot()), {});
      const { payload } = await download(e.page); assert.deepEqual(payload.sources.currentProjection.storage, {}); assert.equal(payload.sources.recoveryEvidence.status, 'unavailable'); assert.ok(payload.sources.recoveryEvidence.issues.includes('FICTIONAL_READONLY_CAPTURE_FAILURE')); assert.equal(payload.sources.webKitLegacy.values[K.draft], webkit[K.draft]);
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { captureUnavailable: true, noLegacyReplacement: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('browser refresh captures newer disk evidence while preserving current live RAM and initial projection', async () => {
    const initial = brokenCurrent(), e = await environment({ current: initial });
    try {
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL LIVE UNSAVED BEFORE EXPORT');
      const newer = values('FICTIONAL DISK CHANGED AFTER STARTUP'); newer[K.archive] = 'FICTIONAL NEWER BAD JSON';
      await e.page.evaluate(async ({ K, newer }) => { const db = await new Promise((resolve, reject) => { const r = indexedDB.open('flight-recorder-store-v2'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); try { await new Promise((resolve, reject) => { const tx = db.transaction('values', 'readwrite'); tx.objectStore('values').put(newer[K.draft], K.draft); tx.objectStore('values').put(newer[K.archive], K.archive); tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); }); } finally { db.close(); } }, { K, newer });
      const afterExternalChange = await databaseDump(e.page), { payload } = await download(e.page);
      assert.equal(payload.sources.liveDraft.state.pages[0]['comm-note-1'], 'FICTIONAL LIVE UNSAVED BEFORE EXPORT'); assert.equal(payload.sources.currentProjection.storage[K.draft], initial[K.draft]); assert.equal(payload.sources.recoveryEvidence.currentValues[K.draft], newer[K.draft]); assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL LIVE UNSAVED BEFORE EXPORT'); assert.equal(await e.page.evaluate(K => flightStorage.getItem(K.draft), K), initial[K.draft]); assert.deepEqual(await databaseDump(e.page), afterExternalChange); assert.deepEqual(e.errors, []);
      return { newerEvidenceCaptured: true, liveRAMPreserved: true, initialProjectionPreserved: true, exportDidNotModifyExternallyChangedIDB: true };
    } finally { await e.close(); }
  });

  await test('failed browser refresh exports its latest failure and retains the first unknown Blob capture', async () => {
    const e = await environment({ structured: true });
    try {
      const initial = await e.page.evaluate(() => flightStorage.recoverySnapshot()), initialBlob = row(initial, 'values', 'fictional-unknown-blob').value;
      assert.equal(initial.status, 'captured'); assert.deepEqual(initial.previousCaptures, []); assert.equal(initialBlob.type, 'Blob');
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL RAM KEPT AFTER CAPTURE FAILURE');
      await e.page.evaluate(() => { const original = IDBDatabase.prototype.transaction; window.fixtureBlockReadonly = true; IDBDatabase.prototype.transaction = function (names, mode, ...rest) { if (window.fixtureBlockReadonly && mode === 'readonly') throw new Error('FICTIONAL_REFRESH_NOW_UNAVAILABLE'); return original.call(this, names, mode, ...rest); }; });
      const { payload } = await download(e.page), latest = payload.sources.recoveryEvidence;
      assert.equal(latest.status, 'unavailable'); assert.deepEqual(latest.stores, []); assert.ok(latest.issues.includes('FICTIONAL_REFRESH_NOW_UNAVAILABLE')); assert.equal(latest.previousCaptures.length, 1);
      assert.equal(latest.previousCaptures[0].status, 'captured'); assert.deepEqual(row(latest.previousCaptures[0], 'values', 'fictional-unknown-blob').value, initialBlob); assert.equal(payload.sources.liveDraft.state.pages[0]['comm-note-1'], 'FICTIONAL RAM KEPT AFTER CAPTURE FAILURE');
      await e.page.locator('#closeArchive').click(); const again = await download(e.page); assert.equal(again.payload.sources.recoveryEvidence.status, 'unavailable'); assert.equal(again.payload.sources.recoveryEvidence.previousCaptures.length, 1); assert.deepEqual(row(again.payload.sources.recoveryEvidence.previousCaptures[0], 'values', 'fictional-unknown-blob').value, initialBlob);
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { latestAttempt: 'unavailable', previousCaptures: 1, initialUnknownBlobRetainedInDownloadedV3: true, repeatedFailureNotDuplicated: true, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('successful browser refresh retains changed old unknown Blob bytes alongside the latest capture', async () => {
    const e = await environment({ structured: true });
    try {
      const initial = await e.page.evaluate(() => flightStorage.recoverySnapshot()), originalBlob = row(initial, 'values', 'fictional-unknown-blob').value, newBytes = [9, 8, 7, 0];
      await e.page.evaluate(async bytes => { const db = await new Promise((resolve, reject) => { const request = indexedDB.open('flight-recorder-store-v2'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); try { await new Promise((resolve, reject) => { const tx = db.transaction('values', 'readwrite'); tx.objectStore('values').put(new Blob([new Uint8Array(bytes)], { type: 'application/x-fictional-new' }), 'fictional-unknown-blob'); tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); }); } finally { db.close(); } }, newBytes);
      const afterExternalChange = await databaseDump(e.page), { payload } = await download(e.page), latest = payload.sources.recoveryEvidence;
      assert.equal(latest.status, 'captured'); assert.equal(latest.previousCaptures.length, 1); assert.equal(row(latest, 'values', 'fictional-unknown-blob').value.base64, Buffer.from(newBytes).toString('base64')); assert.deepEqual(row(latest.previousCaptures[0], 'values', 'fictional-unknown-blob').value, originalBlob);
      await e.page.locator('#closeArchive').click(); await e.page.waitForFunction(stamp => Date.now() > Date.parse(stamp), latest.capturedAt); const again = await download(e.page), repeated = again.payload.sources.recoveryEvidence;
      assert.notEqual(repeated.capturedAt, latest.capturedAt); assert.equal(repeated.previousCaptures.length, 1); assert.deepEqual(row(repeated.previousCaptures[0], 'values', 'fictional-unknown-blob').value, originalBlob); assert.equal(row(repeated, 'values', 'fictional-unknown-blob').value.base64, Buffer.from(newBytes).toString('base64'));
      assert.deepEqual(await databaseDump(e.page), afterExternalChange); assert.deepEqual(e.errors, []); return { latestUnknownBlobBase64: Buffer.from(newBytes).toString('base64'), previousUnknownBlobBase64: originalBlob.base64, previousCaptures: 1, repeatedCurrentCaptureNotDuplicated: true, exportDidNotModifyExternallyChangedIDB: true };
    } finally { await e.close(); }
  });

  await test('unchanged browser captures differing only in capturedAt do not grow previousCaptures', async () => {
    const e = await environment({ structured: true });
    try {
      const initial = await e.page.evaluate(() => flightStorage.recoverySnapshot()); assert.deepEqual(initial.previousCaptures, []);
      await e.page.waitForFunction(stamp => Date.now() > Date.parse(stamp), initial.capturedAt); const refreshed = await e.page.evaluate(() => flightStorage.refreshRecovery()); assert.notEqual(refreshed.capturedAt, initial.capturedAt); assert.deepEqual(refreshed.previousCaptures, []);
      const withoutTime = value => { const { capturedAt, previousCaptures, ...rest } = value; return rest; }; assert.deepEqual(withoutTime(refreshed), withoutTime(initial));
      await e.page.waitForFunction(stamp => Date.now() > Date.parse(stamp), refreshed.capturedAt); const { payload } = await download(e.page), latest = payload.sources.recoveryEvidence; assert.notEqual(latest.capturedAt, refreshed.capturedAt); assert.deepEqual(latest.previousCaptures, []); assert.deepEqual(withoutTime(latest), withoutTime(initial));
      await assertDatabaseUnchanged(e); assert.deepEqual(e.errors, []); return { sameContentCaptures: 3, differentCaptureTimes: true, previousCaptures: 0, originalIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('native recovery refresh forwards cumulative opaque IDs and metadata; frozen export and later RAM stay distinct', async () => {
    const ids = [1, 2, 3].map(value => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`), initial = nativeCapture(0, ids), refreshed = nativeCapture(1, ids, { ...brokenCurrent(), [K.draft]: JSON.stringify(makeState('FICTIONAL NEWER NATIVE CURRENT')) }), final = nativeCapture(2, ids);
    const e = await environment({ native: true, captures: [initial, refreshed, final], deferFirstRefresh: true });
    try {
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL NATIVE RAM AT CLICK'); await openArchive(e.page); await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureNative.pendingRecovery !== null);
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL NATIVE RAM AFTER CLICK'); await visibility(e.page, true); await e.page.evaluate(() => fixtureNative.pendingRecovery.resolve()); await e.page.waitForFunction(() => fixtureNative.exportCalls.length === 1);
      const firstRequest = await e.page.evaluate(() => fixtureNative.exportCalls[0]), payload = JSON.parse(firstRequest.data);
      assert.deepEqual(firstRequest.captureIDs, ids.slice(0, 2)); assert.equal(Object.hasOwn(firstRequest, 'token'), false); assert.match(firstRequest.filename, /^flight-log-rescue-.*\.json$/); assert.equal(payload.version, 3); assert.equal(payload.kind, 'flight-log-rescue'); assert.deepEqual(payload.sources.recoveryEvidence, { kind: 'native-sqlite-capture', ...refreshed });
      assert.equal(payload.sources.liveDraft.state.pages[0]['comm-note-1'], 'FICTIONAL NATIVE RAM AT CLICK'); assert.equal(payload.sources.currentProjection.storage[K.draft], initial.currentValues[K.draft]); assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL NATIVE RAM AFTER CLICK');
      await nativeOutcome(e.page, { status: 'cancelled' }); assert.match((await messages(e.page)).at(-1), /已取消导出/); await visibility(e.page, false);
      await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureNative.exportCalls.length === 2); const second = await e.page.evaluate(() => fixtureNative.exportCalls[1]); assert.deepEqual(second.captureIDs, ids); assert.equal(JSON.parse(second.data).sources.liveDraft.state.pages[0]['comm-note-1'], 'FICTIONAL NATIVE RAM AFTER CLICK');
      await nativeOutcome(e.page, { status: 'saved' }); assert.match((await messages(e.page)).at(-1), /完整性与自动恢复尚未验证/); assert.doesNotMatch((await messages(e.page)).at(-1), /条已落盘记录/);
      const trace = await e.page.evaluate(() => ({ recover: fixtureNative.recoverCalls, openCount: fixtureNative.openCalls.length, commits: fixtureNative.commitCalls, statuses: fixtureNative.statusCalls, normalExports: fixtureNative.normalExportCalls })); assert.deepEqual(trace.recover, [{ refresh: false }, { refresh: true }, { refresh: true }]); assert.equal(trace.openCount, 1); assert.equal(trace.commits, 0); assert.equal(trace.statuses, 0); assert.equal(trace.normalExports, 0); assert.deepEqual(e.errors, []);
      return { trace, cumulativeCaptureIDs: ids, nativeBridgeOnly: true, background: 'synthetic visibility event; not OS suspension', cancellationPreservedRAM: true };
    } finally { await e.close(); }
  });

  await test('native JS validation failure still uses recovery current values rather than open response or WebKit', async () => {
    const ids = ['00000000-0000-4000-8000-000000000011'], capture = nativeCapture(0, ids), e = await environment({ native: true, captures: [capture], openValidationFailure: true });
    try {
      assert.equal(await e.page.evaluate(() => flightStorage.state().ready), false); assert.equal(await e.page.evaluate(K => flightStorage.getItem(K.archive), K), capture.currentValues[K.archive]);
      await openArchive(e.page); await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureNative.exportCalls.length === 1); const request = await e.page.evaluate(() => fixtureNative.exportCalls[0]); assert.deepEqual(request.captureIDs, ids); assert.equal(JSON.parse(request.data).sources.currentProjection.storage[K.archive], capture.currentValues[K.archive]); await nativeOutcome(e.page, { status: 'cancelled' }); assert.deepEqual(e.errors, []); return { invalidOpenProjectionDiscarded: true, recoveryProjectionRetained: true };
    } finally { await e.close(); }
  });

  await test('native unavailable recovery still exports v3 with empty capture IDs and honest unavailable evidence', async () => {
    const e = await environment({ native: true, missingRecovery: true });
    try {
      assert.deepEqual(await e.page.evaluate(() => flightStorage.persistedSnapshot()), {}); await openArchive(e.page); await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureNative.exportCalls.length === 1);
      const request = await e.page.evaluate(() => fixtureNative.exportCalls[0]), payload = JSON.parse(request.data); assert.deepEqual(request.captureIDs, []); assert.equal(payload.version, 3); assert.equal(payload.sources.recoveryEvidence.status, 'unavailable'); assert.deepEqual(payload.sources.currentProjection.storage, {}); assert.equal(payload.sources.webKitLegacy.values[K.draft], webkit[K.draft]);
      await nativeOutcome(e.page, { status: 'saved' }); assert.match((await messages(e.page)).at(-1), /尚未验证/); assert.equal(await e.page.evaluate(() => fixtureNative.commitCalls), 0); assert.deepEqual(e.errors, []); return { unavailableCaptureIDs: [], oldWebKitKeptSeparate: true, noClaimOfCompleteRecovery: true };
    } finally { await e.close(); }
  });

  await test('native refresh failure retains prior capture handles and export failure never claims success', async () => {
    const ids = ['00000000-0000-4000-8000-000000000021'], capture = nativeCapture(0, ids), e = await environment({ native: true, captures: [capture, { fixtureError: 'FICTIONAL_REFRESH_FAILED' }] });
    try {
      await e.page.locator('.comm-note').nth(1).fill('FICTIONAL RAM DURING FAILED REFRESH'); await openArchive(e.page); await e.page.locator('#exportLocalRecords').click(); await e.page.waitForFunction(() => fixtureNative.exportCalls.length === 1);
      const request = await e.page.evaluate(() => fixtureNative.exportCalls[0]), payload = JSON.parse(request.data); assert.deepEqual(request.captureIDs, ids); assert.equal(payload.sources.recoveryEvidence.status, 'unavailable'); assert.ok(payload.sources.recoveryEvidence.issues.includes('FICTIONAL_REFRESH_FAILED'));
      await visibility(e.page, true); await nativeOutcome(e.page, null, 'BACKUP_NOT_FOREGROUND'); await visibility(e.page, false); assert.match((await messages(e.page)).at(-1), /导出失败/); assert.equal((await messages(e.page)).some(value => value.startsWith('救援文件已导出')), false); assert.equal(await e.page.locator('.comm-note').nth(1).inputValue(), 'FICTIONAL RAM DURING FAILED REFRESH'); assert.equal(await e.page.evaluate(() => fixtureNative.commitCalls), 0); assert.deepEqual(e.errors, []);
      return { priorIDsRetained: true, bridgeFailure: 'BACKUP_NOT_FOREGROUND injected, not an actual OS lifecycle test', successNotClaimed: true };
    } finally { await e.close(); }
  });

  await test('rescue v3 and rescue-kind files are explicitly rejected with zero IDB writes', async () => {
    const healthy = values('FICTIONAL HEALTHY DRAFT', [makeRecord('fictional-healthy-original', 'FICTIONAL HEALTHY ARCHIVE')]), e = await environment({ current: healthy, healthy: true, webkit: healthy });
    try {
      await openArchive(e.page); const before = await databaseDump(e.page);
      for (const payload of [{ version: 3, kind: 'flight-log-rescue', sources: { recoveryEvidence: { currentValues: brokenCurrent() } } }, { version: 3, records: [] }, { version: 2, kind: 'flight-log-rescue', records: [] }]) {
        await e.page.locator('#importLocalRecords').setInputFiles({ name: 'fictional-rescue-v3.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(payload)) }); await e.page.waitForFunction(() => document.querySelector('#importLocalRecords').value === ''); assert.deepEqual(await databaseDump(e.page), before);
      }
      const notices = await messages(e.page); assert.equal(notices.filter(value => /导入失败.*救援文件.*不能直接合并导入/.test(value)).length, 3); assert.equal(notices.some(value => /备份已合并/.test(value)), false); assert.deepEqual(e.errors, []); return { rejectedVariants: 3, actualIDBUnchanged: true, explicitRescueExplanation: true };
    } finally { await e.close(); }
  });

  await test('browser file above 64 MiB is rejected before File.text is called and without IDB writes', async () => {
    const healthy = values('FICTIONAL SIZE GUARD DRAFT'), e = await environment({ current: healthy, healthy: true, webkit: healthy });
    try {
      await openArchive(e.page); const before = await databaseDump(e.page);
      await e.page.evaluate(() => { const original = File.prototype.text; window.fixtureFileReadCalls = 0; File.prototype.text = function () { fixtureFileReadCalls++; return original.call(this); }; const file = new File([new Uint8Array(64 * 1024 * 1024 + 1)], 'fictional-too-large.json', { type: 'application/json' }), transfer = new DataTransfer(); transfer.items.add(file); const input = document.querySelector('#importLocalRecords'); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true })); });
      await e.page.waitForFunction(() => document.querySelector('#importLocalRecords').value === ''); assert.equal(await e.page.evaluate(() => fixtureFileReadCalls), 0); assert.match((await messages(e.page)).at(-1), /超过64 MiB/); assert.deepEqual(await databaseDump(e.page), before); assert.deepEqual(e.errors, []); return { fictionalFileBytes: 64 * 1024 * 1024 + 1, textReadCalls: 0, actualIDBUnchanged: true };
    } finally { await e.close(); }
  });

  await test('healthy browser still exports ordinary v2 and restores it in a fresh context', async () => {
    const r = makeRecord('fictional-v2-compatibility', 'FICTIONAL V2 ARCHIVE'); r.unknownEnvelope = { retained: true }; const healthy = values('FICTIONAL V2 LIVE DRAFT', [r]), e = await environment({ current: healthy, healthy: true, webkit: healthy }); let exported;
    try { const { payload, text, filename } = await download(e.page); exported = text; assert.equal(payload.version, 2); assert.equal(payload.kind, undefined); assert.match(filename, /^flight-log-local-records-/); assert.deepEqual(payload.records, [r]); assert.deepEqual(e.errors, []); }
    finally { await e.close(); }
    const empty = values(''), target = await environment({ current: empty, healthy: true, webkit: empty });
    try { await openArchive(target.page); await target.page.locator('#importLocalRecords').setInputFiles({ name: 'fictional-normal-v2.json', mimeType: 'application/json', buffer: Buffer.from(exported) }); await target.page.waitForFunction(() => document.querySelector('#importLocalRecords').value === ''); await target.page.evaluate(() => flightStorage.flush()); const restored = await target.page.evaluate(K => JSON.parse(flightStorage.getItem(K.archive)), K); assert.ok(restored.some(value => value.id === r.id && JSON.stringify(value.state) === JSON.stringify(r.state) && value.unknownEnvelope.retained)); assert.deepEqual(target.errors, []); return { actualBrowserDownload: true, normalVersion: 2, freshRestoreContext: true }; }
    finally { await target.close(); }
  });
} finally {
  await browser?.close(); await new Promise(resolve => server.close(resolve)); await mkdir(out, { recursive: true });
  const sourceAfter = Object.fromEntries(await Promise.all(names.map(async name => [name, sha256(await readFile(path.join(root, name)))]))), sourceStable = JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter);
  const provenance = { sourceRoot: root, sourceBefore, sourceAfter, sourceStable, scriptSha256 };
  const summary = { passed: results.filter(value => value.passed).length, total: results.length, ...provenance, fictionalDataOnly: true, browser: 'real hidden Chromium and IndexedDB', native: 'JS bridge mocks; no native SQLite, UIKit, exporter streaming, or device test', visibility: 'synthetic events, not OS suspension', results };
  await writeFile(path.join(out, 'sourcehash.json'), JSON.stringify(provenance, null, 2) + '\n'); await writeFile(path.join(out, 'results.json'), JSON.stringify(summary, null, 2) + '\n'); console.log(JSON.stringify({ passed: summary.passed, total: summary.total, sourceStable, output: path.join(out, 'results.json') }, null, 2)); if (!sourceStable || results.some(value => !value.passed)) process.exitCode = 1;
}
