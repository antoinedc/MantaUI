// The small drawn parts of the work-modes Settings (round 8 §2, mockup `#settings`): a state pill, a provider mark and a meter row. They only show readings the
// cards already have; none of them reads, writes or asks for anything. CSS: settingsWm.css.

import type { ReactNode } from "react";
import { projectHue } from "../../shared/projectHue.mjs";

export type PillTone = "ok" | "warn" | "danger" | "quiet" | "run";

/** A state in words, with its colour as a dot: the colour is never the only carrier (the words are always there). */
export function StatePill({ tone, children }: { tone: PillTone; children: ReactNode }) {
  return (
    <span className="wm-pill" data-tone={tone}>
      {/* `run`: Manta is busy with it; the dot pulses as the sidebar's running dot does */}
      <i aria-hidden="true" className={tone === "run" ? "motion-safe:animate-pulse" : undefined} />
      {children}
    </span>
  );
}

/** The provider's mark: its first letter on a stable hue (the same eight hues projects use), so a provider keeps its colour. */
export function ProviderTile({ id, name }: { id: string; name: string }) {
  return (
    <span className="wm-tile" aria-hidden="true" style={{ background: projectHue(id) }}>
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** One meter row: label, bar, percentage, and the reset line. `tone` is the box's colour band for the figure; none means the brand colour. */
export function Meter({
  label,
  pct,
  tone,
  note,
}: {
  label: string;
  /** 0–100, or null when the reading belongs to a window that has already ended (shown as "—", like the composer dial). */
  pct: number | null;
  tone?: string | null;
  /** The reset line (and pace), already worded by the caller. */
  note?: string | null;
}) {
  const clamped = pct == null ? null : Math.max(0, Math.min(100, Math.round(pct)));
  return (
    <div className="wm-meter">
      <span className="wm-meter-l">{label}</span>
      <span className="wm-meter-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={clamped ?? undefined} aria-valuetext={clamped == null ? "resetting" : undefined}>
        <i data-tone={tone ?? undefined} style={{ width: `${clamped ?? 0}%` }} />
      </span>
      <span className="wm-meter-v">{clamped == null ? "—" : `${clamped}%`}</span>
      <span className="wm-meter-r">{note ?? ""}</span>
    </div>
  );
}
