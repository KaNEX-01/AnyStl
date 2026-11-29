import { existsSync } from "node:fs";
import type { Browser, BrowserContext, Page } from "playwright";
import { getElectronContext, hasElectronBridge } from "./electronBrowser";

let browserInstance: Browser | null = null;
let contextInstance: BrowserContext | null = null;

function scraperEngine(): "auto" | "electron" | "playwright" {
  const raw = process.env.ANYSTL_SCRAPER_ENGINE?.trim().toLowerCase();
  if (raw === "electron" || raw === "playwright") return raw;
  return "auto";
}

/** True when a headful (Electron hidden BrowserWindow or Xvfb) browser backend is available. */
export function hasHeadfulBrowser(): boolean {
  const engine = scraperEngine();
  if (engine === "playwright") return Boolean(process.env.ANYSTL_XVFB_DISPLAY);
  return hasElectronBridge() || Boolean(process.env.ANYSTL_XVFB_DISPLAY);
}

const LAUNCH_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-blink-features=AutomationControlled",
  "--disable-infobars",
  "--window-size=1920,1080",
];

const LINUX_SYSTEM_BROWSERS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/brave",
  "/usr/bin/brave-browser",
  "/usr/bin/microsoft-edge",
];

async function loadPlaywrightChromium() {
  const pw = await import("playwright");
  return pw.chromium;
}

async function launchChromium(options?: {
  headless?: boolean;
  args?: string[];
  env?: Record<string, string>;
}): Promise<Browser> {
  const chromium = await loadPlaywrightChromium();
  const headless = options?.headless ?? true;
  const args = options?.args ?? LAUNCH_ARGS;
  const env = options?.env;
  // Prefer Playwright's full Chromium ("new headless") build; fall back to
  // system Chrome, Edge or Chromium when Playwright's browser is not installed.
  const channels: Array<"chromium" | "chrome" | "msedge"> = ["chromium", "chrome", "msedge"];
  let lastErr: unknown;
  for (const channel of channels) {
    try {
      return await chromium.launch({
        channel,
        headless,
        // Don't advertise that the browser is being automated.
        ignoreDefaultArgs: ["--enable-automation"],
        args,
        ...(env ? { env } : {}),
      });
    } catch (err) {
      lastErr = err;
    }
  }
  if (process.platform === "linux") {
    for (const executablePath of LINUX_SYSTEM_BROWSERS) {
      if (!existsSync(/*turbopackIgnore: true*/ executablePath)) continue;
      try {
        return await chromium.launch({
          executablePath,
          headless,
          ignoreDefaultArgs: ["--enable-automation"],
          args,
          ...(env ? { env } : {}),
        });
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr;
}

async function getBrowser(): Promise<Browser> {
  if (browserInstance && browserInstance.isConnected()) {
    return browserInstance;
  }
  contextInstance = null;
  browserInstance = await launchChromium();
  return browserInstance;
}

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

/** True for non-essential resources (fonts, media, ad/analytics trackers) safe to drop during scraping. */
export function shouldBlockBrowserRequest(resourceType: string, url: string): boolean {
  if (process.env.ANYSTL_BRIDGE_ALLOW_ALL_RESOURCES === "1") return false;
  if (BLOCKED_RESOURCE_TYPES.has(resourceType)) return true;
  if (resourceType === "document") return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return BLOCKED_TRACKER_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return false;
  }
}

/** Create a context that looks like a regular desktop Chrome. */
async function createStealthContext(browser: Browser): Promise<BrowserContext> {
  // Claim the real Chrome version so the user agent matches the engine.
  // Deliberately no faked navigator properties or timezone: bot checks look
  // for exactly those inconsistencies, and the real values pass fine.
  const major = browser.version().split(".")[0];
  const osToken =
    process.platform === "win32"
      ? "Windows NT 10.0; Win64; x64"
      : process.platform === "darwin"
        ? "Macintosh; Intel Mac OS X 10_15_7"
        : "X11; Linux x86_64";
  const context = await browser.newContext({
    userAgent: `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    viewport: { width: 1920, height: 1080 },
    locale: "en-US",
  });
  if (typeof context.route === "function") {
    await context.route("**/*", (route) => {
      const req = route.request();
      if (shouldBlockBrowserRequest(req.resourceType(), req.url())) {
        return route.abort();
      }
      return route.continue();
    });
  }
  return context;
}

let headfulBrowser: Browser | null = null;
let headfulContext: BrowserContext | null = null;

/**
 * A regular, non-headless Chromium for sites whose bot check (DataDome) rejects
 * headless browsers. In Electron desktop mode, uses the hidden BrowserWindow
 * bridge directly (works on Windows, Linux, and macOS without Xvfb). Otherwise
 * runs on the invisible Xvfb display started by the CLI launcher.
 */
export async function getHeadfulContext(): Promise<BrowserContext> {
  const engine = scraperEngine();
  if (engine !== "playwright" && hasElectronBridge()) {
    return getElectronContext();
  }
  const display = process.env.ANYSTL_XVFB_DISPLAY;
  if (!display) {
    throw new Error("needs a virtual display (install Xvfb, e.g. the xorg-server-xvfb package)");
  }
  if (!headfulBrowser || !headfulBrowser.isConnected()) {
    headfulContext = null;
    headfulBrowser = await launchChromium({
      headless: false,
      args: [
        "--no-sandbox",
        "--disable-blink-features=AutomationControlled",
        // Force X11 so the window lands on Xvfb, not the user's Wayland session.
        "--ozone-platform=x11",
        "--window-size=1920,1080",
      ],
      env: { ...process.env, DISPLAY: display, WAYLAND_DISPLAY: "" } as Record<string, string>,
    });
  }
  headfulContext ??= await createStealthContext(headfulBrowser);
  return headfulContext;
}

/**
 * One long-lived context shared by all scrapes, so cookies from passed bot
 * checks (e.g. Cloudflare clearance) carry over to later searches.
 * In Electron desktop mode, uses the built-in hidden BrowserWindow bridge by
 * default (no Playwright or external Chrome required). Outside Electron (or
 * with ANYSTL_SCRAPER_ENGINE=playwright), uses Playwright.
 */
export async function getSharedContext(): Promise<BrowserContext> {
  const engine = scraperEngine();
  if (engine !== "playwright" && hasElectronBridge()) {
    return getElectronContext();
  }
  const browser = await getBrowser();
  contextInstance ??= await createStealthContext(browser);
  return contextInstance;
}

// Interstitial titles: Cloudflare, generic checks, AWS WAF, Yeggi, and DataDome
// (which titles its captcha page with just the bare domain, e.g. "turbosquid.com").
export const CHALLENGE_TITLE =
  /just a moment|checking your browser|please wait|loading https?:|attention required|access denied|verify you are human|are you a robot|security check|human verification|ddos-guard|welcome to yeggi|请稍候|^[a-z0-9-]+\.(com|net|io)$/i;

const CHALLENGE_DOM_SELECTOR = [
  "#challenge-running",
  "#challenge-stage",
  "#cf-challenge-running",
  'script[src*="cdn-cgi/challenge-platform"][src*="orchestrate/chl_page"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="captcha-delivery.com"]',
  "#captcha-container",
  '[id*="AwsWaf"]',
].join(", ");

/** How long a fully loaded, non-challenge page may show no results before it counts as empty. */
const EMPTY_PAGE_GRACE_MS = 5_000;

/**
 * Waits for `selector` to appear, giving an interstitial bot check (which
 * usually clears itself after a few seconds of JS) time to finish first.
 * A real page that finished loading but still shows no results after a
 * short grace period is a search without matches, not a failure.
 */
export async function waitPastChallenge(page: Page, selector: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let loadedSince: number | null = null;
  let sawChallenge = false;
  while (Date.now() < deadline) {
    const state = await page
      .evaluate(
        ({ sel, challengeSel }) => ({
          found: !!document.querySelector(sel),
          title: document.title,
          complete: document.readyState === "complete",
          hasChallenge: !!document.querySelector(challengeSel),
        }),
        { sel: selector, challengeSel: CHALLENGE_DOM_SELECTOR },
      )
      .catch(() => null); // mid-navigation (e.g. the check redirecting)
    if (state?.found) return;
    const isChallenge = Boolean(state && (state.hasChallenge || CHALLENGE_TITLE.test(state.title)));
    if (isChallenge) sawChallenge = true;
    if (state && state.complete && !isChallenge) {
      loadedSince ??= Date.now();
      if (Date.now() - loadedSince >= EMPTY_PAGE_GRACE_MS) return;
    } else {
      loadedSince = null;
    }
    await page.waitForTimeout(400);
  }
  const title = await page.title().catch(() => "");
  if (sawChallenge || CHALLENGE_TITLE.test(title)) {
    throw new Error("blocked by the site's bot check, try again in a minute");
  }
  throw new Error("page didn't load in time");
}

// Consecutive bot-check failures per site, to spot a session that's stuck.
const challengeFailures = new Map<string, number>();

/**
 * Opens `url` and waits for `selector`. A first visit often lands on the bot
 * check, whose script sets a clearance cookie; the retry then gets through.
 * If a site fails twice in a row across searches, its (probably flagged)
 * cookies are dropped right away so the next search starts with a clean
 * session. Both tries together stay under the per-source time limit.
 */
export async function gotoPastChallenge(page: Page, url: string, selector: string): Promise<void> {
  const host = new URL(url).hostname.replace(/^www\./, "");

  const waits = [12_000, 15_000];
  for (let attempt = 0; ; attempt++) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    try {
      await waitPastChallenge(page, selector, waits[attempt]);
      challengeFailures.delete(host);
      return;
    } catch (err) {
      if (attempt >= waits.length - 1) {
        const failures = (challengeFailures.get(host) || 0) + 1;
        challengeFailures.set(host, failures);
        if (failures >= 2) {
          await page
            .context()
            .clearCookies({ domain: new RegExp(`(^|\\.)${host.replace(/\./g, "\\.")}$`) })
            .catch(() => {});
          challengeFailures.set(host, 0);
        }
        throw err;
      }
    }
  }
}

/** Opens each URL in `context` and waits for its bot check to clear. */
export async function warmUp(urls: string[], context: BrowserContext): Promise<void> {
  await Promise.all(
    urls.map(async (url) => {
      const page = await context.newPage();
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
        for (let i = 0; i < 25 && CHALLENGE_TITLE.test(await page.title()); i++) {
          await page.waitForTimeout(1000);
        }
      } catch {
        // Best effort; the real search will try again anyway.
      } finally {
        await page.close().catch(() => {});
      }
    }),
  );
}
