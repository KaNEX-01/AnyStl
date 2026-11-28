import type { BrowserContext, Page, Route } from "playwright";

interface BridgeConfig {
  url: string;
  token: string;
}

function bridgeConfig(): BridgeConfig | null {
  const url = process.env.ANYSTL_ELECTRON_BRIDGE_URL?.trim();
  const token = process.env.ANYSTL_ELECTRON_BRIDGE_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

/** True when running inside the Electron desktop app with its hidden BrowserWindow bridge enabled. */
export function hasElectronBridge(): boolean {
  return bridgeConfig() !== null;
}

async function callBridge<T = Record<string, unknown>>(
  route: string,
  body: Record<string, unknown> = {},
  timeoutMs = 35_000,
): Promise<T> {
  const cfg = bridgeConfig();
  if (!cfg) {
    throw new Error("Electron scraper bridge is not configured");
  }
  const res = await fetch(`${cfg.url}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Electron bridge error (${res.status})`);
  }
  return data;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patternFromUrlMatcher(matcher: string | RegExp): { pattern: string; flags: string } {
  if (matcher instanceof RegExp) {
    return { pattern: matcher.source, flags: matcher.flags };
  }
  return { pattern: escapeRegExp(matcher), flags: "" };
}

function createElectronPage(pageId: string, context: BrowserContext): Page {
  let closed = false;
  let routePoller: ReturnType<typeof setInterval> | null = null;
  const routeHandlers: Array<{
    regex: RegExp;
    handler: (route: Route) => unknown;
  }> = [];

  function stopRoutePoller() {
    if (routePoller) {
      clearInterval(routePoller);
      routePoller = null;
    }
  }

  async function drainRoutedUrls() {
    if (closed || routeHandlers.length === 0) return;
    try {
      const { items } = await callBridge<{ items?: Array<{ url: string; resourceType: string }> }>(
        "/page/routed-urls",
        { pageId },
        5_000,
      );
      if (!Array.isArray(items) || items.length === 0) return;
      for (const item of items) {
        for (const entry of routeHandlers) {
          if (!entry.regex.test(item.url)) continue;
          const mockRoute = {
            request: () => ({
              url: () => item.url,
              resourceType: () => item.resourceType,
            }),
            continue: async () => {},
            fulfill: async () => {},
            abort: async () => {},
          } as unknown as Route;
          await Promise.resolve(entry.handler(mockRoute)).catch(() => {});
        }
      }
    } catch {
      // ignore transient poll failures while page closes
    }
  }

  const pageAdapter = {
    async goto(
      url: string,
      options?: { waitUntil?: "commit" | "domcontentloaded" | "load"; timeout?: number },
    ) {
      const timeout = options?.timeout ?? 20_000;
      await callBridge(
        "/page/goto",
        { pageId, url, waitUntil: options?.waitUntil ?? "domcontentloaded", timeout },
        timeout + 5_000,
      );
      return null;
    },

    async evaluate<R, Arg = unknown>(fn: ((arg: Arg) => R | Promise<R>) | string, arg?: Arg): Promise<R> {
      const hasArg = arguments.length >= 2;
      const fnSource = typeof fn === "function" ? fn.toString() : `() => (${fn})`;
      const { value } = await callBridge<{ value: R }>("/page/evaluate", {
        pageId,
        fnSource,
        hasArg,
        ...(hasArg ? { arg } : {}),
      });
      return value;
    },

    async title(): Promise<string> {
      const { title } = await callBridge<{ title: string }>("/page/title", { pageId });
      return title || "";
    },

    async content(): Promise<string> {
      const { content } = await callBridge<{ content: string }>("/page/content", { pageId });
      return content || "";
    },

    async waitForLoadState(
      state: "load" | "domcontentloaded" | "networkidle" = "load",
      options?: { timeout?: number },
    ): Promise<void> {
      const timeout = options?.timeout ?? 15_000;
      const normalized = state === "domcontentloaded" ? "domcontentloaded" : "load";
      await callBridge("/page/wait-load", { pageId, state: normalized, timeout }, timeout + 5_000);
    },

    async waitForSelector(selector: string, options?: { timeout?: number }): Promise<null> {
      const timeout = options?.timeout ?? 15_000;
      await callBridge("/page/wait-selector", { pageId, selector, timeout }, timeout + 5_000);
      return null;
    },

    async waitForTimeout(ms: number): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },

    mouse: {
      async wheel(dx: number, dy: number): Promise<void> {
        await callBridge("/page/wheel", { pageId, dx, dy });
      },
    },

    async route(urlMatcher: string | RegExp, handler: (route: Route) => unknown): Promise<void> {
      const { pattern, flags } = patternFromUrlMatcher(urlMatcher);
      routeHandlers.push({ regex: new RegExp(pattern, flags), handler });
      await callBridge("/page/route", {
        pageId,
        pattern,
        flags,
        resourceTypes: ["xhr", "fetch"],
      });
      if (!routePoller && !closed) {
        routePoller = setInterval(() => {
          void drainRoutedUrls();
        }, 200);
      }
    },

    getByText(text: string | RegExp) {
      const { pattern, flags } =
        text instanceof RegExp
          ? { pattern: text.source, flags: text.flags }
          : { pattern: escapeRegExp(text), flags: "i" };

      const locator = {
        first: () => locator,
        async waitFor(options?: { timeout?: number }) {
          const timeout = options?.timeout ?? 20_000;
          await callBridge(
            "/page/locator-text",
            { pageId, action: "wait", pattern, flags, timeout },
            timeout + 5_000,
          );
        },
        async click(options?: { timeout?: number }) {
          const timeout = options?.timeout ?? 20_000;
          await callBridge(
            "/page/locator-text",
            { pageId, action: "click", pattern, flags, timeout },
            timeout + 5_000,
          );
        },
      };
      return locator;
    },

    context(): BrowserContext {
      return context;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      stopRoutePoller();
      await callBridge("/page/close", { pageId }, 5_000).catch(() => {});
    },
  };

  return pageAdapter as unknown as Page;
}

let cachedContext: BrowserContext | null = null;
let cachedKey: string | null = null;

/**
 * Returns a Playwright-compatible BrowserContext backed by Electron's hidden
 * BrowserWindow pool. Shares a persistent Electron session for cookies.
 */
export function getElectronContext(): BrowserContext {
  const cfg = bridgeConfig();
  if (!cfg) {
    throw new Error("Electron scraper bridge is not available");
  }
  const key = `${cfg.url}|${cfg.token}`;
  if (cachedContext && cachedKey === key) {
    return cachedContext;
  }

  const contextAdapter = {
    async newPage(): Promise<Page> {
      const { pageId } = await callBridge<{ pageId: string }>("/page/create", {});
      return createElectronPage(pageId, contextAdapter as unknown as BrowserContext);
    },

    async clearCookies(options?: { domain?: string | RegExp }): Promise<void> {
      const domain = options?.domain;
      const body =
        domain instanceof RegExp
          ? { domainPattern: domain.source, domainFlags: domain.flags }
          : typeof domain === "string"
            ? { domainPattern: escapeRegExp(domain), domainFlags: "i" }
            : {};
      await callBridge("/cookies/clear", body);
    },
  };

  cachedContext = contextAdapter as unknown as BrowserContext;
  cachedKey = key;
  return cachedContext;
}
