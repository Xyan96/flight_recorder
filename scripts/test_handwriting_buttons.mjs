import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const root = path.resolve('restored_webarchive');
const output = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || 'build/handwriting-button-tests');
const pictures = path.resolve('output/playwright/H5-buttons');
await mkdir(output, {recursive: true}); await mkdir(pictures, {recursive: true});
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const filename = path.resolve(root, pathname === '/' ? 'index.html' : '.' + pathname);
  if (!filename.startsWith(root + path.sep)) return res.writeHead(403).end();
  try {
    res.setHeader('Content-Type', ({'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json'})[path.extname(filename)] || 'application/octet-stream');
    res.end(await readFile(filename));
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve, reject) => {server.on('error', reject); server.listen(0, '127.0.0.1', resolve);});
const origin = `http://127.0.0.1:${server.address().port}`;
const sizes = [{name: 'portrait', width: 820, height: 1180}, {name: 'landscape', width: 1180, height: 820}, {name: 'windowed', width: 620, height: 900}];
const types = ['pen', 'touch', 'mouse'];
const results = [];
let browser, pointerSerial = 700;
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const ink = page => page.evaluate(() => JSON.parse(flightStorage.getItem('flight-log-pwa-v1')).handwriting?.pages?.[0]?.['comm-note-1']?.strokes || []);
const count = page => page.evaluate(() => window.__H5Buttons.persists);
const reset = page => page.evaluate(() => {window.__H5Buttons.persists = 0;});
const open = async page => {await page.locator('[data-ink-key="comm-note-1"]').click(); await page.locator('#handwritingEditor').waitFor({state: 'visible'});};
const isOpen = page => page.locator('#handwritingEditor').evaluate(dialog => dialog.open);
async function center(page, selector) {const b = await page.locator(selector).boundingBox(); assert.ok(b); return {x: b.x + b.width / 2, y: b.y + b.height / 2};}

// Native Chromium/CDP events check generated click compatibility. This cannot
// reproduce WKWebView/Pencil hardware delivery or palm rejection on an iPad.
async function nativePath(page, type, points) {
  if (type === 'mouse') {
    await page.mouse.move(points[0].x, points[0].y); await page.mouse.down();
    for (const p of points.slice(1)) await page.mouse.move(p.x, p.y, {steps: 3});
    await page.mouse.up();
  } else {
    const cdp = await page.context().newCDPSession(page);
    try {
      if (type === 'touch') {
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{...points[0], id: 11}]});
        for (const p of points.slice(1)) await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{...p, id: 11}]});
        await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      } else {
        await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', ...points[0], button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: .5});
        for (const p of points.slice(1)) await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...p, button: 'left', buttons: 1, pointerType: 'pen', force: .5});
        await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', ...points.at(-1), button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen', force: 0});
      }
    } finally {await cdp.detach();}
  }
  await settle(page);
}
const nativeTap = async (page, selector, type) => nativePath(page, type, [await center(page, selector)]);
async function draw(page, type, offset = 0) {
  const b = await page.locator('#handwritingCanvas').boundingBox();
  await nativePath(page, type, [{x: b.x + b.width * .15, y: b.y + b.height * (.3 + offset)}, {x: b.x + b.width * .35, y: b.y + b.height * (.6 + offset)}, {x: b.x + b.width * .65, y: b.y + b.height * (.35 + offset)}]);
  const capture = await page.locator('#handwritingCanvas').evaluate(canvas => ({id: window.__H5Buttons.lastCanvasPointerId, captured: canvas.hasPointerCapture(window.__H5Buttons.lastCanvasPointerId)}));
  assert.ok(Number.isInteger(capture.id), 'Native canvas pointer was not delivered');
  assert.equal(capture.captured, false, 'Canvas retained pointer capture after release');
}
async function prepareInk(page, type) {await open(page); await draw(page, type); await draw(page, type, .1); assert.equal((await ink(page)).length, 2); await reset(page);}

// Dispatch pointer events without a synthesized click, including the WebKit
// retarget case where coordinates hit a button but event.target is the canvas.
async function pointerTap(page, selector, type, options = {}) {
  const point = await center(page, selector), id = ++pointerSerial;
  await page.evaluate(({selector, type, point, id, options}) => {
    const button = document.querySelector(selector);
    const target = options.retarget ? document.querySelector('#handwritingCanvas') : button;
    const base = {bubbles: true, cancelable: true, pointerId: id, pointerType: type, isPrimary: !options.secondary, button: 0, buttons: 1, clientX: point.x, clientY: point.y};
    target.dispatchEvent(new PointerEvent('pointerdown', base));
    if (options.drag) target.dispatchEvent(new PointerEvent('pointermove', {...base, clientX: point.x + 90, clientY: point.y + 60}));
    if (options.cancel) target.dispatchEvent(new PointerEvent('pointercancel', {...base, buttons: 0}));
    if (options.lostCapture) target.dispatchEvent(new PointerEvent('lostpointercapture', {...base, buttons: 0}));
    target.dispatchEvent(new PointerEvent('pointerup', {...base, buttons: 0, clientX: point.x + (options.drag ? 90 : 0), clientY: point.y + (options.drag ? 60 : 0)}));
  }, {selector, type, point, id, options});
  await settle(page);
}
async function compatClick(page, selector, detail = 1) {
  const b = await page.locator(selector).boundingBox();
  const point = b ? {x: b.x + b.width / 2, y: b.y + b.height / 2} : {x: 0, y: 0};
  await page.locator(selector).dispatchEvent('click', {bubbles: true, cancelable: true, detail, clientX: point.x, clientY: point.y});
  await settle(page);
}
async function actionOnce(page, selector, action, expectedInk, closed = false) {
  await reset(page); await action();
  assert.equal(await count(page), 1, `${selector}: action did not persist exactly once`);
  assert.deepEqual(await ink(page), expectedInk, `${selector}: wrong stroke result`);
  assert.equal(await isOpen(page), !closed, `${selector}: unexpected dialog state`);
  await compatClick(page, selector);
  assert.equal(await count(page), 1, `${selector}: compatibility click repeated action`);
  assert.deepEqual(await ink(page), expectedInk);
  assert.equal(await isOpen(page), !closed);
}
async function check(size, name, run) {
  const context = await browser.newContext({viewport: {width: size.width, height: size.height}, deviceScaleFactor: 2, hasTouch: true, isMobile: true});
  const page = await context.newPage(), errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {if (route.request().url().startsWith(origin + '/')) return route.continue(); external.push(route.request().url()); return route.abort();});
  await page.addInitScript(() => {
    window.__H5Buttons = {persists: 0, underlyingClicks: 0, lastCanvasPointerId: null};
    let factory;
    Object.defineProperty(window, 'createFlightHandwriting', {configurable: true, get: () => factory, set: fn => {
      factory = options => fn({...options, persist: (...args) => {window.__H5Buttons.persists++; return options.persist(...args);}});
    }});
    localStorage.setItem('flight-log-pwa-v1', JSON.stringify({common: {flightNo: '9873', dateUtc: '2099-12-23'}, pages: [{}], currentPage: 0}));
    document.addEventListener('pointerdown', event => {if (event.target.id === 'handwritingCanvas') window.__H5Buttons.lastCanvasPointerId = event.pointerId;}, true);
    document.addEventListener('click', event => {
      if (!event.target.closest('#handwritingEditor, .handwriting-entry') && event.target.closest('button, input, textarea, select')) window.__H5Buttons.underlyingClicks++;
    }, true);
  });
  try {
    await page.goto(origin + '/?local=1&smoke=1'); await page.waitForFunction(() => document.documentElement.dataset.storageReady === 'true'); await page.locator('[data-ink-key="comm-note-7"]').waitFor();
    await run(page);
    assert.equal(await page.evaluate(() => window.__H5Buttons.underlyingClicks), 0, 'Input pierced the modal to an underlying control');
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    results.push({size: size.name, test: name, passed: true}); console.log('PASS ' + size.name + ': ' + name);
  } catch (error) {
    results.push({size: size.name, test: name, passed: false, error: error.stack}); console.error('FAIL ' + size.name + ': ' + name + ': ' + error.message);
    await page.screenshot({path: path.join(pictures, `${size.name}-${results.length}-failure.png`)});
  } finally {await context.close();}
}

try {
  browser = await chromium.launch({headless: true, chromiumSandbox: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
  for (const size of sizes) {
    for (const type of types) {
      await check(size, `${type}: native undo clear restore save, compatible click exactly once`, async page => {
        await prepareInk(page, type); const first = (await ink(page)).slice(0, 1);
        await actionOnce(page, '#undoHandwriting', () => nativeTap(page, '#undoHandwriting', type), first);
        await actionOnce(page, '#clearHandwriting', () => nativeTap(page, '#clearHandwriting', type), []);
        await actionOnce(page, '#undoHandwriting', () => nativeTap(page, '#undoHandwriting', type), first);
        await page.screenshot({path: path.join(pictures, `${size.name}-${type}-native-buttons.png`)});
        await actionOnce(page, '#collapseHandwriting', () => nativeTap(page, '#collapseHandwriting', type), first, true);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.inkKey), 'comm-note-1');
      });
      await check(size, `${type}: pointer-only button activation, no synthesized click required`, async page => {
        await prepareInk(page, type); const first = (await ink(page)).slice(0, 1);
        await actionOnce(page, '#undoHandwriting', () => pointerTap(page, '#undoHandwriting', type), first);
        await actionOnce(page, '#clearHandwriting', () => pointerTap(page, '#clearHandwriting', type), []);
        await actionOnce(page, '#collapseHandwriting', () => pointerTap(page, '#collapseHandwriting', type), [], true);
      });
      await check(size, `${type}: drag cancel lost-capture secondary and disabled do not activate`, async page => {
        await open(page); assert.equal(await page.locator('#undoHandwriting').isDisabled(), true); assert.equal(await page.locator('#clearHandwriting').isDisabled(), true); await reset(page);
        await nativeTap(page, '#undoHandwriting', type); await nativeTap(page, '#clearHandwriting', type); assert.equal(await count(page), 0); assert.deepEqual(await ink(page), []);
        await draw(page, type); await draw(page, type, .1); const original = await ink(page); await reset(page);
        for (const options of [{drag: true}, {cancel: true}, {lostCapture: true}]) {
          await pointerTap(page, '#undoHandwriting', type, options); await compatClick(page, '#undoHandwriting');
          assert.equal(await count(page), 0, 'Canceled/moved pointer activated undo'); assert.deepEqual(await ink(page), original); assert.equal(await isOpen(page), true);
        }
        await pointerTap(page, '#clearHandwriting', type, {secondary: true}); assert.equal(await count(page), 0); assert.deepEqual(await ink(page), original);
      });
      await check(size, `${type}: canvas-retargeted button coordinates act without ink or double activation`, async page => {
        await prepareInk(page, type); const first = (await ink(page)).slice(0, 1);
        await actionOnce(page, '#undoHandwriting', () => pointerTap(page, '#undoHandwriting', type, {retarget: true}), first);
        await actionOnce(page, '#clearHandwriting', () => pointerTap(page, '#clearHandwriting', type, {retarget: true}), []);
        await actionOnce(page, '#collapseHandwriting', () => pointerTap(page, '#collapseHandwriting', type, {retarget: true}), [], true);
      });
    }
    await check(size, 'keyboard/detail-zero click remains available after pen activation', async page => {
      await prepareInk(page, 'pen'); const first = (await ink(page)).slice(0, 1);
      await actionOnce(page, '#undoHandwriting', () => nativeTap(page, '#undoHandwriting', 'pen'), first);
      await reset(page); await compatClick(page, '#undoHandwriting', 0); assert.equal(await count(page), 1); assert.deepEqual(await ink(page), []);
      await draw(page, 'pen'); const restored = await ink(page); await reset(page);
      await page.locator('#clearHandwriting').focus(); await page.keyboard.press('Enter'); await settle(page); assert.equal(await count(page), 1); assert.deepEqual(await ink(page), []);
      await reset(page); await page.locator('#undoHandwriting').focus(); await page.keyboard.press('Space'); await settle(page); assert.equal(await count(page), 1); assert.deepEqual(await ink(page), restored);
      await reset(page); await page.locator('#collapseHandwriting').focus(); await page.keyboard.press('Enter'); await settle(page); assert.equal(await count(page), 1); assert.equal(await isOpen(page), false);
    });
    await check(size, 'backdrop pen touch mouse taps never collapse or change ink', async page => {
      await prepareInk(page, 'pen'); const original = await ink(page); await reset(page);
      for (const type of types) {await nativePath(page, type, [{x: 1, y: 1}]); assert.equal(await isOpen(page), true); assert.deepEqual(await ink(page), original); assert.equal(await count(page), 0);}
    });
  }
} finally {
  if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
}
const passed = results.filter(result => result.passed).length;
console.log(`${passed}/${results.length} handwriting button checks passed.`);
assert.ok(results.length === 42 && passed === results.length, 'Handwriting button regression failed');
