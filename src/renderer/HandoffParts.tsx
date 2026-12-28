// ===== Auto-handoff — UI pieces (spec 2026-12-25-handoff-one-conversation.md §4) =====
//
//   - HandoffStateRow: the thin row at the end of the thread: suggested, waiting, running, failed.
//   - HandoffRow: the same line in a continued conversation, over the handoff message (done).
//   - EarlierPartFold: an older box's way from a continued agent conversation to its earlier parts.
//   - PreviousSessionBar: replaces the composer while a previous session is open.
//   - HandoffModeToggle: the "Handoff: auto|suggest|off" control by the trust row.
//
// All of it is presentational over handoff.ts (rules); effects are handed in or
// come from handoffActions.ts.

import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRightLeft } from "lucide-react";
import type { HandoffMode } from "../shared/api";
import { Button } from "./Button";
import { renderMarkdown } from "./MarkdownBody";
import {
  describeHandoffMode,
  failedReason,
  nextHandoffMode,
  normalizeHandoffMode,
  type EarlierPartView,
  type HandoffRowState,
} from "./handoff";
import { setGroupExpanded, useGroupExpanded } from "./toolGroupExpansion";
import { formatClockTime } from "./chatUtils";
import { useHandoffSession } from "./handoffStore";
import { setSessionHandoffMode } from "./handoffActions";
import { StatusLogo } from "./work/StatusLogo";

// ---------------------------------------------------------------------------
// The row at the end of the thread
// ---------------------------------------------------------------------------

/** One thin line, ruled on both sides; only its content changes (docs/screens/handoff/proposal.html `.ho`). */
export const HandoffStateRow = memo(function HandoffStateRow({
  row,
  onHandOff,
}: {
  row: HandoffRowState;
  /** Start the suggested handoff. Resolves when the box answered (a refusal is reported by the caller). */
  onHandOff: (id: string) => Promise<void>;
}) {
  const [starting, setStarting] = useState(false);
  const going = row.state === "waiting" || row.state === "running";
  const rule = <span aria-hidden="true" className={`h-px min-w-6 flex-1 ${going ? "bg-accent/55" : "bg-border"}`} />;
  return (
    <div
      className={`flex min-h-7 items-center gap-3 text-label text-text-muted ${going ? "font-medium" : ""}`}
      data-testid="handoff-state-row"
      data-state={row.state}
    >
      {rule}
      {row.state === "suggested" && (
        <span className="flex min-w-0 flex-wrap items-center justify-center gap-2 text-center">
          This conversation is getting long
          <Button
            tone="default"
            loading={starting}
            disabled={starting}
            onClick={() => {
              setStarting(true);
              void onHandOff(row.id).finally(() => setStarting(false));
            }}
          >
            Hand off
          </Button>
        </span>
      )}
      {going && (
        <span className="flex min-w-0 items-center gap-2">
          <StatusLogo state="run" label={row.state === "waiting" ? "Waiting" : undefined} />
          {row.state === "waiting" ? "Handing off when this turn ends…" : "Handing off…"}
        </span>
      )}
      {row.state === "failed" && (
        <span className="min-w-0 text-balance break-words text-center">
          <em className="font-medium not-italic text-danger">Couldn’t hand off{failedReason(row.reason)[0]}</em>
          {failedReason(row.reason).slice(1)} You can keep writing.
        </span>
      )}
      {rule}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Successor chrome
// ---------------------------------------------------------------------------

/**
 * The handoff, in the conversation it continued (docs/screens/handoff/proposal.html): one thin line, ruled on both
 * sides, that opens to the handoff message in place, scrolling in its own area. A native `<details>`: keyboard,
 * find-in-page and screen readers come with it. Which rows are open is remembered outside the row (it is unmounted
 * when scrolled away). Without `text` (a handoff whose message the box can't name) it is the plain line.
 */
export const HandoffRow = memo(function HandoffRow({
  messageId,
  text,
  at,
  onPress,
}: {
  messageId?: string;
  text?: string;
  at?: number;
  /** The reader pressed the line (click or keyboard): the transcript stops following its tail, so the message opens in place. */
  onPress?: () => void;
}) {
  const key = messageId ? handoffRowKey(messageId) : null;
  const [open] = useGroupExpanded(key);
  const line = <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />;
  if (!key || text == null) {
    return (
      <div className="flex min-h-7 items-center gap-3 text-meta text-text-faint" data-testid="handoff-row">
        {line}
        <span>Handoff</span>
        {line}
      </div>
    );
  }
  const stamp = at ? formatClockTime(at) : null;
  return (
    <div className="group relative" data-message-id={messageId}>
      {stamp && (
        <span
          aria-hidden
          className="pointer-events-none absolute left-full top-[9px] ml-2 select-none whitespace-nowrap text-[10px] leading-none tabular-nums text-text-faint opacity-0 transition-opacity group-hover:opacity-100"
        >
          {stamp}
        </span>
      )}
      <details
        className="group/fold manta-handoff-row text-meta text-text-faint"
        data-testid="handoff-row"
        open={open}
        onToggle={(e) => setGroupExpanded(key, e.currentTarget.open)}
      >
        <summary
          onClick={onPress}
          className="flex min-h-7 cursor-pointer list-none items-center gap-3 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          {line}
          <span>
            Handoff ·{" "}
            <span className="underline underline-offset-2">{open ? "Hide" : "Show"} message</span>
          </span>
          {line}
        </summary>
        <div
          className="mt-2 max-h-[290px] overflow-y-auto break-words rounded-lg bg-bg-elev px-[18px] py-[14px] text-label text-text-muted [&_:first-child]:mt-0"
          tabIndex={0}
          role="group"
          aria-label="Handoff message"
          data-testid="handoff-message"
          data-handoff-message
        >
          {renderMarkdown(text)}
        </div>
      </details>
    </div>
  );
});

/** Where a row's open state lives (toolGroupExpansion), so a jump to a hit inside the message can open it. */
export const handoffRowKey = (messageId: string): string => `handoff:${messageId}`;

const dayMonth = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * A continued conversation's "Earlier part" (docs/screens/agents/conversations-combined-v2.html `.cont`): one quiet line at the top of
 * the transcript, ruled on both sides, that opens (a native `<details>`: find-in-page, keyboard and screen readers come with it) to
 * the summary that was carried over, with the way to READ the earlier part itself — the ordinary read-only "previous session" view
 * with its Back to current bar — and any parts older still.
 */
export const EarlierPartFold = memo(function EarlierPartFold({ earlier, onOpen }: { earlier: EarlierPartView; onOpen: (id: string) => void }) {
  const when = dayMonth(earlier.at);
  return (
    <details className="group/fold text-meta text-text-faint" data-testid="earlier-part">
      <summary className="flex cursor-pointer list-none items-center gap-3 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="h-px flex-1 bg-border-subtle group-open/fold:bg-accent" />
        <span>
          Earlier part · until {when} ·{" "}
          <span className="underline underline-offset-2 group-open/fold:no-underline" data-testid="earlier-part-toggle">
            Show summary
          </span>
        </span>
        <span aria-hidden="true" className="h-px flex-1 bg-border-subtle group-open/fold:bg-accent" />
      </summary>
      <div className="mt-2 rounded-md bg-bg-elev p-3 text-label text-text-muted" data-testid="earlier-part-body">
        <p className="m-0 mb-1 text-meta text-text-faint">
          This conversation filled up on {when} and continued in a fresh session.{earlier.summary ? " Summary of the earlier part:" : ""}
        </p>
        {earlier.summary && <div className="break-words">{renderMarkdown(earlier.summary)}</div>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button tone="default" onClick={() => onOpen(earlier.nearest.id)} title="Reads the earlier part here, read-only">
            Open earlier part
          </Button>
          {earlier.older.map((p) => (
            <Button key={p.id} tone="ghost" onClick={() => onOpen(p.id)} title={p.title ? `Reads “${p.title}” here, read-only` : "Reads this older part here, read-only"}>
              Open an older part · {dayMonth(p.at)}
            </Button>
          ))}
        </div>
      </div>
    </details>
  );
});

/** Replaces the composer while a previous session is open: no send is possible. */
export const PreviousSessionBar = memo(function PreviousSessionBar({
  label,
  deleted,
  onBack,
}: {
  label: string;
  deleted: boolean;
  onBack: () => void;
}) {
  return (
    <div
      className="shrink-0 mx-auto w-full px-4 py-3 flex items-center gap-3 border-t border-border-subtle text-meta"
      style={{ maxWidth: "var(--measure)" }}
      data-testid="handoff-previous-bar"
    >
      <span className="min-w-0 flex-1 truncate text-text-muted" title={label}>
        {deleted ? "This session was deleted." : `Viewing a previous session — ${label} (read-only)`}
      </span>
      <Button tone="primary" onClick={onBack}>
        Back to current
      </Button>
    </div>
  );
});

/** The pane body for a previous session whose conversation is gone. */
export function DeletedSessionNotice({ children }: { children?: ReactNode }) {
  return (
    <div className="flex-1 min-h-0 flex items-center justify-center text-body text-text-faint" data-testid="handoff-deleted">
      {children ?? "This session was deleted."}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mode control
// ---------------------------------------------------------------------------

/**
 * "Handoff: auto|suggest|off" beside the trust toggle — THIS session's mode. Click
 * cycles and saves it for this session only; a save that fails restores the old
 * value and says so here. A session with no mode of its own shows the box default.
 */
export function HandoffModeToggle({ sessionId }: { sessionId: string }) {
  const info = useHandoffSession(sessionId)?.info;
  const mode: HandoffMode = normalizeHandoffMode(info?.mode);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const cycle = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    clearTimeout(timer.current);
    const next: HandoffMode = nextHandoffMode(mode);
    try {
      await setSessionHandoffMode(sessionId, next);
    } catch (e) {
      setError(`Couldn't save handoff mode: ${String((e as Error)?.message ?? e)}`);
      timer.current = setTimeout(() => setError(null), 6000);
    } finally {
      setSaving(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => void cycle()}
        disabled={saving}
        title={describeHandoffMode(mode)}
        data-testid="handoff-mode"
        className="inline-flex items-center gap-2 text-[11px] leading-none font-normal py-[6px] px-0 text-text-muted hover:text-text"
      >
        <ArrowRightLeft size={14} aria-hidden="true" />
        Handoff: {mode}
      </button>
      {error && (
        <span role="alert" className="text-[11px] leading-none text-danger">
          {error}
        </span>
      )}
    </span>
  );
}
