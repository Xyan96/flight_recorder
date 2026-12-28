import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = path.resolve(process.env.FLIGHT_WEB_ROOT || 'restored_webarchive');
const output = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || 'build/handwriting-vhf-tests');
const pictures = path.resolve(process.env.FLIGHT_TEST_PICTURES_DIR || 'output/playwright/handwriting-vhf');
await mkdir(output, {recursive: true});
await mkdir(pictures, {recursive: true});

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const filename = path.resolve(root, pathname === '/' ? 'index.html' : '.' + pathname);
  if (!filename.startsWith(root + path.sep)) return res.writeHead(403).end();
  try {
    res.setHeader('Content-Type', ({'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json'})[path.extname(filename)] || 'application/octet-stream');
    res.end(await readFile(filename));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});

const S = 'flight-log-pwa-v1';
const sizes = [
  {name: 'landscape', width: 1180, height: 820},
  {name: 'portrait', width: 820, height: 1180},
  {name: 'windowed', width: 620, height: 900},
];
const results = [];
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const entry = (page, key) => page.locator(`[data-ink-key="${key}"]`);
const state = page => page.evaluate(key => JSON.parse(flightStorage.getItem(key)), S);
const strokesOf = async (page, key, p = 0) => (await state(page))?.handwriting?.pages?.[p]?.[key]?.strokes || [];
const cellOf = async (page, key, p = 0) => (await state(page))?.handwriting?.pages?.[p]?.[key] || null;

async function open(page, key = 'comm-note-1') {
  await entry(page, key).click();
  await page.waitForFunction(() => document.querySelector('#handwritingEditor').hasAttribute('open'));
  await settle(page);
}
async function close(page) {
  await page.locator('#collapseHandwriting').click();
  await page.waitForFunction(() => !document.querySelector('#handwritingEditor').hasAttribute('open'));
  await settle(page);
}
async function drawOn(page, selector, points = [[.2, .3], [.5, .7], [.8, .35]]) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box && box.width > 16 && box.height > 16, `${selector}: invalid bounding box`);
  await page.mouse.move(box.x + box.width * points[0][0], box.y + box.height * points[0][1]);
  await page.mouse.down();
  for (const [x, y] of points.slice(1)) {
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y, {steps: 5});
  }
  await page.mouse.up();
  await settle(page);
}
async function drawCircleOn(page, selector) {
  const box = await page.locator(selector).boundingBox();
  const cx = box.x + box.width * .5, cy = box.y + box.height * .5;
  const radius = Math.min(box.width * .28, box.height * .28);
  assert.ok(radius > 6, `${selector}: too small for circle geometry`);
  await page.mouse.move(cx + radius, cy);
  await page.mouse.down();
  for (let i = 1; i <= 64; i++) {
    const angle = i * Math.PI * 2 / 64;
    await page.mouse.move(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
  }
  await page.mouse.up();
  await settle(page);
}
async function inkBounds(locator) {
  return locator.evaluate(canvas => {
    const rect = canvas.getBoundingClientRect();
    const bytes = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let x0 = canvas.width, y0 = canvas.height, x1 = -1, y1 = -1, edgeAlpha = 0;
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const alpha = bytes[(y * canvas.width + x) * 4 + 3];
      if (x === 0 || y === 0 || x === canvas.width - 1 || y === canvas.height - 1) edgeAlpha += alpha;
      if (alpha > 16) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    const dx = canvas.width / rect.width, dy = canvas.height / rect.height;
    return {
      cssWidth: rect.width, cssHeight: rect.height,
      inkWidth: (x1 - x0 + 1) / dx, inkHeight: (y1 - y0 + 1) / dy,
      nonempty: x1 >= x0 && y1 >= y0, edgeAlpha,
    };
  });
}

async function check(size, name, fn, options = {}) {
  const context = await browser.newContext({viewport: {width: size.width, height: size.height}, hasTouch: true, isMobile: true, deviceScaleFactor: 2, acceptDownloads: true});
  if (options.legacyModal) {
    await context.addInitScript(() => {
      Object.defineProperty(Array.prototype, 'at', {value: undefined, configurable: true, writable: true});
      Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {value: undefined, configurable: true});
      Object.defineProperty(HTMLDialogElement.prototype, 'close', {value: undefined, configurable: true});
      delete HTMLDialogElement.prototype.open;
      delete HTMLElement.prototype.inert;
    });
  }
  const page = await context.newPage(), errors = [], external = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  try {
    await page.goto(origin + '/?local=1&smoke=1');
    await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
    await entry(page, 'todo').waitFor();
    await settle(page);
    await fn(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    results.push({size: size.name, test: name, passed: true});
    console.log(`PASS ${size.name}: ${name}`);
  } catch (err) {
    results.push({size: size.name, test: name, passed: false, error: err.stack});
    console.error(`FAIL ${size.name}: ${name}: ${err.message}`);
    if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== '1') {
      await page.screenshot({path: path.join(pictures, `${size.name}-${results.length}-failure.png`)});
    }
  } finally {
    await context.close();
  }
}

try {
  for (const size of sizes) {
    await check(size, 'dual-zone layout, equal height, 1:1 aspect ratio, undeformed circles and untouched non-handwriting rows', async page => {
      assert.equal(await page.locator('.handwriting-entry').count(), 9);
      assert.equal(await page.locator('[data-ink-key^="vhf-rest"]').count(), 0);
      assert.equal(await page.locator('.handwriting-vhf-preview:visible').count(), 0);

      // Fill row 0 with normal keyboard input; verify it stays untouched throughout.
      const row0Vhf = page.locator('.vhf-rest').nth(0);
      const row0BoxBefore = await row0Vhf.boundingBox();
      await row0Vhf.fill('118500');
      await row0Vhf.dispatchEvent('change');
      assert.equal(await row0Vhf.inputValue(), '118.500');
      assert.equal(await page.locator('.utc-time').nth(0).inputValue(), '');

      // Open row 1 dual-zone modal.
      await open(page, 'comm-note-1');
      assert.equal(await page.locator('#handwritingEditor').evaluate(el => el.classList.contains('handwriting-dual')), true);
      assert.equal(await page.locator('#handwritingVhfPane').isVisible(), true);
      assert.equal(await page.locator('#handwritingVhfCanvas').isVisible(), true);
      assert.equal(await page.locator('#handwritingVhfLocked').isVisible(), false);
      assert.equal(await page.locator('#clearVhfHandwriting').isVisible(), true);
      assert.equal(await page.locator('#clearHandwriting').textContent(), '清空记录');

      const dialogBox = await page.locator('#handwritingEditor').boundingBox();
      const vhfBox = await page.locator('#handwritingVhfCanvas').boundingBox();
      const noteBox = await page.locator('#handwritingCanvas').boundingBox();
      assert.ok(vhfBox.x + vhfBox.width < noteBox.x, 'VHF canvas must sit to the left of note canvas');
      assert.ok(Math.abs(vhfBox.height - noteBox.height) <= 0.6, `Equal height violated: ${vhfBox.height} vs ${noteBox.height}`);
      assert.ok(dialogBox.y >= 0 && dialogBox.y + dialogBox.height <= size.height + 1, 'Dialog overflowed viewport height');
      assert.ok(dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= size.width + 1, 'Dialog overflowed viewport width');
      if (size.name === 'landscape') {
        assert.ok(dialogBox.width > 940 && dialogBox.width <= 1121, `Expected widened dual landscape dialog, got ${dialogBox.width}`);
      }

      // Draw circles on both canvases and verify zero deformation + UTC rule.
      await drawCircleOn(page, '#handwritingVhfCanvas');
      assert.equal(await page.locator('.utc-time').nth(1).inputValue(), '', 'Writing frequency alone must not stamp UTC time');
      await drawCircleOn(page, '#handwritingCanvas');
      assert.match(await page.locator('.utc-time').nth(1).inputValue(), /^\d{4}Z$/, 'Writing comm-note must stamp UTC time');

      const vhfCell = await cellOf(page, 'vhf-rest-1');
      const noteCell = await cellOf(page, 'comm-note-1');
      assert.ok(Math.abs(vhfCell.canvasSize[1] - noteCell.canvasSize[1]) < 0.01, 'VHF and note logical heights should match for equal stroke weight');

      for (const [label, loc] of [['vhf-editor', page.locator('#handwritingVhfCanvas')], ['note-editor', page.locator('#handwritingCanvas')]]) {
        const b = await inkBounds(loc);
        assert.ok(b.nonempty, `${label}: empty`);
        assert.equal(b.edgeAlpha, 0, `${label}: clipped`);
        assert.ok(Math.abs(b.inkWidth - b.inkHeight) <= Math.max(1.8, Math.max(b.inkWidth, b.inkHeight) * .06), `${label}: deformed ${b.inkWidth}x${b.inkHeight}`);
      }

      if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== '1') {
        await page.screenshot({path: path.join(pictures, `${size.name}-dual-editor.png`)});
      }
      await close(page);

      // Verify row 1 main-sheet preview geometry & untouched row 0.
      assert.equal(await page.locator('.vhf-rest').nth(1).isVisible(), false);
      assert.equal(await page.locator('.vhf-rest').nth(1).evaluate(el => el.readOnly), true);
      const vhfPreview = page.locator('[data-vhf-ink-key="vhf-rest-1"]');
      assert.equal(await vhfPreview.isVisible(), true);
      const vhfPreviewMetrics = await inkBounds(vhfPreview);
      assert.ok(vhfPreviewMetrics.nonempty && vhfPreviewMetrics.edgeAlpha === 0);
      assert.ok(Math.abs(vhfPreviewMetrics.inkWidth - vhfPreviewMetrics.inkHeight) <= Math.max(1.8, Math.max(vhfPreviewMetrics.inkWidth, vhfPreviewMetrics.inkHeight) * .07),
        `VHF preview circle deformed: ${vhfPreviewMetrics.inkWidth}x${vhfPreviewMetrics.inkHeight}`);

      // Row 0 remains completely untouched.
      assert.equal(await row0Vhf.isVisible(), true);
      assert.equal(await row0Vhf.inputValue(), '118.500');
      const row0BoxAfter = await row0Vhf.boundingBox();
      assert.ok(Math.abs(row0BoxAfter.width - row0BoxBefore.width) < 0.5 && Math.abs(row0BoxAfter.height - row0BoxBefore.height) < 0.5);

      if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== '1') {
        await page.screenshot({path: path.join(pictures, `${size.name}-main-sheet.png`)});
      }

      // Single-zone #todo stays unchanged.
      await open(page, 'todo');
      assert.equal(await page.locator('#handwritingEditor').evaluate(el => el.classList.contains('handwriting-dual')), false);
      assert.equal(await page.locator('#handwritingVhfPane').isVisible(), false);
      assert.equal(await page.locator('#clearVhfHandwriting').isVisible(), false);
      assert.equal(await page.locator('#handwritingNoteLabel').isVisible(), false);
      assert.equal(await page.locator('#clearHandwriting').textContent(), '清空笔迹');
      const todoDialog = await page.locator('#handwritingEditor').boundingBox();
      assert.ok(todoDialog.width <= 941, `Single-zone #todo dialog should remain <= 940px, got ${todoDialog.width}`);
      await close(page);
    });

    await check(size, 'retargeted bottom-edge pen strokes stay in the correct pane and ignore the gap', async page => {
      await open(page);
      const vhf = await page.locator('#handwritingVhfCanvas').boundingBox();
      const note = await page.locator('#handwritingCanvas').boundingBox();
      async function stroke(target, id, x, y) {
        const pointer = {pointerId: id, pointerType: 'pen', isPrimary: true, button: 0, clientX: x, clientY: y};
        await page.locator(target).dispatchEvent('pointerdown', pointer);
        const end = {...pointer, clientX: x + 15, clientY: y - 8};
        await page.locator('#handwritingEditor').dispatchEvent('pointermove', end);
        await page.locator('#handwritingEditor').dispatchEvent('pointerup', end);
        await settle(page);
      }
      await stroke('#handwritingEditor', 80, (vhf.x + vhf.width + note.x) / 2, vhf.y + vhf.height / 2);
      assert.deepEqual(await strokesOf(page, 'vhf-rest-1'), []);
      assert.deepEqual(await strokesOf(page, 'comm-note-1'), []);
      await stroke('#handwritingEditor', 81, vhf.x + vhf.width * .3, vhf.y + vhf.height * .97);
      const left = await strokesOf(page, 'vhf-rest-1');
      assert.equal(left.length, 1);
      assert.ok(left[0].length >= 2 && left[0][0][1] > .95);
      assert.deepEqual(await strokesOf(page, 'comm-note-1'), []);
      await stroke('#handwritingNoteStage', 82, note.x + note.width * .3, note.y + note.height * .97);
      const right = await strokesOf(page, 'comm-note-1');
      assert.equal(right.length, 1);
      assert.ok(right[0].length >= 2 && right[0][0][1] > .95);
      assert.deepEqual(await strokesOf(page, 'vhf-rest-1'), left);
      await page.locator('#undoHandwriting').click();
      assert.deepEqual(await strokesOf(page, 'comm-note-1'), []);
      assert.deepEqual(await strokesOf(page, 'vhf-rest-1'), left);
      await close(page);
    });

    await check(size, 'global chronological undo and independent per-zone clear', async page => {
      await open(page, 'comm-note-1');
      assert.equal(await page.locator('#undoHandwriting').isDisabled(), true);
      assert.equal(await page.locator('#clearVhfHandwriting').isDisabled(), true);
      assert.equal(await page.locator('#clearHandwriting').isDisabled(), true);

      await drawOn(page, '#handwritingVhfCanvas', [[.15, .3], [.8, .35]]);
      await drawOn(page, '#handwritingCanvas', [[.15, .5], [.75, .5]]);
      await drawOn(page, '#handwritingVhfCanvas', [[.2, .7], [.85, .7]]);
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 2);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);

      // Chronological undo removes VHF #2, then Note #1.
      await page.locator('#undoHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);
      await page.locator('#undoHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 0);

      // Re-draw Note #1, then clear VHF only; Note must survive; Undo restores VHF.
      await drawOn(page, '#handwritingCanvas', [[.2, .4], [.7, .6]]);
      await page.locator('#clearVhfHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 0);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);
      await page.locator('#undoHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);

      // Clear Note only; VHF must survive; Undo restores Note.
      await page.locator('#clearHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 0);
      await page.locator('#undoHandwriting').click();
      assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
      assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);
      await close(page);
    });

    await check(size, 'text/ink lock rules: typed VHF locks left pane; VHF-only ink blocks label focus and follows note-only entry rule', async page => {
      // Case A: Typed VHF + empty comm-note -> entry enabled, left pane locked read-only.
      const vhf2 = page.locator('.vhf-rest').nth(2);
      await vhf2.fill('121500');
      await vhf2.dispatchEvent('change');
      assert.equal(await entry(page, 'comm-note-2').isEnabled(), true);
      await open(page, 'comm-note-2');
      assert.equal(await page.locator('#handwritingVhfCanvas').isVisible(), false);
      assert.equal(await page.locator('#handwritingVhfLocked').isVisible(), true);
      assert.equal(await page.locator('#handwritingVhfLockedValue').textContent(), '121.500');
      assert.match(await page.locator('#handwritingVhfLockedHint').textContent(), /已有文字/);
      assert.equal(await page.locator('#clearVhfHandwriting').isDisabled(), true);
      if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== '1' && size.name === 'landscape') {
        await page.screenshot({path: path.join(pictures, `${size.name}-vhf-locked.png`)});
      }
      await drawOn(page, '#handwritingCanvas');
      await close(page);
      assert.equal(await vhf2.inputValue(), '121.500');
      assert.equal(await vhf2.isEditable(), true);
      assert.equal((await strokesOf(page, 'vhf-rest-2')).length, 0);
      assert.equal((await strokesOf(page, 'comm-note-2')).length, 1);

      // Case B: VHF-only ink -> VHF label tap does not focus hidden input; typing note disables entry until cleared.
      await open(page, 'comm-note-3');
      await drawOn(page, '#handwritingVhfCanvas');
      await close(page);
      assert.equal(await page.locator('.utc-time').nth(3).inputValue(), '');
      assert.equal(await page.locator('[data-vhf-ink-key="vhf-rest-3"]').isVisible(), true);
      assert.equal(await page.locator('.vhf-rest').nth(3).isVisible(), false);
      await page.locator('.vhf-field').nth(3).click({force: true});
      assert.notEqual(await page.evaluate(() => document.activeElement?.className || ''), 'vhf-rest');

      const note3 = page.locator('.comm-note').nth(3);
      assert.equal(await note3.isEditable(), true);
      await note3.fill('DIRECT');
      assert.equal(await entry(page, 'comm-note-3').isDisabled(), true);
      assert.equal(await page.locator('[data-vhf-ink-key="vhf-rest-3"]').isVisible(), true);

      // Clear typed note -> entry re-enabled -> clear VHF ink -> restores editable VHF input.
      await note3.fill('');
      assert.equal(await entry(page, 'comm-note-3').isEnabled(), true);
      await open(page, 'comm-note-3');
      await page.locator('#clearVhfHandwriting').click();
      await close(page);
      assert.equal(await page.locator('.vhf-rest').nth(3).isVisible(), true);
      assert.equal(await page.locator('.vhf-rest').nth(3).isEditable(), true);
      await page.locator('.vhf-rest').nth(3).fill('132450');
      await page.locator('.vhf-rest').nth(3).dispatchEvent('change');
      assert.equal(await page.locator('.vhf-rest').nth(3).inputValue(), '132.450');
    });

    await check(size, 'persistence, dark theme, multi-page, archive load and backup round-trip preserve VHF ink', async page => {
      await page.locator('#flightNo').fill('9911');
      await page.locator('#dateUtc').fill('2099-12-31');
      await open(page, 'comm-note-1');
      await drawOn(page, '#handwritingVhfCanvas', [[.2, .3], [.75, .7]]);
      await drawOn(page, '#handwritingCanvas', [[.15, .5], [.8, .5]]);
      await close(page);

      // Dark theme re-renders VHF preview with different pixels.
      const vhfPreview = page.locator('[data-vhf-ink-key="vhf-rest-1"]');
      const lightPng = await vhfPreview.evaluate(c => c.toDataURL());
      await page.locator('#themeToggle').click();
      await settle(page);
      const darkPng = await vhfPreview.evaluate(c => c.toDataURL());
      assert.notEqual(darkPng, lightPng, 'Dark theme did not repaint VHF ink preview');
      if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== '1' && size.name === 'landscape') {
        await open(page, 'comm-note-1');
        await page.screenshot({path: path.join(pictures, `${size.name}-dual-dark.png`)});
        await close(page);
      }
      await page.locator('#themeToggle').click();

      // Second page VHF-only ink.
      await page.locator('#nextPage').click();
      await open(page, 'comm-note-4');
      await drawOn(page, '#handwritingVhfCanvas', [[.25, .25], [.75, .75]]);
      await close(page);

      const expected = structuredClone((await state(page)).handwriting);
      await page.locator('#saveRecord').click();
      await page.waitForFunction(() => !explicitSaveBusy);
      await page.evaluate(() => flightStorage.flush());

      // Reload preserves both pages.
      await page.reload();
      await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true');
      await entry(page, 'todo').waitFor();
      assert.deepEqual((await state(page)).handwriting, expected);
      assert.equal(await page.locator('[data-vhf-ink-key="vhf-rest-4"]').isVisible(), true);

      // Export & import backup round-trip.
      await page.locator('#openArchive').click();
      const dl = page.waitForEvent('download');
      await page.locator('#exportLocalRecords').click();
      const exported = JSON.parse(await readFile(await (await dl).path(), 'utf8'));
      assert.deepEqual(exported.records[0].state.handwriting, expected);
      await page.evaluate(() => flightStorage.removeItem('flight-log-record-archive-v1'));
      await page.locator('#importLocalRecords').setInputFiles({
        name: 'fictional-vhf-ink.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(exported)),
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-record-id]').length >= 2);
      await page.locator(`[data-record-id="${exported.records[0].id}"]`).click();
      await page.locator('#archivePanel').waitFor({state: 'hidden'});
      assert.deepEqual((await state(page)).handwriting, expected);
    });
  }

  // iPadOS 15 fallback overlay + short window test
  await check({name: 'short-window-legacy', width: 620, height: 420}, 'iPadOS 15 fallback modal supports dual-zone VHF ink inside short viewport', async page => {
    await open(page, 'comm-note-1');
    assert.equal(await page.locator('.handwriting-overlay').count(), 1);
    const vhfBox = await page.locator('#handwritingVhfCanvas').boundingBox();
    const noteBox = await page.locator('#handwritingCanvas').boundingBox();
    assert.ok(vhfBox.y >= 0 && vhfBox.y + vhfBox.height <= 421);
    assert.ok(noteBox.y >= 0 && noteBox.y + noteBox.height <= 421);
    await drawOn(page, '#handwritingVhfCanvas');
    await drawOn(page, '#handwritingCanvas');
    await close(page);
    assert.equal((await strokesOf(page, 'vhf-rest-1')).length, 1);
    assert.equal((await strokesOf(page, 'comm-note-1')).length, 1);
    assert.equal(await page.locator('[data-vhf-ink-key="vhf-rest-1"]').isVisible(), true);
  }, {legacyModal: true});
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
}

const passed = results.filter(x => x.passed).length;
console.log(`${passed}/${results.length} dual-zone VHF handwriting checks passed.`);
if (passed !== results.length) process.exitCode = 1;
