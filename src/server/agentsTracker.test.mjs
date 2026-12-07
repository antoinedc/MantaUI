// The agents engine's side of the work-item tracker: who is calling a tracker tool (from facts the box verified), what an agent says it can
// take (`tracker_duties`), and the dispatcher's one launch. Fakes for opencode, the delegate and the project registry; nothing live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsEngine, checkDraft, parseAgentMd, parseTrackerDuties, buildCreateMd, editAgentMd } from "./agents.mjs";
import { CAP_ERROR } from "./delegate.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture, projectRegistry, RONDA } from "./fixtures/agentProjectFixture.mjs";

const PREMINT = { jobId: "job_11111111-aaaa", childSessionId: "ses_22222222-bbbb", launchMessageId: "msg_33333333-cccc", completionMessageId: "msg_44444444-dddd" };

async function fixture({ human = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-tracker-"));
  const root = join(base, "agents"), home = join(base, "home");
  const { templatesDir, folders, dirSlug } = await makeAgentProjectFixture(base, { scout: true });
  const world = {
    projects: new Map([[RONDA, { slug: RONDA, canonicalId: "github.com/acme/ronda", displayName: "Ronda", paths: [folders[RONDA]] }]]),
    dirSlug, messages: {}, sessions: {}, records: [], started: [], approval: "approve", human, startResult: null, policy: MODES.balanced, jobSeq: 0,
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
    startJob: async (i) => (world.started.push(i), world.startResult ?? { ok: true, job: { id: i.premint?.jobId ?? "job_x" } }),
    startJobWithApproval: async (i) => {
      world.started.push(i);
      if (world.approval === "declined") return { ok: false, error: "declined" };
      return world.startResult ?? { ok: true, job: { id: i.premint?.jobId ?? "job_x" } };
    },
  };
  const engine = createAgentsEngine({
    ...baseDeps, root, home, templatesDir, delegate,
    oc: { ...baseDeps.oc },
    tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
    registry: projectRegistry(world), jobSessionState: async (sid) => (world.records.some((j) => j.childSessionID === sid && j.status === "running") ? "live" : "none"),
    configGet: async () => ({ chatAutoAllow: true }), autonomyPolicy: async () => world.policy, listApprovedModels: async () => [],
    isUserAuthored: async () => world.human, syncState: { refreshNow: async () => {} },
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
const run = async (fn) => { const f = await fixture(); try { return await fn(f); } finally { await f.cleanup(); } };

test("a task the dispatcher started calls as a handler with rights for its one item", () => run(async (f) => {
  const { caller } = await f.host.caller("label", call(f, "label", "ses_dutyjob", { item: "itm_1", note: "done" }));
  assert.deepEqual(caller, { kind: "duty", project: RONDA, itemId: "itm_1", labelId: "lbl_1", id: "dev", jobId: "job_duty", filerKind: "agent", filerId: "dev", capKey: "job_duty_root" });
}));

test("any other task, a routine run and an agent's own conversation call as filers; a task's cap follows its root, a run's its run", () => run(async (f) => {
  const job = await f.host.caller("file", call(f, "file", "ses_job", { title: "t", why: "w" }));
  assert.deepEqual(job.caller, { kind: "filer", project: RONDA, filerKind: "agent", filerId: "dev", jobId: "job_plain", capKey: "job_root" });
  const routine = await f.host.caller("file", call(f, "file", "ses_run", { title: "t", why: "w" }));
  assert.deepEqual(routine.caller, { kind: "filer", project: RONDA, filerKind: "routine", filerId: "rt_1", runId: "run_1", capKey: "run_1" });
}));

test("a lead's chat turn answering a message a person typed is the user's own call; any other turn is a filer", () => run(async (f) => {
  const asked = await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "high" }));
  assert.deepEqual(asked.caller, { kind: "you", project: RONDA, id: "user" });
  f.world.human = false; // a scheduled prompt, a peer's message: nobody typed this
  const scheduled = await f.host.caller("set", call(f, "set", "ses_lead", { item: "#1", priority: "high" }));
  assert.deepEqual(scheduled.caller, { kind: "filer", project: RONDA, filerKind: "agent", filerId: "manta" });
}));

test("a call that is not the live running tool call with the same arguments is refused, and so is a session the tracker doesn't know", () => run(async (f) => {
  const body = call(f, "file", "ses_lead", { title: "t", why: "w" });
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

test("an agent can take work when it exists and is neither Manta nor the Architect; capabilities come from the tracker_duties line", () => run(async (f) => {
  assert.equal(await f.host.hasSeat(RONDA, "dev"), true);
  assert.equal(await f.host.hasSeat(RONDA, "scout"), true);
  assert.equal(await f.host.hasSeat(RONDA, "manta"), false);
  assert.equal(await f.host.hasSeat(RONDA, "architect"), false);
  assert.equal(await f.host.hasSeat(RONDA, "nobody"), false);
  assert.deepEqual(await f.host.capabilities(), [], "the fixture's agents name no duties");
}));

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
