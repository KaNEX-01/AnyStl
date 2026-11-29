import { NextRequest, NextResponse } from "next/server";
import { normalizeSearxngUrl } from "@/lib/settings";
import { isLoopbackHost, isLoopbackOrigin } from "@/lib/slicerOpen";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  if (!isLoopbackHost(host) || (origin !== null && !isLoopbackOrigin(origin))) {
    return NextResponse.json({ error: "Testing SearXNG is only allowed from a local AnyStl session" }, { status: 403 });
  }

  let rawUrl: unknown = "";
  try {
    const body = (await request.json()) as Record<string, unknown>;
    rawUrl = body?.url;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const base = normalizeSearxngUrl(rawUrl);
  if (!base) {
    return NextResponse.json(
      { ok: false, error: "Enter a valid http:// or https:// SearXNG URL (for example http://127.0.0.1:8888)." },
      { status: 400 },
    );
  }

  const target = new URL(`${base}/search`);
  target.search = new URLSearchParams({ q: "benchy", format: "json" }).toString();

  try {
    const response = await fetch(target.href, {
      headers: { Accept: "application/json", "User-Agent": "AnyStl/0.3" },
      signal: AbortSignal.timeout(6_000),
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      return NextResponse.json({
        ok: false,
        error: `SearXNG returned HTTP ${response.status}. Make sure JSON format is enabled in SearXNG settings.yml.`,
      });
    }
    const data = (await response.json()) as { results?: unknown };
    if (!Array.isArray(data?.results)) {
      return NextResponse.json({
        ok: false,
        error: "Connected, but response is not valid SearXNG JSON (check formats: [html, json] in settings.yml).",
      });
    }
    return NextResponse.json({ ok: true, count: data.results.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Connection failed";
    return NextResponse.json({
      ok: false,
      error: `Could not reach ${base}: ${msg}`,
    });
  }
}
