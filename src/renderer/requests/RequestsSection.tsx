import { useRef, useState } from "react";
import { Button } from "../Button";
import { useStore } from "../store";
import { requestError, requestRpc, RequestError } from "./api";
import { refreshRequests, useRequestRead } from "./client";
import { RequestCard } from "./RequestDetails";
import { ReportTime } from "./RequestOutput";
import { useAfter } from "../agents/useAgentsRead";
import { Skeleton } from "../agents/FleetPage";
import type { RequestRead, RequestRow } from "./contracts";

export type RequestsRead = ReturnType<typeof useRequestRead<RequestRead>>;
export function useFleetRequests() { return useRequestRead<RequestRead>("requests:list", { projectSlug: null }); }
export function trackedJobIds(rows: RequestRow[]) { return new Set(rows.flatMap((r) => (r.attempts?.current ?? []).flatMap((a) => a.jobId ? [a.jobId] : []))); }

export function RequestReadBanner({ read, sessionId }: { read: RequestsRead; sessionId?: string }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const mutation = useRef(crypto.randomUUID());
  const tracking = read.data?.tracking;
  async function retryTracking() {
    if (!sessionId || busy) return;
    setBusy(true); setError(null);
    try { await requestRpc("requests:retry", { sessionId, mutationId: mutation.current }); await read.reload(); mutation.current = crypto.randomUUID(); }
    catch (e) { setError(requestError(e)); }
    finally { setBusy(false); }
  }
  const message = read.error ? "Couldn't load requests. Try again" : read.stale ? "Couldn't refresh — showing the last report" : tracking?.state === "off" ? "Tracking off · Retained answers and evidence are still available." : tracking?.state === "catching_up" ? "Catching up" : tracking?.state === "partial" ? "Tracking is partial. Some conversation history hasn’t been read." : tracking?.state === "error" ? "Tracking couldn't be completed. Continue in chat or retry tracking." : null;
  if (!message && !error) return null;
  return <div className="request-notice" role={read.error || read.stale || error ? "alert" : "status"}><p>{message}</p>
    {(read.error || read.stale) && <Button tone="default" onClick={read.reload}>Try again</Button>}
    {sessionId && tracking && ["partial", "error", "catching_up"].includes(tracking.state) && <Button tone="default" disabled={busy} onClick={retryTracking}>Retry tracking</Button>}
    {error && <p className="request-error">{error}</p>}
  </div>;
}
export function RequestsSection({ read, sessionId, rows: supplied, projects = [] }: { read: RequestsRead; sessionId?: string; rows?: RequestRow[]; projects?: { slug: string; name: string }[] }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const slow = useAfter(read.loading, 150);
  if (read.unsupported) return null;
  const snapshot = read.data;
  const rows = supplied ?? snapshot?.requests ?? [];
  const grouped = new Map<string, RequestRow[]>();
  for (const row of rows) {
    const slug = sessionId ? "" : row.request.projectSlug;
    grouped.set(slug, [...(grouped.get(slug) ?? []), row]);
  }
  async function loadMore() {
    if (busy || !snapshot?.nextCursor) return;
    setBusy(true); setError(null);
    try {
      await read.loadMore();
    } catch (e) { setError(requestError(e)); if (e instanceof RequestError && e.code === "stale_cursor") await read.reload(); }
    finally { setBusy(false); }
  }
  return <section className="request-list" aria-label="Requests">
    {!sessionId && <h2>Requests</h2>}
    <RequestReadBanner read={read} sessionId={sessionId} />
    {read.loading && slow && <Skeleton testId="requests-loading" groups={1} />}
    {read.capabilities && !read.capabilities.features.delivery && <p className="request-meta">This box supports answers only; combined delivery verification isn't available.</p>}
    {snapshot && !rows.length && snapshot.tracking.state === "current" && <p>No requests yet</p>}
    {[...grouped].map(([slug, group]) => <section key={slug}>
      {!sessionId && <h2>{projects.find((p) => p.slug === slug)?.name ?? slug}</h2>}
      {group.map((row) => <div key={`${row.request.projectSlug}:${row.request.requestId}`}>
        <RequestCard row={row} trackingOff={snapshot?.tracking.state === "off"} delivery={read.capabilities?.features.delivery !== false} />
        {!sessionId && row.sourceAvailable && <ContinueInChat sessionId={row.source.sessionId} />}
      </div>)}
    </section>)}
    {!supplied && snapshot?.nextCursor && <Button tone="default" disabled={busy} onClick={loadMore}>Load more requests</Button>}
    {error && <p role="alert" className="request-error">{error}</p>}
    {snapshot && !supplied && <p className="request-meta"><ReportTime at={snapshot.asOf} label="Read" /> · external check times are unchanged</p>}
  </section>;
}
function ContinueInChat({ sessionId }: { sessionId: string }) {
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true); setError(null);
    try {
      const st = useStore.getState(); await st.refresh();
      const projects = useStore.getState().projects;
      const project = projects.find((p) => p.windows.some((w) => w.opencodeSessionId === sessionId));
      const win = project?.windows.find((w) => w.opencodeSessionId === sessionId);
      if (!project || !win) throw new Error("Source no longer available");
      await st.activateWindow(project.tmuxSession, win.index);
      refreshRequests();
    } catch { setError("Couldn't open this conversation. Retained details are still here."); }
    finally { setBusy(false); }
  }
  return <><Button tone="default" disabled={busy} onClick={open}>Continue in chat</Button>{error && <p role="alert">{error}</p>}</>;
}
