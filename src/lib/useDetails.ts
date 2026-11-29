"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { ModelDetails, ModelResult } from "./types";

// Details fetched for the quick preview, kept for the session so cards can
// show license / file-type badges for models already looked at.
const details = new Map<string, ModelDetails>();
const inFlight = new Map<string, Promise<ModelDetails>>();
const listenersByUrl = new Map<string, Set<() => void>>();

function notifyUrl(url: string) {
  const subs = listenersByUrl.get(url);
  if (!subs) return;
  subs.forEach((l) => l());
}

function subscribeUrl(url: string | undefined, listener: () => void) {
  if (!url) return () => {};
  let subs = listenersByUrl.get(url);
  if (!subs) {
    subs = new Set();
    listenersByUrl.set(url, subs);
  }
  subs.add(listener);
  return () => {
    subs!.delete(listener);
    if (subs!.size === 0) listenersByUrl.delete(url);
  };
}

function fetchDetails(model: ModelResult): Promise<ModelDetails> {
  const known = details.get(model.url);
  if (known) return Promise.resolve(known);
  let pending = inFlight.get(model.url);
  if (!pending) {
    const params = new URLSearchParams({ url: model.url, platform: model.platform });
    pending = fetch(`/api/details?${params}`)
      .then((r) => {
        if (!r.ok) throw new Error("Could not read the model details.");
        return r.json() as Promise<ModelDetails>;
      })
      .catch((err) => ({ url: model.url, images: [], formats: [], error: String(err) }))
      .then((d) => {
        details.set(model.url, d);
        inFlight.delete(model.url);
        notifyUrl(model.url);
        return d;
      });
    inFlight.set(model.url, pending);
  }
  return pending;
}

/** Details for `model` once known; `load` starts fetching them. */
export function useDetails(model: ModelResult | null, load = false): ModelDetails | undefined {
  const url = model?.url;
  const subscribe = useCallback((listener: () => void) => subscribeUrl(url, listener), [url]);
  const entry = useSyncExternalStore(
    subscribe,
    () => (url ? details.get(url) : undefined),
    () => undefined,
  );
  useEffect(() => {
    if (model && load) fetchDetails(model);
  }, [model, load]);
  return entry;
}
