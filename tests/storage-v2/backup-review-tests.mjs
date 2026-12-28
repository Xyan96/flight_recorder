import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// The production functions are evaluated verbatim. Only the storage transport,
// editing lock, and DOM presentation are replaced; all records are fictional.
const root = fileURLToPath(new URL('../../', import.meta.url));
const sourcePath = path.join(root, 'restored_webarchive/app.js');
const source = await readFile(sourcePath, 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const key = {
  draft: 'flight-log-pwa-v1', archive: 'flight-log-record-archive-v1',
  pending: 'flight-log-pending-records-v1', licenses: 'flight-log-custom-license-v1',
  licenseSync: 'flight-log-custom-license-last-sync', theme: 'flight-log-theme',
  checkpoint: 'flight-log-upgrade-backup-v1.1',
};

function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `Production function boundary missing: ${start}`);
  return source.slice(first, last);
}

const production = [
  section('const STORAGE_KEY =', 'let storage ='),
  source.match(/^const COMM_ROWS = .*;$/m)?.[0],
  source.match(/^const CHECK_ROWS = .*;$/m)?.[0],
  source.match(/^const COMMON_IDS = \[[\s\S]*?^\];/m)?.[0],
  source.match(/^const plainObject =.*;$/m)?.[0],
  section('function protectExistingData(', 'const LOCAL_RECORD_SOURCE'),
  section('function loadCustomLicenseArchive(', 'async function loadRemoteLicenseArchive('),
  section('function collectFields(', 'function applyFields('),
  section('function captureCurrentState(', 'async function withEditingBlocked('),
  section('function flightNoDisplay(', 'function markCurrentFlightSaved('),
  section('function flightSectorDisplay(', 'function localRecordArchive('),
  section('function localRecordArchive(', 'function pendingRecordsToSync('),
  section('function clearPendingStateForLocalMode(', 'function localRecordsForSearch('),
  section('function resolveLocalRecord(', 'async function listFlightRecords('),
  section('function writeLocalRecordArchive(', 'async function exportLocalRecords('),
  section('function parseBackupForImport(', 'async function importLocalRecords('),
  section('function saveLocalRecord(', 'async function syncPendingFlightRecords('),
  section('function isRecoveredRecord(', 'function renderArchiveResults('),
  section('async function deleteLocalFlightRecord(', 'async function loadFlightRecord('),
  section('async function loadFlightRecord(', 'function openArchivePanel('),
].join('\n');

function record(id, note, tag = note) {
  return {
    ...(id === undefined ? {} : { id }),
    meta: { dateUtc: '2099-11-05', flightNo: 'CA9999', savedAt: '2099-11-05T00:00:00Z', unknownMeta: { tag } },
    state: { common: { dateUtc: '2099-11-05', flightNo: '9999' }, pages: [{ 'comm-note-1': note, unknownPage: { tag } }], currentPage: 0, unknownState: { tag } },
    unknownEnvelope: { tag },
  };
}

function snapshot(archive = [], pending = []) {
  return { version: 1, storage: {
    [key.draft]: null, [key.archive]: JSON.stringify(archive), [key.pending]: JSON.stringify(pending),
    [key.licenses]: null, [key.licenseSync]: null, [key.theme]: 'light',
  } };
}

function environment(archive = [], pending = [], persistedValues) {
  const values = persistedValues ? copy(persistedValues) : {
    ...snapshot(archive, pending).storage,
    [key.checkpoint]: JSON.stringify(snapshot(archive, pending)),
  };
  const errors = [], notices = [];
  const transport = {
    getItem: name => values[name] ?? null,
    setItem: (name, value) => { values[name] = String(value); },
    flush: async () => {},
    atomic: async action => action(),
    report: error => { errors.push(String(error)); },
  };
  let tick = 0;
  class FictionalDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.UTC(2099, 10, 5, 12) + tick++])); }
  }
  const context = vm.createContext({
    Date: FictionalDate, URLSearchParams, TextEncoder,
    window: { location: { search: '?local=1', protocol: 'file:' }, confirm: () => true },
    harness: { transport, notices },
  });
  vm.runInContext(`
    let storage = harness.transport;
    let upgradeBackupReady = false, dataProtectionMessage = '', storedDataInvalid = false;
    let loadedLocalRecordSignature = null, lastSavedFlightKey = '', lastSavedContentSignature = null;
    let explicitSaveBusy = false, customLicenseArchive = {}, localRecordReferences = new Map();
    const savedLocalRecordSignatures = new WeakMap();
    let appState = { common: {}, pages: [{}], currentPage: 0 };
    const controls = new Map();
    function $(selector) { if (!controls.has(selector)) controls.set(selector, { hasAttribute: () => false }); return controls.get(selector); }
    function commonFields() { return []; }
    function pageFields() { return []; }
    function syncStateFromDom() {}
    function withEditingBlocked(action) { return action(); }
    function listFlightRecords() {}
    function searchFlightRecords() {}
    function renderState() {}
    function hideQuickPhraseDock() {}
    function updatePageControls() {}
    function notify(message) { harness.notices.push(message); }
    function todayUtc() { return '2099-11-05'; }
    function persistenceFailure(error) { storage.report(error); }
    ${production}
  `, context, { filename: sourcePath });
  return {
    values, errors, notices,
    run: code => vm.runInContext(code, context),
    json: code => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, context)),
    assign(name, value) { context[name] = copy(value); },
    archive: () => JSON.parse(values[key.archive]),
    restart: () => environment([], [], values),
  };
}

const tests = [];
async function test(name, action) {
  try {
    const details = await action();
    tests.push({ name, passed: true, ...details });
    console.log(`PASS ${name}`);
  } catch (error) {
    tests.push({ name, passed: false, error: error.stack });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

await test('pending merge preserves every existing duplicate ID and the original queue', () => {
  const originals = [record('duplicate', 'FIRST'), record('duplicate', 'SECOND')];
  const queued = record('queue', 'PENDING');
  const e = environment(originals, [queued]);
  const queueRaw = e.values[key.pending];
  e.run('clearPendingStateForLocalMode()');
  assert.equal(e.archive().length, 3);
  for (const original of originals) assert.ok(e.archive().some(item => JSON.stringify(item) === JSON.stringify(original)));
  assert.equal(e.values[key.pending], queueRaw);
  assert.deepEqual(e.errors, []);
  return { archiveEntries: 3, originalQueueUnchanged: true };
});

await test('pending records with equal state but different unknown payloads remain distinct', () => {
  const original = record('same', 'SAME STATE', 'ORIGINAL');
  const queued = copy(original);
  queued.meta.unknownMeta.tag = 'QUEUE';
  queued.unknownEnvelope.tag = 'QUEUE';
  const e = environment([original], [queued]);
  e.run('clearPendingStateForLocalMode()');
  assert.equal(e.archive().length, 2);
  assert.deepEqual(e.archive().map(item => item.unknownEnvelope.tag).sort(), ['ORIGINAL', 'QUEUE']);
  return { distinctEnvelopesPreserved: true };
});

await test('pending recovery suffix collisions survive repeated boot and restart', () => {
  const originals = [record('same', 'A'), record('same~recovered-0-1', 'B')];
  const e = environment(originals, [record('same', 'C')]);
  e.run('clearPendingStateForLocalMode()');
  assert.equal(e.archive().length, 3);
  assert.equal(new Set(e.archive().map(item => item.id)).size, 3);
  assert.deepEqual(e.archive().map(item => item.unknownEnvelope.tag).sort(), ['A', 'B', 'C']);
  const first = copy(e.archive());
  e.run('clearPendingStateForLocalMode()');
  assert.deepEqual(e.archive(), first);
  const restarted = e.restart();
  restarted.run('clearPendingStateForLocalMode(); clearPendingStateForLocalMode()');
  assert.deepEqual(restarted.archive(), first);
  return { archiveEntries: 3, restartIdempotent: true };
});

await test('equivalent pending recovery ignores only delivery flags', () => {
  const original = record('same', 'SAME');
  const queued = copy(original);
  original.meta.pending = false;
  queued.meta.pending = true;
  queued.meta.recoveredPending = true;
  const e = environment([original], [queued]);
  e.run('clearPendingStateForLocalMode()');
  assert.deepEqual(e.archive(), [original]);
  return { duplicateRecoveries: 0 };
});

await test('selected recovered record retains its envelope through manual and silent saves', async () => {
  const ordinary = record('ordinary', 'ORDINARY', 'ORDINARY');
  const recovered = record('ordinary~import-1', 'RECOVERED', 'RECOVERED');
  recovered.meta.recoveredDraft = true;
  const e = environment([ordinary, recovered]);
  await e.run("loadFlightRecord('ordinary~import-1', true)");
  await e.run("appState.pages[0]['comm-note-1'] = 'FIRST EDIT'; saveFlightRecord()");
  assert.deepEqual(e.errors, []);
  assert.equal(e.archive().length, 2);
  assert.ok(e.archive().some(item => JSON.stringify(item) === JSON.stringify(ordinary)));
  const first = e.archive().find(item => item.state.pages[0]['comm-note-1'] === 'FIRST EDIT');
  assert.deepEqual(first.unknownEnvelope, recovered.unknownEnvelope);
  assert.deepEqual(first.meta.unknownMeta, recovered.meta.unknownMeta);
  assert.equal(e.json('loadedLocalRecordSignature'), JSON.stringify(first));
  await e.run("appState.pages[0]['comm-note-1'] = 'SECOND EDIT'; saveFlightRecordSilently()");
  assert.equal(e.archive().length, 2);
  assert.ok(e.archive().some(item => JSON.stringify(item) === JSON.stringify(ordinary)));
  const second = e.archive().find(item => item.state.pages[0]['comm-note-1'] === 'SECOND EDIT');
  assert.deepEqual(second.unknownEnvelope, recovered.unknownEnvelope);
  assert.deepEqual(second.meta.unknownMeta, recovered.meta.unknownMeta);
  assert.equal(e.json('loadedLocalRecordSignature'), JSON.stringify(second));
  return { ordinaryUnchanged: true, savedSelectedTwice: true };
});

await test('ambiguous draft after restart preserves all source candidates', async () => {
  const originals = [record('ordinary', 'ORDINARY'), record('ordinary~import-1', 'RECOVERY')];
  const e = environment(originals).restart();
  e.assign('draftFixture', record(undefined, 'UNIQUE EDIT AFTER RESTART').state);
  await e.run('appState = draftFixture; saveFlightRecord()');
  assert.equal(e.archive().length, 3);
  for (const original of originals) assert.ok(e.archive().some(item => JSON.stringify(item) === JSON.stringify(original)));
  await e.run("appState.pages[0]['comm-note-1'] = 'SECOND CONFIRMED EDIT'; saveFlightRecord()");
  assert.equal(e.archive().length, 3);
  for (const original of originals) assert.ok(e.archive().some(item => JSON.stringify(item) === JSON.stringify(original)));
  return { sourceCandidatesPreserved: 2, newEntryUpdatedInPlace: true };
});

async function importRepeated(payload, expectedCount) {
  const e = environment();
  const originalDraft = e.json('appState');
  e.assign('backupFixture', payload);
  const incoming = e.json('parseBackupForImport(JSON.stringify(backupFixture)).incoming');
  await e.run('importBackupText(JSON.stringify(backupFixture))');
  assert.equal(e.archive().length, expectedCount);
  const first = copy(e.archive());
  await e.run('importBackupText(JSON.stringify(backupFixture))');
  assert.deepEqual(e.archive(), first);
  assert.deepEqual(e.json('appState'), originalDraft);
  assert.deepEqual(e.errors, []);
  const restarted = e.restart();
  restarted.assign('backupFixture', payload);
  await restarted.run('importBackupText(JSON.stringify(backupFixture))');
  assert.deepEqual(restarted.archive(), first);
  return { e, incoming };
}

await test('one ID-less record shared by records and both archive snapshots imports once', async () => {
  const item = record(undefined, 'NO ID');
  delete item.meta.savedAt;
  const { e, incoming } = await importRepeated({ version: 2, records: [item], storageSnapshot: snapshot([item]), pendingStorageSnapshot: snapshot([item]) }, 1);
  assert.equal(incoming.length, 1);
  assert.deepEqual(e.archive()[0].unknownEnvelope, item.unknownEnvelope);
  return { archiveEntries: 1, repeatedAndRestartedImportIdempotent: true };
});

await test('ID-less duplicate entries retain maximum source multiplicity across snapshots', async () => {
  const item = record(undefined, 'INTENTIONAL DUPLICATE');
  delete item.meta.savedAt;
  const { incoming } = await importRepeated({ version: 2, records: [item, item], storageSnapshot: snapshot([item]), pendingStorageSnapshot: snapshot([item, item]) }, 2);
  assert.equal(incoming.length, 2);
  return { archiveEntries: 2, sourceMultiplicityPreserved: true };
});

await test('identical duplicate IDs retain maximum source multiplicity and retry safely', async () => {
  const item = record('duplicate', 'INTENTIONAL IDENTICAL COPY');
  const { e, incoming } = await importRepeated({ version: 2, records: [item, item], storageSnapshot: snapshot([item]), pendingStorageSnapshot: snapshot([item, item, item]) }, 3);
  assert.equal(incoming.length, 3);
  assert.equal(new Set(e.archive().map(item => item.id)).size, 3);
  return { archiveEntries: 3, repeatedAndRestartedImportIdempotent: true };
});

await test('different payloads sharing an ID survive v1 and v2 repeated imports', async () => {
  const records = [record('collision', 'A'), record('collision', 'B')];
  await importRepeated({ version: 1, records }, 2);
  const { e } = await importRepeated({ version: 2, records, storageSnapshot: snapshot(records) }, 2);
  assert.deepEqual(e.archive().map(item => item.unknownEnvelope.tag).sort(), ['A', 'B']);
  return { versions: [1, 2], distinctPayloadsPreserved: true };
});

await test('copies in a pending queue do not manufacture extra imported history', async () => {
  const item = record('same-pending', 'QUEUE AND ARCHIVE');
  item.meta.pending = true;
  const { incoming } = await importRepeated({ version: 2, records: [item], storageSnapshot: snapshot([item], [item]), pendingStorageSnapshot: snapshot([item], [item]) }, 1);
  assert.equal(incoming.length, 1);
  return { archiveEntries: 1, pendingCopiesDeduplicated: true };
});

await test('deleting a recovered pending alias prevents recovery on later boot', async () => {
  const ordinary = record('same', 'ORDINARY');
  const queued = record('same', 'QUEUED DIFFERENCE');
  queued.meta.pending = true;
  const e = environment([ordinary], [queued]);
  const immutableRecovery = e.values[key.checkpoint];
  e.run('clearPendingStateForLocalMode()');
  const recovered = e.archive().find(item => item.state.pages[0]['comm-note-1'] === 'QUEUED DIFFERENCE');
  assert.ok(recovered && recovered.id !== queued.id);
  e.assign('recoveredId', recovered.id);
  await e.run('deleteLocalFlightRecord(recoveredId)');
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.archive(), [ordinary]);
  assert.equal(e.values[key.checkpoint], immutableRecovery);
  const restarted = e.restart();
  restarted.run('clearPendingStateForLocalMode(); clearPendingStateForLocalMode()');
  assert.deepEqual(restarted.archive(), [ordinary], 'Deleted alias was restored from its original pending ID');
  assert.deepEqual(JSON.parse(restarted.values[key.pending]), []);
  return { aliasDeletedPermanently: true, immutableRecoveryUnchanged: true };
});

await test('deletion preserves same-ID same-state pending records with different envelopes', async () => {
  const selected = record('same', 'SAME STATE', 'SELECTED');
  selected.meta.pending = true;
  const other = copy(selected);
  other.unknownEnvelope.tag = 'OTHER ENVELOPE';
  const e = environment([selected], [selected, other]);
  const immutableRecovery = e.values[key.checkpoint];
  await e.run("deleteLocalFlightRecord('same')");
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.archive(), []);
  assert.deepEqual(JSON.parse(e.values[key.pending]), [other], 'Deletion removed a distinct unknown envelope from the pending queue');
  assert.equal(e.values[key.checkpoint], immutableRecovery);
  e.run('clearPendingStateForLocalMode()');
  assert.equal(e.archive().length, 1);
  assert.equal(e.archive()[0].unknownEnvelope.tag, 'OTHER ENVELOPE');
  return { otherPendingEnvelopePreserved: true, immutableRecoveryUnchanged: true };
});

const report = {
  passed: tests.filter(test => test.passed).length, total: tests.length,
  source: sourcePath, sourceSHA256: sha256(source),
  testSHA256: sha256(await readFile(fileURLToPath(import.meta.url))),
  method: 'Actual app.js functions in isolated Node VM; UI and storage transport stubs; fictional fixtures only',
  userDataUsed: false, deviceOperations: false, tests,
};
if (process.env.BACKUP_REVIEW_REPORT) await writeFile(process.env.BACKUP_REVIEW_REPORT, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
if (report.passed !== report.total) process.exitCode = 1;
