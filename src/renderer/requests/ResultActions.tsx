// What a user can do with a request's result file from Fleet: open a page in the private viewer, or save a file. The same receipt-scoped
// calls the request cards used (resolve the receipt, then hand the bytes to the desktop's download bridge), with the same reporting:
// a save names the folder it went to, a failure says why. Nothing here is drawn unless it can work on this device.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../Button";
import { getMantaPreload } from "../preloadAccess";
import { savedToastMessage } from "../downloadFeedback";
import { requestError, requestRpc, resolveArtifact, validatedViewerUrl, RequestError } from "./api";
import { requestCapabilities } from "./client";
import { isPageArtifact, unavailableArtifact } from "./artifactState";
import type { Answer, Artifact, RequestRow, Viewer } from "./contracts";
import "./Requests.css";

/** Can this file's action work here and now? A page needs the desktop's viewer guard and a box that supports the viewer; a file needs the download bridge. */
export function canOpenArtifact(a: Artifact): boolean {
  if (unavailableArtifact(a) !== null) return false;
  const bridge = getMantaPreload();
  if (isPageArtifact(a)) return !!bridge?.requestViewerGuard && requestCapabilities()?.viewer?.supported !== false;
  return !!bridge?.downloadRequestFile;
}

/** The save of one result file: busy while it runs, the saved path or the reason it failed, and Reveal. Every press ends visibly. */
export function useSaveResult(row: RequestRow, answer: Answer, artifact: Artifact) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [saved, setSaved] = useState<string | null>(null);
  const locked = useRef(false);
  async function save() {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(null);
    try {
      const bridge = getMantaPreload()?.downloadRequestFile;
      if (!bridge) throw new RequestError("desktop_required", "Update the desktop to save request files.");
      const result = await resolveArtifact(row.request, answer.requestRevision, artifact.id, false);
      if (result.artifact.id !== artifact.id || result.artifact.sha256 !== artifact.sha256 || result.artifact.size !== artifact.size) throw new Error("receipt changed");
      const path = await bridge({ contentPath: result.contentPath, ...row.request, receiptId: artifact.id, requestRevision: answer.requestRevision, historical: false, filename: result.artifact.label, sha256: result.artifact.sha256, size: result.artifact.size });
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
  return { busy, error, saved, savedMessage: saved ? savedToastMessage(saved) : null, save, reveal };
}

export function PrivateViewer({ row, answer, artifact, onClose }: { row: RequestRow; answer: Answer; artifact: Artifact; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef(document.activeElement as HTMLElement | null);
  const closeAction = useRef(onClose); closeAction.current = onClose;
  const [nonce, setNonce] = useState(0), [ticket, setTicket] = useState<Viewer | null>(null), [error, setError] = useState<string | null>(null), [loading, setLoading] = useState(true);
  const revision = answer.requestRevision;
  const current = row.currentAnswer?.artifacts.find((a) => a.id === artifact.id);
  const revoked = revision !== row.requestRevision || !current || unavailableArtifact(current) !== null;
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
        const result = await resolveArtifact(row.request, revision, artifact.id, false);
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
  }, [nonce, revoked, revision, row.request.projectSlug, row.request.requestId, artifact.id]);
  return createPortal(<dialog className="request-viewer request-list" ref={dialog} onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-label="Private request viewer">
    <Button tone="default" onClick={onClose}>Close</Button>
    <h2>{artifact.label}</h2>
    <p className="request-meta">Private viewer · sandboxed, no network</p>
    {loading && !revoked && <p>Loading this version…</p>}
    {error && <p role="alert" className="request-error">{error}</p>}
    {ticket && !revoked && <iframe key={ticket.viewId} name="manta-request-viewer" title={artifact.label} src={ticket.url} sandbox="allow-scripts" referrerPolicy="no-referrer" onError={() => { setTicket(null); setError("Couldn't load this private version. Retry to check it again."); }} />}
    {error && !revoked && <Button tone="default" onClick={() => setNonce((n) => n + 1)}>Retry private viewer</Button>}
  </dialog>, document.body);
}
