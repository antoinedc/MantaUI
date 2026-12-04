// The real send_file / serve_page HTTP entry points, shared by index.mjs and
// isolated integration tests. These are tool-facing (class 2), not UI reads.
import { pushArtifact } from "../outbox.mjs";
import { registerPage, unregisterPage, listPages } from "../servePage.mjs";
import { RequestError } from "./errors.mjs";

export function createArtifactToolRoutes({ deliveryCapture, readJsonBody, respondJson, getBaseUrl, publish,
  pushFile = pushArtifact, pages = { registerPage, unregisterPage, listPages } }) {
  return async function handleArtifactTools(req, res, url) {
    const file = url.pathname === "/api/outbox/push" && req.method === "POST";
    if (!file && url.pathname !== "/api/serve-page") return false;
    try {
      if (file) {
        const body = await readJsonBody(req);
        const result = await pushFile(body?.filePath, body?.sessionID, {
          ttlHours: body?.ttlHours, messageID: body?.messageID, callID: body?.callID,
          announce: body?.notify === true, deliveryCapture,
        });
        respondJson(res, result.ok ? 200 : 400, result.ok ? { ok: true, row: result.row } : { error: result.error });
      } else if (req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await pages.registerPage({ subdomain: body?.subdomain, filePath: body?.filePath, ttlHours: body?.ttlHours,
          sessionID: body?.sessionID, messageID: body?.messageID, callID: body?.callID }, { deliveryCapture, baseUrl: getBaseUrl(), publish });
        respondJson(res, result.ok ? 200 : 400, result.ok ? { url: result.url, subdomain: result.subdomain, expiresAt: result.expiresAt } : { error: result.error });
      } else if (req.method === "GET") {
        respondJson(res, 200, { pages: pages.listPages({ baseUrl: getBaseUrl() }) });
      } else if (req.method === "DELETE") {
        const slug = url.searchParams.get("subdomain");
        if (!slug) { respondJson(res, 400, { error: "subdomain is required" }); return true; }
        const result = await pages.unregisterPage(slug, { deliveryCapture, publish });
        respondJson(res, 200, { deleted: result.deleted });
      } else respondJson(res, 405, { error: "method not allowed" });
    } catch (e) {
      // class-2 (BET-1460): actual file/page tools must see partial-capture or
      // registration failures. Never leave a rejected HTTP action unanswered.
      if (e instanceof SyntaxError) { respondJson(res, 400, { error: "invalid JSON body" }); return true; }
      respondJson(res, e instanceof RequestError ? e.status : 500, { error: String(e?.message ?? e) });
    }
    return true;
  };
}
