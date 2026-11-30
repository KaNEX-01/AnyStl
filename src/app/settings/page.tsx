"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  disabledPlatformsForPreset,
  normalizeSearxngUrl,
  SEARCH_PRESET_IDS,
  SEARCH_PRESETS,
  SearchPresetId,
  SLICER_IDS,
  SLICERS,
  SlicerId,
} from "@/lib/settings";
import { setWizardOpen, updateSettings, useSettings } from "@/lib/useSettings";
import { useSourceFilter } from "@/lib/useSourceFilter";

const API_LABELS: Array<{ key: "thingiverse" | "myminifactory" | "cgtrader" | "cults3d" | "traceparts" | "searxng"; name: string; env: string }> = [
  { key: "thingiverse", name: "Thingiverse API", env: "THINGIVERSE_ACCESS_TOKEN" },
  { key: "myminifactory", name: "MyMiniFactory API", env: "MYMINIFACTORY_API_KEY" },
  { key: "cgtrader", name: "CGTrader API", env: "CGTRADER_ACCESS_TOKEN" },
  { key: "cults3d", name: "Cults3D GraphQL API", env: "CULTS3D_USERNAME + CULTS3D_API_KEY" },
  { key: "traceparts", name: "TraceParts Catalog API", env: "TRACEPARTS_*" },
  { key: "searxng", name: "SearXNG Fallback", env: "SEARXNG_URL" },
];

export default function SettingsPage() {
  const router = useRouter();
  const { settings, meta, loaded } = useSettings();
  const { available, applyDisabled } = useSourceFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [searxngUrlDraft, setSearxngUrlDraft] = useState<string | null>(null);
  const [searxngTesting, setSearxngTesting] = useState(false);
  const [searxngTestResult, setSearxngTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  const effectiveSearxngUrl = searxngUrlDraft ?? settings.searxngUrl;

  const toggleSearxng = async () => {
    setStatus(null);
    setSearxngTestResult(null);
    const next = !settings.searxngEnabled;
    const candidate = effectiveSearxngUrl.trim() ? normalizeSearxngUrl(effectiveSearxngUrl) : "";
    if (next && candidate === null) {
      setSearxngTestResult({
        ok: false,
        message: "Custom URL is invalid. Clear it for automatic public instances or enter a valid http:// or https:// URL.",
      });
      return;
    }

    setBusy(true);
    try {
      await updateSettings({
        searxngEnabled: next,
        ...(next && candidate ? { searxngUrl: candidate } : {}),
      });
      if (next && candidate) setSearxngUrlDraft(null);
      router.refresh();
      setStatus(
        next
          ? candidate
            ? `SearXNG mode enabled (${candidate}).`
            : "SearXNG mode enabled using automatic public instances."
          : "SearXNG mode disabled.",
      );
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not update SearXNG setting.");
    } finally {
      setBusy(false);
    }
  };

  const saveSearxng = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus(null);
    setSearxngTestResult(null);
    const normalized = normalizeSearxngUrl(effectiveSearxngUrl);
    if (normalized === null) {
      setSearxngTestResult({
        ok: false,
        message: "Enter a valid http:// or https:// SearXNG URL, or leave blank to use automatic public instances.",
      });
      return;
    }
    setBusy(true);
    try {
      await updateSettings({ searxngEnabled: true, searxngUrl: normalized });
      setSearxngUrlDraft(null);
      router.refresh();
      setStatus(
        normalized
          ? `SearXNG custom instance saved (${normalized}).`
          : "SearXNG switched to automatic public instances.",
      );
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not save SearXNG settings.");
    } finally {
      setBusy(false);
    }
  };

  const testSearxng = async () => {
    setSearxngTestResult(null);
    const trimmed = effectiveSearxngUrl.trim();
    const normalized = trimmed ? normalizeSearxngUrl(trimmed) : "";
    if (trimmed && !normalized) {
      setSearxngTestResult({
        ok: false,
        message: "Enter a valid http:// or https:// URL, or leave blank to test automatic public instances.",
      });
      return;
    }
    setSearxngTesting(true);
    try {
      const res = await fetch("/api/settings/searxng-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: normalized || "" }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        count?: number;
        instance?: string;
        mode?: "json" | "html";
        error?: string;
      };
      if (data.ok) {
        const modeLabel = data.mode === "html" ? "HTML" : "JSON";
        const hostLabel = data.instance ? ` via ${data.instance}` : "";
        setSearxngTestResult({
          ok: true,
          message: `Connected${hostLabel} (${modeLabel}) — returned ${data.count ?? 0} results.`,
        });
      } else {
        setSearxngTestResult({
          ok: false,
          message: data.error || "SearXNG connection test failed.",
        });
      }
    } catch (err) {
      setSearxngTestResult({
        ok: false,
        message: err instanceof Error ? err.message : "Could not reach test endpoint.",
      });
    } finally {
      setSearxngTesting(false);
    }
  };

  const selectSlicer = async (slicer: SlicerId) => {
    setBusy(true);
    setStatus(null);
    try {
      await updateSettings({ slicer, onboardingDone: true });
      setStatus(`Slicer updated to ${SLICERS[slicer].name}.`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not save slicer setting.");
    } finally {
      setBusy(false);
    }
  };

  const selectPreset = async (defaultPreset: SearchPresetId) => {
    setBusy(true);
    setStatus(null);
    try {
      applyDisabled(disabledPlatformsForPreset(defaultPreset, available));
      await updateSettings({ defaultPreset, onboardingDone: true });
      setStatus(`Applied "${SEARCH_PRESETS[defaultPreset].name}" site selection.`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not save preset.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex flex-1 flex-col gap-8 px-4 pb-12 sm:px-6 lg:px-10">
      <header className="flex flex-wrap items-end justify-between gap-4 pt-7">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-spool-text">Settings</h1>
          <p className="mt-1 max-w-2xl text-[15px] text-spool-muted">
            Configure your preferred 3D slicer, default search libraries, and view your local AnyStl setup.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setWizardOpen(true)}
          className="inline-flex h-9 items-center gap-2 rounded-full border border-spool-line-soft bg-spool-card/80 px-4 text-xs font-medium text-spool-text transition-colors hover:border-spool-accent/70"
        >
          Run setup wizard
        </button>
      </header>

      {status && (
        <p role="status" className="rounded-xl border border-spool-accent/40 bg-spool-accent/10 px-4 py-2.5 text-sm text-spool-accent-soft">
          {status}
        </p>
      )}

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold text-spool-text">Target 3D Slicer</h2>
          <p className="text-sm text-spool-muted">
            Choose which application opens when you click <strong>Send to Slicer</strong> on Printables, Thingiverse, free MyMiniFactory, and Wikimedia Commons models.
          </p>
        </div>
        <div className="grid max-w-3xl grid-cols-1 gap-2.5 sm:grid-cols-2">
          {SLICER_IDS.map((id) => {
            const info = SLICERS[id];
            const active = loaded && settings.slicer === id;
            return (
              <button
                key={id}
                type="button"
                disabled={busy}
                onClick={() => selectSlicer(id)}
                aria-pressed={active}
                className={`flex flex-col items-start gap-1 rounded-2xl border p-4 text-left transition-colors disabled:opacity-60 ${
                  active
                    ? "border-spool-accent bg-spool-accent/15 text-spool-text"
                    : "border-spool-line bg-spool-card text-spool-muted hover:border-spool-line hover:bg-spool-chip hover:text-spool-text"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-spool-text">{info.name}</span>
                  {active && (
                    <span className="rounded-full bg-spool-accent px-2 py-0.5 font-mono text-[10px] font-bold text-spool-side">
                      Active
                    </span>
                  )}
                </div>
                <span className="text-xs leading-relaxed text-spool-muted">{info.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold text-spool-text">Library Preset</h2>
          <p className="text-sm text-spool-muted">
            Quickly switch which groups of sites are enabled in your sidebar filter.
          </p>
        </div>
        <div className="grid max-w-3xl grid-cols-1 gap-2.5 sm:grid-cols-2">
          {SEARCH_PRESET_IDS.map((id) => {
            const info = SEARCH_PRESETS[id];
            const active = loaded && settings.defaultPreset === id;
            return (
              <button
                key={id}
                type="button"
                disabled={busy}
                onClick={() => selectPreset(id)}
                aria-pressed={active}
                className={`flex flex-col items-start gap-1 rounded-2xl border p-4 text-left transition-colors disabled:opacity-60 ${
                  active
                    ? "border-spool-accent bg-spool-accent/15 text-spool-text"
                    : "border-spool-line bg-spool-card text-spool-muted hover:border-spool-line hover:bg-spool-chip hover:text-spool-text"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-spool-text">{info.name}</span>
                  {active && (
                    <span className="rounded-full bg-spool-accent px-2 py-0.5 font-mono text-[10px] font-bold text-spool-side">
                      Active
                    </span>
                  )}
                </div>
                <span className="text-xs leading-relaxed text-spool-muted">{info.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="flex max-w-3xl flex-col gap-4 rounded-2xl border border-spool-line-soft bg-spool-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-spool-text">SearXNG Mode</h2>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                  loaded && settings.searxngEnabled
                    ? "bg-[#1C3A28] text-[#86EFAC]"
                    : "bg-spool-chip text-spool-dim"
                }`}
              >
                {loaded && settings.searxngEnabled
                  ? settings.searxngUrl
                    ? "Custom URL"
                    : "Auto"
                  : "Off"}
              </span>
            </div>
            <p className="mt-1 text-sm text-spool-muted">
              Flip on anytime (also available directly next to the search bar) to unlock{" "}
              <strong>Cults3D</strong> without an API key and speed up bot-checked sites. Works out of the box with
              automatic public instances — or enter your own self-hosted URL below.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={loaded && settings.searxngEnabled}
            disabled={busy || !loaded}
            onClick={toggleSearxng}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-60 ${
              loaded && settings.searxngEnabled
                ? "border-spool-accent bg-spool-accent"
                : "border-spool-line bg-spool-well"
            }`}
          >
            <span className="sr-only">Enable SearXNG mode</span>
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                loaded && settings.searxngEnabled ? "translate-x-5" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {loaded && settings.searxngEnabled && (
          <form onSubmit={saveSearxng} className="flex flex-col gap-3 border-t border-spool-line-soft pt-3">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="searxng-url"
                className="font-mono text-[11px] uppercase tracking-wide text-spool-dim"
              >
                Custom SearXNG instance URL (optional)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="searxng-url"
                  type="url"
                  value={effectiveSearxngUrl}
                  onChange={(e) => setSearxngUrlDraft(e.target.value)}
                  placeholder="Leave blank for automatic public instances (or e.g. http://127.0.0.1:8888)"
                  className="h-9 flex-1 rounded-xl border border-spool-line bg-spool-well px-3 font-mono text-xs text-spool-text placeholder:text-spool-dim focus:border-spool-accent focus:outline-none"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy || searxngTesting}
                    onClick={testSearxng}
                    className="inline-flex h-9 items-center rounded-xl border border-spool-line bg-spool-chip px-3.5 text-xs font-medium text-spool-text transition-colors hover:border-spool-accent/70 disabled:opacity-60"
                  >
                    {searxngTesting ? "Testing…" : "Test"}
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex h-9 items-center rounded-xl bg-spool-accent px-4 text-xs font-semibold text-spool-side transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {effectiveSearxngUrl.trim() ? "Save URL" : "Use Auto"}
                  </button>
                </div>
              </div>
              <p className="text-xs text-spool-dim">
                Blank uses automatic public SearXNG instances with failover. For a self-hosted instance, enabling{" "}
                <code className="font-mono text-spool-muted">json</code> under{" "}
                <code className="font-mono text-spool-muted">search.formats</code> gives the richest thumbnails.
              </p>
            </div>
            {searxngTestResult && (
              <p
                role="status"
                className={`rounded-xl border px-3 py-2 text-xs ${
                  searxngTestResult.ok
                    ? "border-[#2B593F] bg-[#1C3A28]/60 text-[#86EFAC]"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                }`}
              >
                {searxngTestResult.message}
              </p>
            )}
          </form>
        )}
      </section>

      <section className="flex max-w-3xl flex-col gap-3 rounded-2xl border border-spool-line-soft bg-spool-card p-5">
        <h2 className="text-lg font-semibold text-spool-text">Local storage & optional APIs</h2>
        {meta.dataDir && (
          <div className="flex flex-col gap-1 text-sm">
            <span className="font-mono text-[11px] uppercase tracking-wide text-spool-dim">Data folder (saved.json & settings.json)</span>
            <code className="break-all rounded-lg bg-spool-well px-3 py-2 font-mono text-xs text-spool-text">{meta.dataDir}</code>
          </div>
        )}
        {meta.apis && (
          <div className="flex flex-col gap-2 pt-2">
            <div className="flex items-center justify-between text-xs text-spool-muted">
              <span className="font-mono text-[11px] uppercase tracking-wide text-spool-dim">Optional server credentials (.env.local)</span>
              {meta.apis.noBrowser && (
                <span className="rounded-md bg-spool-chip px-2 py-0.5 font-mono text-[11px] text-spool-accent-soft">
                  ANYSTL_NO_BROWSER=1
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {API_LABELS.map((item) => {
                const on = meta.apis![item.key];
                return (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-xl border border-spool-line-soft bg-spool-well/60 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-spool-text">{item.name}</p>
                      <p className="truncate font-mono text-[10px] text-spool-dim">{item.env}</p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] ${
                        on ? "bg-[#1C3A28] text-[#86EFAC]" : "bg-spool-chip text-spool-dim"
                      }`}
                    >
                      {on ? "Configured" : "Not set"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
