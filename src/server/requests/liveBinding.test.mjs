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
import { createRequestDelivery } from "./delivery.mjs";
import { createFixtureController } from "./fixture.mjs";
import { git } from "./snapshots.mjs";
import { fixtureHtml } from "../../../scripts/request-pilot/fixture.mjs";

test("agent handoff reserves jobs before git; C1 review/fix/C2 reads scoped IDs without a human supplying them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-live-"));
  const home = join(root, "home"), agentRoot = join(home, ".manta", "agents"), templates = join(root, "templates");
  await mkdir(templates, { recursive: true });
  for (const slug of ["dev", "manta", "architect"]) await cp(fileURLToPath(new URL(`../agentTemplates/${slug}`, import.meta.url)), join(templates, slug), { recursive: true });
  await mkdir(join(templates, "reviewer"));
  await writeFile(join(templates, "reviewer", "agent.md"), "---\nname: Reviewer\ndescription: Review exact trees.\nisolation: none\n---\nReview the input; never edit it.\n");
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  const messages = new Map(), sessions = new Map(); let jobs = [], seq = 0;
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots"), listMessages: async (id) => messages.get(id) ?? [], readJobs: async () => jobs, repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic-pilot" }) });
  const fixture = createFixtureController({ store, delivery, projectsRoot: join(root, "projects"), root: join(root, "runner"), registerProject: async () => ({ slug: "pilot-1234567890" }) });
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
      assert.equal(jobs.at(-1).launchState, "request-reserved");
      assert.ok(jobs.at(-1).requestTracking.operationId);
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
    postSynthetic: async () => {}, isCtoSession: async () => false, killWindow: async () => {},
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
    isCtoSessionStrict: async () => false, jobSessionState: async () => "none", isGitRepo: async () => true,
    log: { warn: () => {} },
  });
  await agents.init();
  t.after(async () => { delivery.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  store.enroll({ sessionId: "lead", projectSlug: target.projectSlug, enabled: true });
  const quote = "Build and review seeded table";
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: quote, createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const source = { userMessageId: "human", start: 0, end: quote.length, quote };
  function call(tool, sessionID, args) {
    const body = { ...args, sessionID, messageID: `message-${++seq}`, callID: `call-${seq}` };
    messages.set(sessionID, [...(messages.get(sessionID) ?? []), { info: { id: body.messageID, role: "assistant", agent: "build" }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input: args, time: { start: 11 } } }] }]);
    return body;
  }
  const first = call("agent_handoff", "lead", { agent: "dev", title: "Sort seeded table", brief: "Implement both directions", stage: "develop", source });
  assert.equal((await agents.handoff(first)).status, "pending_binding");
  assert.equal(jobs.length, 0);
  store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: quote.length, quote }, title: "Sort seeded table" }] });
  const ctx1 = await delivery.context(call("request_context", "lead", {}));
  const request = ctx1.requests[0].request;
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
  await finishV2Job(dev, "done", null, deps);
  const ctx2 = await delivery.context(call("request_context", "lead", {}));
  const original = ctx2.eligible.revisions[0];
  const reviewResult = await agents.handoff(call("agent_handoff", "lead", { agent: "reviewer", title: "Review C1", brief: "Review exact input", stage: "review", source, inputEvidenceIds: [original.id] }));
  assert.equal(reviewResult.ok, true, JSON.stringify({ result: reviewResult, dispatch: delivery.journal.rows("dispatch").at(-1) }));
  const reviewer = jobs.find((j) => j.id === reviewResult.jobId);
  const rc = await delivery.context(call("request_context", reviewer.childSessionID, {}));
  const c1 = rc.eligible.revisions.find((r) => reviewer.requestTracking.inputEvidenceIds.includes(r.id));
  assert.notEqual(c1.payload.treeSha, original.payload.treeSha);
  assert.equal(await git(reviewer.executionDirectory, ["rev-parse", "HEAD^{tree}"]), c1.payload.treeSha);
  await delivery.observe(call("request_observe", reviewer.childSessionID, { attemptId: rc.attempt.attemptId, kind: "review", evidence: { revisionEvidenceId: c1.id, verdict: "changes-required", findingTexts: ["Descending order is ascending"], resolvedFindingEvidenceIds: [] } }));
  await finishV2Job(reviewer, "done", null, deps);
  // A resumed lead obtains all fix inputs through the real request_context tool boundary.
  const resumed = await delivery.context(call("request_context", "lead", {}));
  const finding = resumed.eligible.findings[0];
  const review = resumed.eligible.evidence.find((e) => e.kind === "review");
  const fix = await agents.handoff(call("agent_handoff", "lead", { agent: "dev", title: "Fix descending", brief: "Fix the scoped review finding and commit", continueJob: dev.id, source, stage: "develop", inputEvidenceIds: [c1.id, review.id, finding.id] }));
  assert.equal(fix.ok, true, JSON.stringify({ result: fix, dispatch: delivery.journal.rows("dispatch").at(-1), jobs: jobs.map((j) => ({ id: j.id, status: j.status, completionDelivery: j.completionDelivery })) }));
  dev = jobs.find((j) => j.id === fix.jobId);
  assert.equal(await git(dev.executionDirectory, ["rev-parse", "HEAD^{tree}"]), c1.payload.treeSha, "fix really starts from C1, not the original Dev checkout");
  await writeFile(join(dev.executionDirectory, "index.html"), fixtureHtml());
  await git(dev.executionDirectory, ["add", "."]);
  await git(dev.executionDirectory, ["-c", "user.name=Dev test", "-c", "user.email=dev@test.invalid", "commit", "-qm", "Fix descending"]);
  await finishV2Job(dev, "done", null, deps);
  const c2ctx = await delivery.context(call("request_context", "lead", {}));
  const c2 = c2ctx.eligible.revisions[0];
  const rereview = await agents.handoff(call("agent_handoff", "lead", { agent: "reviewer", title: "Review C2", brief: "Review fixed revision and resolve C1 finding", source, stage: "review", inputEvidenceIds: [c2.id, review.id, finding.id] }));
  assert.equal(rereview.ok, true, JSON.stringify(rereview));
  const finalReviewer = jobs.find((j) => j.id === rereview.jobId);
  await delivery.observe(call("request_observe", finalReviewer.childSessionID, { attemptId: finalReviewer.requestTracking.attemptId, kind: "review", evidence: { revisionEvidenceId: c2.id, verdict: "approved", findingTexts: [], resolvedFindingEvidenceIds: [finding.id] } }));
  await finishV2Job(finalReviewer, "done", null, deps);
  const final = await delivery.context(call("request_context", "lead", {}));
  assert.equal(final.requests.length, 1);
  assert.equal(final.eligible.findings[0].status, "resolved");
  assert.equal(final.requests[0].request.requestId, request.requestId);
  assert.equal(final.requests[0].requestRevision, 1);
  jobs = []; // isolated retention fault: durable request/evidence survives jobs
  delivery.repoint("lead", "resumed-lead");
  const afterPrune = await delivery.context(call("request_context", "resumed-lead", {}));
  assert.equal(afterPrune.requests[0].request.requestId, request.requestId);
  assert.equal(afterPrune.eligible.findings[0].status, "resolved");
  // Outside the adapter, arbitrary new request fields cannot silently launch.
  assert.equal((await startJob({ parentSessionID: "lead", parentDirectory: target.directory, prompt: "bad", source }, deps)).code, "unavailable");
});
