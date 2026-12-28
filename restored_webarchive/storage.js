/* Native SQLite on iPad; transactional IndexedDB for isolated browser use.
 * Legacy localStorage is read once and never modified by this adapter. */
(() => {
  const token = () => `${Date.now().toString(36)}-${Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')}`;
  const failure = (code, message) => Object.assign(new Error(message), { code });
  const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), n => n.toString(16).padStart(2, '0')).join('');
  // A separate read-only pass retains every logical row, including unknown
  // keys and structured values. Missing rows never become synthetic NULLs.
  async function browserRecovery(keys) {
    const output = { kind: 'indexeddb-logical-capture', capturedAt: new Date().toISOString(), status: 'unavailable', currentValues: {}, legacyValues: {}, stores: [], issues: [], physicalFilesAvailable: false, automaticRestoreVerified: false };
    let db;
    const encode = async (value, seen = new Map()) => {
      if (value === null) return { type: 'null' };
      const type = typeof value;
      if (['string', 'boolean'].includes(type)) return { type, value };
      if (type === 'number') return { type, value: Number.isFinite(value) ? value : String(value), negativeZero: Object.is(value, -0) };
      if (type === 'undefined' || type === 'bigint') return { type, ...(type === 'bigint' ? { value: String(value) } : {}) };
      if (seen.has(value)) return { type: 'reference', id: seen.get(value) };
      const id = seen.size; seen.set(value, id);
      if (value instanceof Date) return { type: 'date', id, value: Number.isNaN(value.getTime()) ? null : value.toISOString() };
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Blob) {
        const bytes = value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return { type: value.constructor.name, id, bytes: bytes.length, base64: btoa(binary),
          ...(value instanceof Blob ? { mimeType: value.type } : {}),
          ...(typeof File !== 'undefined' && value instanceof File ? { name: value.name, lastModified: value.lastModified } : {}),
          ...(ArrayBuffer.isView(value) ? { byteOffset: value.byteOffset, byteLength: value.byteLength, ...(typeof value.length === 'number' ? { length: value.length } : {}), buffer: await encode(value.buffer, seen) } : {}) };
      }
      if (Array.isArray(value)) {
        const entries = [];
        for (let index = 0; index < value.length; index++) entries.push(Object.prototype.hasOwnProperty.call(value, index) ? await encode(value[index], seen) : { type: 'hole' });
        const properties = [];
        for (const [key, v] of Object.entries(value)) if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) properties.push([key, await encode(v, seen)]);
        return { type: 'array', id, entries, properties };
      }
      if (value instanceof Map) { const entries = []; for (const [k, v] of value) entries.push([await encode(k, seen), await encode(v, seen)]); return { type: 'map', id, entries }; }
      if (value instanceof Set) { const entries = []; for (const v of value) entries.push(await encode(v, seen)); return { type: 'set', id, entries }; }
      if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
        const entries = []; for (const [k, v] of Object.entries(value)) entries.push([k, await encode(v, seen)]); return { type: 'object', id, entries };
      }
      output.issues.push('unsupported-structured-value'); return { type: 'unsupported', id, className: value.constructor?.name || '' };
    };
    try {
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('flight-recorder-store-v2');
        request.onupgradeneeded = () => request.transaction.abort(); // Never create a rescue database.
        request.onerror = () => reject(new Error('existing-database-unavailable'));
        request.onblocked = () => reject(new Error('existing-database-blocked'));
        request.onsuccess = () => resolve(request.result);
      });
      output.databaseVersion = db.version;
      const names = [...db.objectStoreNames], rawStores = [];
      if (names.length) await new Promise((resolve, reject) => {
        const tx = db.transaction(names, 'readonly');
        for (const name of names) {
          const store = tx.objectStore(name), rows = [];
          rawStores.push({ name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, rows });
          const request = store.openCursor();
          request.onsuccess = () => { const cursor = request.result; if (cursor) { rows.push({ key: cursor.key, value: cursor.value }); cursor.continue(); } };
        }
        tx.oncomplete = resolve; tx.onabort = () => reject(new Error('readonly-capture-incomplete')); tx.onerror = () => {};
      });
      for (const store of rawStores) {
        const rows = [];
        for (const row of store.rows) {
          rows.push({ key: await encode(row.key), value: await encode(row.value) });
          const target = store.name === 'values' ? output.currentValues : store.name === 'legacy' ? output.legacyValues : null;
          if (target && keys.includes(row.key) && (row.value === null || typeof row.value === 'string')) target[row.key] = row.value;
        }
        output.stores.push({ ...store, rows });
      }
      output.status = output.issues.length ? 'partial' : 'captured';
    } catch (error) { output.issues.push(error.message || 'capture-failed'); }
    finally { db?.close(); }
    return output;
  }
  async function browserBackend(keys, legacy, readable, validate) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('flight-recorder-store-v2', 1);
      request.onupgradeneeded = () => { for (const name of ['meta', 'values', 'legacy', 'commits']) request.result.createObjectStore(name); };
      request.onerror = () => reject(failure('STORE_OPEN_FAILED', '本机存储暂不可用，请保留当前页面。'));
      request.onblocked = () => reject(failure('STORE_OPEN_FAILED', '请先关闭重复打开的记录窗口，再重试。'));
      request.onsuccess = () => resolve(request.result);
    });
    if (db.objectStoreNames.length !== 4 || !['meta', 'values', 'legacy', 'commits'].every(name => db.objectStoreNames.contains(name))) {
      db.close(); throw failure('STORE_UNSUPPORTED', '本机存储结构暂不支持，原值已保留。');
    }
    let opened;
    try { opened = await new Promise((resolve, reject) => {
      const transaction = db.transaction(['meta', 'values', 'legacy', 'commits'], 'readwrite');
      const meta = transaction.objectStore('meta'), values = transaction.objectStore('values');
      const output = { schema: 2, revision: 0, values: {}, legacy: {} }; let explicitError;
      const active = meta.get('active');
      active.onsuccess = () => {
        try {
          if (active.result !== undefined && active.result !== 2) throw failure('STORE_UNSUPPORTED', '存储激活标记暂不支持，原数据已保留。');
          const read = () => {
          for (const table of ['values', 'legacy']) {
            const count = transaction.objectStore(table).count();
            count.onsuccess = () => { if (count.result !== keys.length) { explicitError = failure('STORE_INVALID_DATABASE', '本机数据库键集合校验未通过，原值已保留。'); transaction.abort(); } };
          }
          const revision = meta.get('revision'); revision.onsuccess = () => {
            if (!Number.isSafeInteger(revision.result) || revision.result < 0 || revision.result >= Number.MAX_SAFE_INTEGER) { explicitError = failure('STORE_INVALID_DATABASE', '本机数据库校验未通过，原数据已保留。'); transaction.abort(); return; }
            output.revision = revision.result;
          };
          for (const key of keys) {
            for (const [table, target] of [['values', output.values], ['legacy', output.legacy]]) {
              const request = transaction.objectStore(table).get(key);
              request.onsuccess = () => {
                if (request.result === undefined) { explicitError = failure('STORE_INVALID_DATABASE', '本机数据库缺少记录，原数据已保留。'); transaction.abort(); return; }
                target[key] = request.result;
              };
            }
          }
          };
          if (active.result !== 2) {
            if (!readable) throw failure('STORE_LEGACY_UNREADABLE', '旧数据暂时无法读取，已停止迁移。');
            validate(legacy);
            // Missing activation with existing rows is damage, never a new store.
            let remaining = 4;
            for (const table of ['values', 'legacy', 'meta', 'commits']) {
              const count = transaction.objectStore(table).count();
              count.onsuccess = () => {
                if (count.result) { explicitError = failure('STORE_INVALID_DATABASE', '本机存储激活信息缺失，原数据已保留。'); transaction.abort(); return; }
                if (--remaining) return;
                for (const key of keys) { values.put(legacy[key], key); transaction.objectStore('legacy').put(legacy[key], key); }
                meta.put(2, 'active'); meta.put(0, 'revision'); read();
              };
            }
          } else {
            read();
          }
        } catch (error) { explicitError = error; transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(output);
      transaction.onabort = () => reject(explicitError || failure('STORE_OPEN_FAILED', '本机存储无法打开，原数据已保留。'));
      transaction.onerror = () => {};
    }); } catch (error) { db.close(); throw error; }
    const status = requestToken => new Promise((resolve, reject) => {
      const request = db.transaction('commits').objectStore('commits').get(requestToken);
      request.onsuccess = () => resolve(request.result ? { token: requestToken, committed: true, revision: request.result.revision } : { token: requestToken, committed: false });
      request.onerror = () => reject(failure('STORE_UNCERTAIN', '保存状态暂时无法确认。'));
    });
    const commit = async request => {
      const requestHash = await hash(JSON.stringify({ baseRevision: request.baseRevision, changes: Object.fromEntries(Object.keys(request.changes).sort().map(k => [k, request.changes[k]])) }));
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'values', 'commits'], 'readwrite');
        const meta = tx.objectStore('meta'), values = tx.objectStore('values'), commits = tx.objectStore('commits');
        let receipt, explicitError;
        const prior = commits.get(request.token);
        prior.onsuccess = () => {
          if (prior.result) {
            if (prior.result.hash !== requestHash) { explicitError = failure('STORE_TOKEN_CONFLICT', '保存请求冲突。'); tx.abort(); return; }
            receipt = { token: request.token, committed: true, revision: prior.result.revision }; return;
          }
          const current = meta.get('revision'); current.onsuccess = () => {
            if (current.result !== request.baseRevision || !Number.isSafeInteger(current.result) || current.result >= Number.MAX_SAFE_INTEGER - 1) { explicitError = failure('STORE_REVISION_CONFLICT', '保存版本冲突，原数据已保留。'); tx.abort(); return; }
            const candidate = {}, reads = keys.map(key => { const r = values.get(key); r.onsuccess = () => { candidate[key] = r.result ?? null; ready(); }; return r; });
            let remaining = reads.length;
            function ready() {
              if (--remaining) return;
              try {
                Object.assign(candidate, request.changes); validate(candidate);
                for (const [key, value] of Object.entries(request.changes)) {
                  if (!keys.includes(key) || (value !== null && typeof value !== 'string')) throw failure('STORE_INVALID_REQUEST', '保存请求格式不正确。');
                  values.put(value, key);
                }
                receipt = { token: request.token, committed: true, revision: request.baseRevision + 1 };
                meta.put(receipt.revision, 'revision'); commits.put({ hash: requestHash, revision: receipt.revision }, request.token);
              } catch (error) { explicitError = error; tx.abort(); }
            }
          };
        };
        tx.oncomplete = () => resolve(receipt);
        tx.onabort = () => reject(explicitError || failure('STORE_WRITE_FAILED', '本机存储写入失败，请保留当前页面并导出恢复备份。'));
        tx.onerror = () => {};
      });
    };
    return { opened, commit, status, close: () => db.close() };
  }

  window.createFlightStorage = async ({ keys, validate, onStatus }) => {
    const legacy = {}; let readable = true;
    for (const key of keys) { try { legacy[key] = localStorage.getItem(key); } catch { readable = false; legacy[key] = null; } }
    let backend, opened, startupError, recovery = null;
    const browserCaptures = [];
    const retainRecovery = next => {
      if (!native) {
        const content = value => { const { capturedAt, ...rest } = value; return JSON.stringify(rest); };
        if (!browserCaptures.length || content(browserCaptures[browserCaptures.length - 1]) !== content(next)) browserCaptures.push(next);
      }
      recovery = next;
    };
    const native = Boolean(window.Capacitor?.isNativePlatform?.());
    const plugin = native ? window.Capacitor.Plugins?.FlightStorage : null;
    const readRecovery = async refresh => {
      if (!native) return browserRecovery(keys);
      if (typeof plugin?.recoverStore !== 'function') return { kind: 'native-sqlite-capture', status: 'unavailable', captureIDs: [], currentValues: {}, legacyValues: {}, issues: ['recovery-plugin-unavailable'], automaticRestoreVerified: false };
      try { return { kind: 'native-sqlite-capture', ...await plugin.recoverStore({ refresh }) }; }
      catch (error) { return { kind: 'native-sqlite-capture', status: 'unavailable', captureIDs: recovery?.captureIDs || [], currentValues: {}, legacyValues: {}, issues: [error.code || 'capture-failed'], automaticRestoreVerified: false }; }
    };
    try {
      if (native) {
        if (!window.Capacitor.isPluginAvailable?.('FlightStorage') || !plugin) throw failure('STORE_PLUGIN_MISSING', '当前安装包的存储组件不可用，请保留原记录并联系支持。');
        opened = await plugin.openStore({ legacy, legacyReadable: readable });
        backend = { commit: request => plugin.commit(request), status: requestToken => plugin.status({ token: requestToken }) };
      } else {
        backend = await browserBackend(keys, legacy, readable, validate); opened = backend.opened;
      }
      if (opened.schema !== 2 || !Number.isSafeInteger(opened.revision) || opened.revision < 0 || opened.revision >= Number.MAX_SAFE_INTEGER || !opened.values || !keys.every(key => Object.prototype.hasOwnProperty.call(opened.values, key))) throw failure('STORE_UNSUPPORTED', '本机存储格式暂不支持。');
      validate(opened.values);
    } catch (error) {
      backend?.close?.(); startupError = error; retainRecovery(await readRecovery(false));
      // These are raw current projections, never the old WebKit checkpoint.
      // The UI may display only some fields; the rescue retains every source.
      opened = { revision: 0, values: recovery.currentValues || {}, legacy: recovery.legacyValues || {} };
    }
    const displaySource = startupError && !Object.keys(opened.values).length && readable ? 'webKitLegacy' : 'currentProjection';
    let cache = { ...(displaySource === 'webKitLegacy' ? legacy : opened.values) }, persisted = { ...opened.values }, revision = opened.revision;
    let pending = {}, inFlight = null, uncertain = null, timer = null, batchDepth = 0, lastError = startupError || null, atomicTail = Promise.resolve();
    const state = () => ({ ready: !startupError, pending: !!inFlight || !!uncertain || Object.keys(pending).length > 0, error: lastError, revision, displaySource });
    const publish = () => onStatus?.(state());
    const schedule = () => {
      clearTimeout(timer);
      if (!batchDepth && !startupError) timer = setTimeout(() => { api.flush().catch(() => {}); }, 180);
      publish();
    };
    const acknowledge = (request, receipt) => {
      if (!receipt?.committed || receipt.token !== request.token || receipt.revision !== request.baseRevision + 1) { uncertain = request; throw failure('STORE_UNCERTAIN', '保存状态暂时无法确认。'); }
      revision = receipt.revision;
      for (const [key, value] of Object.entries(request.changes)) { persisted[key] = value; if (pending[key] === value) delete pending[key]; }
      uncertain = null; lastError = null;
    };
    const deliver = async request => {
      try { return await backend.commit(request); }
      catch (error) {
        let receipt;
        try { receipt = await backend.status(request.token); }
        catch { uncertain = request; throw failure('STORE_UNCERTAIN', '保存状态暂时无法确认，请保留当前页面并导出恢复备份。'); }
        if (receipt.committed) return receipt;
        error.confirmedNotCommitted = true; throw error;
      }
    };
    const api = {
      startupError,
      getItem: key => cache[key] ?? null,
      setItem(key, value) {
        if (startupError) throw startupError;
        if (!keys.includes(key)) throw failure('STORE_INVALID_REQUEST', '未知存储键。');
        value = String(value); if (cache[key] === value) return;
        cache[key] = value; pending[key] = value; schedule();
      },
      removeItem(key) {
        if (startupError) throw startupError;
        if (!keys.includes(key)) throw failure('STORE_INVALID_REQUEST', '未知存储键。');
        cache[key] = null; pending[key] = null; schedule();
      },
      state,
      snapshot: () => ({ ...cache }),
      persistedSnapshot: () => ({ ...persisted }),
      legacySnapshot: () => ({ ...(opened.legacy || legacy) }),
      recoverySnapshot: () => recovery && JSON.parse(JSON.stringify({ ...recovery, ...(!native ? { previousCaptures: browserCaptures.slice(0, -1) } : {}) })),
      webKitLegacySnapshot: () => ({ readable, values: { ...legacy } }),
      async refreshRecovery() { if (startupError) retainRecovery(await readRecovery(true)); return api.recoverySnapshot(); },
      report(error) { lastError = error; publish(); },
      async flush({ drain = true } = {}) {
        clearTimeout(timer);
        if (startupError) throw startupError;
        if (inFlight) { await inFlight; if (Object.keys(pending).length || uncertain) return api.flush({ drain }); return; }
        if (!Object.keys(pending).length && !uncertain) return;
        const request = uncertain || { token: token(), baseRevision: revision, changes: { ...pending } };
        inFlight = (async () => {
          try {
            let receipt;
            if (uncertain) {
              receipt = await backend.status(request.token);
              if (!receipt.committed) { uncertain = null; receipt = await deliver(request); }
            } else receipt = await deliver(request);
            acknowledge(request, receipt);
          } catch (error) { lastError = error; throw error; }
          finally { inFlight = null; publish(); }
        })();
        publish(); await inFlight;
        if (drain && Object.keys(pending).length) return api.flush({ drain });
      },
      async atomic(action) {
        const run = async () => {
        await api.flush();
        batchDepth++;
        const before = { ...cache }; let changes;
        try {
          const result = action();
          if (result?.then) throw failure('STORE_INVALID_REQUEST', '原子保存回调必须同步。');
          changes = Object.fromEntries(keys.filter(key => before[key] !== cache[key]).map(key => [key, cache[key]]));
          // This transaction ends at its own durable receipt. Later input has
          // its own save promise and must never roll back this committed batch.
          await api.flush({ drain: false }); return result;
        } catch (error) {
          if (error.code !== 'STORE_UNCERTAIN' && !uncertain) {
            // Restore only this failed batch. Newer input arriving while the
            // bridge was pending remains in RAM and in the pending draft.
            changes ||= Object.fromEntries(keys.filter(key => before[key] !== cache[key]).map(key => [key, cache[key]]));
            for (const [key, value] of Object.entries(changes)) if (cache[key] === value && persisted[key] !== value) { cache[key] = before[key]; if (before[key] === persisted[key]) delete pending[key]; else pending[key] = before[key]; }
          }
          throw error;
        } finally { batchDepth--; if (!lastError) schedule(); else publish(); }
        };
        const result = atomicTail.then(run);
        atomicTail = result.catch(() => {});
        return result;
      }
    };
    publish(); return api;
  };
})();
