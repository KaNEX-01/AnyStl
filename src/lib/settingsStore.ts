import { promises as fs, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { appDataDir } from "./dataDir";
import { AppSettings, DEFAULT_SETTINGS, sanitizeSettings } from "./settings";

const SETTINGS_FILE = path.join(appDataDir(), "settings.json");

let queue: Promise<unknown> = Promise.resolve();
let cachedSettings: AppSettings | null = null;
let cachedMtimeMs: number | null = null;
let cachedHasExplicitSearxng = false;

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

function updateCache(raw: unknown, sanitized: AppSettings, mtimeMs: number | null) {
  cachedSettings = sanitized;
  cachedMtimeMs = mtimeMs;
  cachedHasExplicitSearxng = Boolean(
    raw && typeof raw === "object" && !Array.isArray(raw) && "searxngEnabled" in (raw as Record<string, unknown>),
  );
}

function currentMtimeMs(): number | null {
  try {
    return statSync(SETTINGS_FILE).mtimeMs;
  } catch {
    return null;
  }
}

function readSyncIntoCache(): AppSettings {
  const mtime = currentMtimeMs();
  if (cachedSettings !== null && mtime === cachedMtimeMs) {
    return cachedSettings;
  }
  if (mtime === null) {
    const defaults = { ...DEFAULT_SETTINGS };
    updateCache(null, defaults, null);
    return defaults;
  }
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    const sanitized = sanitizeSettings(raw);
    updateCache(raw, sanitized, mtime);
    return sanitized;
  } catch {
    return cachedSettings ?? { ...DEFAULT_SETTINGS };
  }
}

async function read(): Promise<AppSettings> {
  try {
    const [stat, content] = await Promise.all([fs.stat(SETTINGS_FILE), fs.readFile(SETTINGS_FILE, "utf8")]);
    const raw = JSON.parse(content);
    const sanitized = sanitizeSettings(raw);
    updateCache(raw, sanitized, stat.mtimeMs);
    return sanitized;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const defaults = { ...DEFAULT_SETTINGS };
      updateCache(null, defaults, null);
      return defaults;
    }
    throw err;
  }
}

async function write(settings: AppSettings): Promise<void> {
  await fs.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(settings, null, 2));
  await fs.rename(tmp, SETTINGS_FILE);
  updateCache(settings, settings, currentMtimeMs());
}

export function getSettingsSync(): AppSettings {
  return readSyncIntoCache();
}

/** True when settings.json explicitly records a searxngEnabled toggle choice. */
export function hasExplicitSearxngSettingSync(): boolean {
  readSyncIntoCache();
  return cachedHasExplicitSearxng;
}

export function getSettings(): Promise<AppSettings> {
  return serialized(read);
}

export function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return serialized(async () => {
    const current = await read();
    const next = sanitizeSettings({ ...current, ...patch });
    await write(next);
    return next;
  });
}

export function settingsDataDir(): string {
  return appDataDir();
}
