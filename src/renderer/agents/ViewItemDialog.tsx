// View item (docs/superpowers/specs/2026-12-14-needs-you-answer-inline-design.md §2.5, §4): a read-only look at one tracked item from a
// Needs you question — why it was filed, its open steps, the question, and the last 20 events in plain words. A native modal <dialog>
// opened with showModal() (guide `dialog`), the Stop-task dialog's pattern: the browser gives it the inert page, focus containment, the
// top layer, Esc and the back gesture, and returns focus to View item on close. Nothing here re-implements any of that.
// It is mounted only while open: it reads the item when it appears, and tells its page when the browser closed it.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { TrackerItemView } from "../../shared/types";
import { Button } from "../Button";
import { errText } from "./agentsView";
import { eventTime, itemEventWords, itemStateWords } from "./trackerView";

export const ITEM_NOT_FOUND = "This item no longer exists. It may have been merged into another item or removed.";

type Read = { phase: "loading" } | { phase: "loaded"; item: TrackerItemView } | { phase: "failed"; text: string };

export function ViewItemDialog({ itemId, number, title, question, asked, onClose }: { itemId: string; number: number | null; title: string; /** The card's own sentence: the box sends `question: ""` for a reason the screen words itself (an open question, not an absent one). */ question: string; /** "Asked 2 days ago…", shown under the question. */ asked: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [read, setRead] = useState<Read>({ phase: "loading" });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // The attribute itself is what showModal() reads for the initial focus (React's `autoFocus` prop is a focus() call that does nothing in a
  // closed dialog), so Close — the only control — gets it before the dialog opens.
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    dlg.querySelector("button")?.setAttribute("autofocus", "");
    if (!dlg.open) dlg.showModal();
    const onNativeClose = () => {
      dlg.returnValue = "";
      onCloseRef.current();
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);

  useEffect(() => {
    let alive = true;
    setRead({ phase: "loading" });
    window.api
      .agentsTrackerItem({ itemId })
      .then((r) => {
        if (!alive) return;
        if (r.ok) setRead({ phase: "loaded", item: r.item });
        else setRead({ phase: "failed", text: r.code === "NOT_FOUND" ? ITEM_NOT_FOUND : r.error });
      })
      .catch((e: unknown) => {
        if (alive) setRead({ phase: "failed", text: errText(e) });
      });
    return () => {
      alive = false;
    };
  }, [itemId]);

  const item = read.phase === "loaded" ? read.item : null;
  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      data-testid="view-item-dialog"
      // light dismiss is progressive enhancement (limited availability): Esc and the back gesture close it without. Read-only, so a click outside loses nothing.
      {...({ closedby: "any" } as object)}
      className="m-auto w-[min(560px,calc(100vw-32px))] max-h-[min(80vh,720px)] flex-col rounded-lg border border-border bg-bg-soft p-0 text-text [overscroll-behavior:contain] open:flex backdrop:overflow-hidden backdrop:bg-black/45 backdrop:[overscroll-behavior:contain]"
    >
      <div className="border-b border-border-subtle px-5 pb-3 pt-5">
        <h1 id={headingId} className="m-0 break-words text-body font-semibold leading-snug text-text">
          {number != null && <span className="mr-[6px] font-medium tabular-nums text-text-muted">#{number}</span>}
          {item?.title ?? title}
        </h1>
        {item && (
          <div className="mt-[2px] text-meta text-text-muted" data-testid="view-item-meta">
            {item.projectName} · {itemStateWords(item.state)}
          </div>
        )}
      </div>
      <div aria-busy={read.phase === "loading" || undefined} data-testid="view-item-body" className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 pt-3 text-label leading-normal">
        {read.phase === "loading" && (
          <>
            <p className="m-0 text-text-muted">Loading item…</p>
            <div className="my-2 h-3 w-[80%] rounded-xs bg-fill-active motion-safe:animate-pulse" />
            <div className="my-2 h-3 w-[60%] rounded-xs bg-fill-active motion-safe:animate-pulse" />
            <div className="my-2 h-3 w-[70%] rounded-xs bg-fill-active motion-safe:animate-pulse" />
          </>
        )}
        {read.phase === "failed" && (
          <div role="alert" data-testid="view-item-error" className="break-words text-label text-danger">
            {read.text}
          </div>
        )}
        {item && (
          <>
            <Section first heading="Why it was filed">
              <p className="m-0 break-words">{item.why}</p>
            </Section>
            <Section heading="Open steps">
              {item.steps.length === 0 ? (
                <p className="m-0 text-text-muted">No open steps.</p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="view-item-steps">
                  {item.steps.map((s, i) => (
                    <li key={i} className="break-words">
                      <b className="font-semibold">{s.name}</b> · round {s.round}
                      {s.note ? <span className="text-text-muted"> — {s.note}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Section heading="Question">
              {item.question !== null ? (
                <>
                  <p className="m-0 break-words border-l-2 border-border-strong pl-[10px]">{item.question || question}</p>
                  <p className="m-0 mt-[2px] text-meta text-text-muted">{asked}</p>
                </>
              ) : (
                <p className="m-0 text-text-muted">No open question.</p>
              )}
            </Section>
            <Section heading="History">
              <ol className="m-0 list-none p-0" data-testid="view-item-events">
                {item.events.map((e) => (
                  <li key={e.seq} className="grid grid-cols-[7.5rem_1fr] gap-x-3 border-t border-border-subtle py-[6px] first:border-t-0 max-[520px]:grid-cols-1 max-[520px]:gap-x-0">
                    <span className="pt-px text-meta tabular-nums text-text-faint">{eventTime(e.at)}</span>
                    <span className="break-words">{itemEventWords(e)}</span>
                  </li>
                ))}
              </ol>
              <p className="m-0 mt-2 text-meta text-text-muted">The last 20 events, oldest first.</p>
            </Section>
          </>
        )}
      </div>
      <div className="flex justify-end border-t border-border-subtle px-5 py-3">
        <Button tone="default" onClick={() => ref.current?.close()}>
          Close
        </Button>
      </div>
    </dialog>
  );
}

function Section({ heading, first = false, children }: { heading: string; first?: boolean; children: ReactNode }) {
  return (
    <>
      <h2 className={`m-0 mb-1 text-meta font-semibold text-text-muted ${first ? "mt-1" : "mt-4"}`}>{heading}</h2>
      {children}
    </>
  );
}
