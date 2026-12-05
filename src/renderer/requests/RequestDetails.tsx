import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../Button";
import { SlidePanel } from "../SlidePanel";
import { fencedRead, useRequestRead } from "./client";
import { requestError, RequestError } from "./api";
import { RequestOutput, ReportTime } from "./RequestOutput";
import type { Answer, DetailRead, JournalItem, Page, RequestRef, RequestRow } from "./contracts";

export function RequestCard({ row, trackingOff = false }: { row: RequestRow; trackingOff?: boolean }) {
  const [detail, setDetail] = useState(false);
  return <article className="request-row request-card" data-request-id={row.request.requestId}>
    <p className="request-meta">Revision {row.requestRevision}</p>
    <h3>{row.title}</h3>
    <RequestOutput row={row} trackingOff={trackingOff} />
    <p className="request-meta"><ReportTime at={row.source.createdAt} label="Requested" /></p>
    <Button tone="default" onClick={() => setDetail(true)}>Details</Button>
    {detail && <RequestDetails request={row.request} onClose={() => setDetail(false)} />}
  </article>;
}

export function RequestDetails({ request, onClose }: { request: RequestRef; onClose: () => void }) {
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
        <RequestOutput row={row} trackingOff={!row.enrollment.enabled} />
        <blockquote>{row.source.span.quote}</blockquote>
        <p className="request-meta"><ReportTime at={row.source.createdAt} label="Requested" /></p>
        {!row.sourceAvailable && <p>Source no longer available</p>}
        <details onToggle={(e) => setHistoryOpen(e.currentTarget.open)}><summary>Answer history</summary>
          {historyOpen && <Journal<Answer> request={request} channel="requests:history" revision={read.data!.projectionRevision} render={(answer) => <div className="request-row"><p className="request-meta">Revision {answer.requestRevision} · {answer.id === row.currentAnswer?.id ? "Current" : "Outdated"}</p><RequestOutput row={row} answer={answer} historical={answer.id !== row.currentAnswer?.id || answer.requestRevision !== row.requestRevision} trackingOff={!row.enrollment.enabled} showWork={false} /></div>} />}
        </details>
        <details onToggle={(e) => setEvidenceOpen(e.currentTarget.open)}><summary>Work and evidence</summary>
          {evidenceOpen && <Journal<JournalItem> request={request} channel="requests:evidence" revision={read.data!.projectionRevision} render={(item) => <EvidenceEntry item={item} />} />}
        </details>
      </>}
    </div></SlidePanel>
  </div>, document.body);
}
const sha7 = (v: unknown) => (typeof v === "string" ? v.slice(0, 7) : "");
// One timeline entry. What the box recorded is shown as given: a report keeps its label and words, nothing is read into either.
function EvidenceEntry({ item: entry }: { item: JournalItem }) {
  const item = entry.item, payload = item.payload ?? {};
  const kind = entry.type === "attempt" ? "attempt" : item.kind;
  if (entry.type === "revision") return <div className="request-row" data-kind="revision">
    <h3 className="request-oneline" title={item.title}>{item.requestRevision === 1 ? "Asked" : `Revised · revision ${item.requestRevision}`}</h3>
    <p>{item.quote}</p>
    <p className="request-meta"><ReportTime at={item.createdAt} label="Asked" /></p>
  </div>;
  if (entry.type === "answer") {
    const finding = item.finding ?? "", files = (item.artifacts ?? []).map((a) => a.label).join(", ");
    return <div className="request-row" data-kind="answer">
      <h3 className="request-oneline">Answer</h3>
      {finding.length > 240 || finding.includes("\n") ? <details><summary className="request-oneline" title={finding}>{finding.split("\n")[0]}</summary><p>{finding}</p></details> : <p>{finding}</p>}
      {files && <p className="request-meta">Files: {files}</p>}
      <p className="request-meta">Revision {item.requestRevision} · <ReportTime at={item.recordedAt} label="Recorded" /></p>
    </div>;
  }
  const asText = (v: unknown) => (typeof v === "string" ? v : null);
  const agent = item.agent ?? asText(payload.agent), text = asText(payload.text), label = asText(payload.label);
  const title = kind === "attempt" ? "Work" : kind === "code-version" ? `Code version ${sha7(payload.commitSha)}`.trim() : kind === "report" ? (label ?? "Report") : kind === "work-ended" ? "Work ended" : kind === "ended-uncommitted" ? "Ended with uncommitted changes" : kind === "legacy" ? "Earlier record" : (item.kind ?? "Entry");
  // A long or multi-line report folds into its own native disclosure; a short one reads in place.
  const folds = text !== null && (text.length > 240 || text.includes("\n"));
  const facts = kind === "report" ? [payload.startedFromCodeVersion === true ? "Started from the named code version" : payload.startedFromCodeVersion === false ? "Didn't start from the named code version" : null, payload.checkoutUnchanged === true ? "checkout unchanged" : payload.checkoutUnchanged === false ? "checkout changed" : null].filter(Boolean).join(" · ") : "";
  return <div className="request-row" data-kind={kind}>
    <h3 className="request-oneline" title={title}>{title}</h3>
    {kind === "report" && text !== null ? (folds
      ? <details><summary className="request-oneline" title={item.summary}>{item.summary || "Report"}</summary><p>{text}</p></details>
      : <p>{text}</p>)
      : <p>{item.summary ?? item.status}</p>}
    {facts && <p className="request-meta">{facts}</p>}
    <p className="request-meta">Revision {item.requestRevision}{agent ? ` · ${agent}` : ""}</p>
    <p className="request-meta">{item.recordedAt != null ? <ReportTime at={item.recordedAt} label="Recorded" /> : item.startedAt != null ? <ReportTime at={item.startedAt} label="Started" /> : null}</p>
    {(item.sourceAvailable === false || item.availability === "missing") && <p>Source no longer available</p>}
    {kind === "legacy" && <p className="request-meta">Kept from an earlier version of tracking · read-only</p>}
    {item.payload && kind !== "report" && <details><summary>Recorded values</summary><pre tabIndex={0} aria-label="Recorded values">{JSON.stringify(item.payload, null, 2)}</pre></details>}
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
