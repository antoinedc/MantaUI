// Every run of a project belongs to an item (spec 2026-12-18-work-modes-backend §1, acceptance A1.*): the binder against a real request store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKFILL_MARKER, REPAIR_MARKER } from "./runItem.mjs";
import { P, Q, runWorld, you } from "./runItemWorld.mjs";

const howOf = (w, job) => w.sql("SELECT how FROM item_run WHERE job_id=?", job.id)?.how;
const itemOf = (w, job) => w.sql("SELECT item_id FROM item_run WHERE job_id=?", job.id)?.item_id;

test("A1.1 a new run with no item files one from its own title: one row, the item active, a work-started event that keeps handed-over work apart", async (t) => {
  const w = runWorld(t);
  const job = w.job({ title: "Fix the table", requestTracking: { request: { requestId: "req_1" } } });
  const { item } = await w.bind(job);
  assert.deepEqual({ project: item.project, how: item.how, number: item.number }, { project: P, how: "filed", number: 1 });
  const row = w.rows()[0];
  assert.deepEqual({ job: row.job_id, item: row.item_id, kind: row.kind, how: row.how, status: row.status, agent: row.agent, agentName: row.agent_name, model: row.model, session: row.session_id, parent: row.parent_session_id },
    { job: job.id, item: item.id, kind: "task", how: "filed", status: "running", agent: "agent-dev", agentName: "Dev", model: "anthropic/claude", session: job.childSessionID, parent: "ses_chat" });
  const filed = w.item(item.id);
  assert.deepEqual({ state: filed.state_category, title: filed.title, filer: [filed.filer_kind, filed.filer_id] }, { state: "active", title: "Fix the table", filer: ["box", "launch"] });
  assert.match(filed.why, /^Filed for a task started without an item \(Dev\)$/);
  assert.ok(w.sql("SELECT 1 AS x FROM item_link WHERE item_id=? AND kind='job' AND ref=?", item.id, job.id), "the job link the fleet view still reads");
  assert.ok(w.sql("SELECT 1 AS x FROM item_link WHERE item_id=? AND kind='request' AND ref='req_1'", item.id), "the request it came from");
  const [started] = w.events(item.id, "work-started");
  assert.deepEqual({ ...started.data }, { jobId: job.id, agent: "agent-dev", model: "anthropic/claude", how: "filed", handoff: true, requestId: "req_1" });
});

test("A1.1 a tracker dispatch's run takes the dispatch's item (R0) and writes no second work-started", async (t) => {
  const w = runWorld(t);
  const { item, jobId } = await w.dispatchJob();
  const before = w.events(item.id, "work-started").length;
  const job = w.job({ id: jobId });
  const out = await w.bind(job);
  assert.equal(out.item.id, item.id);
  assert.deepEqual([howOf(w, job), w.rows()[0].kind], ["dispatch", "tracker"]);
  assert.equal(w.events(item.id, "work-started").length, before, "the dispatcher's own event stands");
});

test("A1.1 a named item (R1), including a routine's own, takes the run; one in another project is not found", async (t) => {
  const w = runWorld(t);
  const mine = await w.file("Mine");
  const other = await w.file("Theirs", Q);
  const named = w.job();
  assert.equal((await w.bind(named, { named: { item: `#${mine.number}` } })).item.id, mine.id);
  assert.equal(howOf(w, named), "named");
  const byId = w.job({ routine: { routineId: "rt1", runId: "run1" }, title: "Weekly check" });
  assert.equal((await w.bind(byId, { named: { item: mine.id } })).item.id, mine.id);
  assert.deepEqual([howOf(w, byId), w.rows().at(-1).kind, w.rows().at(-1).routine_id], ["named", "routine", "rt1"]);
  const stranger = w.job({ title: "Elsewhere" });
  const out = await w.bind(stranger, { named: { item: other.id } });
  assert.equal(out.item.how, "filed", "an item of another project is not this project's");
  assert.match(w.warnings.join("\n"), /isn't in proj-1/);
});

test("A1.1 a continuing round takes the item of the run it continues (R2), adoption too; an adopted session with no run behind it gets nothing", async (t) => {
  const w = runWorld(t);
  const first = w.job();
  const { item } = await w.bind(first);
  const round = w.job({ continues: first.id });
  assert.equal((await w.bind(round)).item.id, item.id);
  assert.equal(howOf(w, round), "continues");
  const adoptedFromRound = w.job({ origin: "subagent", completionOwner: "opencode", continues: round.id, projectKey: undefined, parentDirectory: "/repo" });
  w.folders.set("/repo", P);
  assert.equal((await w.bind(adoptedFromRound, { adopted: true })).item.id, item.id);
  const child = w.job({ origin: "subagent", completionOwner: "opencode", sessionParentID: first.childSessionID, projectKey: undefined });
  assert.equal((await w.bind(child, { adopted: true })).item.id, item.id, "a session started from a run's own session");
  const observed = w.job({ origin: "observed", completionOwner: "opencode", continues: round.id });
  assert.deepEqual(await w.bind(observed, { adopted: true }), { skip: "not-a-run" }, "a session Manta merely observes is no run, even in a run's own session");
  const stray = w.job({ origin: "subagent", completionOwner: "opencode", sessionParentID: "ses_nobody", projectKey: undefined });
  assert.deepEqual(await w.bind(stray, { adopted: true }), { skip: "not-a-run" });
  assert.equal(w.rows("SELECT * FROM item_run WHERE job_id=?", stray.id).length, 0);
});

test("A1.1 a queued run is bound as queued and starting it moves the same row to running, once", async (t) => {
  const w = runWorld(t);
  const job = w.job({ status: "queued", startedAt: null });
  const { item } = await w.bind(job);
  assert.deepEqual([w.rows()[0].status, w.rows()[0].started_at], ["queued", null]);
  w.now += 5_000;
  await w.bind({ ...job, status: "running", startedAt: w.now });
  assert.equal(w.rows().length, 1);
  assert.deepEqual([w.rows()[0].status, w.rows()[0].started_at, w.rows()[0].item_id], ["running", w.now, item.id]);
  assert.equal(w.events(item.id, "work-started").length, 1);
});

test("A1.1 the code version a launch starts from belongs to the run that recorded it (R3a)", async (t) => {
  const w = runWorld(t);
  const first = w.job();
  const { item } = await w.bind(first);
  // the request store's own facts: an attempt of the first run's operation recorded the code-version evidence
  const h = w.store.trackerHandle();
  h.run("INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) VALUES ('enr_1','ses_root',?,1,0)", P);
  h.run("INSERT INTO request(id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at) VALUES ('req_1','enr_1',?,1,1,'t','o','{}','ses_root',0,0)", P);
  h.run("INSERT INTO operation(id,producer_key,input_hash,enrollment_id,request_id,request_revision,source_span,intent,agent,status,job_id) VALUES ('op_1','pk','h','enr_1','req_1',1,'{}','{}','dev','started',?)", first.id);
  h.run("INSERT INTO attempt(id,operation_id,request_id,request_revision,session_id,agent,inputs,status) VALUES ('att_1','op_1','req_1',1,'ses_att','dev','[]','started')");
  h.run("INSERT INTO evidence(id,request_id,request_revision,attempt_id,source_key,input_hash,kind,recorded_at,data) VALUES ('evd_1','req_1',1,'att_1','sk','h','code-version',0,'{}')");
  const next = w.job({ title: "Review it", requestTracking: { inputEvidenceIds: ["evd_missing", "evd_1"] } });
  assert.equal((await w.bind(next)).item.id, item.id);
  assert.equal(howOf(w, next), "code-version");
});

test("A1.1 the branch of the folder a run starts from belongs to an earlier run (R3b)", async (t) => {
  const w = runWorld(t);
  const first = w.job({ branch: "job/fix-the-table" });
  const { item } = await w.bind(first);
  w.branches.set("/wt/fix-the-table", { branch: "job/fix-the-table", isDefault: false });
  const lead = w.job({ title: "Another look", parentDirectory: "/wt/fix-the-table" });
  assert.equal((await w.bind(lead)).item.id, item.id);
  assert.deepEqual([howOf(w, lead), w.rows().at(-1).from_branch], ["branch", "job/fix-the-table"]);
});

test("a run whose title is longer than 70 characters files an item with a title cut at a word boundary and the full title in its why; the item is still shared by launches of the same title", async (t) => {
  const w = runWorld(t);
  const full = "Fix the table that lists every task of the project when more than fifty are open";
  const a = await w.bind(w.job({ title: full }));
  const row = w.item(a.item.id);
  assert.equal(row.title, "Fix the table that lists every task of the project when more than…");
  assert.ok(row.title.length <= 70);
  assert.equal(row.why, `Filed for a task started without an item (Dev) (Full title: ${full})`);
  assert.equal(w.events(row.id, "created")[0].data.title, row.title);
  const b = await w.bind(w.job({ title: full }));
  assert.equal(b.item.id, a.item.id, "the dedupe key is the full title's");
});

test("A1.2 the order holds when the rules disagree: dispatch > named > continues > branch > filing", async (t) => {
  const w = runWorld(t);
  const named = await w.file("Named");
  const earlier = w.job({ branch: "job/earlier", title: "Earlier work" });
  const { item: earlierItem } = await w.bind(earlier);
  w.branches.set("/wt/earlier", { branch: "job/earlier", isDefault: false });
  const all = { continues: earlier.id, parentDirectory: "/wt/earlier" };
  // a named item beats continues (and the branch)
  const a = w.job(all);
  assert.equal((await w.bind(a, { named: { item: `#${named.number}` } })).item.id, named.id);
  // continues beats the branch
  const otherBranch = w.job({ branch: "job/other", title: "Other work" });
  const { item: otherItem } = await w.bind(otherBranch);
  w.branches.set("/wt/other", { branch: "job/other", isDefault: false });
  const b = w.job({ continues: earlier.id, parentDirectory: "/wt/other" });
  assert.equal((await w.bind(b)).item.id, earlierItem.id);
  assert.notEqual(earlierItem.id, otherItem.id);
  // the branch beats filing
  const c = w.job({ parentDirectory: "/wt/other", title: "A brand new title" });
  assert.equal((await w.bind(c)).item.id, otherItem.id);
  // the dispatch's item beats a named one
  const { item: tracked, jobId } = await w.dispatchJob();
  const d = w.job({ id: jobId });
  assert.equal((await w.bind(d, { named: { item: `#${named.number}` } })).item.id, tracked.id);
  assert.equal(howOf(w, d), "dispatch");
});

test("A1.4 two launches with one title in a project share one filed item (case, punctuation and spacing aside); another project files its own", async (t) => {
  const w = runWorld(t);
  const a = await w.bind(w.job({ title: "Fix the  table!" }));
  const b = await w.bind(w.job({ title: "fix the table" }));
  assert.equal(a.item.id, b.item.id);
  assert.equal(w.item(a.item.id).seen_again, 1);
  const c = await w.bind(w.job({ title: "Fix the table", projectKey: Q }));
  assert.notEqual(c.item.id, a.item.id);
  assert.deepEqual([w.items(P).length, w.items(Q).length], [1, 1]);
});

test("A1.5 filing never reads the launching message: only the run's own title decides the item", async (t) => {
  const w = runWorld(t);
  const a = await w.bind(w.job({ title: "Fix the table", prompt: "ok", request: "Yes that's fine", excerpt: "keep going" }));
  const b = await w.bind(w.job({ title: "Fix the table", prompt: "something else entirely", request: "retry 5 handoffs", excerpt: "try again" }));
  assert.equal(a.item.id, b.item.id);
  const c = await w.bind(w.job({ title: "Fix the chair", prompt: "ok", request: "Yes that's fine" }));
  assert.notEqual(c.item.id, a.item.id);
});

test("a routine's runs share one item filed from its name; a run of one in no project, or an architect round, gets none", async (t) => {
  const w = runWorld(t);
  const run = (n) => w.job({ routine: { routineId: "rt9", runId: `run${n}` }, title: "Duplicate check", name: "routine-duplicate-check" });
  const a = await w.bind(run(1));
  const b = await w.bind(run(2));
  assert.equal(a.item.id, b.item.id);
  assert.equal(w.item(a.item.id).dedupe_key, "routine:rt9");
  assert.deepEqual(await w.bind(w.job({ projectKey: undefined, parentDirectory: "/home/dev/.manta/agents/x" })), { skip: "no-project" });
  assert.deepEqual(await w.bind(w.job({ architect: { mode: "build" } })), { skip: "not-a-run" });
  assert.deepEqual(await w.bind(w.job({ origin: "observed", completionOwner: "opencode" })), { skip: "not-a-run" });
  assert.equal(w.rows().length, 2);
});

test("A1.7 a run's end writes work-ended with agent and model, once, and never a second one for a dispatch", async (t) => {
  const w = runWorld(t);
  const job = w.job({ endHead: "c0ffee", baseSha: "base", endReason: "done" });
  const { item } = await w.bind(job);
  w.now += 60_000;
  assert.deepEqual(w.end(job, { endHead: "c0ffee", baseSha: "base" }), { ended: true });
  const [ended] = w.events(item.id, "work-ended");
  assert.deepEqual(ended.data, { jobId: job.id, status: "done", agent: "agent-dev", model: "anthropic/claude" });
  const row = w.rows()[0];
  assert.deepEqual({ status: row.status, endedAt: row.ended_at, version: row.code_version }, { status: "done", endedAt: w.now, version: "c0ffee" });
  assert.deepEqual(w.end(job), { ended: false }, "idempotent");
  assert.equal(w.events(item.id, "work-ended").length, 1);
  const { item: tracked, jobId } = await w.dispatchJob();
  const run = w.job({ id: jobId });
  await w.bind(run);
  w.end(run, { endHead: "same", baseSha: "same" });
  assert.equal(w.events(tracked.id, "work-ended").length, 0, "the tracker writes its own for a dispatch");
  assert.equal(w.sql("SELECT code_version FROM item_run WHERE job_id=?", jobId).code_version, null, "no commit: no code version");
});

test("A1.8 R6: after its only run ends an unlabelled item is open; with an open label, a waiting dispatch or another live run it stays active", async (t) => {
  const w = runWorld(t);
  const only = w.job();
  const { item } = await w.bind(only);
  assert.equal(w.item(item.id).state_category, "active");
  w.end(only);
  assert.equal(w.item(item.id).state_category, "open");
  const [back] = w.events(item.id, "state-set");
  assert.deepEqual([back.actor, back.data], [{ kind: "system", id: "runs" }, { state: "open", reason: "nothing running" }]);
  // another live run
  const one = w.job({ title: "Same work" });
  const two = w.job({ title: "same work" });
  const { item: shared } = await w.bind(one);
  await w.bind(two);
  w.end(one);
  assert.equal(w.item(shared.id).state_category, "active");
  w.end(two);
  assert.equal(w.item(shared.id).state_category, "open");
  // an open label keeps it
  const labelled = w.job({ title: "Labelled work" });
  const { item: l } = await w.bind(labelled);
  await w.engine.label(you(), { item: l.id, add: ["L1"], note: "n" });
  const h = w.store.trackerHandle();
  h.run("UPDATE dispatch SET state='ended' WHERE item_id=?", l.id); // (its step is open but nothing waits to launch for it)
  w.end(labelled);
  assert.equal(w.item(l.id).state_category, "active", "an open label keeps the item going");
  // a launch still waiting keeps it too, label or not
  const waiting = w.job({ title: "Waiting work" });
  const { item: wi } = await w.bind(waiting);
  await w.engine.label(you(), { item: wi.id, add: ["L1"], note: "n" });
  h.run("UPDATE item_label SET removed_at=1 WHERE item_id=?", wi.id);
  w.end(waiting);
  assert.equal(w.item(wi.id).state_category, "active", "a waiting launch keeps the item going");
});

test("A1.8 R6 never wakes the sorter or sets a chase window for an item that has a priority", async (t) => {
  const w = runWorld(t);
  const job = w.job();
  const { item } = await w.bind(job);
  w.store.trackerHandle().run("UPDATE item SET priority='normal', sort_due_at=NULL WHERE id=?", item.id);
  w.end(job);
  const row = w.item(item.id);
  assert.deepEqual([row.state_category, row.sort_due_at, row.deadline_at], ["open", null, null]);
});

test("A1.9 with the store failing the launch is not held: the bind throws, and the sweep binds the record later", async (t) => {
  const w = runWorld(t);
  const job = w.job({ itemPending: true, itemPendingAt: w.now });
  const failing = { ...w.engine.workSeam, tx: () => { throw new Error("database is locked"); } };
  const { createRunBinder } = await import("./runItem.mjs");
  const broken = createRunBinder({ seam: failing, identify: async () => ({ slug: P }), now: () => w.now, log: { warn() {} } });
  await assert.rejects(broken.bindRun(job), /database is locked/);
  assert.equal(w.rows().length, 0);
  const { stamps } = await w.binder.sweep([job]);
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].id, job.id);
  assert.equal(stamps[0].patch.item.project, P);
  assert.equal(stamps[0].patch.itemPending, undefined);
  assert.equal(w.rows().length, 1);
});

test("A1.9 a record pending for more than 10 minutes is logged once", async (t) => {
  const w = runWorld(t);
  const job = w.job({ itemPending: true, itemPendingAt: w.now - 11 * 60_000, projectKey: "proj-none" });
  const failing = { ...w.engine.workSeam, tx: () => { throw new Error("database is locked"); } };
  const { createRunBinder } = await import("./runItem.mjs");
  const broken = createRunBinder({ seam: failing, identify: async () => null, now: () => w.now, log: { warn: (m) => w.warnings.push(m) } });
  await broken.sweep([job]);
  await broken.sweep([job]);
  assert.equal(w.warnings.filter((m) => /has had no item for 11 min/.test(m)).length, 1);
});

test("the sweep settles live rows: a finished record ends its run, a record that is gone makes it lost, a running one stays", async (t) => {
  const w = runWorld(t);
  const finished = w.job({ title: "One" });
  const gone = w.job({ title: "Two" });
  const going = w.job({ title: "Three" });
  const queued = w.job({ title: "Four", status: "queued", startedAt: null });
  for (const j of [finished, gone, going, queued]) await w.bind(j);
  w.now += 1000;
  await w.binder.sweep([{ ...finished, status: "failed", finishedAt: w.now, error: "boom" }, going, { ...queued, status: "running", startedAt: w.now }]);
  const status = Object.fromEntries(w.rows().map((r) => [r.job_id, r.status]));
  assert.deepEqual(status, { [finished.id]: "failed", [gone.id]: "lost", [going.id]: "running", [queued.id]: "running" });
  assert.equal(w.sql("SELECT end_reason FROM item_run WHERE job_id=?", gone.id).end_reason, "record-gone");
  assert.equal(w.item(w.sql("SELECT item_id FROM item_run WHERE job_id=?", gone.id).item_id).state_category, "open", "R6 applies to a lost run too");
});

test("a run launched on Auto records the model it turns out to run on: at the bind when Auto routed it, later (the sweep) when only the child's own messages say; a named model is never replaced", async (t) => {
  const w = runWorld(t);
  const routed = w.job({ title: "Routed" }); // launch.model: what Auto sent it to
  const silent = w.job({ title: "Silent", launch: {} }); // nothing named, nothing routed: the box default, unknown until the child answers
  const named = w.job({ title: "Named", launch: { model: { providerID: "openai", modelID: "gpt-6-sol" } }, requestedModel: "openai/gpt-6-sol" });
  for (const j of [routed, silent, named]) await w.bind(j);
  const flags = () => Object.fromEntries(w.rows().map((r) => [r.job_id, [r.model, r.auto_routed]]));
  assert.deepEqual(flags(), { [routed.id]: ["anthropic/claude", 1], [silent.id]: [null, 1], [named.id]: ["openai/gpt-6-sol", 0] });
  // the 10 s activity poll stamps the model the child used on the record; the next sweep carries it to the run's row
  w.now += 1000;
  const watched = (silentModel) => [routed, { ...silent, model: silentModel }, { ...named, model: "google/other" }];
  await w.binder.sweep(watched("anthropic/claude-sonnet-5-5"));
  assert.deepEqual(flags(), { [routed.id]: ["anthropic/claude", 1], [silent.id]: ["anthropic/claude-sonnet-5-5", 1], [named.id]: ["openai/gpt-6-sol", 0] });
  // once known it stays: a later observation (a model switch inside the run) does not rewrite the row
  await w.binder.sweep(watched("openai/changed"));
  assert.equal(flags()[silent.id][0], "anthropic/claude-sonnet-5-5");
  // and the end settles it too
  w.end({ ...silent, model: "anthropic/claude-sonnet-5-5" });
  assert.equal(w.sql("SELECT model FROM item_run WHERE job_id=?", silent.id).model, "anthropic/claude-sonnet-5-5");
});

test("a bind that comes twice (a resume, a second call) changes nothing but the run's own facts", async (t) => {
  const w = runWorld(t);
  const job = w.job();
  const first = await w.bind(job);
  const again = await w.bind({ ...job, childSessionID: "ses_resumed" });
  assert.deepEqual(again, first);
  assert.equal(w.rows().length, 1);
  assert.equal(w.rows()[0].session_id, "ses_resumed");
  assert.equal(w.events(first.item.id, "work-started").length, 1);
  assert.equal(itemOf(w, job), first.item.id);
});

test("A1.10 the backfill runs once: one row per launched or ended dispatch and per job link, facts from the record or the item's events, none for a waiting dispatch", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  const { jobId } = await w.dispatchJob(); // a launched dispatch
  h.run("UPDATE dispatch SET state='launched' WHERE job_id=?", jobId);
  const waiting = await w.file("Waits");
  await w.engine.label(you(), { item: waiting.id, add: ["L1"], note: "n" }); // a dispatch that has not launched is not a run yet
  const linked = await w.file("Linked by a handoff");
  h.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'job','job_kept_00001')", linked.id);
  h.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'job','job_pruned_0001')", linked.id);
  const eventData = (data) => JSON.stringify(data);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-started','{}',?,1000)", linked.id, eventData({ jobId: "job_pruned_0001", agent: "agent-dev", model: "openai/gpt", handoff: true }));
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-ended','{}',?,5000)", linked.id, eventData({ jobId: "job_pruned_0001", status: "failed" }));
  const record = { id: "job_kept_00001", status: "done", finishedAt: 9000, createdAt: 2000, startedAt: 2500, agent: "agent-rev", agentName: "Rev", title: "Review it", branch: "job/review", childSessionID: "ses_k", parentSessionID: "ses_p", launch: { model: { providerID: "a", modelID: "b" } }, endReason: "completed" };
  const out = w.binder.backfill([record]);
  assert.deepEqual(out, { rows: 3, already: false });
  const rows = Object.fromEntries(w.rows().map((r) => [r.job_id, r]));
  assert.equal(rows[jobId].kind, "tracker");
  assert.equal(rows[jobId].status, "lost", "no record, no end event");
  assert.equal(rows[jobId].how, "backfill");
  assert.deepEqual(
    { status: rows.job_kept_00001.status, agent: rows.job_kept_00001.agent, model: rows.job_kept_00001.model, branch: rows.job_kept_00001.branch, title: rows.job_kept_00001.title, ended: rows.job_kept_00001.ended_at },
    { status: "done", agent: "agent-rev", model: "a/b", branch: "job/review", title: "Review it", ended: 9000 });
  assert.deepEqual(
    { status: rows.job_pruned_0001.status, model: rows.job_pruned_0001.model, agent: rows.job_pruned_0001.agent, created: rows.job_pruned_0001.created_at, ended: rows.job_pruned_0001.ended_at, title: rows.job_pruned_0001.title },
    { status: "failed", model: "openai/gpt", agent: "agent-dev", created: 1000, ended: 5000, title: "Linked by a handoff" });
  assert.ok(w.sql("SELECT 1 AS x FROM work_meta WHERE key=?", BACKFILL_MARKER));
  // a second boot is a no-op
  assert.deepEqual(w.binder.backfill([record]), { rows: 0, already: true });
  assert.equal(w.rows().length, 3);
});

test("the branch match is read from the database first: git is asked for the default branch only when an earlier run has that branch", async (t) => {
  const w = runWorld(t);
  w.branches.set("/wt/new", { branch: "job/never-seen", isDefault: false });
  await w.bind(w.job({ parentDirectory: "/wt/new", title: "Nobody has this branch" }));
  assert.deepEqual(w.gitCalls, [["branch", "/wt/new"]], "no earlier run on the branch: the default-branch read is skipped");
  await w.bind(w.job({ branch: "job/seen", title: "Owner of the branch" }));
  w.branches.set("/wt/seen", { branch: "job/seen", isDefault: false });
  w.gitCalls.length = 0;
  await w.bind(w.job({ parentDirectory: "/wt/seen", title: "On the branch" }));
  assert.deepEqual(w.gitCalls, [["branch", "/wt/seen"], ["default", "/wt/seen"]]);
});

test("a title the launch didn't give (a first sentence, a name slug, none) never dedupes: each launch files its own item", async (t) => {
  const w = runWorld(t);
  const generic = (over = {}) => w.job({ titleSource: "fallback", title: "You are a reviewer", ...over });
  const a = await w.bind(generic());
  const b = await w.bind(generic());
  assert.notEqual(a.item.id, b.item.id, "the first sentence of a prompt is no name for the work");
  const untitled = () => w.job({ titleSource: undefined, title: undefined, name: "you-are-a-reviewer" });
  const c = await w.bind(untitled());
  const d = await w.bind(untitled());
  assert.notEqual(c.item.id, d.item.id);
  assert.equal(w.item(c.item.id).title, "you-are-a-reviewer");
  const none = () => w.job({ titleSource: undefined, title: undefined, name: undefined });
  const e = await w.bind(none());
  assert.equal(w.item(e.item.id).title, "Untitled task");
  assert.notEqual((await w.bind(none())).item.id, e.item.id, "\"Untitled task\" is not one piece of work");
  const given1 = await w.bind(w.job({ title: "Ship the report" }));
  const given2 = await w.bind(w.job({ title: "ship the report" }));
  assert.equal(given1.item.id, given2.item.id, "a title the launch gave still dedupes");
});

// ---- the run table holds launches that really started, and follows them to their real end (tracker #149) ----

const noRows = (w, jobId) => w.rows("SELECT * FROM item_run WHERE job_id=?", jobId).length === 0;

test("#149 C: a request reservation is no run: the sweep binds nothing for it and files no item; the real launch under the same id then binds to the item it names", async (t) => {
  const w = runWorld(t);
  w.binder.backfill([]); // (records made after the backfill are the sweep's to bind)
  w.now += 1000;
  const mine = await w.file("Named by the launch");
  const items = w.items().length;
  const reservation = { id: "job_reserved_1", origin: "delegate", completionOwner: "manta", status: "running", launchState: "request-reserved", engine: "v2",
    parentSessionID: "ses_chat", parentDirectory: "/repo", projectKey: P, requestTracking: { request: { requestId: "req_9" } }, createdAt: w.now, startedAt: w.now };
  assert.deepEqual(await w.binder.sweep([reservation]), { stamps: [] });
  assert.deepEqual(await w.bind(reservation), { skip: "not-started" });
  assert.equal(w.rows().length, 0);
  assert.equal(w.items().length, items, "no \"Untitled task\" item");
  const real = w.job({ id: "job_reserved_1", launchState: "creating", requestTracking: { request: { requestId: "req_9" } } });
  assert.equal((await w.bind(real, { named: { item: `#${mine.number}` } })).item.id, mine.id);
  assert.equal(howOf(w, real), "named");
  // a queued request-bound launch is a real run waiting for a slot: it is bound
  const queued = w.job({ id: "job_reserved_2", status: "queued", startedAt: null, launchState: "request-reserved" });
  assert.equal((await w.bind(queued)).item.how, "filed");
  assert.equal(w.sql("SELECT status FROM item_run WHERE job_id=?", queued.id).status, "queued");
});

test("#149 B: a launch the box rolled back takes its row back; the retry under the same job id binds again and its real end reaches the row", async (t) => {
  const w = runWorld(t);
  const { item, jobId } = await w.dispatchJob();
  const startsBefore = w.events(item.id, "work-started").length;
  const job = w.job({ id: jobId });
  await w.bind(job);
  w.now += 1000;
  assert.deepEqual(w.binder.unbindRun(jobId), { removed: true });
  assert.ok(noRows(w, jobId));
  assert.ok(!w.sql("SELECT 1 AS x FROM item_link WHERE item_id=? AND kind='job' AND ref=?", item.id, jobId), "its job link goes too");
  assert.equal(w.item(item.id).state_category, "active", "R6: the item still has its waiting launch");
  await w.binder.sweep([]); // (the record is gone: the sweep must not mark anything lost)
  assert.ok(noRows(w, jobId));
  w.now += 60_000;
  await w.bind(job); // the retry, same id
  w.now += 800_000;
  assert.deepEqual(w.end(job), { ended: true });
  const rows = w.rows();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].ended_at, rows[0].end_reason], ["done", w.now, null]);
  assert.equal(w.events(item.id, "work-started").length, startsBefore, "the binder wrote no second start for a dispatch");
});

test("#149 B: a named launch rolled back and relaunched under a new job id: the first id has no row, the second binds to the named item; only a live row is taken back", async (t) => {
  const w = runWorld(t);
  const mine = await w.file("15 job worktree placement");
  const first = w.job({ id: "job_e64b" });
  assert.equal((await w.bind(first, { named: { item: `#${mine.number}` } })).item.id, mine.id);
  assert.equal(w.item(mine.id).state_category, "active");
  assert.deepEqual(w.binder.unbindRun(first.id), { removed: true });
  assert.ok(noRows(w, first.id));
  assert.equal(w.item(mine.id).state_category, "open", "R6: nothing runs for it now");
  const second = w.job({ id: "job_f1bc" });
  assert.equal((await w.bind(second, { named: { item: `#${mine.number}` } })).item.id, mine.id);
  assert.equal(howOf(w, second), "named");
  assert.equal(w.rows().length, 1);
  // a run that ended is history, never taken back; an unknown id is nothing
  w.end(second);
  assert.deepEqual(w.binder.unbindRun(second.id), { removed: false });
  assert.deepEqual(w.binder.unbindRun("job_nobody"), { removed: false });
  assert.equal(w.sql("SELECT status FROM item_run WHERE job_id=?", second.id).status, "done");
});

test("#149 B2: a row lost because its record vanished comes back when the record is live again; a lost row for another reason or an ended one never does", async (t) => {
  const w = runWorld(t);
  const job = w.job();
  const { item } = await w.bind(job);
  w.now += 1000;
  await w.binder.sweep([]);
  assert.deepEqual([w.rows()[0].status, w.rows()[0].end_reason], ["lost", "record-gone"]);
  assert.equal(w.item(item.id).state_category, "open");
  w.now += 5000;
  assert.equal((await w.bind({ ...job, childSessionID: "ses_again" })).item.id, item.id);
  const row = w.rows()[0];
  assert.deepEqual([row.status, row.ended_at, row.end_reason, row.session_id, w.item(item.id).state_category], ["running", null, null, "ses_again", "active"]);
  // done is done
  w.end(job);
  await w.bind(job);
  assert.equal(w.rows()[0].status, "done");
  // lost for another reason stays lost
  const other = w.job({ title: "Other" });
  await w.bind(other);
  w.store.trackerHandle().run("UPDATE item_run SET status='lost', ended_at=1, end_reason='something-else' WHERE job_id=?", other.id);
  await w.bind(other);
  assert.equal(w.sql("SELECT status FROM item_run WHERE job_id=?", other.id).status, "lost");
});

test("#149 A: the backfill writes a run only for a launch it can prove started, and only with times it observed", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  // an ended dispatch whose current job id never launched, its back-off pushed into the future
  const never = await w.file("Never launched");
  await w.file("Makes the labels"); // (the engine sets a project's labels up with its first item)
  h.run("INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,attempts,next_at) SELECT 'dsp_never',?,id,1,'ended','h3','job_never_0001','ses_x','msg_x','msg_y',3,? FROM label LIMIT 1", never.id, w.now + 86_400_000);
  // a job link with no record and no event
  const linked = await w.file("Linked");
  h.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'job','job_bare_00001')", linked.id);
  // a job link whose item says it started
  h.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'job','job_seen_00001')", linked.id);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-started','{}',?,1234)", linked.id, JSON.stringify({ jobId: "job_seen_00001", agent: "agent-dev" }));
  const out = w.binder.backfill([]);
  assert.equal(out.rows, 1);
  assert.ok(noRows(w, "job_never_0001"));
  assert.ok(noRows(w, "job_bare_00001"));
  assert.deepEqual(w.rows().map((r) => [r.job_id, r.created_at, r.started_at]), [["job_seen_00001", 1234, 1234]]);
  assert.ok(w.rows().every((r) => r.created_at <= w.now), "no invented time");
});

test("#149 repair: once, phantom backfill rows go, lost rows that really ended take their end from the item's own event, the items settle; a second boot does nothing", async (t) => {
  const w = runWorld(t);
  const h = w.store.trackerHandle();
  w.binder.backfill([]); // (marks the backfill done on an empty world; the rows below are what the old backfill wrote)
  const item = await w.file("Reviewed");
  h.run("UPDATE item SET state_category='active' WHERE id=?", item.id);
  const insert = (jobId, status, startedAt, endedAt, reason, created) => h.run(
    "INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,'tracker','backfill','t',?,?,?,?,?)", jobId, item.id, P, status, created, startedAt, endedAt, reason);
  insert("job_phantom_a", "lost", null, null, null, w.now + 86_400_000); // never launched, a future invented time
  insert("job_phantom_b", "lost", null, null, null, w.now);
  insert("job_proved", "lost", 500, null, null, 500); // it did start: stays
  insert("job_wrongly_lost", "lost", 600, w.now - 10, "record-gone", 600); // really ended done
  insert("job_lost_for_real", "lost", 700, w.now - 10, "record-gone", 700); // no end event: stays lost
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-ended','{}',?,9000)", item.id, JSON.stringify({ jobId: "job_wrongly_lost", status: "done", agent: "h3" }));
  const out = w.binder.repair();
  assert.deepEqual(out, { phantom: 2, ended: 1, already: false });
  const status = Object.fromEntries(w.rows().map((r) => [r.job_id, [r.status, r.ended_at, r.end_reason]]));
  assert.deepEqual(status, { job_proved: ["lost", null, null], job_wrongly_lost: ["done", 9000, null], job_lost_for_real: ["lost", w.now - 10, "record-gone"] });
  assert.equal(w.item(item.id).state_category, "open", "R6 for the item it touched");
  assert.ok(w.sql("SELECT 1 AS x FROM work_meta WHERE key=?", REPAIR_MARKER));
  assert.equal(w.rows("SELECT * FROM item_run WHERE created_at>?", w.now).length, 0);
  assert.deepEqual(w.binder.repair(), { phantom: 0, ended: 0, already: true });
  assert.equal(w.rows().length, 3);
});
