import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../Button";
import { getMantaPreload } from "../preloadAccess";
import { savedToastMessage } from "../downloadFeedback";
import { currentAnswer } from "./readFence";
import { requestError, requestRpc, resolveArtifact, validatedViewerUrl, RequestError } from "./api";
import { requestCapabilities } from "./client";
import { SessionDot } from "../SessionRow";
import type { Answer, Artifact, RequestRow, Viewer, Work } from "./contracts";
import "./Requests.css";

export function ReportTime({ at, label = "Reported" }: { at: number | null | undefined; label?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  if (at == null) return <span>{label} time unavailable</span>;
  const age = Math.max(0, Math.floor((now - at) / 60000));
  const absolute = new Date(at).toLocaleString(undefined, { timeZone: "UTC", timeZoneName: "short" });
  return <time dateTime={new Date(at).toISOString()} title={absolute} aria-label={`${label} ${absolute}`}>{label} {age < 1 ? "just now" : age < 60 ? `${age} min ago` : age < 1440 ? `${Math.floor(age / 60)} hours ago` : `${Math.floor(age / 1440)} days ago`}</time>;
}
export function unavailableArtifact(a: Artifact, now = Date.now()): string | null {
  if (a.availability === "expired" || (a.expiresAt != null && a.expiresAt <= now)) return "This version expired. The answer is still here";
  if (["missing", "stopped", "unreadable"].includes(a.availability)) return "This version is no longer available";
  if (a.availability === "changed") return "This version changed unexpectedly and wasn't opened";
  return null;
}
const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : null);
/** What the box recorded about the request's work, as plain facts: who is running, how much finished, the newest code version and report.
 * Nothing is derived into a state here; a label is shown exactly as its agent wrote it. */
export function WorkFacts({ work }: { work: Work | undefined }) {
  if (!work) return null;
  const { running, finishedCount, latestCodeVersion: version, latestReport: report, unknownStart } = work;
  const counts = [running.length ? `Running: ${running.map((a) => a.agent).join(", ")}` : null, finishedCount ? `${finishedCount} finished` : null].filter(Boolean).join(" · ");
  if (!counts && !version && !report && !unknownStart) return null;
  const said = report ? (report.label ?? report.firstLine) : "";
  return <div className="request-work">
    {counts && <p className="font-semibold request-oneline" role="status" title={counts}>{running.length > 0 && <SessionDot status="run" />} {counts}</p>}
    {unknownStart && <p role="status">Couldn't confirm this started. Manta is checking; it hasn't started another</p>}
    {version && <p className="request-meta request-oneline">Latest code version {shortSha(version.commitSha) ?? "recorded"}{version.agent ? ` · ${version.agent}` : ""} · <ReportTime at={version.recordedAt} label="Recorded" /></p>}
    {report && <p className="request-meta request-oneline" title={`${said}${report.label ? ` — ${report.firstLine}` : ""}`}>Latest report: {said}{report.agent ? ` · ${report.agent}` : ""} · <ReportTime at={report.recordedAt} label="Reported" /></p>}
  </div>;
}

export function RequestOutput({ row, answer: supplied, historical = false, trackingOff = false, showWork = true }: { row: RequestRow; answer?: Answer; historical?: boolean; trackingOff?: boolean; showWork?: boolean }) {
  const answer = supplied ?? currentAnswer(row);
  const [viewer, setViewer] = useState<{ artifact?: Artifact; answer: Answer | null } | null>(null);
  return <>
    {showWork && <WorkFacts work={row.work} />}
    {answer ? <>
      <p>{answer.finding}</p>
      <p className="request-meta"><ReportTime at={answer.sources[0]?.sourceCompletedAt ?? answer.sources[0]?.sourceCreatedAt} /> · not checked</p>
      {answer.artifacts.map((artifact) => <ArtifactAction key={artifact.id} row={row} answer={answer} artifact={artifact} historical={historical} onView={() => setViewer({ artifact, answer })} />)}
    </> : <p>{row.state === "needs_clarification" ? "Tracking needs clarification — continue in chat" : row.state === "interrupted" ? "Answer interrupted" : row.requestRevision > 1 ? "Your revised answer is pending" : "Waiting for an answer"}</p>}
    {row.state === "partial" && <p className="request-meta">Partial answer</p>}
    {answer && row.state === "needs_clarification" && <p>Tracking needs clarification — continue in chat</p>}
    {answer && row.state === "interrupted" && <p>Answer interrupted</p>}
    {viewer && <PrivateViewer key={`${row.request.requestId}:${viewer.artifact?.id}`} row={row} selected={viewer} historical={historical} off={trackingOff} onClose={() => setViewer(null)} />}
  </>;
}

function ArtifactAction({ row, answer, artifact, historical, onView }: { row: RequestRow; answer: Answer; artifact: Artifact; historical: boolean; onView: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [saved, setSaved] = useState<string | null>(null);
  const locked = useRef(false);
  const reason = unavailableArtifact(artifact);
  async function save() {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(null);
    try {
      const bridge = getMantaPreload()?.downloadRequestFile;
      if (!bridge) throw new RequestError("desktop_required", "Update the desktop to save request files.");
      const result = await resolveArtifact(row.request, answer.requestRevision, artifact.id, historical);
      if (result.artifact.id !== artifact.id || result.artifact.sha256 !== artifact.sha256 || result.artifact.size !== artifact.size) throw new Error("receipt changed");
      const path = await bridge({ contentPath: result.contentPath, ...row.request, receiptId: artifact.id, requestRevision: answer.requestRevision, historical, filename: result.artifact.label, sha256: result.artifact.sha256, size: result.artifact.size });
      if (!path) { setError("Not saved"); return; }
      setSaved(path);
    } catch (e) { setError(`Couldn't save the file. ${requestError(e)}`); }
    finally { locked.current = false; setBusy(false); }
  }
  async function reveal() {
    if (!saved) return;
    try { await window.api.revealInFolder(saved); setError(null); }
    catch { setError("Couldn't reveal the saved file. Its saved location is shown above."); }
  }
  const isHtml = artifact.kind === "page" || artifact.mime.split(";")[0] === "text/html";
  return <div>
    <div className="request-actions">
      {reason ? <p>{artifact.label}: {reason}</p> : <>
        {isHtml && <Button tone="default" onClick={onView}>Open mockup{historical ? ` · revision ${answer.requestRevision} (outdated)` : ""}</Button>}
        <Button tone="default" disabled={busy} onClick={save}>{busy ? "Saving…" : `Download ${artifact.label}`}</Button>
      </>}
    </div>
    {saved && <div className="request-meta" role="status"><p>{savedToastMessage(saved)}</p><Button tone="default" onClick={reveal}>Reveal</Button></div>}
    {error && <p role="alert" className="request-error">{error}</p>}
  </div>;
}

function PrivateViewer({ row, selected, historical, off, onClose }: { row: RequestRow; selected: { artifact?: Artifact; answer: Answer | null }; historical: boolean; off: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef(document.activeElement as HTMLElement | null);
  const closeAction = useRef(onClose); closeAction.current = onClose;
  const [nonce, setNonce] = useState(0), [ticket, setTicket] = useState<Viewer | null>(null), [error, setError] = useState<string | null>(null), [loading, setLoading] = useState(true);
  const revision = selected.answer?.requestRevision ?? row.requestRevision;
  const outdated = !historical && revision !== row.requestRevision;
  const currentArtifact = selected.artifact && !historical ? row.currentAnswer?.artifacts.find((a) => a.id === selected.artifact!.id) : selected.artifact;
  const revoked = off || outdated || !!(currentArtifact && unavailableArtifact(currentArtifact)) || (!historical && !!selected.artifact && !currentArtifact);
  useEffect(() => {
    const el = dialog.current; el?.showModal();
    const offEscape = getMantaPreload()?.onRequestViewerEscape?.(() => closeAction.current());
    return () => { offEscape?.(); el?.close(); if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setTicket(null); setLoading(true); setError(null);
    async function run() {
      try {
        if (revoked) throw new Error("revoked");
        if (requestCapabilities()?.viewer?.supported === false) throw new Error("unsupported");
        if (!getMantaPreload()?.requestViewerGuard) throw new Error("desktop viewer guard missing");
        const result = await resolveArtifact(row.request, revision, selected.artifact!.id, historical);
        if (!result.viewer) throw new Error("no private viewer");
        const viewer = { ...result.viewer, url: validatedViewerUrl(result.viewer.url) };
        if (!active) return;
        setTicket(viewer);
        const deadline = Date.now() + 10000;
        async function status() {
          try {
            const s = await requestRpc<{ v: 1; state: string; error: string | null }>("requests:viewer-status", { request: row.request, viewId: viewer.viewId });
            if (!active) return;
            if (s.state === "served") { setLoading(false); return; }
            if (["revoked", "expired", "failed"].includes(s.state)) throw new Error("viewer unavailable");
            if (Date.now() >= deadline) throw new Error("load deadline");
            timer = setTimeout(status, 1000);
          } catch { if (active) { setTicket(null); setLoading(false); setError("Couldn't load this private version. Retry to check it again."); } }
        }
        await status();
      } catch (e) {
        if (!active) return;
        setLoading(false);
        setError(revoked ? "This version is outdated or unavailable. The answer is still here." : requestCapabilities()?.viewer?.supported === false ? (requestCapabilities()?.viewer?.reason || "Private interactive viewing requires HTTPS. You can still download the file.") : getMantaPreload()?.requestViewerGuard ? requestError(e) : "Update the desktop to use the isolated private viewer. You can still download the file.");
      }
    }
    void run();
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [nonce, revoked, revision, historical, row.request.projectSlug, row.request.requestId, selected.artifact?.id]);
  return createPortal(<dialog className="request-viewer request-list" ref={dialog} onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-label="Private request viewer">
    <Button tone="default" onClick={onClose}>Close</Button>
    <h2>{row.title} · Revision {revision}{historical ? " · Outdated" : ""}</h2>
    <p className="request-meta">Private viewer · sandboxed, no network</p>
    {loading && !revoked && <p>Loading this version…</p>}
    {error && <p role="alert" className="request-error">{error}</p>}
    {ticket && !revoked && <iframe key={ticket.viewId} name="manta-request-viewer" title={`${row.title} · revision ${revision}${historical ? " · outdated" : ""}`} src={ticket.url} sandbox="allow-scripts" referrerPolicy="no-referrer" onError={() => { setTicket(null); setError("Couldn't load this private version. Retry to check it again."); }} />}
    {error && !revoked && <Button tone="default" onClick={() => setNonce((n) => n + 1)}>Retry private viewer</Button>}
  </dialog>, document.body);
}
