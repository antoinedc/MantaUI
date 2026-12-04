// B's evidence-backed read extension; integration merges it into RequestRow.
import { PLAN, validateVerification } from "../../../scripts/request-pilot/fixture.mjs";
import { createRequestNotifications } from "./notifications.mjs";
import { canonical } from "./delivery.mjs";
import { refuse } from "./errors.mjs";

const keyOf = (request) => canonical(request);
export function createDeliveryProjection({ store, journal, verifyConsent, send, lookup, freshness, now = Date.now }) {
  function rows(request) {
    const out = []; let cursor = null;
    do { const page = store.evidence({ request, cursor, limit: 50 }); out.push(...page.items.map((e) => e.item)); cursor = page.nextCursor; } while (cursor);
    return out;
  }
  function derive(request) {
    const r = store.detail(request).request;
    const enabled = store.context({ sessionId: r.source.sessionId }).enabled;
    const evidence = rows(request).filter((e) => e.requestRevision === r.requestRevision);
    const revision = evidence.filter((e) => e.kind === "revision").at(-1);
    const review = evidence.filter((e) => e.kind === "review" && e.payload.revisionEvidenceId === revision?.id).at(-1);
    const ready = revision?.payload.dirty === false && review?.payload.verdict === "approved" && !evidence.some((e) => e.kind === "finding" && e.status === "open");
    const build = ready ? evidence.filter((e) => e.kind === "build" && e.payload.revisionEvidenceId === revision.id && e.payload.reviewEvidenceId === review.id && e.payload.inputTreeSha === revision.payload.treeSha).at(-1) : null;
    const deployment = build && evidence.filter((e) => e.kind === "deployment" && e.payload.environment === "test" && e.payload.exitCode === 0 && e.payload.buildEvidenceId === build.id && e.payload.deployed?.artifactSha256 === build.payload.artifactSha256 && e.payload.deployed?.buildId === build.payload.buildId && e.payload.deployed?.treeSha === revision.payload.treeSha).at(-1);
    const latestVerification = deployment && evidence.filter((e) => e.kind === "verification" && e.payload.deploymentEvidenceId === deployment.id).at(-1);
    const observedFreshness = deployment && freshness ? freshness(deployment.payload.targetId) : null;
    const verification = deployment && [latestVerification].filter((e) => {
      if (!e) return false;
      if (freshness && (observedFreshness?.state !== "current" || observedFreshness.verificationEvidenceId !== e.id)) return false;
      if (e.kind !== "verification" || e.payload.deploymentEvidenceId !== deployment.id) return false;
      const p = e.payload, provenance = journal.get("verifier", p.runId);
      const plan = evidence.find((ev) => ev.kind === "check-plan" && ev.id === p.checkPlanId);
      if (provenance?.state !== "completed" || provenance.evidenceId !== e.id || plan?.payload.hash !== PLAN.hash || plan.payload.targetId !== p.targetId || p.targetId !== deployment.payload.targetId || p.buildId !== build.payload.buildId || p.artifactSha256 !== build.payload.artifactSha256 || p.targetGeneration !== deployment.payload.deployed.targetGeneration) return false;
      try { validateVerification(p); } catch { return false; }
      return p.observations.every((o) => journal.get("output", o.outputReceiptId)?.runId === p.runId && canonical(o.beforeManifest) === canonical(deployment.payload.deployed) && canonical(o.afterManifest) === canonical(deployment.payload.deployed));
    }).at(-1);
    const blocked = evidence.filter((e) => e.kind === "terminal").at(-1)?.payload.endedBlocked;
    const uncertainActivation = build && journal.rows("activation").find((a) => a.buildId === build.payload.buildId && ["sending", "unknown"].includes(a.state));
    const uncertainLaunch = journal.hasUnknownLaunch?.(request, r.requestRevision) ?? false;
    const phase = uncertainLaunch || uncertainActivation ? "unknown" : verification ? "verified" : latestVerification ? "unknown" : deployment ? "deployed-unverified" : ready ? "ready" : review?.payload.verdict === "changes-required" ? "fixing" : blocked ? "blocked" : revision ? "reviewing" : "working";
    return { request, requestRevision: r.requestRevision, enabled, verified: !!verification && !uncertainActivation && !uncertainLaunch,
      notifyPolicy: journal.get("notify-policy", keyOf(request)) ?? { enabled: false },
      phase, consequence: uncertainLaunch ? "Couldn't confirm this started; no second job or prompt was started" : uncertainActivation ? "The fixture activation couldn't be confirmed; no second activation was started" : verification ? "Working on test target" : latestVerification ? "Fixture checks failed or couldn't be confirmed" : deployment ? "Deployed to test target · not yet verified" : blocked ? "Continue in chat; the task is blocked" : "Delivery is not yet verified",
      targetId: deployment?.payload.targetId ?? null, revisionEvidenceId: revision?.id ?? null, reviewEvidenceId: review?.id ?? null,
      buildEvidenceId: build?.id ?? null, deploymentEvidenceId: deployment?.id ?? null, verificationEvidenceId: verification?.id ?? null,
      checkPlanId: verification?.payload.checkPlanId ?? null, checkedAt: verification?.payload.checkedAt ?? null, freshness: observedFreshness?.state === "current" ? "current" : observedFreshness?.state ?? (freshness && deployment ? "reconciling" : "current") };
  }
  const notifications = createRequestNotifications({ journal, current: derive, send, lookup, now });
  return {
    notifications,
    read(request) { const delivery = journal.get("projection", keyOf(request)); return delivery ? { delivery, notify: notifications.read(delivery) } : null; },
    async setNotifyPolicy({ request, requestRevision, targetId, sourceSpan, clarificationSpan }) {
      const r = store.detail(request).request;
      const ctx = store.context({ sessionId: r.source.sessionId });
      const source = ctx.delivered.find((d) => d.userMessageId === sourceSpan?.userMessageId);
      if (requestRevision !== r.requestRevision || !source || source.text.slice(sourceSpan.start, sourceSpan.end) !== sourceSpan.quote || typeof verifyConsent !== "function" || await verifyConsent({ request, requestRevision, objective: r.objective, requestSource: r.source.span, targetId, sourceSpan, clarificationSpan, source: { ...source, sessionId: r.source.sessionId } }) !== true) refuse("invalid_input", "Positive scoped completion consent could not be verified");
      journal.put("notify-policy", keyOf(request), { enabled: true, sourceVerified: true, requestRevision, targetId, sourceSpan, ...(clarificationSpan ? { clarificationSpan } : {}), condition: "verified" });
    },
    project(request) {
      const facts = derive(request), key = keyOf(request);
      return journal.transaction(() => {
        const old = journal.get("projection", key);
        const delivery = { ...facts, order: old?.order ?? 0 };
        if (!old || canonical({ ...old, order: 0 }) !== canonical({ ...delivery, order: 0 })) delivery.order++;
        journal.put("projection", key, delivery);
        const notify = facts.verified ? notifications.commit(facts, { inTransaction: true }) : null;
        if (!facts.enabled) notifications.suppress(request);
        return { delivery, notify };
      });
    },
  };
}
