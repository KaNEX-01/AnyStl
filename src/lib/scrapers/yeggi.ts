import { Page } from "playwright";
import { ModelResult, Platform } from "../types";
import { gotoPastChallenge } from "../browser";
import { decodeEntities, fetchText, finalize, pageRange, RESULT_LIMIT } from "./common";

const PLATFORM: Platform = "yeggi";
const BASE_URL = "https://www.yeggi.com";
/**
 * Yeggi pages scanned per page of our results. One Yeggi page (~60 hits)
 * already yields up to ~50 Cults3D/MyMiniFactory/… models for popular terms.
 */
const PAGES_TO_SCAN = 1;

// Yeggi indexes many sites. The ones AnyStl already searches directly are
// skipped so Yeggi only contributes sites we can't reach ourselves
// (Cults3D, MyMiniFactory, Gambody, …).
const COVERED_SITES = new Set([
  "makerworld",
  "printables",
  "thingiverse",
  "creality cloud",
  "makeronline",
  "sketchfab",
  "grabcad",
  "tinkercad",
  "pinshape",
  "thangs",
  "nexprint",
  "cgtrader",
]);

const SITE_NAMES: Record<string, string> = {
  cults: "Cults3D",
  myminifactory: "MyMiniFactory",
  gambody: "Gambody",
  nexprint: "Nexprint",
  nih: "NIH 3D",
  cgtrader: "CGTrader",
  youmagine: "YouMagine",
  "3dexport": "3DExport",
  turbosquid: "TurboSquid",
};

interface YeggiItem {
  title: string;
  url: string;
  thumbnail: string;
  site: string;
  price?: string;
}

function normalizeYeggiPrice(raw: string | undefined): string | undefined {
  const lower = (raw || "").trim().toLowerCase();
  if (lower === "free") return "Free";
  if (lower === "for sale" || lower === "paid") return "Paid";
  return undefined;
}

function filterAndFinalize(items: YeggiItem[], limit = Infinity): ModelResult[] {
  const results: ModelResult[] = [];
  // Yeggi sometimes lists the same model twice.
  const seen = new Set<string>();
  for (const item of items) {
    const site = item.site.toLowerCase();
    if (!item.title || !item.url || COVERED_SITES.has(site) || seen.has(item.url)) continue;
    seen.add(item.url);
    results.push(
      finalize({
        title: item.title,
        url: item.url,
        thumbnail: item.thumbnail,
        // Yeggi doesn't show popularity numbers.
        likes: 0,
        downloads: null,
        platform: PLATFORM,
        via: SITE_NAMES[site] || item.site,
        ...(item.price ? { price: item.price } : {}),
      }),
    );
    if (results.length >= limit) return results;
  }
  return results;
}

/**
 * Parses server-rendered Yeggi listing HTML.
 * Returns null if the response looks like a bot-check challenge rather than a real listing page.
 */
export function parseYeggiHtml(html: string): YeggiItem[] | null {
  if (!html) return null;
  const chunks = html.split(/<div\s+class="item_1_A"[^>]*>/i).slice(1);
  if (chunks.length === 0) {
    if (/_cf_chl_opt|orchestrate\/chl_page|<title>\s*welcome to yeggi/i.test(html) || !/yeggi\.css|yeggi\.js/i.test(html)) {
      return null;
    }
    return [];
  }
  const items: YeggiItem[] = [];
  for (const card of chunks) {
    const href = card.match(/<a[^>]+href="(\/goto\/[^"]+)"/i)?.[1];
    const img = card.match(/<img[^>]+src="([^"]+)"/i)?.[1] || "";
    const overlay = card.match(/<div\s+class="img-overlay"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || "";
    const italics = [...overlay.matchAll(/<i>([^<]*)<\/i>/gi)].map((m) => decodeEntities(m[1]!).trim());
    const site = italics[italics.length - 1] || "";
    const price = italics.length >= 2 ? normalizeYeggiPrice(italics[0]) : undefined;
    const textBlock =
      card.match(/<div\s+class="item_3_B_2"[^>]*id="[^"]*_txt"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
      card.match(/<div\s+class="item_3_B_2"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
      "";
    const title = decodeEntities(
      textBlock
        .replace(/<span\s+class="txt_tag_changer_1"[\s\S]*?<\/span>/i, "")
        .replace(/<[^>]+>/g, ""),
    ).trim();
    if (!href || !title) continue;
    items.push({
      title,
      url: href.startsWith("http") ? href : `${BASE_URL}${href}`,
      thumbnail: img.startsWith("/") ? `${BASE_URL}${img}` : img,
      site,
      ...(price ? { price } : {}),
    });
  }
  return items;
}

async function fetchYeggiHttpPage(url: string): Promise<YeggiItem[] | null> {
  try {
    const { status, text } = await fetchText(url, { timeoutMs: 12_000 });
    if (status !== 200) return null;
    return parseYeggiHtml(text);
  } catch {
    return null;
  }
}

function searchUrls(query: string, pageNo: number): string[] {
  const slug = encodeURIComponent(query.trim().toLowerCase().replace(/\s+/g, "+")).replace(/%2B/g, "+");
  const first = (pageNo - 1) * PAGES_TO_SCAN + 1;
  return pageRange(first, first + PAGES_TO_SCAN - 1).map((n) =>
    n === 1 ? `${BASE_URL}/q/${slug}/` : `${BASE_URL}/q/${slug}/${n}/`,
  );
}

/**
 * Direct HTTP HTML scrape for Yeggi (~1-2 s, avoids browser ad-script timeouts).
 * Returns null if Cloudflare challenges the request so browser fallback can run.
 */
export async function searchYeggiHttp(query: string, pageNo = 1): Promise<ModelResult[] | null> {
  const urls = searchUrls(query, pageNo);
  const allItems: YeggiItem[] = [];
  for (const url of urls) {
    const items = await fetchYeggiHttpPage(url);
    if (items === null) {
      if (url === urls[0]) return null;
      break;
    }
    allItems.push(...items);
  }
  return filterAndFinalize(allItems);
}

async function scrapePage(page: Page, url: string): Promise<YeggiItem[]> {
  await gotoPastChallenge(page, url, ".item_1_A");
  const raw = await page.evaluate(() =>
    [...document.querySelectorAll(".item_1_A")].map((item) => {
      const link = item.querySelector<HTMLAnchorElement>('a[href*="/goto/"]');
      const overlay = [...item.querySelectorAll(".img-overlay i")].map((el) => (el.textContent || "").trim());
      // The first text block is "Tags <title>"; drop the toggle label.
      const text = item.querySelector(".item_3_B_2");
      const toggle = text?.querySelector(".txt_tag_changer_1");
      const title = (text?.textContent || "").replace(toggle?.textContent || "", "").trim();
      return {
        title,
        url: link?.href || "",
        thumbnail: item.querySelector("img")?.src || "",
        site: overlay[overlay.length - 1] || "",
        download: overlay.length >= 2 ? overlay[0] : "",
      };
    }),
  );
  return raw.map(({ download, ...item }) => {
    const price = normalizeYeggiPrice(download);
    return { ...item, ...(price ? { price } : {}) };
  });
}

async function collect(page: Page, urls: string[], limit = Infinity): Promise<ModelResult[]> {
  const allItems: YeggiItem[] = [];
  for (const url of urls) {
    let items: YeggiItem[];
    try {
      items = await scrapePage(page, url);
    } catch (err) {
      // Past the last page of results there are no items to wait for; keep
      // what earlier pages found. Only a failing first page is a real error.
      if (url === urls[0]) throw err;
      break;
    }
    allItems.push(...items);
  }
  return filterAndFinalize(allItems, limit);
}

// Keeps every match from the scanned pages (no early cut-off) so the next
// page of results picks up exactly where this one ended.
export function searchYeggi(page: Page, query: string, pageNo = 1): Promise<ModelResult[]> {
  return collect(page, searchUrls(query, pageNo));
}

export async function featuredYeggi(page: Page): Promise<ModelResult[]> {
  const direct = await fetchYeggiHttpPage(`${BASE_URL}/popular-3d-models/`);
  if (direct && direct.length > 0) return filterAndFinalize(direct, RESULT_LIMIT);
  return collect(page, [`${BASE_URL}/popular-3d-models/`], RESULT_LIMIT);
}
