// A tracked launch that cannot be tracked never stops the work, never leaves a phantom running job behind, and never holds back a
// result. Real delegate engine + real request delivery + real git worktrees; only OpenCode and tmux are scripted, every store is disposable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelegateEngine, resolveDirectoryOwner, deliverJobResult, settleLeftoverReservation } from "../delegate.mjs";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentRequestLaunch } from "./delivery.mjs";
import { git } from "./snapshots.mjs";

const SLUG = "pilot-1234567890";
const author = ["-c", "user.name=Test", "-c", "user.email=test@test.invalid"];

async function world(t, { links = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "launch-failures-"));
  const project = join(root, "project");
  await git(root, ["init", "-q", "-b", "main", project]);
  await writeFile(join(project, "AGENTS.md"), "rules\n");
  if (links) await symlink("AGENTS.md", join(project, "CLAUDE.md")); // the ordinary setup that broke every tracked launch
  await git(project, ["add", "."]); await git(project, [...author, "commit", "-qm", "start"]);
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  const messages = new Map(), sessions = new Map(), posted = [], warnings = [];
  let jobs = [], seq = 0;
  const hooks = {}; // what a test swaps in after the engine exists (the engine keeps its own copy of the deps)
  const addWorktree = async ({ cwd }) => { const path = join(root, `worktree-${++seq}`), branch = `task-${seq}`; await git(cwd, ["worktree", "add", "-b", branch, path]); return { path, branch }; };
  const createChild = async (input) => { const s = { ...input, directory: jobs.find((j) => j.childSessionID === input.id).executionDirectory }; sessions.set(input.id, s); return s; };
  let projects = [{ tmuxSession: "pilot", defaultCwd: project, windows: [{ index: 0, opencodeSessionId: "lead", paneCurrentPath: project }] }];
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots"), listMessages: async (id) => messages.get(id) ?? [],
    readJobs: async () => jobs, readChild: async (id) => sessions.has(id) ? { state: "found" } : { state: "missing" }, readPrompt: async () => ({ state: "missing" }), isLed: async (sid) => sid === "lead", repositoryOf: async () => ({ slug: SLUG, canonicalId: "path:synthetic-project" }), warn: (...a) => warnings.push(a.join(" ")) });
  const deps = {
    home: join(root, "home"), requestDelivery: delivery,
    load: async () => structuredClone(jobs), save: async (next) => { jobs = structuredClone(next); },
    listProjects: async () => projects,
    configGet: async () => ({ chatAutoAllow: true }), listModels: async () => [], chooseSubagentModel: async () => null,
    gitRun: async (args) => ({ stdout: await git(args[1], args.slice(2)) }),
    gitAddWorktree: async (a) => (hooks.gitAddWorktree ?? addWorktree)(a),
    gitRemoveWorktree: async () => ({ removed: true }),
    createChildSession: async (input) => (hooks.createChildSession ?? createChild)(input),
    deleteSession: async (id) => (hooks.deleteSession ?? (async () => { sessions.delete(id); }))(id),
    moveSession: async (id, directory) => { sessions.get(id).directory = directory; },
    readSession: async (id) => sessions.has(id) ? { state: "found", session: sessions.get(id) } : { state: "missing" },
    listActiveIds: async () => [], listChildSessions: async () => [], listInbox: async () => [],
    sendChildPrompt: async (input) => (hooks.sendChildPrompt ?? (async () => { messages.set(input.sessionId, []); }))(input),
    newWindow: async (a) => (hooks.newWindow ?? (async () => ({ windowIndex: ++seq })))(a), stampOwner: async () => {},
    listMessages: async (id) => messages.get(id) ?? [], clearProgress: async () => {},
    postSynthetic: async (sid, body) => { posted.push({ sid, body }); }, killWindow: async () => {}, getWindowOption: async () => "job",
  };
  const delegate = createDelegateEngine(deps);
  sessions.set("lead", { id: "lead", directory: project });
  t.after(async () => { delivery.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  const ask = "Fix the build";
  store.enroll({ sessionId: "lead", projectSlug: SLUG, enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: ask, createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: ask.length, quote: ask }, title: "Fix the build" }] });
  const source = { userMessageId: "human", start: 0, end: ask.length, quote: ask };
  // The lead's `delegate` tool call, verified against the transcript the way the box verifies it; `launch` is what the tool runs.
  const dispatch = (callID, launch, args = {}) => {
    const input = { prompt: "Fix the build", source, ...args };
    messages.set("lead", [...(messages.get("lead") ?? []), { info: { id: `m-${callID}`, role: "assistant" }, parts: [{ type: "tool", tool: "delegate", callID, state: { status: "running", input, time: { start: 11 } } }] }]);
    return delivery.dispatch({ tool: "delegate", input: { ...input, sessionID: "lead", messageID: `m-${callID}`, callID }, launch });
  };
  const startJob = (extra = {}) => async (input) => delegate.startJob({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, prompt: input.prompt, parentSessionID: "lead", parentDirectory: project, ...extra });
  const operations = () => store.context({ sessionId: "lead" }).operations;
  return { root, project, store, delivery, deps, hooks, messages, addWorktree, delegate, dispatch, startJob, operations, posted, warnings, sessions, jobs: () => jobs, setProjects: (p) => { projects = p; } };
}

// What an older build left behind: a launch that died after writing its reservation and before binding the job.
const ghostLaunch = (w) => async () => {
  const t = currentRequestLaunch();
  t.beginLaunch();
  await w.deps.save([...(await w.deps.load()), { id: t.operation.jobId, childSessionID: t.operation.childSessionId, parentSessionID: "lead", parentDirectory: w.project, requestTracking: t.requestTracking,
    engine: "v2", origin: "delegate", completionOwner: "manta", status: "running", launchState: "request-reserved", launch: { messageId: t.operation.launchMessageId },
    completionMessageId: t.operation.resultMessageId, createdAt: Date.now(), startedAt: Date.now() }]);
  throw new Error("the process died here");
};

test("a repository that tracks a symlink launches tracked and records where the work started", async (t) => {
  const w = await world(t, { links: true });
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, "started");
  assert.equal(res.tracking, undefined, "tracked, not untracked");
  const [job] = w.jobs();
  assert.equal(w.jobs().length, 1);
  assert.deepEqual(job.requestTracking.request.projectSlug, SLUG);
  assert.equal(w.delivery.journal.get("job", job.id).before.commitSha, await git(job.executionDirectory, ["rev-parse", "HEAD"]), "the start is recorded");
  assert.match(await git(job.executionDirectory, ["ls-files", "--stage"]), /^120000 /m, "the worktree the work runs in tracks the link");
});

test("a failure of the tracking itself, before the job's session exists, starts the work untracked and leaves no phantom job", async (t) => {
  const w = await world(t);
  w.delivery.jobPrepared = async () => { throw new Error("the tracking store went away"); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.tracking.state, "untracked");
  assert.match(res.tracking.reason, /the tracking store went away/, "the reason is stamped on the reply");
  assert.equal(w.jobs().length, 1, "one job: the untracked one");
  assert.equal(w.jobs()[0].requestTracking, undefined);
  assert.match(w.jobs()[0].requestUntracked.reason, /the tracking store went away/, "and on the job");
  assert.notEqual(w.jobs()[0].launchState, "request-reserved");
  assert.equal(w.sessions.size, 2, "the lead and exactly one child");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"], "the request's operation never started");
  assert.equal(await w.delegate.runningJobCount(), 1, "only the real job counts toward the cap");
});

test("a launch refused for a reason of its own after the reservation takes the reservation back and says it never started", async (t) => {
  const w = await world(t);
  w.hooks.gitAddWorktree = async () => { throw new Error("disk full"); };
  const res = await w.dispatch("call-1", w.startJob({ isolation: "worktree" }));
  assert.equal(res.ok, false);
  assert.equal(res.launchState, "never_started");
  assert.match(res.error, /disk full/);
  assert.equal(res.code, "worktree_failed");
  assert.equal(w.jobs().length, 0, "no phantom running job");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  assert.equal(w.sessions.size, 1, "no child session was created");
});

// A refusal AFTER the child session exists (the session, its move, its window) is undone completely before anything is prompted.
for (const [label, hook, error] of [
  ["the child session is refused (4xx)", (w) => { w.hooks.createChildSession = async () => { throw Object.assign(new Error("directory is not allowed"), { status: 400 }); }; }, /directory is not allowed/],
  ["the window can't be made", (w) => { w.hooks.newWindow = async () => { throw new Error("no such tmux session"); }; }, /no such tmux session/],
]) test(`a launch refused after the reservation because ${label} is undone, says it never started, and can be tried again once`, async (t) => {
  const w = await world(t);
  hook(w);
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.ok, false);
  assert.equal(res.launchState, "never_started", JSON.stringify(res));
  assert.notEqual(res.code, "START_UNKNOWN");
  assert.match(res.error, error);
  assert.equal(w.jobs().length, 0, "no phantom job: the record is gone");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  assert.equal(w.posted.length, 0);
  // the same call again replays the refusal and starts nothing
  assert.equal((await w.dispatch("call-1", w.startJob())).launchState, "never_started");
  assert.equal(w.jobs().length, 0);
  // once the cause is gone the request launches it: exactly one job, one child
  delete w.hooks.createChildSession; delete w.hooks.newWindow;
  const retried = await w.dispatch("call-2", w.startJob());
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.equal(w.jobs().length, 1);
  assert.equal(w.sessions.size, 2, "the lead and exactly one child");
});

// The opening prompt is the last step of a launch. A DEFINITE refusal of it (a 400) proves nothing was admitted; once the child, window,
// worktree and record are all taken back the request's operation never started, and retrying it by its id starts the work exactly once.
test("an opening prompt refused (400) after a full undo says it never started, and a retry by operation id starts it exactly once", async (t) => {
  const w = await world(t);
  const sends = [];
  let refuse = true;
  w.hooks.sendChildPrompt = async (input) => { sends.push(input.sessionId); if (refuse) throw Object.assign(new Error("prompt refused: bad request"), { status: 400 }); w.messages.set(input.sessionId, []); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.ok, false);
  assert.equal(res.launchState, "never_started", JSON.stringify(res));
  assert.notEqual(res.code, "START_UNKNOWN");
  assert.match(res.error, /prompt refused/);
  assert.equal(w.jobs().length, 0, "the record is gone");
  assert.equal(w.sessions.size, 1, "the child was deleted: only the lead is left");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  const opId = res.operationId;
  assert.ok(opId);
  refuse = false;
  const retried = await w.dispatch("call-2", w.startJob(), { resumeOperationId: opId });
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.equal(w.jobs().length, 1, "exactly one job");
  assert.equal(w.sessions.size, 2, "the lead and exactly one child");
  assert.equal(sends.length, 2, "one refused prompt, one admitted prompt");
  assert.deepEqual(w.operations().map((o) => o.status), ["started"]);
  // a second retry replays the started operation and never launches again
  const again = await w.dispatch("call-3", w.startJob(), { resumeOperationId: opId });
  assert.equal(again.operationId, opId);
  assert.equal(w.jobs().length, 1);
  assert.equal(sends.length, 2);
});

test("an opening prompt refused (400) whose undo could not delete the child is NOT called never started", async (t) => {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw Object.assign(new Error("prompt refused: bad request"), { status: 400 }); };
  w.hooks.deleteSession = async () => { throw new Error("opencode is not answering"); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.ok, false);
  assert.equal(res.code, "START_UNKNOWN", JSON.stringify(res));
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
});

// Reconciling an operation an earlier build left unknown settles it as never started: the stored reply says so as well, so the
// same call replays "never started" and a retry by operation id may run it, once.
// The box releases an unconfirmed launch (the record stays: failed, never_started, pointing at its kept session/worktree) and tells the lead to
// retry it by its operation id. That retry must start the work; the kept record must not answer it "couldn't confirm" for ever.
test("a retry by operation id of a launch the box released as never started starts the work, once, under fresh ids", async (t) => {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw new Error("socket hang up"); };
  const first = await w.dispatch("call-1", w.startJob());
  assert.equal(first.code, "START_UNKNOWN", JSON.stringify(first));
  const [kept] = w.jobs();
  const keptOp = w.operations()[0];
  // what the box's sweep does: the record stays (failed, never_started) and the request's operation is given back
  await w.deps.save([{ ...kept, status: "failed", launchState: "never_started", endReason: "never-started", finishedAt: Date.now(), completionDelivery: "not-needed", cleanedUp: false, cleanupReason: "kept" }]);
  w.delivery.abandonReservation(first.operationId, "The task's opening prompt never reached it; nothing was started. Retry it by its operation id");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  w.hooks.sendChildPrompt = async (input) => { w.messages.set(input.sessionId, []); };
  const retried = await w.dispatch("call-2", w.startJob(), { resumeOperationId: first.operationId });
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.equal(retried.operationId, first.operationId, "the same operation");
  assert.deepEqual(w.operations().map((o) => o.status), ["started"]);
  const running = w.jobs().filter((j) => j.status === "running");
  assert.equal(running.length, 1, "exactly one task runs");
  assert.notEqual(running[0].id, kept.id, "under a fresh job id: the kept record keeps pointing at what it made");
  assert.notEqual(running[0].childSessionID, kept.childSessionID, "and a fresh session");
  assert.equal(running[0].requestTracking.operationId, first.operationId);
  assert.equal(w.jobs().find((j) => j.id === kept.id).launchState, "never_started", "the kept record is untouched");
  assert.equal(w.operations()[0].jobId, running[0].id);
  assert.notEqual(w.operations()[0].jobId, keptOp.jobId);
  // and the launch's own operation is not asked to be retried again
  assert.deepEqual(w.delivery.settledNeverStarted("lead", 0), []);
  // a second retry replays the started operation
  const again = await w.dispatch("call-3", w.startJob(), { resumeOperationId: first.operationId });
  assert.equal(again.operationId, first.operationId);
  assert.equal(w.jobs().filter((j) => j.status === "running").length, 1);
  // the kept record ending (a user deleting it) and a reconcile pass leave the started operation alone
  await w.delivery.afterJobEnded(w.jobs().find((j) => j.id === kept.id));
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["started"]);
  assert.deepEqual(w.delivery.settledNeverStarted("lead", 0), []);
});

test("an operation settled as never started by reconcile replays that, and a retry by operation id starts it exactly once", async (t) => {
  const w = await world(t);
  const gone = async () => { currentRequestLaunch().beginLaunch(); return { ok: false, error: "refused after the reservation" }; };
  const first = await w.dispatch("call-1", gone);
  assert.equal(first.code, "START_UNKNOWN");
  await w.delivery.reconcile({ launch: { delegate: gone } });
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  const replay = await w.dispatch("call-1", gone);
  assert.equal(replay.launchState, "never_started", JSON.stringify(replay));
  assert.notEqual(replay.code, "START_UNKNOWN");
  const retried = await w.dispatch("call-2", w.startJob(), { resumeOperationId: first.operationId });
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.equal(w.jobs().length, 1, "exactly one job");
  assert.equal(w.sessions.size, 2, "the lead and exactly one child");
  assert.deepEqual(w.operations().map((o) => o.status), ["started"]);
});

// A launch whose child prompt failed ambiguously: the operation is bound to a job but unconfirmed.
async function unconfirmedLaunch(t) {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw new Error("socket hang up"); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.code, "START_UNKNOWN", JSON.stringify(res));
  return { w, res, job: w.jobs()[0] };
}

test("work that was bound and later pruned with its child deleted ends as 'ran, outcome not recorded': never 'never started', never replayed", async (t) => {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw new Error("socket hang up"); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.code, "START_UNKNOWN", JSON.stringify(res));
  const [job] = w.jobs();
  assert.ok(w.delivery.journal.get("job", job.id), "the job was bound to the request");
  // retention pruned the record and the child session was deleted
  await w.deps.save([]);
  w.sessions.delete(job.childSessionID);
  assert.deepEqual(await w.delivery.reconcile({ launch: {} }), []);
  assert.deepEqual(w.operations().map((o) => o.status), ["terminal"], "bound work is closed, not left unconfirmed forever");
  assert.notEqual(w.operations()[0].status, "never_started", "it did start: it must not become retryable");
  assert.deepEqual(w.delivery.journal.get("launch-recovery", res.operationId), { state: "ended-unrecorded", reason: "The work ran earlier; its end wasn't recorded" });
  assert.equal(w.delivery.journal.get("dispatch-refusal", res.operationId), null, "no never-started refusal is written");
  assert.deepEqual(w.delivery.settledNeverStarted("lead", 0), [], "and the lead is not told to retry it");
  // a pass again changes nothing
  assert.deepEqual(await w.delivery.reconcile({ launch: {} }), []);
  assert.deepEqual(w.operations().map((o) => o.status), ["terminal"]);
  // the stored reply no longer says "checking": a replay and a retry by the operation id both get the honest answer and start nothing
  for (const again of [await w.dispatch("call-1", w.startJob()), await w.dispatch("call-2", w.startJob(), { resumeOperationId: res.operationId })]) {
    assert.equal(again.code, "ENDED_UNRECORDED", JSON.stringify(again));
    assert.equal(again.ok, false);
    assert.equal(again.operationId, res.operationId);
    assert.match(again.error, /ran earlier.*wasn.t recorded.*new work/i);
  }
  assert.equal(w.jobs().length, 0, "nothing was started again");
});

test("bound work whose job record is gone stays unconfirmed while its session still exists, and closes once the session is proven gone", async (t) => {
  const { w, job } = await unconfirmedLaunch(t);
  await w.deps.save([]);
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"], "the session exists: nothing proves the work ended");
  w.sessions.delete(job.childSessionID);
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["terminal"]);
});

test("a job whose end was only half recorded (its end-of-job record threw) and was then pruned with its session also closes", async (t) => {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw new Error("socket hang up"); };
  const res = await w.dispatch("call-1", w.startJob());
  const [job] = w.jobs();
  w.delivery.journal.put("terminal", job.id, { at: 11, complete: false }); // what afterJobEnded leaves before it fails
  await w.deps.save([]);
  w.sessions.delete(job.childSessionID);
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["terminal"]);
  assert.equal(res.code, "START_UNKNOWN");
});

test("bound work that is still in the job store is left to the job's own end, even when its session is gone", async (t) => {
  const { w, job } = await unconfirmedLaunch(t);
  w.sessions.delete(job.childSessionID);
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
});

test("a launch whose child session failed ambiguously is still unconfirmed: the record stays and nothing is started twice", async (t) => {
  const w = await world(t);
  w.hooks.createChildSession = async () => { throw new Error("socket hang up"); };
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.code, "START_UNKNOWN");
  assert.equal(w.jobs().length, 1, "kept for the reconciler: the session may exist");
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
});

test("an operation an older build left unknown after a refused launch undid its record and session is settled as never started, once", async (t) => {
  const w = await world(t);
  const gone = async () => { currentRequestLaunch().beginLaunch(); return { ok: false, error: "refused after the reservation" }; };
  const first = await w.dispatch("call-1", gone);
  assert.equal(first.code, "START_UNKNOWN");
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
  assert.deepEqual(await w.delivery.reconcile({ launch: { delegate: gone } }), []);
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  await w.delivery.reconcile({ launch: { delegate: gone } }); // idempotent
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
});

// What the lead is told next turn: the launches the BOX found never started (its caller got "couldn't confirm"), with the id to retry by.
test("a launch the box settles as never started is listed for the lead (this conversation only, newest first) until it is retried and starts", async (t) => {
  const w = await world(t);
  const gone = async () => { currentRequestLaunch().beginLaunch(); return { ok: false, error: "refused after the reservation" }; };
  const first = await w.dispatch("call-1", gone, { title: "Pin commits", agent: "dev" });
  assert.equal(first.code, "START_UNKNOWN");
  assert.deepEqual(w.delivery.settledNeverStarted("lead", 0), [], "still unconfirmed: nothing to say yet");
  await w.delivery.reconcile({ launch: { delegate: gone } });
  const [listed, ...rest] = w.delivery.settledNeverStarted("lead", 0);
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...listed, at: typeof listed.at }, { operationId: first.operationId, agent: "dev", title: "Pin commits", at: "number" });
  assert.deepEqual(w.delivery.settledNeverStarted("another-chat", 0), []);
  assert.deepEqual(w.delivery.settledNeverStarted("lead", listed.at + 1), [], "older than the window");
  const retried = await w.dispatch("call-2", w.startJob(), { resumeOperationId: first.operationId });
  assert.equal(retried.status, "started", JSON.stringify(retried));
  assert.deepEqual(w.delivery.settledNeverStarted("lead", 0), [], "retried and started: no longer news");
});

// A launch the sweep released keeps its record (and so can be deleted or reconciled later): ending it must not push its operation to "started".
test("a job whose launch the box released as never started can end, and be deleted, without its operation moving", async (t) => {
  const w = await world(t);
  w.hooks.sendChildPrompt = async () => { throw new Error("socket hang up"); };
  const res = await w.dispatch("call-1", w.startJob(), { title: "Pin commits", agent: "dev" });
  assert.equal(res.code, "START_UNKNOWN");
  const [job] = w.jobs();
  w.delivery.abandonReservation(res.operationId, "The task's opening prompt never reached it; nothing was started");
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  await w.delivery.afterJobEnded({ ...job, status: "failed", launchState: "never_started" }); // what a user's delete (or any ending) calls
  await w.delivery.afterJobEnded({ ...job, status: "failed", launchState: "never_started" }); // and it is idempotent
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"], "still never started: not started, not terminal");
});

test("an unknown operation is NOT settled while its session exists: that proves nothing about being unstarted", async (t) => {
  const w = await world(t);
  const ghost = await w.dispatch("call-1", async () => { currentRequestLaunch().beginLaunch(); return { ok: true, uncertain: true }; });
  assert.equal(ghost.code, "START_UNKNOWN");
  w.sessions.set(w.operations()[0].childSessionId, { id: "kept" });
  await w.delivery.reconcile({ launch: {} });
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
});

test("a reservation an earlier build left behind is settled on the next reconcile: it stops counting, and its operation never started", async (t) => {
  const w = await world(t);
  const first = await w.dispatch("call-1", ghostLaunch(w));
  assert.equal(first.code, "START_UNKNOWN");
  assert.equal(w.jobs().length, 1);
  assert.equal(w.jobs()[0].launchState, "request-reserved");
  assert.equal(await w.delegate.runningJobCount(), 1, "the phantom counts toward the cap");
  assert.deepEqual(w.operations().map((o) => o.status), ["unknown"]);
  await w.delegate.reconcileV2();
  assert.equal(w.jobs().length, 0, "the phantom is gone");
  assert.equal(await w.delegate.runningJobCount(), 0);
  assert.deepEqual(w.operations().map((o) => o.status), ["never_started"]);
  await w.delegate.reconcileV2(); // idempotent
  assert.equal(w.jobs().length, 0);
});

test("a reservation is only taken back when it is still a reservation under the lock: a job that replaced it meanwhile is left alone", async (t) => {
  const w = await world(t);
  const res = await w.dispatch("call-1", w.startJob());
  assert.equal(res.status, "started", JSON.stringify(res));
  const [job] = w.jobs();
  // a reader that looked just before the launch bound its job still holds the reservation's view of it
  await settleLeftoverReservation({ ...job, launchState: "request-reserved" }, w.deps);
  assert.equal(w.jobs().length, 1, "the real job survives");
  assert.deepEqual(w.operations().map((o) => o.status), ["started"]);
});

test("a finished job whose launch was never bound still delivers its result, and a failing request record never holds a result back", async (t) => {
  const w = await world(t);
  await w.dispatch("call-1", ghostLaunch(w));
  const ended = (job) => ({ ...job, status: "failed", error: "stalled", finishedAt: Date.now(), completionDelivery: "pending" });
  await w.deps.save(w.jobs().map(ended));
  const id = w.jobs()[0].id;
  await w.delegate.reconcileV2();
  assert.equal(w.posted.length, 1, "the result reached the lead");
  assert.equal(w.posted[0].sid, "lead");
  assert.equal(w.posted[0].body.id, w.jobs()[0].completionMessageId);
  assert.equal(w.jobs().find((j) => j.id === id).completionDelivery, "delivered");
  // …and the request's own bookkeeping failing for any other reason changes nothing about delivery
  await w.deps.save(w.jobs().map((j) => ({ ...j, completionDelivery: "pending", completionMessageId: "msg_second" })));
  w.delivery.afterJobEnded = async () => { throw new Error("the request store is locked"); };
  const result = await deliverJobResult(id, w.deps);
  assert.equal(result.delivered, true, JSON.stringify(result));
  assert.equal(w.posted.length, 2);
});

test("a chat that lost its window launches into the workspace that holds the folder the work is for", async (t) => {
  const w = await world(t);
  // the lead's window now belongs to another chat
  w.setProjects([{ tmuxSession: "pilot", defaultCwd: w.project, windows: [{ index: 0, opencodeSessionId: "someone-else", paneCurrentPath: w.project }] }]);
  const res = await w.delegate.startJob({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, prompt: "Fix the build", parentSessionID: "lead", parentDirectory: w.project });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.jobs()[0].tmuxSession, "pilot");
  // tracked too
  const tracked = await w.dispatch("call-1", w.startJob(), { prompt: "Fix the build, tracked" });
  assert.equal(tracked.status, "started", JSON.stringify(tracked));
  assert.equal(w.jobs().at(-1).tmuxSession, "pilot");
  // a folder no workspace holds is still refused, with the same sentence as before
  w.setProjects([{ tmuxSession: "elsewhere", defaultCwd: join(w.root, "other"), windows: [] }]);
  const refused = await w.delegate.startJob({ model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, prompt: "Fix the build, in a folder no workspace holds", parentSessionID: "lead", parentDirectory: w.project });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /could not resolve the tmux session owning lead/);
});

test("resolveDirectoryOwner: the workspace whose folder is the folder, else the deepest one that contains it", () => {
  const projects = [
    { tmuxSession: "all", defaultCwd: "/work", windows: [] },
    { tmuxSession: "ronda", defaultCwd: "/work/ronda", windows: [{ paneCurrentPath: "/work/ronda-wt" }] },
    { tmuxSession: "tenant", defaultCwd: "/work/tenant/", windows: [] },
  ];
  assert.equal(resolveDirectoryOwner(projects, "/work/ronda").tmuxSession, "ronda");
  assert.equal(resolveDirectoryOwner(projects, "/work/ronda/apps/api").tmuxSession, "ronda", "the deepest container wins over /work");
  assert.equal(resolveDirectoryOwner(projects, "/work/ronda-wt").tmuxSession, "ronda", "a window's own folder");
  assert.equal(resolveDirectoryOwner(projects, "/work/tenant").tmuxSession, "tenant");
  assert.equal(resolveDirectoryOwner(projects, "/work/other").tmuxSession, "all");
  assert.equal(resolveDirectoryOwner(projects, "/elsewhere"), null);
  assert.equal(resolveDirectoryOwner(projects, "/workshop"), null, "a sibling that shares a prefix is not inside");
  assert.equal(resolveDirectoryOwner([], "/work"), null);
  assert.equal(resolveDirectoryOwner(projects, ""), null);
});
