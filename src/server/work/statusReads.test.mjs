// The project status rule and the reads built on it (spec 2026-12-18-work-modes-backend §4, §6, acceptance A4.1, A4.2) against a real request store:
// runs go in through the run binder and the tracker engine, the way the box makes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { P, Q, statusWorld, T0, you } from "./statusWorld.mjs";
import { HOUR_MS, MAX_AGE_MS } from "./statusReads.mjs";
import { createWorkFeed } from "./feed.mjs";
import { createStatusBlock } from "./feedWiring.mjs";

const rule = async (w, project = P) => (await w.reads.statusOf(project)).rule;
const matched = (rows) => rows.filter((r) => r.matched).map((r) => r.state);

test("A4.1 a project with nothing running, waiting or asked is quiet", async (t) => {
  const w = statusWorld(t);
  assert.equal(await w.status(), "quiet");
  assert.deepEqual(matched(await rule(w)), ["quiet"]);
});

test("A4.1 a question for the person makes it needs-you", async (t) => {
  const w = statusWorld(t);
  w.askYou(P, 2);
  assert.equal(await w.status(), "needs-you");
  assert.equal(await w.status(Q), "quiet", "another project's question is not this project's");
});

test("A4.1 a failed run nobody picked up is failed; one that ended more than 24 hours ago is not", async (t) => {
  const w = statusWorld(t);
  await w.ended("failed", { agoMs: 60_000 });
  assert.equal(await w.status(), "failed");
  assert.equal((await w.home()).facts.failedOpen, 1);
  const old = statusWorld(t);
  await old.ended("failed", { agoMs: 25 * HOUR_MS });
  assert.equal(await old.status(), "quiet");
});

test("A4.1 a failed run is picked up by a newer run on the same item, a hold on it, or a row of it waiting to start", async (t) => {
  // a newer run on the same item
  const a = statusWorld(t);
  const failed = await a.ended("failed", { agoMs: 120_000 });
  const itemId = a.sql("SELECT item_id FROM item_run WHERE job_id=?", failed.id).item_id;
  assert.equal(await a.status(), "failed");
  const next = a.job({ title: "Retry" });
  await a.bind(next, { named: { item: itemId } });
  a.versions.bump(P);
  assert.equal(await a.status(), "on-track", "the item has a newer run now: it was picked up, and a run is running");
  // a hold on the item
  const b = statusWorld(t);
  const heldRun = await b.ended("failed", { agoMs: 60_000 });
  b.store.trackerHandle().run("UPDATE item SET held=? WHERE id=(SELECT item_id FROM item_run WHERE job_id=?)", JSON.stringify({ reason: "x", text: "t", since: T0 }), heldRun.id);
  b.versions.bump(P);
  assert.equal(await b.status(), "quiet");
  // a row of the item waiting to start
  const c = statusWorld(t);
  const retried = await c.ended("failed", { agoMs: 60_000 });
  const retryItem = c.sql("SELECT item_id FROM item_run WHERE job_id=?", retried.id).item_id;
  await c.engine.label({ kind: "you", id: "user", project: P }, { item: retryItem, add: ["L3"], note: "n" });
  c.versions.bump(P);
  assert.equal((await c.home()).facts.failedOpen, 0);
  assert.notEqual(await c.status(), "failed");
});

// ---- a failure counts only while it is still current (a run cut off by a restart is failed until its restart exists) ----------------------------------------
const CUT_OFF = "the run was cut off — opencode stopped before it finished";
/** A run on the same item as `failed`: the box's restart of it (`over.status`: queued by default), created after the failure ended. */
async function restart(w, failed, over = {}) {
  const itemId = w.sql("SELECT item_id FROM item_run WHERE job_id=?", failed.id).item_id;
  const next = w.job({ title: "Restart", status: "queued", ...over });
  await w.bind(next, { named: { item: itemId } });
  w.versions.bump(P);
  return next;
}
const failedOpen = async (w) => (await w.home()).facts.failedOpen;

test("a run cut off with no restart is failed", async (t) => {
  const w = statusWorld(t);
  await w.ended("failed", { agoMs: 5 * 60_000, endReason: CUT_OFF });
  assert.equal(await w.status(), "failed");
  assert.equal(await failedOpen(w), 1);
});

test("a cut-off run whose restart is queued, running or waiting to launch is no longer failed", async (t) => {
  const q = statusWorld(t);
  const cut = await q.ended("failed", { agoMs: 5 * 60_000, endReason: CUT_OFF });
  assert.equal(await failedOpen(q), 1, "before the restart exists");
  await restart(q, cut);
  assert.equal(await failedOpen(q), 0, "queued");
  assert.notEqual(await q.status(), "failed");
  const r = statusWorld(t);
  const cutR = await r.ended("failed", { agoMs: 5 * 60_000, endReason: CUT_OFF });
  await restart(r, cutR, { status: "running" });
  assert.equal(await failedOpen(r), 0, "running");
  assert.equal(await r.status(), "on-track");
  const x = statusWorld(t);
  const cutX = await x.ended("failed", { agoMs: 5 * 60_000, endReason: CUT_OFF });
  const itemId = x.sql("SELECT item_id FROM item_run WHERE job_id=?", cutX.id).item_id;
  await x.engine.label(you(P), { item: itemId, add: ["L3"], note: "n" });
  x.versions.bump(P);
  assert.equal(await failedOpen(x), 0, "a row of the item waiting to launch");
});

test("a restart that itself fails is a failure again, once", async (t) => {
  const w = statusWorld(t);
  const cut = await w.ended("failed", { agoMs: 10 * 60_000, endReason: CUT_OFF });
  const again = await restart(w, cut, { status: "running" });
  assert.equal(await failedOpen(w), 0);
  w.now += 60_000;
  w.binder.runEnded({ ...again, status: "failed", finishedAt: w.now, endReason: "time-limit" });
  w.versions.bump(P);
  assert.equal(await w.status(), "failed");
  assert.equal(await failedOpen(w), 1, "the item has one failure standing, not two");
});

test("a failure that a later run finished well is not failed", async (t) => {
  const w = statusWorld(t);
  const failed = await w.ended("failed", { agoMs: 10 * 60_000, endReason: "time-limit" });
  const retry = await restart(w, failed, { status: "running" });
  w.now += 60_000;
  w.binder.runEnded({ ...retry, status: "done", finishedAt: w.now });
  w.versions.bump(P);
  assert.equal(await failedOpen(w), 0);
  assert.equal(await w.status(), "quiet");
});

test("the project's status and failed count are the same in work:counts, work:home, the rule table and work:project, whatever the failure's state", async (t) => {
  const w = statusWorld(t);
  const feed = createWorkFeed({ handle: w.store.trackerHandle(), versionOf: (project) => w.versions.of(project), now: () => w.now, statusBlock: createStatusBlock(w.reads) });
  const read = async () => {
    const [counts, home, rule, project] = [await w.reads.counts(), await w.home(), await w.reads.statusOf(P), await feed.project({ project: P })];
    assert.deepEqual([counts.projects[P].status, home.status, rule.state, project.status.state], Array(4).fill(counts.projects[P].status));
    assert.equal(project.facts.failedOpen, home.facts.failedOpen);
    assert.equal(rule.rule.find((r) => r.state === "failed").counts.failed, home.facts.failedOpen);
    return { status: counts.projects[P].status, failed: home.facts.failedOpen };
  };
  assert.deepEqual(await read(), { status: "quiet", failed: 0 });
  const cut = await w.ended("failed", { agoMs: 5 * 60_000, endReason: CUT_OFF });
  assert.deepEqual(await read(), { status: "failed", failed: 1 });
  await restart(w, cut);
  assert.deepEqual(await read(), { status: "blocked", failed: 0 });
});

test("A4.1 a queued run with nothing running is blocked", async (t) => {
  const w = statusWorld(t);
  await w.run({ status: "queued" });
  assert.equal(await w.status(), "blocked");
  assert.deepEqual((await w.home()).facts, { running: 0, queued: 1, launchable: 0, finishedSinceLook: 0, needs: 0, ready: 0, failedOpen: 0, waits: [] });
});

test("A4.1 waits on a plan limit or the box's gates with nothing running are blocked; the same waits beside a running run are on-track", async (t) => {
  const w = statusWorld(t);
  const one = await w.waitingRow();
  w.limitRow(one.dispatch, { resetsAt: T0 + 3_600_000 });
  const two = await w.waitingRow();
  w.limitRow(two.dispatch, { resetsAt: T0 + 7_200_000 });
  const three = await w.waitingRow();
  w.waitRow(three.dispatch.id, "slots");
  w.versions.bump(P);
  assert.equal(await w.status(), "blocked");
  assert.deepEqual((await w.home()).facts.waits, [{ kind: "plan", scope: "project", provider: "Codex", count: 2, until: T0 + 3_600_000 }, { kind: "slots", scope: "project", count: 1 }]);
  await w.run();
  assert.equal(await w.status(), "on-track", "work still runs, so the waits don't block the project");
  assert.equal((await w.home()).facts.waits.length, 2, "and the waits are still told");
});

test("A4.1 a tracker row waiting to launch, with no wait on it, is on-track; one held back or handled by Manta alone is not", async (t) => {
  const w = statusWorld(t);
  const row = await w.waitingRow();
  w.versions.bump(P);
  assert.equal(await w.status(), "on-track");
  w.waitRow(row.dispatch.id, "slots");
  w.versions.bump(P);
  assert.equal(await w.status(), "blocked", "the row now waits on the box's slots");
  const held = statusWorld(t);
  const h = await held.waitingRow();
  held.store.trackerHandle().run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "x", text: "t", since: T0 }), h.item.id);
  held.versions.bump(P);
  assert.equal(await held.status(), "quiet");
  const manta = statusWorld(t);
  const m = await manta.waitingRow();
  manta.store.trackerHandle().run("UPDATE dispatch SET handler='manta' WHERE id=?", m.dispatch.id);
  manta.versions.bump(P);
  assert.equal(await manta.status(), "quiet");
});

test("A4.1 precedence: needs-you beats failed; failed beats blocked and on-track; blocked needs nothing running", async (t) => {
  const w = statusWorld(t);
  await w.ended("failed");
  await w.run({ status: "queued" });
  assert.equal(await w.status(), "failed", "failed outranks blocked (a queued run waits too)");
  w.askYou(P, 1);
  assert.equal(await w.status(), "needs-you", "needs-you and failed together: needs-you");
  assert.deepEqual(matched(await rule(w)), ["needs-you", "failed", "blocked"]);
  const x = statusWorld(t);
  await x.run();
  await x.run({ status: "queued" });
  assert.equal(await x.status(), "on-track", "a queued run beside a running one is not blocked");
  await x.ended("failed");
  assert.equal(await x.status(), "failed", "failed outranks on-track");
});

test("A4.2 the rule table lists the five states in order, with this project's counts, and matched agrees with the state", async (t) => {
  const w = statusWorld(t);
  w.askYou(P, 2);
  await w.run();
  await w.run({ status: "queued" });
  await w.ended("failed");
  const { state, rule: rows } = await w.reads.statusOf(P);
  assert.equal(state, "needs-you");
  assert.deepEqual(rows.map((r) => r.state), ["needs-you", "failed", "blocked", "on-track", "quiet"]);
  assert.equal(rows.find((r) => r.matched).state, state, "the first matching row is the state");
  assert.deepEqual(rows.map((r) => [r.state, r.matched]), [["needs-you", true], ["failed", true], ["blocked", false], ["on-track", true], ["quiet", false]]);
  assert.deepEqual(rows[0].counts, { needs: 2 });
  assert.deepEqual(rows[1].counts, { failed: 1 });
  assert.deepEqual(rows[2].counts, { running: 1, queued: 1, waiting: 0, limits: 0 });
  assert.deepEqual(rows[3].counts, { running: 1, launchable: 0 });
});

test("work:counts: the box and each project's status, needs, ready and running", async (t) => {
  const w = statusWorld(t);
  w.askYou(P, 2);
  w.needs.total += 1; // a decision tied to no project is in the box total only
  w.ready = { byProject: { [P]: 3 }, total: 4 };
  await w.run();
  await w.run();
  const counts = await w.reads.counts();
  assert.deepEqual(counts.box, { needs: 3, ready: 4 });
  assert.deepEqual(counts.projects, { [P]: { status: "needs-you", needs: 2, ready: 3, running: 2 }, [Q]: { status: "quiet", needs: 0, ready: 0, running: 0 } });
  assert.equal(typeof counts.version, "number");
});

test("work:home: the facts of each project and the box, and the strip of runs finished per hour for the last 24 hours", async (t) => {
  const w = statusWorld(t);
  w.now = T0 + 30 * 60_000; // half past the hour: the last bar is the hour that has not ended
  const hourEnd = Math.floor(w.now / HOUR_MS) * HOUR_MS + HOUR_MS;
  await w.ended("done", { agoMs: 10 * 60_000 });
  await w.ended("done", { agoMs: 20 * 60_000 });
  await w.ended("failed", { agoMs: 2 * HOUR_MS + 5 * 60_000 });
  await w.ended("done", { agoMs: 23 * HOUR_MS });
  await w.ended("done", { agoMs: 25 * HOUR_MS }); // past the 24 hours: not on the strip
  await w.run();
  const home = await w.reads.home();
  const p = home.projects.find((x) => x.slug === P);
  assert.equal(p.strip.length, 24);
  assert.equal(p.strip[23], 2, "the current hour");
  const hourOf = (agoMs) => 23 - Math.floor((hourEnd - (w.now - agoMs) - 1) / HOUR_MS);
  assert.equal(p.strip[hourOf(2 * HOUR_MS + 5 * 60_000)], 1, "a failed run is a finished run too");
  assert.equal(p.strip[hourOf(23 * HOUR_MS)], 1);
  assert.equal(p.strip.reduce((a, b) => a + b, 0), 4);
  assert.deepEqual(home.projects.find((x) => x.slug === Q).strip, Array(24).fill(0));
  assert.equal(p.facts.running, 1);
  assert.equal(p.facts.finishedSinceLook, 3, "no look yet: the last day's finished (done) runs");
  assert.deepEqual(home.box.facts.running, 1);
  assert.deepEqual(home.box.facts.finishedSinceLook, 3);
  assert.deepEqual(home.projects.map((x) => x.name), ["Project one", "Project two"]);
});

test("finished since you last looked counts the done runs after the mark, at most 7 days back", async (t) => {
  const w = statusWorld(t);
  await w.ended("done", { agoMs: 3 * HOUR_MS });
  await w.ended("done", { agoMs: 1 * HOUR_MS });
  await w.ended("failed", { agoMs: 30 * 60_000 });
  assert.equal((await w.home()).facts.finishedSinceLook, 2);
  w.store.trackerHandle().run("INSERT INTO project_mark(project_slug,last_looked_at,updated_at) VALUES (?,?,?)", P, w.now - 2 * HOUR_MS, w.now);
  w.versions.bump(P);
  assert.equal((await w.home()).facts.finishedSinceLook, 1, "only the run after the mark");
  w.store.trackerHandle().run("UPDATE project_mark SET last_looked_at=? WHERE project_slug=?", w.now - 30 * 86_400_000, P);
  w.versions.bump(P);
  assert.equal((await w.home()).facts.finishedSinceLook, 2, "a mark older than a week reaches back a week, which holds both");
});

test("a task whose item has a run going or queued is not counted as waiting: waits and launchable are the project's tasks that wait for nothing else", async (t) => {
  const w = statusWorld(t);
  const busy = await w.waitingRow();
  w.waitRow(busy.dispatch.id, "slots");
  const idle = await w.waitingRow();
  w.waitRow(idle.dispatch.id, "slots");
  const free = await w.waitingRow();
  w.versions.bump(P);
  assert.deepEqual([(await w.home()).facts.waits[0].count, (await w.home()).facts.launchable], [2, 1]);
  const h = w.store.trackerHandle();
  h.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at,started_at) VALUES (?,?,?,?,?,?,?,?,?)", "job_live", busy.item.id, P, "task", "filed", "Going", "running", T0, T0);
  h.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", "job_q", free.item.id, P, "task", "filed", "Queued", "queued", T0);
  h.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", "job_q2", busy.item.id, P, "task", "filed", "Second round", "queued", T0); // queued beside a run that is going
  w.versions.bump(P);
  const facts = (await w.home()).facts;
  assert.deepEqual([facts.waits[0].count, facts.launchable, facts.running, facts.queued], [1, 0, 1, 1], "#busy runs (its second, queued run is not counted as queued), #free's run is queued, only #idle waits");
});

test("the box facts sum the projects: waits of one provider are one wait, with the earliest reset", async (t) => {
  const w = statusWorld(t);
  const a = await w.waitingRow(P);
  const b = await w.waitingRow(Q);
  w.limitRow(a.dispatch, { resetsAt: T0 + 9_000_000, project: P });
  w.limitRow(b.dispatch, { resetsAt: T0 + 5_000_000, project: Q });
  w.versions.bump(P);
  const { box } = await w.reads.home();
  assert.deepEqual(box.facts.waits, [{ kind: "plan", scope: "box", provider: "Codex", count: 2, until: T0 + 5_000_000 }], "the box's row says it adds the projects up");
  const mine = (await w.reads.home()).projects.find((p) => p.slug === P).facts.waits;
  assert.deepEqual(mine, [{ kind: "plan", scope: "project", provider: "Codex", count: 1, until: T0 + 9_000_000 }], "a project's own row counts its own tasks");
});

test("the answer is kept until a write moves the box's version, the Needs-you counts change, or time passes", async (t) => {
  const w = statusWorld(t);
  let reads = 0;
  const h = w.store.trackerHandle();
  const counting = { ...h, all: (...a) => { reads += 1; return h.all(...a); }, get: (...a) => { reads += 1; return h.get(...a); } };
  const reader = w.readsOver(counting);
  await reader.home();
  const first = reads;
  assert.ok(first > 0);
  await reader.counts();
  await reader.home();
  assert.equal(reads, first, "answered from the snapshot: no statement ran");
  w.versions.bump(P);
  await reader.home();
  assert.ok(reads > first, "a write moved the version");
  const second = reads;
  w.askYou(P, 1);
  await reader.counts();
  assert.ok(reads > second, "the Needs-you counts changed");
  const third = reads;
  w.now += MAX_AGE_MS + 1;
  await reader.counts();
  assert.ok(reads > third, "a minute without a hint: the registry's project list is read again");
});

test("a failure leaves the status when its 24 hours are over, with no write to say so", async (t) => {
  const w = statusWorld(t);
  await w.ended("failed", { agoMs: 24 * HOUR_MS - 30_000 });
  assert.equal(await w.status(), "failed");
  w.now += 29_000;
  assert.equal(await w.status(), "failed", "kept while it is still in the window");
  w.now += 2_000;
  assert.equal(await w.status(), "quiet", "the snapshot expired when the failure left the window, well before the minute's end");
});

test("the strip moves on when the hour turns, with no write to say so", async (t) => {
  const w = statusWorld(t);
  w.now = Math.floor(T0 / HOUR_MS) * HOUR_MS + 59 * 60_000 + 30_000;
  await w.ended("done", { agoMs: 60_000 });
  assert.equal((await w.home()).strip[23], 1);
  w.now += 40_000; // into the next hour, inside the snapshot's minute
  const strip = (await w.home()).strip;
  assert.deepEqual([strip[22], strip[23]], [1, 0]);
});

test("a read that can't be answered because the Needs-you read failed throws: a status without the person's questions would be wrong", async (t) => {
  const w = statusWorld(t);
  const reader = w.readsOver(undefined, { needs: { get: async () => { throw new Error("needs-you is down"); } } });
  await assert.rejects(reader.counts(), /needs-you is down/);
});

test("the box's own wiring: a run that starts or ends moves its project's version and publishes a hint naming it, and nothing else's", async (t) => {
  const w = statusWorld(t);
  const job = await w.run();
  assert.ok(w.versions.of(P) > 0);
  assert.equal(w.versions.of(Q), 0);
  assert.deepEqual(w.hints.map((h) => h.payload.projects), [[P]]);
  assert.equal(await w.status(), "on-track");
  w.binder.runEnded({ ...job, status: "failed", finishedAt: w.now });
  assert.equal(await w.status(), "failed", "the end moved the version, so the read is not the kept one");
  assert.equal(w.versions.of(Q), 0);
});

test("a blocked project says why: a wait of another kind is a wait in the facts, not a blocked project with nothing waiting", async (t) => {
  const w = statusWorld(t);
  const row = await w.waitingRow();
  w.waitRow(row.dispatch.id, "other");
  w.versions.bump(P);
  assert.equal(await w.status(), "blocked");
  assert.deepEqual((await w.home()).facts.waits, [{ kind: "other", scope: "project", count: 1, reason: "because" }], "with the box's own sentence for why");
});

test("a launch waiting for want of disk space is a wait in the facts, said as the box's own sentence", async (t) => {
  const w = statusWorld(t);
  const row = await w.waitingRow();
  w.waitRow(row.dispatch.id, "disk");
  w.versions.bump(P);
  assert.equal(await w.status(), "blocked");
  assert.deepEqual((await w.home()).facts.waits, [{ kind: "other", scope: "project", count: 1, reason: "because" }]);
});

test("a failed run on an item that is closed (done or dropped) is not a failure to look at; on an open or active one it is", async (t) => {
  const w = statusWorld(t);
  const a = await w.ended("failed");
  const b = await w.ended("failed");
  assert.equal((await w.home()).facts.failedOpen, 2);
  const h = w.store.trackerHandle();
  h.run("UPDATE item SET state_category='done' WHERE id=(SELECT item_id FROM item_run WHERE job_id=?)", a.id);
  w.versions.bump(P);
  assert.equal((await w.home()).facts.failedOpen, 1);
  h.run("UPDATE item SET state_category='dropped' WHERE id=(SELECT item_id FROM item_run WHERE job_id=?)", b.id);
  w.versions.bump(P);
  assert.equal((await w.home()).facts.failedOpen, 0);
  assert.equal(await w.status(), "quiet");
  h.run("UPDATE item SET state_category='open' WHERE id=(SELECT item_id FROM item_run WHERE job_id=?)", b.id);
  w.versions.bump(P);
  assert.equal(await w.status(), "failed", "reopened: it is a failure again");
});

test("the facts carry the rows ready to start, per project and for the box", async (t) => {
  const w = statusWorld(t);
  await w.waitingRow(P);
  await w.waitingRow(P);
  await w.waitingRow(Q);
  w.versions.bump(P);
  const home = await w.reads.home();
  assert.deepEqual([home.projects[0].facts.launchable, home.projects[1].facts.launchable, home.box.facts.launchable], [2, 1, 3]);
});

test("a run that was lost (its record is gone, nothing says how it ended) is not on the strip as a finished run", async (t) => {
  const w = statusWorld(t);
  await w.run();
  await w.ended("done", { agoMs: 60_000 });
  await w.binder.sweep([]);
  assert.equal(w.sql("SELECT COUNT(*) AS n FROM item_run WHERE status='lost'").n, 1, "the live run was settled as lost");
  assert.equal((await w.home()).strip.reduce((a, b) => a + b, 0), 1, "only the run that really ended");
});
