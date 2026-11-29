import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { chromium } from "playwright";
import { setTestEnv } from "./helpers.mjs";

const require = createRequire(import.meta.url);
const buildDir = process.env.ANYSTL_TEST_BUILD;
const browserMod = require(path.join(buildDir, "browser.js"));
const electronBrowserMod = require(path.join(buildDir, "electronBrowser.js"));

async function startMockBridge(expectedToken) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    calls.push({ url: req.url, body });

    const reply = (data) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    switch (req.url) {
      case "/page/create":
        return reply({ pageId: "p1" });
      case "/page/goto":
      case "/page/wait-load":
      case "/page/wait-selector":
      case "/page/wheel":
      case "/page/route":
      case "/page/locator-text":
      case "/page/close":
      case "/cookies/clear":
        return reply({ ok: true });
      case "/page/title":
        return reply({ title: "Mock 3D Page" });
      case "/page/content":
        return reply({ content: "<html><title>Mock 3D Page</title></html>" });
      case "/page/evaluate":
        return reply({ value: { echoed: body.arg ?? null, hasArg: body.hasArg } });
      case "/page/routed-urls":
        return reply({ items: [] });
      default:
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("hasElectronBridge and hasHeadfulBrowser respond to bridge env and scraper engine", (t) => {
  setTestEnv(t, "ANYSTL_XVFB_DISPLAY", undefined);
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_URL", undefined);
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_TOKEN", undefined);
  setTestEnv(t, "ANYSTL_SCRAPER_ENGINE", undefined);

  assert.equal(electronBrowserMod.hasElectronBridge(), false);
  assert.equal(browserMod.hasHeadfulBrowser(), false);

  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_URL", "http://127.0.0.1:41234");
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_TOKEN", "secret-token");
  assert.equal(electronBrowserMod.hasElectronBridge(), true);
  assert.equal(browserMod.hasHeadfulBrowser(), true);

  setTestEnv(t, "ANYSTL_SCRAPER_ENGINE", "playwright");
  assert.equal(browserMod.hasHeadfulBrowser(), false);
});

test("getHeadfulContext uses the Electron bridge without Xvfb and drives all Page methods", async (t) => {
  const token = "bridge-test-token";
  const bridge = await startMockBridge(token);
  t.after(() => bridge.close());

  setTestEnv(t, "ANYSTL_XVFB_DISPLAY", undefined);
  setTestEnv(t, "ANYSTL_SCRAPER_ENGINE", "auto");
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_URL", bridge.url);
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_TOKEN", token);
  const launch = t.mock.method(chromium, "launch", async () => {
    throw new Error("Should not launch Playwright for headful when Electron bridge is active");
  });

  const ctx = await browserMod.getHeadfulContext();
  const page = await ctx.newPage();
  await page.goto("https://example.test/models", { waitUntil: "domcontentloaded", timeout: 10_000 });
  assert.equal(await page.title(), "Mock 3D Page");
  assert.match(await page.content(), /Mock 3D Page/);
  const evaluated = await page.evaluate((sel) => sel, ".card");
  assert.deepEqual(evaluated, { echoed: ".card", hasArg: true });
  await page.waitForLoadState("load", { timeout: 5_000 });
  await page.waitForSelector(".card", { timeout: 5_000 });
  await page.mouse.wheel(0, 1200);
  await page.context().clearCookies({ domain: /(^|\.)example\.test$/ });
  await page.close();

  assert.equal(launch.mock.callCount(), 0);
  const routes = bridge.calls.map((c) => c.url);
  assert.deepEqual(routes, [
    "/page/create",
    "/page/goto",
    "/page/title",
    "/page/content",
    "/page/evaluate",
    "/page/wait-load",
    "/page/wait-selector",
    "/page/wheel",
    "/cookies/clear",
    "/page/close",
  ]);
});

test("getSharedContext uses Electron bridge by default when available without launching Playwright", async (t) => {
  const token = "default-electron-token";
  const bridge = await startMockBridge(token);
  t.after(() => bridge.close());

  setTestEnv(t, "ANYSTL_SCRAPER_ENGINE", "auto");
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_URL", bridge.url);
  setTestEnv(t, "ANYSTL_ELECTRON_BRIDGE_TOKEN", token);
  const launch = t.mock.method(chromium, "launch", async () => {
    throw new Error("Should not launch Playwright when Electron bridge is active");
  });

  const ctx = await browserMod.getSharedContext();
  const page = await ctx.newPage();
  assert.equal(await page.title(), "Mock 3D Page");
  await page.close();

  assert.equal(launch.mock.callCount(), 0);
  assert.deepEqual(
    bridge.calls.map((c) => c.url),
    ["/page/create", "/page/title", "/page/close"],
  );
});

test("scraperBridge blocks fonts, media, and ad/analytics trackers while allowing site and bot-check traffic", (t) => {
  const { shouldBlockScraperRequest } = require(path.resolve("desktop/scraperBridge.cjs"));

  assert.equal(shouldBlockScraperRequest({ resourceType: "font", url: "https://makerworld.com/font.woff2" }), true);
  assert.equal(shouldBlockScraperRequest({ resourceType: "media", url: "https://cdn.example.com/promo.mp4" }), true);
  assert.equal(shouldBlockScraperRequest({ resourceType: "script", url: "https://www.googletagmanager.com/gtm.js" }), true);
  assert.equal(shouldBlockScraperRequest({ resourceType: "xhr", url: "https://o123.ingest.sentry.io/api/1/envelope/" }), true);
  assert.equal(browserMod.shouldBlockBrowserRequest("font", "https://makerworld.com/font.woff2"), true);
  assert.equal(browserMod.shouldBlockBrowserRequest("script", "https://www.googletagmanager.com/gtm.js"), true);
  assert.equal(browserMod.shouldBlockBrowserRequest("document", "https://www.yeggi.com/q/vase/"), false);
  assert.equal(browserMod.shouldBlockBrowserRequest("script", "https://challenges.cloudflare.com/turnstile/v0/api.js"), false);

  assert.equal(shouldBlockScraperRequest({ resourceType: "mainFrame", url: "https://www.cgtrader.com/search?keywords=vase" }), false);
  assert.equal(shouldBlockScraperRequest({ resourceType: "script", url: "https://challenges.cloudflare.com/turnstile/v0/api.js" }), false);
  assert.equal(shouldBlockScraperRequest({ resourceType: "subFrame", url: "https://geo.captcha-delivery.com/captcha/" }), false);
  assert.equal(shouldBlockScraperRequest({ resourceType: "image", url: "https://media.cgtrader.com/thumb.jpg" }), false);

  setTestEnv(t, "ANYSTL_BRIDGE_ALLOW_ALL_RESOURCES", "1");
  assert.equal(shouldBlockScraperRequest({ resourceType: "font", url: "https://makerworld.com/font.woff2" }), false);
});

test("waitPastChallenge recognizes WAF/captcha DOM markers instead of returning empty", async () => {
  assert.equal(browserMod.CHALLENGE_TITLE.test("Attention Required! | Cloudflare"), true);
  assert.equal(browserMod.CHALLENGE_TITLE.test("Verify you are human"), true);
  assert.equal(browserMod.CHALLENGE_TITLE.test("3D Models - CGTrader"), false);

  const fakePage = {
    async evaluate() {
      return { found: false, title: "3D Models", complete: true, hasChallenge: true };
    },
    async title() {
      return "3D Models";
    },
    async waitForTimeout() {},
  };

  await assert.rejects(
    browserMod.waitPastChallenge(fakePage, ".card", 100),
    /blocked by the site's bot check/i,
  );
});
