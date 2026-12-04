import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../Button";
import { SlidePanel } from "../SlidePanel";
import { fencedRead, useRequestRead } from "./client";
import { requestError, RequestError } from "./api";
import { RequestOutput, ReportTime } from "./RequestOutput";
import type { Answer, DetailRead, JournalItem, Page, RequestRef, RequestRow } from "./contracts";

export function RequestCard({ row, trackingOff = false, delivery = true }: { row: RequestRow; trackingOff?: boolean; delivery?: boolean }) {
  const [detail, setDetail] = useState(false);
  return <article className="request-row request-card" data-request-id={row.request.requestId}>
    <p className="request-meta">Revision {row.requestRevision}</p>
    <h3>{row.title}</h3>
    <RequestOutput row={row} trackingOff={trackingOff} delivery={delivery} />
    <p className="request-meta"><ReportTime at={row.source.createdAt} label="Requested" /></p>
    <Button tone="default" onClick={() => setDetail(true)}>Details{delivery && row.delivery?.phase === "verified" ? " · View verification" : ""}</Button>
    {row.notify?.state === "send_unknown" && <p role="status">Completion delivery couldn't be confirmed</p>}
    {detail && <RequestDetails request={row.request} onClose={() => setDetail(false)} delivery={delivery} />}
  </article>;
}

export function RequestDetails({ request, onClose, delivery }: { request: RequestRef; onClose: () => void; delivery: boolean }) {
  const read = useRequestRead<DetailRead>("requests:detail", { request });
  const close = useRef<HTMLButtonElement>(null);
  const trigger = useRef(document.activeElement as HTMLElement | null);
  const closeAction = useRef(onClose);
  closeAction.current = onClose;
  const [historyOpen, setHistoryOpen] = useState(false), [evidenceOpen, setEvidenceOpen] = useState(false);
  useEffect(() => {
    close.current?.focus();
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) { e.stopPropagation(); closeAction.current(); } };
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("keydown", esc); if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true }); };
  }, []);
  const row = read.data?.request;
  return createPortal(<div className="request-details-host">
    <SlidePanel open testId="request-details-panel"><div className="request-details-body request-list">
      <button ref={close} type="button" className="min-h-8 rounded-sm border border-border px-3 text-label" onClick={onClose}>Close Details</button>
      {read.loading && <p aria-busy="true">Loading request…</p>}
      {(read.error || read.stale) && <div role="alert" className="request-notice"><p>{row ? "Couldn't refresh — showing the last report" : "Couldn't load requests. Try again"}</p><Button tone="default" onClick={read.reload}>Try again</Button></div>}
      {row && <>
        <p className="request-meta">{request.projectSlug} · Revision {row.requestRevision}</p><h2>{row.title}</h2><p>{row.objective}</p>
        {!row.enrollment.enabled && <p className="request-notice">Tracking off · Retained answers and evidence are still available.</p>}
        <RequestOutput row={row} trackingOff={!row.enrollment.enabled} delivery={delivery} />
        <blockquote>{row.source.span.quote}</blockquote>
        <p className="request-meta"><ReportTime at={row.source.createdAt} label="Requested" /></p>
        {!row.sourceAvailable && <p>Source no longer available</p>}
        <details onToggle={(e) => setHistoryOpen(e.currentTarget.open)}><summary>Answer history</summary>
          {historyOpen && <Journal<Answer> request={request} channel="requests:history" revision={read.data!.projectionRevision} render={(answer) => <div className="request-row"><p className="request-meta">Revision {answer.requestRevision} · {answer.id === row.currentAnswer?.id ? "Current" : "Outdated"}</p><RequestOutput row={row} answer={answer} historical={answer.id !== row.currentAnswer?.id || answer.requestRevision !== row.requestRevision} trackingOff={!row.enrollment.enabled} delivery={false} /></div>} />}
        </details>
        <details onToggle={(e) => setEvidenceOpen(e.currentTarget.open)}><summary>Work and evidence</summary>
          {evidenceOpen && <Journal<JournalItem> request={request} channel="requests:evidence" revision={read.data!.projectionRevision} render={(item) => <EvidenceEntry item={item} />} />}
        </details>
        {row.notify?.state && row.notify.state !== "none" && <p className="request-meta">{notificationLabel(row.notify.state)}{row.notify.eventId ? ` · ${row.notify.eventId}` : ""}</p>}
      </>}
    </div></SlidePanel>
  </div>, document.body);
}
function notificationLabel(state: RequestRow["notify"]["state"]) {
  return ({ none: "", pending: "Completion notification pending", sending: "Completion notification pending", accepted: "Completion accepted by the router · device receipt not confirmed", send_unknown: "Completion delivery couldn't be confirmed", failed: "Completion notification not delivered", suppressed: "Completion notification suppressed · not delivered" })[state];
}
function EvidenceEntry({ item: entry }: { item: JournalItem }) {
  const item = entry.item;
  return <div className="request-row">
    <h3>{item.kind ?? item.stage ?? "Attempt"}</h3><p>{item.summary ?? item.status}</p>
    <p className="request-meta">Revision {item.requestRevision} · {item.actor ?? item.agent ?? entry.type}{item.attemptId ? ` · ${item.attemptId}` : ""}</p>
    <p className="request-meta"><ReportTime at={item.sourceCompletedAt ?? item.sourceCreatedAt} />{item.observedAt != null && <> · <ReportTime at={item.observedAt} label="Observed" /></>}</p>
    {item.recordedAt != null && <p className="request-meta"><ReportTime at={item.recordedAt} label="Recorded" /></p>}
    {(item.sourceAvailable === false || item.availability === "missing") && <p>Source no longer available</p>}
    {item.availability && <p>Evidence: {item.availability}</p>}
    {item.payload && <details><summary>Immutable evidence and check outputs</summary><pre tabIndex={0} aria-label="Evidence values">{JSON.stringify(item.payload, null, 2)}</pre></details>}
  </div>;
}

/** Pinned pages: stale_cursor discards the whole old sequence, never appends
 * a new watermark to it. Scope/reconnect fences also cover late page replies. */
function Journal<T>({ request, channel, revision, render }: { request: RequestRef; channel: string; revision: number; render: (item: T) => React.ReactNode }) {
  const [page, setPage] = useState<Page<T> | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const alive = useRef(0), locked = useRef(false);
  const key = `${request.projectSlug}:${request.requestId}:${channel}:${revision}`;
  async function load(cursor: string | null = null) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(null);
    const generation = alive.current;
    try {
      const next = await fencedRead<Page<T>>(channel, { request, cursor, limit: 20 });
      if (generation !== alive.current) return;
      setPage((old) => {
        if (cursor && old && old.projectionRevision !== next.projectionRevision) { setError("The report changed. Reload its pages."); return null; }
        return { ...next, items: cursor && old ? [...old.items, ...next.items] : next.items };
      });
    } catch (e) {
      if (generation !== alive.current) return;
      if (e instanceof RequestError && e.code === "stale_cursor") { setPage(null); setError("The report changed. Reload its pages."); }
      else setError(requestError(e));
    } finally { if (generation === alive.current) { locked.current = false; setBusy(false); } }
  }
  useEffect(() => {
    alive.current++; locked.current = false; setPage(null); void load();
    return () => { alive.current++; };
    // The request and projection key, not callback identity, restarts a page sequence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return <div aria-busy={busy}>
    {page?.items.map((item, index) => <div key={String((item as { id?: string }).id ?? (item as { sequence?: number }).sequence ?? index)}>{render(item)}</div>)}
    {page?.items.length === 0 && <p>No recorded entries</p>}
    {busy && <p>Loading entries…</p>}
    {error && <p role="alert" className="request-error">{error}</p>}
    {error ? <Button tone="default" disabled={busy} onClick={() => load()}>Reload entries</Button> : page?.nextCursor && <Button tone="default" disabled={busy} onClick={() => load(page.nextCursor)}>Load earlier entries</Button>}
  </div>;
}
