"use strict";

const { BrowserWindow, session } = require("electron");
const crypto = require("node:crypto");
const http = require("node:http");

const PARTITION = "persist:anystl-scraper";
const MAX_IDLE_WINDOWS = 2;
const MAX_ACTIVE_WINDOWS = 8;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// Heavy non-essential resource types and pure ad/telemetry hosts that slow down
// hidden scraper BrowserWindows without helping any site or bot check.
const BLOCKED_RESOURCE_TYPES = new Set(["font", "media"]);
const BLOCKED_TRACKER_HOSTS = [
  "googletagmanager.com",
  "google-analytics.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.com",
  "connect.facebook.net",
  "facebook.com",
  "hotjar.com",
  "clarity.ms",
  "analytics.tiktok.com",
  "ct.pinterest.com",
  "taboola.com",
  "outbrain.com",
  "criteo.com",
  "criteo.net",
  "hs-scripts.com",
  "hs-analytics.net",
  "intercom.io",
  "intercomcdn.com",
  "sentry.io",
  "datadoghq.com",
  "segment.io",
  "segment.com",
  "mixpanel.com",
  "amplitude.com",
  "newrelic.com",
  "nr-data.net",
];

function isBlockedTrackerHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return false;
  for (const blocked of BLOCKED_TRACKER_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function shouldBlockScraperRequest(details) {
  if (process.env.ANYSTL_BRIDGE_ALLOW_ALL_RESOURCES === "1") return false;
  const rtype = normalizeResourceType(details && details.resourceType);
  if (BLOCKED_RESOURCE_TYPES.has(rtype)) return true;
  if (rtype === "mainFrame") return false;
  try {
    const parsed = new URL(String((details && details.url) || ""));
    return isBlockedTrackerHost(parsed.hostname);
  } catch {
    return false;
  }
}

function buildCleanUserAgent() {
  const chrome = process.versions.chrome || "135.0.0.0";
  const osToken =
    process.platform === "win32"
      ? "Windows NT 10.0; Win64; x64"
      : process.platform === "darwin"
        ? "Macintosh; Intel Mac OS X 10_15_7"
        : "X11; Linux x86_64";
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs webContents.executeJavaScript with a hard timeout and aborts early if
 * the main frame navigates away or is destroyed (matching Playwright's
 * "Execution context was destroyed" behavior instead of hanging forever).
 */
function safeExecuteJs(wc, code, timeoutMs = 8_000) {
  if (!wc || wc.isDestroyed()) {
    return Promise.reject(new Error("Page closed"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener("did-start-navigation", onNav);
      wc.removeListener("destroyed", onDestroyed);
      if (err) reject(err);
      else resolve(value);
    };

    const onNav = (_event, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        finish(new Error("Execution context was destroyed by navigation"));
      }
    };
    const onDestroyed = () => finish(new Error("Page closed"));
    const timer = setTimeout(() => {
      finish(new Error(`executeJavaScript timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    wc.on("did-start-navigation", onNav);
    wc.once("destroyed", onDestroyed);

    wc.executeJavaScript(code, true).then(
      (val) => finish(null, val),
      (err) => finish(err),
    );
  });
}

function normalizeResourceType(electronType) {
  if (electronType === "xhr") return "xhr";
  if (electronType === "fetch") return "fetch";
  return electronType || "other";
}

function createScraperWindow(userAgent) {
  const win = new BrowserWindow({
    show: false,
    width: 1920,
    height: 1080,
    useContentSize: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      partition: PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.setUserAgent(userAgent);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  return win;
}

/**
 * Starts a loopback-only authenticated HTTP bridge backed by hidden Electron
 * BrowserWindows so the local Next.js server can scrape headful/bot-checked
 * sites (and run on browserless machines) without Xvfb or Playwright Chromium.
 */
async function startScraperBridge() {
  const token = crypto.randomBytes(24).toString("hex");
  const userAgent = buildCleanUserAgent();
  const ses = session.fromPartition(PARTITION);
  ses.setUserAgent(userAgent);

  /** @type {Map<string, { id: string, win: Electron.BrowserWindow, wcId: number }>} */
  const activePages = new Map();
  /** @type {Electron.BrowserWindow[]} */
  const idleWindows = [];
  /** @type {Array<() => void>} */
  const slotWaiters = [];
  /** @type {Map<number, Array<{ regex: RegExp, resourceTypes: Set<string> | null, captured: Array<{ url: string, resourceType: string }> }>>} */
  const routeHooksByWcId = new Map();

  let closed = false;
  let nextPageSeq = 1;

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    requestHeaders["User-Agent"] = userAgent;
    if (!requestHeaders["Accept-Language"]) {
      requestHeaders["Accept-Language"] = "en-US,en;q=0.9";
    }
    callback({ requestHeaders });
  });

  ses.webRequest.onBeforeRequest((details, callback) => {
    const wcId = details.webContentsId;
    if (typeof wcId === "number") {
      const hooks = routeHooksByWcId.get(wcId);
      if (hooks && hooks.length > 0) {
        const rtype = normalizeResourceType(details.resourceType);
        for (const hook of hooks) {
          if (hook.regex.test(details.url)) {
            if (!hook.resourceTypes || hook.resourceTypes.has(rtype)) {
              hook.captured.push({ url: details.url, resourceType: rtype });
              callback({ cancel: true });
              return;
            }
          }
        }
      }
    }
    if (shouldBlockScraperRequest(details)) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });

  async function acquireWindow() {
    while (activePages.size >= MAX_ACTIVE_WINDOWS && !closed) {
      await new Promise((resolve) => slotWaiters.push(resolve));
    }
    if (closed) throw new Error("Scraper bridge is closed");

    while (idleWindows.length > 0) {
      const candidate = idleWindows.pop();
      if (candidate && !candidate.isDestroyed()) {
        if (candidate.__resetPromise) {
          await candidate.__resetPromise.catch(() => {});
          candidate.__resetPromise = null;
        }
        if (!candidate.isDestroyed()) {
          return candidate;
        }
      }
    }
    return createScraperWindow(userAgent);
  }

  function releaseWindow(win) {
    if (!win || win.isDestroyed()) return;
    if (closed || idleWindows.length >= MAX_IDLE_WINDOWS) {
      try {
        win.destroy();
      } catch {}
      return;
    }
    try {
      win.webContents.stop();
    } catch {}
    win.__resetPromise = win.loadURL("about:blank").catch(() => {});
    idleWindows.push(win);
  }

  function wakeWaiter() {
    const next = slotWaiters.shift();
    if (next) next();
  }

  function getPageOrThrow(pageId) {
    const entry = activePages.get(String(pageId || ""));
    if (!entry || entry.win.isDestroyed()) {
      throw new Error("Scraper page is closed");
    }
    return entry;
  }

  async function handleGoto(entry, { url, waitUntil = "domcontentloaded", timeout = 20_000 }) {
    let parsed;
    try {
      parsed = new URL(String(url || ""));
    } catch {
      throw new Error("Invalid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http and https URLs are allowed");
    }

    const wc = entry.win.webContents;
    try {
      wc.stop();
    } catch {}

    const targetEvent =
      waitUntil === "load"
        ? "did-finish-load"
        : waitUntil === "commit"
          ? "did-navigate"
          : "dom-ready";

    await new Promise((resolve, reject) => {
      let settled = false;
      let started = false;

      const isTargetPage = () => {
        if (!started) return false;
        const cur = wc.getURL() || "";
        return cur !== "" && cur !== "about:blank" && !cur.startsWith("chrome-error://");
      };

      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener("did-start-navigation", onStartNav);
        wc.removeListener("did-navigate", onCommit);
        wc.removeListener("dom-ready", onDomReady);
        wc.removeListener("did-finish-load", onFinishLoad);
        wc.removeListener("did-fail-load", onFailLoad);
        wc.removeListener("destroyed", onDestroyed);
        if (err) reject(err);
        else resolve();
      };

      const onStartNav = (_event, navUrl, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace && navUrl && navUrl !== "about:blank") {
          started = true;
        }
      };
      const onCommit = () => {
        if (targetEvent === "did-navigate" && isTargetPage()) done();
      };
      const onDomReady = () => {
        if ((targetEvent === "dom-ready" || targetEvent === "did-navigate") && isTargetPage()) {
          done();
        }
      };
      const onFinishLoad = () => {
        if (isTargetPage()) done();
      };
      const onFailLoad = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        if (!started && (!validatedURL || validatedURL === "about:blank")) return;
        // ERR_ABORTED (-3) happens normally on redirects or interstitial challenges.
        if (errorCode === -3) return;
        done(new Error(`Navigation failed (${errorCode}): ${errorDescription}`));
      };
      const onDestroyed = () => done(new Error("Page was closed during navigation"));

      const timer = setTimeout(() => {
        done(new Error(`Navigation timed out after ${timeout}ms`));
      }, Math.max(1000, Number(timeout) || 20_000));

      wc.on("did-start-navigation", onStartNav);
      wc.on("did-navigate", onCommit);
      wc.on("dom-ready", onDomReady);
      wc.on("did-finish-load", onFinishLoad);
      wc.on("did-fail-load", onFailLoad);
      wc.once("destroyed", onDestroyed);

      wc.loadURL(parsed.href, { userAgent }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("ERR_ABORTED") || msg.includes("-3")) return;
        done(err);
      });
    });
  }

  async function handleEvaluate(entry, { fnSource, hasArg, arg }) {
    const wc = entry.win.webContents;
    const serializedArg = hasArg ? JSON.stringify(arg) : "";
    const script = `(async () => {
      const __fn = (${fnSource});
      return await __fn(${serializedArg});
    })()`;
    const value = await safeExecuteJs(wc, script, 20_000);
    return { value };
  }

  async function handleWaitLoad(entry, { state = "load", timeout = 15_000 }) {
    const wc = entry.win.webContents;
    const deadline = Date.now() + Math.max(500, Number(timeout) || 15_000);
    while (Date.now() < deadline) {
      if (entry.win.isDestroyed()) throw new Error("Page closed");
      try {
        const ready = await safeExecuteJs(wc, "document.readyState", 3_000);
        if (state === "domcontentloaded") {
          if (ready === "interactive" || ready === "complete") return;
        } else if (ready === "complete") {
          return;
        }
      } catch {
        // page mid-navigation
      }
      await sleep(150);
    }
    throw new Error(`waitForLoadState(${state}) timed out`);
  }

  async function handleWaitSelector(entry, { selector, timeout = 15_000 }) {
    const wc = entry.win.webContents;
    const selJson = JSON.stringify(String(selector || ""));
    const deadline = Date.now() + Math.max(500, Number(timeout) || 15_000);
    while (Date.now() < deadline) {
      if (entry.win.isDestroyed()) throw new Error("Page closed");
      try {
        const found = await safeExecuteJs(wc, `Boolean(document.querySelector(${selJson}))`, 3_000);
        if (found) return;
      } catch {
        // page mid-navigation
      }
      await sleep(150);
    }
    throw new Error(`waitForSelector timed out: ${selector}`);
  }

  async function handleWheel(entry, { dx = 0, dy = 0 }) {
    const wc = entry.win.webContents;
    const x = Number(dx) || 0;
    const y = Number(dy) || 0;
    await safeExecuteJs(
      wc,
      `(() => {
        window.scrollBy(${x}, ${y});
        window.dispatchEvent(new WheelEvent("wheel", { deltaX: ${x}, deltaY: ${y}, bubbles: true }));
      })()`,
      5_000,
    );
  }

  async function handleTextLocator(entry, { action, pattern, flags = "", timeout = 20_000 }) {
    const wc = entry.win.webContents;
    const patJson = JSON.stringify(String(pattern || ""));
    const flagsJson = JSON.stringify(String(flags || ""));
    const doClick = action === "click";
    const deadline = Date.now() + Math.max(500, Number(timeout) || 20_000);

    while (Date.now() < deadline) {
      if (entry.win.isDestroyed()) throw new Error("Page closed");
      try {
        const matched = await safeExecuteJs(
          wc,
          `(() => {
            const re = new RegExp(${patJson}, ${flagsJson});
            const candidates = document.querySelectorAll("button, a, [role='button'], input[type='button'], input[type='submit'], span, div");
            let best = null;
            for (const el of candidates) {
              const text = (el.innerText || el.textContent || "").trim();
              if (!text || !re.test(text)) continue;
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              // Prefer the most specific (smallest text) matching element.
              if (!best || text.length < best.len) {
                best = { el, len: text.length };
              }
            }
            if (!best) return false;
            if (${doClick ? "true" : "false"}) {
              best.el.scrollIntoView({ block: "center" });
              best.el.click();
            }
            return true;
          })()`,
          3_000,
        );
        if (matched) return;
      } catch {
        // page mid-navigation
      }
      await sleep(200);
    }
    throw new Error(`Text locator timed out: /${pattern}/${flags}`);
  }

  async function handleClearCookies({ domainPattern, domainFlags = "" }) {
    const re = domainPattern ? new RegExp(String(domainPattern), String(domainFlags)) : null;
    const cookies = await ses.cookies.get({});
    await Promise.all(
      cookies.map(async (cookie) => {
        const domain = cookie.domain || "";
        if (re && !re.test(domain)) return;
        const cleanHost = domain.replace(/^\./, "");
        if (!cleanHost) return;
        const scheme = cookie.secure ? "https" : "http";
        const cookieUrl = `${scheme}://${cleanHost}${cookie.path || "/"}`;
        await ses.cookies.remove(cookieUrl, cookie.name).catch(() => {});
      }),
    );
  }

  const server = http.createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${token}`;
      if (!timingSafeEqualStr(auth, expected)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      const body = await readJsonBody(req);
      const route = (req.url || "").split("?")[0];

      if (route === "/health") {
        sendJson(res, 200, { ok: true, chrome: process.versions.chrome || "" });
        return;
      }

      if (route === "/page/create") {
        const win = await acquireWindow();
        const pageId = `p${nextPageSeq++}`;
        activePages.set(pageId, { id: pageId, win, wcId: win.webContents.id });
        sendJson(res, 200, { pageId });
        return;
      }

      if (route === "/page/close") {
        const pageId = String(body.pageId || "");
        const entry = activePages.get(pageId);
        if (entry) {
          activePages.delete(pageId);
          routeHooksByWcId.delete(entry.wcId);
          releaseWindow(entry.win);
          wakeWaiter();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/cookies/clear") {
        await handleClearCookies(body);
        sendJson(res, 200, { ok: true });
        return;
      }

      const entry = getPageOrThrow(body.pageId);

      if (route === "/page/goto") {
        await handleGoto(entry, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/page/evaluate") {
        const result = await handleEvaluate(entry, body);
        sendJson(res, 200, result);
        return;
      }

      if (route === "/page/title") {
        sendJson(res, 200, { title: entry.win.webContents.getTitle() || "" });
        return;
      }

      if (route === "/page/content") {
        const content = await safeExecuteJs(
          entry.win.webContents,
          "document.documentElement ? document.documentElement.outerHTML : ''",
          8_000,
        );
        sendJson(res, 200, { content: String(content || "") });
        return;
      }

      if (route === "/page/wait-load") {
        await handleWaitLoad(entry, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/page/wait-selector") {
        await handleWaitSelector(entry, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/page/wheel") {
        await handleWheel(entry, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/page/route") {
        const regex = new RegExp(String(body.pattern || ""), String(body.flags || ""));
        const resourceTypes = Array.isArray(body.resourceTypes)
          ? new Set(body.resourceTypes.map(String))
          : null;
        const hooks = routeHooksByWcId.get(entry.wcId) || [];
        hooks.push({ regex, resourceTypes, captured: [] });
        routeHooksByWcId.set(entry.wcId, hooks);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === "/page/routed-urls") {
        const hooks = routeHooksByWcId.get(entry.wcId) || [];
        const items = [];
        for (const hook of hooks) {
          if (hook.captured.length > 0) {
            items.push(...hook.captured.splice(0, hook.captured.length));
          }
        }
        sendJson(res, 200, { items });
        return;
      }

      if (route === "/page/locator-text") {
        await handleTextLocator(entry, body);
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: `Unknown route: ${route}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  function close() {
    if (closed) return;
    closed = true;
    while (slotWaiters.length > 0) {
      const fn = slotWaiters.shift();
      if (fn) fn();
    }
    for (const entry of activePages.values()) {
      routeHooksByWcId.delete(entry.wcId);
      try {
        if (!entry.win.isDestroyed()) entry.win.destroy();
      } catch {}
    }
    activePages.clear();
    while (idleWindows.length > 0) {
      const win = idleWindows.pop();
      try {
        if (win && !win.isDestroyed()) win.destroy();
      } catch {}
    }
    try {
      server.close();
    } catch {}
  }

  return { url, token, close };
}

module.exports = { startScraperBridge, shouldBlockScraperRequest };
