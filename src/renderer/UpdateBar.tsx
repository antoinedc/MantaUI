// UpdateBar.tsx — the ONE unified update banner (stage 3, BET-1098).
//
// All update states (desktop update, server/box update, CLI updates, the
// mandatory "must update" skew guard, and an update failure) render through a
// single component. Its copy — text, action label, tone, dismissibility — is
// produced by `describeUpdateBanner` in src/shared/updateTargets.mjs and
// passed straight through as props. One component, one usage; props carry the
// whole surface area.
//
// `tone` selects the semantic tint:
//   - "accent" (default) — a blue tint fading out to the right, a blue dot.
//   - "danger" — an update FAILED: the same row in a red tint with a red dot and red button text.
// `must` is the mandatory skew guard: the same row, loud (a solid accent fill, white text, a "!" mark, a white button).
// The look is wmChrome.css (`.wm-ubar`, approved mockup D): no box, no border, the product's secondary button for the action.
//
// `dismissible` defaults to true — most update rows are user-dismissible (a
// "remind me later" semantic). The mandatory skew-guard explicitly opts out
// (`dismissible: false`) so the banner sticks until the client is on a
// supported version.

import type { ReactNode } from "react";
import { X } from "lucide-react";

export type UpdateBarProps = {
  /** Main message text. Keep it under ~80 chars so it fits the titlebar width. */
  text: ReactNode;
  /** Visible version string (e.g. "0.4.1"). Rendered inside `text` if you
   *  pass plain string; for the skew guard this is usually left out. */
  version?: ReactNode;
  /** Primary button label. */
  actionLabel: string;
  /** Primary button click. Fire-and-forget; the component doesn't await. */
  onAction: () => void;
  /** Optional dismiss callback (× button). Required if `dismissible` is true;
   *  ignored when `dismissible` is false (no × button rendered). */
  onDismiss?: () => void;
  /** When true (default), show the × button. Skew guard passes false. */
  dismissible?: boolean;
  /** Semantic tint. "accent" (default) is today's look; "danger" renders a
   *  failed update in the danger tone (bg/border/button all swap). */
  tone?: "accent" | "danger";
  /** The mandatory update (the skew guard): the loud row. Wins over `tone`; it has no dismiss. */
  must?: boolean;
  /** When set, the bar renders a determinate progress bar in place of the
   *  action button. */
  progress?: { step: number; total: number; label: string; percent?: boolean };
  /** When true, the bar is in an IN-FLIGHT state: it renders an indeterminate
   *  progress bar (or the determinate `progress` if supplied) and NO action /
   *  dismiss buttons. Used while a box self-upgrade is running, so the restart
   *  phase shows a graceful "Restarting…" state instead of a frozen step. */
  busy?: boolean;
  /** Label shown when `busy` is true and `progress` is absent (e.g. a
   *  determinate step wouldn't make sense during the restart). */
  busyLabel?: string;
};

/**
 * Single update-banner component driven by `describeUpdateBanner`. `tone`
 * picks the semantic tint; everything else is copied verbatim from stage 1.
 */
export function UpdateBar({
  text,
  actionLabel,
  onAction,
  onDismiss,
  dismissible = true,
  tone = "accent",
  must = false,
  progress,
  busy = false,
  busyLabel = "Updating…",
}: UpdateBarProps) {
  const statusLabel = progress
    ? progress.percent
      ? `${progress.label} ${Math.round((progress.step / progress.total) * 100)}%`
      : `${progress.label} (${progress.step}/${progress.total})`
    : busy
      ? busyLabel
      : text;
  const rowTone = must ? "must" : tone === "danger" ? "danger" : "accent";
  return (
    // The row's padding (wmChrome.css `.wm-ubar`) reserves the OS caption-button strip on the right: this bar
    // renders ABOVE the titlebar row, so on Windows (titleBarOverlay) the minimize/maximize/close buttons are
    // painted over its right edge and sat on top of the action + dismiss buttons. `--titlebar-inset-right` is 0 on
    // macOS/Linux. The left pad is the mirror image: when this bar is the window's top edge and the sidebar is
    // hidden, it — not the header below it — owns the clearance for the macOS traffic lights (`--banner-inset-x`,
    // 0 otherwise). It is also the window's top edge, so it drags the window; its buttons opt out.
    <div className="wm-ubar titlebar-drag" data-tone={rowTone}>
      <span className="wm-ubar-text">{statusLabel}</span>
      <div className="wm-ubar-act">
        {busy || progress ? (
          <div
            className="shrink-0 w-32 h-1.5 rounded-full bg-accent/20 overflow-hidden relative"
            role="progressbar"
            aria-label={busyLabel}
            aria-valuenow={progress ? progress.step : undefined}
            aria-valuemin={progress ? 1 : undefined}
            aria-valuemax={progress ? progress.total : undefined}
          >
            {progress ? (
              <div
                className="h-full bg-accent"
                style={{ width: `${(progress.step / progress.total) * 100}%` }}
              />
            ) : (
              <div className="absolute h-full manta-sweep rounded-full bg-accent" />
            )}
          </div>
        ) : (
          <>
            <button
              onClick={() => {
                onAction();
              }}
              className="titlebar-no-drag wm-ubar-btn"
            >
              {actionLabel}
            </button>
            {dismissible && onDismiss && (
              <button onClick={() => onDismiss()} className="titlebar-no-drag wm-ubar-x" title="Dismiss" aria-label="Dismiss update">
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
