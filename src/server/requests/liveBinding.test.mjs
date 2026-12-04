// Real agent_handoff -> real delegate start -> actual git worktrees -> request
// collectors. Only OpenCode/tmux are scripted; all stores/repos are disposable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "../agents.mjs";
import { createDelegateEngine, startJob, finishV2Job, resumeJob } from "../delegate.mjs";
import { fakeConfigWriter } from "../fixtures/agentConfigFake.mjs";
import { MODES } from "../../shared/autonomyShared.mjs";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentUntrackedLaunch } from "./delivery.mjs";
import { createFixtureController } from "./fixture.mjs";
import { git } from "./snapshots.mjs";
import { fixtureHtml } from "../../../scripts/request-pilot/fixture.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { registerRequestDelivery } from "./registration.mjs";
import { createRequestsRoute, buildRequestHandlers } from "./routes.mjs";
import { createServer } from "node:http";
import { createAuthEngine } from "../auth.mjs";
import { createDeviceRegistry } from "../devices.mjs";
import { registerRequestArtifacts } from "./artifactsIntegration.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { pushArtifact } from "../outbox.mjs";

for (const registered of [false, true]) test(registered ? "registered core HTTP/RPC request completes review/fix/re-review, approved activation, verifier, reconnect and one logical completion" : "agent handoff reserves jobs before git; C1 review/fix/C2 reads scoped IDs without a human supplying them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-live-"));
  const home = join(root, "home"), agentRoot = join(home, ".manta", "agents"), templates = join(root, "templates");
  await mkdir(templates, { recursive: true });
  for (const slug of ["dev", "manta", "architect"]) await cp(fileURLToPath(new URL(`../agentTemplates/${slug}`, import.meta.url)), join(templates, slug), { recursive: true });
  await mkdir(join(templates, "reviewer"));
  await writeFile(join(templates, "reviewer", "agent.md"), "---\nname: Reviewer\ndescription: Review exact trees.\nisolation: none\n---\nReview the input; never edit it.\n");
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  const messages = new Map(), sessions = new Map(); let jobs = [], seq = 0;
  let registration, artifacts, core, rpc, server, api, completionSends = 0;
  const token = "ab".repeat(16);
  const authEngine = createAuthEngine({ auth: { box_id: "cd".repeat(16), box_token: token }, devices: createDeviceRegistry({ load: () => null, save: async () => {} }), saveAuth: async () => {} });
  const readJsonBody = async (req) => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); };
  const respondJson = (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); };
  let releaseAttribution, markClassificationStarted, delivered;
  const classificationHold = new Promise((resolve) => { releaseAttribution = resolve; });
  const classificationStarted = new Promise((resolve) => { markClassificationStarted = resolve; });
  const notifyQuote = "tell me when it works on this fixture";
  const transport = {
    listMessages: async (id) => messages.get(id) ?? [],
    getMessage: async (sid, mid) => (messages.get(sid) ?? []).find((m) => m.info.id === mid),
    readMessageStrict: async (sid, mid) => { const message = (messages.get(sid) ?? []).find((m) => m.info.id === mid); return message ? { state: "found", message } : { state: "missing" }; },
    listMessagesSince: async (sid, { after }) => { const rows = (messages.get(sid) ?? []).filter((m) => m.info.time?.created > after.at || m.info.time?.created === after.at && m.info.id > after.id); return { messages: rows, records: rows.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: m.parts.filter((p) => p.type === "tool").map((p) => p.callID) })), hasMore: false, olderNotRead: false }; },
  };
  if (registered) {
    core = createRequestsEngine({ store, oc: transport, origins: { getRecord: (id) => id === "human" ? { sessionID: "lead", origin: "user" } : null }, resolveScope: async () => ({ tracked: true, projectSlug: target.projectSlug }), classifySession: async () => "led", now: () => 10,
      resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
      generate: async ({ instruction }) => {
        if (instruction.startsWith("Independently")) return JSON.stringify({ explicit: true, quote: notifyQuote });
        const packet = JSON.parse(instruction.split("PACKET=")[1]);
        if (packet.packet) {
          assert.equal(packet.intents[0].notify.targetId, packet.packet.targets[0].targetId);
          return JSON.stringify({ v: 1, decisions: [{ intentIndex: 0, confirmed: true, usesPriorPolicy: false, reason: "Synthetic independent source assessment" }] });
        }
        if (packet.source.userMessageId) { markClassificationStarted(); await classificationHold; }
        return JSON.stringify(packet.source.userMessageId ? { v: 1, intents: [{ kind: "new", span: { start: 0, end: packet.source.text.length, quote: packet.source.text }, requestId: null, title: "Sort seeded table", reason: "Scripted scoped attribution", resolvesIntakeId: null, notify: { condition: "verified", targetId: packet.targets[0].targetId, span: { start: packet.source.text.indexOf(notifyQuote), end: packet.source.text.indexOf(notifyQuote) + notifyQuote.length, quote: notifyQuote } } }] } : { v: 1, answers: [], unassignedReceiptIds: [] });
      },
    });
    registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots"), fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }), repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic-pilot" }), oc: transport,
      delegate: { loadRecordsStrict: async () => jobs }, agents: { handoff: (input) => agents.handoff(input) }, sendNotification: async () => { completionSends++; return { state: "accepted" }; } });
  }
  const delivery = registration?.delivery ?? createRequestDelivery({ store, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots"), listMessages: transport.listMessages, readJobs: async () => jobs, repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic-pilot" }) });
  let faultCrash = !registered;
  const fixture = registration?.fixture ?? createFixtureController({ store, delivery, projectsRoot: join(root, "projects"), root: join(root, "runner"), registerProject: async () => ({ slug: "pilot-1234567890" }), checkpoint: (stage) => { if (stage === "fault-committed" && faultCrash) { faultCrash = false; throw new Error("isolated crash after C1 commit before snapshot receipt"); } } });
  const target = await fixture.prepare();
  delivery.setBeforeReview(fixture.beforeReview);
  const deps = {
    home, requestDelivery: delivery,
    load: async () => structuredClone(jobs), save: async (next) => { jobs = structuredClone(next); },
    listProjects: async () => [{ tmuxSession: "pilot", windows: [{ index: 0, opencodeSessionId: "lead", paneCurrentPath: target.directory }] }],
    configGet: async () => ({ chatAutoAllow: true }), autonomyPolicy: async () => MODES.balanced,
    listModels: async () => [], chooseSubagentModel: async () => null,
    gitRun: async (args) => ({ stdout: await git(args[1], args.slice(2)) }),
    gitAddWorktree: async ({ cwd }) => {
      // This assertion is at the real side-effect boundary, not a store-only simulation.
      // A tracked launch reserves before any git effect; an untracked one has no reservation.
      if (!currentUntrackedLaunch()) {
        assert.equal(jobs.at(-1).launchState, "request-reserved");
        assert.ok(jobs.at(-1).requestTracking.operationId);
      }
      const path = join(root, `worktree-${++seq}`), branch = `task-${seq}`;
      await git(cwd, ["worktree", "add", "-b", branch, path]); return { path, branch };
    },
    gitRemoveWorktree: async () => ({ removed: false, reason: "kept for isolated evidence proof" }),
    createChildSession: async (input) => { const s = { ...input, directory: jobs.find((j) => j.childSessionID === input.id).executionDirectory }; sessions.set(input.id, s); return s; },
    moveSession: async (id, directory) => { sessions.get(id).directory = directory; },
    readSession: async (id) => sessions.has(id) ? { state: "found", session: sessions.get(id) } : { state: "missing" },
    listActiveIds: async () => [], listChildSessions: async () => [], listInbox: async () => [],
    sendChildPrompt: async (input) => { messages.set(input.sessionId, []); },
    newWindow: async () => ({ windowIndex: ++seq }), stampOwner: async () => {},
    listMessages: async (id) => messages.get(id) ?? [], clearProgress: async () => {},
    postSynthetic: async () => {}, killWindow: async () => {},
    getWindowOption: async () => "job",
  };
  const delegate = createDelegateEngine(deps);
  const cfg = { cfg: { agent: {} }, edits: [], reloads: 0 };
  sessions.set("lead", { id: "lead", directory: target.directory });
  const agents = createAgentsEngine({ root: agentRoot, templatesDir: templates, home,
    editConfig: fakeConfigWriter(cfg), reload: async () => ({ ok: true }), retryDelayMs: 0,
    oc: { listMessages: deps.listMessages, readSession: deps.readSession, listQuestions: async () => [] },
    delegate, requestDelivery: delivery, tmux: { listProjects: deps.listProjects },
    registry: { identify: async () => ({ slug: target.projectSlug }), lookup: async () => ({ slug: target.projectSlug }), get: async () => ({ slug: target.projectSlug, displayName: "Pilot", paths: [target.directory] }), list: async () => [{ slug: target.projectSlug, displayName: "Pilot", paths: [target.directory] }] },
    configGet: deps.configGet, autonomyPolicy: deps.autonomyPolicy,
    jobSessionState: async () => "none", isGitRepo: async () => true,
    log: { warn: () => {} },
  });
  await agents.init();
  if (registered) {
    rpc = buildRequestHandlers(core);
    artifacts = registerRequestArtifacts({ service: core, oc: transport, authEngine, getBaseUrl: () => `http://127.0.0.1:${server.address().port}`, getProject: async (slug) => ({ slug }), store: createDeliverables({ root: join(root, "artifacts") }), readJsonBody, respondJson,
      pushFile: (path, sid, opts) => pushArtifact(path, sid, { ...opts, root: join(root, "outbox") }) });
    assert.equal(core.adapter("delivery"), registration.adapter, "artifact registration cannot replace B");
    const route = createRequestsRoute({ service: core, readJsonBody, respondJson });
    server = createServer(async (req, res) => {
      const url = new URL(req.url, "http://local");
      try {
        if (await artifacts.beforeAuth(req, res, url)) return;
        const gate = authEngine.authorize({ method: req.method, path: url.pathname, authorization: req.headers.authorization });
        if (!gate.ok) { respondJson(res, gate.status, { error: gate.error }); return; }
        if (await route(req, res, url)) return;
        if (await artifacts.tools(req, res, url)) return;
        let body = ""; for await (const chunk of req) body += chunk;
        const result = url.pathname === "/api/agents/handoff" ? await agents.handoff(JSON.parse(body)) : await rpc[decodeURIComponent(url.pathname.slice(5))](JSON.parse(body));
        res.writeHead(200).end(JSON.stringify(result));
      } catch (e) { res.writeHead(e.status ?? 500).end(JSON.stringify({ error: e.message })); }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    api = async (path, body = undefined) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }); const result = await res.json(); assert.equal(res.status, 200, JSON.stringify(result)); return result; };
    await core.track("lead");
  } else store.enroll({ sessionId: "lead", projectSlug: target.projectSlug, enabled: true });
  t.after(async () => { if (registered && delivery.journal.get("server", target.targetId)) await fixture.stop(target.targetId); if (server) await new Promise((resolve) => server.close(resolve)); core?.stop(); artifacts?.dispose(); delivery.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const quote = registered ? `Build and review seeded table on ${target.targetId}; ${notifyQuote}` : "Build and review seeded table";
  if (registered) {
    await core.beforePrompt({ sessionId: "lead", messageId: "human", text: quote, origin: "user", mayRecord: true });
    await core.afterPrompt({ sessionId: "lead", messageId: "human", text: quote, origin: "user", mayRecord: true, outcome: "accepted" });
    await core.idle();
  } else { store.reserveHuman({ sessionId: "lead", messageId: "human", text: quote, createdAt: 10 }); store.delivered({ sessionId: "lead", messageId: "human", origin: "user" }); }
  const source = { userMessageId: "human", start: 0, end: quote.length, quote };
  function call(tool, sessionID, args) {
    const body = { ...args, sessionID, messageID: `message-${++seq}`, callID: `call-${seq}` };
    messages.set(sessionID, [...(messages.get(sessionID) ?? []), { info: { id: body.messageID, role: "assistant", agent: "build", time: { created: 11 } }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input: args, time: { start: 11 } } }] }]);
    return body;
  }
  const first = call("agent_handoff", "lead", { agent: "dev", title: "Sort seeded table", brief: "Implement both directions", stage: "develop", source });
  if (registered) {
    messages.set("lead", [{ info: { id: "human", role: "user", time: { created: 10 } }, parts: [{ type: "text", id: "human:text", text: quote }] }, ...messages.get("lead")]);
    delivered = core.observeRaw({ type: "session.inbox.delivered", data: { sessionID: "lead", inboxID: "human" } });
    await classificationStarted;
  }
  const handoff = (input) => registered ? api("/api/agents/handoff", input) : agents.handoff(input);
  const context = (input) => registered ? api(`/api/requests/context?${new URLSearchParams(input)}`) : delivery.context(input);
  const observe = (input) => registered ? api("/api/requests/observe", input) : delivery.observe(input);
  // The classification is still running: the handoff never waits for it. It starts at once on an implicit request made from
  // the human message, which the classification then adopts.
  const launched = await handoff(first);
  assert.equal(launched.ok, true, JSON.stringify(launched));
  assert.equal(jobs.length, 1);
  if (registered) {
    releaseAttribution();
    await delivered;
    await core.idle();
  } else store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: quote.length, quote }, title: "Sort seeded table" }] });
  const ctx1 = await context(call("request_context", "lead", {}));
  assert.equal(ctx1.requests.length, 1, "the classification adopted the implicit request");
  const request = ctx1.requests[0].request;
  assert.equal(jobs[0].requestTracking.request.requestId, request.requestId);
  await fixture.bind({ targetId: target.targetId, request });
  await delivery.reconcile({ launch: { agent_handoff: agents.handoff } });
  assert.equal(jobs.length, 1);
  let dev = jobs[0];
  assert.ok(dev.permission.some((r) => r.permission === "request_context" && r.action === "allow"));
  assert.ok(dev.permission.some((r) => r.permission === "bash" && r.pattern === "*request-pilot.mjs*" && r.action === "deny"));
  const firstAttempt = dev.requestTracking.attemptId, firstChild = dev.childSessionID;
  jobs[0].pauseRequested = true;
  await finishV2Job(jobs[0], "done", null, deps, { interrupted: true });
  assert.equal(jobs[0].status, "paused");
  assert.equal((await resumeJob(dev.id, deps)).ok, true);
  dev = jobs[0];
  assert.notEqual(dev.requestTracking.attemptId, firstAttempt);
  assert.notEqual(dev.childSessionID, firstChild);
  assert.equal(store.context({ sessionId: firstChild }).attempt.status, "paused");
  await writeFile(join(dev.executionDirectory, "index.html"), fixtureHtml());
  await git(dev.executionDirectory, ["add", "."]);
  await git(dev.executionDirectory, ["-c", "user.name=Dev test", "-c", "user.email=dev@test.invalid", "commit", "-qm", "Sort both ways"]);
  if (registered) {
    const path = join(dev.executionDirectory, "index.html");
    const invocation = call("send_file", dev.childSessionID, { path });
    messages.get(dev.childSessionID).at(-1).info.sessionID = dev.childSessionID;
    await api("/api/outbox/push", { filePath: path, sessionID: dev.childSessionID, messageID: invocation.messageID, callID: invocation.callID });
    const receipt = artifacts.store.forProducer({ sessionId: dev.childSessionID, messageId: invocation.messageID, callId: invocation.callID });
    assert.equal(receipt.producer.attemptId, dev.requestTracking.attemptId);
    const resolved = await api(`/api/requests/${request.requestId}/artifacts/${receipt.id}/resolve`, { projectSlug: request.projectSlug, requestRevision: 1, historical: true });
    const bytes = await fetch(`http://127.0.0.1:${server.address().port}${resolved.contentPath}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(bytes.status, 200);
    assert.equal(await bytes.text(), fixtureHtml(), "registered child receipt preserves exact committed bytes");
  }
  await finishV2Job(dev, "done", null, deps);
  const countAfterTerminal = jobs.length;
  const duplicate = call("agent_handoff", "lead", { agent: "dev", title: "Sort seeded table", brief: "Implement both directions", stage: "develop", source });
  // A fresh call for finished work without a new round is never refused for tracking: it starts, untracked.
  const again = await handoff(duplicate);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(jobs.length, countAfterTerminal + 1);
  const untracked = jobs.find((j) => j.id === again.jobId);
  assert.equal(untracked.requestTracking, undefined);
  assert.match(untracked.requestUntracked.reason, /finished/);
  const ctx2 = await context(call("request_context", "lead", {}));
  const original = ctx2.eligible.revisions[0];
  const reviewInput = { agent: "reviewer", title: "Review C1", brief: "Review exact input", stage: "review", source, inputEvidenceIds: [original.id] };
  let reviewResult = await handoff(call("agent_handoff", "lead", reviewInput));
  if (!registered) {
    // The fault barrier crashed before the tracked reviewer launch: the review still starts, untracked.
    assert.equal(reviewResult.ok, true, JSON.stringify(reviewResult));
    assert.equal(reviewResult.tracking.state, "untracked");
    assert.equal(jobs.find((j) => j.id === reviewResult.jobId).requestTracking, undefined);
    const faultOperationId = delivery.journal.get("fault-reservation", request.requestId).operationId;
    reviewResult = await handoff(call("agent_handoff", "lead", reviewInput));
    assert.equal(delivery.journal.get("fault", request.requestId).operationId, faultOperationId, "recovery finishes the original C1 snapshot, not another injection");
  }
  assert.equal(reviewResult.ok, true, JSON.stringify({ result: reviewResult, dispatch: delivery.journal.rows("dispatch").at(-1) }));
  const reviewer = jobs.find((j) => j.id === reviewResult.jobId);
  const rc = await context(call("request_context", reviewer.childSessionID, {}));
  const c1 = rc.eligible.revisions.find((r) => reviewer.requestTracking.inputEvidenceIds.includes(r.id));
  assert.notEqual(c1.payload.treeSha, original.payload.treeSha);
  assert.equal(await git(reviewer.executionDirectory, ["rev-parse", "HEAD^{tree}"]), c1.payload.treeSha);
  await observe(call("request_observe", reviewer.childSessionID, { attemptId: rc.attempt.attemptId, kind: "review", evidence: { revisionEvidenceId: c1.id, verdict: "changes-required", findingTexts: ["Descending order is ascending"], resolvedFindingEvidenceIds: [] } }));
  await finishV2Job(reviewer, "done", null, deps);
  for (let n = 0; n < 21; n++) store.recordEvidence({ request, requestRevision: 1, sourceKey: `displacement-${n}`, kind: "milestone", summary: "Unrelated newer observation", payload: { index: n }, observedAt: 10 });
  store.close(); // reopen the durable evidence store, not a retained in-memory page
  // A resumed lead obtains all fix inputs through the real request_context tool boundary.
  const resumed = await context(call("request_context", "lead", {}));
  assert.ok(resumed.nextCursor);
  assert.equal(resumed.eligible.findings.length, 0, "21 newer entries displace C1 from the initial page");
  const older = await context(call("request_context", "lead", { cursor: resumed.nextCursor }));
  assert.equal(older.projectionRevision, resumed.projectionRevision);
  const finding = older.eligible.findings[0];
  const review = older.eligible.evidence.find((e) => e.kind === "review");
  assert.ok(finding && review, "the continuation page must return the displaced C1 finding and its review");
  const fix = await handoff(call("agent_handoff", "lead", { agent: "dev", title: "Fix descending", brief: "Fix the scoped review finding and commit", continueJob: dev.id, source, stage: "develop", inputEvidenceIds: [c1.id, review.id, finding.id] }));
  assert.equal(fix.ok, true, JSON.stringify({ result: fix, dispatch: delivery.journal.rows("dispatch").at(-1), jobs: jobs.map((j) => ({ id: j.id, status: j.status, completionDelivery: j.completionDelivery })) }));
  dev = jobs.find((j) => j.id === fix.jobId);
  assert.equal(await git(dev.executionDirectory, ["rev-parse", "HEAD^{tree}"]), c1.payload.treeSha, "fix really starts from C1, not the original Dev checkout");
  await writeFile(join(dev.executionDirectory, "index.html"), fixtureHtml());
  await git(dev.executionDirectory, ["add", "."]);
  await git(dev.executionDirectory, ["-c", "user.name=Dev test", "-c", "user.email=dev@test.invalid", "commit", "-qm", "Fix descending"]);
  await finishV2Job(dev, "done", null, deps);
  const c2ctx = await context(call("request_context", "lead", {}));
  const c2 = c2ctx.eligible.revisions[0];
  const rereview = await handoff(call("agent_handoff", "lead", { agent: "reviewer", title: "Review C2", brief: "Review fixed revision and resolve C1 finding", source, stage: "review", inputEvidenceIds: [c2.id, review.id, finding.id] }));
  assert.equal(rereview.ok, true, JSON.stringify(rereview));
  const finalReviewer = jobs.find((j) => j.id === rereview.jobId);
  for (let n = 0; n < 21; n++) store.recordEvidence({ request, requestRevision: 1, attemptId: finalReviewer.requestTracking.attemptId, sourceKey: `review-displacement-${n}`, kind: "milestone", summary: "New review observation", payload: { index: n }, observedAt: 10 });
  assert.equal(store.context({ sessionId: finalReviewer.childSessionID }).eligible.revisions.length, 0);
  await assert.doesNotReject(observe(call("request_observe", finalReviewer.childSessionID, { attemptId: finalReviewer.requestTracking.attemptId, kind: "review", evidence: { revisionEvidenceId: c2.id, verdict: "approved", findingTexts: [], resolvedFindingEvidenceIds: [finding.id] } })));
  await assert.doesNotReject(finishV2Job(finalReviewer, "done", null, deps));
  const final = await context(call("request_context", "lead", {}));
  assert.equal(final.requests.length, 1);
  let finalEvidence = final;
  while (!finalEvidence.eligible.findings.length && finalEvidence.nextCursor) finalEvidence = await context(call("request_context", "lead", { cursor: finalEvidence.nextCursor }));
  assert.equal(finalEvidence.eligible.findings[0].status, "resolved");
  assert.equal(final.requests[0].request.requestId, request.requestId);
  assert.equal(final.requests[0].requestRevision, 1);
  if (registered) {
    const built = await fixture.build({ targetId: target.targetId, request, revisionEvidenceId: c2.id });
    await fixture.run({ targetId: target.targetId, terminal: { isTTY: true, question: async () => built.buildId } });
    await core.reconnect();
    const read = await api("/rpc/requests:detail", { request });
    assert.equal(read.request.delivery.phase, "verified");
    assert.equal(read.request.notify.state, "accepted");
    const id = read.request.notify.eventId;
    await core.reconnect();
    assert.equal((await api("/rpc/requests:detail", { request })).request.notify.eventId, id);
    assert.equal(completionSends, 1);
  }
  jobs = []; // isolated retention fault: durable request/evidence survives jobs
  delivery.repoint("lead", "resumed-lead");
  const afterPrune = await delivery.context(call("request_context", "resumed-lead", {}));
  assert.equal(afterPrune.requests[0].request.requestId, request.requestId);
  let retained = afterPrune;
  while (!retained.eligible.findings.length && retained.nextCursor) retained = await delivery.context(call("request_context", "resumed-lead", { cursor: retained.nextCursor }));
  assert.equal(retained.eligible.findings[0].status, "resolved");
  if (registered) {
    await core.idle(); core.stop(); delivery.close(); store.close();
    const restartedStore = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
    const restartedCore = createRequestsEngine({ store: restartedStore, oc: transport, classifySession: async () => "led", origins: { getRecord: () => null }, resolveScope: async () => ({ tracked: true, projectSlug: target.projectSlug }), now: () => 10, resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }), generate: async () => { throw new Error("a restart must not regenerate accepted attribution"); } });
    const restarted = registerRequestDelivery({ core: restartedCore, path: join(root, "state.sqlite"), fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), snapshotRoot: join(root, "snapshots"), oc: transport, delegate: { loadRecordsStrict: async () => jobs }, sendNotification: async () => { completionSends++; return { state: "accepted" }; } });
    t.after(() => { restarted.close(); restartedCore.stop(); restartedStore.close(); });
    assert.equal(restartedCore.detail({ request }).request.delivery.freshness, "reconciling");
    assert.notEqual(restartedCore.detail({ request }).request.delivery.phase, "verified");
    await restartedCore.reconnect();
    const read = restartedCore.detail({ request });
    assert.equal(read.request.delivery.phase, "verified", "boot reconciles the actual target/output journals despite pruned jobs");
    assert.equal(read.request.notify.state, "accepted");
    assert.equal(completionSends, 1);
  }
  // Outside the adapter, arbitrary new request fields cannot silently launch.
  assert.equal((await startJob({ parentSessionID: "lead", parentDirectory: target.directory, prompt: "bad", source }, deps)).code, "unavailable");
});
