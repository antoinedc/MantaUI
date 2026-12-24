// The real send_file / serve_page HTTP entry points, shared by index.mjs and
// isolated integration tests. These are tool-facing (class 2), not UI reads.
import { pushArtifact } from "../outbox.mjs";
import { registerPage, unregisterPage, listPages } from "../servePage.mjs";
import { RequestError } from "./errors.mjs";

// The artifact record is a side effect of a tool that already succeeded: whatever it does, the tool's answer is the one it would have given.
async function recordAfter(what, write) {
  try { await write(); } catch (e) { console.warn(`[artifacts] couldn't record ${what}:`, e?.code ?? e?.message ?? e); }
}

export function createArtifactToolRoutes({ deliveryCapture, readJsonBody, respondJson, getBaseUrl, publish,
  pushFile = pushArtifact, pages = { registerPage, unregisterPage, listPages }, recorder = null, deliver = null, fileOf = () => undefined, pageOwners = () => undefined }) {
  // The artifact record is written AFTER the answer went out, in the background: the tool never waits on it (it may read opencode).
  const pending = new Set();
  const recordLater = (what, write) => {
    const p = recordAfter(what, write).finally(() => pending.delete(p));
    pending.add(p);
  };
  async function handleArtifactTools(req, res, url) {
    const file = url.pathname === "/api/outbox/push" && req.method === "POST";
    const delivering = url.pathname === "/api/artifacts/deliver";
    if (!file && !delivering && url.pathname !== "/api/serve-page") return false;
    try {
      if (delivering) {
        if (req.method !== "POST") { respondJson(res, 405, { error: "method not allowed" }); return true; }
        if (!deliver) { respondJson(res, 503, { error: "deliver isn't available on this box" }); return true; }
        const out = await deliver(await readJsonBody(req), { readFrom: fileOf(req) });
        respondJson(res, out.status, out.body);
      } else if (file) {
        const body = await readJsonBody(req);
        const readFrom = fileOf(req);
        const result = await pushFile(body?.filePath, body?.sessionID, {
          ttlHours: body?.ttlHours, messageID: body?.messageID, callID: body?.callID,
          announce: body?.notify === true, deliveryCapture, readFrom,
        });
        respondJson(res, result.ok ? 200 : 400, result.ok ? { ok: true, row: result.row } : { error: result.error });
        if (result.ok && recorder) recordLater("a sent file", () => recorder.file({ sessionID: body?.sessionID, messageID: body?.messageID, callID: body?.callID, notify: body?.notify === true, row: result.row, receiptId: result.receiptId }));
      } else if (req.method === "POST") {
        const body = await readJsonBody(req);
        const readFrom = fileOf(req);
        const result = await pages.registerPage({ subdomain: body?.subdomain, filePath: body?.filePath, ttlHours: body?.ttlHours,
          sessionID: body?.sessionID, messageID: body?.messageID, callID: body?.callID }, { deliveryCapture, baseUrl: getBaseUrl(), publish, readFrom, owners: pageOwners(req) });
        respondJson(res, result.ok ? 200 : 400, result.ok ? { url: result.url, subdomain: result.subdomain, expiresAt: result.expiresAt } : { error: result.error });
        if (result.ok && recorder) recordLater("a served page", () => recorder.page({ sessionID: body?.sessionID, messageID: body?.messageID, callID: body?.callID, filePath: readFrom ?? body?.filePath, result, receiptId: result.receiptId }));
      } else if (req.method === "GET") {
        respondJson(res, 200, { pages: pages.listPages({ baseUrl: getBaseUrl(), owners: pageOwners(req) }) });
      } else if (req.method === "DELETE") {
        const slug = url.searchParams.get("subdomain");
        if (!slug) { respondJson(res, 400, { error: "subdomain is required" }); return true; }
        const result = await pages.unregisterPage(slug, { deliveryCapture, publish, owners: pageOwners(req) });
        if (result.refused) respondJson(res, 403, { ok: false, error: result.refused, message: result.refused });
        else respondJson(res, 200, { deleted: result.deleted });
      } else respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): actual file/page tools must see partial-capture or
      // registration failures. Never leave a rejected HTTP action unanswered.
      if (e instanceof SyntaxError) { respondJson(res, 400, { error: "invalid JSON body" }); return true; }
      respondJson(res, e instanceof RequestError ? e.status : 500, { error: String(e?.message ?? e) });
    }
    return true;
  }
  /** Resolves when every artifact record started so far has settled (a test, or a shutdown, waits on this; a request never does). */
  handleArtifactTools.idle = () => Promise.all([...pending]);
  return handleArtifactTools;
}
