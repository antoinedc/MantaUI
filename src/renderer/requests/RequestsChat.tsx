import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { OpencodeMessage } from "../../shared/types";
import { useRequestRead } from "./client";
import { RequestReadBanner, RequestsSection, trackedJobIds, type RequestsRead } from "./RequestsSection";
import { RequestCard } from "./RequestDetails";
import type { RequestRead, RequestRow, RequestRef } from "./contracts";

const Context = createContext<{ rows: RequestRow[]; jobs: Set<string>; off: boolean; delivery: boolean; read: RequestsRead } | null>(null);
const NO_ROWS: RequestRow[] = [];

export function RequestsChatBoundary({ sessionId, active, eligible, children }: { sessionId: string; active: boolean; eligible: boolean; children: ReactNode }) {
  const read = useRequestRead<RequestRead>("requests:conversation", { sessionId }, active && eligible);
  const rows = eligible && !read.unsupported ? read.data?.requests ?? NO_ROWS : NO_ROWS;
  const ctx = useMemo(() => ({ rows, jobs: trackedJobIds(rows), off: read.data?.tracking.state === "off", delivery: read.capabilities?.features.delivery !== false, read }), [rows, read]);
  return <Context.Provider value={ctx}>{children}</Context.Provider>;
}
// Render-prop-free chrome: live reads are shared/cached by scope, not transcript-derived.
export function RequestChatStatus({ sessionId, messages, active }: { sessionId: string; messages: OpencodeMessage[]; active: boolean }) {
  const context = useContext(Context);
  const [retainedOpen, setRetainedOpen] = useState(false);
  if (!context || context.read.unsupported || !active) return null;
  const read = context.read;
  const loaded = new Set(messages.map((m) => m.info.id));
  const retained = read.data?.requests.filter((row) => row.source.sessionId !== sessionId || !loaded.has(row.source.span.userMessageId)) ?? [];
  return <div className="request-list request-chat-status px-4">
    <RequestReadBanner read={read} sessionId={sessionId} />
    {retained.length > 0 && <details onToggle={(e) => setRetainedOpen(e.currentTarget.open)}><summary>Retained requests · {retained.length} sources not loaded</summary>{retainedOpen && <RequestsSection read={read} sessionId={sessionId} rows={retained} />}</details>}
    {read.data?.nextCursor && <details><summary>All conversation requests</summary><RequestsSection read={read} sessionId={sessionId} /></details>}
  </div>;
}

export function RequestAnnotation({ sessionId, message }: { sessionId: string; message: OpencodeMessage }) {
  const ctx = useContext(Context);
  if (!ctx || message.info.role !== "user") return null;
  const rows = ctx.rows.filter((row) => row.source.sessionId === sessionId && row.source.span.userMessageId === message.info.id);
  if (!rows.length) return null;
  return <div className="request-list">{rows.map((row) => <div key={`${row.request.projectSlug}:${row.request.requestId}`}>
    <blockquote>{row.source.span.quote}</blockquote>
    <RequestCard row={row} trackingOff={ctx.off} delivery={ctx.delivery} />
  </div>)}</div>;
}
export function useTrackedRequestJob(jobId: string | null | undefined, request?: RequestRef) {
  const ctx = useContext(Context);
  return !!ctx && ((!!jobId && ctx.jobs.has(jobId)) || (!!request && ctx.rows.some((r) => r.request.projectSlug === request.projectSlug && r.request.requestId === request.requestId)));
}
