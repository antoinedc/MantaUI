import { RequestError, refuse, requireObject, requireString } from "./errors.mjs";

export const UNSUPPORTED_REQUESTS = Object.freeze({ v: 1, supported: false, enabled: false, features: { answers: false, delivery: false }, reason: "Request tracking is unavailable on this box" });
const channels = {
  capabilities: ["capabilities", [], []], enroll: ["enroll", ["sessionId", "projectSlug", "enabled", "mutationId"]],
  list: ["list", ["projectSlug", "cursor", "limit"], ["projectSlug"]], conversation: ["conversation", ["sessionId", "cursor", "limit"], ["sessionId"]],
  detail: ["detail", ["request"]], history: ["history", ["request", "cursor", "limit"], ["request"]], evidence: ["evidence", ["request", "cursor", "limit"], ["request"]],
  retry: ["retry", ["sessionId", "mutationId"]], "viewer-status": ["viewerStatus", ["request", "viewId"]], "target-view": ["targetView", ["request", "targetId", "requestRevision"]],
};
export function buildRequestHandlers(service, { warn = console.warn } = {}) {
  return Object.fromEntries(Object.entries(channels).map(([name, [method, allowed, required]]) => [`requests:${name}`, async (input = {}) => {
    try {
      requireObject(input, allowed, required ?? allowed);
      for (const key of ["sessionId", "mutationId", "viewId", "targetId"]) if (Object.hasOwn(input, key)) requireString(input[key], 200);
      if (Object.hasOwn(input, "projectSlug") && input.projectSlug !== null) requireString(input.projectSlug, 63);
      if (Object.hasOwn(input, "request")) { requireObject(input.request, ["projectSlug", "requestId"]); requireString(input.request.projectSlug, 63); requireString(input.request.requestId, 200); }
      if (input.cursor != null) requireString(input.cursor, 4096);
      if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > (name === "history" ? 20 : 50))) refuse("invalid_input", "Invalid page size");
      if (Object.hasOwn(input, "requestRevision") && (!Number.isInteger(input.requestRevision) || input.requestRevision < 1)) refuse("invalid_input", "Invalid request revision");
      if (!service) { if (name === "capabilities") return UNSUPPORTED_REQUESTS; refuse("unavailable", UNSUPPORTED_REQUESTS.reason, 503); }
      if (method === "viewerStatus") return service.adapter("artifacts").viewerStatus(input);
      if (method === "targetView") return service.adapter("delivery").targetView(input);
      return await service[method](input);
    } catch (e) { if (e instanceof RequestError) throw e; warn("[requests] read/mutation failed", e?.code ?? "unavailable"); throw new RequestError("tracking_unavailable", "Couldn't load requests. Try again", 503); }
  }]));
}

// Installed behind the existing auth/upgrade gate in index.mjs. Only the two
// model-only endpoints use class-2 errors. Artifact workers register a handler
// here; no caller-selected filesystem or remote URL is interpreted by this router.
export function createRequestsRoute({ service, readJsonBody, respondJson, warn = console.warn }) {
  return async (req, res, url) => {
    if (!url.pathname.startsWith("/api/requests/")) return false;
    if (url.pathname === "/api/requests/context" || url.pathname === "/api/requests/observe") {
      try {
        const context = url.pathname.endsWith("/context");
        if (req.method !== (context ? "GET" : "POST")) { respondJson(res, 405, { error: "method not allowed" }); return true; }
        const body = context ? Object.fromEntries(url.searchParams) : await readJsonBody(req);
        const result = context ? await service.agentContext(body) : await service.adapter("delivery").observe(body);
        respondJson(res, 200, result);
      } catch (e) {
        // class-2 (BET-1460): request_context/request_observe are model-only tools, not UI reads.
        respondJson(res, e instanceof RequestError ? e.status : 503, { v: 1, ok: false, code: e.code ?? "tracking_unavailable", error: e instanceof RequestError ? e.message : "Couldn't read request tool context", retryable: !(e instanceof RequestError) || e.status >= 500 });
        if (!(e instanceof RequestError)) warn("[requests] tool route failed", e?.code ?? "unavailable");
      }
      return true;
    }
    // Independent registrations are additive: B must never swallow the
    // sibling artifact adapter's content/ticket routes (or vice versa).
    let delivery;
    try { delivery = service.adapter("delivery"); } catch (e) { if (!(e instanceof RequestError)) throw e; }
    if (await delivery?.handle?.(req, res, url, service)) return true;
    let adapter;
    try { adapter = service.adapter("artifacts"); } catch (e) { if (!(e instanceof RequestError)) throw e; respondJson(res, 503, { v: 1, ok: false, code: "unavailable", error: "Private artifact viewing is not available on this build", retryable: false }); return true; }
    return adapter.handle(req, res, url, service);
  };
}
