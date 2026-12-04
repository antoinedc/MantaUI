import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "../Button";
import type { OpencodeMessage } from "../../shared/types";
import { useRequestRead, refreshRequests } from "./client";
import { RequestReadBanner, RequestsSection, trackedJobIds, type RequestsRead } from "./RequestsSection";
import { RequestCard } from "./RequestDetails";
import { requestError, requestRpc } from "./api";
import type { Enrollment, RequestRead, RequestRow, RequestRef } from "./contracts";
import { serverBase } from "../api/httpApi";

const Context = createContext<{ rows: RequestRow[]; jobs: Set<string>; off: boolean; delivery: boolean; read: RequestsRead } | null>(null);
export const OPEN_TRACKING = "manta-request-tracking";
const NO_ROWS: RequestRow[] = [];

export function RequestsChatBoundary({ sessionId, active, eligible, children }: { sessionId: string; active: boolean; eligible: boolean; children: ReactNode }) {
  const read = useRequestRead<RequestRead>("requests:conversation", { sessionId }, active && eligible);
  const [open, setOpen] = useState(false);
  const rows = eligible && !read.unsupported ? read.data?.requests ?? NO_ROWS : NO_ROWS;
  const ctx = useMemo(() => ({ rows, jobs: trackedJobIds(rows), off: read.data?.tracking.state === "off", delivery: read.capabilities?.features.delivery !== false, read }), [rows, read]);
  useEffect(() => {
    const show = (event: Event) => { if ((event as CustomEvent).detail?.sessionId === sessionId && eligible) setOpen(true); };
    window.addEventListener(OPEN_TRACKING, show);
    return () => window.removeEventListener(OPEN_TRACKING, show);
  }, [sessionId, eligible]);
  return <Context.Provider value={ctx}>
    {children}
    {open && <EnrollmentDialog sessionId={sessionId} projectSlug={rows[0]?.request.projectSlug ?? null} trackingOff={read.data?.tracking.state === "off"} onClose={() => setOpen(false)} />}
  </Context.Provider>;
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

function EnrollmentDialog({ sessionId, projectSlug, trackingOff, onClose }: { sessionId: string; projectSlug: string | null; trackingOff: boolean; onClose: () => void }) {
  const read = useRequestRead<RequestRead>("requests:conversation", { sessionId });
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef(document.activeElement as HTMLElement | null);
  const [projects, setProjects] = useState<{ slug: string; name: string }[] | null>(null), [selection, setSelection] = useState(projectSlug ?? "");
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const mutation = useRef<{ id: string; project: string; enabled: boolean } | null>(null), locked = useRef(false);
  const rememberedKey = `manta:requests:enrollment:${serverBase()}:${sessionId}`;
  // Only a positively accepted enrollment receipt writes this project hint.
  // On/off still comes from the authenticated conversation read, never this cache.
  const [rememberedProject, setRememberedProject] = useState(() => {
    try { return localStorage.getItem(rememberedKey); } catch { return null; }
  });
  const knownProject = enrollment?.projectSlug ?? projectSlug ?? rememberedProject;
  const on = enrollment?.enabled ?? (!!knownProject && read.data != null && !trackingOff && read.data.tracking.state !== "off");
  async function loadProjects() {
    setError(null);
    try { setProjects(await window.api.agentsProjects()); }
    catch { setError("Couldn't load registered projects. Try again."); }
  }
  useEffect(() => {
    const el = dialog.current;
    trigger.current = document.activeElement as HTMLElement | null;
    el?.showModal();
    return () => { el?.close(); if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    let active = true;
    if (!read.unsupported) window.api.agentsProjects().then((rows) => { if (active) setProjects(rows); }).catch(() => { if (active) setError("Couldn't load registered projects. Try again."); });
    return () => { active = false; };
  }, [read.unsupported]);
  async function enroll() {
    const project = knownProject ?? selection;
    if (!project || locked.current) return;
    const enabled = !on;
    if (!mutation.current || mutation.current.project !== project || mutation.current.enabled !== enabled) mutation.current = { id: crypto.randomUUID(), project, enabled };
    locked.current = true; setBusy(true); setError(null); setNotice(null);
    try {
      const result = await requestRpc<{ v: 1; ok: true; enrollment: Enrollment }>("requests:enroll", { sessionId, projectSlug: project, enabled, mutationId: mutation.current.id });
      setEnrollment(result.enrollment); mutation.current = null;
      setRememberedProject(result.enrollment.projectSlug);
      try { localStorage.setItem(rememberedKey, result.enrollment.projectSlug); }
      catch { setError("Tracking changed on the box, but this desktop couldn't remember its project. Reopen this conversation to check."); }
      setNotice(result.enrollment.enabled ? "Tracking started. Earlier messages won't be included." : "Tracking off. Retained answers and evidence are still available.");
      refreshRequests();
    } catch (e) { setError(requestError(e)); }
    finally { locked.current = false; setBusy(false); }
  }
  return createPortal(<dialog className="request-viewer request-list" ref={dialog} onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-label="Conversation request tracking">
    <h2>Track requests</h2>
    {read.unsupported ? <p>Request tracking isn't supported by this box. Ordinary Fleet and chat are unchanged.</p> : <>
      <p>Track new asks from this conversation. Earlier messages won’t be included.</p>
      <p>Permissions and notifications don't change.</p>
      {knownProject ? <p>Project: {projects?.find((p) => p.slug === knownProject)?.name ?? knownProject} · Tracking {on ? "on" : "off"}</p> : <>
        <label htmlFor={`request-project-${sessionId}`}>Registered project</label>
        <select id={`request-project-${sessionId}`} className="block w-full border border-border bg-bg-elev p-2" value={selection} disabled={busy} onChange={(e) => setSelection(e.target.value)}><option value="">Select one project</option>{projects?.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}</select>
      </>}
      {projects == null && <Button tone="default" onClick={loadProjects}>Reload registered projects</Button>}
      <div className="request-actions"><Button tone="default" disabled={busy || (!knownProject && !selection)} onClick={enroll}>{busy ? "Saving…" : on ? "Stop tracking" : knownProject ? "Resume tracking" : "Start tracking"}</Button></div>
    </>}
    {error && <p role="alert" className="request-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <Button tone="default" onClick={onClose}>{notice ? "Close" : "Cancel"}</Button>
  </dialog>, document.body);
}
