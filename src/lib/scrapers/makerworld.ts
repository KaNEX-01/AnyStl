import { Page } from "playwright";
import { CHALLENGE_TITLE } from "../browser";
import { ModelResult, Platform } from "../types";
import { formatsFromNames } from "../modelFormats";
import { finalize, httpRequest, pageOffset, RESULT_LIMIT } from "./common";

const PLATFORM: Platform = "makerworld";
const API_ORIGIN = "https://makerworld.com";
const API_PATH = "/api/v1/search-service/select/design2";
const DIRECT_HEADERS = {
  Accept: "application/json, text/plain, */*",
  Referer: "https://makerworld.com/en",
};

interface MakerWorldModelFile {
  modelType?: string;
  modelName?: string;
}

interface MakerWorldHit {
  id: number;
  title: string;
  slug: string;
  cover: string;
  likeCount: number;
  downloadCount: number;
  license?: string;
  isAIGC?: boolean;
  designExtension?: {
    model_files?: MakerWorldModelFile[];
  };
}

interface MakerWorldResponse {
  total: number;
  hits: MakerWorldHit[];
}

function extractFormats(hit: MakerWorldHit): string[] {
  const files = hit.designExtension?.model_files;
  if (!Array.isArray(files)) return [];
  const names = files.flatMap((file) => [
    ...(file.modelName ? [file.modelName] : []),
    ...(file.modelType ? [`model.${file.modelType}`] : []),
  ]);
  return formatsFromNames(names);
}

function normalizeLicense(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^(?:BY|BY-SA|BY-ND|BY-NC|BY-NC-SA|BY-NC-ND)$/i.test(trimmed)) return `CC ${trimmed.toUpperCase()}`;
  return trimmed;
}

function mapMakerWorldHits(data: MakerWorldResponse): ModelResult[] {
  return (data.hits || []).map((hit) => {
    const formats = extractFormats(hit);
    const license = normalizeLicense(hit.license);
    const result = finalize({
      title: hit.title,
      url: `https://makerworld.com/en/models/${hit.id}`,
      thumbnail: hit.cover,
      likes: hit.likeCount || 0,
      downloads: hit.downloadCount || 0,
      platform: PLATFORM,
      ...(formats.length ? { formats } : {}),
      ...(license ? { license } : {}),
    });
    if (typeof hit.isAIGC === "boolean") result.isAI = hit.isAIGC;
    return result;
  });
}

/**
 * Direct HTTP JSON call to MakerWorld's search endpoint (~600 ms, no Playwright).
 * Uses httpRequest() so Cloudflare TLS rejections automatically retry via curl.
 * Returns null on HTTP/bot-check failure so the caller falls back to the browser.
 */
export async function searchMakerWorldApi(keyword: string, pageNo = 1): Promise<ModelResult[] | null> {
  const offset = pageOffset(pageNo);
  const url = `${API_ORIGIN}${API_PATH}?keyword=${encodeURIComponent(keyword)}&limit=${RESULT_LIMIT}&offset=${offset}`;
  try {
    const res = await httpRequest(url, { headers: DIRECT_HEADERS, timeoutMs: 10_000 });
    if (res.status < 200 || res.status >= 300) return null;
    const data = JSON.parse(res.body.toString("utf8")) as MakerWorldResponse;
    if (!Array.isArray(data?.hits)) return null;
    return mapMakerWorldHits(data);
  } catch {
    return null;
  }
}

async function queryApi(page: Page, keyword: string, offset = 0): Promise<ModelResult[]> {
  // Fallback when direct server-side fetches get a Cloudflare 403: run the same
  // JSON request from inside a real browser on the makerworld.com origin.
  const pageUrl = `https://makerworld.com/en/search/models?keyword=${encodeURIComponent(keyword)}`;
  await page.goto(pageUrl, { waitUntil: "commit", timeout: 30_000 });

  const apiUrl = `${API_PATH}?keyword=${encodeURIComponent(keyword)}&limit=${RESULT_LIMIT}&offset=${offset}`;
  const callApi = () =>
    page.evaluate(async (url: string) => {
      const resp = await fetch(url, { headers: { Accept: "application/json" } });
      return { status: resp.status, body: await resp.text() };
    }, apiUrl);

  const waitForClearance = async (maxMs: number) => {
    await page.waitForLoadState("load", { timeout: maxMs }).catch(() => {});
    const deadline = Date.now() + Math.min(4_000, maxMs);
    while (Date.now() < deadline) {
      const title = await page.title().catch(() => "");
      if (title && !CHALLENGE_TITLE.test(title)) break;
      await page.waitForTimeout(400);
    }
  };

  let { status, body } = await callApi();
  if (status === 403) {
    // A fresh session sometimes needs the bot check's cookie first; let the
    // page finish loading so it can set one, then try once more.
    await waitForClearance(12_000);
    ({ status, body } = await callApi());
  }
  if (status === 403) {
    // Still refused: the long-lived session's MakerWorld cookies have likely
    // gone stale or been flagged. Drop them and start over once, waiting for
    // the fresh challenge to settle before calling the API.
    await page.context().clearCookies({ domain: /(^|\.)makerworld\.com$/ });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await waitForClearance(10_000);
    ({ status, body } = await callApi());
  }

  if (status !== 200) {
    throw new Error(`MakerWorld API returned ${status}`);
  }

  const data: MakerWorldResponse = JSON.parse(body);
  return mapMakerWorldHits(data);
}

export function searchMakerWorld(page: Page, query: string, pageNo = 1): Promise<ModelResult[]> {
  return queryApi(page, query, pageOffset(pageNo));
}

// An empty keyword makes the search API return its popular/trending feed.
export async function featuredMakerWorld(page: Page): Promise<ModelResult[]> {
  const direct = await searchMakerWorldApi("", 1);
  if (direct && direct.length > 0) return direct;
  return queryApi(page, "");
}
