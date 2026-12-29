// Script B: ONE request carried across several of the user's own agents and rounds. Real agent_handoff -> real delegate start -> actual
// git worktrees -> request collectors; only OpenCode/tmux are scripted and every store/repo is disposable. Nothing here knows what the
// agents are called or what order they work in: tracking only records what happened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "../agents.mjs";
import { createDelegateEngine, finishV2Job } from "../delegate.mjs";
import { fakeConfigWriter } from "../fixtures/agentConfigFake.mjs";
import { MODES } from "../../shared/autonomyShared.mjs";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentUntrackedLaunch } from "./delivery.mjs";
import { git } from "./snapshots.mjs";
import { createRequestsRoute } from "./routes.mjs";
import { createServer } from "node:http";

const SLUG = "pilot-1234567890";
const author = ["-c", "user.name=Test", "-c", "user.email=test@test.invalid"];

// Runs the same story with the given agent names; returns what tracking recorded, so stories can be compared.
async function story(t, { builder, checker }) {
  const root = await mkdtemp(join(tmpdir(), "request-live-"));
  const home = join(root, "home"), agentRoot = join(home, ".manta", "agents"), templates = join(root, "templates");
  await mkdir(templates, { recursive: true });
  for (const slug of ["dev", "manta", "architect"]) await cp(fileURLToPath(new URL(`../agentTemplates/${slug}`, import.meta.url)), join(templates, slug), { recursive: true });
  for (const [slug, isolation] of [[builder, "worktree"], [checker, "none"]]) {
    await mkdir(join(templates, slug), { recursive: true });
    await writeFile(join(templates, slug, "agent.md"), `---\nname: ${slug}\ndescription: Does the part of the work it is given.\nisolation: ${isolation}\nmodel: anthropic/claude-haiku-4-5\n---\nDo what you are asked.\n`);
  }
  const project = join(root, "project");
  await git(root, ["init", "-q", "-b", "main", project]);
  await writeFile(join(project, "table.txt"), "unsorted\n");
  await git(project, ["add", "."]); await git(project, [...author, "commit", "-qm", "start"]);
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  const messages = new Map(), sessions = new Map(); let jobs = [], seq = 0;
  const transport = {
    listMessages: async (id) => messages.get(id) ?? [],
    readMessageStrict: async (sid, mid) => { const message = (messages.get(sid) ?? []).find((m) => m.info.id === mid); return message ? { state: "found", message } : { state: "missing" }; },
  };
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots"), listMessages: transport.listMessages, readJobs: async () => jobs, isLed: async (sid) => sid === "lead",
    repositoryOf: async () => ({ slug: SLUG, canonicalId: "path:synthetic-project" }) });
  const deps = {
    home, requestDelivery: delivery,
    load: async () => structuredClone(jobs), save: async (next) => { jobs = structuredClone(next); },
    listProjects: async () => [{ tmuxSession: "pilot", windows: [{ index: 0, opencodeSessionId: "lead", paneCurrentPath: project }] }],
    configGet: async () => ({ chatAutoAllow: true }), autonomyPolicy: async () => MODES.balanced,
    listModels: async () => [], chooseSubagentModel: async () => null,
    gitRun: async (args) => ({ stdout: await git(args[1], args.slice(2)) }),
    gitAddWorktree: async ({ cwd }) => {
      // At the real side-effect boundary: a tracked launch reserved its job before any git effect.
      if (!currentUntrackedLaunch()) assert.equal(jobs.at(-1).launchState, "request-reserved");
      const path = join(root, `worktree-${++seq}`), branch = `task-${seq}`;
      await git(cwd, ["worktree", "add", "-b", branch, path]); return { path, branch };
    },
    gitRemoveWorktree: async () => ({ removed: false, reason: "kept for the test" }),
    createChildSession: async (input) => { const s = { ...input, directory: jobs.find((j) => j.childSessionID === input.id).executionDirectory }; sessions.set(input.id, s); return s; },
    moveSession: async (id, directory) => { sessions.get(id).directory = directory; },
    readSession: async (id) => sessions.has(id) ? { state: "found", session: sessions.get(id) } : { state: "missing" },
    listActiveIds: async () => [], listChildSessions: async () => [], listInbox: async () => [],
    sendChildPrompt: async (input) => { messages.set(input.sessionId, []); },
    newWindow: async () => ({ windowIndex: ++seq }), stampOwner: async () => {},
    listMessages: async (id) => messages.get(id) ?? [], clearProgress: async () => {},
    postSynthetic: async () => {}, killWindow: async () => {}, getWindowOption: async () => "job",
  };
  const delegate = createDelegateEngine(deps);
  sessions.set("lead", { id: "lead", directory: project });
  const agents = createAgentsEngine({ root: agentRoot, templatesDir: templates, home,
    editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }), reload: async () => ({ ok: true }), retryDelayMs: 0,
    oc: { listMessages: deps.listMessages, readSession: deps.readSession, listQuestions: async () => [] },
    delegate, requestDelivery: delivery, tmux: { listProjects: deps.listProjects },
    registry: { identify: async () => ({ slug: SLUG }), lookup: async () => ({ slug: SLUG }), get: async () => ({ slug: SLUG, displayName: "Pilot", paths: [project] }), list: async () => [{ slug: SLUG, displayName: "Pilot", paths: [project] }] },
    configGet: deps.configGet, autonomyPolicy: deps.autonomyPolicy, jobSessionState: async () => "none", log: { warn: () => {} },
  });
  await agents.init();
  t.after(async () => { delivery.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  const ask = "Make the table sortable";
  store.enroll({ sessionId: "lead", projectSlug: SLUG, enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: ask, createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const [classified] = store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: ask.length, quote: ask }, title: "Sortable table" }] });
  const request = { projectSlug: SLUG, requestId: classified.requestId };
  const source = { userMessageId: "human", start: 0, end: ask.length, quote: ask };
  const call = (tool, sessionID, args) => {
    const body = { ...args, sessionID, messageID: `message-${++seq}`, callID: `call-${seq}` };
    messages.set(sessionID, [...(messages.get(sessionID) ?? []), { info: { id: body.messageID, role: "assistant", agent: "build", time: { created: 11 } }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input: args, time: { start: 11 } } }] }]);
    return body;
  };
  const handoff = async (agent, title, extra = {}) => {
    const result = await agents.handoff(call("agent_handoff", "lead", { agent, title, brief: title, source, ...extra }));
    assert.equal(result.ok, true, JSON.stringify(result));
    return jobs.find((j) => j.id === result.jobId);
  };
  const commit = async (job, text) => { await writeFile(join(job.executionDirectory, "table.txt"), text); await git(job.executionDirectory, ["add", "."]); await git(job.executionDirectory, [...author, "commit", "-qm", text.trim()]); };
  const end = (job, status = "done") => finishV2Job(job, status, null, deps);
  const report = (job, args) => delivery.report(call("request_report", job.childSessionID, args));
  const context = async () => delivery.context(call("request_context", "lead", {}));
  const timeline = () => { const out = []; let cursor = null; do { const page = store.evidence({ request, cursor, limit: 50 }); out.push(...page.items); cursor = page.nextCursor; } while (cursor); return out; };

  // 1. the first agent builds and commits.
  const built = await handoff(builder, "Build it");
  await commit(built, "sorted ascending\n");
  await end(built);
  const v1 = (await context()).eligible.codeVersions[0];
  // 2. another agent checks that exact version, changes nothing and says what it found, in its own words.
  const checked = await handoff(checker, "Look at it", { inputEvidenceIds: [v1.id] });
  const first = await report(checked, { text: "Descending order is still ascending.", label: "changes required", codeVersionId: v1.id });
  await end(checked);
  // 3. the first agent again, given the version and the report.
  const fixed = await handoff(builder, "Fix it", { inputEvidenceIds: [v1.id, first.reportId] });
  assert.equal(await git(fixed.executionDirectory, ["rev-parse", "HEAD"]), v1.payload.commitSha, "work that names a code version starts exactly there");
  await commit(fixed, "sorted both ways\n");
  await end(fixed);
  const v2 = (await context()).eligible.codeVersions[0];
  // 4. the same second agent again.
  const rechecked = await handoff(checker, "Look at it again", { inputEvidenceIds: [v2.id, first.reportId] });
  const second = await report(rechecked, { text: "It sorts both ways now.", label: "approved", codeVersionId: v2.id, refersTo: [first.reportId] });
  await end(rechecked);
  return { store, delivery, request, jobs: () => jobs, built, checked, fixed, rechecked, v1, v2, first, second, timeline, root, project, handoff, call, context };
}

const facts = (s) => {
  const row = s.store.readList({ sessionId: "lead" }).requests[0];
  const evidence = s.timeline().filter((i) => i.type === "evidence").map((i) => i.item);
  return { work: { running: row.work.running.length, finished: row.work.finishedCount, unknownStart: row.work.unknownStart, attempts: row.attempts.count },
    kinds: evidence.map((e) => e.kind),
    reports: evidence.filter((e) => e.kind === "report").map((e) => [e.payload.label, e.payload.text, e.payload.startedFromCodeVersion, e.payload.checkoutUnchanged, e.payload.refersTo.length]),
    latest: [row.work.latestCodeVersion?.id === s.v2.id, row.work.latestReport?.label] };
};

test("B1-B3: one request carries four pieces of work across two agents; every code version and report is a plain fact, and the same facts survive a reopen", async (t) => {
  const s = await story(t, { builder: "builder", checker: "checker" });
  // B1: every piece of work attached to the one request, none refused or untracked because earlier work finished or an agent ran twice.
  assert.equal(s.jobs().length, 4);
  for (const job of s.jobs()) { assert.deepEqual(job.requestTracking.request, s.request); assert.equal(job.requestUntracked, undefined); }
  assert.equal(s.store.readList({ sessionId: "lead" }).requests.length, 1);
  // B2: exactly one code version per piece of work that committed; the two that changed nothing produced none.
  const versions = s.timeline().map((i) => i.item).filter((e) => e.kind === "code-version");
  assert.deepEqual(versions.map((v) => v.attemptId), [s.v1.attemptId, s.v2.attemptId]);
  assert.deepEqual(versions.map((v) => v.attemptId), [s.built.requestTracking.attemptId, s.fixed.requestTracking.attemptId]);
  assert.equal(versions.every((v) => v.payload.commitSha.length === 40), true);
  const reports = s.timeline().map((i) => i.item).filter((e) => e.kind === "report");
  assert.deepEqual(reports.map((r) => [r.payload.label, r.payload.text, r.payload.agent, r.payload.startedFromCodeVersion, r.payload.checkoutUnchanged]),
    [["changes required", "Descending order is still ascending.", "checker", true, true], ["approved", "It sorts both ways now.", "checker", true, true]], "the labels and words are the agents' own; the facts are computed, not judged");
  assert.deepEqual(reports[1].payload.refersTo, [reports[0].id]);
  // B3: the row and its timeline read the same facts, and a reopened store gives them again.
  const before = facts(s);
  assert.deepEqual(before.work, { running: 0, finished: 4, unknownStart: false, attempts: 4 });
  assert.deepEqual(before.kinds, ["code-version", "work-ended", "report", "work-ended", "code-version", "work-ended", "report", "work-ended"]);
  assert.deepEqual(before.latest, [true, "approved"]);
  const path = join(s.root, "state.sqlite");
  s.store.close();
  const reopened = createRequestStore({ path, now: () => 10 });
  t.after(() => reopened.close());
  const row = reopened.readList({ sessionId: "lead" }).requests[0];
  assert.equal(row.work.latestReport.label, "approved");
  assert.equal(row.work.latestCodeVersion.id, s.v2.id);
  assert.equal(row.work.finishedCount, 4);
});

test("B4: renaming every agent, or letting one agent do all the work, changes only names — tracking records and shows the same facts", async (t) => {
  const original = await story(t, { builder: "builder", checker: "checker" });
  const renamed = await story(t, { builder: "zeta-12", checker: "qa-bot" });
  const alone = await story(t, { builder: "solo", checker: "solo" });
  const expected = facts(original);
  assert.deepEqual(facts(renamed), expected, "the same sequence under other names records the same facts");
  assert.deepEqual(facts(alone), expected, "with no second agent the first one reports on its own work and nothing else changes");
  assert.equal(renamed.timeline().map((i) => i.item).find((e) => e.kind === "report").payload.agent, "qa-bot", "the name is shown as given");
  assert.equal(alone.timeline().map((i) => i.item).find((e) => e.kind === "report").payload.agent, "solo");
});

test("the report route answers tracked work and refuses the retired observe tool; its errors go back to the tool", async (t) => {
  const s = await story(t, { builder: "builder", checker: "checker" });
  const respondJson = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const route = createRequestsRoute({ service: { agentContext: async (i) => s.delivery.context(i), adapter: () => ({ report: (b) => s.delivery.report(b) }) }, readJsonBody: async (req) => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); }, respondJson, warn: () => {} });
  const server = createServer(async (req, res) => { if (!await route(req, res, new URL(req.url, "http://local"))) res.writeHead(404).end(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async (path, body) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const input = s.call("request_report", "lead", { text: "Looks fine", label: "ok", requestId: s.request.requestId });
  const ok = await post("/api/requests/report", input);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.ok(ok.body.reportId);
  const bad = await post("/api/requests/report", s.call("request_report", "lead", { text: "x", requestId: "req_nope" }));
  assert.deepEqual([bad.status, bad.body.ok, bad.body.code], [404, false, "not_found"]);
  const old = await post("/api/requests/observe", { sessionID: "lead", messageID: "m", callID: "c", attemptId: "a", kind: "review", evidence: {} });
  assert.deepEqual([old.status, old.body.ok, old.body.code, old.body.error], [400, false, "invalid_input", "This tool was replaced by request_report"]);
});
