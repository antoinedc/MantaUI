// Narrow composition of the independently owned request and byte stores.
// No classification/consent, dispatch, fixture or desktop policy lives here.
import { isDeepStrictEqual } from "node:util";
import { registerDeliverables } from "./deliverableCapture.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { isPrivateDeliveryView } from "./deliverableRoutes.mjs";
import { createArtifactToolRoutes } from "./artifactToolRoutes.mjs";
import { buildRequestHandlers } from "./routes.mjs";
import { handleRpcRequest } from "../rpc.mjs";
import { RequestError, refuse, requireString } from "./errors.mjs";

const clean = (v) => JSON.parse(JSON.stringify(v));
const immutable = (r) => ({ id: r.id, producer: r.producer, kind: r.kind, label: r.label, mime: r.mime, size: r.size,
  sha256: r.sha256, createdAt: r.createdAt, expiresAt: r.expiresAt, availability: "available", checkedAt: null });
const same = (a, b) => a?.projectSlug === b?.projectSlug && a?.requestId === b?.requestId;
function normalized(tool, raw) {
  const allowed = tool === "send_file" ? ["path", "ttlHours", "notify"] : ["subdomain", "filePath", "ttlHours"];
  const notBound = () => refuse("NOT_BOUND", "Couldn't verify this file/page call. Try again", 403);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) notBound();
  // oc.getMessage maps tool input through normalizeToolInput, which adds the V1 `filePath` alias next to `path`
  // (src/shared/opencodeV2.mjs). That alias is the box's own, not a model argument: drop it only when it equals `path`.
  let input = raw;
  if (tool === "send_file" && raw.filePath !== undefined && raw.filePath === raw.path) { input = { ...raw }; delete input.filePath; }
  if (Object.keys(input).some((k) => !allowed.includes(k))) notBound();
  return clean(tool === "send_file" ? { ...input, notify: input.notify === undefined ? false : input.notify } : input);
}

export function registerRequestArtifacts({ service, oc, authEngine, getBaseUrl, getProject,
  store = createDeliverables(), now = Date.now, readJsonBody, respondJson, publish, pushFile, pages }) {
  const authenticate = (req) => authEngine.principalFor(req.headers.authorization);
  const enrollmentEpochs = new Map();
  function onEnrollment(e) {
    if (!e) return;
    const prior = enrollmentEpochs.get(e.id);
    const n = (prior?.n ?? 0) + (prior && (prior.enabled !== Boolean(e.enabled) || prior.sinceAt !== e.since_at) ? 1 : 0);
    enrollmentEpochs.set(e.id, { n, enabled: Boolean(e.enabled), sinceAt: e.since_at });
    return `${e.id}:${n}`;
  }
  const observed = { ...store, async openReceipt(id) {
    try {
      const opened = await store.openReceipt(id);
      try { service.updateReceiptAvailability(id, "available", now()); }
      catch (e) { await opened.handle.close(); throw e; }
      return opened;
    } catch (e) {
      const availability = { missing: "missing", expired: "expired", changed: "unreadable", permission: "unreadable", stopped: "missing" }[e.code];
      if (availability) service.updateReceiptAvailability(id, availability, now());
      throw e;
    }
  } };
  const registration = registerDeliverables({ store: observed, now, getBaseUrl, authenticate,
    getAuthEpoch: (principal) => authEngine.credentialEpoch(principal?.principalId),
    async verifyInvocation({ tool, input, sessionID, messageID, callID }) {
      // An unenrolled ordinary session stays on the compatible mutable path.
      // A child is tracked ONLY through the durable attempt binding, not its
      // directory, parentID or the latest job/window.
      let context;
      const e = service.store.enrollment(sessionID);
      if (e) { if (!e.enabled) return null; context = { enabled: true, projectSlug: e.project_slug, attempt: null }; }
      else {
        try { context = service.store.context({ sessionId: sessionID }); }
        catch (error) { if (error instanceof RequestError && error.code === "not_found") return null; throw error; }
        if (!context.attempt) return null;
      }
      for (const id of [sessionID, messageID, callID]) requireString(id, 200);
      const project = await getProject(context.projectSlug);
      if (project?.slug !== context.projectSlug) refuse("not_found", "Project not found", 404);
      const message = await oc.getMessage(sessionID, messageID);
      const part = message?.info?.role === "assistant" && message.info.id === messageID && message.info.sessionID === sessionID
        && message.parts?.find((p) => p.type === "tool" && p.tool === tool && p.callID === callID);
      if (!part || !isDeepStrictEqual(normalized(tool, part.state?.input), clean(input))) refuse("NOT_BOUND", "Couldn't verify this file/page call. Try again", 403);
      const prior = store.forProducer({ sessionId: sessionID, messageId: messageID, callId: callID });
      if (part.state.status !== "running" && !prior) refuse("NOT_BOUND", "Only the actual file/page invocation can capture bytes", 403);
      if (e && message.info.time?.created < e.since_at && !prior) refuse("NOT_BOUND", "This file/page call predates request tracking", 403);
      return { producer: { sessionId: sessionID, messageId: messageID, callId: callID,
        attemptId: context.attempt?.attemptId ?? null, executionId: message.info.executionID ?? null },
        request: context.attempt?.request ?? null, requestRevision: context.attempt?.requestRevision ?? null };
    },
    async onReceipt(r) {
      // Association may occur later in the core extractor. Retries register
      // exactly the same immutable facts, not the local assignment/state.
      await service.registerReceipt(immutable(r));
      service.updateReceiptAvailability(r.id, r.state === "stopped" ? "missing" : "available", now());
    },
    async authorizeReceipt(query) {
      const project = await getProject(query.request.projectSlug);
      if (project?.slug !== query.request.projectSlug) refuse("not_found", "Project not found", 404);
      const proof = service.receiptForRequest(query);
      if (proof.sha256 !== query.receipt.sha256 || !isDeepStrictEqual(proof.producer, query.receipt.producer) || !same(proof.request, query.request)) refuse("not_found", "Artifact not found", 404);
      store.assign(query.receiptId, proof.request, proof.requestRevision);
      const detail = await service.detail({ request: query.request });
      const e = service.store.enrollment(detail.request.source.sessionId);
      if (!e || e.id !== detail.request.enrollment.id) refuse("not_found", "Request enrollment not found", 404);
      return { allowed: true, currentRevision: detail.request.requestRevision,
        selected: detail.request.currentAnswer?.artifacts.some((r) => r.id === query.receiptId) === true,
        enabled: Boolean(e.enabled), scopeEpoch: onEnrollment(e) };
    },
  });
  const adapter = { handle: registration.handle, onEnrollment,
    targetView(input, { readTarget }, principal) {
      return registration.targetView(input, principal, { readTarget, authorizeTarget: async (query) => {
        const project = await getProject(query.request.projectSlug);
        if (project?.slug !== query.request.projectSlug) refuse("not_found", "Test target not found", 404);
        const detail = service.store.readDetail(query.request).request;
        const e = service.store.enrollment(detail.source.sessionId);
        if (!e || e.id !== detail.enrollment.id || !e.enabled || detail.requestRevision !== query.requestRevision) refuse("not_found", "Test target not found", 404);
        return { enabled: true, scopeEpoch: onEnrollment(e) };
      } });
    },
    viewerCapabilities() {
      const base = getBaseUrl();
      if (!URL.canParse(base) || new URL(base).protocol !== "https:") return { supported: false, reason: "Private interactive viewing requires this box's HTTPS connection" };
      try { store.available(); return { supported: true, reason: null }; }
      catch { return { supported: false, reason: "Private artifact storage is unavailable on this box" }; }
    },
    viewerStatus() { refuse("unauthorized", "Viewer status requires an authenticated request", 401); },
  };
  service.registerAdapters({ artifacts: adapter });
  const tools = createArtifactToolRoutes({ deliveryCapture: registration.captureHooks, readJsonBody, respondJson, getBaseUrl, publish, pushFile, pages });
  return { store, adapter, tools, sweep: registration.sweep,
    async beforeAuth(req, res, url) {
      if (isPrivateDeliveryView(req)) return registration.handle(req, res);
      if (url.pathname.startsWith("/api/requests/view/") && req.method === "OPTIONS") return registration.handle(req, res);
      return false;
    },
    async proxyRpc(req, res, channel, handlers) {
      if (!["requests:viewer-status", "requests:target-view"].includes(channel)) return false;
      const principal = authenticate(req);
      const scoped = buildRequestHandlers({ adapter: () => ({ viewerStatus: (input) => registration.viewerStatus(input, principal), targetView: (input) => service.adapter("delivery").targetView(input, principal) }) });
      // The core validator/serializer still owns the RPC envelope. Only this
      // request's viewer callbacks capture its verified device identity.
      await handleRpcRequest({ ...handlers, [channel]: scoped[channel] }, channel, req, res);
      return true;
    },
    dispose: registration.dispose,
  };
}
