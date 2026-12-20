// goPinWork.mjs: continuing a stopped task or limit-parked row on the model the user chose, and spotting a task that stopped on Go's limit
// (spec docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md FR-001, FR-006, FR-008, AC 2, 4, 7, 9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoPinWork, endedJobAsker } from "./goPinWork.mjs";

const rootOf = (j) => j.rootJobId ?? j.id;
const GO = "opencode-go/gpt-6-luna";
const FAILED = (over = {}) => ({ id: "job_2", status: "failed", agent: "agent-tech-lead", agentName: "Tech lead", requestedModel: GO, model: GO, parentSessionID: "ses_lead", rootJobId: "job_1", createdAt: 200, error: "OpenCode Go usage limit reached (weekly)", name: "plan", ...over });

function rig(records = [FAILED()]) {
  const calls = { continued: [], rows: [] };
  const state = { records, continueResult: { ok: true }, rowResult: { ok: true }, rowState: "stopped", loadError: null };
  const work = createGoPinWork({
    loadRecords: async () => {
      if (state.loadError) throw state.loadError;
      return state.records;
    },
    rootOf,
    continueJob: async (id, input) => (calls.continued.push({ id, ...input }), state.continueResult),
    rows: { launchOn: (id, m) => (calls.rows.push([id, m]), state.rowResult), limitWorkState: () => state.rowState },
  });
  return { work, calls, state };
}

test("workState: a task is stopped while its failed round is the newest; a newer round, a round that isn't failed or a missing record is not", async () => {
  const r = rig();
  assert.equal(await r.work.workState({ kind: "job", id: "job_2" }), "stopped");
  r.state.records = [FAILED(), FAILED({ id: "job_3", createdAt: 300, status: "running" })];
  assert.equal(await r.work.workState({ kind: "job", id: "job_2" }), "moved-on");
  r.state.records = [FAILED({ supersededBy: "job_9" })];
  assert.equal(await r.work.workState({ kind: "job", id: "job_2" }), "moved-on");
  r.state.records = [FAILED({ status: "done" })];
  assert.equal(await r.work.workState({ kind: "job", id: "job_2" }), "moved-on");
  r.state.records = [];
  assert.equal(await r.work.workState({ kind: "job", id: "job_2" }), "gone");
  assert.equal(await rig().work.workState({ kind: "row", id: "d" }), "stopped");
});

test("switchers.job: continues the SAME task (same id, same chat) on the chosen model; the model is sent by name and nothing else is changed", async () => {
  const r = rig();
  assert.deepEqual(await r.work.switchers.job("job_2", "anthropic/claude-sonnet-5-5"), { ok: true });
  assert.equal(r.calls.continued.length, 1);
  const c = r.calls.continued[0];
  assert.deepEqual([c.id, c.sessionID, c.model, c.queueIfFull, c.requestedBy], ["job_2", "ses_lead", "anthropic/claude-sonnet-5-5", true, "manta"]);
  assert.match(c.prompt, /^Keep going\./);
});

test("switchers.job: a task that ran again or is gone launches nothing; a refusal of the continuation is one capitalised sentence", async () => {
  const r = rig();
  r.state.records = [FAILED(), FAILED({ id: "job_3", createdAt: 300, status: "running" })];
  assert.deepEqual(await r.work.switchers.job("job_2", "x/y"), { ok: false, error: "This task is already running again; nothing was started." });
  r.state.records = [];
  assert.deepEqual(await r.work.switchers.job("job_2", "x/y"), { ok: false, error: "That task no longer exists; ask in a chat instead." });
  assert.equal(r.calls.continued.length, 0);
  r.state.records = [FAILED()];
  r.state.continueResult = { ok: false, status: 409, error: "that job's session is busy" };
  assert.deepEqual(await r.work.switchers.job("job_2", "x/y"), { ok: false, error: "That job's session is busy." });
  r.state.continueResult = { ok: false, status: 404, error: "that background job no longer exists" };
  assert.equal((await r.work.switchers.job("job_2", "x/y")).error, "That task no longer exists; ask in a chat instead.");
  r.state.loadError = new Error("store unreadable");
  await assert.rejects(() => r.work.switchers.job("job_2", "x/y"), /store unreadable/); // (goPinAsk turns an unexpected throw into a plain sentence and logs it)
});

test("switchers.row: launches the row on the model; a row that moved on or is gone is refused with a sentence", async () => {
  const r = rig();
  assert.deepEqual(await r.work.switchers.row("dsp_1", "anthropic/claude-sonnet-5-5"), { ok: true });
  assert.deepEqual(r.calls.rows, [["dsp_1", "anthropic/claude-sonnet-5-5"]]);
  r.state.rowResult = { ok: false, state: "moved-on" };
  assert.deepEqual(await r.work.switchers.row("dsp_1", "x/y"), { ok: false, error: "This task is already running again; nothing was started." });
  r.state.rowResult = { ok: false, state: "gone" };
  assert.equal((await r.work.switchers.row("dsp_1", "x/y")).error, "That task no longer exists; ask in a chat instead.");
});

// ---- endedJobAsker ----

function asker(over = {}) {
  const asked = [];
  const GO_LIMIT = { limited: true, provider: "opencode-go", label: "OpenCode Go", resetsAt: 5, window: "weekly" };
  const onEnded = endedJobAsker({
    ask: async (w) => (asked.push(w), { asked: true }),
    limitOfJob: () => GO_LIMIT,
    projectOf: async () => "ronda",
    rootOf,
    titleOf: (j) => j.name,
    log: { warn: () => {} },
    ...over,
  });
  return { onEnded, asked };
}

test("endedJobAsker: a failed task on a hand-picked Go model that stopped on Go's limit asks, naming the work, the model, the agent and the project", async () => {
  const a = asker();
  await a.onEnded(FAILED());
  assert.equal(a.asked.length, 1);
  const w = a.asked[0];
  assert.deepEqual([w.work, w.model, w.handPicked, w.who, w.agentSlug, w.agentName, w.taskTitle, w.project, w.rootJobId, w.parentSessionID], [{ kind: "job", id: "job_2" }, GO, true, "@tech-lead", "tech-lead", "Tech lead", "plan", "ronda", "job_1", "ses_lead"]);
});

test("endedJobAsker: no question for a tracker task, an Auto-routed one (no requested model), a task that didn't fail, another provider's limit, or a failure that isn't a plan limit", async () => {
  const a = asker();
  await a.onEnded(FAILED({ tracker: { itemId: "i" } }));
  await a.onEnded(FAILED({ requestedModel: undefined }));
  await a.onEnded(FAILED({ requestedModel: "openai/gpt-6.2-sol" }));
  await a.onEnded(FAILED({ status: "done" }));
  await a.onEnded(null);
  const other = asker({ limitOfJob: () => ({ limited: true, provider: "codex", resetsAt: 5 }) });
  await other.onEnded(FAILED());
  const none = asker({ limitOfJob: () => null });
  await none.onEnded(FAILED());
  assert.deepEqual([a.asked.length, other.asked.length, none.asked.length], [0, 0, 0]);
});

test("endedJobAsker: a project that can't be read still asks; a failing ask is a warning, never a throw", async () => {
  const noProject = asker({ projectOf: async () => { throw new Error("registry down"); } });
  await noProject.onEnded(FAILED());
  assert.equal(noProject.asked[0].project, null);
  const warns = [];
  const boom = asker({ ask: async () => { throw new Error("boom"); }, log: { warn: (l) => warns.push(l) } });
  await boom.onEnded(FAILED());
  assert.ok(warns.some((l) => /boom/.test(l)));
});

test("endedJobAsker: once the user is being asked (a question made now or already open) the task's record is marked so its result says so; no question, no mark", async () => {
  const noted = [];
  const made = asker({ noteAsked: async (id) => void noted.push(id) });
  await made.onEnded(FAILED());
  const open = asker({ ask: async () => ({ asked: false, exists: true }), noteAsked: async (id) => void noted.push(`open:${id}`) });
  await open.onEnded(FAILED());
  const none = asker({ ask: async () => ({ asked: false, why: "Auto routing chose the model" }), noteAsked: async (id) => void noted.push(`none:${id}`) });
  await none.onEnded(FAILED());
  assert.deepEqual(noted, ["job_2", "open:job_2"]);
});

test("endedJobAsker: a mark that can't be written is a warning, never a throw", async () => {
  const warns = [];
  const a = asker({ noteAsked: async () => { throw new Error("jobs store locked"); }, log: { warn: (l) => warns.push(l) } });
  assert.deepEqual(await a.onEnded(FAILED()), { asked: true });
  assert.ok(warns.some((l) => /jobs store locked/.test(l)));
});
