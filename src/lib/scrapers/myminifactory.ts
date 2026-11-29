import { promises as fs } from "node:fs";
import path from "node:path";
import { appCacheDir } from "../dataDir";
import { ModelResult, Platform } from "../types";
import { fetchText, finalize, pageOffset, RESULT_LIMIT } from "./common";
import { apiObject, optionalApiSearch, providerImage, providerUrl } from "./optionalApi";

const PLATFORM: Platform = "myminifactory";
const SITEMAP_INDEX = "https://www.myminifactory.com/sitemap.xml";
const OBJECT_BASE = "https://www.myminifactory.com/object/";
const MODEL_HOSTS = ["www.myminifactory.com", "myminifactory.com"];
const IMAGE_HOSTS = ["assets.myminifactory.com", "cdn.myminifactory.com"];

// MyMiniFactory's search sits behind an interactive bot check, but its
// sitemaps (published for search engines) list every model's URL, and
// each URL slug holds the model's title. So: download the sitemaps once,
// cache the slugs on disk, and search them locally. Thumbnails are fetched
// separately, on demand (see mmfThumbs.ts); like/download counts aren't
// available this way.
const INDEX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INDEX_FILE = appCacheDir("myminifactory-objects.txt");
const PARALLEL_DOWNLOADS = 4;

// The sitemaps can't tell adult models apart; skip slugs with obvious words.
const ADULT_WORDS = new Set(["nsfw", "nude", "naked", "sexy", "erotic", "hentai", "porn", "topless", "lewd", "18"]);

interface IndexedEntry {
  slug: string;
  wordCount: number;
  id: number;
}

interface SearchIndex {
  slugs: string[];
  /** Clean entries sorted newest-first (descending id). */
  entries: IndexedEntry[];
  /** Inverted index: lowercase word -> indices into `entries`. */
  byWord: Map<string, number[]>;
}

let indexData: SearchIndex | null = null;
let loading: Promise<SearchIndex> | null = null;

function buildSearchIndex(rawSlugs: string[]): SearchIndex {
  const entries: IndexedEntry[] = [];
  const wordsPerEntry: string[][] = [];

  for (const slug of rawSlugs) {
    const { words, id } = parseSlug(slug);
    const lower = words.map((w) => w.toLowerCase());
    if (!isClean(lower)) continue;
    entries.push({ slug, wordCount: lower.length, id });
    wordsPerEntry.push(lower);
  }

  // Sort once by newest-first so featuredMyMiniFactory() is O(1) and tie-breaks are pre-ordered.
  const order = entries.map((_, i) => i).sort((a, b) => entries[b]!.id - entries[a]!.id);
  const sortedEntries: IndexedEntry[] = new Array(order.length);
  const byWord = new Map<string, number[]>();

  for (let pos = 0; pos < order.length; pos++) {
    const orig = order[pos]!;
    sortedEntries[pos] = entries[orig]!;
    const seenWords = new Set<string>();
    for (const w of wordsPerEntry[orig]!) {
      if (!w || seenWords.has(w)) continue;
      seenWords.add(w);
      let list = byWord.get(w);
      if (!list) {
        list = [];
        byWord.set(w, list);
      }
      list.push(pos);
    }
  }

  return { slugs: rawSlugs, entries: sortedEntries, byWord };
}

function getSearchIndex(): Promise<SearchIndex> {
  if (indexData) return Promise.resolve(indexData);
  loading ??= loadIndex()
    .then((list) => (indexData = buildSearchIndex(list)))
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** The model index; the first call downloads it (~15 s), later calls are instant. */
export async function getMyMiniFactoryIndex(): Promise<string[]> {
  return (await getSearchIndex()).slugs;
}

async function fetchSitemap(url: string): Promise<string> {
  const { status, text } = await fetchText(url, { headers: { Accept: "application/xml" }, timeoutMs: 60_000 });
  if (status !== 200) throw new Error(`MyMiniFactory sitemap returned ${status}`);
  return text;
}

async function downloadIndex(): Promise<string[]> {
  const index = await fetchSitemap(SITEMAP_INDEX);
  const sitemaps = [...index.matchAll(/<loc>([^<]*threedobject_sitemap_\d+\.xml)<\/loc>/g)].map((m) => m[1]!);
  if (sitemaps.length === 0) throw new Error("MyMiniFactory sitemap has no model lists");

  const found: string[] = [];
  const queue = [...sitemaps];
  await Promise.all(
    Array.from({ length: PARALLEL_DOWNLOADS }, async () => {
      for (let url = queue.shift(); url; url = queue.shift()) {
        const xml = await fetchSitemap(url);
        for (const m of xml.matchAll(/<loc>https:\/\/www\.myminifactory\.com\/object\/([^<]+)<\/loc>/g)) {
          found.push(m[1]!);
        }
      }
    }),
  );
  return found;
}

/** Loads the slug list from the disk cache, refreshing it once a week. */
async function loadIndex(): Promise<string[]> {
  try {
    const stat = await fs.stat(INDEX_FILE);
    if (Date.now() - stat.mtimeMs < INDEX_TTL_MS) {
      return (await fs.readFile(INDEX_FILE, "utf8")).split("\n").filter(Boolean);
    }
  } catch {
    // No cache yet.
  }
  const fresh = await downloadIndex();
  await fs.mkdir(path.dirname(INDEX_FILE), { recursive: true });
  await fs.writeFile(`${INDEX_FILE}.tmp`, fresh.join("\n"));
  await fs.rename(`${INDEX_FILE}.tmp`, INDEX_FILE);
  return fresh;
}

/** "3d-print-wave-lamp-shade-136" -> words ["wave", "lamp", "shade"] and id 136. */
function parseSlug(slug: string): { words: string[]; id: number } {
  const parts = slug.split("-");
  const id = Number(parts[parts.length - 1]) || 0;
  const words = parts.slice(parts[0] === "3d" && parts[1] === "print" ? 2 : 0, id ? -1 : undefined);
  return { words, id };
}

function sitemapThumbnail(slug: string): string {
  return `/api/thumb/mmf?slug=${encodeURIComponent(slug)}`;
}

function toResult(slug: string): ModelResult {
  const { words } = parseSlug(slug);
  const title = words.join(" ").replace(/\b\w/g, (c) => c.toUpperCase());
  return finalize({
    title: title || slug,
    url: OBJECT_BASE + slug,
    // Looked up lazily from the model page when the card is shown.
    thumbnail: sitemapThumbnail(slug),
    likes: 0,
    downloads: null,
    platform: PLATFORM,
  });
}

const isClean = (words: string[]) => !words.some((w) => ADULT_WORDS.has(w));

function apiModel(raw: unknown): ModelResult | null {
  const model = apiObject(raw);
  if (!model || typeof model.name !== "string" || !model.name.trim()) return null;
  const url = providerUrl(model.url, MODEL_HOSTS);
  const slug = url?.pathname.match(/^\/object\/([a-z0-9][a-z0-9%-]*)\/?$/i)?.[1];
  if (!slug) return null;

  const images = Array.isArray(model.images) ? model.images.map(apiObject) : [];
  const primary = images.find((image) => image?.is_primary === true);
  const thumbnail = [primary, ...images].map((image) =>
    providerImage(apiObject(image?.standard)?.url, IMAGE_HOSTS) ||
    providerImage(apiObject(image?.thumbnail)?.url, IMAGE_HOSTS),
  ).find(Boolean) || (/^[a-z0-9-]{1,300}$/.test(slug) ? sitemapThumbnail(slug) : "");

  return finalize({
    title: model.name.trim(),
    url: OBJECT_BASE + slug,
    thumbnail,
    likes: typeof model.likes === "number" && Number.isSafeInteger(model.likes) && model.likes >= 0 ? model.likes : 0,
    downloads: null,
    platform: PLATFORM,
    // This endpoint doesn't document a price. Don't claim API listings are free.
    price: "Price unknown",
  });
}

export async function searchMyMiniFactoryApi(query: string, pageNo: number): Promise<ModelResult[] | null> {
  const key = process.env.MYMINIFACTORY_API_KEY?.trim();
  if (!key) return null;
  const url = new URL("https://www.myminifactory.com/api/v2/search");
  url.search = new URLSearchParams({ q: query, page: String(pageNo), per_page: String(RESULT_LIMIT), key }).toString();
  const results = await optionalApiSearch("MyMiniFactory", url, "items", apiModel);
  if (!results) return null;
  const clean = results.filter((model) => isClean(model.title.toLowerCase().split(/[^a-z0-9]+/)) &&
    isClean(parseSlug(model.url.slice(OBJECT_BASE.length)).words));
  // An entirely filtered page isn't proof that later results don't exist.
  return results.length && !clean.length ? null : clean;
}

function termMatches(byWord: Map<string, number[]>, term: string): number[] {
  const exact = byWord.get(term);
  const pluralS = byWord.get(`${term}s`);
  const pluralEs = byWord.get(`${term}es`);
  const lists = [exact, pluralS, pluralEs].filter((l): l is number[] => Boolean(l && l.length));
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0]!;
  const merged = new Set<number>();
  for (const list of lists) {
    for (const idx of list) merged.add(idx);
  }
  return [...merged];
}

export async function searchMyMiniFactory(query: string, pageNo = 1): Promise<ModelResult[]> {
  const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))];
  if (terms.length === 0) return [];

  const { entries, byWord } = await getSearchIndex();
  const postings = terms.map((t) => termMatches(byWord, t));
  if (postings.some((p) => p.length === 0)) return [];

  // Intersect starting from the smallest posting list for minimal work.
  postings.sort((a, b) => a.length - b.length);
  let candidates = postings[0]!;
  for (let i = 1; i < postings.length && candidates.length > 0; i++) {
    const allowed = new Set(postings[i]!);
    candidates = candidates.filter((idx) => allowed.has(idx));
  }
  if (candidates.length === 0) return [];

  // Tightest titles first (fewest extra words), then newest (lower index = newer id).
  const matched = candidates
    .map((idx) => entries[idx]!)
    .sort((a, b) => a.wordCount - b.wordCount || b.id - a.id);

  const offset = pageOffset(pageNo);
  return matched.slice(offset, offset + RESULT_LIMIT).map((m) => toResult(m.slug));
}

export async function featuredMyMiniFactory(): Promise<ModelResult[]> {
  const { entries } = await getSearchIndex();
  return entries.slice(0, RESULT_LIMIT).map((m) => toResult(m.slug));
}
