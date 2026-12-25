// The recovery ledger records one row per failing piece of work, with a confirmed cause, and does nothing else.
// The cases are the shapes of the real failures, with invented names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "../artifactFixture.mjs";
import { planProblems } from "../queryPlan.mjs";
import { LOST_MACHINE_MESSAGE, LOST_RUN_MESSAGE } from "../../delegate.mjs";
import { createRecoveryLedger, planLimitOfEnd, SQL, RECOVERY_WINDOW_MS } from "./ledger.mjs";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const GONE = "could not start: Session folder /srv/work/orchard-debug no longer exists";

function rig({ folder = { exists: false, mounted: true }, usable = null, reset = null, startedAt = null } = {}) {
  let clock = T0;
  const fx = openFixture({ now: () => clock });
  const jobs = [];
  const warnings = [];
  const ledger = createRecoveryLedger({
    handle: fx.handle,
    loadJobs: async () => jobs,
    folderState: async () => folder,
    usableAccounts: async () => usable,
    planLimit: () => (reset ? { resetsAt: reset } : null),
    processStartedAt: async () => startedAt,
    now: () => clock,
    log: { warn: (...a) => warnings.push(a.join(" ")) },
  });
  /** A run of `itemId` and its record. */
  const run = (id, itemId, { status = "failed", at = T0 - HOUR, endReason = null, job = {} } = {}) => {
    fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, itemId, "orchard", "task", "filed", "Digest", status, at - 1000, at - 1000, status === "running" ? null : at, endReason);
    jobs.push({ id, status, createdAt: at - 1000, endReason, ...job });
  };
  const rows = () => fx.handle.all("SELECT * FROM recovery ORDER BY first_failed_at, latest_job_id");
  const item = (over) => fx.addItem({ project: "orchard", ...over });
  return { fx, ledger, run, rows, item, jobs, warnings, at: (t) => (clock = t), close: () => fx.close() };
}

test("a folder deleted under seven routines: seven rows, one group, recovering for four hours", async () => {
  const r = rig();
  try {
    for (let i = 1; i <= 7; i++) {
      r.run(`job_${i}`, r.item(), { job: { error: GONE } });
      await r.ledger.jobEnded(r.jobs.at(-1));
    }
    const rows = r.rows();
    assert.equal(rows.length, 7);
    assert.deepEqual([...new Set(rows.map((x) => `${x.cause} ${x.state} ${x.group_key}`))], ["folder-missing recovering orchard|folder-missing|/srv/work/orchard-debug"]);
    assert.equal(rows[0].deadline_at, T0 - HOUR + RECOVERY_WINDOW_MS);
    assert.equal(rows[0].quiet, 0);
  } finally { r.close(); }
});

test("a refused audit and a cut-off outreach each get their own group; an unconfirmed text is unknown", async () => {
  const r = rig({ folder: { exists: true, mounted: true } });
  try {
    r.run("job_audit", r.item(), { job: { error: "the provider blocked it", failure: { type: "provider.content-filter" } } });
    r.run("job_mail", r.item(), { endReason: "time-limit", job: { error: "reached its time limit of 30 min" } });
    r.run("job_text", r.item(), { job: { error: GONE } });
    await r.ledger.sweep();
    const by = Object.fromEntries(r.rows().map((x) => [x.latest_job_id, x]));
    assert.equal(by.job_audit.cause, "refused");
    assert.equal(by.job_audit.group_key, `orchard|refused|${by.job_audit.item_id}`);
    assert.equal(by.job_mail.cause, "time-limit");
    assert.equal(by.job_text.cause, "unknown");
  } finally { r.close(); }
});

test("a lost sign-in groups without the project; a plan limit never asks and has no deadline; a restart is confirmed by opencode's start", async () => {
  const signedOut = rig({ usable: 0 });
  const limited = rig({ reset: T0 + HOUR });
  const restarted = rig({ startedAt: T0 - HOUR - 500 });
  const machineLost = rig({ startedAt: T0 - HOUR - 500 });
  try {
    signedOut.run("job_a", signedOut.item(), { job: { error: "401 token revoked", model: "acme/large" } });
    limited.run("job_a", limited.item(), { job: { model: "acme/large" } });
    restarted.run("job_a", restarted.item(), { job: { error: LOST_RUN_MESSAGE } });
    machineLost.run("job_a", machineLost.item(), { job: { error: LOST_MACHINE_MESSAGE } });
    for (const x of [signedOut, limited, restarted, machineLost]) await x.ledger.sweep();
    assert.equal(signedOut.rows()[0].group_key, "signed-out|acme");
    assert.deepEqual([limited.rows()[0].cause, limited.rows()[0].group_key, limited.rows()[0].deadline_at], ["plan-limit", null, null]);
    assert.equal(restarted.rows()[0].cause, "restart");
    assert.equal(machineLost.rows()[0].cause, "restart", "a lost machine is grouped as before its own message");
  } finally { for (const x of [signedOut, limited, restarted, machineLost]) x.close(); }
});

test("a task whose sign-in had expired, on a box that is signed in, is recorded so and grouped by project and provider", async () => {
  const r = rig({ usable: 1 });
  try {
    r.run("job_a", r.item(), { job: { error: "provider.auth: OAuth access token has expired", model: "acme/large", failure: { type: "provider.auth" } } });
    await r.ledger.sweep();
    const [row] = r.rows();
    assert.deepEqual([row.cause, row.subject, row.group_key, row.state], ["sign-in-expired", "acme", "orchard|sign-in-expired|acme", "recovering"]);
    assert.equal(row.deadline_at, T0 - HOUR + RECOVERY_WINDOW_MS);
  } finally { r.close(); }
});

test("the first sweep adopts, quietly, only the last 24 h that still count; a second sweep adds nothing", async () => {
  const r = rig();
  try {
    r.run("job_new", r.item());
    r.run("job_old", r.item(), { at: T0 - 25 * HOUR });
    const held = r.item();
    r.run("job_held", held);
    r.fx.handle.run("UPDATE item SET held=? WHERE id=?", "a question", held);
    r.run("job_stopped", r.item(), { status: "stopped" });
    await r.ledger.sweep();
    assert.deepEqual(r.rows().map((x) => [x.latest_job_id, x.quiet]), [["job_new", 1]]);
    const before = r.rows();
    await r.ledger.sweep();
    assert.deepEqual(r.rows(), before);
  } finally { r.close(); }
});

test("after adoption the sweep records a missed end, not quietly", async () => {
  const r = rig();
  try {
    await r.ledger.sweep();
    r.run("job_missed", r.item(), { at: T0 + 1000 });
    r.at(T0 + 2000);
    await r.ledger.sweep();
    assert.deepEqual(r.rows().map((x) => [x.latest_job_id, x.quiet]), [["job_missed", 0]]);
  } finally { r.close(); }
});

/** A task the tracker started, cut off by a restart: its `work-ended` event names the step it was for. */
function trackerStep(r, jobId, itemId, { stepOpen }) {
  const h = r.fx.handle;
  h.run("INSERT OR IGNORE INTO label(id,project_slug,name,handlers,next) VALUES ('lab_build','orchard','needs build','[]','[]')");
  h.run("INSERT INTO item_label(item_id,label_id,round,added_at,removed_at) VALUES (?,'lab_build',1,1,?)", itemId, stepOpen ? null : 2);
  h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'work-ended','{}',?,?)", itemId, JSON.stringify({ label: "needs build", round: 1, jobId }), T0);
  h.run("INSERT INTO dispatch (id,item_id,label_id,round,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES (?,?,'lab_build',1,'waiting',?,?,?,?,?)", `d_${jobId}`, itemId, `next_${jobId}`, `ses_${jobId}`, `m_${jobId}`, `c_${jobId}`, T0);
}

test("tracker tasks that had left a commit and moved to their next step get no active row, at the end or by sweep", async () => {
  const r = rig();
  try {
    for (const id of ["job_305", "job_333", "job_384"]) {
      const item = r.item();
      r.run(id, item, { job: { error: LOST_RUN_MESSAGE } });
      trackerStep(r, id, item, { stepOpen: false });
      await r.ledger.jobEnded(r.jobs.at(-1));
    }
    await r.ledger.sweep();
    assert.deepEqual(r.rows(), []);
  } finally { r.close(); }
});

test("a tracker task waiting for its retry of the same step is recorded, and settled once the step closes", async () => {
  const r = rig();
  try {
    const item = r.item();
    r.run("job_a", item);
    trackerStep(r, "job_a", item, { stepOpen: true });
    await r.ledger.jobEnded(r.jobs.at(-1));
    assert.equal(r.rows()[0].state, "recovering");
    r.fx.handle.run("UPDATE item_label SET removed_at=3 WHERE item_id=?", item);
    await r.ledger.sweep();
    assert.deepEqual([r.rows()[0].state, r.rows()[0].settled_as], ["settled", "superseded"]);
  } finally { r.close(); }
});

test("a retry that fails updates the same row without restarting the clock; a success settles it; a later failure is a new row", async () => {
  const r = rig();
  try {
    const item = r.item();
    r.run("job_1", item, { at: T0 - 3 * HOUR });
    await r.ledger.jobEnded(r.jobs.at(-1));
    r.run("job_2", item, { at: T0 - 2 * HOUR, endReason: "stalled" });
    await r.ledger.jobEnded(r.jobs.at(-1));
    assert.deepEqual(r.rows().map((x) => [x.latest_job_id, x.cause, x.first_failed_at, x.deadline_at]), [["job_2", "stalled", T0 - 3 * HOUR, T0 - 3 * HOUR + RECOVERY_WINDOW_MS]]);
    r.run("job_3", item, { status: "done", at: T0 - HOUR });
    await r.ledger.jobEnded(r.jobs.at(-1));
    assert.deepEqual([r.rows()[0].state, r.rows()[0].settled_as], ["settled", "fixed"]);
    r.run("job_4", item, { at: T0 });
    await r.ledger.jobEnded(r.jobs.at(-1));
    assert.equal(r.rows().length, 2);
    assert.equal(r.rows()[1].first_failed_at, T0);
  } finally { r.close(); }
});

test("a task with no item keeps one row across its continuations", async () => {
  const r = rig();
  try {
    r.run("job_1", null, { at: T0 - 2 * HOUR });
    await r.ledger.jobEnded(r.jobs.at(-1));
    r.run("job_2", null, { at: T0 - HOUR, job: { rootJobId: "job_1" } });
    await r.ledger.jobEnded(r.jobs.at(-1));
    await r.ledger.sweep();
    assert.deepEqual(r.rows().map((x) => [x.root_job_id, x.latest_job_id, x.state]), [["job_1", "job_2", "recovering"]]);
  } finally { r.close(); }
});

test("a closed item settles its row; a fact that can't be read leaves the cause unconfirmed and says so", async () => {
  let fail = true;
  const r = rig();
  const ledger = createRecoveryLedger({ handle: r.fx.handle, loadJobs: async () => r.jobs, folderState: async () => { if (fail) throw new Error("disk trouble"); }, usableAccounts: async () => null, planLimit: () => null, processStartedAt: async () => null, now: () => T0, log: { warn: (m) => r.warnings.push(m) } });
  try {
    const item = r.item();
    r.run("job_a", item, { job: { error: GONE } });
    await ledger.jobEnded(r.jobs.at(-1));
    assert.equal(r.rows()[0].cause, "unknown");
    assert.match(r.warnings[0], /couldn't read the folder for job_a/);
    r.fx.handle.run("UPDATE item SET state_category='done' WHERE id=?", item);
    await ledger.sweep();
    assert.equal(r.rows()[0].settled_as, "superseded");
  } finally { r.close(); }
});

test("a task the user stopped settles its row", async () => {
  const r = rig();
  try {
    const item = r.item();
    r.run("job_a", item, { at: T0 - 2 * HOUR });
    await r.ledger.jobEnded(r.jobs.at(-1));
    r.run("job_b", item, { status: "stopped", at: T0 - HOUR });
    await r.ledger.jobEnded(r.jobs.at(-1));
    assert.deepEqual([r.rows()[0].state, r.rows()[0].settled_as], ["settled", "superseded"]);
  } finally { r.close(); }
});

test("a row that fails at adoption holds the marker back, so the next sweep adopts it, still quietly", async () => {
  const r = rig();
  const marker = () => r.fx.handle.get("SELECT value FROM work_meta WHERE key='recovery_adopted_at'");
  try {
    r.run("job_a", r.item());
    r.run("job_b", r.item());
    r.fx.handle.run("CREATE TRIGGER refuse_b BEFORE INSERT ON recovery WHEN NEW.latest_job_id='job_b' BEGIN SELECT RAISE(ABORT,'disk trouble'); END");
    await r.ledger.sweep();
    assert.equal(marker(), undefined);
    r.fx.handle.run("DROP TRIGGER refuse_b");
    await r.ledger.sweep();
    assert.deepEqual(r.rows().map((x) => [x.latest_job_id, x.quiet]).sort(), [["job_a", 1], ["job_b", 1]]);
    assert.ok(marker());
  } finally { r.close(); }
});

test("tasks cut off by one restart share a group, though each read its start time a little differently", async () => {
  const r = rig();
  let reading = 0;
  const ledger = createRecoveryLedger({ handle: r.fx.handle, loadJobs: async () => r.jobs, folderState: async () => null, usableAccounts: async () => null, planLimit: () => null, processStartedAt: async () => T0 - HOUR - 3000 + 2000 * reading++, now: () => T0, log: { warn: (m) => r.warnings.push(m) } });
  try {
    for (const id of ["job_a", "job_b"]) {
      r.run(id, r.item(), { at: T0 - 2 * HOUR, job: { error: LOST_RUN_MESSAGE } });
      await ledger.jobEnded(r.jobs.at(-1));
    }
    assert.equal(reading, 2);
    assert.deepEqual(r.rows().map((x) => x.cause), ["restart", "restart"]);
    assert.equal(new Set(r.rows().map((x) => `${x.cause} ${x.subject} ${x.group_key}`)).size, 1);
  } finally { r.close(); }
});

test("the ledger's statements are answered from indexes", () => {
  const r = rig();
  try {
    assert.deepEqual(planProblems(r.fx.handle, SQL, { forbid: ["item_run", "item", "item_event", "recovery"] }), []);
  } finally { r.close(); }
});

test("a later sweep keeps the cause confirmed at the end, though the fact has since changed", async () => {
  const folder = { exists: false, mounted: true };
  const r = rig({ folder });
  try {
    r.run("job_a", r.item(), { job: { error: GONE } });
    await r.ledger.jobEnded(r.jobs.at(-1));
    folder.exists = true;
    await r.ledger.sweep();
    assert.equal(r.rows()[0].cause, "folder-missing");
  } finally { r.close(); }
});

test("a routine run is held while its row is active, and a late report closes it", async () => {
  const r = rig();
  try {
    r.run("job_r", r.item());
    r.fx.handle.run("UPDATE item_run SET run_id='run_1' WHERE job_id='job_r'");
    await r.ledger.sweep();
    assert.equal(r.ledger.holdsRun("run_1"), true);
    r.ledger.closeRun("run_1");
    assert.deepEqual([r.ledger.holdsRun("run_1"), r.rows()[0].settled_as], [false, "fixed"]);
  } finally { r.close(); }
});

test("a typed quota end suggests a plan limit even when the words are generic, read on its own account; the stored reset confirms it", () => {
  const asked = [];
  const limits = { limitOfJob: () => null, limitOf: (...a) => (asked.push(a), { limited: true, resetsAt: T0 + HOUR }) };
  const job = { model: "anthropic/large", failure: { type: "provider.quota", seatId: "seat-a" } };
  assert.equal(planLimitOfEnd(limits, job).resetsAt, T0 + HOUR);
  assert.deepEqual(asked, [["anthropic", "seat-a", "large"]]);
  assert.equal(planLimitOfEnd({ ...limits, limitOf: () => ({ limited: false }) }, job), null);
  assert.equal(planLimitOfEnd(limits, { model: "anthropic/large", failure: { type: "provider.auth" } }), null);
});
