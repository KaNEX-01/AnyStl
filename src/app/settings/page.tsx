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
  const [searxngExpanded, setSearxngExpanded] = useState(false);
  const [searxngTesting, setSearxngTesting] = useState(false);
  const [searxngTestResult, setSearxngTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  const effectiveSearxngUrl = searxngUrlDraft ?? settings.searxngUrl;
  const showSearxngConfig = settings.searxngEnabled || searxngExpanded;

  const toggleSearxng = async () => {
    setStatus(null);
    setSearxngTestResult(null);
    if (settings.searxngEnabled) {
      setBusy(true);
      try {
        await updateSettings({ searxngEnabled: false });
        setSearxngExpanded(false);
        router.refresh();
        setStatus("SearXNG fallback disabled.");
      } catch (err) {
        setStatus(err instanceof Error ? err.message : "Could not disable SearXNG.");
      } finally {
        setBusy(false);
      }
      return;
    }

    const candidate = normalizeSearxngUrl(effectiveSearxngUrl);
    if (!candidate) {
      setSearxngExpanded(true);
      setStatus("Enter your SearXNG instance URL below and click Save to enable it.");
      return;
    }

    setBusy(true);
    try {
      await updateSettings({ searxngEnabled: true, searxngUrl: candidate });
      setSearxngUrlDraft(null);
      setSearxngExpanded(true);
      router.refresh();
      setStatus(`SearXNG fallback enabled (${candidate}).`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not enable SearXNG.");
    } finally {
      setBusy(false);
    }
  };

  const saveSearxng = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus(null);
    setSearxngTestResult(null);
    const normalized = normalizeSearxngUrl(effectiveSearxngUrl);
    if (normalized === null || normalized === "") {
      setSearxngTestResult({
        ok: false,
        message: "Enter a valid http:// or https:// SearXNG URL (for example http://127.0.0.1:8888).",
      });
      return;
    }
    setBusy(true);
    try {
      await updateSettings({ searxngEnabled: true, searxngUrl: normalized });
      setSearxngUrlDraft(null);
      setSearxngExpanded(true);
      router.refresh();
      setStatus(`SearXNG fallback enabled (${normalized}).`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not save SearXNG settings.");
    } finally {
      setBusy(false);
    }
  };

  const testSearxng = async () => {
    setSearxngTestResult(null);
    const normalized = normalizeSearxngUrl(effectiveSearxngUrl);
    if (!normalized) {
      setSearxngTestResult({
        ok: false,
        message: "Enter a valid http:// or https:// URL first.",
      });
      return;
    }
    setSearxngTesting(true);
    try {
      const res = await fetch("/api/settings/searxng-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: normalized }),
      });
      const data = (await res.json()) as { ok?: boolean; count?: number; error?: string };
      if (data.ok) {
        setSearxngTestResult({
          ok: true,
          message: `Connected! SearXNG returned ${data.count ?? 0} JSON results.`,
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
              <h2 className="text-lg font-semibold text-spool-text">SearXNG Fallback (Optional)</h2>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                  loaded && settings.searxngEnabled
                    ? "bg-[#1C3A28] text-[#86EFAC]"
                    : "bg-spool-chip text-spool-dim"
                }`}
              >
                {loaded && settings.searxngEnabled ? "Enabled" : "Off by default"}
              </span>
            </div>
            <p className="mt-1 text-sm text-spool-muted">
              Disabled by default. Optionally connect a self-hosted SearXNG JSON instance to unlock{" "}
              <strong>Cults3D</strong> without an API key and act as a fallback when a bot-checked site blocks automated
              searches.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={loaded && settings.searxngEnabled}
            disabled={busy || !loaded}
            onClick={toggleSearxng}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-60 ${
              loaded && settings.searxngEnabled
                ? "border-spool-accent bg-spool-accent"
                : "border-spool-line bg-spool-well"
            }`}
          >
            <span className="sr-only">Enable SearXNG fallback</span>
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                loaded && settings.searxngEnabled ? "translate-x-5" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {showSearxngConfig && (
          <form onSubmit={saveSearxng} className="flex flex-col gap-3 border-t border-spool-line-soft pt-3">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="searxng-url"
                className="font-mono text-[11px] uppercase tracking-wide text-spool-dim"
              >
                SearXNG instance URL
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="searxng-url"
                  type="url"
                  value={effectiveSearxngUrl}
                  onChange={(e) => setSearxngUrlDraft(e.target.value)}
                  placeholder="http://127.0.0.1:8888"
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
                    Save & Enable
                  </button>
                </div>
              </div>
              <p className="text-xs text-spool-dim">
                Make sure <code className="font-mono text-spool-muted">json</code> is enabled under{" "}
                <code className="font-mono text-spool-muted">search.formats</code> in your SearXNG{" "}
                <code className="font-mono text-spool-muted">settings.yml</code>.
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
