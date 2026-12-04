import { randomBytes, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { sandboxedHtmlHeaders } from "../htmlHeaders.mjs";
import { respondSafe500 } from "../safeApiError.mjs";
import { RequestError, refuse } from "./errors.mjs";
import { digest, deliveryRefuse } from "./deliverables.mjs";

export const PRIVATE_DELIVERY_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
const VIEW_PATH = /^\/api\/requests\/view\/[A-Za-z0-9_-]{43}$/;
export function isPrivateDeliveryView(req) {
  return req.method === "GET" && VIEW_PATH.test(req.url ?? "");
}
// Apply before any access/diagnostic/proxy logging, including rejected tickets.
export function redactDeliveryUrl(url) {
  return String(url).replace(/\/api\/requests\/view\/[^\s]*/g, "/api/requests/view/[redacted]");
}
const same = (a, b) => a?.projectSlug === b?.projectSlug && a?.requestId === b?.requestId;
const artifactWire = (r) => Object.fromEntries(["id", "kind", "label", "mime", "size", "sha256", "expiresAt"].map((k) => [k, r[k]]));
const json = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
  res.end(JSON.stringify(body));
};
async function bodyOf(req) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 4096) refuse("invalid_input", "Invalid delivery input");
  }
  try { return JSON.parse(text); } catch { refuse("invalid_input", "Invalid delivery input"); }
}
function scopeId(segment) {
  try { return decodeURIComponent(segment); }
  catch { refuse("invalid_input", "Invalid delivery identifier"); }
}

/** Fail-closed registrar seam. authorizeReceipt is the central store adapter:
 * it must prove retained answer OR journal membership, exact request identity,
 * current selection (not recency), and return an enrollment revocation epoch.
 * principal is an epoch/reference from the existing gate, NEVER its token. */
export function createDeliverableRoutes({ store, authenticate, authorizeReceipt, getAuthEpoch, getBaseUrl, now = Date.now }) {
  for (const fn of [authenticate, authorizeReceipt, getAuthEpoch, getBaseUrl]) if (typeof fn !== "function") throw new Error("Delivery authority adapters are required");
  const tickets = new Map();
  const views = new Map();
  async function scope(query, principal) {
    if (!principal || typeof principal.epoch !== "string") refuse("unauthorized", "Unauthorized", 401);
    let r = store.get(query.receiptId);
    if (!r || r.request && (!same(r.request, query.request) || r.requestRevision !== query.requestRevision)) refuse("not_found", "This version is no longer available", 404);
    const facts = await authorizeReceipt({ ...query, receipt: structuredClone(r), principal });
    if (facts?.allowed !== true || typeof facts.scopeEpoch !== "string" || typeof facts.enabled !== "boolean") refuse("not_found", "This version is no longer available", 404);
    // Ordinary receipts start unassigned. Only the trusted central membership
    // adapter may hydrate that assignment after extraction, never the caller.
    r = store.get(query.receiptId);
    if (!same(r.request, query.request) || r.requestRevision !== query.requestRevision) refuse("not_found", "This version is no longer available", 404);
    if (!query.historical && (facts.currentRevision !== query.requestRevision || facts.selected !== true)) deliveryRefuse("revision_conflict");
    const live = store.get(r.id);
    if (live.state === "stopped") deliveryRefuse("stopped", 410);
    if (live.expiresAt !== null && now() >= live.expiresAt) deliveryRefuse("expired", 410);
    if (live.state !== "ready") deliveryRefuse("pending");
    return { r, facts };
  }
  function clean() {
    for (const [hash, view] of tickets) if (now() >= view.expiresAt) tickets.delete(hash);
    for (const [id, view] of views) if (now() >= view.expiresAt + 600_000) views.delete(id);
  }
  async function resolve(query, principal) {
    const { r, facts } = await scope(query, principal);
    const opened = await store.openReceipt(r.id);
    await opened.handle.close();
    const params = new URLSearchParams({ projectSlug: query.request.projectSlug, requestRevision: String(query.requestRevision) });
    if (query.historical) params.set("historical", "1");
    const contentPath = `/api/requests/${encodeURIComponent(query.request.requestId)}/artifacts/${encodeURIComponent(r.id)}/content?${params}`;
    let viewer = null;
    // HTTPS-only. Unsupported private viewing never disables exact download.
    const baseValue = await getBaseUrl();
    const base = URL.canParse(baseValue) ? new URL(baseValue) : null;
    if (r.mime === "text/html" && base?.protocol === "https:" && !base.username && !base.password && facts.enabled) {
      clean();
      if (views.size >= 1000) refuse("unavailable", "Too many open previews. Close one and try again", 503);
      const ticket = randomBytes(32).toString("base64url");
      const view = { viewId: `view_${randomUUID()}`, query: structuredClone(query), principal: { epoch: principal.epoch, principalId: principal.principalId },
        scopeEpoch: facts.scopeEpoch, sha256: r.sha256, expiresAt: Math.min(now() + 60_000, r.expiresAt ?? Infinity),
        state: "awaiting_load", error: null };
      tickets.set(digest(ticket), view); views.set(view.viewId, view);
      viewer = { viewId: view.viewId, url: `${base.origin}/api/requests/view/${ticket}`, expiresAt: view.expiresAt };
    }
    return { v: 1, ok: true, artifact: artifactWire(r), contentPath, checkedAt: now(), viewer };
  }
  async function targetView(query, principal, { readTarget, authorizeTarget }) {
    if (!principal || typeof principal.epoch !== "string") refuse("unauthorized", "Unauthorized", 401);
    const facts = await authorizeTarget(query, principal);
    if (!facts?.enabled || typeof facts.scopeEpoch !== "string") refuse("not_found", "Test target not found", 404);
    const opened = await readTarget();
    const value = await getBaseUrl(), base = URL.canParse(value) ? new URL(value) : null;
    if (base?.protocol !== "https:" || base.username || base.password) refuse("unavailable", "Private interactive viewing requires this box's HTTPS connection", 503);
    clean();
    if (views.size >= 1000) refuse("unavailable", "Too many open previews. Close one and try again", 503);
    const ticket = randomBytes(32).toString("base64url");
    const view = { viewId: `view_${randomUUID()}`, query: structuredClone(query), principal: { epoch: principal.epoch, principalId: principal.principalId },
      target: { readTarget, authorizeTarget, manifest: opened.manifest }, sha256: digest(opened.bytes), scopeEpoch: facts.scopeEpoch,
      expiresAt: now() + 60_000, state: "awaiting_load", error: null };
    tickets.set(digest(ticket), view); views.set(view.viewId, view);
    return { v: 1, viewer: { viewId: view.viewId, url: `${base.origin}/api/requests/view/${ticket}`, expiresAt: view.expiresAt } };
  }
  async function targetBytes(view) {
    const facts = await view.target.authorizeTarget(view.query, view.principal);
    if (!facts?.enabled || facts.scopeEpoch !== view.scopeEpoch) refuse("not_found", "Test target not found", 404);
    const opened = await view.target.readTarget();
    if (JSON.stringify(opened.manifest) !== JSON.stringify(view.target.manifest) || digest(opened.bytes) !== view.sha256) refuse("not_found", "The test target changed. Open it again", 404);
    const after = await view.target.authorizeTarget(view.query, view.principal);
    if (!after?.enabled || after.scopeEpoch !== view.scopeEpoch) refuse("not_found", "Test target not found", 404);
    return opened;
  }
  async function validateView(view) {
    if (view.state === "revoked") return false;
    if (now() >= view.expiresAt) { view.state = "expired"; view.error = "This preview expired. Try again"; return false; }
    try {
      if (await getAuthEpoch(view.principal) !== view.principal.epoch) { view.state = "revoked"; view.error = "This preview is no longer available"; return false; }
      if (view.target) { await targetBytes(view); return true; }
      const { r, facts } = await scope(view.query, view.principal);
      if (!facts.enabled || facts.scopeEpoch !== view.scopeEpoch || r.sha256 !== view.sha256) { view.state = "revoked"; view.error = "This preview is no longer available"; return false; }
      return true;
    } catch (e) {
      view.state = e instanceof RequestError && ["revision_conflict", "not_found", "stopped"].includes(e.code) ? "revoked" : "failed";
      view.error = e instanceof RequestError ? e.message : "Couldn't open this preview. Try again";
      if (!(e instanceof RequestError)) console.warn("[api/requests/view] authority check failed");
      return false;
    }
  }
  async function viewerStatus({ request, viewId }, principal) {
    clean();
    const view = views.get(viewId);
    if (!principal || !view || !same(request, view.query.request) || principal.epoch !== view.principal.epoch || principal.principalId !== view.principal.principalId) refuse("not_found", "This preview is no longer available", 404);
    if (await validateView(view) && !view.target) {
      try {
        const opened = await store.openReceipt(view.query.receiptId);
        await opened.handle.close();
      } catch (e) {
        view.state = "failed";
        view.error = e instanceof RequestError ? e.message : "Couldn't open this preview. Try again";
        if (!(e instanceof RequestError)) console.warn("[api/requests/view] snapshot check failed");
      }
    }
    return { v: 1, state: view.state, error: view.error };
  }
  async function sendBytes(res, id, viewing, recheck) {
    const { receipt, handle } = await store.openReceipt(id);
    try { await recheck(); } catch (e) { await handle.close(); throw e; }
    const headers = { ...sandboxedHtmlHeaders(PRIVATE_DELIVERY_CSP), "Content-Type": receipt.mime,
      "Content-Length": receipt.size, ETag: `"${receipt.sha256}"` };
    if (!viewing) headers["Content-Disposition"] = `attachment; filename="${receipt.label.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(receipt.label).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
    res.writeHead(200, headers);
    await pipeline(handle.createReadStream({ start: 0 }), res);
  }
  const invalidView = (res) => {
    res.writeHead(404, sandboxedHtmlHeaders(PRIVATE_DELIVERY_CSP));
    res.end("<!doctype html><html lang=en><meta charset=utf-8><title>Preview unavailable</title><p>This preview is unavailable. Try again in Manta.</p></html>");
  };
  async function handle(req, res) {
    const url = new URL(req.url, "http://internal.invalid");
    const isView = url.pathname.startsWith("/api/requests/view/");
    const match = /^\/api\/requests\/([^/]+)\/artifacts\/([^/]+)\/(resolve|content)$/.exec(url.pathname);
    if (!isView && !match) return false;
    try {
      if (isView) {
        // index.mjs installs wildcard CORS before route dispatch. A private
        // ticket document must not inherit that API grant (or any cookie).
        for (const header of res.getHeaderNames()) {
          if (header.startsWith("access-control-") || header === "set-cookie") res.removeHeader(header);
        }
        if (!isPrivateDeliveryView(req)) { invalidView(res); return true; }
        clean();
        const view = tickets.get(digest(url.pathname.split("/").at(-1)));
        if (!view || !(await validateView(view))) { invalidView(res); return true; }
        try {
          if (view.target) {
            const opened = await targetBytes(view);
            // Same opaque-origin sandbox as historical artifacts; no public
            // page, external fetch grant, cookie or widening of script rights.
            if (await getAuthEpoch(view.principal) !== view.principal.epoch) refuse("not_found", "Preview unavailable", 404);
            res.writeHead(200, { ...sandboxedHtmlHeaders(PRIVATE_DELIVERY_CSP), "Content-Length": opened.bytes.length, ETag: `"${view.sha256}"` });
            res.end(opened.bytes);
          } else await sendBytes(res, view.query.receiptId, true, async () => { if (!await validateView(view)) refuse("unavailable", "Preview unavailable", 404); });
          view.state = "served";
        }
        catch (e) { view.state = "failed"; view.error = "Couldn't open this preview. Try again"; throw e; }
        return true;
      }
      const principal = await authenticate(req);
      if (!principal) refuse("unauthorized", "Unauthorized", 401);
      if (req.method !== (match[3] === "resolve" ? "POST" : "GET")) { json(res, 405, { error: "Method not allowed" }); return true; }
      const values = match[3] === "resolve" ? await bodyOf(req) : Object.fromEntries(url.searchParams);
      if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).some((k) => !(match[3] === "resolve" ? ["projectSlug", "requestRevision", "historical"] : ["projectSlug", "requestRevision", "historical", "download"]).includes(k)) || typeof values.projectSlug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(values.projectSlug)) refuse("invalid_input", "Invalid delivery scope");
      const revision = match[3] === "resolve" ? values.requestRevision : Number(values.requestRevision);
      const historicalValid = values.historical === undefined || (match[3] === "resolve" ? typeof values.historical === "boolean" : values.historical === "1");
      if (!Number.isSafeInteger(revision) || revision < 1 || !historicalValid || (values.download !== undefined && values.download !== "1")) refuse("invalid_input", "Invalid delivery revision");
      const query = { request: { projectSlug: values.projectSlug, requestId: scopeId(match[1]) }, receiptId: scopeId(match[2]), requestRevision: revision, historical: values.historical === true || values.historical === "1" };
      if (match[3] === "resolve") json(res, 200, await resolve(query, principal));
      else { await scope(query, principal); await sendBytes(res, query.receiptId, false, () => scope(query, principal)); }
    } catch (e) {
      if (res.headersSent) { res.destroy(e); return true; }
      if (isView) {
        // Never log the exception or raw URL here: either can embed a ticket.
        if (!(e instanceof RequestError)) console.warn("[api/requests/view] preview failed");
        invalidView(res);
      } else if (e instanceof RequestError) json(res, e.status, { v: 1, ok: false, code: e.code === "revision_conflict" ? "REVISION_CONFLICT" : e.code, error: e.message, retryable: ["pending", "unavailable"].includes(e.code) });
      else respondSafe500(res, "requests/artifacts", "Couldn't open this version. Try again", e);
    }
    return true;
  }
  return { handle, resolve, targetView, viewerStatus, dispose() { tickets.clear(); views.clear(); } };
}
