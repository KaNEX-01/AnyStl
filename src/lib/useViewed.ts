"use client";

import { useSyncExternalStore } from "react";
import { ModelResult } from "./types";

// Models opened on their own site (middle/ctrl-click on a card, or "Open on…"
// in the preview), newest first. Kept in this browser only, like search history.
const STORAGE_KEY = "anystl-viewed";
const MAX_VIEWED = 500;

export interface ViewedModel extends ModelResult {
  viewedAt: number;
}

const EMPTY: ViewedModel[] = [];
let cachedRaw: string | null = null;
let cachedList: ViewedModel[] = EMPTY;
let cachedUrls = new Set<string>();
const listeners = new Set<() => void>();

function emitViewed() {
  listeners.forEach((l) => l());
}

function onStorageEvent(e: StorageEvent) {
  if (e.key === null || e.key === STORAGE_KEY) emitViewed();
}

function readViewed(): ViewedModel[] {
  if (typeof window === "undefined") return EMPTY;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === cachedRaw) return cachedList;
    cachedRaw = raw;
    const data = raw ? JSON.parse(raw) : [];
    cachedList = Array.isArray(data) ? data : EMPTY;
  } catch {
    cachedRaw = null;
    cachedList = EMPTY;
  }
  cachedUrls = new Set(cachedList.map((m) => m.url));
  return cachedList;
}

function write(list: ViewedModel[]) {
  try {
    const raw = JSON.stringify(list);
    localStorage.setItem(STORAGE_KEY, raw);
    cachedRaw = raw;
    cachedList = list;
    cachedUrls = new Set(list.map((m) => m.url));
  } catch (err) {
    console.error(err);
  }
  emitViewed();
}

function subscribe(callback: () => void): () => void {
  if (listeners.size === 0 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorageEvent);
  }
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorageEvent);
    }
  };
}

/** Records that `model` was opened on its site, moving it to the top. */
export function recordViewed(model: ModelResult) {
  // Merged duplicates are a view-time grouping; store the model itself.
  const entry: ViewedModel = { ...model, viewedAt: Date.now() };
  delete entry.alternates;
  const list = readViewed().filter((m) => m.url !== model.url);
  write([entry, ...list].slice(0, MAX_VIEWED));
}

export function clearViewed() {
  write([]);
}

export function useViewed() {
  const viewed = useSyncExternalStore(subscribe, readViewed, () => EMPTY);
  return { viewed, isViewed: (url: string) => cachedUrls.has(url) };
}

/** Individual cards only re-render when their own opened state changes. */
export function useIsViewed(url: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      readViewed();
      return cachedUrls.has(url);
    },
    () => false,
  );
}
