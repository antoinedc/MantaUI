// The one-time backfill of the last 7 days (spec §2.9, marker `work_meta.artifact_backfill`): files in the outbox and pages in the page
// registry become artifact rows, ALREADY SEEN, so Ready starts empty. Chat text and PRs are not backfilled. It reads two small files and the
// request store by key; it runs at boot, off the request path, and never touches the job store, routines or the opencode database.
import { basename } from "node:path";
import { mimeForName } from "../media.mjs";

export const BACKFILL_KEY = "artifact_backfill";
export const BACKFILL_WINDOW_MS = 7 * 24 * 3600 * 1000;

/**
 * @param {{ book, runs: { producerOf }, listFiles: () => Promise<object[]>, loadPages: () => object[], pageUrl: (subdomain: string) => string|null,
 *   projectOfSession: (sessionID: string) => Promise<string|null>, now?: () => number, dryRun?: boolean, warn?: Function }} deps
 *   `listFiles` is the outbox listing (name, path, size, sessionID, mtime, expiresAt, announce); `loadPages` the page registry rows.
 *   `dryRun` counts what it would create and writes nothing (no rows, no marker).
 * @returns {Promise<{status: 'done'|'already-done'|'deferred', created: {file: number, link: number}, skipped: {noProject: number, existing: number}}>}
 */
export async function backfillArtifacts({ book, runs, listFiles, loadPages, pageUrl, projectOfSession, now = Date.now, dryRun = false, warn = console.warn }) {
  const created = { file: 0, link: 0 };
  const skipped = { noProject: 0, existing: 0 };
  if (!dryRun && book.meta.get(BACKFILL_KEY) != null) return { status: "already-done", created, skipped };
  const t = now();
  const since = t - BACKFILL_WINDOW_MS;

  const files = (await listFiles()).filter((f) => typeof f.sessionID === "string" && f.sessionID && f.mtime >= since);
  const pages = loadPages().filter((p) => p.createdAt >= since && (p.expiresAt == null || p.expiresAt > t));
  // A page row without its public address is useless: wait for the box to know it (the poller asks again) rather than store a dead link.
  if (pages.length && !pageUrl(pages[0].subdomain)) return { status: "deferred", created, skipped };

  let lookupFailed = false;
  const bindings = new Map();
  const bindingOf = async (sessionID) => {
    if (bindings.has(sessionID)) return bindings.get(sessionID);
    const p = runs.producerOf(sessionID);
    let project = p?.project ?? null;
    if (!project) {
      try { project = await projectOfSession(sessionID); }
      catch (e) { lookupFailed = true; warn("[artifacts] backfill couldn't place a session:", e?.code ?? e?.message ?? e); }
    }
    const receipts = project ? (runs.receiptsOf?.(sessionID) ?? []) : [];
    const who = project ? { receipts, project, itemId: p?.itemId ?? null, requestId: p?.requestId ?? null, jobId: p?.jobId ?? null, requestLinked: p?.requestLinked === true,
      agent: p?.agent ?? null, agentName: p?.agentName ?? null, model: p?.model ?? null } : null;
    bindings.set(sessionID, who);
    return who;
  };

  const candidates = [
    ...files.map((f) => ({ at: f.mtime, file: f })),
    ...pages.map((p) => ({ at: p.createdAt, page: p })),
  ].sort((a, b) => a.at - b.at); // oldest first, so a later version supersedes an earlier one

  for (const c of candidates) {
    const sessionID = c.file?.sessionID ?? c.page.sessionID;
    const who = sessionID ? await bindingOf(sessionID) : null;
    if (!who) { if (!lookupFailed) skipped.noProject++; continue; }
    // the session's delivery receipt for this file or page: it names the request the delivery was tracked under, and backs the artifact
    const wantKind = c.file ? "file" : "page";
    const wantLabel = c.file ? basename(c.file.name ?? c.file.path) : basename(c.page.filePath ?? "");
    const receipt = who.receipts.find((r) => r.kind === wantKind && r.label === wantLabel && (!c.file?.messageID || r.messageId === c.file.messageID)) ?? null;
    const requestId = who.requestId ?? receipt?.requestId ?? null;
    const requestLinked = who.requestLinked || receipt?.requestId != null;
    const withReceipt = (payload) => (receipt ? { ...payload, receiptId: receipt.id } : payload);
    const scope = who.itemId ?? who.project;
    const common = { project: who.project, itemId: who.itemId, requestId, jobId: who.jobId, sessionId: sessionID, source: "backfill",
      agent: who.agent, agentName: who.agentName, model: who.model, seen: true, createdAt: c.at };
    let input;
    if (c.file) {
      const name = basename(c.file.name ?? c.file.path);
      input = { ...common, sourceKey: `backfill:file:${sessionID}:${name}:${Math.trunc(c.file.mtime)}`, versionKey: `file:${scope}:${name}`, kind: "file", title: name, preview: name,
        payload: withReceipt({ path: c.file.path, name, mime: mimeForName(name) ?? "application/octet-stream", size: c.file.size ?? null }), size: c.file.size ?? null,
        forUser: requestLinked || c.file.announce === true, expiresAt: c.file.expiresAt ?? null };
    } else {
      const p = c.page;
      input = { ...common, sourceKey: `backfill:page:${p.id ?? p.subdomain}:${Math.trunc(p.createdAt)}`, versionKey: `page:${p.subdomain}`, kind: "link", title: p.subdomain, preview: null,
        payload: withReceipt({ url: pageUrl(p.subdomain), subdomain: p.subdomain, expiresAt: p.expiresAt ?? null }), forUser: requestLinked, expiresAt: p.expiresAt ?? null };
    }
    if (dryRun) { created[input.kind]++; continue; }
    const out = book.record(input);
    if (out.created) created[input.kind]++; else skipped.existing++;
  }
  // A session that couldn't be looked up (not one that has no project) is asked again on the next pass: nothing is marked done.
  if (lookupFailed) return { status: "deferred", created, skipped };
  if (!dryRun) book.meta.set(BACKFILL_KEY, JSON.stringify({ created, skipped }));
  return { status: "done", created, skipped };
}
