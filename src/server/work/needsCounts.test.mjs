// The per-project Needs-you counts (spec §4.1, §9.3): what the sidebar already reads, counted per project, kept 15 s and refreshed on its own hints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNeedsCounts, needsCountsOf, NEEDS_TTL_MS, WATCH_MS } from "./needsCounts.mjs";

const wait = (project, n) => ({ itemId: `itm_${project}_${n}`, project, since: 1, reason: "ask", title: "t", number: n });
const NEEDS = {
  questions: [{ id: "q1", project: "envie", state: "open" }, { id: "q2", project: "envie", state: "answered" }, { id: "q3", project: null, state: "open" }],
  changes: [{ id: "c1", agentName: "Dev", kind: "create" }], changeProjects: { c1: "ronda" },
  reviews: [{ jobId: "r1", project: "ronda", endedBlocked: true, name: "x", agentSlug: "dev" }, { jobId: "r2", project: "ronda", endedBlocked: false, name: "y", agentSlug: "dev" }],
  chatQuestions: [{ id: "cq", slug: "dev", question: "?" }],
  itemWaits: [wait("envie", 1), wait("envie", 2), wait("leasebot", 3)],
};
// (8 in all: the open question tied to no project is in the box total only)

test("needsCountsOf counts decisions and open task questions per project, and keeps the ones tied to no project in the box total only", () => {
  assert.deepEqual(needsCountsOf(NEEDS), { byProject: { envie: 3, ronda: 2, leasebot: 1 }, total: 8 });
  assert.deepEqual(needsCountsOf(null), { byProject: {}, total: 0 });
  assert.deepEqual(needsCountsOf({ questions: [], changes: [], reviews: [], itemWaits: [] }), { byProject: {}, total: 0 });
});

test("a chat waiting for a permission counts like a question: in its project, and in the box total when it has none", () => {
  const withPermissions = { ...NEEDS, chatPermissions: [{ id: "perm_1", sessionId: "ses_a", project: "envie" }, { id: "perm_2", sessionId: "ses_b", project: null }] };
  assert.deepEqual(needsCountsOf(withPermissions), { byProject: { envie: 4, ronda: 2, leasebot: 1 }, total: 10 });
  assert.deepEqual(needsCountsOf({ chatPermissions: [{ id: "p", sessionId: "s", project: "ronda" }] }), { byProject: { ronda: 1 }, total: 1 });
});

function world(read) {
  const w = { t: 1_000_000, reads: 0, timers: [], changes: [] };
  w.data = NEEDS;
  w.n = createNeedsCounts({ read: read ?? (async () => { w.reads += 1; return w.data; }), now: () => w.t, onChange: (p) => w.changes.push(p), setTimer: (fn, ms) => { const x = { fn, ms, unref() {} }; w.timers.push(x); return x; }, warn: () => {} });
  w.fire = async () => { const due = w.timers.splice(0); for (const x of due) x.fn(); await new Promise((r) => setImmediate(r)); };
  return w;
}

test("the read is asked once per 15 s however often the counts are, and concurrent askers share one read", async () => {
  const w = world();
  const [a, b] = await Promise.all([w.n.get(), w.n.get()]);
  assert.equal(w.reads, 1);
  assert.equal(a, b);
  await w.n.get();
  w.t += NEEDS_TTL_MS - 1;
  await w.n.get();
  assert.equal(w.reads, 1);
  w.t += 2;
  await w.n.get();
  assert.equal(w.reads, 2);
});

test("the stamp moves only when the counts do, and the projects whose count moved are named", async () => {
  const w = world();
  const first = await w.n.get();
  assert.deepEqual(w.changes, [], "the first read changes nothing");
  w.t += NEEDS_TTL_MS + 1;
  assert.equal((await w.n.get()).stamp, first.stamp, "the same counts");
  w.data = { ...NEEDS, itemWaits: [wait("envie", 1), wait("leasebot", 3), wait("leasebot", 4)] };
  w.t += NEEDS_TTL_MS + 1;
  const next = await w.n.get();
  assert.ok(next.stamp > first.stamp);
  assert.deepEqual(w.changes, [["envie", "leasebot"]]);
  w.data = { ...NEEDS, itemWaits: [], chatQuestions: [] };
  w.t += NEEDS_TTL_MS + 1;
  await w.n.get();
  assert.deepEqual(w.changes.at(-1).sort(), ["envie", "leasebot"], "projects only");
  w.data = { ...w.data, chatQuestions: [{ id: "cq", slug: "dev", question: "?" }, { id: "cq2", slug: "dev", question: "?" }] };
  w.t += NEEDS_TTL_MS + 1;
  await w.n.get();
  assert.deepEqual(w.changes.at(-1), [], "a decision tied to no project moves the box total only");
});

test("a failed read throws and is not remembered as an answer", async () => {
  let fail = true;
  const w = world(async () => { if (fail) throw new Error("down"); return NEEDS; });
  await assert.rejects(w.n.get(), /down/);
  fail = false;
  assert.equal((await w.n.get()).counts.total, 8);
});

test("a question or change hint refreshes the counts right away; the fleet hint only at the end of the 15 s; neither while nobody looks", async () => {
  const w = world();
  w.n.hint("taskQuestion");
  assert.equal(w.timers.length, 0, "nobody has asked for the counts yet: nothing is read for them");
  await w.n.get();
  w.n.hint("agentFleet");
  assert.equal(w.timers.length, 1);
  assert.ok(w.timers[0].ms >= 1000 && w.timers[0].ms <= NEEDS_TTL_MS, "the fleet hint waits for the window");
  w.n.hint("agentFleet");
  assert.equal(w.timers.length, 1, "one refresh is on its way");
  await w.fire();
  assert.equal(w.reads, 2);
  w.n.hint("agentChange");
  assert.equal(w.timers[0].ms, 1000, "a change is read soon, not at the end of the window");
  w.n.hint("progress.updated");
  assert.equal(w.timers.length, 1, "other events are not hints about the counts");
  await w.fire();
  assert.equal(w.reads, 3);
  w.t += WATCH_MS + 1;
  w.n.hint("taskQuestion");
  assert.equal(w.timers.length, 0, "a screen that hasn't asked for five minutes is not watching");
});
