// The agents engine's side of the work-item tracker: who is calling a tracker tool (from facts the box verified), what an agent says it can
// take (`tracker_duties`), and the dispatcher's one launch. Fakes for opencode, the delegate and the project registry; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createAgentsEngine, defaultBranchTips, checkDraft, parseAgentMd, parseTrackerDuties, buildCreateMd, editAgentMd } from "./agents.mjs";
import { CAP_ERROR } from "./delegate.mjs";
import { createBackgroundBudget } from "./backgroundBudget.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { policyKey } from "./autonomy.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createTrackerEngine } from "./tracker/engine.mjs";
import { createSqliteStore } from "../coordinator/store/sqliteStore.mjs";
import { createToolHost } from "../coordinator/workers/tools.mjs";
import { createIsUserAuthored } from "./knowledge/integration.mjs";
import { can } from "./tracker/rights.mjs";
import { RequestError } from "./requests/errors.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture, projectRegistry, RONDA } from "./fixtures/agentProjectFixture.mjs";

const PREMINT = { jobId: "job_11111111-aaaa", childSessionId: "ses_22222222-bbbb", launchMessageId: "msg_33333333-cccc", completionMessageId: "msg_44444444-dddd" };

// what a caller bound in a Ronda chat, task or run is held to: Ronda only, with the box's project names for the refusal
const IN_RONDA = { project: RONDA, names: new Map([[RONDA, "Ronda"]]) };
async function fixture({ human = true, gate = null, hasItem = null, branchState = null, wanted = null, mantaTurn = null, oc = {}, extra = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-tracker-"));
  const root = join(base, "agents"), home = join(base, "home");
  const { templatesDir, folders, dirSlug } = await makeAgentProjectFixture(base, { scout: true });
  const world = {
    projects: new Map([[RONDA, { slug: RONDA, canonicalId: "github.com/acme/ronda", displayName: "Ronda", paths: [folders[RONDA]] }]]),
    dirSlug, home, newWindows: [], messages: {}, sessions: {}, records: [], started: [], tmuxProjects: [], prompts: [], approval: "approve", human, startResult: null, policy: MODES.balanced, jobSeq: 0,
  };
  world.sessions.ses_lead = { id: "ses_lead", directory: folders[RONDA] };
  world.sessions.ses_run = { id: "ses_run", directory: folders[RONDA], metadata: { manta: { internal: true, routineId: "rt_1", runId: "run_1" } } };
  world.sessions.ses_hidden = { id: "ses_hidden", directory: folders[RONDA], metadata: { manta: { internal: true } } };
  world.sessions.ses_job = { id: "ses_job", parentID: "ses_lead", directory: "/wt/job" };
  world.sessions.ses_dutyjob = { id: "ses_dutyjob", parentID: "ses_tracker", directory: "/wt/duty" };
  world.records.push(
    { id: "job_plain", childSessionID: "ses_job", status: "running", agent: "agent-dev", rootJobId: "job_root", parentDirectory: folders[RONDA] },
    { id: "job_duty", childSessionID: "ses_dutyjob", status: "running", agent: "agent-dev", rootJobId: "job_duty_root", tracker: { itemId: "itm_1", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_1", project: RONDA } },
  );
  const baseDeps = agentProjectEngineDeps(world);
  const delegate = {
    loadRecords: async () => world.records.map((j) => structuredClone(j)),
    loadRecordsStrict: async () => world.records.map((j) => structuredClone(j)),
    continueJob: async (id, i) => (world.continued?.push({ id, ...i }), world.continueResult ?? { ok: true, job: { id: "job_cont", continues: id } }),
    startJob: async (i) => (world.started.push(i), world.startResult ?? { ok: true, job: { id: i.premint?.jobId ?? "job_x" } }),
    startJobWithApproval: async (i) => {
      world.started.push(i);
      if (world.approval === "declined") return { ok: false, error: "declined" };
      return world.startResult ?? { ok: true, job: { id: i.premint?.jobId ?? "job_x" } };
    },
  };
  const engine = createAgentsEngine({
    ...baseDeps, root, home, templatesDir, delegate,
    oc: { ...baseDeps.oc, ...oc },
    postPrompt: async (i) => { world.prompts.push(i); },
    tmux: { listProjects: async () => world.tmuxProjects.map((p) => ({ ...p })), newWindow: async (a) => (world.newWindows.push(a), { windowIndex: 3, ...(world.newWindowSession ? { sessionId: world.newWindowSession } : {}) }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: projectRegistry(world), jobSessionState: async (sid) => (world.records.some((j) => j.childSessionID === sid && j.status === "running") ? "live" : "none"),
    configGet: async () => ({ chatAutoAllow: true }), autonomyPolicy: async () => world.policy, listApprovedModels: async () => [],
    isUserAuthored: async () => world.human, syncState: { refreshNow: async () => {} },
    ...(wanted ? { trackerStillWanted: wanted } : {}), ...(mantaTurn ? { trackerMantaTurn: mantaTurn } : {}),
    ...(gate ? { backgroundGate: gate } : {}), ...(hasItem ? { trackerHasItem: hasItem } : {}), ...(branchState ? { branchState } : {}), ...extra,
  });
  await engine.init();
  return { base, root, folders, engine, world, host: engine.trackerHost, cleanup: () => rm(base, { recursive: true, force: true }) };
}
let seq = 0;
/** A body for a `tracker_<op>` call whose live tool part is in the transcript of the body's session. */
function call(f, op, sessionID, args = {}, { agent = "agent-dev", parentID = "msg_user" } = {}) {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_t${n}`, callID: `call_t${n}`, ...args };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, role: "assistant", agent, parentID }, parts: [{ type: "tool", tool: `tracker_${op}`, callID: body.callID, state: { status: "running", input: args } }] });
  return body;
}
const run = async (fn, opts) => { const f = await fixture(opts); try { return await fn(f); } finally { await f.cleanup(); } };
/** A seat of `slug` in `project` (a project the agent is a member of). */
const seat = async (f, slug, project) => { await mkdir(join(f.root, slug, "seats"), { recursive: true }); await writeFile(join(f.root, slug, "seats", `${project}.md`), "---\nadded_at: 1\nadded_by: handoff\n---\n"); };

test("a task the dispatcher started calls as a handler with rights for its one item", () => run(async (f) => {
  const { caller } = await f.host.caller("label", call(f, "label", "ses_dutyjob", { item: "itm_1", note: "done" }));
  assert.deepEqual(caller, { kind: "duty", project: RONDA, scope: IN_RONDA, itemId: "itm_1", labelId: "lbl_1", round: 1, id: "dev", jobId: "job_duty", filerKind: "agent", filerId: "dev", capKey: "job_duty_root" });
}));

test("a handler on a machine: each tracker call its tool host forwards passes the check against the live call", () => run(async (f) => {
  const store = createSqliteStore(":memory:");
  store.tx(() => {
    store.putRun({ key: "job_duty:1", run: { status: "running", holders: { 1: "w1" }, epoch: 1 }, params: { projectId: RONDA, workdir: {} }, convId: "c1", workerId: "w1" });
    store.putConv({ id: "c1", runKey: "job_duty:1", conv: { workerId: "w1", open: { sessionId: "ses_dutyjob", projectId: RONDA, workdir: {} } } });
  });
  const machine = createToolHost({ store, forward: async ({ path, payload }) => ({ status: 200, body: await f.host.caller(path.split("/").pop(), payload) }) });
  for (const [op, args] of [["file", { title: "t", why: "w" }], ["read", { item: "itm_1" }], ["comment", { item: "itm_1", text: "x" }], ["label", { item: "itm_1", note: "done" }]]) {
    const { body } = await machine.callTool({ workerId: "w1", runKey: "job_duty:1", convId: "c1", method: "POST", path: `/api/tracker/${op}`, payload: call(f, op, "ses_dutyjob", args) });
    assert.equal(body.caller?.jobId, "job_duty", `${op}: ${body.refused}`);
    assert.equal(body.caller.project, RONDA);
  }
}));

test("a handler's session whose job already ended still calls tracker_label as that handler, marked late; any other tool from it is not accepted", () => run(async (f) => {
  f.world.sessions.ses_latejob = { id: "ses_latejob", parentID: "ses_tracker", directory: "/wt/late", metadata: { manta: { internal: true } } };
  f.world.records.push({ id: "job_late", childSessionID: "ses_latejob", status: "done", agent: "agent-dev", rootJobId: "job_late_root", tracker: { itemId: "itm_2", labelId: "lbl_2", label: "L2", round: 3, dispatchId: "dsp_2", project: RONDA } });
  const { caller } = await f.host.caller("label", call(f, "label", "ses_latejob", { item: "itm_2", next: "L3", note: "verdict after the run" }));
  assert.deepEqual(caller, { kind: "duty", late: true, project: RONDA, scope: IN_RONDA, itemId: "itm_2", labelId: "lbl_2", round: 3, id: "dev", jobId: "job_late", filerKind: "agent", filerId: "dev", capKey: "job_late_root" });
  // a late session may close its round and nothing else: filing, commenting or asking is refused as before
  assert.match((await f.host.caller("file", call(f, "file", "ses_latejob", { title: "t", why: "w" }))).refused, /Your task has ended; you can still close your step with tracker_label/);
  // a session that never was a handler's gets nothing from this
  assert.match((await f.host.caller("label", call(f, "label", "ses_hidden", { item: "itm_2", note: "x" }))).refused, /isn't connected to the tracker/);
}));

test("a late tracker_label needs the verified calling agent to be the agent the round's task ran as, not only the session", () => run(async (f) => {
  f.world.sessions.ses_latejob = { id: "ses_latejob", parentID: "ses_tracker", directory: "/wt/late", metadata: { manta: { internal: true } } };
  f.world.records.push({ id: "job_late", childSessionID: "ses_latejob", status: "done", agent: "agent-dev", rootJobId: "job_late_root", tracker: { itemId: "itm_2", labelId: "lbl_2", label: "L2", round: 3, dispatchId: "dsp_2", project: RONDA } });
  const other = await f.host.caller("label", call(f, "label", "ses_latejob", { item: "itm_2", next: "L3", note: "x" }, { agent: "agent-scout" }));
  assert.equal(other.caller, undefined);
  assert.match(other.refused, /another agent/);
  const plain = await f.host.caller("label", call(f, "label", "ses_latejob", { item: "itm_2", next: "L3", note: "x" }, { agent: "build" }));
  assert.match(plain.refused, /another agent/);
  assert.equal((await f.host.caller("label", call(f, "label", "ses_latejob", { item: "itm_2", next: "L3", note: "x" }, { agent: "agent-dev" }))).caller.late, true);
}));

test("a handler that resumed in a new session: the retired session no longer closes its round, the current one does", () => run(async (f) => {
  f.world.sessions.ses_retired = { id: "ses_retired", parentID: "ses_tracker", directory: "/wt/late", metadata: { manta: { internal: true } } };
  f.world.sessions.ses_current = { id: "ses_current", parentID: "ses_tracker", directory: "/wt/late", metadata: { manta: { internal: true } } };
  // the job record carries the CURRENT attempt's session (a resume replaces it under the same job id)
  f.world.records.push({ id: "job_resumed", childSessionID: "ses_current", attempt: 2, status: "done", agent: "agent-dev", rootJobId: "job_resumed_root", tracker: { itemId: "itm_2", labelId: "lbl_2", label: "L2", round: 3, dispatchId: "dsp_2", project: RONDA } });
  assert.match((await f.host.caller("label", call(f, "label", "ses_retired", { item: "itm_2", next: "L3", note: "x" }))).refused, /isn't connected to the tracker/);
  assert.equal((await f.host.caller("label", call(f, "label", "ses_current", { item: "itm_2", next: "L3", note: "x" }))).caller.jobId, "job_resumed");
}));

// A finished task's record leaves the task list about a minute after the task ends; the tracker's own launch row stays. Fakes of both here.
const ROW = { dispatchId: "dsp_9", itemId: "itm_9", number: 9, project: RONDA, labelId: "lbl_9", round: 2, handler: "dev", jobId: "job_gone", state: "ended", open: true };
const rowOf = (patch = {}) => (sid) => (sid === "ses_pruned" ? { ...ROW, ...patch } : null);

test("a handler whose task record is gone from the task list still closes its own round, from the tracker's launch row: bound as the late handler", () => run(async (f) => {
  assert.equal(f.world.records.some((j) => j.childSessionID === "ses_pruned"), false, "no record of that task at all");
  const { caller } = await f.host.caller("label", call(f, "label", "ses_pruned", { item: "itm_9", next: "L3", note: "verdict" }));
  assert.deepEqual(caller, { kind: "duty", late: true, project: RONDA, scope: IN_RONDA, itemId: "itm_9", labelId: "lbl_9", round: 2, id: "dev", jobId: "job_gone", filerKind: "agent", filerId: "dev", capKey: "job_gone" });
}, { extra: { trackerRoundOf: rowOf() } }));

test("a launch row binds only its handler's own agent, its open round and a current session; anything else falls through or says why", () => run(async (f) => {
  const label = (agent) => f.host.caller("label", call(f, "label", "ses_pruned", { item: "itm_9", next: "L3", note: "x" }, { agent }));
  assert.match((await label("agent-scout")).refused, /another agent/);
  assert.match((await label("build")).refused, /another agent/);
  assert.equal((await label("agent-dev")).caller.late, true);
  // a session the row no longer names (a retry minted a new one), and one nothing names
  f.world.sessions.ses_retired = { id: "ses_retired", directory: "/wt/gone", metadata: { manta: { internal: true } } };
  assert.match((await f.host.caller("label", call(f, "label", "ses_retired", { item: "itm_9", next: "L3", note: "x" }))).refused, /isn't connected to the tracker/);
}, { extra: { trackerRoundOf: rowOf() } }));

test("a launch row whose round is closed, or that Manta handled, doesn't bind: the call falls through to the other checks", async () => {
  for (const patch of [{ open: false }, { handler: "manta" }, { handler: null }]) {
    await run(async (f) => {
      f.world.sessions.ses_pruned = { id: "ses_pruned", directory: "/wt/gone", metadata: { manta: { internal: true } } };
      const out = await f.host.caller("label", call(f, "label", "ses_pruned", { item: "itm_9", next: "L3", note: "x" }));
      assert.equal(out.caller, undefined, JSON.stringify(patch));
      assert.match(out.refused, /isn't connected to the tracker/);
    }, { extra: { trackerRoundOf: rowOf(patch) } });
  }
});

test("an ended handler's other tools are refused with a sentence that says its task ended and what it can still do; a call that doesn't match a live tool call says that, never 'isn't connected'", () => run(async (f) => {
  for (const op of ["file", "comment", "set"]) {
    const out = await f.host.caller(op, call(f, op, "ses_pruned", { item: "itm_9", text: "t" }));
    assert.match(out.refused, /^Your task for #9 has ended; you can still close your step with tracker_label/, op);
  }
  const body = call(f, "label", "ses_pruned", { item: "itm_9", next: "L3", note: "x" });
  const changed = (await f.host.caller("label", { ...body, note: "changed after the fact" })).refused;
  assert.match(changed, /couldn't be matched to a live tool call/);
  assert.doesNotMatch(changed, /isn't connected/);
  const used = (await f.host.caller("label", body)).caller;
  assert.equal(used.late, true);
  assert.match((await f.host.caller("label", body)).refused, /couldn't be matched to a live tool call/, "a call is used once");
  assert.match((await f.host.caller("label", { sessionID: "ses_pruned", note: "x" })).refused, /couldn't be matched to a live tool call/, "no message and call ids");
}, { extra: { trackerRoundOf: rowOf() } }));

test("an ended handler whose task record is kept can still read the tracker, with its round open or closed; writing stays refused", async () => {
  for (const open of [true, false]) {
    await run(async (f) => {
      f.world.sessions.ses_pruned = { id: "ses_pruned", directory: f.folders[RONDA] };
      f.world.records.push({ id: "job_gone", childSessionID: "ses_pruned", status: "done", agent: "agent-dev", rootJobId: "job_gone", tracker: { itemId: "itm_9", labelId: "lbl_9", label: "L2", round: 2, dispatchId: "dsp_9", project: RONDA } });
      const read = await f.host.caller("read", call(f, "read", "ses_pruned", { item: "itm_9" }));
      assert.equal(read.refused, undefined, `round open: ${open}`);
      assert.deepEqual(read.caller, { kind: "filer", project: RONDA, scope: IN_RONDA, filerKind: "agent", filerId: "dev" }, `round open: ${open}`);
      for (const op of ["file", "comment", "set"]) {
        assert.match((await f.host.caller(op, call(f, op, "ses_pruned", { item: "itm_9", text: "t" }))).refused, /Your task has ended/, op);
      }
    }, { extra: { trackerRoundOf: rowOf({ open }) } });
  }
});

test("every refusal is logged once with the tool, the session and which check refused", async () => {
  const lines = [];
  await run(async (f) => {
    await f.host.caller("label", { ...call(f, "label", "ses_pruned", { item: "itm_9", note: "x" }), note: "changed" });
    await f.host.caller("file", call(f, "file", "ses_pruned", { title: "t", why: "w" }));
    await f.host.caller("label", call(f, "label", "ses_pruned", { item: "itm_9", note: "x" }, { agent: "agent-scout" }));
    await f.host.caller("file", call(f, "file", "ses_hidden", { title: "t", why: "w" }));
    await f.host.caller("label", call(f, "label", "ses_pruned", { item: "itm_9", note: "x" })); // accepted: no line
    assert.equal(lines.length, 4);
    assert.match(lines[0], /tracker_label.*ses_pruned.*arguments-differ/);
    assert.match(lines[1], /tracker_file.*ses_pruned.*task-ended/);
    assert.match(lines[2], /tracker_label.*ses_pruned.*another-agent/);
    assert.match(lines[3], /tracker_file.*ses_hidden.*session-not-known-to-the-tracker/);
  }, { extra: { trackerRoundOf: rowOf(), log: { warn: (m) => lines.push(m) } } });
});

test("with the real tracker engine: a handler whose task record was pruned closes its round with the next label, once, and a retired session cannot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agents-tracker-late-"));
  const clock = { now: 1_800_000_000_000 };
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => clock.now });
  const launches = [];
  const tracker = createTrackerEngine({
    requestStore: store, now: () => clock.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    setup: async () => ({ labels: [{ name: "L1", handlers: ["h1"], next: ["L2"], oneAtATime: false }, { name: "L2", handlers: ["h1"], next: [], oneAtATime: false }], rules: [] }),
    capabilities: async () => [{ slug: "h1", duties: ["handle L1", "handle L2"] }], hasSeat: async () => true,
    ensureTrackerSession: async (_p, existing) => existing ?? "ses_tracker", launch: async (spec) => (launches.push(spec), { ok: true }), jobById: async () => null,
    ask: async () => ({ ok: false, code: "budget" }),
  });
  try {
    await run(async (f) => {
      const you = { kind: "you", id: "user", project: RONDA };
      const id = (await tracker.file(you, { title: "Fix the table", why: "w" })).item.id;
      await tracker.label(you, { item: id, add: ["L1"], note: "n" });
      await tracker.dispatchDue();
      const spec = launches[0];
      await tracker.jobEnded({ id: spec.ids.jobId, status: "done", tracker: spec.tracker });
      assert.equal(f.world.records.some((j) => j.childSessionID === spec.ids.childSessionId), false, "the task list holds nothing about this task");
      f.world.sessions[spec.ids.childSessionId] = { id: spec.ids.childSessionId, directory: "/wt/gone", metadata: { manta: { internal: true } } };
      const asked = await f.host.caller("label", call(f, "label", spec.ids.childSessionId, { item: id, next: "L2", note: "verdict" }, { agent: "agent-h1" }));
      assert.equal(asked.caller.late, true);
      await tracker.label(asked.caller, { item: id, next: "L2", note: "verdict" });
      assert.deepEqual(tracker.item(id).labels.map((l) => l.name), ["L2"], "L1 closed, L2 added");
      // the round is closed now: the same session has nothing left to say
      assert.match((await f.host.caller("label", call(f, "label", spec.ids.childSessionId, { item: id, next: "L2", note: "again" }, { agent: "agent-h1" }))).refused, /isn't connected to the tracker/);
    }, { extra: { trackerRoundOf: (sid) => tracker.roundOfSession(sid) } });
  } finally {
    tracker.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the follow-up send treats OpenCode's 'already there' as delivered and any other refusal as a failure; its arrival is read strictly", async () => {
  const posted = [];
  const asked = [];
  const g = await fixture({
    oc: {
      readMessageStrict: async (sid, mid) => (asked.push([sid, mid]), { state: mid.startsWith("msg_here") || mid === "msg_done" || mid === "msg_aborted" ? "found" : mid === "msg_gone" ? "missing" : "unknown" }),
      // the session's newest messages: one assistant reply is finished and answers msg_done, another is still running for msg_here_running
      listMessages: async () => [
        { info: { role: "user", id: "msg_done" }, parts: [] },
        { info: { role: "assistant", parentID: "msg_done", time: { created: 1, completed: 2 } }, parts: [] },
        { info: { role: "user", id: "msg_here_running" }, parts: [] },
        { info: { role: "assistant", parentID: "msg_here_running", time: { created: 3 } }, parts: [] },
        { info: { role: "user", id: "msg_aborted" }, parts: [] },
        { info: { role: "assistant", parentID: "msg_aborted", time: { created: 4 }, error: { name: "MessageAbortedError" } }, parts: [] },
      ],
    },
    extra: { postPrompt: async (i) => { posted.push(i); if (i.messageID === "msg_dup") throw Object.assign(new Error("exists"), { status: 409 }); if (i.messageID === "msg_bad") throw Object.assign(new Error("down"), { status: 500 }); } },
  });
  try {
    await g.host.nudge({ sessionId: "ses_a", messageId: "msg_dup", text: "t", itemId: "itm_9" });
    assert.deepEqual([posted[0].origin, posted[0].sourceRef], ["tracker", "itm_9"], "the follow-up is the tracker's message too");
    await assert.rejects(g.host.nudge({ sessionId: "ses_a", messageId: "msg_bad", text: "t" }), /down/);
    assert.deepEqual(posted.map((p) => [p.sessionId, p.messageID, p.delivery]), [["ses_a", "msg_dup", "queue"], ["ses_a", "msg_bad", "queue"]]);
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_here" }), "found", "in the session, no reply to it at all");
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_here_running" }), "found", "a reply that has not finished is not an ended turn");
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_done" }), "answered", "its turn produced a finished reply");
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_aborted" }), "answered", "a reply that ended in an error (an aborted turn) is an ended turn too");
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_gone" }), "missing");
    assert.equal(await g.host.nudgeState({ sessionId: "ses_a", messageId: "msg_x" }), "unknown");
    assert.deepEqual(asked[0], ["ses_a", "msg_here"]);
  } finally { await g.cleanup(); }
});

test("any other task, a routine run and an agent's own conversation call as filers; a task's cap follows its root, a run's its run", () => run(async (f) => {
  const job = await f.host.caller("file", call(f, "file", "ses_job", { title: "t", why: "w" }));
  assert.deepEqual(job.caller, { kind: "filer", project: RONDA, scope: IN_RONDA, filerKind: "agent", filerId: "dev", jobId: "job_plain", capKey: "job_root" });
  const routine = await f.host.caller("file", call(f, "file", "ses_run", { title: "t", why: "w" }));
  assert.deepEqual(routine.caller, { kind: "filer", project: RONDA, scope: IN_RONDA, filerKind: "routine", filerId: "rt_1", runId: "run_1", capKey: "run_1" });
}));

test("a lead's chat turn answering a message a person typed is the user's own call; any other turn of the lead is the project's lead, not a filer", () => run(async (f) => {
  const asked = await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "high" }, { agent: "build", parentID: "msg_user_7" }));
  assert.deepEqual(asked.caller, { kind: "you", project: RONDA, scope: IN_RONDA, id: "user", sourceMessageId: "msg_user_7", principal: "build" }, "the verified source message and assistant are kept");
  f.world.human = false; // a scheduled prompt, a peer's message: nobody typed this
  const scheduled = await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "high" }, { agent: "build" }));
  assert.deepEqual(scheduled.caller, { kind: "lead", project: RONDA, scope: IN_RONDA, id: "manta", filerKind: "agent", filerId: "manta", sourceMessageId: "msg_user", principal: "build" });
}));

test("a lead turn answering what Manta sent in the user's place (a settled question) is the project's lead with the lead's rights, never the user; a person's own answer is the user", async () => {
  const records = { msg_answer: { origin: "user", sessionID: "ses_lead" }, msg_settled: { origin: "settled", sessionID: "ses_lead" } };
  const f = await fixture({ extra: { isUserAuthored: createIsUserAuthored({ getRecord: (id) => records[id] ?? null }) } });
  try {
    const settled = (await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", state: "done" }, { agent: "build", parentID: "msg_settled" }))).caller;
    assert.deepEqual([settled.kind, settled.id], ["lead", "manta"]);
    assert.equal(can(settled.kind, "undo-settle"), false, "the settled turn can't undo a settlement");
    const answered = (await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", state: "done" }, { agent: "build", parentID: "msg_answer" }))).caller;
    assert.equal(answered.kind, "you");
  } finally { await f.cleanup(); }
});

test("the user's words reach tracker_duty as the user's own call; any other turn is the lead's, which has no say over duties", () => run(async (f) => {
  const asked = await f.host.caller("duty", call(f, "duty", "ses_lead", { duty: "chase", agent: "dev" }, { agent: "build", parentID: "msg_user_9" }));
  assert.deepEqual(asked.caller, { kind: "you", project: RONDA, scope: IN_RONDA, id: "user", sourceMessageId: "msg_user_9", principal: "build" });
  f.world.human = false;
  assert.equal((await f.host.caller("duty", call(f, "duty", "ses_lead", { duty: "chase", agent: "dev" }, { agent: "build" }))).caller.kind, "lead");
}));

test("a call that is not the live running tool call with the same arguments is refused, and so is a session the tracker doesn't know", () => run(async (f) => {
  const body = call(f, "file", "ses_lead", { title: "t", why: "w" }, { agent: "build" });
  assert.match((await f.host.caller("file", { ...body, title: "changed after the fact" })).refused, /./);
  assert.match((await f.host.caller("file", call(f, "file", "ses_hidden", { title: "t", why: "w" }))).refused, /isn't connected to the tracker/);
  assert.match((await f.host.caller("file", call(f, "file", "ses_nowhere", { title: "t", why: "w" }))).refused, /./);
  assert.match((await f.host.caller("file", { sessionID: "ses_lead", title: "t", why: "w" })).refused, /./, "no message and call ids");
  const again = await f.host.caller("file", body);
  assert.equal(again.caller.kind, "you");
  assert.match((await f.host.caller("file", body)).refused, /./, "a call is used once");
}));

test("the tracker launch starts the handler under the project's tracker conversation with the minted ids, keeps the result out of that conversation, and carries the item's ref", () => run(async (f) => {
  const spec = { handler: "dev", project: RONDA, label: { id: "lbl_1", name: "L1" }, number: 7, title: "Fix the table", prompt: "You are handling L1 on #7", ids: PREMINT, trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA } };
  const out = await f.host.launch(spec);
  assert.deepEqual(out, { ok: true, jobId: PREMINT.jobId });
  const [started] = f.world.started;
  assert.deepEqual(started.premint, PREMINT);
  assert.deepEqual(started.tracker, spec.tracker);
  assert.equal(started.parentSessionID, "ses_tracker");
  assert.equal(started.parentDirectory, f.folders[RONDA]);
  assert.equal(started.deliverResult, false);
  assert.equal(started.knowledgeProject, RONDA);
  assert.equal(started.isolation, "worktree");
  assert.match(started.prompt, /You are handling L1 on #7/);
}));

const CUT_SPEC = { handler: "dev", project: RONDA, label: { id: "lbl_1", name: "L1" }, number: 7, title: "t", prompt: "You are handling L1 on #7", ids: PREMINT, resume: "job_cut", trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA } };
/** The record of a run of the same step that was cut off half way, its session still there. */
function cutRun(f, patch = {}) {
  const job = { id: "job_cut", status: "failed", agent: "agent-dev", childSessionID: "ses_cut", parentSessionID: "ses_tracker", submittedAt: 1, worktree: "/wt/cut", branch: "agent/dev/cut", baseSha: "a".repeat(40), endHead: "b".repeat(40), autonomyKey: policyKey(f.world.policy), ...patch };
  f.world.records.push(job);
  f.world.sessions.ses_cut = { id: "ses_cut", directory: "/wt/cut" };
  f.world.continued = [];
  return job;
}

test("a launch that follows a cut-off run goes on in that run's session and branch, under the new ids", () => run(async (f) => {
  cutRun(f);
  const out = await f.host.launch(CUT_SPEC);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(f.world.started.length, 0, "no second branch");
  const [c] = f.world.continued;
  assert.equal(c.id, "job_cut");
  assert.equal(c.sessionID, "ses_tracker");
  assert.deepEqual(c.premint, PREMINT);
  assert.equal(c.messageID, PREMINT.launchMessageId);
  assert.deepEqual(c.tracker, CUT_SPEC.tracker);
  assert.match(c.prompt, /You are handling L1 on #7/);
  assert.match(c.prompt, /cut off/);
}));

test("when the cut-off run's session can't be used again, the new task starts from its branch; a run that left no commit starts afresh", () => run(async (f) => {
  cutRun(f, { autonomyKey: "older settings" });
  assert.equal((await f.host.launch(CUT_SPEC)).ok, true);
  assert.equal(f.world.continued.length, 0);
  assert.equal(f.world.started[0].base, "agent/dev/cut");
  assert.match(f.world.started[0].prompt, /agent\/dev\/cut|earlier run/);
  Object.assign(f.world.records.at(-1), { endHead: "a".repeat(40) });
  assert.equal((await f.host.launch({ ...CUT_SPEC, ids: { ...PREMINT, jobId: "job_55555555-eeee" } })).ok, true);
  assert.equal(f.world.started[1].base, undefined);
}));

test("a launch that follows a cut-off run and was already made is not made twice", () => run(async (f) => {
  cutRun(f);
  f.world.records.push({ id: PREMINT.jobId, status: "running" });
  assert.equal((await f.host.launch(CUT_SPEC)).code, "ALREADY_STARTED");
  assert.equal(f.world.continued.length + f.world.started.length, 0);
}));

const ROUND_SPEC = { ...CUT_SPEC, round: 2, resume: "job_cut", earlier: { jobId: "job_cut", commitSha: "b".repeat(40) } };

test("a fix round goes on in the finished task of the earlier round: same session and branch", () => run(async (f) => {
  cutRun(f, { status: "done" });
  const out = await f.host.launch(ROUND_SPEC);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(f.world.started.length, 0, "no second branch");
  const [c] = f.world.continued;
  assert.equal(c.id, "job_cut");
  assert.match(c.prompt, /You are handling L1 on #7/);
  assert.match(c.prompt, /new round/);
  assert.doesNotMatch(c.prompt, /cut off/);
}));

test("a fix round goes on in the newest run of that task, when it was continued after it ended", () => run(async (f) => {
  cutRun(f, { status: "done", supersededBy: "job_answered" });
  f.world.records.push({ ...f.world.records.at(-1), id: "job_answered", supersededBy: undefined });
  assert.equal((await f.host.launch(ROUND_SPEC)).ok, true);
  assert.equal(f.world.continued[0].id, "job_answered");
}));

test("a fix round whose earlier task can't be continued starts from its commits: the branch while the record is kept, else the recorded commit", () => run(async (f) => {
  // another agent holds the step now
  cutRun(f, { status: "done", agent: "agent-scout" });
  assert.equal((await f.host.launch(ROUND_SPEC)).ok, true);
  assert.equal(f.world.continued.length, 0);
  assert.equal(f.world.started[0].base, "agent/dev/cut");
  assert.match(f.world.started[0].prompt, /earlier round/);
  // the record was dropped with age
  f.world.records.length = 0;
  assert.equal((await f.host.launch({ ...ROUND_SPEC, ids: { ...PREMINT, jobId: "job_55555555-eeee" } })).ok, true);
  assert.equal(f.world.started[1].base, "b".repeat(40));
  assert.match(f.world.started[1].prompt, /earlier round/);
}));

test("a fix round never revives a run the user stopped: a new task starts from the earlier round's commit, not from the stopped branch", () => run(async (f) => {
  cutRun(f, { status: "done", supersededBy: "job_stopped" });
  f.world.records.push({ ...f.world.records.at(-1), id: "job_stopped", status: "stopped", supersededBy: undefined, endHead: "c".repeat(40) });
  assert.equal((await f.host.launch(ROUND_SPEC)).ok, true);
  assert.equal(f.world.continued.length, 0);
  assert.equal(f.world.started[0].base, "b".repeat(40));
}));

test("a fix round whose folder can't be made again starts a new task from its branch; any other refusal waits", () => run(async (f) => {
  cutRun(f, { status: "done" });
  f.world.continueResult = { ok: false, status: 409, error: "that job's session is busy" };
  assert.equal((await f.host.launch(ROUND_SPEC)).ok, false);
  assert.equal(f.world.started.length, 0);
  f.world.continueResult = { ok: false, status: 409, code: "NO_FOLDER", error: "couldn't put that job's worktree back" };
  assert.equal((await f.host.launch(ROUND_SPEC)).ok, true);
  assert.equal(f.world.started[0].base, "agent/dev/cut");
}));

test("two rounds in one session: after the task ended, its tracker_label is the newest round's", () => run(async (f) => {
  f.world.sessions.ses_latejob = { id: "ses_latejob", parentID: "ses_tracker", directory: "/wt/late", metadata: { manta: { internal: true } } };
  const round = (id, n) => ({ id, childSessionID: "ses_latejob", status: "done", agent: "agent-dev", rootJobId: "job_r1", tracker: { itemId: "itm_2", labelId: "lbl_2", label: "L2", round: n, dispatchId: `dsp_${n}`, project: RONDA } });
  f.world.records.push(round("job_r1", 1), round("job_r2", 2));
  const { caller } = await f.host.caller("label", call(f, "label", "ses_latejob", { item: "itm_2", next: "L3", note: "x" }, { agent: "agent-dev" }));
  assert.deepEqual([caller.round, caller.jobId], [2, "job_r2"]);
}));

test("a launch the user declined says so; a launch that names an existing task keeps its code; a handler that isn't an agent is refused", () => run(async (f) => {
  const spec = { handler: "dev", project: RONDA, label: { id: "lbl_1", name: "L1" }, number: 7, title: "t", prompt: "p", ids: PREMINT, trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA } };
  f.world.approval = "declined";
  assert.deepEqual(await f.host.launch(spec), { ok: false, code: "DECLINED", error: 'The user declined the task for "L1" on #7' });
  f.world.approval = "approve";
  f.world.startResult = { ok: false, code: "ALREADY_STARTED", error: "a task with these ids already exists" };
  assert.equal((await f.host.launch(spec)).code, "ALREADY_STARTED");
  f.world.startResult = { ok: false, error: CAP_ERROR };
  assert.equal((await f.host.launch(spec)).ok, false);
  assert.match((await f.host.launch({ ...spec, handler: "nobody" })).error, /No agent named @nobody/);
  assert.match((await f.host.launch({ ...spec, handler: "manta" })).error, /No agent named @manta/);
  assert.match((await f.host.launch({ ...spec, project: "unknown-project" })).error, /./);
}));

test("\"You\" needs the verified human turn AND the lead's own assistant: another assistant in the same chat, a mentioned agent or a script's session is a filer", () => run(async (f) => {
  for (const agent of ["build", "plan", "manta-plan"]) {
    assert.equal((await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "low" }, { agent }))).caller.kind, "you", agent);
  }
  // not the lead: never Manta's identity (which may close what Manta filed and clear what Manta held); a team agent is itself, any other assistant has none
  for (const [agent, id] of [["agent-dev", "dev"], ["agent-scout", "scout"], ["general", undefined], ["explore", undefined], ["title", undefined], ["", undefined], ["someone-else", undefined]]) {
    const { caller } = await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "low" }, { agent }));
    assert.deepEqual([caller.kind, caller.filerKind, caller.filerId], ["filer", "agent", id], `"${agent}" is not the lead`);
  }
  // the lead's own assistant on a turn nobody typed (a scheduled prompt, a task's result) is still Manta, as the project's lead (never "you")
  f.world.human = false;
  const auto = (await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "low" }, { agent: "build" }))).caller;
  assert.deepEqual([auto.kind, auto.filerId, auto.project], ["lead", "manta", RONDA]);
  // …and another assistant in that chat on such a turn is still only a filer
  assert.equal((await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "low" }, { agent: "agent-dev" }))).caller.kind, "filer");
  // a task's or a routine run's session never gets it, whatever assistant answers there
  f.world.human = true;
  for (const sid of ["ses_job", "ses_run"]) assert.equal((await f.host.caller("set", call(f, "set", sid, { item: "#1", priority: "low" }, { agent: "build" }))).caller.kind, "filer", sid);
}));

test("a seat is membership of a project: the same agent holds one in a project and not in another; capabilities and duties are per project", () => run(async (f) => {
  await seat(f, "dev", RONDA);
  assert.equal(await f.host.hasSeat(RONDA, "dev"), true);
  assert.equal(await f.host.hasSeat("other-project-0123456789", "dev"), false, "a seat in one project is none in another");
  assert.equal(await f.host.hasSeat(RONDA, "scout"), false, "no seat file: not a member");
  await seat(f, "scout", "other-project-0123456789");
  assert.equal(await f.host.hasSeat("other-project-0123456789", "scout"), true);
  for (const slug of ["manta", "architect", "nobody"]) { await seat(f, slug, RONDA).catch(() => {}); assert.equal(await f.host.hasSeat(RONDA, slug), false, slug); }
  // what each says it can take counts only where it is seated
  const dev = join(f.root, "dev", "agent.md");
  await writeFile(dev, (await readFile(dev, "utf-8")).replace("isolation: worktree\n", "isolation: worktree\ntracker_duties: sort, handle some label\n"));
  assert.deepEqual((await f.host.capabilities(RONDA)).map(({ slug, duties }) => ({ slug, duties })), [{ slug: "dev", duties: ["sort", "handle some label"] }]);
  // where it is seated an agent is offered whether or not it says anything (the tracker reads its description then); a seat elsewhere counts elsewhere only
  assert.deepEqual((await f.host.capabilities("other-project-0123456789")).map(({ slug, duties }) => ({ slug, duties })), [{ slug: "scout", duties: [] }]);
}));

test("the merge setting is read from the user's own autonomy settings; unreadable is none", async () => {
  await run(async (f) => {
    assert.equal(await f.host.mantaDecision(), "ask");
    f.world.policy = MODES.autonomous;
    assert.equal(await f.host.mantaDecision(), "auto");
  });
});

test("agent-only work waits when the background budget says no and starts when it says yes; a person's work never asks the budget", async () => {
  const asked = [];
  let verdict = { ok: false, reason: "level-cap" };
  await run(async (f) => {
    const spec = { handler: "dev", project: RONDA, label: { id: "lbl_1", name: "L1" }, number: 7, title: "t", prompt: "p", ids: PREMINT, trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA } };
    const waiting = await f.host.launch({ ...spec, background: true });
    assert.deepEqual([waiting.ok, waiting.code], [false, "BUDGET"]);
    assert.equal(f.world.started.length, 0, "nothing started");
    assert.deepEqual(await f.host.launch({ ...spec, background: false }).then((r) => r.ok), true, "a person's work follows ordinary admission");
    assert.equal(asked.length, 1, "and never asks the budget");
    assert.equal(asked[0].workType, "tracker-task", "a tracker task is asked as its own work type, not as an Architect trial");
    f.world.started.length = 0;
    verdict = { ok: true };
    assert.equal((await f.host.launch({ ...spec, background: true, ids: { ...PREMINT, jobId: "job_55555555-eeee", childSessionId: "ses_66666666-ffff" } })).ok, true);
  }, { gate: { check: async (q) => { asked.push(q); return verdict; } } });
});

test("A1.3 a handoff that names an item the project doesn't have is refused before anything starts; a known one reaches the launch as the item the task is for", async () => {
  const asked = [];
  let down = false;
  await run(async (f) => {
    const hand = (over = {}) => {
      const input = { agent: "dev", title: "Fix it", brief: "Fix the table", item: "#3", ...over };
      const body = call(f, "handoff", "ses_lead", input, { agent: "build" });
      f.world.messages.ses_lead.at(-1).parts[0].tool = "agent_handoff";
      return { ...body };
    };
    const refused = await f.engine.handoff(hand({ item: "9" }));
    assert.deepEqual([refused.ok, refused.error], [false, "No item #9 in this project. Pass an existing item, or none and the box will file one."]);
    assert.equal(f.world.started.length, 0, "no job record is created");
    const ok = await f.engine.handoff(hand());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(f.world.started.at(-1).itemRef, { item: "#3", project: RONDA });
    assert.deepEqual(asked, [["9", RONDA], ["#3", RONDA]]);
    const plain = await f.engine.handoff(hand({ item: undefined }));
    assert.equal(plain.ok, true);
    assert.equal("itemRef" in f.world.started.at(-1), false, "no item named: the box picks one when the run is bound");
    down = true;
    const unreadable = await f.engine.handoff(hand());
    assert.equal(unreadable.ok, true, "a tracker that can't be read never stops the task");
  }, { hasItem: ({ item, project }) => { asked.push([item, project]); if (down) throw new Error("the tracker is down"); return item === "#3"; } });
});

test("tracker_duties: sort, chase and handle <label name>; anything else is refused, in a file and in a draft", () => {
  assert.deepEqual(parseTrackerDuties("sort, handle needs build,sort"), { ok: true, value: "sort, handle needs build", tokens: ["sort", "handle needs build"] });
  assert.match(parseTrackerDuties("sort, review").error, /"review" isn't a duty/);
  assert.match(parseTrackerDuties("handle").error, /isn't a duty/);
  const md = "---\nname: A\ndescription: d\ntracker_duties: \"handle some label\"\n---\nBody\n";
  assert.equal(parseAgentMd(md).meta.trackerDuties, "handle some label");
  assert.equal(parseAgentMd(md.replace("handle some label", "wander")).ok, false);
  assert.equal(parseAgentMd(md.replace(/tracker_duties.*\n/, "")).meta.trackerDuties, null);
  assert.deepEqual(checkDraft({ trackerDuties: "sort, chase" }, { create: false }), { fields: { trackerDuties: "sort, chase" } });
  assert.match(checkDraft({ trackerDuties: "sort, nonsense" }, { create: false }).error, /isn't a duty/);
  assert.deepEqual(checkDraft({ trackerDuties: null }, { create: false }), { fields: { trackerDuties: null } });
  assert.match(checkDraft({ trackerDuties: "sort,".padEnd(201, "x") }, { create: false }).error, /200/);
  const built = buildCreateMd({ name: "A", description: "d", isolation: "none", instructions: "Do it.", trackerDuties: "chase" });
  assert.equal(built.meta.trackerDuties, "chase");
  const edited = editAgentMd(built.after, { trackerDuties: "sort" });
  assert.equal(edited.meta.trackerDuties, "sort");
  assert.equal(editAgentMd(edited.after, { trackerDuties: null }).meta.trackerDuties, null);
});

// ---------------------------------------------------------------------------
// round 2
// ---------------------------------------------------------------------------
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const commit = (cwd, file, text, msg) => { writeFileSync(join(cwd, file), text); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", msg); return git(cwd, "rev-parse", "HEAD"); };

test("the landed check wants the RECORDED version in the verified default branch: merged, or squashed after the branch was cleaned up; a deleted unmerged branch, a checkout of the topic branch or no default branch prove nothing", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    commit(repo, "a.txt", "one\n", "base");
    const landed = (versions) => f.host.landed(RONDA, versions.map((v) => ({ directory: repo, branch: null, ...v })));
    // merged as it is: an ancestor of main
    git(repo, "checkout", "-qb", "topic-merged");
    const merged = commit(repo, "m.txt", "m\n", "merged work");
    git(repo, "checkout", "-q", "main"); git(repo, "merge", "-q", "--no-ff", "-m", "merge", "topic-merged");
    // squashed, then the topic branch deleted (two commits, one equivalent patch on main)
    git(repo, "checkout", "-qb", "topic-squashed");
    commit(repo, "s.txt", "s1\n", "part one");
    const squashed = commit(repo, "s.txt", "s1\ns2\n", "part two");
    git(repo, "checkout", "-q", "main"); git(repo, "merge", "-q", "--squash", "topic-squashed"); git(repo, "commit", "-qm", "squash of topic-squashed");
    git(repo, "branch", "-D", "topic-squashed");
    // abandoned: the branch deleted, never merged
    git(repo, "checkout", "-qb", "topic-abandoned");
    const abandoned = commit(repo, "x.txt", "x\n", "abandoned work");
    git(repo, "checkout", "-q", "main");
    assert.equal(await landed([{ commitSha: merged }]), true, "merged");
    assert.equal(await landed([{ commitSha: squashed, branch: "topic-squashed" }]), true, "squash-merged after the branch was cleaned up");
    assert.equal(await landed([{ commitSha: abandoned, branch: "topic-abandoned" }]), false, "an unmerged change whose branch was deleted is not landed");
    assert.equal(await landed([{ commitSha: merged }, { commitSha: abandoned }]), false, "every version must have landed");
    // a checkout of the topic branch is not the default branch
    git(repo, "checkout", "-q", "topic-abandoned");
    assert.equal(await landed([{ commitSha: abandoned }]), false, "HEAD on the topic branch proves nothing");
    git(repo, "checkout", "-q", "main");
    // no default branch that can be told: nothing is landed
    git(repo, "branch", "-m", "main", "trunk");
    assert.equal(await landed([{ commitSha: merged }]), false);
    assert.equal(await landed([{ commitSha: "not-a-sha", directory: repo }]), false);
    assert.equal(await landed([]), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 0 } }));

/** A clone of a bare remote in `dir`, one commit on the verified default `main`, checked out on a new `topic` branch. */
function cloneOnTopic(dir) {
  const origin = join(dir, "origin.git"), repo = join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, repo);
  commit(repo, "a.txt", "one\n", "base"); git(repo, "branch", "-M", "main"); git(repo, "push", "-q", "-u", "origin", "main"); git(repo, "remote", "set-head", "origin", "main");
  git(repo, "checkout", "-qb", "topic");
  return repo;
}

test("the remote's default branch is the one that counts when there is a remote", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-remote-"));
  try {
    const repo = cloneOnTopic(dir);
    const tip = commit(repo, "t.txt", "t\n", "topic work");
    // local main has it, the remote's main does not: not landed where it counts
    git(repo, "checkout", "-q", "main"); git(repo, "merge", "-q", "--ff-only", "topic");
    assert.equal(await f.host.landed(RONDA, [{ directory: repo, commitSha: tip }]), false);
    git(repo, "push", "-q", "origin", "main"); git(repo, "fetch", "-q");
    assert.equal(await f.host.landed(RONDA, [{ directory: repo, commitSha: tip }]), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 0 } }));

test("with a remote whose default branch can't be verified nothing counts as landed, whatever the local branch holds; a repository with no remote still uses its one local main", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-unverified-"));
  try {
    const origin = join(dir, "origin.git"), repo = join(dir, "repo");
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    mkdirSync(repo);
    // `git init`, then `git remote add` and a push: origin/HEAD is never set
    git(repo, "init", "-q", "-b", "main");
    commit(repo, "a.txt", "one\n", "base");
    git(repo, "remote", "add", "origin", origin); git(repo, "push", "-q", "-u", "origin", "main");
    const local = commit(repo, "l.txt", "l\n", "committed here, never published");
    assert.equal(await f.host.landed(RONDA, [{ directory: repo, commitSha: local }]), false, "an unpublished commit on the local main is not landed");
    git(repo, "push", "-q", "origin", "main");
    assert.equal(await f.host.landed(RONDA, [{ directory: repo, commitSha: local }]), false, "even a published one waits while the remote's default branch is unverified");
    git(repo, "remote", "set-head", "origin", "main");
    assert.equal(await f.host.landed(RONDA, [{ directory: repo, commitSha: local }]), true, "verified: landed");
    // a remote whose recorded default no longer exists is unverified too, not a reason to read the local branch
    const gone = join(dir, "gone");
    mkdirSync(gone);
    git(gone, "init", "-q", "-b", "main");
    const base = commit(gone, "a.txt", "one\n", "base");
    git(gone, "remote", "add", "origin", origin);
    git(gone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    assert.equal(await f.host.landed(RONDA, [{ directory: gone, commitSha: base }]), false);
    // no remote at all: the one local main is the default
    const solo = join(dir, "solo");
    mkdirSync(solo);
    git(solo, "init", "-q", "-b", "main");
    const only = commit(solo, "a.txt", "one\n", "base");
    assert.equal(await f.host.landed(RONDA, [{ directory: solo, commitSha: only }]), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 0 } }));

test("with answers kept (recheck > 0): an item with two versions is not closed on a kept 'landed' for one version once the default branch no longer holds it", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-kept-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const base = commit(repo, "a.txt", "one\n", "base");
    const landed = (...shas) => f.host.landed(RONDA, shas.map((commitSha) => ({ directory: repo, branch: null, commitSha })));
    git(repo, "checkout", "-qb", "topic-a");
    const a = commit(repo, "a2.txt", "a\n", "version A");
    git(repo, "checkout", "-q", "main"); git(repo, "merge", "-q", "--no-ff", "-m", "merge A", "topic-a");
    assert.equal(await landed(a), true, "A landed (now kept)");
    git(repo, "checkout", "-qb", "topic-b", base);
    const b = commit(repo, "b.txt", "b\n", "version B");
    // the default branch is rewound (a force-push): A is no longer on it; then B lands
    git(repo, "checkout", "-q", "main"); git(repo, "reset", "-q", "--hard", base); git(repo, "merge", "-q", "--no-ff", "-m", "merge B", "topic-b");
    git(repo, "branch", "-D", "topic-a");
    assert.equal(await landed(a, b), false, "B landed, but the kept answer for A is read again and A is not on the default branch");
    assert.equal(await landed(b), true, "B alone is landed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 60_000 } }));

/** The git processes `fn` starts from this process (what the box pays for on its main thread), by their first words after the leading `-c <setting>` and `-C <dir>`. */
async function gitSpawnsDuring(fn) {
  const seen = [];
  const onSpawn = ({ process: child }) => queueMicrotask(() => {
    if (child.spawnfile !== "git") return;
    let at = 1;
    while (child.spawnargs[at] === "-c" || child.spawnargs[at] === "-C") at += 2;
    seen.push(child.spawnargs.slice(at).join(" "));
  });
  subscribe("child_process", onSpawn);
  try { await fn(); } finally { unsubscribe("child_process", onSpawn); }
  return seen;
}

test("a commit found not landed is asked about once per default-branch TIP: the same tip costs one git call, a moved tip a full check, and landing on the new tip ships it", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-tip-"));
  try {
    const repo = cloneOnTopic(dir);
    const work = commit(repo, "t.txt", "t\n", "topic work");
    const other = commit(repo, "u.txt", "u\n", "more topic work");
    git(repo, "checkout", "-q", "main");
    const landed = (shas, pass) => f.host.landed(RONDA, shas.map((commitSha) => ({ directory: repo, branch: null, commitSha })), pass);
    let answer;
    const first = await gitSpawnsDuring(async () => { answer = await landed([work]); });
    assert.equal(answer, false);
    assert.ok(first.length > 1, `the first ask checks fully: ${first.join(" | ")}`);
    const again = await gitSpawnsDuring(async () => { answer = await landed([work]); });
    assert.equal(answer, false);
    assert.equal(again.length, 1, `the same tip: only the tip is read (${again.join(" | ")})`);
    // two items of one pass share the tip read: the second commit is checked fully, its repository's tip is not read again
    const pass = { tips: new Map() };
    const two = await gitSpawnsDuring(async () => { await landed([work], pass); await landed([other], pass); });
    assert.equal(two.filter((a) => a.startsWith("for-each-ref")).length, 1, `one tip read for the pass (${two.join(" | ")})`);
    assert.equal((await gitSpawnsDuring(() => landed([other]))).length, 1, "and the second commit's answer was kept too");
    // the default branch moves (something else lands): the answer is asked again, in full
    commit(repo, "v.txt", "v\n", "unrelated work on main"); git(repo, "push", "-q", "origin", "main");
    const moved = await gitSpawnsDuring(async () => { answer = await landed([work]); });
    assert.equal(answer, false);
    assert.ok(moved.length > 1, `a moved tip is a full check: ${moved.join(" | ")}`);
    // the work lands on the new tip: it ships
    git(repo, "merge", "-q", "--no-ff", "-m", "merge topic", "topic"); git(repo, "push", "-q", "origin", "main");
    assert.equal(await landed([work]), true);
    assert.equal(await landed([work, other]), true, "every version, kept for the one that landed first");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 60_000 } }));

test("an answer git didn't give (too slow) is never kept: it is neither 'landed' nor 'not landed', so the next ask reads git again (#60)", () => run(async (f) => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-landed-slow-"));
  const bin = join(dir, "bin"), repo = join(dir, "repo");
  const oldPath = process.env.PATH;
  try {
    mkdirSync(bin); mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const base = commit(repo, "a.txt", "one\n", "base"); // already on the only main: landed
    const landed = () => f.host.landed(RONDA, [{ directory: repo, branch: null, commitSha: base }]);
    // a git that hangs on `merge-base` (the ancestor test): that call times out and gives no answer
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = merge-base ] && exec sleep 30; done\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath}`;
    assert.equal(await landed(), false, "no answer from git: not shipped");
    process.env.PATH = oldPath;
    assert.equal(await landed(), true, "git answers now: the missing answer was not kept as a 'no'");
  } finally { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); }
}, { extra: { trackerLandedRecheckMs: 60_000 } }));

test("the branch tips string comes from one git call and changes with each of the four tips a branch verdict depends on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "branch-tips-"));
  try {
    const repo = cloneOnTopic(dir);
    commit(repo, "t.txt", "t\n", "topic work");
    const tips = () => defaultBranchTips({ directory: repo, branch: "topic" });
    let before;
    const spawned = await gitSpawnsDuring(async () => { before = await tips(); });
    assert.equal(spawned.length, 1, "one git call");
    assert.ok(before);
    assert.equal(await tips(), before, "nothing moved: the same string");
    git(repo, "push", "-q", "origin", "topic"); git(repo, "fetch", "-q");
    const pushed = await tips();
    assert.notEqual(pushed, before, "the pushed branch appeared");
    commit(repo, "t2.txt", "t2\n", "more topic work");
    const advanced = await tips();
    assert.notEqual(advanced, pushed, "a commit on the branch");
    git(repo, "checkout", "-q", "main");
    const headMoved = await tips();
    assert.notEqual(headMoved, advanced, "the checkout's HEAD moved");
    commit(repo, "m.txt", "m\n", "main moves"); git(repo, "push", "-q", "origin", "main");
    const defaultMoved = await tips();
    assert.notEqual(defaultMoved, headMoved, "the remote's default branch moved");
    git(repo, "branch", "-D", "topic");
    assert.notEqual(await tips(), defaultMoved, "the branch is gone");
    assert.equal(await defaultBranchTips({ directory: join(dir, "nowhere"), branch: "topic" }), null, "not a repository: no answer");
    assert.equal(await defaultBranchTips({ directory: repo, branch: "--evil" }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("first use seats the seed's handlers through the ordinary seat-add, never one the user removed, and leaves a seat that is there as it is", () => run(async (f) => {
  const project = "fresh-project-0123456789";
  const seatFile = (slug) => join(f.root, slug, "seats", `${project}.md`);
  await seat(f, "scout", project); // already seated
  const before = await readFile(seatFile("scout"), "utf-8");
  // dev: seated and then removed by the user (the seat file moves to seats/.removed)
  await mkdir(join(f.root, "dev", "seats", ".removed"), { recursive: true });
  await writeFile(join(f.root, "dev", "seats", ".removed", `${project}-1700000000000.md`), "---\nadded_at: 1\nadded_by: user\n---\n");
  await f.host.seedSeats(project, ["dev", "scout", "manta", "architect", "nobody"]);
  assert.equal(await readFile(seatFile("scout"), "utf-8"), before, "an existing seat is untouched");
  assert.equal(await f.host.hasSeat(project, "dev"), false, "a seat the user removed stays removed");
  for (const slug of ["manta", "architect"]) assert.equal(await f.host.hasSeat(project, slug), false, slug);
  // a project nobody has removed anything from: the handler is seated
  const clean = "clean-project-0123456789";
  await f.host.seedSeats(clean, ["dev"]);
  assert.equal(await f.host.hasSeat(clean, "dev"), true);
}));

test("a lead's turn that answers the tracker's own question about a label may close that label, as that item's handler, and nothing wider", () => run(async (g) => {
  const answered = await g.host.caller("label", call(g, "label", "ses_lead", { item: "itm_5", note: "done" }, { agent: "build", parentID: "msg_tracker_question" }));
  assert.deepEqual(answered.caller, { kind: "duty", project: RONDA, scope: IN_RONDA, itemId: "itm_5", labelId: "lbl_5", round: 2, id: "manta", filerKind: "agent", filerId: "manta", sourceMessageId: "msg_tracker_question", principal: "build" });
  // the same turn from another assistant, or any other turn, is not that
  const other = await g.host.caller("label", call(g, "label", "ses_lead", { item: "itm_5", note: "done" }, { agent: "agent-dev", parentID: "msg_tracker_question" }));
  assert.equal(other.caller.kind, "filer");
  const plain = await g.host.caller("label", call(g, "label", "ses_lead", { item: "itm_5", note: "done" }, { agent: "build", parentID: "msg_someone_typed" }));
  assert.equal(plain.caller.kind, "you");
}, { mantaTurn: async (id) => (id === "msg_tracker_question" ? { project: RONDA, itemId: "itm_5", labelId: "lbl_5", round: 2 } : null) }));

test("Manta is asked in a chat of the SAME project that it leads; with none open the answer says so", () => run(async (f) => {
  const other = join(f.base, "projects", "atlas");
  f.world.sessions.ses_other = { id: "ses_other", directory: other };
  f.world.sessions.ses_same = { id: "ses_same", directory: f.folders[RONDA] };
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: [
    { index: 1, opencodeSessionId: "ses_same", paneCurrentPath: f.folders[RONDA] },
    { index: 2, opencodeSessionId: "ses_other", paneCurrentPath: other }, // newer, but another project's chat in the same workspace
  ] });
  const ok = await f.host.postToManta({ project: RONDA, messageId: "msg_q1", text: "Please act on #1", itemId: "itm_1" });
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(f.world.prompts.map((p) => [p.sessionId, p.messageID, p.text, p.delivery]), [["ses_same", "msg_q1", "Please act on #1", "queue"]]);
  assert.deepEqual([f.world.prompts[0].origin, f.world.prompts[0].sourceRef], ["tracker", "itm_1"], "recorded as the tracker's own message, with the item as its reference");
  f.world.tmuxProjects[0].windows = [{ index: 2, opencodeSessionId: "ses_other", paneCurrentPath: other }];
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q2", text: "again" }), { ok: false, code: "NO_CHAT" });
  assert.equal(f.world.prompts.length, 1, "nothing was posted into the other project's chat");
}));

test("ledChatsByProject: the same chat the tracker posts a project's question into (newest led chat whose folder belongs to the project), for several projects in one pass; a project with none is left out", () => run(async (f) => {
  const other = join(f.base, "projects", "atlas");
  const at = (sid, dir, updated) => { f.world.sessions[sid] = { id: sid, directory: dir, time: { created: 1, updated } }; };
  at("ses_ronda_old", f.folders[RONDA], 5_000);
  at("ses_ronda_new", f.folders[RONDA], 8_000);
  at("ses_atlas", other, 9_000);
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: [
    { index: 1, opencodeSessionId: "ses_ronda_old", paneCurrentPath: f.folders[RONDA] },
    { index: 2, opencodeSessionId: "ses_ronda_new", paneCurrentPath: f.folders[RONDA] },
    { index: 3, opencodeSessionId: "ses_atlas", paneCurrentPath: other },
  ] });
  const found = await f.engine.ledChatsByProject([RONDA, "no-chat-here-0123456789"]);
  assert.deepEqual(found, { [RONDA]: "ses_ronda_new" }, "ronda's most recently active chat; atlas was not asked about");
  assert.deepEqual(await f.engine.ledChatsByProject([]), {});
  // the very chat a question to Manta is posted into
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q1", text: "x" }), { ok: true });
  assert.equal(f.world.prompts.at(-1).sessionId, found[RONDA]);
}));

test("ledChatsByProject: 300 chat windows are read four at a time, callers that arrive meanwhile share the pass, and a background call within 30 s is answered from it", () => {
  let live = 0, peak = 0, reads = 0, world = null;
  return run(async (f) => {
    world = f.world;
    const windows = [];
    for (let i = 0; i < 300; i++) {
      world.sessions[`ses_w${i}`] = { id: `ses_w${i}`, directory: i === 299 ? f.folders[RONDA] : join(f.base, "elsewhere", String(i)), time: { created: 1, updated: 1000 + i } };
      windows.push({ index: i + 1, opencodeSessionId: `ses_w${i}`, paneCurrentPath: f.folders[RONDA] });
    }
    world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows });
    const [a, b, c] = await Promise.all([f.engine.ledChatsByProject([RONDA]), f.engine.ledChatsByProject([RONDA]), f.engine.ledChatsByProject([RONDA])]);
    assert.deepEqual([a, b, c], [{ [RONDA]: "ses_w299" }, { [RONDA]: "ses_w299" }, { [RONDA]: "ses_w299" }]);
    assert.equal(reads, 300, "one read per window for the three callers together, not 900");
    assert.ok(peak <= 4, `at most 4 reads in flight (saw ${peak})`);
    assert.equal(peak, 4, "and the 4 were used");
    assert.deepEqual(await f.engine.ledChatsByProject([RONDA]), { [RONDA]: "ses_w299" });
    assert.equal(reads, 300, "a second background call within 30 s reads nothing");
  }, { oc: { readSession: async (sid) => {
    reads += 1; live += 1; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 1));
    live -= 1;
    return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" };
  } } });
});

/**
 * 300 chat windows, a mix the pass must tell apart: the project's own older chat, newer non-led sessions (a live task, a hidden internal one, another project's),
 * a window whose session doesn't exist, and 296 chats elsewhere. Answers = what the three callers of the pass get: the project's chat, the newest anywhere, the sidebar's map.
 */
async function chatWindowsScenario(f) {
  const { world } = f;
  const at = (sid, dir, updated, extra = {}) => { world.sessions[sid] = { id: sid, directory: dir, time: { created: 1, updated }, ...extra }; };
  const windows = [];
  const add = (sid, dir) => windows.push({ index: windows.length + 1, opencodeSessionId: sid, paneCurrentPath: dir });
  at("ses_ronda_old", f.folders[RONDA], 500); add("ses_ronda_old", f.folders[RONDA]);
  world.sessions.ses_job.time = { created: 1, updated: 99_999 }; add("ses_job", f.folders[RONDA]); // a live task: never led, however recent
  world.sessions.ses_hidden.time = { created: 1, updated: 98_000 }; add("ses_hidden", f.folders[RONDA]); // an internal session
  add("ses_nowhere", f.folders[RONDA]); // a window whose session is gone
  for (let i = 0; i < 295; i++) { at(`ses_w${i}`, join(f.base, "elsewhere", String(i)), 1000 + i); add(`ses_w${i}`, f.folders[RONDA]); }
  at("ses_w299", join(f.base, "elsewhere", "299"), 1299); add("ses_w299", f.folders[RONDA]);
  world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows });
  const ronda = await f.engine.openProjectChat({ project: RONDA });
  const anywhere = await f.engine.openProjectChat({ project: null });
  const byProject = await f.engine.ledChatsByProject([RONDA]);
  return { ronda, anywhere, byProject, windows: windows.length };
}
const SCENARIO_ANSWERS = { ronda: { sessionId: "ses_ronda_old", tmuxSession: "ws", windowIndex: 1 }, anywhere: { sessionId: "ses_w299", tmuxSession: "ws", windowIndex: 300 }, byProject: { [RONDA]: "ses_ronda_old" }, windows: 300 };

test("the chat windows' pass with the one-read dep: 300 windows make no opencode session read and give the answers the per-window path gives; no warning either way", async () => {
  let world = null, reads = 0, dbReads = 0;
  const warns = [];
  const oc = { readSession: async (sid) => { reads += 1; return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" }; } };
  const viaHttp = await run(async (f) => { world = f.world; return chatWindowsScenario(f); }, { oc, extra: { log: { warn: (m) => warns.push(m) } } });
  const httpReads = reads;
  assert.deepEqual(viaHttp, SCENARIO_ANSWERS);
  assert.ok(httpReads >= 300, `the per-window path reads every window (saw ${httpReads})`);
  reads = 0;
  const readSessionRecords = async (ids) => { dbReads += 1; return Object.fromEntries(ids.filter((id) => world.sessions[id]).map((id) => [id, structuredClone(world.sessions[id])])); };
  const viaDb = await run(async (f) => { world = f.world; return chatWindowsScenario(f); }, { oc, extra: { readSessionRecords, log: { warn: (m) => warns.push(m) } } });
  assert.deepEqual(viaDb, viaHttp, "the same answers as the per-window path");
  assert.equal(reads, 0, "no opencode session read at all");
  assert.equal(dbReads, 2, "one database read per pass for all 300 windows (two fresh calls make two passes; the sidebar's call is answered from the last one)");
  assert.deepEqual(warns, [], "nothing is logged, with the dep or without it");
});

test("the chat windows' pass when the database read rejects: one warning per pass, then the per-window path as before (four at a time), with the same answers", async () => {
  let world = null;
  const warns = [];
  const s = { reads: 0, live: 0, peak: 0 };
  const lookUp = (sid) => (world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" });
  const oc = { readSession: async (sid) => {
    s.reads += 1; s.live += 1; s.peak = Math.max(s.peak, s.live);
    await new Promise((r) => setTimeout(r, 1));
    s.live -= 1;
    return lookUp(sid);
  } };
  const readSessionRecords = async () => { throw Object.assign(new Error("no readable opencode.db"), { code: "no_db" }); };
  const got = await run(async (f) => { world = f.world; return chatWindowsScenario(f); }, { oc, extra: { readSessionRecords, log: { warn: (m) => warns.push(m) } } });
  assert.deepEqual(got, SCENARIO_ANSWERS);
  assert.ok(s.reads >= 300, `each window was read through opencode (saw ${s.reads})`);
  assert.ok(s.peak <= 4, `at most 4 reads in flight (saw ${s.peak})`);
  assert.equal(warns.filter((m) => m.includes("couldn't read the chat windows from opencode's database")).length, 2, "one warning per pass (the scenario makes two passes: its two fresh calls; the sidebar's call reuses the last)");
  assert.equal(warns[0], "[agents] couldn't read the chat windows from opencode's database (no_db): reading each session");
});

test("a caller that wants a fresh chat list never gets a pass that began before its call: it waits, then shares one new pass with the other fresh callers", () => {
  let world = null, gate = null, passes = 0;
  return run(async (f) => {
    world = f.world;
    const at = (sid, updated) => { world.sessions[sid] = { id: sid, directory: f.folders[RONDA], time: { created: 1, updated } }; };
    at("ses_old", 1_000);
    world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: [{ index: 1, opencodeSessionId: "ses_old", paneCurrentPath: f.folders[RONDA] }] });
    let release;
    gate = new Promise((r) => (release = r));
    const background = f.engine.ledChatsByProject([RONDA]); // a pass starts and waits on its first read
    while (passes === 0) await new Promise((r) => setTimeout(r, 1)); // (on a loaded machine a fixed pause can end before the pass has listed the windows)
    // a newer chat is opened after that pass began
    at("ses_new", 2_000);
    world.tmuxProjects[0].windows.push({ index: 2, opencodeSessionId: "ses_new", paneCurrentPath: f.folders[RONDA] });
    const fresh1 = f.host.postToManta({ project: RONDA, messageId: "msg_f1", text: "one" });
    const fresh2 = f.host.postToManta({ project: RONDA, messageId: "msg_f2", text: "two" });
    await new Promise((r) => setTimeout(r, 500)); // both fresh callers are waiting for the pass that is under way (they read files first: 30 ms was too short on a loaded machine)
    release();
    assert.deepEqual(await background, { [RONDA]: "ses_old" }, "the background caller got the pass it joined");
    assert.deepEqual(await Promise.all([fresh1, fresh2]), [{ ok: true }, { ok: true }]);
    assert.deepEqual(world.prompts.map((p) => p.sessionId), ["ses_new", "ses_new"], "both fresh callers saw the chat opened after the first pass began");
    assert.equal(passes, 2, "one pass for the background caller, ONE more for the two fresh callers together");
  }, { oc: { readSession: async (sid) => {
    if (sid === "ses_old") { passes += 1; if (passes === 1) await gate; } // the window list read of each pass reads ses_old once
    return world.sessions[sid] ? { state: "found", session: world.sessions[sid] } : { state: "missing" };
  } } });
});

test("supervisedChat: a chat in a project's folder is that project's, one in the lead's own home is Manta's conversation, a live task's or a specialist's chat is not led; a read that fails throws", () => { let w = null; return run(async (f) => {
  w = f.world;
  f.world.sessions.ses_conv = { id: "ses_conv", directory: join(f.root, "manta", "home") };
  f.world.sessions.ses_spec = { id: "ses_spec", directory: join(f.root, "dev", "home") };
  f.world.sessions.ses_loose = { id: "ses_loose", directory: join(f.base, "elsewhere") };
  assert.deepEqual(await f.engine.supervisedChat("ses_lead"), { kind: "project", project: RONDA });
  assert.deepEqual(await f.engine.supervisedChat("ses_conv"), { kind: "manta" });
  assert.deepEqual(await f.engine.supervisedChat("ses_loose"), { kind: "project", project: null }, "a chat Manta leads whose folder no project owns");
  assert.equal(await f.engine.supervisedChat("ses_spec"), null, "a specialist's own conversation");
  assert.equal(await f.engine.supervisedChat("ses_job"), null, "a live task's session");
  assert.equal(await f.engine.supervisedChat("ses_gone"), null, "a session that does not exist");
  await assert.rejects(f.engine.supervisedChat("ses_boom"), /couldn't tell whether ses_boom is a chat Manta leads/);
}, { oc: { readSession: async (sid) => { if (sid === "ses_boom") throw new Error("opencode down"); return w.sessions[sid] ? { state: "found", session: w.sessions[sid] } : { state: "missing" }; } } }); });

test("a handoff whose project can't be told is not refused over an item: the check is skipped and the binder decides", async () => {
  const asked = [];
  await run(async (f) => {
    f.world.continued = [];
    // a finished task that records no project, in a folder the registry doesn't know, continued from Manta's own conversation (a project's
    // chat is refused such a task: it can't tell whose it is)
    f.world.sessions.ses_manta = { id: "ses_manta", directory: join(f.root, "manta", "home") };
    f.world.records.push({ id: "job_orphan", childSessionID: "ses_orphan", status: "done", agent: "agent-dev", requestedBy: "manta", parentSessionID: "ses_manta", parentDirectory: join(f.base, "nowhere") });
    const body = call(f, "handoff", "ses_manta", { agent: "dev", title: "Fix round", brief: "Again", continueJob: "job_orphan", item: "#99" }, { agent: "build" });
    f.world.messages.ses_manta.at(-1).parts[0].tool = "agent_handoff";
    const res = await f.engine.handoff(body);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(asked, [], "no existence check without a project");
    assert.deepEqual(f.world.continued.map((c) => c.itemRef), [{ item: "#99", project: null }]);
  }, { hasItem: ({ item, project }) => { asked.push([item, project]); return false; } });
});

test("a continued handoff that names an item is checked and passed to the round, like a new one", async () => {
  await run(async (f) => {
    f.world.continued = [];
    f.world.records.push({ id: "job_prev", childSessionID: "ses_prev", status: "done", agent: "agent-dev", requestedBy: "manta", parentSessionID: "ses_lead", parentDirectory: f.folders[RONDA], project: { slug: RONDA, name: "Ronda" } });
    const send = (item) => {
      const body = call(f, "handoff", "ses_lead", { agent: "dev", title: "Fix round", brief: "Again", continueJob: "job_prev", item }, { agent: "build" });
      f.world.messages.ses_lead.at(-1).parts[0].tool = "agent_handoff";
      return f.engine.handoff(body);
    };
    assert.equal((await send("#99")).ok, false);
    assert.equal(f.world.continued.length, 0, "refused before the round is made");
    const res = await send("#4");
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(f.world.continued.map((c) => [c.id, c.itemRef]), [["job_prev", { item: "#4", project: RONDA }]]);
  }, { hasItem: ({ item }) => item === "#4" });
});

// ---------------------------------------------------------------------------
// PR2: the pages read the tracker through the agents engine
// ---------------------------------------------------------------------------
const VIEW = {
  projects: { [RONDA]: { open: 3, active: 1, dueFollowUps: 0 } },
  itemOfJob: { job_duty_root: { number: 14, title: "Second confirmation email" } },
  waits: [
    { itemId: "itm_9", number: 9, project: RONDA, title: "New pricing headline", reason: "user-visible", text: "It changes what people see.", since: 1_000 },
    { itemId: "itm_8", number: 8, project: RONDA, title: "Handled", reason: "no-next-label", text: "", since: 900, agents: ["dev"] },
    { itemId: null, number: null, project: RONDA, title: "", reason: "duty-conflict", text: "", since: 800, duty: "sort", agents: ["dev", "scout"] },
    { itemId: "itm_7", number: null, project: null, title: "Loose end", reason: "no-project", text: "", since: 700 },
  ],
};

test("Fleet carries the tracker's counts on its projects and the item a running task is for; a project with items is listed", () => run(async (f) => {
  f.world.records.push({ id: "job_run", rootJobId: "job_duty_root", childSessionID: "ses_dutyjob2", status: "running", specialist: true, agent: "agent-dev", parentDirectory: f.folders[RONDA], title: "Fix the table", createdAt: Date.now() - 60_000, project: { slug: RONDA, name: "Ronda" }, requestedBy: "manta", parentSessionID: "ses_lead" });
  const out = await f.engine.fleetTasks();
  const ronda = out.projects.find((p) => p.slug === RONDA);
  assert.deepEqual(ronda.items, { open: 3, active: 1, dueFollowUps: 0 });
  const row = out.running.find((r) => r.jobId === "job_run");
  assert.deepEqual(row.item, { number: 14, title: "Second confirmation email" });
  assert.equal(out.running.filter((r) => r.item).length, 1, "a task for no item carries none");
}, { extra: { trackerFleetView: () => VIEW, trackerItemsOfJobs: (ids) => Object.fromEntries(Object.entries(VIEW.itemOfJob).filter(([job]) => ids.includes(job))) } }));

const asked = [];
const plan = { adapter: "claude", windows: [], paused: { reason: "level-cap", resumesAt: 5_000 } };

test("Fleet lists the work items of a project that has had items but has none open, with their split", () => run(async (f) => {
  const work = { running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0 };
  const out = await f.engine.fleetTasks();
  assert.deepEqual(out.projects.find((p) => p.slug === RONDA).items, { open: 0, active: 0, dueFollowUps: 0, work });
}, { extra: { trackerFleetView: () => ({ projects: { [RONDA]: { open: 0, active: 0, dueFollowUps: 0, work: { running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0 } } }, itemOfJob: {}, waits: [VIEW.waits[0]] }) } }));

test("the tracker is asked which tasks run now, so an item a chat handed over can be told from one nobody works on", () => run(async (f) => {
  f.world.records.push({ id: "job_run", rootJobId: "job_run", childSessionID: "ses_dutyjob2", status: "running", specialist: true, agent: "agent-dev", parentDirectory: f.folders[RONDA], title: "Fix the table", createdAt: Date.now() - 60_000, project: { slug: RONDA, name: "Ronda" }, requestedBy: "manta", parentSessionID: "ses_lead" });
  f.world.records.push({ id: "job_old", rootJobId: "job_old", childSessionID: "ses_old", status: "done", specialist: true, agent: "agent-dev", parentDirectory: f.folders[RONDA], title: "Old", createdAt: Date.now() - 60_000, finishedAt: Date.now() - 30_000, project: { slug: RONDA, name: "Ronda" }, requestedBy: "manta", parentSessionID: "ses_lead" });
  await f.engine.fleetTasks();
  assert.ok(asked.length > 0);
  const ids = asked.at(-1).runningJobIds;
  assert.equal(ids.has("job_run"), true);
  assert.equal(ids.has("job_old"), false);
}, { extra: { trackerFleetView: (opts) => { asked.push(opts); return VIEW; } } }));
const paused = (reason, resumesAt) => ({ reason, resumesAt });
const statusOf = (over) => async () => ({ level: "normal", dailyCapUsd: 5, plans: [], payg: { providers: [], paused: null }, ...over });
// the admission check refuses on every model unless a test says otherwise (the status rows above it are what the page quotes)
const refusing = async () => ({ ok: false, reason: "window-busy", resumesAt: 9_000 });
const budgetOf = async (over, check = refusing) => { let out; await run(async (f) => { out = (await f.engine.fleetTasks()).budget; }, { gate: { status: statusOf(over), check }, extra: { trackerFleetView: () => VIEW } }); return out; };

test("Fleet carries the background budget's pause once, only when EVERY billing path background work can use is paused", async () => {
  // one plan, paused: that is the box's pause
  assert.deepEqual(await budgetOf({ plans: [plan] }), { paused: plan.paused, plan, dailyCapUsd: 5 });
  // two plans, both paused: the one that ends first is quoted
  const later = { adapter: "codex", windows: [], paused: paused("window-busy", 9_000) };
  assert.deepEqual(await budgetOf({ plans: [later, plan] }), { paused: plan.paused, plan, dailyCapUsd: 5 });
  // API-key billing in use and paused as well
  assert.deepEqual(await budgetOf({ plans: [plan], payg: { providers: ["openai"], paused: paused("usd-cap", 9_000) } }), { paused: plan.paused, plan, dailyCapUsd: 5 });
  // the level "off" stops everything, whatever the plans say
  assert.deepEqual(await budgetOf({ level: "off", plans: [{ adapter: "claude", windows: [], paused: null }], payg: { providers: [], paused: paused("off", null) } }), { paused: paused("off", null), plan: null, dailyCapUsd: 5 });
});

test("Fleet says no box-wide pause when one provider is paused and another can still start work (mixed billing)", async () => {
  const open = { adapter: "codex", windows: [], paused: null };
  assert.equal(await budgetOf({ plans: [plan, open] }), null, "one plan paused, another not");
  assert.equal(await budgetOf({ plans: [plan], payg: { providers: ["openai"], paused: null } }), null, "a paused plan, API-key work still allowed");
  assert.deepEqual(await budgetOf({ plans: [], payg: { providers: ["openai"], paused: paused("usd-cap", 9) } }), { paused: paused("usd-cap", 9), plan: null, dailyCapUsd: 5 }, "a box billed only per token: its cap is the pause");
});

test("Fleet does not count API-key billing nobody uses: a paused plan alone is the box's pause, and a box with no provider says nothing is paused", async () => {
  // no API-key provider connected: its (cap-based) answer is not a path background work can take, whether paused or not
  assert.deepEqual(await budgetOf({ plans: [plan], payg: { providers: [], paused: null } }), { paused: plan.paused, plan, dailyCapUsd: 5 });
  assert.equal(await budgetOf({ plans: [], payg: { providers: [], paused: paused("usd-cap", 9) } }), null);
});

test("Fleet says no box-wide pause when the admission check lets work run on any model the box can use", async () => {
  const askedModels = [];
  const onlyOpus = async ({ model, quiet }) => { askedModels.push([model, quiet]); return model === "anthropic/opus" ? { ok: true } : { ok: false, reason: "exhausted", resumesAt: 9_000 }; };
  let out;
  await run(async (f) => { out = (await f.engine.fleetTasks()).budget; }, { gate: { status: statusOf({ plans: [plan] }), check: onlyOpus }, extra: { trackerFleetView: () => VIEW, listApprovedModels: async () => ["anthropic/fable", "anthropic/opus"] } });
  assert.equal(out, null, "one model of the same plan is still admitted");
  assert.ok(askedModels.length > 0 && askedModels.every(([, quiet]) => quiet === true), "the page asks without writing refusals to the evidence log");
  // an answer that is not a plain refusal proves nothing
  assert.equal(await budgetOf({ plans: [plan] }, async () => ({ ok: false, reason: "unavailable" })), null);
  assert.equal(await budgetOf({ plans: [plan] }, async () => { throw new Error("x"); }), undefined);
});

test("the Fleet pause banner asks the admission check with the SAME work type a tracker launch asks with, so the two can't disagree", async () => {
  const asked = [];
  // the share rule holds every continuous call but not a tracker task: only the tracker task is admitted
  const check = async ({ workType }) => { asked.push(workType); return workType === "tracker-task" ? { ok: true } : { ok: false, reason: "level-cap", resumesAt: 9_000 }; };
  assert.equal(await budgetOf({ plans: [plan] }, check), null, "work can start, so no banner");
  assert.deepEqual([...new Set(asked)], ["tracker-task"]);
});

// The REAL budget gate with simulated usage: one model's own weekly quota is used up while another model on the same subscription is fine.
function realGate({ windows, defaultModel }) {
  const T = new Date(2026, 10, 17, 12, 0, 0).getTime();
  const snap = { provider: "claude", providerIDs: ["anthropic"], kind: "subscription", planLabel: "Max 20x", windows, fetchedAt: T };
  let saved = null;
  return createBackgroundBudget({
    store: { load: async () => (saved ? structuredClone(saved) : null), save: async (d) => { saved = structuredClone(d); } },
    log: { append: () => {} },
    configGet: async () => ({ backgroundWork: { level: "normal", dailyCapUsd: 5 } }),
    listSnapshots: () => [snap],
    providerTokenTotals: async () => ({ byProvider: { anthropic: 0 } }),
    getPrices: async () => ({ models: {} }),
    bandOf: () => "deep",
    adapterForProviderID: (p) => (p === "anthropic" ? "claude" : null),
    resolveDefaultModel: async () => defaultModel,
    desktopState: () => "present", lastUserPromptAt: () => 0,
    listConnectedProviders: async () => ["anthropic"],
    now: () => T,
  });
}
const FABLE = { providerID: "anthropic", modelID: "claude-fable-5-1" };
const budgetWithRealGate = async (gate, approved) => { let out; await run(async (f) => { out = (await f.engine.fleetTasks()).budget; }, { gate, extra: { trackerFleetView: () => VIEW, listApprovedModels: async () => approved } }); return out; };
const T_NOW = new Date(2026, 10, 17, 12, 0, 0).getTime();

test("Fleet shows no pause when only one model's own quota is used up and another model on the same plan can still start work (real budget gate)", async () => {
  const scoped = { kind: "weekly_scoped:Fable", scope: "Fable", label: "Fable 7d", pct: 100, resetsAt: T_NOW + 3 * 86_400_000 };
  const windows = [{ kind: "weekly", label: "7d", pct: 10, resetsAt: T_NOW + 3 * 86_400_000 }, scoped];
  const models = ["anthropic/claude-fable-5-1", "anthropic/claude-opus-5-5"];
  // the gate says Opus is admitted and Fable is not, and the status rows (written for the default model, Fable) say the plan is paused
  const gate = realGate({ windows, defaultModel: FABLE });
  assert.equal((await gate.check({ workType: "agent-trial", model: models[0], quiet: true })).ok, false, "the scoped model is refused");
  assert.equal((await gate.check({ workType: "agent-trial", model: models[1], quiet: true })).ok, true, "the other model is admitted");
  assert.equal((await gate.status()).plans[0].paused?.reason, "exhausted", "the plan's row alone reads as a pause");
  assert.equal(await budgetWithRealGate(gate, models), null, "so Fleet shows none");
  // when every model's quota is used up the pause is real
  const all = realGate({ windows: [{ kind: "weekly", label: "7d", pct: 100, resetsAt: T_NOW + 3 * 86_400_000 }], defaultModel: FABLE });
  const out = await budgetWithRealGate(all, models);
  assert.equal(out?.paused?.reason, "exhausted");
});

test("Fleet quotes no end time when any paused path has none known", async () => {
  const unknown = { adapter: "codex", windows: [], paused: paused("exhausted", null) };
  const out = await budgetOf({ plans: [plan, unknown] });
  assert.equal(out.paused.resumesAt, null);
  assert.equal(out.plan, unknown);
});

test("Fleet says null when nothing is paused, and says nothing about the budget when the box has none or can't read it", async () => {
  await run(async (f) => assert.equal((await f.engine.fleetTasks()).budget, null), { gate: { status: async () => ({ plans: [{ adapter: "claude", windows: [], paused: null }], payg: { providers: [], paused: null }, dailyCapUsd: 5 }) } });
  await run(async (f) => assert.equal("budget" in (await f.engine.fleetTasks()), false), { gate: { check: async () => ({ ok: true }) } });
  await run(async (f) => assert.equal("budget" in (await f.engine.fleetTasks()), false), { gate: { status: async () => { throw new Error("the budget store is unreadable"); } } });
});

test("a tracker that can't be read is said on Fleet; a box with no tracker, or one that was read, says nothing", async () => {
  await run(async (f) => assert.equal((await f.engine.fleetTasks()).workItemsUnreadable, true), { extra: { trackerFleetView: () => { throw new Error("The tracker couldn't read its store"); } } });
  await run(async (f) => assert.equal("workItemsUnreadable" in (await f.engine.fleetTasks()), false), { extra: { trackerFleetView: () => VIEW } });
  await run(async (f) => assert.equal("workItemsUnreadable" in (await f.engine.fleetTasks()), false), { extra: { trackerFleetView: null } });
});

test("a tracker that can't be read leaves it out of Fleet and Needs you: no zero, no item line, nothing counted", () => run(async (f) => {
  const out = await f.engine.fleetTasks();
  assert.equal(out.projects.some((p) => p.items), false);
  assert.equal(out.running.some((r) => r.item), false);
  const needs = await f.engine.needsYou();
  assert.equal("itemWaits" in needs, false);
  assert.equal(needs.count, 0);
}, { extra: { trackerFleetView: () => { throw new Error("The tracker couldn't read its store"); } } }));

test("an item waiting on the user also makes its project a decision project on Fleet", () => run(async (f) => {
  const out = await f.engine.fleetTasks();
  // listed even with nothing running: the page then shows it as waiting on the user
  assert.ok(out.projects.some((p) => p.slug === RONDA));
}, { extra: { trackerFleetView: () => ({ projects: {}, itemOfJob: {}, waits: [VIEW.waits[0]] }) } }));

test("Needs you lists what the tracker asks, with names instead of slugs, the question of a conflict as a sentence, and counts them", () => run(async (f) => {
  const needs = await f.engine.needsYou();
  const waits = needs.itemWaits;
  assert.equal(waits.length, 4);
  assert.deepEqual(waits[0], { itemId: "itm_9", number: 9, project: RONDA, title: "New pricing headline", reason: "user-visible", text: "It changes what people see.", since: 1_000, act: { kind: null, confirm: true } });
  assert.equal(waits[1].subject, "Dev", "the agent that finished is named, not its slug");
  assert.deepEqual({ title: waits[2].title, agentNames: waits[2].agentNames, itemId: waits[2].itemId, duty: waits[2].duty }, { title: "Who should sort new items in Ronda?", agentNames: ["Dev", "Scout"], itemId: null, duty: "sort" });
  assert.equal(waits[3].project, null);
  assert.equal(needs.count, 4);
}, { extra: { trackerFleetView: () => VIEW } }));

test("each Needs-you entry that has a context text names its key: a tracker hold by its hold, never a conflict (no item) or a hold with no number", () => run(async (f) => {
  const waits = (await f.engine.needsYou()).itemWaits;
  assert.deepEqual(waits.map((w) => w.contextKey), ["q:item:itm_9:42", undefined, undefined]);
}, { extra: { trackerFleetView: () => ({ ...VIEW, waits: [{ ...VIEW.waits[0], holdSeq: 42 }, VIEW.waits[2], { ...VIEW.waits[3], holdSeq: undefined }] }) } }));

test("Needs you counts only the tracker's real asks and the bookkeeping holds sent back after a day; the ones with Manta are not listed or counted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agents-tracker-holds-"));
  const clock = { now: 1_800_000_000_000 };
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => clock.now });
  const tracker = createTrackerEngine({
    requestStore: store, now: () => clock.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    setup: async () => ({ labels: [{ name: "L1", handlers: ["h1"], next: [], oneAtATime: false }], rules: [] }),
    capabilities: async () => [{ slug: "h1", duties: ["handle L1"] }], hasSeat: async () => true,
    ensureTrackerSession: async (_p, existing) => existing ?? "ses_tracker", launch: async () => ({ ok: true }), jobById: async () => null,
    ask: async () => ({ ok: false, code: "budget" }),
  });
  try {
    await run(async (f) => {
      const you = { kind: "you", id: "user", project: RONDA };
      const asked = (await tracker.file(you, { title: "Which part?", why: "w" })).item.id;
      const looping = (await tracker.file(you, { title: "Goes round", why: "w" })).item.id;
      await tracker.set(you, { item: asked, ask: { reason: "scope", text: "Which part should it cover?" } });
      clock.now += 60_000; // the waits list orders by `since`, then by a random id: keep the two holds' times apart so the order is fixed
      for (const step of [{ add: ["L1"] }, { remove: ["L1"] }, { add: ["L1"] }, { remove: ["L1"] }, { add: ["L1"] }]) await tracker.label(you, { item: looping, note: "n", ...step });
      assert.equal(tracker.item(looping).held.reason, "label-repeat");
      const before = await f.engine.needsYou();
      assert.deepEqual(before.itemWaits.map((w) => w.itemId), [asked], "the real ask only");
      assert.equal(before.count, 1);
      clock.now += 25 * 3_600_000;
      await tracker.tick();
      const after = await f.engine.needsYou();
      assert.deepEqual(after.itemWaits.map((w) => w.itemId), [asked], "the looping item went to the project's lead, never to the user");
      assert.equal(after.count, 1);
    }, { extra: { trackerFleetView: (opts) => tracker.fleetView(opts) } });
  } finally {
    tracker.stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the agent page's tracker line names projects, not slugs, and is absent when the agent does nothing there", () => run(async (f) => {
  const dev = await f.engine.profile("dev");
  assert.deepEqual(dev.tracker, { sort: ["Ronda"], chase: [], handle: [{ label: "L1", projects: ["Ronda"] }] });
  assert.equal("tracker" in (await f.engine.profile("scout")), false);
}, { extra: { trackerAgentLine: async (slug) => (slug === "dev" ? { sort: [RONDA], chase: [], handle: [{ label: "L1", projects: [RONDA] }] } : null) } }));

test("every agent seated in a project is offered to the tracker with its description, whether or not it declared duties", () => run(async (f) => {
  await seat(f, "dev", RONDA);
  await seat(f, "scout", RONDA);
  const caps = await f.host.capabilities(RONDA);
  const bySlug = Object.fromEntries(caps.map((c) => [c.slug, c]));
  assert.ok(bySlug.dev && bySlug.scout, "both seated agents");
  assert.equal(typeof bySlug.scout.description, "string");
  assert.deepEqual(bySlug.scout.duties, [], "nothing declared");
  assert.equal(typeof bySlug.dev.description, "string");
}));

test("the notes ask is answered for a chat Manta leads, from its own project, and for nothing else", () => run(async (f) => {
  assert.deepEqual(await f.host.notesFor("ses_lead"), { text: `notes for ${RONDA}` });
  assert.deepEqual(await f.host.notesFor("ses_hidden"), { text: "" }, "a hidden session hears nothing");
  assert.deepEqual(await f.host.notesFor("ses_nowhere"), { text: "" });
  assert.deepEqual(await f.host.notesFor(""), { text: "" });
}, { extra: { trackerTakeNotes: (project) => `notes for ${project}` } }));

test("a project's chat is never a finished task's or routine run's window, however recent", () => run(async (f) => {
  const at = (sid, updated, more = {}) => { f.world.sessions[sid] = { id: sid, directory: f.folders[RONDA], time: { created: 1, updated }, ...more }; };
  at("ses_main", 1_000);
  at("ses_task_done", 9_000, { parentID: "ses_main" });
  at("ses_run", 8_000, { metadata: { manta: { internal: true, routineId: "rt_1", runId: "run_1" } } });
  const windows = ["ses_main", "ses_task_done", "ses_run"].map((sid, i) => ({ index: i + 1, opencodeSessionId: sid, paneCurrentPath: f.folders[RONDA] }));
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows });
  assert.equal(await f.engine.classifySession("ses_task_done"), "led", "a person may still continue in it");
  assert.equal(await f.engine.classifySession("ses_run"), "led");
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_main", tmuxSession: "ws", windowIndex: 1 });
  assert.deepEqual(await f.engine.ledChatsByProject([RONDA]), { [RONDA]: "ses_main" });
}, { extra: {
  jobSessionState: async (sid) => (sid === "ses_task_done" ? "ended" : "none"),
  routines: { runFacts: async () => ({ sessionID: "ses_run", ended: true }) },
} }));

test("Open conversation for a question Manta holds: the most recently ACTIVE chat Manta leads (not the highest window number); a project keeps to its own chats; with none, a new chat, also for an item with no project", () => run(async (f) => {
  const other = join(f.base, "projects", "atlas");
  const at = (sid, dir, updated) => { f.world.sessions[sid] = { id: sid, directory: dir, time: { created: 1, updated } }; };
  at("ses_old_tab", f.folders[RONDA], 5_000); // window 1: the one the user went back to
  at("ses_new_tab", f.folders[RONDA], 1_000); // window 2: higher number, quiet since
  at("ses_other", other, 9_000); // another project's, the most active of all
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: [
    { index: 1, opencodeSessionId: "ses_old_tab", paneCurrentPath: f.folders[RONDA] },
    { index: 2, opencodeSessionId: "ses_new_tab", paneCurrentPath: f.folders[RONDA] },
  ] }, { tmuxSession: "ws2", defaultCwd: other, windows: [{ index: 1, opencodeSessionId: "ses_other", paneCurrentPath: other }] });
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_old_tab", tmuxSession: "ws", windowIndex: 1 }, "by activity, out of index order");
  assert.deepEqual(await f.engine.openProjectChat({ project: null }), { sessionId: "ses_other", tmuxSession: "ws2", windowIndex: 1 }, "no project: the most active anywhere");
  // a chat of the project in another workspace counts for it
  f.world.tmuxProjects[0].windows = [];
  at("ses_elsewhere", f.folders[RONDA], 7_000);
  f.world.tmuxProjects[1].windows.push({ index: 4, opencodeSessionId: "ses_elsewhere", paneCurrentPath: f.folders[RONDA] });
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_elsewhere", tmuxSession: "ws2", windowIndex: 4 });
  // none qualifies: a new chat in the project's folder (its workspace, else the agents')
  f.world.tmuxProjects[1].windows = [{ index: 1, opencodeSessionId: "ses_other", paneCurrentPath: other }];
  const made = await f.engine.openProjectChat({ project: RONDA });
  assert.equal(typeof made.windowIndex, "number");
  assert.equal(f.world.newWindows.at(-1).cwd, f.folders[RONDA]);
  // nothing open at all, and no project: a new chat too (in the box's home folder), never a dead end
  f.world.tmuxProjects.length = 0;
  const loose = await f.engine.openProjectChat({ project: null });
  assert.equal(typeof loose.windowIndex, "number");
  assert.equal(f.world.newWindows.at(-1).cwd, f.world.home);
  await assert.rejects(f.engine.openProjectChat({ project: "no-such-project-0123456789" }), (e) => e.name === "AgentError");
}));

// The project's Conversation button: the designated project thread (topics: `liveChatOf`) wins over recency.
async function designated(fn, liveChatOf) {
  return run(async (f) => {
    const dir = f.folders[RONDA];
    const at = (sid, updated) => { f.world.sessions[sid] = { id: sid, directory: dir, time: { created: 1, updated } }; };
    at("ses_thread", 1_000);
    at("ses_thread_next", 1_500); // the thread after a handoff
    at("ses_busy", 9_000);
    const windows = (...sids) => sids.map((sid, i) => ({ index: i + 1, opencodeSessionId: sid, paneCurrentPath: dir }));
    const show = (...sids) => f.world.tmuxProjects.splice(0, Infinity, { tmuxSession: "ws", defaultCwd: dir, windows: windows(...sids) });
    return fn(f, show);
  }, { extra: { topicsLead: { projectChatOf: async () => null, liveChatOf, topicInChat: () => ({ ok: false }) } } });
}

test("Open the project's conversation: the designated thread, not the busier chat", () => designated(async (f, show) => {
  show("ses_thread", "ses_busy");
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_thread", tmuxSession: "ws", windowIndex: 1 });
  assert.equal(f.world.newWindows.length, 0);
}, async () => "ses_thread"));

test("Open the project's conversation after a handoff: the live session, in a window of its own when the window still shows the earlier one", () => designated(async (f, show) => {
  show("ses_thread", "ses_busy");
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_thread_next", tmuxSession: "ws", windowIndex: 3 });
  assert.equal(f.world.newWindows.at(-1).existingSessionId, "ses_thread_next");
}, async () => "ses_thread_next"));

test("Open the project's conversation when no window shows the designated thread: it is opened in one", () => designated(async (f, show) => {
  show("ses_busy");
  assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_thread", tmuxSession: "ws", windowIndex: 3 });
  assert.equal(f.world.newWindows.at(-1).existingSessionId, "ses_thread");
}, async () => "ses_thread"));

test("Open the project's conversation with no designated thread, or one whose conversation was deleted: the most active chat", async () => {
  for (const thread of [null, "ses_deleted"]) {
    await designated(async (f, show) => {
      show("ses_thread", "ses_busy");
      assert.deepEqual(await f.engine.openProjectChat({ project: RONDA }), { sessionId: "ses_busy", tmuxSession: "ws", windowIndex: 2 });
      assert.equal(f.world.newWindows.length, 0);
    }, async () => thread);
  }
});

test("Open the project's conversation while the project chats can't be told: an error, and nothing is opened", async () => {
  for (const liveChatOf of [async () => undefined, async () => { throw new Error("store unreadable"); }]) {
    await designated(async (f, show) => {
      show("ses_busy");
      await assert.rejects(f.engine.openProjectChat({ project: RONDA }), (e) => e.name === "AgentError" && /Couldn't check this conversation/.test(e.message));
      assert.equal(f.world.newWindows.length, 0);
    }, liveChatOf);
  }
});

const sweeps = { n: 0, fail: false, left: [] };
test("Needs you's open for a question in a chat with no window: that very conversation opens in a window of its project's workspace; an open one is reused; a task's session and a gone chat are refused with a sentence", () => run(async (f) => {
  const dir = f.folders[RONDA];
  f.world.sessions.ses_closed = { id: "ses_closed", directory: dir, time: { created: 1, updated: 5 } };
  f.world.sessions.ses_other = { id: "ses_other", directory: dir, time: { created: 1, updated: 4 } };
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: dir, windows: [{ index: 1, opencodeSessionId: "ses_other", paneCurrentPath: dir }] });
  const opened = await f.engine.openSessionChat({ sessionId: "ses_closed" });
  assert.deepEqual(opened, { tmuxSession: "ws", windowIndex: 3 });
  const made = f.world.newWindows.at(-1);
  assert.equal(made.existingSessionId, "ses_closed", "the question's own conversation, not a new or another chat");
  assert.equal(made.sessionName, "ws");
  assert.equal(made.cwd, dir);
  assert.equal(made.chatMode, true);
  // a window that already carries it is the answer: nothing new is made
  const before = f.world.newWindows.length;
  assert.deepEqual(await f.engine.openSessionChat({ sessionId: "ses_other" }), { tmuxSession: "ws", windowIndex: 1 });
  assert.equal(f.world.newWindows.length, before);
  // a live task's session is not a chat to open
  await assert.rejects(f.engine.openSessionChat({ sessionId: "ses_job" }), (e) => e.name === "AgentError" && /can't be opened|cannot be opened|isn't a conversation/.test(e.message));
  // a conversation that is gone: a sentence, and the questions waiting on it are retired at once
  await assert.rejects(f.engine.openSessionChat({ sessionId: "ses_deleted" }), (e) => e.name === "AgentError" && /no longer exists/.test(e.message));
  assert.equal(sweeps.n, 1, "the gone chat's questions are retired now, not at the next minute");
  await assert.rejects(f.engine.openSessionChat({}), (e) => e.name === "AgentError");
}, { extra: { taskQuestions: { sweep: async () => { sweeps.n += 1; if (sweeps.fail) throw new Error("store unreadable"); }, listOpen: async () => sweeps.left } } }));

test("Needs you's open refuses a session that is not a chat Manta leads even when a window already carries it (a live task, an internal session, a specialist's own conversation)", () => run(async (f) => {
  const dir = f.folders[RONDA];
  f.world.sessions.ses_specialist = { id: "ses_specialist", directory: join(f.root, "scout", "home"), time: { created: 1, updated: 3 } };
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: dir, windows: [
    { index: 1, opencodeSessionId: "ses_job", paneCurrentPath: dir },
    { index: 2, opencodeSessionId: "ses_hidden", paneCurrentPath: dir },
    { index: 3, opencodeSessionId: "ses_specialist", paneCurrentPath: dir },
    { index: 4, opencodeSessionId: "ses_lead", paneCurrentPath: dir },
  ] });
  for (const sid of ["ses_job", "ses_hidden", "ses_specialist"]) {
    await assert.rejects(f.engine.openSessionChat({ sessionId: sid }), (e) => e.name === "AgentError" && /isn't a conversation that can be opened in a window/.test(e.message), `${sid} has a window and is refused`);
  }
  assert.deepEqual(await f.engine.openSessionChat({ sessionId: "ses_lead" }), { tmuxSession: "ws", windowIndex: 4 }, "a chat Manta leads that has a window is still opened");
  assert.equal(f.world.newWindows.length, 0);
}));

test("Needs you's open for a gone chat says 'dropped' only when the stored questions confirm it; a failed sweep or a question still listed says so plainly", () => run(async (f) => {
  const say = async () => (await f.engine.openSessionChat({ sessionId: "ses_deleted" }).then(() => null, (e) => e.message));
  sweeps.fail = false; sweeps.left = [];
  assert.equal(await say(), "That conversation no longer exists, so its question is dropped");
  sweeps.left = [{ id: "sq_1", parentSessionID: "ses_deleted" }];
  assert.match(await say(), /no longer exists, but its question is still listed here/);
  assert.doesNotMatch(await say(), /dropped/);
  sweeps.left = []; sweeps.fail = true;
  const failed = await say();
  assert.match(failed, /no longer exists, but the box couldn't drop its question just now/);
  assert.doesNotMatch(failed, /dropped/);
  sweeps.fail = false;
}, { extra: { log: { warn: () => {} }, taskQuestions: { sweep: async () => { if (sweeps.fail) throw new Error("store unreadable"); }, listOpen: async () => sweeps.left } } }));

test("Needs you's open for a gone chat on a box with no question store says only that it is gone", () => run(async (f) => {
  await assert.rejects(f.engine.openSessionChat({ sessionId: "ses_deleted" }), (e) => e.message === "That conversation no longer exists.");
}));

/** A tmux whose new windows register themselves as chats of the fixture world (after `delayMs`, the moment a second lookup must not race). */
function chatMakingTmux(holder, delayMs = 0) {
  return {
    listProjects: async () => holder.f.world.tmuxProjects.map((p) => ({ ...p })),
    newWindow: async (a) => {
      const w = holder.f.world;
      w.newWindows.push(a);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const sid = `ses_made${w.newWindows.length}`;
      w.sessions[sid] = { id: sid, directory: a.cwd, time: { created: 1, updated: 9_000 + w.newWindows.length } };
      w.tmuxProjects.push({ tmuxSession: a.sessionName, defaultCwd: a.cwd, windows: [{ index: 1, opencodeSessionId: sid, paneCurrentPath: a.cwd }] });
      return { sessionId: sid, windowIndex: 1 };
    },
    newSession: async () => ({ windowIndex: 0 }),
    restampSessionId: async () => {},
  };
}

test("routines' chat: a project's chat is the topics chat while it exists, else the newest chat Manta leads there, else ONE new chat that every later run and send reuses; a folder in no project gets a chat in that folder", async () => {
  const holder = { f: null };
  const tmux = chatMakingTmux(holder);
  let live = null;
  const f = await fixture({ extra: { tmux, topicsLead: { projectChatOf: async () => null, liveChatOf: async () => live, topicInChat: () => ({ ok: false }) } } });
  holder.f = f;
  try {
    const folder = f.folders[RONDA];
    const project = await f.engine.routineProjectOf(folder);
    assert.deepEqual(project, { slug: RONDA, name: "Ronda" });
    assert.equal(await f.engine.routineProjectOf("/nowhere/x"), null, "a folder in no project");
    // (1) no chat anywhere: one is made in the project's folder, and the next ask is that same chat
    const first = await f.engine.routineChat({ directory: folder, project });
    assert.deepEqual(first, { sessionId: "ses_made1", chatName: "Ronda" });
    assert.equal(f.world.newWindows.length, 1);
    assert.equal(f.world.newWindows[0].cwd, folder);
    assert.deepEqual(await f.engine.routineChat({ directory: folder, project }), first, "reused");
    assert.equal(f.world.newWindows.length, 1, "never a second chat");
    // (2) the topics project chat wins while its session exists; a gone one is skipped
    live = "ses_lead";
    assert.equal((await f.engine.routineChat({ directory: folder, project })).sessionId, "ses_lead");
    live = "ses_gone";
    assert.equal((await f.engine.routineChat({ directory: folder, project })).sessionId, "ses_made1");
    // (3) a folder in no project: a chat in that folder, then reused
    const loose = await f.engine.routineChat({ directory: "/nowhere/x", project: null });
    assert.equal(loose.sessionId, "ses_made2");
    assert.equal(f.world.newWindows.at(-1).cwd, "/nowhere/x");
    assert.equal((await f.engine.routineChat({ directory: "/nowhere/x", project: null })).sessionId, "ses_made2");
    assert.equal(f.world.newWindows.length, 2);
  } finally { await f.cleanup(); }
});

test("two routines starting together whose chat has no window: opening it for both makes ONE window", async () => {
  const holder = { f: null };
  const tmux = {
    ...chatMakingTmux(holder),
    newWindow: async (a) => {
      const w = holder.f.world;
      w.newWindows.push(a);
      await new Promise((r) => setTimeout(r, 25)); // the window takes a moment: the second open must wait for it
      w.tmuxProjects.push({ tmuxSession: a.sessionName, defaultCwd: a.cwd, windows: [{ index: 1, opencodeSessionId: a.existingSessionId, paneCurrentPath: a.cwd }] });
      return { sessionId: a.existingSessionId, windowIndex: 1 };
    },
  };
  const f = await fixture({ extra: { tmux } });
  holder.f = f;
  try {
    f.world.sessions.ses_closed = { id: "ses_closed", directory: f.folders[RONDA], time: { created: 1, updated: 5 } };
    const [a, b] = await Promise.all([f.engine.openSessionChat({ sessionId: "ses_closed" }), f.engine.openSessionChat({ sessionId: "ses_closed" })]);
    assert.equal(f.world.newWindows.length, 1, "one window");
    assert.deepEqual(a, b);
  } finally { await f.cleanup(); }
});

test("routineFolderOf: a project's folder gives that project's folder; a folder in no project, Manta's own folder (the Box project has none) and a project whose folders are gone give null", () => run(async (f) => {
  const folder = f.folders[RONDA];
  assert.equal(await f.engine.routineFolderOf(folder), await realpath(folder));
  assert.equal(await f.engine.routineFolderOf("/nowhere/x"), null, "a folder in no project");
  assert.equal(await f.engine.routineFolderOf(""), null);
  const mantaHome = join(f.world.home, ".manta", "agents", "manta", "home");
  await mkdir(mantaHome, { recursive: true });
  f.world.dirSlug.set(mantaHome, "box");
  f.world.projects.set("box", { slug: "box", canonicalId: "box", displayName: "Box", paths: [] });
  assert.equal(await f.engine.routineFolderOf(mantaHome), null, "Manta's home maps to a project that has no folder");
  f.world.projects.get(RONDA).paths = [join(f.base, "projects", "gone")];
  assert.equal(await f.engine.routineFolderOf(folder), null, "a project with no usable folder left");
}));

test("routines' chat: two runs of a project that has no chat yet, started together, make ONE chat and both get it as their parent", async () => {
  const holder = { f: null };
  const tmux = chatMakingTmux(holder, 25); // the window takes a moment: a second lookup in that moment must wait, not make its own
  const f = await fixture({ extra: { tmux } });
  holder.f = f;
  try {
    const project = await f.engine.routineProjectOf(f.folders[RONDA]);
    const [a, b, c] = await Promise.all([
      f.engine.routineChat({ directory: f.folders[RONDA], project }),
      f.engine.routineChat({ directory: join(f.folders[RONDA], "sub"), project }),
      f.engine.routineChat({ directory: f.folders[RONDA], project }),
    ]);
    assert.equal(f.world.newWindows.length, 1, "exactly one chat was created");
    assert.deepEqual([a.sessionId, b.sessionId, c.sessionId], ["ses_made1", "ses_made1", "ses_made1"], "every run's parent is that chat");
    // a folder in no project has its own chat, made once too, without waiting behind the project's
    const [x, y] = await Promise.all([f.engine.routineChat({ directory: "/nowhere/x", project: null }), f.engine.routineChat({ directory: "/nowhere/x", project: null })]);
    assert.equal(x.sessionId, y.sessionId);
    assert.equal(f.world.newWindows.length, 2);
  } finally { await f.cleanup(); }
});

// ---------------------------------------------------------------------------
// Needs you: answer inline, dismiss, View item (spec 2026-12-14-needs-you-answer-inline §5)
// ---------------------------------------------------------------------------
test("Needs you words what the card answers with: the next step's agent by name, the project choices, and the agents plus Manta for a conflict", () => run(async (f) => {
  const waits = (await f.engine.needsYou()).itemWaits;
  assert.deepEqual(waits[0].next, { kind: "resume", agentName: "Dev" }, "the agent is named, not its slug");
  assert.deepEqual(waits[1].next, { kind: "manta-step", step: "L5" });
  assert.deepEqual([waits[2].options, waits[2].optionValues], [["Dev", "Scout", "Manta"], ["dev", "scout", "manta"]]);
  assert.deepEqual([waits[3].options, waits[3].optionValues], [["Ronda"], [RONDA]], "the projects an unplaced item can go to");
  assert.deepEqual([waits[0].waitId, waits[0].holdSeq, waits[0].options, waits[0].recommended], ["itm_9", 41, ["A", "B"], "B"], "the engine's own fields pass through");
}, { extra: { trackerFleetView: () => ({ projects: {}, itemOfJob: {}, waits: [
  { itemId: "itm_9", number: 9, project: RONDA, title: "T", reason: "scope", text: "Which?", since: 1_000, waitId: "itm_9", holdSeq: 41, question: "Which?", options: ["A", "B"], recommended: "B", next: { kind: "resume", agent: "dev" }, surfacedAt: 1_000, refreshes: 0 },
  { itemId: "itm_8", number: 8, project: RONDA, title: "T", reason: "user-visible", text: "x", since: 900, waitId: "itm_8", holdSeq: 5, question: "x", next: { kind: "manta-step", step: "L5" }, surfacedAt: 900, refreshes: 0 },
  { itemId: null, number: null, project: RONDA, title: "", reason: "duty-conflict", text: "", since: 800, duty: "sort", agents: ["dev", "scout"], waitId: `duty:${RONDA}:sort`, holdSeq: 3, question: "", choiceOnly: true, next: { kind: "apply" }, surfacedAt: 800, refreshes: 0 },
  { itemId: "itm_7", number: null, project: null, title: "Loose end", reason: "no-project", text: "", since: 700, waitId: "itm_7", holdSeq: 2, question: "", choiceOnly: true, next: { kind: "apply" }, surfacedAt: 700, refreshes: 0 },
] }) } }));

test("item-wait-answer, item-wait-dismiss and tracker-item pass the engine's answer through; a refusal is { ok:false, code, error } with the engine's sentence; anything else is UNAVAILABLE", () => run(async (f) => {
  assert.deepEqual(await f.engine.itemWaitAnswer({ waitId: "itm_1", holdSeq: 3, answer: "x" }), { ok: true, route: "resume" });
  assert.deepEqual(await f.engine.itemWaitDismiss({ waitId: "itm_1", holdSeq: 3 }), { ok: true, route: "sorter" });
  assert.deepEqual(await f.engine.itemWaitAnswer({ waitId: "itm_stale", holdSeq: 3, answer: "x" }), { ok: false, code: "STALE", error: "It was answered on another device" });
  assert.deepEqual(await f.engine.itemWaitDismiss({ waitId: "itm_stale", holdSeq: 3 }), { ok: false, code: "STALE", error: "It was answered on another device" });
  assert.deepEqual(await f.engine.itemWaitAnswer({ waitId: "itm_broken", holdSeq: 3, answer: "x" }), { ok: false, code: "UNAVAILABLE", error: "The tracker couldn't read its store. Try again in a moment" });
  assert.deepEqual(await f.engine.trackerItem({ itemId: "itm_gone" }), { ok: false, code: "NOT_FOUND", error: "This item no longer exists" });
}, { extra: {
  trackerWaitAnswer: async (i) => { if (i.waitId === "itm_stale") throw new RequestError("STALE", "It was answered on another device", 409); if (i.waitId === "itm_broken") throw new Error("SQLITE_BUSY /home/dev/x"); return { ok: true, route: "resume" }; },
  trackerWaitDismiss: async (i) => { if (i.waitId === "itm_stale") throw new RequestError("STALE", "It was answered on another device", 409); return { ok: true, route: "sorter" }; },
  trackerItemDetail: (id) => { throw new RequestError("NOT_FOUND", "This item no longer exists", 404); },
} }));

test("item-wait-answer on a box without the tracker is UNAVAILABLE, never a crash", () => run(async (f) => {
  assert.equal((await f.engine.itemWaitAnswer({})).code, "UNAVAILABLE");
  assert.equal((await f.engine.itemWaitDismiss({})).code, "UNAVAILABLE");
  assert.equal((await f.engine.trackerItem({})).code, "UNAVAILABLE");
}));

test("tracker-item words the project and the agents by name, and keeps the engine's other fields", () => run(async (f) => {
  const { item } = await f.engine.trackerItem({ itemId: "itm_1" });
  assert.deepEqual([item.projectName, item.title, item.question], ["Ronda", "T", "Which?"]);
  assert.deepEqual(item.events.map((e) => [e.kind, e.agentName]), [["work-started", "Dev"], ["commented", undefined], ["work-ended", undefined]], "an agent that isn't on this box is left unnamed");
}, { extra: { trackerItemDetail: () => ({ ok: true, item: { id: "itm_1", number: 1, project: RONDA, title: "T", why: "w", state: "open", steps: [], question: "Which?", events: [
  { seq: 1, at: 1, kind: "work-started", who: "box", agent: "dev", step: "L1" }, { seq: 2, at: 2, kind: "commented", who: "you", note: "n" }, { seq: 3, at: 3, kind: "work-ended", who: "box", agent: "gone-agent" },
] } }) } }));

test("a question to Manta from an inline answer makes a chat in the project's folder when none is open and posts into it; without that, none open is still NO_CHAT", () => run(async (f) => {
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q1", text: "x" }), { ok: false, code: "NO_CHAT" });
  assert.equal(f.world.newWindows.length, 0, "nothing was opened for an ordinary ask");
  f.world.newWindowSession = "ses_made"; // the conversation the new chat window is made with
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q2", text: "The user answered", itemId: "itm_1", createChat: true }), { ok: true });
  assert.equal(f.world.newWindows.at(-1).cwd, f.folders[RONDA], "in the project's folder");
  assert.equal(f.world.newWindows.at(-1).chatMode, true);
  assert.deepEqual(f.world.prompts.map((p) => [p.sessionId, p.messageID, p.text, p.origin, p.sourceRef]), [["ses_made", "msg_q2", "The user answered", "tracker", "itm_1"]]);
  // with a chat open, the most recent one is used and no new one is made
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: [{ index: 1, opencodeSessionId: "ses_lead", paneCurrentPath: f.folders[RONDA] }] });
  const made = f.world.newWindows.length;
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q3", text: "again", createChat: true }), { ok: true });
  assert.equal(f.world.newWindows.length, made);
  assert.equal(f.world.prompts.at(-1).sessionId, "ses_lead");
}));

test("AC-B4: a tracker launch runs on the model the agent is pinned to and no other, and the host says which that is (it is what a plan limit is read for)", () => run(async (f) => {
  const file = join(f.root, "dev", "agent.md");
  const text = await readFile(file, "utf8");
  const spec = { handler: "dev", project: RONDA, label: { id: "lbl_1", name: "L1" }, number: 7, title: "Fix the table", prompt: "p", ids: PREMINT, trackerSessionId: "ses_tracker", tracker: { itemId: "itm_7", labelId: "lbl_1", label: "L1", round: 1, dispatchId: "dsp_7", project: RONDA } };
  assert.equal(await f.host.modelOf("dev"), null, "an agent with no pin has no model of its own");
  await f.host.launch(spec);
  assert.equal("model" in f.world.started[0], false, "none is named for it");
  await writeFile(file, text.replace(/^---\n/, "---\nmodel: openai/gpt-6.2-sol\n"));
  assert.equal(await f.host.modelOf("dev"), "openai/gpt-6.2-sol");
  await f.host.launch({ ...spec, ids: { ...PREMINT, jobId: "job_other" } });
  assert.equal(f.world.started[1].model, "openai/gpt-6.2-sol", "the pin, exactly");
  // a launch that goes on in an earlier task runs on the pin too, not on the model that task last ran on
  cutRun(f, { status: "done" });
  await f.host.launch({ ...ROUND_SPEC, ids: { ...PREMINT, jobId: "job_third" } });
  assert.equal(f.world.continued[0].model, "openai/gpt-6.2-sol");
}));

test("mergeReach: the chat's kind and folder; a subagent reaches its chat; a specialist's chat is none; an unreadable session throws", () => run(async (f) => {
  f.world.sessions.ses_conv = { id: "ses_conv", directory: join(f.root, "manta", "home") };
  f.world.sessions.ses_spec = { id: "ses_spec", directory: join(f.root, "dev", "home") };
  f.world.sessions.ses_sub = { id: "ses_sub", directory: f.folders[RONDA], parentID: "ses_lead" };
  const directory = f.world.sessions.ses_lead.directory;
  assert.deepEqual(await f.engine.mergeReach("ses_lead"), { kind: "project", project: RONDA, directory, viaSubagent: false });
  assert.deepEqual(await f.engine.mergeReach("ses_sub"), { kind: "project", project: RONDA, directory, viaSubagent: true });
  assert.equal((await f.engine.mergeReach("ses_conv")).kind, "manta");
  assert.deepEqual(await f.engine.mergeReach("ses_spec"), { kind: "none" });
  assert.deepEqual(await f.engine.mergeReach("ses_job"), { kind: "none" });
}));

test("mergeProjectRepositories: the repositories of the projects with a folder on this box", () => run(async (f) => {
  const ronda = f.world.projects.get(RONDA);
  f.world.projects.set(RONDA, { ...ronda, canonicalId: "github.com/acme/ronda", aliases: ["path:abc", "github.com/acme/ronda-old"] });
  f.world.projects.set("gone-9", { slug: "gone-9", canonicalId: "github.com/acme/gone", aliases: [], paths: [join(f.root, "nowhere")] });
  const repos = await f.engine.mergeProjectRepositories();
  assert.ok(["github.com/acme/ronda", "github.com/acme/ronda-old"].every((r) => repos.includes(r)), JSON.stringify(repos));
  assert.ok(!repos.includes("github.com/acme/gone"));
}));

// iPhone app C2: the two answer calls and the Needs-you read
test("a hold's act names the recommended answer, and the stored names don't leave the box", () => run(async (f) => {
  const [wait] = (await f.engine.needsYou()).itemWaits;
  assert.deepEqual(wait.act, { kind: "edit_code", confirm: false, option: "Fix it first" });
  assert.equal("actKind" in wait || "actOption" in wait, false);
}, { extra: { autonomyPolicy: async () => ({ edit_code: "auto" }), trackerFleetView: () => ({ projects: {}, itemOfJob: {}, waits: [{ ...VIEW.waits[0], actKind: "edit_code", actOption: "Fix it first" }] }) } }));

test("both answer calls pass how the answer was given on, and answer a refusal with CONFIRM_REQUIRED", () => {
  const seen = [];
  return run(async (f) => {
    const said = { via: "voice", confirmed: undefined };
    for (const got of [await f.engine.questionAnswer({ id: "sq_1", answers: [["Deploy it now"]], ...said }), await f.engine.itemWaitAnswer({ waitId: "itm_9", holdSeq: 1, answer: "Deploy it now", via: "voice" })]) {
      assert.deepEqual([got.ok, got.code, typeof got.error], [false, "CONFIRM_REQUIRED", "string"]);
    }
    assert.deepEqual(seen.map((s) => s.via), ["voice", "voice"]);
  }, { extra: {
    taskQuestions: { answer: async (_id, _answers, how) => { seen.push(how); return { ok: false, code: "CONFIRM_REQUIRED", error: "tap" }; } },
    trackerWaitAnswer: async (input) => { seen.push(input); throw new RequestError("CONFIRM_REQUIRED", "tap", 409); },
  } });
});

test("a subagent inside a task files as that task; its other calls and a chat's subagent are as before", () => run(async (f) => {
  const sub = (id, parentID) => { f.world.sessions[id] = { id, parentID, directory: f.folders[RONDA] }; };
  sub("ses_child", "ses_job"); sub("ses_grandchild", "ses_child"); sub("ses_dutychild", "ses_dutyjob"); sub("ses_chatchild", "ses_lead");
  const caller = async (op, sid) => (await f.host.caller(op, call(f, op, sid, { title: "t", why: "w" }))).caller;
  assert.equal((await caller("file", "ses_child")).jobId, "job_plain");
  assert.equal((await caller("file", "ses_grandchild")).jobId, "job_plain");
  const duty = await caller("file", "ses_dutychild");
  assert.deepEqual([duty.kind, duty.itemId], ["duty", "itm_1"]);
  assert.equal((await caller("file", "ses_chatchild"))?.jobId, undefined);
  assert.equal((await caller("suggest", "ses_child"))?.jobId, undefined);
  // the walk up is bounded
  let above = "ses_job";
  for (let k = 0; k < 12; k += 1) { sub(`ses_deep${k}`, above); above = `ses_deep${k}`; }
  assert.equal((await caller("file", "ses_deep11"))?.jobId, undefined);
}));

test("a routine's job says it is one, so what it files is not taken for work on an item", () => run(async (f) => {
  f.world.sessions.ses_routinejob = { id: "ses_routinejob", parentID: "ses_lead", directory: "/wt/routine" };
  // as routines.mjs starts it: a job carrying `routine: { routineId, runId }`
  f.world.records.push({ id: "job_routine", childSessionID: "ses_routinejob", status: "running", agent: "agent-dev", rootJobId: "job_routine", parentDirectory: f.folders[RONDA], routine: { routineId: "rt_1", runId: "run_1" } });
  const { caller } = await f.host.caller("file", call(f, "file", "ses_routinejob", { title: "t", why: "w" }));
  assert.deepEqual([caller.kind, caller.jobId, caller.routineId], ["filer", "job_routine", "rt_1"]);
  assert.equal((await f.host.caller("file", call(f, "file", "ses_job", { title: "t", why: "w" }))).caller.routineId, undefined);
}));


// #662: a task started from Manta's own chat is recorded under Box (that chat's folder), though it works in a project's worktree
async function boxTask(f, patch = {}) {
  const boxDir = join(f.base, "home");
  f.world.dirSlug.set(boxDir, "box");
  f.world.projects.set("box", { slug: "box", canonicalId: "box", displayName: "Box", paths: [] });
  f.world.sessions.ses_boxjob = { id: "ses_boxjob", parentID: "ses_boxlead", directory: boxDir };
  f.world.records.push({ id: "job_box", childSessionID: "ses_boxjob", status: "running", agent: "agent-dev", rootJobId: "job_box", parentDirectory: boxDir, projectKey: "box", ...patch });
}
/** The project a filing from `ses_boxjob` is bound to, after the session ran these tools. */
async function filedAfter(f, tools) {
  const body = call(f, "file", "ses_boxjob", { title: "t", why: "w" });
  f.world.messages.ses_boxjob.unshift({ info: { id: `msg_work${seq}`, role: "assistant" }, parts: tools.map(([tool, input]) => ({ type: "tool", tool, state: { status: "completed", input } })) });
  const out = await f.host.caller("file", body);
  assert.equal(out.refused, undefined, out.refused);
  return out.caller.project;
}

test("a task recorded under Box files into the project its own worktree belongs to", () => run(async (f) => {
  await boxTask(f, { worktree: f.folders[RONDA] });
  assert.equal(await filedAfter(f, []), RONDA);
}));

test("a task with no worktree of its own files into the project it worked in: the folder its commands ran in or the files it changed", async () => {
  for (const tool of [["shell", (dir) => ({ command: "npm test", workdir: dir })], ["shell", (dir) => ({ command: `cd ${dir} && git status` })], ["shell", (dir) => ({ command: `git -C "${dir}" log` })], ["edit", (dir) => ({ path: `${dir}/a.ts` })], ["read", (dir) => ({ path: `${dir}/a.ts` })]]) {
    await run(async (f) => {
      await boxTask(f);
      assert.equal(await filedAfter(f, [[tool[0], tool[1](f.folders[RONDA])]]), RONDA, JSON.stringify(tool[1]("<dir>")));
    });
  }
});

test("a task of a real project whose folder is gone never files into another project it touched", () => run(async (f) => {
  await boxTask(f, { projectKey: "gone" });
  f.world.projects.set("gone", { slug: "gone", canonicalId: "github.com/acme/gone", displayName: "Gone", paths: [join(f.base, "gone")] });
  assert.equal(await filedAfter(f, [["shell", { command: "ls", workdir: f.folders[RONDA] }]]), "gone");
}));

test("what a task worked in decides over what it only read; two projects worked in, or none, leave it under Box for the tracker to ask", () => run(async (f) => {
  await boxTask(f);
  const other = join(f.base, "projects", "atlas");
  await mkdir(other, { recursive: true });
  const ATLAS = "atlas-0123456789";
  f.world.dirSlug.set(other, ATLAS);
  f.world.projects.set(ATLAS, { slug: ATLAS, canonicalId: "github.com/acme/atlas", displayName: "Atlas", paths: [other] });
  assert.equal(await filedAfter(f, []), "box");
  f.world.messages.ses_boxjob = [];
  assert.equal(await filedAfter(f, [["shell", { command: "ls", workdir: f.folders[RONDA] }], ["read", { path: `${other}/README.md` }]]), RONDA);
  f.world.messages.ses_boxjob = [];
  assert.equal(await filedAfter(f, [["shell", { command: "ls", workdir: f.folders[RONDA] }], ["write", { path: `${other}/a.md` }]]), "box");
}));

test("projects:start-target's workspace: the project's latest chat outside the agents' space, and asking registers nothing", () => run(async (f) => {
  const at = (sid, updated) => { f.world.sessions[sid] = { id: sid, directory: f.folders[RONDA], time: { created: 1, updated } }; };
  at("ses_old", 1_000);
  at("ses_shared", 9_000);
  const win = (sid) => [{ index: 1, opencodeSessionId: sid, paneCurrentPath: f.folders[RONDA] }];
  f.world.tmuxProjects.push({ tmuxSession: "manta-agents", defaultCwd: f.folders[RONDA], windows: win("ses_shared") });
  assert.equal(await f.engine.projectChatWorkspace(RONDA), null);
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: win("ses_old") });
  assert.equal(await f.engine.projectChatWorkspace(RONDA), "ws");
}));

// The project's news goes to ONE chat (notify by judgment §3.4, acceptance 14 and 15).
function newsChats({ main = async () => "ses_main", waiting = true } = {}) {
  const calls = { main: 0 };
  const extra = {
    topicsLead: { projectChatOf: async () => null, liveChatOf: async (p) => { calls.main++; return main(p); }, topicInChat: () => ({ ok: false }) },
    trackerHasNews: () => waiting,
    trackerTakeNotes: (_project, { withNews }) => (withNews ? "notes+news" : "notes"),
  };
  const set = (f, ...sids) => {
    const dir = f.folders[RONDA];
    for (const [sid, updated] of [["ses_main", 1_000], ["ses_busy", 9_000]]) f.world.sessions[sid] = { id: sid, directory: dir, time: { created: 1, updated } };
    f.world.tmuxProjects.splice(0, Infinity, { tmuxSession: "ws", defaultCwd: dir, windows: sids.map((sid, i) => ({ index: i + 1, opencodeSessionId: sid, paneCurrentPath: dir })) });
  };
  return { calls, extra, set };
}

test("news goes to the project's main chat when it is open: a busier chat gets its notes without it", async () => {
  const c = newsChats();
  await run(async (f) => {
    c.set(f, "ses_main", "ses_busy");
    assert.equal(await f.host.newsChat(RONDA), "ses_main");
    assert.deepEqual(await f.host.notesFor("ses_busy"), { text: "notes" });
    assert.deepEqual(await f.host.notesFor("ses_main"), { text: "notes+news" });
  }, { extra: c.extra });
});

test("news with the main chat closed goes to the open chat used last; with none open there is no news chat", async () => {
  const c = newsChats();
  await run(async (f) => {
    c.set(f, "ses_busy");
    assert.equal(await f.host.newsChat(RONDA), "ses_busy");
    assert.deepEqual(await f.host.notesFor("ses_busy"), { text: "notes+news" });
    c.set(f);
    assert.equal(await f.host.newsChat(RONDA), null);
  }, { extra: c.extra });
});

test("news when the main chat can't be read goes to the chat used last", async () => {
  const c = newsChats({ main: async () => { throw new Error("topics unreadable"); } });
  await run(async (f) => {
    c.set(f, "ses_main", "ses_busy");
    assert.equal(await f.host.newsChat(RONDA), "ses_busy");
  }, { extra: c.extra });
});

test("with no news waiting a pickup doesn't look up the news chat", async () => {
  const c = newsChats({ waiting: false });
  await run(async (f) => {
    c.set(f, "ses_main", "ses_busy");
    assert.deepEqual(await f.host.notesFor("ses_main"), { text: "notes" });
    assert.equal(c.calls.main, 0);
  }, { extra: c.extra });
});

test("a news post goes to the main chat; another tracker post keeps the chat used last", async () => {
  const c = newsChats();
  await run(async (f) => {
    c.set(f, "ses_main", "ses_busy");
    await f.host.postToManta({ project: RONDA, messageId: "msg_news", text: "news", news: true });
    await f.host.postToManta({ project: RONDA, messageId: "msg_other", text: "other" });
    assert.deepEqual(f.world.prompts.map((p) => p.sessionId ?? p.sessionID), ["ses_main", "ses_busy"]);
  }, { extra: c.extra });
});

test("a failure card takes no answer heard in a call: CONFIRM_REQUIRED before recovery is called, confirmed or not; tapped or spoken on the phone as before", () => {
  const seen = [];
  return run(async (f) => {
    for (const confirmed of [undefined, true]) {
      const got = await f.engine.itemWaitAnswer({ waitId: "fq_1", choice: "Run it again", via: "voice-call", confirmed });
      assert.deepEqual([got.ok, got.code, typeof got.error], [false, "CONFIRM_REQUIRED", "string"]);
    }
    assert.deepEqual(seen, []);
    for (const via of [undefined, "voice"]) await f.engine.itemWaitAnswer({ waitId: "fq_1", choice: "Run it again", via });
    assert.equal(seen.length, 2);
  }, { extra: { failureQuestions: { waits: async () => [], answer: async (i) => { seen.push(i); return { ok: true }; }, dismiss: async () => ({ ok: true }) } } });
});

test("an ask's working conversation is never the project's chat and gets no tracker notes, also after a handoff dropped its mark", () => run(async (f) => {
  const at = (sid, updated, more = {}) => { f.world.sessions[sid] = { id: sid, directory: f.folders[RONDA], time: { created: 1, updated }, ...more }; };
  at("ses_main", 1_000);
  at("ses_marked", 9_000, { metadata: { mantaAsk: "ask_1" } });
  at("ses_successor", 8_000);
  f.world.tmuxProjects.push({ tmuxSession: "ws", defaultCwd: f.folders[RONDA], windows: ["ses_main", "ses_marked", "ses_successor"].map((opencodeSessionId, i) => ({ index: i + 1, opencodeSessionId, paneCurrentPath: f.folders[RONDA] })) });
  assert.deepEqual(await f.engine.ledChatsByProject([RONDA]), { [RONDA]: "ses_main" });
  assert.deepEqual(await f.host.postToManta({ project: RONDA, messageId: "msg_q1", text: "x" }), { ok: true });
  assert.equal(f.world.prompts.at(-1).sessionId, "ses_main");
  assert.deepEqual(await f.host.notesFor("ses_marked"), { text: "" });
  assert.deepEqual(await f.host.notesFor("ses_successor"), { text: "" });
  assert.notEqual((await f.host.notesFor("ses_main")).text, "");
}, { extra: { trackerTakeNotes: (project) => `notes for ${project}`, isAskWorkSession: (sid) => sid === "ses_successor" } }));
