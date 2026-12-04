// Small, additive boot seam. The core owns intake/routes; artifact registration
// remains independently owned and is never replaced by B.
import { createRequestDelivery, TRACKING_FIELDS } from "./delivery.mjs";
import { createFixtureController } from "./fixture.mjs";
import { createDeliveryProjection } from "./projection.mjs";
import { RequestError, requireObject } from "./errors.mjs";
import { isDeepStrictEqual } from "node:util";

export function createDeliveryBridge(read) {
  return new Proxy({}, { get: (_target, method) => (...args) => {
    const adapter = read();
    if (!adapter) {
      // Tracking still starting never holds a launch: the work starts untracked.
      if (method === "dispatch") { const plain = { ...args[0].input }; for (const key of TRACKING_FIELDS) delete plain[key]; return args[0].launch(plain); }
      throw new RequestError("unavailable", "Request delivery is still starting. Try again", 503);
    }
    return adapter.delivery[method](...args);
  } });
}

export function registerRequestDelivery({ core, path, oc, delegate, agents, repositoryOf, registerProject, fixtureRoot, projectsRoot, snapshotRoot, hint = () => {}, configGet = async () => ({}), sendNotification, verifyConsent, now = Date.now }) {
  const delivery = createRequestDelivery({ store: core.store, path,
    listMessages: (id, opts) => oc.listMessages(id, opts), readJobs: () => delegate.loadRecordsStrict(),
    readChild: (sid) => oc.readSession(sid), readPrompt: (sid, mid) => oc.readMessageStrict(sid, mid), repositoryOf, snapshotRoot, now });
  const fixture = createFixtureController({ store: core.store, delivery, registerProject, root: fixtureRoot, projectsRoot, now });
  // The qualified core already durably accepted the independent assessment.
  // B consumes that exact policy, never a second assessor or raw nomination.
  const acceptedConsent = ({ request, requestRevision, targetId, sourceSpan, clarificationSpan }) => {
    const policy = core.store.notifyPolicy(request, requestRevision);
    return policy?.enabled === true && policy.condition === "verified" && policy.targetId === targetId
      && isDeepStrictEqual(policy.sourceSpan, sourceSpan) && isDeepStrictEqual(policy.clarificationSpan, clarificationSpan);
  };
  const projection = createDeliveryProjection({ store: core.store, journal: delivery.journal, verifyConsent: verifyConsent ?? acceptedConsent, send: sendNotification, freshness: (id) => fixture.freshness(id), now });
  delivery.setBeforeReview(fixture.beforeReview);
  delivery.setOnChanged(() => hint());
  const launch = {
    agent_handoff: (body) => agents.handoff(body), agent_start_task: (body) => agents.chatStart(body),
    delegate: async (body) => delegate.startJobWithApproval({ prompt: body.prompt, parentSessionID: body.sessionID, parentDirectory: body.directory, model: body.model, subagent_type: body.subagent_type, tools: body.tools, maxDurationMinutes: body.maxDurationMinutes, trustMode: !!(await configGet())?.chatAutoAllow }),
    delegate_send: (body) => delegate.continueJob(body.id, { prompt: body.prompt, sessionID: body.sessionID }),
  };
  const classificationKey = (source) => `${source.sessionId}:${source.userMessageId}`;
  const classify = (source, proposals) => core.store.classify({ sessionId: source.sessionId, messageId: source.userMessageId,
    targetIds: adapter.listTargets({ sessionId: source.sessionId, projectSlug: core.store.enrollment(source.sessionId)?.project_slug }).map((t) => t.targetId), intents: proposals });
  async function applyClassification({ source, intents, proposals = [] }) {
    for (let i = 0; i < intents.length; i++) {
      const accepted = intents[i], proposed = proposals[i];
      if (!accepted.requestId || !["new", "revise", "follow_up"].includes(proposed?.kind)) continue;
      const e = core.store.enrollment(source.sessionId), request = { projectSlug: e.project_slug, requestId: accepted.requestId };
      if (accepted.requestRevision !== core.store.detail(request).request.requestRevision) continue;
      if (proposed.notify) {
        try {
          const policy = core.store.notifyPolicy(request, accepted.requestRevision);
          await projection.setNotifyPolicy({ request, requestRevision: accepted.requestRevision, targetId: proposed.notify.targetId,
            sourceSpan: policy?.sourceSpan ?? { userMessageId: source.userMessageId, ...proposed.notify.span },
            ...(policy?.clarificationSpan ? { clarificationSpan: policy.clarificationSpan } : {}) });
        } catch (e) {
          if (!(e instanceof RequestError) || e.code !== "invalid_input") throw e;
          delivery.journal.put("consent-refusal", accepted.requestId, { request, reason: "Completion consent wasn't independently confirmed" });
          continue;
        }
        await fixture.bind({ targetId: proposed.notify.targetId, request });
      }
    }
    delivery.journal.put("classification", classificationKey(source), { source, proposals, state: "completed" });
  }
  let running = null;
  async function reconnect() {
    if (running) return running;
    running = Promise.resolve().then(async () => {
      for (const record of delivery.journal.rows("classification").filter((r) => r.state === "pending").slice(0, 20)) {
        await applyClassification({ ...record, intents: classify(record.source, record.proposals) });
      }
      await fixture.reconcile?.();
      await delivery.reconcile({ launch });
      for (const target of delivery.journal.rows("target").slice(0, 20)) {
        const bound = delivery.journal.get("target-request", target.targetId);
        if (!bound) continue;
        await fixture.refresh?.(target.targetId);
        projection.project(bound.request);
      }
      await projection.notifications.flush();
      hint();
    }).finally(() => { running = null; });
    return running;
  }
  const wireRow = (row) => {
    if (!row.attempts.count && !delivery.journal.rows("target-request").some((t) => t.request.requestId === row.request.requestId)) return row;
    const saved = projection.read(row.request);
    if (!saved) return row;
    const { delivery: facts, notify } = saved;
    const { phase, consequence, targetId, revisionEvidenceId, reviewEvidenceId, buildEvidenceId, deploymentEvidenceId, verificationEvidenceId, checkPlanId, order, freshness } = facts;
    return { ...row, delivery: { phase, consequence, targetId, revisionEvidenceId, reviewEvidenceId, buildEvidenceId, deploymentEvidenceId, verificationEvidenceId, checkPlanId, order, freshness,
      currentAttemptIds: row.attempts.current.filter((a) => ["prepared", "launching", "started"].includes(a.status)).map((a) => a.attemptId),
      pendingOperationIds: row.attempts.current.filter((a) => ["prepared", "launching", "unknown"].includes(a.status)).map((a) => a.operationId) },
      notify: { eventId: notify?.eventId ?? null, state: notify?.state ?? "none" },
    };
  };
  const adapter = {
    supported: true,
    listTargets({ sessionId, projectSlug }) { const e = core.store.enrollment(sessionId); return delivery.journal.rows("target").filter((t) => t.projectSlug === e?.project_slug && t.projectSlug === projectSlug).map((t) => ({ targetId: t.targetId, name: "Seeded table fixture", environment: "test" })); },
    beforeClassification({ source, proposals }) {
      const key = classificationKey(source);
      if (!delivery.journal.get("classification", key)) delivery.journal.put("classification", key, { source, proposals, state: "pending" });
    },
    async onClassification(input) {
      await applyClassification(input);
      await reconnect();
    },
    observe: (body) => delivery.observe(body),
    reconnect,
    beforeRead(input) {
      const rows = input.request ? [core.store.readDetail(input.request).request] : core.store.readList(input).requests;
      const refs = rows.filter((r) => r.attempts.count || delivery.journal.rows("target-request").some((t) => t.request.requestId === r.request.requestId)).map((r) => r.request);
      for (const ref of refs) projection.project(ref);
    },
    enrich(read) { return read.requests ? { ...read, requests: read.requests.map(wireRow) } : read.request ? { ...read, request: wireRow(read.request) } : read; },
    async targetView(input, principal) {
      const artifacts = core.adapter("artifacts");
      if (typeof artifacts.targetView !== "function") throw new RequestError("unavailable", "Private test-target viewing is not available on this build", 503);
      return artifacts.targetView(input, { readTarget: async () => {
        await fixture.refresh(input.targetId);
        const facts = projection.project(input.request).delivery;
        if (!facts.verified || facts.targetId !== input.targetId || facts.requestRevision !== input.requestRevision) throw new RequestError("not_found", "The current test target could not be verified", 404);
        return fixture.readTarget(input);
      } }, principal);
    },
    async handle(req, res, url) {
      if (url.pathname !== "/api/requests/fixture/prepare") return false;
      let status = 200, body;
      try {
        if (req.method !== "POST" || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress)) throw new RequestError("permission", "Use the local fixture operator helper", 403);
        const chunks = []; for await (const chunk of req) { chunks.push(chunk); if (chunks.reduce((n, c) => n + c.length, 0) > 1024) throw new RequestError("invalid_input", "Invalid fixture preparation input"); }
        requireObject(JSON.parse(Buffer.concat(chunks).toString() || "{}"), []);
        body = await fixture.prepare();
      } catch (e) {
        // class-2: local operator helper, never rendered as user-facing API text.
        status = e instanceof RequestError ? e.status : 503;
        body = { v: 1, ok: false, code: e.code ?? "unavailable", error: e instanceof RequestError ? e.message : "The fixture could not be prepared", retryable: status >= 500 };
      }
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); return true;
    },
  };
  core.registerAdapters({ delivery: adapter });
  return { delivery, fixture, projection, adapter, reconnect, launch,
    dispatch: (tool, input) => delivery.dispatch({ tool, input, launch: launch[tool] }),
    close() { delivery.close(); },
  };
}
