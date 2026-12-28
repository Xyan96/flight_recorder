import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Use an existing Playwright installation; never download tools or browsers.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const root = path.resolve("restored_webarchive");
const output = path.resolve(process.env.FLIGHT_TEST_OUTPUT_DIR || "build/quick-phrase-tests");
await mkdir(output, { recursive: true });
const server = createServer(async (req, res) => {
  const name = new URL(req.url, "http://localhost").pathname;
  const file = path.resolve(root, name === "/" ? "index.html" : `.${name}`);
  if (!file.startsWith(`${root}${path.sep}`)) return res.writeHead(403).end();
  try {
    const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
    res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
    res.end(await readFile(name === "/app.js" && process.env.FLIGHT_APP_JS_PATH ? process.env.FLIGHT_APP_JS_PATH : file));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [];
let browser;

async function frames(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function keyboard(page, visible, offsetTop = 0) {
  await page.evaluate(({ visible, offsetTop }) => window.testViewport.set(visible, offsetTop), { visible, offsetTop });
  await frames(page);
}

async function values(page) {
  return page.locator(".comm-note").evaluateAll(notes => notes.map(note => note.value));
}

async function owner(page) {
  return page.evaluate(() => [...document.querySelectorAll(".comm-note")].indexOf(document.activeElement));
}

async function focus(page, row) {
  await page.locator(".comm-note").nth(row).focus();
  await keyboard(page, true);
}

async function phrase(page, value) {
  await page.locator(".phrase-button").filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).tap();
}

async function check(size, name, action) {
  const context = await browser.newContext({ viewport: size.viewport, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors = [];
  const network = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    if (!route.request().url().startsWith(`${origin}/`)) {
      network.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  await page.addInitScript(() => {
    // A controllable VisualViewport models software-keyboard resize/pan events.
    // It does not claim to reproduce iPadOS's native keyboard or hit testing.
    let visible = false;
    let top = 0;
    Object.defineProperties(window.visualViewport, {
      height: { get: () => window.innerHeight - (visible ? 360 : 0) },
      offsetTop: { get: () => top },
    });
    window.testViewport = {
      set(keyboardVisible, offsetTop) {
        visible = keyboardVisible;
        top = offsetTop;
        window.visualViewport.dispatchEvent(new Event("resize"));
        window.visualViewport.dispatchEvent(new Event("scroll"));
      },
    };
    window.testFocusOuts = 0;
    window.testOutsideClicks = 0;
    document.addEventListener("focusout", event => {
      if (event.target.matches(".comm-note")) window.testFocusOuts += 1;
    });
    document.addEventListener("click", event => {
      if (event.target.matches("input, textarea, button") && !event.target.closest("#quickPhraseDock")) window.testOutsideClicks += 1;
    });
  });
  try {
    await page.goto(`${origin}/?local=1&smoke=1`); await page.waitForFunction(() => document.documentElement.dataset.storageReady === "true");
    await page.locator(".comm-note").nth(7).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("flight-log-record-archive-v1")), null);
    await action(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(network, []);
    results.push({ size: size.name, test: name, passed: true });
    console.log(`PASS ${size.name}: ${name}`);
  } catch (error) {
    results.push({ size: size.name, test: name, passed: false, error: error.message });
    console.error(`FAIL ${size.name}: ${name}: ${error.message}`);
    if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await page.screenshot({ path: path.join(output, `${size.name}-${results.length}-failure.png`) });
  } finally { await context.close(); }
}

try {
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  const sizes = [
    { name: "portrait-full", viewport: { width: 820, height: 1180 } },
    { name: "landscape-full", viewport: { width: 1180, height: 820 } },
    { name: "windowed", viewport: { width: 620, height: 900 } },
  ];
  for (const size of sizes) {
    await check(size, "toolbar gaps and padding cannot expose underlying rows", async page => {
      await focus(page, 1);
      const up = await page.locator('[data-phrase="↑"]').boundingBox();
      const down = await page.locator('[data-phrase="↓"]').boundingBox();
      const points = [
        { x: (up.x + up.width + down.x) / 2, y: down.y + down.height / 2 },
        { x: down.x + down.width / 2, y: down.y - 4 },
        { x: down.x + down.width / 2, y: down.y + down.height + 4 },
      ];
      await page.evaluate(() => {
        window.testGapTarget = null;
        document.querySelector("#quickPhraseDock").addEventListener("touchstart", event => {
          window.testGapTarget = event.target.closest(".phrase-button")?.dataset.phrase || null;
        }, true);
      });
      for (const point of points) {
        for (let tap = 0; tap < 2; tap += 1) {
          const before = await values(page);
          await page.touchscreen.tap(point.x, point.y);
          // Chromium can adjust a near-edge touch to its nearest button. Both
          // genuine surface taps and adjusted button taps must retain the owner.
          const target = await page.evaluate(() => window.testGapTarget);
          assert.equal(await owner(page), 1, "surface touches must keep the original cell focused");
          assert.equal(await page.locator("#quickPhraseDock").isVisible(), true);
          if (!target) assert.deepEqual(await values(page), before, "a real gap must insert nothing");
        }
      }
      await phrase(page, "↓");
      const after = await values(page);
      assert.ok(after[1].endsWith("↓"));
      for (const row of [0, 2, 3, 4, 5, 6, 7]) assert.equal(after[row], "");
    });

    await check(size, "horizontal toolbar swipes retain focus and insert nothing", async page => {
      await focus(page, 3);
      const rect = await page.locator('[data-phrase="DR"]').boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x - 160, y: point.y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const scroll = await page.locator("#quickPhraseDock").evaluate(el => ({ left: el.scrollLeft, overflow: el.scrollWidth > el.clientWidth }));
      if (scroll.overflow) assert.ok(scroll.left > 0, "cancelled native touch must retain manual horizontal scrolling");
      assert.deepEqual(await values(page), Array(8).fill(""));
      assert.equal(await owner(page), 3);
      await phrase(page, "QNH");
      assert.equal((await values(page))[3], "QNH ");
      await cdp.detach();
    });

    await check(size, "a later row selection survives queued animation frames", async page => {
      await focus(page, 3);
      await page.evaluate(() => {
        document.querySelector('[data-phrase="HD"]').click();
        document.querySelectorAll(".comm-note")[0].focus();
      });
      await frames(page);
      assert.equal(await owner(page), 0, "old shortcut must not refocus row 4");
      await phrase(page, "RP");
      assert.deepEqual(await values(page), ["RP ", "", "", "HD ", "", "", "", ""]);
    });

    await check(size, "rows 1, 4, 8 keep rapid shortcuts and keyboard modes", async page => {
      for (const row of [0, 3, 7]) {
        await focus(page, row);
        const outside = await page.evaluate(() => window.testOutsideClicks);
        const before = await page.evaluate(() => window.testFocusOuts);
        await phrase(page, "RCD");
        await phrase(page, "HSO");
        assert.equal(await page.evaluate(() => window.testFocusOuts), before, "unchanged text mode must not blur");
        await phrase(page, "HD");
        const numeric = await page.evaluate(() => window.testFocusOuts);
        for (const key of ["↑", "↓", "RWY"]) await phrase(page, key);
        assert.equal(await page.evaluate(() => window.testFocusOuts), numeric, "unchanged numeric mode must not blur");
        assert.equal(await page.locator(".comm-note").nth(row).getAttribute("inputmode"), "numeric");
        await phrase(page, "RP");
        assert.equal(await owner(page), row);
        assert.equal(await page.locator(".comm-note").nth(row).getAttribute("inputmode"), "text");
        assert.equal((await values(page))[row], "RCD HSO HD ↑ ↓ RWY RP ");
        assert.equal(await page.evaluate(() => window.testOutsideClicks), outside, "shortcut touches must not click underlying fields");
      }
      const all = await values(page);
      for (const row of [1, 2, 4, 5, 6]) assert.equal(all[row], "");
    });

    await check(size, "keyboard visibility, pan and scroll retain the selected cell", async page => {
      await page.locator(".comm-note").nth(7).focus();
      assert.equal(await page.locator("#quickPhraseDock").isVisible(), false);
      await keyboard(page, true, 140);
      assert.equal(await page.locator("#quickPhraseDock").isVisible(), true);
      await phrase(page, "HSO");
      await keyboard(page, false);
      assert.equal(await page.locator("#quickPhraseDock").isVisible(), false);
      await keyboard(page, true, 90);
      await page.locator("#checkRows").evaluate(el => { el.scrollTop = 80; el.dispatchEvent(new Event("scroll")); });
      await phrase(page, "RCD");
      assert.equal(await owner(page), 7);
      assert.equal((await values(page))[7], "HSO RCD ");
      await page.locator("#todo").focus();
      await keyboard(page, true);
      assert.equal(await page.locator("#quickPhraseDock").isVisible(), false);
    });

    await check(size, "viewport events during a mode switch do not drop the dock", async page => {
      await focus(page, 3);
      const hiddenDuringBlur = await page.evaluate(() => {
        const note = document.querySelectorAll(".comm-note")[3];
        let hidden;
        note.addEventListener("blur", () => {
          window.visualViewport.dispatchEvent(new Event("resize"));
          hidden = document.querySelector("#quickPhraseDock").hidden;
        }, { once: true });
        document.querySelector('[data-phrase="HD"]').click();
        return hidden;
      });
      assert.equal(hiddenDuringBlur, false);
      await frames(page);
      assert.equal(await owner(page), 3);
      assert.equal(await page.locator("#quickPhraseDock").isVisible(), true);
    });

    await check(size, "cancelled scrolling and a mid-touch row change cannot insert", async page => {
      await focus(page, 3);
      const cdp = await page.context().newCDPSession(page);
      const button = page.locator('[data-phrase="HSO"]');
      const rect = await button.boundingBox();
      const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x + 16, y: point.y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      assert.equal((await values(page))[3], "", "a drag must not activate its starting shortcut");
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await page.locator(".comm-note").nth(7).focus();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      assert.deepEqual(await values(page), Array(8).fill(""), "a gesture must not transfer to a new owner");
      assert.equal(await owner(page), 7);
      await cdp.detach();
    });

    await check(size, "touch click deduplication, caret, saved records and reload", async page => {
      await page.locator("#flightNo").fill("9876");
      await page.locator("#aircraftNo").fill("9988");
      await page.locator("#dateUtc").fill("2099-12-30");
      await page.locator(".comm-note").nth(0).fill("ROW1");
      await page.locator(".comm-note").nth(7).fill("ROW8");
      await page.locator(".comm-note").nth(3).fill("TEST SUFFIX");
      await page.locator(".comm-note").nth(3).evaluate(note => note.setSelectionRange(0, 4));
      await keyboard(page, true);
      await phrase(page, "HSO");
      const expected = await values(page);
      assert.equal(expected[3], " HSO  SUFFIX");
      await page.locator('[data-phrase="HSO"]').dispatchEvent("click");
      assert.deepEqual(await values(page), expected, "synthetic click after touch must not duplicate");
      await page.locator("#saveRecord").click(); await page.waitForFunction(() => !explicitSaveBusy);
      await page.locator(".comm-note").nth(3).fill("UNSAVED TEST");
      await page.locator("#openArchive").click();
      await page.locator("#archiveDate").fill("2099-12-30");
      await page.locator("#archiveFlightNo").fill("9876");
      await page.locator("#searchArchive").click();
      await page.getByRole("button", { name: "载入", exact: true }).click(); await page.locator("#archivePanel").waitFor({state:"hidden"});
      assert.deepEqual(await values(page), expected);
      await page.reload();
      await page.locator(".comm-note").nth(7).waitFor();
      assert.deepEqual(await values(page), expected);
      assert.equal(await page.locator("#flightNo").inputValue(), "9876");
      if (process.env.FLIGHT_TEST_NO_SCREENSHOTS !== "1") await page.screenshot({ path: path.join(output, `${size.name}-saved.png`) });
    });
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, "results.json"), JSON.stringify(results, null, 2));
}

const failures = results.filter(result => !result.passed);
console.log(`${results.length - failures.length}/${results.length} quick phrase regressions passed (mocked software keyboard).`);
if (failures.length) process.exitCode = 1;
