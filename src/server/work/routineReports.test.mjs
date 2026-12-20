// S2: a routine run's filed report becomes a `report` artifact of its project, "for you" (round 9 §2). Real request store and artifact book; the body files are in a temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, existsSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { artifactVerdict, bodyOf, createRoutineReports, isAlreadyOpen, readRunOnSeen, seeReportsOfRuns } from "./routineReports.mjs";

const T0 = 1_800_000_000_000;

function rig({ recordFails = false, onSeen, onRecorded } = {}) {
  let bodies;
  const fx = openFixture({ now: () => T0, bodyPath: (id) => join(bodies, `${id}.md`), onSeen, onRecorded });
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
    assert.deepEqual([stored.for_user, stored.source_key, stored.version_key], [1, "routine-run:run00000001:1", "routine:rtn00001"]);
    assert.deepEqual(JSON.parse(stored.payload), { bodyFile: `${out.id}.md`, chars: 23, routineId: "rtn00001", runId: "run00000001" });
    assert.deepEqual(r.files(), [`${out.id}.md`], "the body is in a file, the row holds none");
  } finally { r.close(); }
});

test("S3 a report's artifact asks the pings to say 'Ready: <routine name>', grouped by the routine; `ping: false` (the routine's notify setting) asks for none", async () => {
  const told = [];
  const r = rig({ onRecorded: (x) => told.push(x.ping) });
  try {
    await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    await r.reports.deliver({ run: r.run({ id: "run00000002" }), routine: r.routine, project: "envie", ping: false });
    assert.deepEqual(told, [{ title: "Digest", requestKey: "routine:rtn00001" }, false]);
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

test("P8 opening a report reads its run, once: Read (get with markSeen) and the seen call both do it; a second open and an artifact of another source do not", async () => {
  const marked = [];
  const r = rig({ onSeen: readRunOnSeen(async (ids) => void marked.push(ids)) });
  try {
    const a = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    assert.deepEqual(marked, [], "recorded, not opened: nothing is read");
    await r.fx.book.get({ id: a.id, markSeen: true });
    await r.fx.book.get({ id: a.id, markSeen: true });
    r.fx.book.seen(a.id);
    assert.deepEqual(marked, [["run00000001"]], "once, with the run's own id");
    const b = await r.reports.deliver({ run: r.run({ id: "run00000002", reportRev: 1 }), routine: r.routine, project: "envie" });
    r.fx.book.seen(b.id);
    assert.deepEqual(marked.at(-1), ["run00000002"], "seen straight away works too (Open, Copy)");
    const other = r.fx.book.record({ ...input({ sourceKey: "file:s:m:c" }), forUser: true });
    r.fx.book.seen(other.row.id);
    assert.equal(marked.length, 2, "a file artifact is not a run's report");
  } finally { r.close(); }
});

test("P8 a run that can't be marked read is warned about; opening the report still succeeds", async () => {
  const warned = [];
  const r = rig({ onSeen: readRunOnSeen(async () => { throw new Error("the store is locked"); }, (...a) => warned.push(a.join(" "))) });
  try {
    const a = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    const opened = await r.fx.book.get({ id: a.id, markSeen: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened.row.ready, false, "the report is seen");
    assert.equal(warned.length, 1);
    assert.match(warned[0], /couldn't mark a run read.*the store is locked/);
  } finally { r.close(); }
});

test("watch: a run that didn't escalate makes no artifact and writes no file; one that tripped its threshold or reached its conclusion does; a digest ignores the word", async () => {
  const r = rig();
  try {
    const watch = { ...r.routine, reportKind: "watch" };
    const flagged = (escalate) => r.run({ report: { outcome: "findings", title: "T", summary: "", body: "b", ...(escalate ? { escalate } : {}) } });
    assert.deepEqual(await r.reports.deliver({ run: flagged(), routine: watch, project: "envie" }), { status: "skipped", reason: "watch-not-escalated" });
    assert.deepEqual(await r.reports.deliver({ run: flagged("urgent"), routine: watch, project: "envie" }), { status: "skipped", reason: "watch-not-escalated" }, "only the two words count");
    assert.deepEqual(r.files(), []);
    assert.equal(r.fx.book.all().rows.length, 0);
    assert.equal((await r.reports.deliver({ run: flagged("threshold"), routine: watch, project: "envie" })).status, "recorded");
    assert.equal((await r.reports.deliver({ run: r.run({ id: "run00000002", report: { outcome: "findings", title: "Done", summary: "", body: "c", escalate: "conclusion" } }), routine: watch, project: "envie" })).status, "recorded");
    assert.equal((await r.reports.deliver({ run: r.run({ id: "run00000003" }), routine: { ...r.routine, reportKind: "digest" }, project: "envie" })).status, "recorded");
    assert.equal(artifactVerdict(r.run(), { reportKind: "watch" }).reason, "watch-not-escalated");
    assert.equal(artifactVerdict(r.run()).ok, true, "no routine given: judged as a digest's");
  } finally { r.close(); }
});

test("watch: escalated runs of one routine are still ONE Ready item (the newest), and a nothing run never makes one", async () => {
  const r = rig();
  try {
    const watch = { ...r.routine, reportKind: "watch" };
    const run = (id, endedAt, title, escalate, outcome = "findings") => r.run({ id, endedAt, report: { outcome, title, summary: "", body: "x", ...(escalate ? { escalate } : {}) } });
    await r.reports.deliver({ run: run("run00000001", T0 - 7_200_000, "Threshold", "threshold"), routine: watch, project: "envie" });
    await r.reports.deliver({ run: run("run00000002", T0 - 3_600_000, "Quiet day"), routine: watch, project: "envie" });
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title), ["Threshold"], "a quiet run changes nothing");
    await r.reports.deliver({ run: run("run00000003", T0 - 1_800_000, "Conclusion", "conclusion"), routine: watch, project: "envie" });
    await r.reports.deliver({ run: run("run00000004", T0 - 600_000, "All clear", "conclusion", "nothing"), routine: watch, project: "envie" });
    assert.deepEqual(r.fx.book.ready({ project: "envie" }).rows.map((x) => x.title), ["Conclusion"]);
    assert.equal(r.fx.book.readyCounts().total, 1);
  } finally { r.close(); }
});

test("a run that was read has its report in Ready set seen: each revision's artifact, once, and a run with none changes nothing", async () => {
  const told = [];
  const r = rig({ onSeen: (e) => told.push(e.payload.runId) });
  try {
    const first = await r.reports.deliver({ run: r.run(), routine: r.routine, project: "envie" });
    assert.equal(r.fx.book.ready({ project: "envie" }).counts.total, 1);
    r.reports.seeReports([{ id: "run00000001", rev: 1 }, { id: "run00000099", rev: 0 }, { id: "run00000098", rev: 2 }]);
    assert.equal(r.fx.book.ready({ project: "envie" }).counts.total, 0, "no longer Ready");
    assert.equal(typeof (await r.fx.book.get({ id: first.id })).row.seenAt, "number");
    // asking again tells the producer nothing more (the artifact changed once)
    r.reports.seeReports([{ id: "run00000001", rev: 1 }]);
    assert.deepEqual(told, ["run00000001"]);
  } finally { r.close(); }
});

test("seeReportsOfRuns asks the book for the source key of every revision up to the newest handed over", () => {
  const keys = [];
  seeReportsOfRuns({ seenBySourceKey: (k) => keys.push(k) }, [{ id: "r1", rev: 3 }, { id: "r2", rev: 0 }]);
  assert.deepEqual(keys, ["routine-run:r1:1", "routine-run:r1:2", "routine-run:r1:3"]);
});
