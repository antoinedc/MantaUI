// What happened to the automated inputs of a chat — three drawings of one record, all native <details>/<summary> (modern-web-guidance
// `accordion`, `html`: no heading inside a summary, no custom key handling, content stays findable):
//
//   BackgroundDisclosure   the one compact line beside the chat's cards: the newest source · outcome · time, failures said even closed,
//                          and inside it the history (newest first), each receipt opening to its original text.
//   BackgroundInputRow     a transcript message the box has CONFIRMED as an automated input, drawn as a source row instead of a human
//                          bubble. Its text is the message's own, one click away.
//   Fleet draws BackgroundDisclosure too (grouped by project) for the failed deliveries that reach no chat: the same presentation.
//
// Nothing here is a control the person did not ask for: the only presses are the disclosures themselves and "Try again" on a read or a
// page that failed (each states its outcome). Loading and failure are said in words, not colour alone.

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { Receipt } from "../../shared/backgroundTypes";
import { Button } from "../Button";
import { SessionDot } from "../SessionRow";
import { StatusDot } from "../StatusDot";
import { nowMs } from "../clock";
import { whenLabel } from "../topics/model";
import { readBackgroundDetail } from "./backgroundStore";
import { HISTORY_CUT_SENTENCE, hasActivity, headlineOf, isFailed, outcomeWords, sourceWords, type BackgroundInput, type BackgroundSummary } from "./model";

const SUMMARY_CLS =
  "flex min-h-[var(--row-h)] cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-[2px] rounded-md px-1 py-[var(--row-py)] text-meta text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-accent";
// Named groups: the history's rows are <details> inside the disclosure's <details>, and a plain `group-open` would turn every row's chevron
// as soon as the outer one opens.
const CHEVRON_BASE = "shrink-0 text-text-quiet transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none";
const CHEVRON_OUTER = `${CHEVRON_BASE} group-open/bgd:rotate-90`;
const CHEVRON_ITEM = `${CHEVRON_BASE} group-open/bgi:rotate-90`;
const HIDE_MARKER = "[&>summary::-webkit-details-marker]:hidden";

/** Pulsing blue while the box is still delivering it (the sidebar's in-progress dot), red when it never arrived, quiet otherwise. */
function ReceiptDot({ r }: { r: Pick<Receipt, "state"> }) {
  if (r.state === "waiting" || r.state === "sending") return <SessionDot status="run" />;
  return <StatusDot tone={isFailed(r) ? "error" : "idle"} />;
}

const When = ({ at, now }: { at: number; now: number }) => (
  <time dateTime={new Date(at).toISOString()} className="shrink-0 text-text-faint">
    {whenLabel(at, now)}
  </time>
);

// ---------------------------------------------------------------------------
// The original text of one receipt
// ---------------------------------------------------------------------------

type TextState = { status: "idle" } | { status: "loading" } | { status: "ready"; text: string } | { status: "error"; message: string };

/** The original text is plain, inert text: never Markdown, never a link. Long text scrolls inside its own box. */
function OriginalText({ text, label }: { text: string; label: string }) {
  return (
    <pre
      role="region"
      aria-label={label}
      tabIndex={0}
      data-testid="background-original"
      className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-fill px-3 py-2 font-sans text-meta text-text-muted outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      {text}
    </pre>
  );
}

/** One history row: opening it reads the original text (once; a failure says so and offers "Try again"). */
const ReceiptItem = memo(function ReceiptItem({ receipt, sessionId, now }: { receipt: Receipt; sessionId: string | null; now: number }) {
  const [state, setState] = useState<TextState>({ status: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(async () => {
    setState({ status: "loading" });
    const r = await readBackgroundDetail(sessionId, receipt.id);
    if (!alive.current) return;
    setState(r.ok ? { status: "ready", text: r.text } : { status: "error", message: r.message });
  }, [sessionId, receipt.id]);
  const failed = isFailed(receipt);
  return (
    <li data-testid="background-receipt" data-state={receipt.state} data-origin={receipt.origin}>
      <details
        className={`group/bgi ${HIDE_MARKER}`}
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open && state.status === "idle") void load();
        }}
      >
        <summary className={SUMMARY_CLS}>
          <ChevronRight size={11} aria-hidden="true" className={CHEVRON_ITEM} />
          <ReceiptDot r={receipt} />
          <span className={failed ? "font-medium text-danger" : "text-text"}>{headlineOf(receipt)}</span>
          <When at={receipt.at} now={now} />
        </summary>
        <div className="flex flex-col gap-1 pb-2 pl-[22px] pr-1">
          {state.status === "loading" && (
            <span role="status" className="text-text-faint">
              Loading the original text…
            </span>
          )}
          {state.status === "error" && (
            <span className="flex flex-wrap items-center gap-2">
              <span role="status" className="break-words text-danger" data-testid="background-original-error">
                {state.message}
              </span>
              <Button tone="default" onClick={() => void load()}>
                Try again
              </Button>
            </span>
          )}
          {state.status === "ready" && <OriginalText text={state.text} label={`Original text of ${sourceWords(receipt)}`} />}
        </div>
      </details>
    </li>
  );
});

// ---------------------------------------------------------------------------
// The history list, with its own scroll and lazy older pages
// ---------------------------------------------------------------------------

/** Calls `onVisible` whenever the sentinel is in view (again after each page, since the page changes what is in view). */
function OlderSentinel({ root, onVisible, token }: { root: React.RefObject<HTMLElement | null>; onVisible: () => void; token: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) onVisible();
    }, { root: root.current });
    io.observe(el);
    return () => io.disconnect();
  }, [root, onVisible, token]);
  return <div ref={ref} aria-hidden="true" className="h-px" />;
}

export type BackgroundListProps = {
  sessionId: string | null;
  receipts: ReadonlyArray<Receipt>;
  now: number;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string | null;
  /** The box repeated a cursor, so the history can't be read any further (said in words; there is nothing to retry). */
  cut?: boolean;
  onLoadOlder: () => void;
  /** Fleet: the heading of a group of receipts (its project); omitted in a chat. */
  groupLabel?: (r: Receipt) => string;
};

const CutNote = () => (
  <p role="status" className="m-0 px-1 py-2 text-meta text-text-faint" data-testid="background-history-cut">
    {HISTORY_CUT_SENTENCE}
  </p>
);

function ReceiptList({ sessionId, receipts, now, hasMore, loadingMore, moreError, cut = false, onLoadOlder, groupLabel }: BackgroundListProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const groups: Array<{ label: string | null; items: Receipt[] }> = [];
  for (const r of receipts) {
    const label = groupLabel ? groupLabel(r) : null;
    const last = groups[groups.length - 1];
    const into = groupLabel ? groups.find((g) => g.label === label) : last;
    if (into) into.items.push(r);
    else groups.push({ label, items: [r] });
  }
  return (
    <div
      ref={scroller}
      role="region"
      aria-label="Background history"
      tabIndex={0}
      className="max-h-72 overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-accent"
      data-testid="background-history"
    >
      {receipts.length === 0 && !hasMore && !cut && <p className="m-0 px-1 py-2 text-meta text-text-faint">No background activity in this topic.</p>}
      {groups.map((g) => (
        <div key={g.label ?? "all"}>
          {g.label != null && <p className="m-0 px-1 pt-2 text-meta font-medium text-text">{g.label}</p>}
          <ul className="m-0 list-none p-0">
            {g.items.map((r) => (
              <ReceiptItem key={r.id} receipt={r} sessionId={sessionId} now={now} />
            ))}
          </ul>
        </div>
      ))}
      {loadingMore && (
        <p role="status" className="m-0 px-1 py-2 text-meta text-text-faint">
          Loading earlier background activity…
        </p>
      )}
      {moreError && (
        <div className="flex flex-wrap items-center gap-2 px-1 py-2">
          <span role="status" className="break-words text-meta text-danger" data-testid="background-more-error">
            {moreError}
          </span>
          <Button tone="default" onClick={onLoadOlder}>
            Try again
          </Button>
        </div>
      )}
      {cut && receipts.length > 0 && <CutNote />}
      {hasMore && !loadingMore && !moreError && <OlderSentinel root={scroller} onVisible={onLoadOlder} token={receipts.length} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The disclosure beside the chat's cards
// ---------------------------------------------------------------------------

const failureWords = (s: BackgroundSummary): string[] => {
  const out: string[] = [];
  if (s.failedHere > 0) out.push(`${s.failedHere} not delivered`);
  if (s.failedElsewhere > 0) out.push(`${s.failedElsewhere} not delivered in other topics`);
  if (s.failedAcrossTopics > 0) out.push(`${s.failedAcrossTopics} not delivered across all topics`);
  return out;
};

export function BackgroundDisclosure({
  sessionId,
  summary,
  now,
  readError,
  onRetryRead,
  groupLabel,
  hasMore,
  loadingMore,
  moreError,
  cut = false,
  onLoadOlder,
}: {
  sessionId: string | null;
  summary: BackgroundSummary;
  now: number;
  /** The last read failed (the rows are the last good ones, or none yet). */
  readError: string | null;
  onRetryRead: () => void;
  groupLabel?: (r: Receipt) => string;
  hasMore: boolean;
  loadingMore: boolean;
  moreError: string | null;
  cut?: boolean;
  onLoadOlder: () => void;
}) {
  const [open, setOpen] = useState(false);
  const newest = summary.visible[0] ?? null;
  // While nothing is listed (a focused topic whose receipts are further back) a stalled search can't be said inside the list, which
  // is hidden or empty: it is said here, outside the disclosure, with the one way to carry on.
  const searchStalled = summary.visible.length === 0;
  const failures = failureWords(summary);
  return (
    <section aria-label="Background activity" data-testid="background-disclosure" data-failed={failures.length > 0 || undefined} className="rounded-lg border border-border bg-bg-soft px-2">
      <details className={`group/bgd ${HIDE_MARKER}`} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary className={SUMMARY_CLS} data-testid="background-summary">
          <ChevronRight size={11} aria-hidden="true" className={CHEVRON_OUTER} />
          <b className="shrink-0 font-semibold text-text">Background</b>
          {newest && (
            <>
              <ReceiptDot r={newest} />
              <span>{headlineOf(newest)}</span>
              <When at={newest.at} now={now} />
            </>
          )}
          {failures.map((f) => (
            <span key={f} className="shrink-0 font-medium text-danger" data-testid="background-failed-count">
              · {f}
            </span>
          ))}
        </summary>
        {open && (
          <ReceiptList
            sessionId={sessionId}
            receipts={summary.visible}
            now={now}
            hasMore={hasMore}
            loadingMore={loadingMore}
            moreError={searchStalled ? null : moreError}
            cut={cut}
            onLoadOlder={onLoadOlder}
            groupLabel={groupLabel}
          />
        )}
      </details>
      {searchStalled && moreError && (
        <div className="flex flex-wrap items-center gap-2 pb-2 pl-[22px] pr-1">
          <span role="status" className="break-words text-meta text-danger" data-testid="background-more-error">
            {moreError}
          </span>
          <Button tone="default" onClick={onLoadOlder}>
            Try again
          </Button>
        </div>
      )}
      {searchStalled && cut && (
        <div className="pb-1 pl-[22px] pr-1">
          <CutNote />
        </div>
      )}
      {readError && (
        <div className="flex flex-wrap items-center gap-2 pb-2 pl-[22px] pr-1">
          <span role="status" className="break-words text-meta text-danger" data-testid="background-read-error">
            {readError}
          </span>
          <Button tone="default" onClick={onRetryRead}>
            Try again
          </Button>
        </div>
      )}
    </section>
  );
}

/** Only drawn when there is something to say: a receipt in view, a failure counted, a read that failed, or a history that stalled (`historyIssue`). */
export const showsDisclosure = (summary: BackgroundSummary, readError: string | null, historyIssue = false): boolean => hasActivity(summary) || readError != null || historyIssue;

// ---------------------------------------------------------------------------
// A transcript message the box has confirmed as an automated input
// ---------------------------------------------------------------------------

/**
 * Drawn instead of a human bubble, only for a message a receipt names (see `inputsByMessageId`). The message's own text is the original;
 * it is never hidden for good, only folded behind its source line. Memoised: its props are the stabilised input and a string.
 */
export const BackgroundInputRow = memo(function BackgroundInputRow({ input, text }: { input: BackgroundInput; text: string }) {
  const { leader, folded } = input;
  const now = nowMs();
  return (
    <details
      data-testid="background-input"
      data-origin={leader.origin}
      data-message-id={input.messageId}
      className={`group/bgi rounded-lg border border-border bg-bg-soft px-2 ${HIDE_MARKER}`}
    >
      <summary className={SUMMARY_CLS}>
        <ChevronRight size={11} aria-hidden="true" className={CHEVRON_ITEM} />
        <b className="shrink-0 font-semibold text-text">{sourceWords(leader)}</b>
        <span>· {outcomeWords(leader)}</span>
        {folded.length > 0 && <span data-testid="background-input-folded">· {folded.length === 1 ? "1 identical repeat merged" : `${folded.length} identical repeats merged`}</span>}
        <When at={leader.at} now={now} />
      </summary>
      <div className="pb-2 pl-[22px] pr-1">
        <OriginalText text={text} label={`Original text of ${sourceWords(leader)}`} />
      </div>
    </details>
  );
});
