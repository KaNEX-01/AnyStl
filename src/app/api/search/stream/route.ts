import { NextRequest, NextResponse } from "next/server";
import { PLATFORMS } from "@/lib/platforms";
import { Platform, SearchStreamEvent } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * The same search as /api/search, streamed as newline-delimited JSON: one
 * "source" line per site as soon as it answers, then a final "done" line.
 */
export async function GET(request: NextRequest) {
  const { searchStream } = await import("@/lib/scrapers");
  const query = request.nextUrl.searchParams.get("q")?.trim();

  if (!query) {
    return NextResponse.json({ error: "Missing query parameter 'q'" }, { status: 400 });
  }

  const page = Math.min(Math.max(Number(request.nextUrl.searchParams.get("page")) || 1, 1), 50);
  const sources = request.nextUrl.searchParams
    .get("sources")
    ?.split(",")
    .filter((p): p is Platform => p in PLATFORMS);

  const run = async (send: (event: SearchStreamEvent) => void, signal?: AbortSignal) => {
    try {
      await searchStream(query, page, sources, (outcome) => send({ type: "source", ...outcome }), signal);
      if (!signal?.aborted) send({ type: "done", page });
    } catch (error) {
      if (signal?.aborted) return;
      console.error("Search failed:", error);
      send({ type: "error", error: `Search failed: ${error}` });
    }
  };

  // Use the same provider outcomes without a long-lived NDJSON connection
  // for WebViews that stall when reading the streamed response.
  if (request.nextUrl.searchParams.get("buffered") === "1") {
    const events: SearchStreamEvent[] = [];
    await run((event) => events.push(event), request.signal);
    const body = JSON.stringify(events);
    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body)),
        "Cache-Control": "no-store, no-transform",
      },
    });
  }

  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  const onRequestAbort = () => streamAbort.abort();
  request.signal.addEventListener("abort", onRequestAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: SearchStreamEvent) => {
        if (!open || streamAbort.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          open = false; // the client went away
          streamAbort.abort();
        }
      };
      try {
        await run(send, streamAbort.signal);
      } finally {
        request.signal.removeEventListener("abort", onRequestAbort);
        if (open) {
          try {
            controller.close();
          } catch {}
        }
      }
    },
    cancel() {
      streamAbort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
