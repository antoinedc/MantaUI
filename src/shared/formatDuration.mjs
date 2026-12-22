// formatDuration.mjs — the compact duration ladder shared by the renderer (usage
// popover, timers) and the box (the Accounts words, #108): one function, so a
// wait never reads "1440m" on one surface and "1d" on another. Pure, no I/O.
// Mirrored by the iOS `SessionTimerFormat.compact` / `formatResetDistance` ports.

// Canonical compact *timer* format: "2h57m" / "57m" / "2h" / "45s". No spaces,
// h/m/s abbreviations; seconds shown only under a minute; hours drop the
// minutes when they're zero.
export function formatTimerDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

// The relative "how far away" distance, floored to at most two units:
// "45m" / "2h10m" / "2d4h". Pure arithmetic — no locale involvement.
export function formatResetDistance(deltaMs) {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return "now";
  if (deltaMs < 60_000) return "under a minute";
  if (deltaMs < 86_400_000) return formatTimerDuration(deltaMs);
  const d = Math.floor(deltaMs / 86_400_000);
  const hh = Math.floor((deltaMs % 86_400_000) / 3_600_000);
  return hh === 0 ? `${d}d` : `${d}d${hh}h`;
}

// A wait the Accounts rows print. A partial minute counts as the next one and
// nothing reads "0m" / "under a minute" (the retry text's 1-minute floor), then
// the ladder above.
export function formatWait(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return formatResetDistance(Math.ceil(ms / 60_000) * 60_000);
}
