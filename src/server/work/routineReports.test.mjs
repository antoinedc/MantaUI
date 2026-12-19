// S2: a routine run's filed report becomes a `report` artifact of its project, "for you" (round 9 §2). Real request store and artifact book; the body files are in a temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, existsSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { artifactVerdict, bodyOf, createRoutineReports, isAlreadyOpen } from "./routineReports.mjs";

const T0 = 1_800_000_000_000;

function rig({ recordFails = false } = {}) {
  let bodies;
  const fx = openFixture({ now: () => T0, bodyPath: (id) => join(bodies, `${id}.md`) });
  bodies = join(fx.dir, "bodies");
  mkdirSync(bodies);
  const removed = [];
  const book = recordFails ? { ...fx.book, record: () => { throw new Error("the store is locked"); } } : fx.book;
  const reports = createRoutineReports({
    book, runs: createRunLookup({ handle: fx.handle }),
    writeBody: async (id, text) => writeFileSync(join(bodies, `${id}.md`), text),
    removeBody: async (id) => { removed.push(id); rmSync(join(bodies, `${id}.md`), { force: true }); },
    now: () => T0,
  });
  const files = () => readdirSync(bodies);
  const run = (over = {}) => ({
    id: "run00000001", routineId: "rtn00001", status: "done", sessionID: "ses_run1", jobId: "job_run1", endedAt: T0 - 60_000, reportCount: 1, reportRev: 1,
    report: { outcome: "findings", title: "Signups up 18%", summary: "Two campaigns.", body: "- a\n- b" }, ...over,
  });
  const routine = { id: "rtn00001", name: "Digest", directory: "/proj" };
  return { fx, reports, removed, files, run, routine, close: () => fx.close() };
}

test("S2 a filed findings report is one `report` artifact of the project, for the person, dated when the run ended, that opens as its summary and body", async () => {
  const r = rig();
  try {
    const out = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    assert.equal(out.status, "recorded");
    const [row] = r.fx.book.ready({ project: "envie" }).rows;
    assert.deepEqual([row.id, row.kind, row.source, row.action, row.project, row.title, row.ready, row.createdAt], [out.id, "report", "routine", "read", "envie", "Signups up 18%", true, T0 - 60_000]);
    assert.equal(row.preview, "Two campaigns. - a - b");
    assert.equal(r.fx.book.readyCounts().total, 1);
    const opened = await r.fx.book.get({ id: out.id });
    assert.equal(opened.availability, "available");
    assert.equal(opened.body, "Two campaigns.\n\n- a\n- b");
    const stored = r.fx.handle.get("SELECT payload, for_user, source_key, version_key FROM artifact WHERE id=?", out.id);
    assert.deepEqual([stored.for_user, stored.source_key, stored.version_key], [1, "routine-run:run00000001:1", "routine-run:run00000001"]);
    assert.deepEqual(JSON.parse(stored.payload), { bodyFile: `${out.id}.md`, chars: 23, routineId: "rtn00001", runId: "run00000001" });
    assert.deepEqual(r.files(), [`${out.id}.md`], "the body is in a file, the row holds none");
  } finally { r.close(); }
});

test("S2 'nothing to report', a report the box made from the run's last message, a report whose problems the chat was already told, a run that didn't finish and a run with no project make no artifact and write no file", async () => {
  const r = rig();
  try {
    const cases = [
      [r.run({ report: { outcome: "nothing", title: "All clear", summary: "", body: "" } }), "nothing-to-report", "envie"],
      [r.run({ reportCount: 0 }), "synthesized", "envie"],
      [r.run({ status: "failed" }), "not-done", "envie"],
      [r.run({ report: null }), "no-report", "envie"],
      [r.run({ delivery: { post: false, newItems: [], stillOpen: 2 } }), "already-sent", "envie"],
      [r.run(), "no-project", null],
    ];
    for (const [run, reason, project] of cases) {
      assert.deepEqual(await r.reports.deliver({ run, routine: r.routine, project }), { status: "skipped", reason });
    }
    assert.equal(r.fx.book.all().rows.length, 0);
    assert.deepEqual(r.files(), []);
    assert.equal(artifactVerdict(r.run()).ok, true);
  } finally { r.close(); }
});

test("S2 the artifact is bound to the run's own item, agent and model when the run table knows its session", async () => {
  const r = rig();
  try {
    const item = r.fx.addItem({ project: "envie", number: 7 });
    r.fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,agent,agent_name,model,title,session_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      "job_run1", item, "envie", "routine", "filed", "agent-dev", "Dev", "anthropic/claude-sonnet", "Digest", "ses_run1", "done", T0 - 600_000);
    const out = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    const [row] = r.fx.book.all().rows;
    assert.deepEqual([row.id, row.itemId, row.number, row.agent, row.agentName, row.model], [out.id, item, 7, "agent-dev", "Dev", "anthropic/claude-sonnet"]);
  } finally { r.close(); }
});

test("S2 two unread runs of one routine are ONE Ready item: the newest report; each run's report is still its own row, and another routine keeps its own", async () => {
  const r = rig();
  try {
    const mine = (over) => r.run({ routineId: "rtn00001", ...over });
    const first = await r.reports.deliver({ run: mine({ id: "run00000001", endedAt: T0 - 7_200_000 }), routine: r.routine, project: "envie" });
    const second = await r.reports.deliver({ run: mine({ id: "run00000002", endedAt: T0 - 3_600_000, report: { outcome: "findings", title: "Newer", summary: "", body: "x" } }), routine: r.routine, project: "envie" });
    assert.deepEqual([first.status, second.status], ["recorded", "recorded"]);
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title), ["Newer"]);
    assert.equal(r.fx.book.readyCounts().total, 1);
    assert.equal(r.fx.handle.get("SELECT COUNT(*) AS n FROM artifact").n, 2, "the older report is kept as a row, superseded");
    assert.equal(r.fx.handle.get("SELECT superseded_by FROM artifact WHERE id=?", first.id).superseded_by, second.id);
    // a late report of the OLDER run is dated when that run ended: it never supersedes the newer run's
    await r.reports.deliver({ run: mine({ id: "run00000001", endedAt: T0 - 7_200_000, reportRev: 2, report: { outcome: "findings", title: "Late", summary: "", body: "y" } }), routine: r.routine, project: "envie" });
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title), ["Newer"]);
    // another routine of the project has its own Ready item
    await r.reports.deliver({ run: r.run({ id: "run00000009", routineId: "rtn00002", report: { outcome: "findings", title: "Other", summary: "", body: "z" } }), routine: { id: "rtn00002" }, project: "envie" });
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title).sort(), ["Newer", "Other"]);
  } finally { r.close(); }
});

test("S2 already-sent is the 'Already sent · still open' test: a held-back card with problems still open and nothing the person sent; a late report with none still open is news", () => {
  const run = (delivery, sent = []) => ({ id: "r", status: "done", reportCount: 1, report: { outcome: "findings", title: "T" }, delivery, sent });
  assert.equal(artifactVerdict(run({ post: false, newItems: [], stillOpen: 2 })).reason, "already-sent");
  assert.equal(artifactVerdict(run({ post: false, newItems: [], stillOpen: 0 })).ok, true, "decided by an earlier 'all clear' report: a late findings report is news");
  assert.equal(artifactVerdict(run({ post: false, newItems: [], stillOpen: 2 }, [{ via: "composer" }])).ok, true, "the person already put it in a chat: the label is not shown either");
  assert.equal(artifactVerdict(run({ post: true, newItems: ["a"], stillOpen: 1 })).ok, true);
  assert.equal(isAlreadyOpen(run(undefined)), false);
});

test("S2 asking twice for the same revision makes one artifact and leaves one body file", async () => {
  const r = rig();
  try {
    const first = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    const second = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    assert.deepEqual([second.status, second.id], ["already", first.id]);
    assert.equal(r.fx.book.all().rows.length, 1);
    assert.equal(r.fx.book.readyCounts().total, 1);
    assert.deepEqual(r.files(), [`${first.id}.md`]);
    assert.equal(r.removed.length, 1, "the second attempt's own file was removed");
  } finally { r.close(); }
});

test("S2 a late report (a newer revision of the run's report) replaces the first as the same artifact's newer version; only the newest is Ready", async () => {
  const r = rig();
  try {
    const first = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    const late = await r.reports.deliver({ run: r.run({ reportRev: 2, report: { outcome: "findings", title: "Revised", summary: "", body: "More." } }), routine: r.routine, project: "envie" });
    assert.equal(late.status, "recorded");
    assert.notEqual(late.id, first.id);
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title), ["Revised"]);
    assert.equal(r.fx.book.readyCounts().total, 1);
    assert.deepEqual(r.fx.book.all({ includeOlder: true }).rows.map((x) => x.title).sort(), ["Revised", "Signups up 18%"]);
    assert.equal((await r.fx.book.get({ id: late.id })).body, "More.", "no summary: the body alone");
  } finally { r.close(); }
});

test("S2 a store that can't record the row leaves no stray body file and the error reaches the caller", async () => {
  const r = rig({ recordFails: true });
  try {
    await assert.rejects(r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" }), /the store is locked/);
    assert.deepEqual(r.files(), []);
    assert.equal(r.removed.length, 1);
  } finally { r.close(); }
});

test("S2 bodyOf: summary then body; the title when the report has neither", () => {
  assert.equal(bodyOf({ title: "T", summary: " S ", body: " B " }), "S\n\nB");
  assert.equal(bodyOf({ title: "T", summary: "", body: "" }), "T");
});
