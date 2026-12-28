// The status pill (mockup `.pill`) and, on the project page, the rule that explains it (round 6 §1, mockup `#rule`): press the pill and a small panel lists the five states, the
// first row that matches wins, the matched one marked, each with this project's own figure. The panel is a native popover (`popover` + `popovertarget`: top layer, light dismiss,
// Esc, focus back to the pill; guides `declarative-dialog-popover-control`, `html`); `commandfor` needs Chromium 135 and the desktop ships 126. Popover is "newly available" for the web client,
// so where it is missing the pill toggles the same panel by hand (open / closed; Esc and a press outside close it, as the panel's own text says) instead of doing nothing.

import { useEffect, useId, useRef, useState } from "react";
import type { StatusBlock } from "../../shared/workTypes";
import { pillOf, ruleRows, type PillTone } from "./projectView";
import { useRecoveryOn } from "./workModes";

export function Pill({ tone, label }: { tone: PillTone; label: string }) {
  return (
    <span className={`wm-pill wm-pill-${tone}`}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

/** The chip-border tone that matches each pill's own colour (`.wm-pill-*`); "you" is the accent, the default. */
const CHIP_TONE: Record<PillTone, string | undefined> = { ok: "ok", you: undefined, wait: "wait", bad: "danger", idle: "quiet" };

const hasPopover = (): boolean => typeof HTMLElement !== "undefined" && Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "popover");

export function StatusPill({ status, name }: { status: StatusBlock; name: string }) {
  const id = useId();
  const native = hasPopover();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { tone, label } = pillOf(status);
  const rows = ruleRows(status, useRecoveryOn());

  useEffect(() => {
    if (native || !open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    // a press outside the panel closes it (the pill's own press toggles it, so it is not "outside")
    const onPress = (e: Event) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  }, [native, open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className="wm-pillbtn wm-tone-chip-host"
        data-tone={CHIP_TONE[tone]}
        aria-label="How this status is decided"
        aria-expanded={native ? undefined : open}
        onClick={native ? undefined : () => setOpen((o) => !o)}
        {...(native ? ({ popovertarget: id } as object) : {})}
      >
        <Pill tone={tone} label={label} />
      </button>
      <div id={id} ref={panel} className="wm-rule" data-testid="wm-rule" hidden={!native && !open} {...(native ? ({ popover: "auto" } as object) : {})}>
        <b>How {name}’s status is decided</b> <span className="wm-muted">· from counts, no model</span>
        <table>
          <tbody>
            {rows.map((r) => (
              <tr key={r.state} data-state={r.state} data-matched={r.matched || undefined}>
                <td>{r.name}</td>
                <td>{r.when}</td>
                <td className={r.matched ? "wm-yes" : undefined}>
                  {r.figure}
                  {r.matched && <span aria-label="matches"> ✓</span>}
                  {r.note && <span className="wm-muted"> ({r.note})</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="wm-small wm-muted">The first row that matches wins. Press Esc or click outside it to close.</p>
      </div>
    </>
  );
}
