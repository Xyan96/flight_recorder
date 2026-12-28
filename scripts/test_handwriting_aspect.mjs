import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = path.resolve('restored_webarchive');
const output = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || 'build/handwriting-aspect-tests');
const pictures = path.resolve('output/playwright/H5-aspect');
await mkdir(output, {recursive: true});
await mkdir(pictures, {recursive: true});
const server = createServer(async (req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname;
  const file = path.resolve(root, name === '/' ? 'index.html' : '.' + name);
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  try {
    res.setHeader('Content-Type', ({'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json'})[path.extname(file)] || 'application/octet-stream');
    res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const sizes = [
  {name: 'landscape', width: 1180, height: 820},
  {name: 'portrait', width: 820, height: 1180},
  {name: 'windowed', width: 620, height: 900},
];
const keys = ['comm-note-0', 'todo'];
const results = [], metrics = [], newFrames = {};
let browser;
const copy = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const entry = (page, key) => page.locator(`[data-ink-key="${key}"]`);
const preview = (page, key) => entry(page, key).locator('..').locator('.handwriting-preview');
const cell = (page, key) => page.evaluate(k => appState.handwriting?.pages?.[0]?.[k], key);
const handwriting = page => page.evaluate(() => appState.handwriting);
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function open(page, key) {
  await entry(page, key).click();
  await page.locator('#handwritingEditor').waitFor({state: 'visible'});
  await settle(page);
}
async function close(page) {
  await page.locator('#collapseHandwriting').click();
  assert.equal(await page.locator('#handwritingEditor').evaluate(d => d.open), false);
  await settle(page);
}
async function drawCircle(page) {
  const box = await page.locator('#handwritingCanvas').boundingBox();
  const cx = box.x + box.width * .5, cy = box.y + box.height * .5;
  const radius = Math.min(box.width * .16, box.height * .28);
  assert.ok(radius > 4, 'Editor canvas too small to check legible geometry');
  await page.mouse.move(cx + radius, cy); await page.mouse.down();
  for (let i = 1; i <= 64; i++) {
    const angle = i * Math.PI * 2 / 64;
    await page.mouse.move(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
  }
  await page.mouse.up(); await settle(page);
}
async function pixels(locator) {
  return locator.evaluate(canvas => {
    const rect = canvas.getBoundingClientRect();
    const context = canvas.getContext('2d');
    const bytes = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let x0 = canvas.width, y0 = canvas.height, x1 = -1, y1 = -1, edgeAlpha = 0;
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const alpha = bytes[(y * canvas.width + x) * 4 + 3];
      if (x === 0 || y === 0 || x === canvas.width - 1 || y === canvas.height - 1) edgeAlpha += alpha;
      if (alpha > 16) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    const dx = canvas.width / rect.width, dy = canvas.height / rect.height;
    return {
      cssWidth: rect.width, cssHeight: rect.height, bitmapWidth: canvas.width, bitmapHeight: canvas.height,
      x0: x0 / dx, y0: y0 / dy, x1: (x1 + 1) / dx, y1: (y1 + 1) / dy,
      inkWidth: (x1 - x0 + 1) / dx, inkHeight: (y1 - y0 + 1) / dy,
      nonempty: x1 >= x0 && y1 >= y0, edgeAlpha,
    };
  });
}
async function circleIsUndeformed(page, key, size, phase, editor = false) {
  const value = await pixels(editor ? page.locator('#handwritingCanvas') : preview(page, key));
  assert.ok(value.nonempty, `${phase}: circle disappeared`);
  const delta = Math.abs(value.inkWidth - value.inkHeight);
  assert.ok(delta <= Math.max(1.7, Math.max(value.inkWidth, value.inkHeight) * .06),
    `${size.name}/${key}/${phase}: circle distorted to ${value.inkWidth} x ${value.inkHeight} CSS px`);
  assert.equal(value.edgeAlpha, 0, `${phase}: circle clipped`);
  metrics.push({viewport: size.name, key, phase, shape: 'physical-circle', ...value});
}
async function fresh(size, initial) {
  const context = await browser.newContext({viewport: {width: size.width, height: size.height}, hasTouch: true, isMobile: true, deviceScaleFactor: 2, acceptDownloads: true});
  const page = await context.newPage(), errors = [], external = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  const fixture = {common: {flightNo: '9878', dateUtc: '2099-12-23'}, pages: [{}], currentPage: 0, ...(initial ? {handwriting: initial} : {})};
  await page.addInitScript(value => { if (localStorage.getItem('flight-log-pwa-v1') === null) localStorage.setItem('flight-log-pwa-v1', JSON.stringify(value)); }, fixture);
  await page.goto(origin + '/?local=1&smoke=1'); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); await entry(page, 'todo').waitFor(); await settle(page);
  return {context, page, errors, external};
}
async function check(size, name, initial, run) {
  const env = await fresh(size, initial);
  try {
    await run(env.page);
    assert.deepEqual(env.errors, []); assert.deepEqual(env.external, []);
    results.push({viewport: size.name, test: name, passed: true});
    console.log(`PASS ${size.name}: ${name}`);
  } catch (error) {
    results.push({viewport: size.name, test: name, passed: false, error: error.stack});
    console.error(`FAIL ${size.name}: ${name}: ${error.message}`);
    await env.page.screenshot({path: path.join(pictures, `${size.name}-${results.length}-failure.png`)});
  } finally { await env.context.close(); }
}
async function saveExportRestore(page, expected) {
  await page.locator('#saveRecord').click(); await page.waitForFunction(() => !explicitSaveBusy); await page.evaluate(() => flightStorage.flush()); await page.reload(); await entry(page, 'todo').waitFor();
  assert.deepEqual(await handwriting(page), expected, 'Draft restore changed geometry or vectors');
  await page.locator('#openArchive').click(); await page.locator('[data-record-id]').first().click(); await page.locator('#archivePanel').waitFor({state:'hidden'});
  assert.deepEqual(await handwriting(page), expected, 'History load changed geometry or vectors');
  await page.locator('#openArchive').click();
  const event = page.waitForEvent('download'); await page.locator('#exportLocalRecords').click();
  const exported = JSON.parse(await readFile(await (await event).path(), 'utf8'));
  assert.deepEqual(exported.records[0].state.handwriting, expected, 'Export dropped frame metadata');
  // This is a fresh isolated synthetic browser, never the user's installed app.
  await page.evaluate(() => flightStorage.removeItem('flight-log-record-archive-v1'));
  await page.locator('#importLocalRecords').setInputFiles({name: 'fictional-H5-geometry.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported))});
  await page.waitForFunction(() => document.querySelectorAll('[data-record-id]').length === 2);
  await page.locator('[data-record-id]').first().click(); await page.locator('#archivePanel').waitFor({state:'hidden'});
  assert.deepEqual(await handwriting(page), expected, 'Imported backup changed frame metadata');
}
const thirdMark = (left, right) => [[[left, .3], [left + (right - left) * .2, .2], [right, .25], [right, .45], [left, .8], [right, .8]]];
const positionCases = [
  {name: 'left-third', strokes: thirdMark(0, 1 / 3), bounds: [0, .2, 1 / 3, .8]},
  {name: 'right-third', strokes: thirdMark(2 / 3, 1), bounds: [2 / 3, .2, 1, .8]},
  {name: 'central-third', strokes: thirdMark(1 / 3, 2 / 3), bounds: [1 / 3, .2, 2 / 3, .8]},
  {name: 'full-width', strokes: thirdMark(0, 1), bounds: [0, .2, 1, .8]},
  {name: 'single-point', strokes: [[[.82, .27]]], bounds: [.82, .27, .82, .27]},
  {name: 'all-edges', strokes: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], bounds: [0, 0, 1, 1]},
];
async function positionFitsWholeFrame(page, key, source, test, size, phase, expectFullWidth = false) {
  const value = await pixels(preview(page, key));
  const [width, height] = source.canvasSize || [1200, 360];
  const scale = Math.min((value.cssWidth - 4) / width, (value.cssHeight - 4) / height);
  // Contract geometry: complete original frame, left/top anchored, fixed safe
  // inset, uniform containment. Ink bounds never choose the scale or origin.
  const expected = test.bounds.map((coordinate, i) => 2 + coordinate * (i % 2 ? height : width) * scale);
  assert.ok(value.nonempty, `${test.name}/${key}: ink disappeared`);
  assert.equal(value.edgeAlpha, 0, `${test.name}/${key}: edge clipped`);
  for (const [i, actual] of [value.x0, value.y0, value.x1, value.y1].entries()) {
    assert.ok(Math.abs(actual - expected[i]) <= Math.max(2.1, scale * 2.1),
      `${test.name}/${key}/${phase} bound ${i}: ${actual} versus ${expected[i]}`);
  }
  if (expectFullWidth) assert.ok(Math.abs(width * scale / (value.cssWidth - 4) - 1) < .005, 'New source frame does not match current cell aspect');
  if (test.name === 'single-point') assert.ok(value.inkWidth < 8, 'Point enlarged into a large mark');
  metrics.push({viewport: size.name, key, phase, case: test.name, frame: [width, height], expectedPaintedBounds: expected,
    projectedFrameWidth: width * scale, projectedFrameHeight: height * scale, ...value});
}

try {
  browser = await chromium.launch({headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
  for (const size of sizes) {
    newFrames[size.name] = {};
    for (const key of keys) {
      await check(size, `new ${key}: matching frame, physical circle, rotation, history and backup`, null, async page => {
        await open(page, key); await drawCircle(page);
        const source = await cell(page, key);
        assert.ok(Array.isArray(source.canvasSize) && source.canvasSize.length === 2 && source.canvasSize.every(x => Number.isFinite(x) && x > 0), 'New ink lacks valid canvasSize');
        newFrames[size.name][key] = copy(source.canvasSize);
        const editor = await page.locator('#handwritingCanvas').boundingBox();
        assert.ok(Math.abs(editor.width / editor.height / (source.canvasSize[0] / source.canvasSize[1]) - 1) < .005, 'Editor content ratio differs from source geometry');
        await circleIsUndeformed(page, key, size, 'new-editor', true);
        const before = copy(await handwriting(page)); await close(page);
        const p = await pixels(preview(page, key));
        const ratio = (p.cssWidth - 4) / (p.cssHeight - 4);
        assert.ok(Math.abs(source.canvasSize[0] / source.canvasSize[1] / ratio - 1) < .005, 'New geometry does not match target writable area');
        await circleIsUndeformed(page, key, size, 'new-preview');
        await page.screenshot({path: path.join(pictures, `${size.name}-${key}-circle-preview.png`)});
        await open(page, key); assert.deepEqual(await handwriting(page), before);
        await page.screenshot({path: path.join(pictures, `${size.name}-${key}-circle-editor.png`)});
        const other = size.name === 'landscape' ? {width: 820, height: 1180} : {width: 1180, height: 820};
        await page.setViewportSize(other); await settle(page);
        await circleIsUndeformed(page, key, size, 'rotated-editor', true);
        assert.deepEqual(await handwriting(page), before, 'Rotation rewrote vectors or source dimensions');
        await close(page); await circleIsUndeformed(page, key, size, 'rotated-preview');
        await page.screenshot({path: path.join(pictures, `${size.name}-${key}-rotated-preview.png`)});
        await saveExportRestore(page, before);
        assert.equal(hash(await handwriting(page)), hash(before));
      });
    }
    if (!keys.every(key => newFrames[size.name][key])) continue;
    for (const test of positionCases) {
      const initial = {version: 1, pages: [Object.fromEntries(keys.map(key => [key, {canvasSize: newFrames[size.name][key], strokes: test.strokes}]))]};
      await check(size, `new full-frame position: ${test.name}, communication and notes`, initial, async page => {
        for (const key of keys) await positionFitsWholeFrame(page, key, initial.pages[0][key], test, size, 'original-target', true);
        await page.screenshot({path: path.join(pictures, `${size.name}-${test.name}.png`)});
        const other = size.name === 'landscape' ? {width: 820, height: 1180} : {width: 1180, height: 820};
        await page.setViewportSize(other); await settle(page);
        for (const key of keys) await positionFitsWholeFrame(page, key, initial.pages[0][key], test, size, 'rotated-contained-frame');
        assert.deepEqual(await handwriting(page), initial);
        await page.reload(); await entry(page, 'todo').waitFor(); await settle(page);
        assert.deepEqual(await handwriting(page), initial, 'Reload changed geometry metadata');
      });
    }
    const legacyCircle = Array.from({length: 65}, (_, i) => {
      const angle = i * Math.PI * 2 / 64; return [(240 + 65 * Math.cos(angle)) / 1200, (180 + 65 * Math.sin(angle)) / 360];
    });
    for (const shape of ['circle', 'all-edges']) {
      const strokes = shape === 'circle' ? [legacyCircle] : [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]];
      const initial = {version: 1, pages: [Object.fromEntries(keys.map(key => [key, {strokes}]))]};
      await check(size, `legacy ${shape}: original 1200x360 vectors, layout and dimensions preserved`, initial, async page => {
        for (const key of keys) {
          if (shape === 'circle') await circleIsUndeformed(page, key, size, 'legacy-preview');
          else await positionFitsWholeFrame(page, key, initial.pages[0][key], positionCases.at(-1), size, 'legacy-frame');
          await open(page, key);
          const box = await page.locator('#handwritingCanvas').boundingBox();
          assert.ok(Math.abs(box.width / box.height / (1200 / 360) - 1) < .005, 'Legacy editor original aspect changed');
          if (shape === 'circle') await circleIsUndeformed(page, key, size, 'legacy-editor', true);
          assert.deepEqual(await handwriting(page), initial); await close(page);
        }
        await page.setViewportSize({width: 940, height: 720}); await settle(page);
        for (const key of keys) {
          if (shape === 'circle') await circleIsUndeformed(page, key, size, 'legacy-resized-preview');
          else await positionFitsWholeFrame(page, key, initial.pages[0][key], positionCases.at(-1), size, 'legacy-resized-frame');
        }
        assert.deepEqual(await handwriting(page), initial);
        await page.screenshot({path: path.join(pictures, `${size.name}-legacy-${shape}.png`)});
        await page.locator('#saveRecord').click(); await page.waitForFunction(() => !explicitSaveBusy); await page.evaluate(() => flightStorage.flush()); await page.reload(); await entry(page, 'todo').waitFor();
        assert.deepEqual(await handwriting(page), initial, 'Legacy raw points or missing metadata changed after save');
      });
    }
  }
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  await writeFile(path.join(output, 'pixel-metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
  await writeFile(path.join(output, 'new-frames.json'), JSON.stringify(newFrames, null, 2) + '\n');
}
const summary = {passed: results.filter(x => x.passed).length, total: results.length, measuredPixelCases: metrics.length,
  viewports: sizes.map(x => x.name), newCircleFields: 6, newPositionGroups: 18, legacyGroups: 6,
  legacyLetterboxContract: 'Full original canvas, no vector rewriting; width depends on uniform containment when target aspect changes.',
  browserOnly: true, physicalIPadOrPencilTested: false};
await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
assert.equal(results.length, 30, 'Some geometry groups did not execute');
if (results.some(x => !x.passed)) process.exitCode = 1;
