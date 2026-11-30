import { normalizeSearxngUrl } from "../settings";
import { getSettingsSync, hasExplicitSearxngSettingSync } from "../settingsStore";
import { ModelResult, Platform } from "../types";
import { decodeEntities, finalize, RESULT_LIMIT, USER_AGENT } from "./common";

interface SiteRule {
  site: string;
  hosts: string[];
  path: RegExp;
  stripTitle: RegExp;
}

/** Sites that normally need Playwright or credentials, searchable via an optional SearXNG instance. */
const SEARXNG_RULES: Partial<Record<Platform, SiteRule>> = {
  makerworld: {
    site: "makerworld.com",
    hosts: ["makerworld.com", "www.makerworld.com"],
    path: /^\/(?:[a-z-]+\/)?models\/\d+/i,
    stripTitle: /\s*(?:\||-|–|—)\s*(?:Free 3D Print Model\s*-\s*)?MakerWorld.*$/i,
  },
  thingiverse: {
    site: "thingiverse.com",
    hosts: ["www.thingiverse.com", "thingiverse.com"],
    path: /^\/thing:\d+/i,
    stripTitle: /\s*(?:by\s+.+?)?\s*-\s*Thingiverse.*$/i,
  },
  thangs: {
    site: "thangs.com",
    hosts: ["thangs.com", "www.thangs.com"],
    path: /\/3d-model\/.+-\d+/i,
    stripTitle: /\s*(?:\||-|–|—)\s*(?:Download free 3D printable.*)?Thangs.*$/i,
  },
  cgtrader: {
    site: "cgtrader.com",
    hosts: ["www.cgtrader.com", "cgtrader.com"],
    path: /^\/(?:3d-models|3d-print-models|free-3d-models)\/.+/i,
    stripTitle: /\s*(?:\||-|–|—)\s*(?:3D model.*)?CGTrader.*$/i,
  },
  cults3d: {
    site: "cults3d.com",
    hosts: ["cults3d.com", "www.cults3d.com"],
    path: /^\/(?:[a-z-]+\/)?3d-model\/.+/i,
    stripTitle: /\s*(?:\||-|–|—|・)\s*(?:Free\s+)?3D.*Cults.*$/i,
  },
  turbosquid: {
    site: "turbosquid.com",
    hosts: ["www.turbosquid.com", "turbosquid.com"],
    path: /^\/3d-models\/.+/i,
    stripTitle: /\s*(?:\||-|–|—)\s*TurboSquid.*$/i,
  },
  free3d: {
    site: "free3d.com",
    hosts: ["free3d.com", "www.free3d.com"],
    path: /^\/3d-model\/.+/i,
    stripTitle: /\s*(?:\||-|–|—)\s*(?:Free\s+)?3D\s*Model.*Free3D.*$/i,
  },
};

const SEARX_SPACE_URL = "https://searx.space/data/instances.json";
const FALLBACK_PUBLIC_INSTANCES = [
  "https://priv.au",
  "https://searx.tiekoetter.com",
  "https://search.ononoki.org",
  "https://paulgo.io",
  "https://opnxng.com",
  "https://search.bus-hit.me",
  "https://etsi.me",
  "https://searx.be",
];

const PUBLIC_LIST_TTL_MS = 30 * 60 * 1000;
const PREFERRED_TTL_MS = 15 * 60 * 1000;
const FAILED_COOLDOWN_MS = 10 * 60 * 1000;
const INSTANCE_TIMEOUT_MS = 7_500;
const MAX_PUBLIC_CANDIDATES = 4;
const MAX_PUBLIC_CONCURRENCY = 2;

let publicListCache: { urls: string[]; expiresAt: number } | null = null;
let publicListInFlight: Promise<string[]> | null = null;
let preferredPublic: { url: string; mode: "json" | "html"; expiresAt: number } | null = null;
const failedPublic = new Map<string, number>();

let activePublicRequests = 0;
const publicWaiters: Array<() => void> = [];

function acquirePublicSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (activePublicRequests < MAX_PUBLIC_CONCURRENCY) {
    activePublicRequests++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const idx = publicWaiters.indexOf(grant);
      if (idx !== -1) publicWaiters.splice(idx, 1);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      activePublicRequests++;
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    publicWaiters.push(grant);
  });
}

function releasePublicSlot() {
  activePublicRequests = Math.max(0, activePublicRequests - 1);
  const next = publicWaiters.shift();
  if (next) next();
}

/** Clears cached public SearXNG instance discovery state (primarily for tests). */
export function resetSearxngPublicCache(): void {
  publicListCache = null;
  publicListInFlight = null;
  preferredPublic = null;
  failedPublic.clear();
}

/**
 * Returns the explicit custom SearXNG URL when configured via Settings or SEARXNG_URL.
 * Returns null when SearXNG is disabled OR when running in automatic public-instance mode.
 */
export function searxngBaseUrl(): string | null {
  const envUrl = normalizeSearxngUrl(process.env.SEARXNG_URL) || null;
  const settings = getSettingsSync();
  if (settings.searxngEnabled) {
    return normalizeSearxngUrl(settings.searxngUrl) || envUrl || null;
  }
  // Preserve opt-in .env.local SEARXNG_URL for headless deployments unless explicitly toggled off in Settings.
  if (!hasExplicitSearxngSettingSync() && envUrl) {
    return envUrl;
  }
  return null;
}

/**
 * True whenever SearXNG mode is active — either via the one-click toggle (automatic
 * public instances or custom URL) or via SEARXNG_URL in the environment.
 */
export function isSearxngActive(): boolean {
  const settings = getSettingsSync();
  if (settings.searxngEnabled) return true;
  if (!hasExplicitSearxngSettingSync() && Boolean(normalizeSearxngUrl(process.env.SEARXNG_URL))) {
    return true;
  }
  return false;
}

export function supportsSearxng(platform: Platform): boolean {
  return platform in SEARXNG_RULES;
}

export interface SearxngHit {
  url?: unknown;
  title?: unknown;
  thumbnail?: unknown;
  img_src?: unknown;
}

interface SearxngResponse {
  results?: SearxngHit[];
}

function safeImage(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.href : "";
  } catch {
    return "";
  }
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses standard SearXNG HTML search results (<article class="result">).
 * Returns null if the document does not look like a SearXNG results page.
 */
export function parseSearxngHtml(html: string): SearxngHit[] | null {
  if (!html) return null;
  const hits: SearxngHit[] = [];
  const articleRe = /<article\b[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
  let match: RegExpExecArray | null;
  while ((match = articleRe.exec(html)) !== null) {
    const body = match[1];
    const headingMatch =
      /<h[34]\b[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(body) ??
      /<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(body);
    if (!headingMatch) continue;
    const url = decodeEntities(headingMatch[1]).trim();
    const title = stripTags(headingMatch[2]);
    if (!url || !title) continue;
    const imgMatch = /<img\b[^>]*src="(https:\/\/[^"]+)"/i.exec(body);
    hits.push({
      url,
      title,
      thumbnail: imgMatch ? decodeEntities(imgMatch[1]) : "",
    });
  }
  if (hits.length > 0) return hits;
  // Distinguish a genuine zero-result SearXNG page from a Cloudflare/captcha block page.
  if (/(?:id="(?:main_results|results|urls)"|class="[^"]*searx|name="q"[^>]*id="q")/i.test(html)) {
    return [];
  }
  return null;
}

interface SearxSpaceInstance {
  network_type?: string;
  analytics?: boolean;
  http?: { status_code?: number; error?: unknown };
  tls?: { error?: unknown };
  timing?: { search?: { all?: { median?: number } } };
}

async function fetchPublicInstances(signal?: AbortSignal): Promise<string[]> {
  if (publicListCache && Date.now() < publicListCache.expiresAt) {
    return publicListCache.urls;
  }
  if (!publicListInFlight) {
    publicListInFlight = (async () => {
      const discovered: Array<{ url: string; median: number }> = [];
      try {
        const timeout = AbortSignal.timeout(5_000);
        const resp = await fetch(SEARX_SPACE_URL, {
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          signal: timeout,
          cache: "no-store",
        });
        if (resp.ok) {
          const data = (await resp.json()) as { instances?: Record<string, SearxSpaceInstance> };
          for (const [rawUrl, info] of Object.entries(data?.instances ?? {})) {
            if (!info || info.network_type !== "normal") continue;
            if (info.http?.status_code !== 200 || info.http?.error) continue;
            if (info.tls?.error || info.analytics) continue;
            const normalized = normalizeSearxngUrl(rawUrl);
            if (!normalized || !normalized.startsWith("https://")) continue;
            const median = info.timing?.search?.all?.median;
            if (typeof median !== "number" || median <= 0 || median > 5) continue;
            discovered.push({ url: normalized, median });
          }
        }
      } catch {
        // Fall back to curated public instances when searx.space is unreachable.
      }
      discovered.sort((a, b) => a.median - b.median);
      const merged = [...new Set([...discovered.slice(0, 15).map((d) => d.url), ...FALLBACK_PUBLIC_INSTANCES])];
      publicListCache = { urls: merged, expiresAt: Date.now() + PUBLIC_LIST_TTL_MS };
      return merged;
    })().finally(() => {
      publicListInFlight = null;
    });
  }
  if (!signal) return publicListInFlight;
  return Promise.race([
    publicListInFlight,
    new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }),
  ]);
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function queryInstance(
  base: string,
  searchQuery: string,
  pageNo: number,
  options: { allowHtmlFallback: boolean; preferHtml?: boolean; signal?: AbortSignal },
): Promise<{ hits: SearxngHit[]; mode: "json" | "html" }> {
  const { allowHtmlFallback, preferHtml = false, signal } = options;

  if (!preferHtml) {
    const jsonUrl = new URL(`${base}/search`);
    jsonUrl.search = new URLSearchParams({
      q: searchQuery,
      format: "json",
      pageno: String(pageNo),
    }).toString();

    const resp = await fetch(jsonUrl.href, {
      headers: { Accept: "application/json", "User-Agent": "AnyStl/0.3" },
      signal: combinedSignal(INSTANCE_TIMEOUT_MS, signal),
      cache: "no-store",
    });

    if (resp.ok) {
      const contentType = resp.headers.get("content-type") || "";
      const text = await resp.text();
      if (!contentType || contentType.includes("json") || text.trimStart().startsWith("{")) {
        try {
          const parsed = JSON.parse(text) as SearxngResponse;
          if (Array.isArray(parsed?.results)) {
            return { hits: parsed.results, mode: "json" };
          }
        } catch {
          // Fall through to HTML check if allowed.
        }
      }
      if (!allowHtmlFallback) {
        throw new Error("SearXNG API returned invalid JSON");
      }
    } else if (!allowHtmlFallback || (resp.status !== 403 && resp.status !== 400 && resp.status !== 406)) {
      throw new Error(`SearXNG API returned ${resp.status}`);
    }
  }

  // Fallback to standard SearXNG HTML results (supported by almost all public instances).
  const htmlUrl = new URL(`${base}/search`);
  htmlUrl.search = new URLSearchParams({
    q: searchQuery,
    pageno: String(pageNo),
  }).toString();

  const htmlResp = await fetch(htmlUrl.href, {
    headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": USER_AGENT },
    signal: combinedSignal(INSTANCE_TIMEOUT_MS, signal),
    cache: "no-store",
  });
  if (!htmlResp.ok) {
    throw new Error(`SearXNG HTML returned ${htmlResp.status}`);
  }
  const html = await htmlResp.text();
  const parsedHits = parseSearxngHtml(html);
  if (parsedHits === null) {
    throw new Error("SearXNG HTML did not contain recognizable search results");
  }
  return { hits: parsedHits, mode: "html" };
}

async function queryPublicPool(
  searchQuery: string,
  pageNo: number,
  signal?: AbortSignal,
): Promise<{ hits: SearxngHit[]; instance: string; mode: "json" | "html" }> {
  await acquirePublicSlot(signal);
  try {
    const now = Date.now();
    const candidates: Array<{ url: string; preferHtml: boolean }> = [];
    const seen = new Set<string>();

    if (preferredPublic && now < preferredPublic.expiresAt && (failedPublic.get(preferredPublic.url) ?? 0) <= now) {
      candidates.push({ url: preferredPublic.url, preferHtml: preferredPublic.mode === "html" });
      seen.add(preferredPublic.url);
    }

    const discovered = await fetchPublicInstances(signal);
    for (const url of discovered) {
      if (seen.has(url)) continue;
      if ((failedPublic.get(url) ?? 0) > now) continue;
      seen.add(url);
      candidates.push({ url, preferHtml: false });
      if (candidates.length >= MAX_PUBLIC_CANDIDATES) break;
    }

    if (candidates.length === 0) {
      // All instances cooled down — reset cooldowns and try fallbacks once.
      failedPublic.clear();
      for (const url of FALLBACK_PUBLIC_INSTANCES.slice(0, MAX_PUBLIC_CANDIDATES)) {
        candidates.push({ url, preferHtml: false });
      }
    }

    let lastError: unknown;
    for (const candidate of candidates) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const res = await queryInstance(candidate.url, searchQuery, pageNo, {
          allowHtmlFallback: true,
          preferHtml: candidate.preferHtml,
          signal,
        });
        preferredPublic = {
          url: candidate.url,
          mode: res.mode,
          expiresAt: Date.now() + PREFERRED_TTL_MS,
        };
        failedPublic.delete(candidate.url);
        return { hits: res.hits, instance: candidate.url, mode: res.mode };
      } catch (err) {
        if (signal?.aborted) throw err;
        failedPublic.set(candidate.url, Date.now() + FAILED_COOLDOWN_MS);
        if (preferredPublic?.url === candidate.url) preferredPublic = null;
        lastError = err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error("No reachable public SearXNG instance found");
  } finally {
    releasePublicSlot();
  }
}

function mapHitsToModels(platform: Platform, rule: SiteRule, hits: SearxngHit[]): ModelResult[] {
  const seen = new Set<string>();
  const out: ModelResult[] = [];

  for (const hit of hits) {
    if (typeof hit?.url !== "string" || typeof hit?.title !== "string") continue;
    let parsed: URL;
    try {
      parsed = new URL(hit.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" || !rule.hosts.includes(parsed.hostname.toLowerCase())) continue;
    if (!rule.path.test(parsed.pathname)) continue;
    parsed.search = "";
    parsed.hash = "";
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);

    const title = hit.title.replace(rule.stripTitle, "").trim();
    if (!title) continue;
    out.push(
      finalize({
        title,
        url: parsed.href,
        thumbnail: safeImage(hit.thumbnail) || safeImage(hit.img_src),
        likes: 0,
        downloads: null,
        platform,
      }),
    );
    if (out.length >= RESULT_LIMIT) break;
  }
  return out;
}

/**
 * Searches a single platform through SearXNG — using the user's configured URL
 * when set, or automatically picking a healthy public SearXNG instance when
 * SearXNG mode is enabled without a custom URL.
 * Returns null if SearXNG is disabled or the platform has no site rule.
 */
export async function searchViaSearxng(
  platform: Platform,
  query: string,
  pageNo = 1,
  signal?: AbortSignal,
): Promise<ModelResult[] | null> {
  if (!isSearxngActive()) return null;
  const rule = SEARXNG_RULES[platform];
  if (!rule) return null;

  const searchQuery = `site:${rule.site} ${query}`;
  const customBase = searxngBaseUrl();

  const hits = customBase
    ? (await queryInstance(customBase, searchQuery, pageNo, { allowHtmlFallback: true, signal })).hits
    : (await queryPublicPool(searchQuery, pageNo, signal)).hits;

  return mapHitsToModels(platform, rule, hits);
}

/** Tests either an explicit SearXNG URL or the automatic public instance pool. */
export async function testSearxngConnection(
  customUrl?: string | null,
): Promise<{ ok: boolean; count?: number; instance?: string; mode?: "json" | "html"; error?: string }> {
  const normalized = customUrl ? normalizeSearxngUrl(customUrl) : "";
  if (customUrl && normalized === null) {
    return {
      ok: false,
      error: "Enter a valid http:// or https:// SearXNG URL (for example http://127.0.0.1:8888).",
    };
  }
  try {
    if (normalized) {
      const res = await queryInstance(normalized, "benchy", 1, { allowHtmlFallback: true });
      return { ok: true, count: res.hits.length, instance: normalized, mode: res.mode };
    }
    const res = await queryPublicPool("benchy", 1);
    return { ok: true, count: res.hits.length, instance: res.instance, mode: res.mode };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Connection failed";
    return {
      ok: false,
      error: normalized ? `Could not reach ${normalized}: ${msg}` : `Public SearXNG check failed: ${msg}`,
    };
  }
}
