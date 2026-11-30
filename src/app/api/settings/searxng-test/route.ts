import { NextRequest, NextResponse } from "next/server";
import { testSearxngConnection } from "@/lib/scrapers/searxng";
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
    rawUrl = body?.url ?? "";
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof rawUrl !== "string") {
    return NextResponse.json({ ok: false, error: "Invalid 'url'" }, { status: 400 });
  }

  const result = await testSearxngConnection(rawUrl.trim() || null);
  return NextResponse.json(result, { status: result.ok ? 200 : 200 });
}
