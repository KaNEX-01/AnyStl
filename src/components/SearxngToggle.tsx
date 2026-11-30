"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { updateSettings, useSettings } from "@/lib/useSettings";

interface Props {
  /** Called right after the setting is saved so an active search can refresh. */
  onToggled?: (enabled: boolean) => void;
  compact?: boolean;
}

export function SearxngToggle({ onToggled, compact = false }: Props) {
  const router = useRouter();
  const { settings, loaded } = useSettings();
  const [busy, setBusy] = useState(false);

  const enabled = loaded && settings.searxngEnabled;
  const customUrl = settings.searxngUrl.trim();

  const toggle = async () => {
    if (busy || !loaded) return;
    const next = !settings.searxngEnabled;
    setBusy(true);
    try {
      await updateSettings({ searxngEnabled: next });
      router.refresh();
      onToggled?.(next);
    } catch {
      // updateSettings rolls back optimistic state on error.
    } finally {
      setBusy(false);
    }
  };

  const title = enabled
    ? customUrl
      ? `SearXNG mode is ON (${customUrl}) — click to turn off`
      : "SearXNG mode is ON (automatic public instances) — unlocks Cults3D and fast fallback for bot-checked sites. Click to turn off."
    : "Turn on SearXNG mode — unlocks Cults3D without an API key and searches bot-checked sites automatically (no setup needed)";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      disabled={busy || !loaded}
      onClick={toggle}
      title={title}
      className={`inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-full border font-medium transition-all disabled:cursor-wait disabled:opacity-60 ${
        compact ? "h-9 px-3 text-xs" : "h-8 px-3.5 text-xs"
      } ${
        enabled
          ? "border-[#2B593F] bg-[#1C3A28]/75 text-[#86EFAC] hover:border-[#3A7A56] hover:bg-[#1C3A28]"
          : "border-spool-line-soft bg-spool-card/80 text-spool-muted hover:border-spool-line hover:text-spool-text"
      }`}
    >
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full transition-colors ${
          enabled ? "bg-[#4ADE80] shadow-[0_0_8px_rgba(74,222,128,0.75)]" : "bg-spool-dim"
        }`}
      />
      <span>SearXNG</span>
      <span
        className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none ${
          enabled ? "bg-[#22C55E]/20 text-[#86EFAC]" : "bg-spool-well text-spool-dim"
        }`}
      >
        {enabled ? "ON" : "OFF"}
      </span>
    </button>
  );
}
