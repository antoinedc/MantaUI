import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeJobNesting, annotateJobs, sessionsWithActiveWork, deriveWindowStatus, runningChildCounts, descendantSummary, createSessionStatus, sessionRole } from "./sessionStatus.mjs";
import { createWorld } from "./handoff/testWorld.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { runDbTask, _setOffloadMode, _shutdownOffload, _stats } from "./dbOffload.mjs";

const mkProject = (name, windows) => ({ tmuxSession: name, windows });

// ---- nesting (ported from the desktop's chatUtils tests) ----
const jobs = {
  child1: { id: "j1", status: "running", parentSessionID: "parent", childSessionID: "child1" },
  child2: { id: "j2", status: "running", parentSessionID: "parent", childSessionID: "child2" },
  doneJob: { id: "j3", status: "done", parentSessionID: "parent", childSessionID: "doneChild" },
  orphanJob: { id: "j4", status: "running", parentSessionID: "goneParent", childSessionID: "orphanChild" },
};

test("nesting: running job children nest under their parent window and are hidden from the top level", () => {
  const p = mkProject("p", [{ index: 0, opencodeSessionId: "parent" }, { index: 1, opencodeSessionId: "child1" }, { index: 2, opencodeSessionId: "child2" }]);
  const res = computeJobNesting(p, jobs);
  assert.deepEqual([...res.hidden], [1, 2]);
  assert.deepEqual(res.children.get(0), [1, 2]);
});

test("nesting: a terminal job stays nested; a job whose parent window is gone stays top-level; foreign jobs are ignored", () => {
  const nested = computeJobNesting(mkProject("p", [{ index: 0, opencodeSessionId: "parent" }, { index: 3, opencodeSessionId: "doneChild" }]), jobs);
  assert.ok(nested.hidden.has(3));
  assert.equal(computeJobNesting(mkProject("p", [{ index: 5, opencodeSessionId: "orphanChild" }]), jobs).hidden.has(5), false);
  const none = computeJobNesting(mkProject("p", [{ index: 0, opencodeSessionId: "parent" }]), jobs);
  assert.equal(none.hidden.size + none.children.size, 0);
});

test("nesting: a nested parent is lifted to the top-level ancestor, a cycle stays top-level", () => {
  const p = mkProject("p", [{ index: 0, opencodeSessionId: "root" }, { index: 1, opencodeSessionId: "mid" }, { index: 2, opencodeSessionId: "leaf" }]);
  const lifted = computeJobNesting(p, {
    a: { status: "running", parentSessionID: "root", childSessionID: "mid" },
    b: { status: "running", parentSessionID: "mid", childSessionID: "leaf" },
  });
  assert.deepEqual(lifted.children.get(0), [1, 2]);
  const cyc = computeJobNesting(p, {
    a: { status: "running", parentSessionID: "mid", childSessionID: "root" },
    b: { status: "running", parentSessionID: "root", childSessionID: "mid" },
  });
  assert.equal(cyc.hidden.size, 0);
});

test("annotateJobs: windows carry job {id, status, parentWindowIndex}; others null", () => {
  const out = annotateJobs([mkProject("p", [{ index: 0, opencodeSessionId: "parent" }, { index: 1, opencodeSessionId: "child1" }, { index: 5, opencodeSessionId: "orphanChild" }, { index: 6 }])], Object.values(jobs));
  const w = out[0].windows;
  assert.equal(w[0].job, null);
  assert.deepEqual(w[1].job, { id: "j1", status: "running", parentWindowIndex: 0 });
  assert.deepEqual(w[2].job, { id: "j4", status: "running", parentWindowIndex: null }, "a job window whose parent is gone stays top-level");
  assert.equal(w[3].job, null);
  assert.equal(annotateJobs([mkProject("p", [{ index: 0, opencodeSessionId: "x", job: "stale" }])], [])[0].windows[0].job, null);
});

test("nesting: a job row nests by parentSessionID; a retired displayParentID is ignored; superseded records are invisible", () => {
  const projects = mkProject("p", [{ index: 1, opencodeSessionId: "driver" }, { index: 2, opencodeSessionId: "child1" }, { index: 3, opencodeSessionId: "other" }]);
  const base = { status: "running", parentSessionID: "old", childSessionID: "child1" };
  const a = computeJobNesting(projects, { j: { ...base, parentSessionID: "driver" } });
  assert.deepEqual(a.children.get(1), [2]);
  assert.deepEqual([...a.hidden], [2]);
  const b = computeJobNesting(projects, { j: { ...base, parentSessionID: "other", displayParentID: "driver" } });
  assert.deepEqual(b.children.get(3), [2], "displayParentID is not read");
  assert.equal(b.children.has(1), false);
  assert.equal(computeJobNesting(projects, { j: base }).children.size, 0, "a windowless real parent leaves the row top-level");
  const old = { status: "done", parentSessionID: "driver", childSessionID: "child1", supersededBy: "next" };
  assert.equal(computeJobNesting(projects, { old }).children.size, 0);
  assert.deepEqual(computeJobNesting(projects, { old, live: { status: "running", parentSessionID: "driver", childSessionID: "child1" } }).children.get(1), [2]);
});

// ---- busy beneath (ported) ----
test("active work: running sessions plus every ancestor; empty when idle; terminates on a cycle", () => {
  assert.deepEqual([...sessionsWithActiveWork(["grandchild"], { grandchild: "child", child: "root" }, {})].sort(), ["child", "grandchild", "root"]);
  assert.equal(sessionsWithActiveWork([], { c: "p" }, {}).size, 0);
  assert.deepEqual([...sessionsWithActiveWork(["a"], { a: "b", b: "a" }, {})].sort(), ["a", "b"]);
});

test("active work: a running job rolls up through the graph's edges; a retired displayParentID is not read; superseded running records are ignored", () => {
  const base = { status: "running", parentSessionID: "old", childSessionID: "child1" };
  assert.deepEqual([...sessionsWithActiveWork([], { child1: "old" }, { j: { ...base, displayParentID: "driver" } })].sort(), ["child1", "old"]);
  assert.deepEqual([...sessionsWithActiveWork([], {}, { j: { ...base, displayParentID: "driver" } })].sort(), ["child1", "old"], "no edge held: the record's parent");
  assert.deepEqual([...sessionsWithActiveWork([], { child1: "old" }, { j: base })].sort(), ["child1", "old"]);
  assert.equal(sessionsWithActiveWork([], {}, { j: { ...base, supersededBy: "n" } }).size, 0);
});

test("active work: a running job marks child and parent; finished jobs do not; a mid-start job keeps the parent busy", () => {
  const run = sessionsWithActiveWork([], {}, { j: { status: "running", parentSessionID: "parent", childSessionID: "jobChild" } });
  assert.ok(run.has("jobChild") && run.has("parent"));
  assert.equal(sessionsWithActiveWork([], {}, { j: { status: "done", parentSessionID: "parent", childSessionID: "jobChild" } }).size, 0);
  assert.deepEqual([...sessionsWithActiveWork([], {}, { j: { status: "running", parentSessionID: "parent", childSessionID: null } })], ["parent"]);
});

// ---- the aggregator ----
function harness({ windowed = ["p", "c", "g"], active = [], parents = {}, jobRecords = [], stopped = [] } = {}) {
  const published = [];
  const calls = { parent: [], active: 0 };
  const timers = [];
  let jobsNow = jobRecords;
  const st = createSessionStatus({
    publish: (e) => published.push(e),
    windowedSessionIds: () => windowed,
    loadJobs: async () => jobsNow,
    loadStopped: async () => stopped,
    listActiveSessionIds: async () => { calls.active++; if (active instanceof Error) throw active; return active; },
    getSessionParent: async (id) => { calls.parent.push(id); const r = typeof parents === "function" ? parents(id) : parents[id]; return r ?? { status: "ok", parentID: null }; },
    schedule: () => {},
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  const frames = (sid) => published.filter((e) => e.sessionId === sid).map((e) => e.payload);
  return { st, published, calls, timers, frames, setJobs: (j) => { jobsNow = j; } };
}
const stream = (sub, sessionId, payload) => ({ kind: "stream", sub, sessionId, payload });
const last = (h, sid) => h.frames(sid).at(-1);

test("emits one frame per CHANGED payload only (coalesced), ancestors included", () => {
  const h = harness();
  h.st.observe(stream("childSession", "p", { childSessionId: "c", parentSessionId: "p" }));
  h.st.flush();
  assert.equal(h.published.length, 3, "first flush reports every windowed session once");
  h.st.flush();
  assert.equal(h.published.length, 3, "nothing changed → nothing emitted");
  h.st.observe(stream("running", "c", { running: true, type: "busy", since: 100 }));
  h.st.flush();
  assert.deepEqual(last(h, "c"), { running: true, busy: true, startedAt: 100, attention: null, attentionBelow: null, subagents: 0, stopped: false });
  assert.equal(last(h, "p").busy, true, "a child starting flips its parent's busy");
  assert.equal(last(h, "p").subagents, 1);
  assert.equal(h.published.length, 5, "only the two sessions that changed");
});

test("a task tool that completed after launching background work: the parent stays busy with subagents:1 until the child's OWN turnComplete", () => {
  const h = harness();
  h.st.observe(stream("childSession", "p", { childSessionId: "c", parentSessionId: "p" }));
  h.st.observe(stream("running", "p", { running: true, since: 1 }));
  h.st.observe(stream("running", "c", { running: true, since: 2 }));
  // The parent's task tool completes (the interpreter's liveChildStatus goes idle) and the parent's own turn ends.
  h.st.observe(stream("toolEnded", "p", { idx: "t", ok: true }));
  h.st.observe(stream("turnComplete", "p", { complete: true, running: false, since: null }));
  h.st.flush();
  assert.equal(last(h, "p").running, false, "parent idle before the child completes");
  assert.equal(last(h, "p").busy, true);
  assert.equal(last(h, "p").subagents, 1);
  h.st.observe(stream("turnComplete", "c", { complete: true, running: false, since: null }));
  h.st.flush();
  assert.equal(last(h, "p").busy, false);
  assert.equal(last(h, "p").subagents, 0);
});

test("a windowless grandchild running keeps its windowed grandparent busy (any depth)", () => {
  const h = harness({ windowed: ["g"] });
  h.st.observe(stream("childSession", "g", { childSessionId: "mid", parentSessionId: "g" }));
  h.st.observe(stream("childSession", "mid", { childSessionId: "leaf", parentSessionId: "mid" }));
  h.st.observe(stream("running", "leaf", { running: true, since: 5 }));
  h.st.flush();
  assert.equal(last(h, "g").busy, true);
  assert.equal(last(h, "g").subagents, 1, "subagents counts running descendants at ANY depth (mid is idle, leaf is running)");
});

test("busy through a running delegate job", () => {
  const h = harness({ windowed: ["p"], jobRecords: [{ id: "j", status: "running", parentSessionID: "p", childSessionID: "jc" }] });
  h.st._state.jobs = [{ id: "j", status: "running", parentSessionID: "p", childSessionID: "jc" }];
  h.st.observe(stream("running", "jc", { running: true, since: 1 }));
  h.st.flush();
  assert.equal(last(h, "p").busy, true);
  assert.equal(last(h, "p").subagents, 1);
});

test("attention and stopped ride the payload; the attention latch is the interpreter's", () => {
  const h = harness({ windowed: ["p"], stopped: ["p"] });
  h.st._state.stopped = ["p"];
  h.st.observe(stream("attention", "p", { kind: "question" }));
  h.st.flush();
  assert.equal(last(h, "p").attention, "question");
  assert.equal(last(h, "p").stopped, true);
  h.st.observe(stream("attention", "p", { kind: null }));
  h.st.flush();
  assert.equal(last(h, "p").attention, null);
});

test("hydration after a reconnect with NO open chat rebuilds running + ancestry from opencode's own reads", async () => {
  const h = harness({ windowed: ["p"], active: ["leaf"], parents: { leaf: { status: "ok", parentID: "mid" }, mid: { status: "ok", parentID: "p" }, p: { status: "ok", parentID: null } } });
  assert.equal(await h.st.hydrate(), true);
  h.st.flush();
  assert.equal(last(h, "p").busy, true, "the windowed ancestor is busy though nothing was open or in memory");
  assert.deepEqual([...h.st._state.parentOf], [["leaf", "mid"], ["mid", "p"]]);
});

test("an active grandchild whose parent is far older than any listing page, with a windowless child elsewhere: the ancestry walk (not a listing) keeps the ancestor busy", async () => {
  const ancient = (id) => (id === "gc" ? { status: "ok", parentID: "child-other-dir" } : id === "child-other-dir" ? { status: "ok", parentID: "ancient-root" } : { status: "ok", parentID: null });
  const h = harness({ windowed: ["ancient-root"], active: ["gc"], parents: ancient });
  await h.st.hydrate();
  h.st.flush();
  assert.equal(last(h, "ancient-root").busy, true);
});

test("a running delegate job's child is hydrated too even when it is not in the active list", async () => {
  const h = harness({ windowed: ["p"], active: [], jobRecords: [{ id: "j", status: "running", parentSessionID: "p", childSessionID: "jc" }], parents: { jc: { status: "ok", parentID: "p" } } });
  await h.st.hydrate();
  assert.ok(h.calls.parent.includes("jc"));
});

test("getSessionParent ERROR during hydration: edges kept, a retry is scheduled on the backoff, nothing cleared", async () => {
  const h = harness({ windowed: ["p"], active: ["c"], parents: () => ({ status: "error" }) });
  h.st._state.parentOf.set("known", "p");
  h.st._state.running.add("old");
  assert.equal(await h.st.hydrate(), false);
  assert.equal(h.st._state.parentOf.get("known"), "p");
  assert.equal(h.st._state.retryScheduled, true);
  const retries = () => h.timers.filter((t) => t.ms < 30_000); // (a session that stopped running also arms a linger timer)
  assert.deepEqual(retries().map((t) => t.ms), [1000]);
  await retries()[0].fn();
  await h.st.hydrate();
  assert.equal(retries().at(-1).ms, 2000, "the next failure backs off");
});

test("an active list that cannot be read keeps the running set; not-found removes exactly that edge", async () => {
  const bad = harness({ windowed: ["p"], active: new Error("down") });
  bad.st._state.running.add("c");
  assert.equal(await bad.st.hydrate(), false);
  assert.ok(bad.st._state.running.has("c"), "absence of an answer is not evidence the session stopped");

  const h = harness({ windowed: ["p"], active: ["c"], parents: { c: { status: "not-found" } } });
  h.st._state.parentOf.set("c", "p");
  h.st._state.parentOf.set("other", "p");
  await h.st.hydrate();
  assert.equal(h.st._state.parentOf.has("c"), false);
  assert.equal(h.st._state.parentOf.get("other"), "p", "other edges are untouched");
});

test("the active list is a COMPLETE set: hydration replaces, it does not merge", async () => {
  const h = harness({ windowed: ["p"], active: ["a"] });
  h.st._state.running.add("stale");
  await h.st.hydrate();
  assert.deepEqual([...h.st._state.running], ["a"]);
});

test("runningSessionIds is what the stream and the connect read say is running, without asking opencode", async () => {
  const h = harness({ windowed: ["p"], active: ["a"] });
  await h.st.hydrate();
  h.st.observe(stream("running", "b", { running: true, since: 1 }));
  assert.deepEqual(h.st.runningSessionIds().sort(), ["a", "b"]);
  h.st.observe(stream("running", "a", { running: false }));
  assert.deepEqual(h.st.runningSessionIds(), ["b"]);
});

test("snapshot replay is a full replacement of every windowed session; the map channel matches it", () => {
  const h = harness({ windowed: ["p", "c"] });
  h.st.observe(stream("running", "p", { running: true, since: 9 }));
  const frames = h.st.snapshotFrames();
  assert.deepEqual(frames.map((f) => f.sessionId).sort(), ["c", "p"]);
  assert.ok(frames.every((f) => f.kind === "stream" && f.sub === "windowStatus"));
  const map = h.st.windowStatusMap();
  assert.deepEqual(Object.keys(map).sort(), ["c", "p"]);
  assert.deepEqual(map.c, { running: false, busy: false, startedAt: null, attention: null, attentionBelow: null, subagents: 0, stopped: false });
});

test("runningSet replaces the running set; delegate.updated re-reads jobs and tells the list; the status poller's own frames are ignored", async () => {
  let changed = 0;
  const h = harness({ windowed: ["p"] });
  h.st.observe(stream("running", "x", { running: true }));
  h.st.observe({ kind: "runningSet", payload: { sessions: [{ sessionId: "p", since: 7 }] } });
  assert.deepEqual([...h.st._state.running], ["p"]);
  h.st.observe({ kind: "stream", sub: "windowStatus", sessionId: "p", payload: {} });
  assert.equal(h.st._state.running.size, 1);
  const h2 = createSessionStatus({ publish: () => {}, windowedSessionIds: () => [], loadJobs: async () => [{ id: "j" }], listActiveSessionIds: async () => [], getSessionParent: async () => ({ status: "ok", parentID: null }), schedule: () => {}, onJobsChanged: () => { changed++; } });
  h2.observe({ kind: "delegate.updated", payload: { id: "j" } });
  await new Promise((r) => setImmediate(r));
  await h2.settled();
  assert.equal(changed, 1);
  assert.equal(h2._state.jobs.length, 1);
  // An activity-only update (same ids/statuses/windows) does not re-read the session list.
  h2.observe({ kind: "delegate.updated", payload: { id: "j" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(changed, 1);
});

test("deriveWindowStatus is pure over the maps", () => {
  const out = deriveWindowStatus({ running: new Set(["c"]), parentOf: new Map([["c", "p"]]), jobs: [], own: new Map(), stopped: new Set() }, "p");
  assert.equal(out.subagents, 1);
  assert.equal(out.busy, true);
});

test("edges are evicted beyond the bound, keeping running/windowed sessions' chains", () => {
  const h = harness({ windowed: ["w"] });
  h.st._state.running.add("r");
  h.st._state.parentOf.set("r", "rp");
  h.st._state.parentOf.set("w", "wp");
  for (let i = 0; i < 5100; i++) h.st._state.parentOf.set(`idle${i}`, "x");
  h.st.observe(stream("childSession", "p", { childSessionId: "n", parentSessionId: "p" }));
  assert.ok(h.st._state.parentOf.size <= 5000);
  assert.equal(h.st._state.parentOf.get("r"), "rp");
  assert.equal(h.st._state.parentOf.get("w"), "wp");
});

test("hydration does not wipe a turn that STARTED (or ended) while its active-list read was in flight", async () => {
  let release;
  const published = [];
  const st = createSessionStatus({
    publish: (e) => published.push(e),
    windowedSessionIds: () => ["p", "q"],
    loadJobs: async () => [],
    listActiveSessionIds: () => new Promise((resolve) => { release = () => resolve(["q"]); }), // the list: only q running
    getSessionParent: async () => ({ status: "ok", parentID: null }),
    runningSince: (id) => (id === "q" ? 111 : null),
    schedule: () => {},
    setTimer: () => {},
  });
  st.observe({ kind: "stream", sub: "running", sessionId: "q", payload: { running: true, since: 50 } }); // before: q running
  const done = st.hydrate();
  // While the read is in flight: p starts a turn, q's turn ends.
  st.observe({ kind: "stream", sub: "running", sessionId: "p", payload: { running: true, since: 200 } });
  st.observe({ kind: "stream", sub: "turnComplete", sessionId: "q", payload: { complete: true, running: false, since: null } });
  release();
  await done;
  assert.deepEqual([...st._state.running], ["p"], "p's live start survives, q's live end survives");
  assert.equal(st._state.own.get("p").since, 200);
  st.flush();
  const last = (sid) => published.filter((e) => e.sessionId === sid).at(-1).payload;
  assert.equal(last("p").running, true);
  assert.equal(last("p").startedAt, 200);
  assert.equal(last("q").running, false);
});

test("a hydrated running session gets its start time from the interpreter", async () => {
  const published = [];
  const st = createSessionStatus({
    publish: (e) => published.push(e),
    windowedSessionIds: () => ["p"],
    loadJobs: async () => [],
    listActiveSessionIds: async () => ["p"],
    getSessionParent: async () => ({ status: "ok", parentID: null }),
    runningSince: () => 777,
    schedule: () => {},
    setTimer: () => {},
  });
  await st.hydrate();
  st.flush();
  assert.equal(published.at(-1).payload.startedAt, 777);
});

test("rootIds is cleared at the start of each hydration (bounded)", async () => {
  const h = harness({ windowed: ["p"], active: ["c"], parents: { c: { status: "ok", parentID: null } } });
  h.st._state.rootIds.add("stale-root");
  await h.st.hydrate();
  assert.deepEqual([...h.st._state.rootIds], ["c", "p"], "the running set AND every windowed session are hydration candidates");
});

test("sessions.nesting: published once, AFTER the sync delta that carries the new nesting; never for activity-only changes", () => {
  const h = harness({ windowed: ["p"] });
  const proj = [mkProject("proj", [{ index: 0, opencodeSessionId: "p" }, { index: 1, opencodeSessionId: "c" }])];
  const nestings = () => h.published.filter((e) => e.kind === "sessions.nesting").length;
  const flush = () => {
    h.st.annotateProjects(proj);
    h.st.observe({ kind: "sync", payload: { changed: { projects: [] } } });
  };
  h.st.annotateProjects(proj); // baseline
  assert.equal(nestings(), 0);
  h.st._state.jobs = [{ id: "j1", status: "running", parentSessionID: "p", childSessionID: "c", activity: "a" }];
  h.st.annotateProjects(proj);
  assert.equal(nestings(), 0, "not before the list is readable");
  h.st.observe({ kind: "sync", payload: { changed: { projects: [] } } });
  assert.equal(nestings(), 1);
  // Activity text changes: the nesting is the same → nothing.
  h.st._state.jobs = [{ id: "j1", status: "running", parentSessionID: "p", childSessionID: "c", activity: "b" }];
  flush();
  assert.equal(nestings(), 1);
  // The job finishes: the nested window's job status changes → one more.
  h.st._state.jobs = [{ id: "j1", status: "done", parentSessionID: "p", childSessionID: "c" }];
  flush();
  assert.equal(nestings(), 2);
});

test("direct-child counts are computed once per flush (runningChildCounts) and match deriveWindowStatus", () => {
  const m = { running: new Set(["a", "b"]), parentOf: new Map([["a", "p"], ["b", "p"], ["x", "p"]]), jobs: [], own: new Map(), stopped: new Set() };
  assert.equal(runningChildCounts(m).get("p"), 2);
  assert.equal(deriveWindowStatus(m, "p").subagents, 2);
});

test("attentionBelow: the strongest ask among descendants at any depth, never the row's own ask", () => {
  const own = new Map([["leaf", { attention: "permission" }], ["other", { attention: "question" }], ["p", { attention: "permission" }]]);
  const m = {
    running: new Set(["leaf"]),
    parentOf: new Map([["leaf", "mid"], ["mid", "p"], ["other", "p"], ["solo", "q"]]),
    jobs: [],
    own,
    stopped: new Set(),
    pendingAsk: ["solo"],
  };
  assert.equal(deriveWindowStatus(m, "p").attentionBelow, "question", "question beats permission, found two levels down");
  assert.equal(deriveWindowStatus(m, "p").attention, "permission", "the row's own ask stays in `attention`");
  assert.equal(deriveWindowStatus(m, "mid").attentionBelow, "permission");
  assert.equal(deriveWindowStatus(m, "leaf").attentionBelow, null, "own ask is excluded");
  assert.equal(deriveWindowStatus(m, "q").attentionBelow, "permission", "a pending-ask session of unknown kind counts as a permission");
  assert.equal(deriveWindowStatus(m, "nobody").attentionBelow, null);
  assert.equal(descendantSummary(m).counts.get("p"), 2);
  assert.equal(deriveWindowStatus({ ...m, askBelow: new Map(), childCounts: new Map() }, "p").attentionBelow, null, "precomputed maps are honoured");
});

test("attentionBelow rides the published row status and clears when the ask is answered", () => {
  const h = harness({ windowed: ["p"] });
  h.st._state.parentOf.set("c", "p");
  h.st.observe(stream("attention", "c", { kind: "question" }));
  h.st.flush();
  assert.equal(last(h, "p").attentionBelow, "question");
  assert.equal(last(h, "p").attention, null);
  h.st.observe(stream("attention", "c", { kind: null }));
  h.st.flush();
  assert.equal(last(h, "p").attentionBelow, null);
});

// ---- the session graph (stage (a)): parentWindowIndex is a projection of the graph ----
const win = (index, sid, owner = "user") => ({ index, name: `w${index}`, opencodeSessionId: sid, owner });
const proj1 = (name, windows) => [{ tmuxSession: name, windows }];
const delegateRec = (id, child, parent, extra = {}) => ({ id, status: "running", origin: "delegate", completionOwner: "manta", childSessionID: child, parentSessionID: parent, ...extra });
const adoptedRec = (id, child, parent, extra = {}) => ({ id, status: "running", origin: "observed", completionOwner: "opencode", childSessionID: child, parentSessionID: parent, ...extra });
const flushAll = async (h) => {
  await h.st.settleBackground();
  await new Promise((r) => setImmediate(r));
  await h.st.settleBackground();
};

function graphHarness({ projects, parents = {}, jobRecords = [], chains = {}, succ = {}, active = [], isInternal, links = {} } = {}) {
  const calls = { parent: [], changed: 0 };
  const clock = { t: 1_000_000 };
  const state = { projects, jobs: jobRecords, fail: false, links };
  const published = [];
  const windowedIds = () => state.projects.flatMap((p) => p.windows.map((w) => w.opencodeSessionId).filter(Boolean));
  const h = { calls, clock, state, published };
  h.st = createSessionStatus({
    publish: (e) => published.push(e),
    windowedSessionIds: windowedIds,
    loadJobs: async () => state.jobs,
    listActiveSessionIds: async () => active,
    getSessionParent: async (id) => {
      calls.parent.push(id);
      if (state.fail) return { status: "error" };
      const p = typeof parents === "function" ? parents(id) : parents[id];
      return { status: "ok", parentID: p ?? null };
    },
    schedule: () => {},
    setTimer: () => {},
    chainOf: (sid) => chains[sid] ?? [sid],
    successorOf: (sid) => succ[sid] ?? null,
    linkOf: (sid) => state.links[sid],
    linkEndpoints: () => Object.entries(state.links).flatMap(([c, l]) => [c, l.parent].filter(Boolean)),
    isInternalSession: isInternal,
    now: () => clock.t,
    // the session list is re-read at once, as index.mjs's syncState.refreshNow does
    onJobsChanged: () => { calls.changed++; h.st.annotateProjects(state.projects); },
  });
  h.annotate = () => h.st.annotateProjects(state.projects);
  /** { windowIndex: parentWindowIndex } of every job window of project `name` (default: the first). */
  h.nesting = (name) => {
    const p = h.annotate().find((x) => (name ? x.tmuxSession === name : true));
    return Object.fromEntries(p.windows.filter((w) => w.job).map((w) => [w.index, w.job.parentWindowIndex]));
  };
  return h;
}

test("graph: before the first hydration the projection is the record's parentSessionID; hydrated, the graph decides (an adopted record is no edge source)", async () => {
  const projects = proj1("p", [win(1, "driver"), win(2, "child")]);
  const rec = adoptedRec("j", "child", "driver", { displayParentID: "other" });
  const h = graphHarness({ projects, jobRecords: [rec] });
  await h.st.refreshJobs();
  assert.deepEqual(h.nesting(), { 2: 1 }, "cold: parentSessionID nesting; displayParentID is not read");
  assert.equal(h.st._state.hydratedOnce, false);
  await h.st.hydrate();
  assert.deepEqual(h.nesting(), { 2: null }, "hydrated: the graph says the adopted row's opencode parent is a root");
});

test("graph: property — for windowed parents the projection equals computeJobNesting over the existing fixtures", async () => {
  const fixtures = [
    [[win(0, "parent"), win(1, "child1"), win(2, "child2")], jobs],
    [[win(0, "parent"), win(3, "doneChild")], jobs],
    [[win(5, "orphanChild")], jobs],
    [[win(0, "parent")], jobs],
    [[win(0, "root"), win(1, "mid"), win(2, "leaf")], { b: { id: "b", status: "running", parentSessionID: "mid", childSessionID: "leaf" }, a: { id: "a", status: "running", parentSessionID: "root", childSessionID: "mid" } }],
    [[win(0, "root"), win(1, "mid")], { a: { id: "a", status: "running", parentSessionID: "mid", childSessionID: "root" }, b: { id: "b", status: "running", parentSessionID: "root", childSessionID: "mid" } }],
    [[win(1, "driver"), win(2, "child1"), win(3, "other")], { j: { id: "j", status: "running", parentSessionID: "other", childSessionID: "child1" } }],
    [[win(1, "driver"), win(2, "child1")], { old: { id: "old", status: "done", parentSessionID: "driver", childSessionID: "child1", supersededBy: "next" }, live: { id: "live", status: "running", parentSessionID: "driver", childSessionID: "child1" } }],
  ];
  const rows = (p) => p[0].windows.map((w) => w.job?.parentWindowIndex ?? "none");
  for (const [windows, records] of fixtures) {
    const projects = proj1("p", windows);
    const legacy = rows(annotateJobs(projects, Object.values(records)));
    const h = graphHarness({ projects, jobRecords: Object.values(records) });
    await h.st.hydrate();
    assert.deepEqual(rows(h.annotate()), legacy, "first pass");
    await flushAll(h);
    assert.deepEqual(rows(h.annotate()), legacy, "after the background reads");
  }
});

test("graph: A → B → C in three windows lifts both B and C to A", async () => {
  const projects = proj1("p", [win(0, "A"), win(1, "B"), win(2, "C")]);
  const h = graphHarness({ projects, jobRecords: [delegateRec("b", "B", "A"), delegateRec("c", "C", "B")] });
  await h.st.hydrate();
  assert.deepEqual(h.nesting(), { 1: 0, 2: 0 });
});

test("graph: a job under a windowless subagent nests under the windowed ancestor, whether or not the subagent has a window", async () => {
  const records = [delegateRec("j", "J", "S")];
  const parents = { S: "D", J: "S" };
  const noWin = graphHarness({ projects: proj1("p", [win(1, "D"), win(2, "J", "job")]), jobRecords: records, parents });
  await noWin.st.hydrate();
  assert.deepEqual(noWin.nesting(), { 2: 1 });
  const withWin = graphHarness({ projects: proj1("p", [win(1, "D"), win(2, "J", "job"), win(3, "S", "job")]), jobRecords: [...records, adoptedRec("s", "S", "D")], parents });
  await withWin.st.hydrate();
  assert.deepEqual(withWin.nesting(), { 2: 1, 3: 1 }, "the adopted subagent's window and its job both sit under D");
});

test("graph: a wrapped command record (manta-owned) is a rule-1 edge; an adopted record's parentSessionID is NOT read", async () => {
  const projects = proj1("p", [win(1, "P"), win(2, "cmd", "job"), win(3, "adopted", "job")]);
  const records = [delegateRec("c", "cmd", "P", { origin: "command" }), adoptedRec("a", "adopted", "P")];
  const h = graphHarness({ projects, jobRecords: records, parents: { cmd: null, adopted: null } });
  await h.st.refreshJobs();
  assert.deepEqual(h.nesting(), { 2: 1, 3: 1 }, "cold: today's output nests both under P");
  await h.st.hydrate();
  assert.deepEqual(h.nesting(), { 2: 1, 3: null }, "hydrated: the command is nested by its record; the adopted row's opencode parent is a root");
  const named = graphHarness({ projects, jobRecords: records, parents: { cmd: null, adopted: "P" } });
  await named.st.hydrate();
  assert.deepEqual(named.nesting(), { 2: 1, 3: 1 }, "an adopted row whose opencode parent is windowed still nests (rule 2)");
});

test("graph: a window in another project is not an ancestor; a cycle makes a root without looping", async () => {
  const cross = [{ tmuxSession: "p", windows: [win(1, "P")] }, { tmuxSession: "q", windows: [win(1, "J", "job")] }];
  const h = graphHarness({ projects: cross, jobRecords: [delegateRec("j", "J", "P")] });
  await h.st.hydrate();
  assert.deepEqual(h.nesting("q"), { 1: null });

  const cyc = graphHarness({
    projects: proj1("p", [win(1, "J", "job")]),
    jobRecords: [delegateRec("j", "J", "X")],
    parents: { X: "Y", Y: "X" },
  });
  await cyc.st.hydrate();
  assert.deepEqual(cyc.nesting(), { 1: null });
  const winCyc = graphHarness({ projects: proj1("p", [win(1, "A", "job"), win(2, "B", "job")]), jobRecords: [delegateRec("a", "A", "B"), delegateRec("b", "B", "A")] });
  await winCyc.st.hydrate();
  assert.deepEqual(winCyc.nesting(), { 1: null, 2: null });
});

test("graph: a handoff chain is one node — a job whose parent is the predecessor projects to the successor's window, and a commit moves nothing", async () => {
  const records = [delegateRec("j", "J", "pred")];
  // Before the commit: the predecessor has the window.
  const before = graphHarness({ projects: proj1("p", [win(1, "pred"), win(2, "J", "job")]), jobRecords: records });
  await before.st.hydrate();
  assert.deepEqual(before.nesting(), { 2: 1 });
  // After: the window is stamped with the successor; the record still names the predecessor.
  const chain = ["pred", "succ"];
  const after = graphHarness({
    projects: proj1("p", [win(1, "succ"), win(2, "J", "job")]),
    jobRecords: records,
    chains: { pred: chain, succ: chain },
    succ: { pred: "succ" },
  });
  await after.st.hydrate();
  assert.deepEqual(after.nesting(), { 2: 1 });
  after.annotate();
  const changedBefore = after.calls.changed;
  after.st.observe({ kind: "handoff", payload: { id: "h", fromSessionId: "pred", state: "committed" } });
  await flushAll(after);
  assert.equal(after.calls.changed, changedBefore, "a commit changes no projection → no list refresh");
  // The canonical member is the lowest-index windowed one when several members have windows.
  const two = ["P", "Q"];
  const dup = graphHarness({ projects: proj1("p", [win(3, "P"), win(1, "Q"), win(4, "J", "job")]), jobRecords: [delegateRec("j", "J", "P")], chains: { P: two, Q: two } });
  await dup.st.hydrate();
  assert.deepEqual(dup.nesting(), { 4: 1 });
});

test("graph: a session whose parent read failed keeps its last-known projection; a session nobody has read yet is not a root", async () => {
  const projects = proj1("p", [win(1, "D"), win(2, "J", "job")]);
  const h = graphHarness({ projects, jobRecords: [delegateRec("j", "J", "S")], parents: { S: "D", J: "S" } });
  await h.st.hydrate();
  assert.deepEqual(h.nesting(), { 2: 1 });
  // The edge S → D is lost (eviction) and the box cannot be read: unknown, so the old placement stands.
  h.st._state.parentOf.delete("S");
  h.st._state.rootIds.delete("S");
  h.state.fail = true;
  assert.deepEqual(h.nesting(), { 2: 1 }, "not demoted to a root");
  await flushAll(h);
  assert.deepEqual(h.nesting(), { 2: 1 }, "a failed background read changes nothing");
  h.state.fail = false;
  h.clock.t += 6000;
  h.annotate();
  await flushAll(h);
  assert.deepEqual(h.nesting(), { 2: 1 }, "the retry re-learned the edge");
  assert.ok(h.calls.parent.filter((s) => s === "S").length >= 2);
});

test("graph: a parent first seen after hydration is read in the background, then placed (until then: today's output)", async () => {
  const projects = proj1("p", [win(1, "D"), win(2, "J", "job")]);
  const h = graphHarness({ projects, jobRecords: [], parents: { S: "D" } });
  await h.st.hydrate();
  h.state.jobs = [delegateRec("j", "J", "S")];
  await h.st.refreshJobs();
  assert.deepEqual(h.nesting(), { 2: null }, "S is unknown: today's output (S has no window → top-level)");
  await flushAll(h);
  assert.equal(h.calls.changed, 1, "the list was refreshed once the read placed it");
  assert.deepEqual(h.nesting(), { 2: 1 });
});

// ---- no inferred edge: a root nobody linked stays a root ----
function cantina({ withSubagentWindows = true, links } = {}) {
  const base = [win(16, "D"), win(10, "J1", "job"), win(12, "J2", "job")];
  const subs = [win(1, "S1", "job"), win(2, "S2", "job")];
  const h = graphHarness({
    projects: proj1("cantina", withSubagentWindows ? [...base, ...subs] : base),
    jobRecords: [adoptedRec("s1", "S1", "R"), adoptedRec("s2", "S2", "R"), delegateRec("j1", "J1", "S1"), delegateRec("j2", "J2", "S2")],
    parents: { S1: "R", S2: "R", J1: "S1", J2: "S2" },
    links,
  });
  h.setSubagentWindows = (on) => { h.state.projects = proj1("cantina", on ? [...base, ...subs] : base); };
  return h;
}

for (const withSubagentWindows of [true, false]) {
  test(`graph: the cantina scenario with a session_link (subagent windows ${withSubagentWindows ? "present" : "absent"} at first) — jobs stay under the driver across 12 alternations of the subagent windows`, async () => {
    const h = cantina({ withSubagentWindows, links: { R: { parent: "D", at: 1 } } });
    await h.st.hydrate();
    h.annotate();
    await flushAll(h);
    let on = withSubagentWindows;
    for (let i = 0; i < 12; i++) {
      on = !on;
      h.setSubagentWindows(on);
      const n = h.nesting();
      assert.equal(n[10], 16, `J1 under D (round ${i}, subagent windows ${on})`);
      assert.equal(n[12], 16, `J2 under D (round ${i})`);
      if (on) {
        assert.equal(n[1], 16, "the adopted subagent's own window is under D");
        assert.equal(n[2], 16);
      }
      await flushAll(h);
    }
  });
}

test("graph: a windowless API-driven root with no link is a root — nothing is inferred from a transcript naming it; a session_link nests it; an unlink suppression makes it a root again", async () => {
  const mk = (links) =>
    graphHarness({
      projects: proj1("p", [win(1, "D"), win(2, "J", "job")]),
      jobRecords: [delegateRec("j", "J", "R")],
      parents: { J: "R" },
      links,
    });
  const plain = mk({});
  await plain.st.hydrate();
  plain.annotate();
  await flushAll(plain);
  assert.deepEqual(plain.nesting(), { 2: null }, "driven from outside, no link: a root");

  const linked = mk({ R: { parent: "D", at: 5 } });
  await linked.st.hydrate();
  linked.annotate();
  await flushAll(linked);
  assert.deepEqual(linked.nesting(), { 2: 1 }, "the explicit link nests it");

  const suppressed = mk({ R: { parent: null, at: 5 } });
  await suppressed.st.hydrate();
  suppressed.annotate();
  await flushAll(suppressed);
  assert.deepEqual(suppressed.nesting(), { 2: null }, "a suppression makes it a root");
});

// ---- the session tree (stage (b)) ----
import { LINGER_MS, taskBlocksOf, ownerByDirectory } from "./sessionStatus.mjs";

const bgBlock = (child) => ({ content: [{ type: "tool", state: { metadata: { sessionID: child }, input: { background: true } } }] });
const fgBlock = (child) => ({ content: [{ type: "tool", state: { metadata: { sessionID: child }, input: {} } }] });

/**
 * A harness over createSessionStatus with the readers the tree needs. `sessions`: sid → { parentID, title, directory, metadata }
 * (a session absent from it does not exist); `timelines`: parent sid → assistant records; `links`: sid → { parent }.
 */
function treeHarness({ projects, sessions = {}, timelines = {}, jobRecords = [], chains = {}, succ = {}, active = [], asks = [], links = {}, isSuccessor, special, closeViewWindow, armViewWindow, deps = {} } = {}) {
  const calls = { read: [], timeline: [], changed: 0 };
  const clock = { t: 1_000_000 };
  const state = { projects, jobs: jobRecords, active, asks, links, readFails: false };
  const published = [];
  const timers = [];
  const h = { calls, clock, state, published, timers, sessions, timelines };
  h.st = createSessionStatus({
    closeViewWindow,
    armViewWindow,
    publish: (e) => published.push(e),
    windowedSessionIds: () => state.projects.flatMap((p) => p.windows.map((w) => w.opencodeSessionId).filter(Boolean)),
    loadJobs: async () => state.jobs,
    listActiveSessionIds: async () => state.active,
    getSessionParent: async (id) => ({ status: "ok", parentID: h.sessions[id]?.parentID ?? null }),
    readSession: async (id) => {
      calls.read.push(id);
      if (state.readFails) return { state: "unknown" };
      const s = h.sessions[id];
      return s ? { state: "found", session: { id, title: "", directory: "", ...s } } : { state: "missing" };
    },
    listRawTimeline: async (parent) => {
      calls.timeline.push(parent);
      return h.timelines[parent] ?? [];
    },
    handoffSuccessors: isSuccessor && (() => ({ has: isSuccessor })),
    linkOf: (sid) => state.links[sid],
    linkEndpoints: () => Object.entries(state.links).flatMap(([c, l]) => [c, l.parent].filter(Boolean)),
    pendingAskSessionIds: () => state.asks,
    isInternalSession: special?.internal,
    chainOf: (sid) => chains[sid] ?? [sid],
    successorOf: (sid) => succ[sid] ?? null,
    schedule: () => {},
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    now: () => clock.t,
    onJobsChanged: () => { calls.changed++; h.st.annotateProjects(state.projects); },
    ...deps,
  });
  h.annotate = () => h.st.annotateProjects(state.projects);
  h.tree = (name) => h.annotate().find((p) => (name ? p.tmuxSession === name : true)).tree;
  /** Let every background read and the recompute it triggers run to the end. */
  h.settle = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) {
      await h.st.settleBackground();
      await new Promise((r) => setImmediate(r));
    }
  };
  /** Boot: hydrate, first pass, background reads, final pass. */
  h.boot = async () => {
    await h.st.hydrate();
    h.annotate();
    await h.settle();
    return h;
  };
  return h;
}
const fmt = (n) => `${n.kind === "window" ? `w${n.windowIndex}` : `v:${n.key}`}${n.children.length ? `[${n.children.map(fmt).join(",")}]` : ""}`;
const show = (tree) => tree.map(fmt).join(" ");
const flatNodes = (tree) => tree.flatMap((n) => [n, ...flatNodes(n.children)]);
const pj = (name, windows, defaultCwd) => ({ tmuxSession: name, defaultCwd: defaultCwd ?? `/work/${name}`, windows });
const w = (index, sid, extra = {}) => ({ index, name: `w${index}`, opencodeSessionId: sid, owner: "user", paneCurrentPath: "/work/p", ...extra });

test("tree: pure helpers — task blocks classify the first block naming a child; ownerByDirectory picks the most specific project", () => {
  const blocks = taskBlocksOf([fgBlock("a"), bgBlock("b"), bgBlock("a"), { content: [{ type: "text" }] }]);
  assert.equal(blocks.get("a"), "fg", "the first block wins");
  assert.equal(blocks.get("b"), "bg");
  assert.equal(taskBlocksOf([{ content: [{ type: "tool", state: { metadata: { sessionId: "c", background: true } } }] }]).get("c"), "bg");
  const ps = [pj("p", [], "/work/p"), pj("q", [], "/work/p/sub")];
  assert.equal(ownerByDirectory(ps, "/work/p/sub/x"), "q");
  assert.equal(ownerByDirectory(ps, "/work/p"), "p");
  assert.equal(ownerByDirectory(ps, "/elsewhere"), null);
  assert.equal(ownerByDirectory(ps, "/"), null);
});

test("tree: before the first hydration it is today's rows — every window a node, job windows nested by parentWindowIndex", async () => {
  const projects = [pj("p", [w(0, "parent"), w(1, "child1", { owner: "job" }), w(2, "child2", { owner: "job" }), w(3, null), w(4, "x")])];
  const h = treeHarness({ projects, jobRecords: [delegateRec("j1", "child1", "parent"), delegateRec("j2", "child2", "parent")] });
  await h.st.refreshJobs();
  assert.equal(h.st._state.hydratedOnce, false);
  const tree = h.tree();
  assert.equal(show(tree), "w0[w1,w2] w3 w4");
  assert.deepEqual(tree.map((n) => [n.key, n.sessionId]), [["parent", "parent"], ["window:p:3", null], ["x", "x"]]);
  assert.deepEqual(tree[0].children.map((n) => n.job), [{ id: "j1", status: "running", origin: "delegate" }, { id: "j2", status: "running", origin: "delegate" }]);
  assert.equal(tree[0].outside, false);
});

test("tree: every window is exactly one row — duplicate windows, terminal windows and a session windowed in two projects", async () => {
  const projects = [pj("p", [w(0, "a"), w(1, "a"), w(2, null), w(3, "b")]), pj("q", [w(0, "b"), w(5, "c")])];
  const h = treeHarness({ projects, sessions: { a: {}, b: {}, c: {} } });
  const windowRows = () => projects.flatMap((p) => flatNodes(h.tree(p.tmuxSession)).filter((n) => n.kind === "window").map((n) => `${p.tmuxSession}:${n.windowIndex}`)).sort();
  const keysUnique = () => projects.every((p) => { const k = flatNodes(h.tree(p.tmuxSession)).map((n) => n.key); return new Set(k).size === k.length; });
  assert.deepEqual(windowRows(), ["p:0", "p:1", "p:2", "p:3", "q:0", "q:5"], "cold: each window once");
  assert.ok(keysUnique());
  assert.deepEqual(h.tree("p").map((n) => n.key), ["a", "window:p:1", "window:p:2", "window:p:3"], "cold: the node of a session is its lowest-index window; every other window is a row of its own");
  await h.boot();
  assert.deepEqual(windowRows(), ["p:0", "p:1", "p:2", "p:3", "q:0", "q:5"], "hydrated: each window once");
  assert.ok(keysUnique());
  // 'b' is windowed in p (seen first) and q: its node sits in p, the q window is a childless row of its own.
  assert.deepEqual(h.tree("p").map((n) => n.key), ["a", "window:p:1", "window:p:2", "b"]);
  assert.deepEqual(h.tree("q").map((n) => [n.key, n.sessionId]), [["window:q:0", "b"], ["c", "c"]]);
});

test("tree: a running windowless subagent below an idle windowed driver is a virtual row; an inline foreground child never is — not even before it is classified", async () => {
  const projects = [pj("p", [w(1, "D")])];
  const h = treeHarness({
    projects,
    active: ["S", "F"],
    sessions: { D: {}, S: { parentID: "D", title: "sub work", directory: "/work/p" }, F: { parentID: "D", title: "inline", directory: "/work/p" } },
    timelines: { D: [bgBlock("S"), fgBlock("F")] },
  });
  await h.st.hydrate();
  assert.equal(show(h.tree()), "w1", "right after hydration neither is shown: unclassified windowless sessions are not rows");
  h.annotate();
  await h.settle();
  assert.equal(show(h.tree()), "w1[v:S]", "S is a background subagent; F is an inline child of D's turn");
  assert.equal(h.tree()[0].children[0].title, "sub work");
  assert.equal(h.tree()[0].children[0].sessionId, "S");
  // Many ticks later F is still not a row, and its running dot rolls up to D.
  for (let i = 0; i < 3; i++) { h.clock.t += 5000; h.annotate(); await h.settle(); }
  assert.ok(!flatNodes(h.tree()).some((n) => n.key === "F"));
});

test("tree: a child with no task block is held back for a few reads, then shown (not an inline child)", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    active: ["S"],
    sessions: { D: {}, S: { parentID: "D", directory: "/work/p" } },
    timelines: { D: [] },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1", "the block can lag the child: not yet");
  for (let i = 0; i < 4; i++) { h.clock.t += 2500; h.annotate(); await h.settle(); }
  assert.equal(show(h.tree()), "w1[v:S]");
  assert.ok(h.calls.timeline.length >= 3);
});

test("tree: a job child under a windowless subagent is rooted at the windowed ancestor — the subagent is a row only when it is not an inline child", async () => {
  const mk = (block) => treeHarness({
    projects: [pj("p", [w(1, "D")])],
    active: ["J"],
    jobRecords: [delegateRec("j", "J", "S", { tmuxSession: "p" })],
    sessions: { D: {}, S: { parentID: "D", directory: "/work/p" }, J: { parentID: "S", directory: "/work/p" } },
    timelines: { D: [block] },
  });
  const bg = mk(bgBlock("S"));
  await bg.boot();
  assert.equal(show(bg.tree()), "w1[v:S[v:J]]", "an idle background subagent holds its shown job: structural retention");
  const fg = mk(fgBlock("S"));
  await fg.boot();
  assert.equal(show(fg.tree()), "w1[v:J]", "edges pass through an inline child");
  // The same with a window for the job.
  const win = treeHarness({
    projects: [pj("p", [w(1, "D"), w(2, "J", { owner: "job" })])],
    jobRecords: [delegateRec("j", "J", "S")],
    sessions: { D: {}, S: { parentID: "D" }, J: { parentID: "S" } },
    timelines: { D: [fgBlock("S")] },
  });
  await win.boot();
  assert.equal(show(win.tree()), "w1[w2]");
});

test("tree: a handoff chain is one node — the key is the oldest member, the canonical session follows the window, and a commit moves nothing", async () => {
  const chain = ["pred", "succ"];
  const base = { chains: { pred: chain, succ: chain }, succ: { pred: "succ" }, sessions: { pred: {}, succ: {}, J: { parentID: "pred" } }, jobRecords: [delegateRec("j", "J", "pred")] };
  const before = treeHarness({ ...base, projects: [pj("p", [w(1, "pred"), w(2, "J", { owner: "job" })])] });
  await before.boot();
  const a = before.tree()[0];
  assert.deepEqual([a.key, a.sessionId, show(before.tree())], ["pred", "pred", "w1[w2]"]);
  const after = treeHarness({ ...base, projects: [pj("p", [w(1, "succ"), w(2, "J", { owner: "job" })])] });
  await after.boot();
  const b = after.tree()[0];
  assert.deepEqual([b.key, b.sessionId, show(after.tree())], ["pred", "succ", "w1[w2]"], "same key and place; the canonical member is the one the window carries");
  // Windowless: the chain's live end is the node.
  const windowless = treeHarness({ ...base, projects: [pj("p", [w(2, "J", { owner: "job" })])], active: ["succ"], sessions: { pred: { directory: "/work/p" }, succ: { directory: "/work/p" }, J: { parentID: "pred" } } });
  await windowless.boot();
  const v = flatNodes(windowless.tree()).find((n) => n.kind === "virtual");
  assert.deepEqual([v.key, v.sessionId], ["pred", "succ"]);
  // An UNCOMMITTED successor is never a row.
  const uncommitted = treeHarness({ projects: [pj("p", [w(1, "D")])], active: ["next"], sessions: { D: {}, next: { directory: "/work/p" } }, isSuccessor: (sid) => sid === "next" });
  await uncommitted.boot();
  assert.equal(show(uncommitted.tree()), "w1");
});

test("tree: structural retention and linger — an idle windowless root holds its running child; both leave 30 s after the child ends", async () => {
  const h = treeHarness({
    projects: [pj("p", [])],
    active: ["R", "C"],
    sessions: { R: { directory: "/work/p", title: "driver" }, C: { parentID: "R", directory: "/work/p", title: "child" } },
    timelines: { R: [bgBlock("C")] },
  });
  await h.boot();
  assert.equal(show(h.tree()), "v:R[v:C]");
  assert.equal(h.tree()[0].outside, true, "a root with no window and no parent is driven from outside");
  assert.equal(h.tree()[0].title, "driver");
  // R is idle for a long time; only C runs.
  h.st.observe(stream("turnComplete", "R", { running: false }));
  h.clock.t += 5 * 60_000;
  assert.equal(show(h.tree()), "v:R[v:C]", "the idle root stays while its descendant runs");
  h.st.observe(stream("turnComplete", "C", { running: false }));
  const lingerTimer = h.timers.find((t) => t.ms === LINGER_MS + 5);
  assert.ok(lingerTimer, "one linger timer per lingering session");
  h.clock.t += LINGER_MS - 1000;
  assert.equal(show(h.tree()), "v:R[v:C]", "C ended < 30 s ago");
  h.clock.t += 2000;
  assert.equal(show(h.tree()), "", "gone after the linger");
  assert.equal(h.timers.filter((t) => t.ms === LINGER_MS + 5).length, 2, "one for each ended session");
});

test("tree: a finished job's windowless child keeps its row through the linger, and a later turn of it shows again", async () => {
  const rec = delegateRec("j", "C", "D", { tmuxSession: "p" });
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    active: ["C"],
    jobRecords: [rec],
    sessions: { D: {}, C: { parentID: "D", directory: "/work/p" } },
    timelines: { D: [bgBlock("C")] },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1[v:C]");
  // The job ends and its result is delivered; the child's turn ends with it.
  h.state.jobs = [{ ...rec, status: "done", completionDelivery: "delivered" }];
  h.state.active = [];
  await h.st.refreshJobs();
  h.st.observe(stream("turnComplete", "C", { running: false }));
  await h.settle();
  assert.equal(show(h.tree()), "w1[v:C]", "the linger holds the row of a finished job's child");
  h.clock.t += LINGER_MS - 1000;
  assert.equal(show(h.tree()), "w1[v:C]");
  h.clock.t += 2000;
  assert.equal(show(h.tree()), "w1", "gone after the linger");
  // A new turn on the same session is a row again.
  h.state.active = ["C"];
  h.st.observe(stream("running", "C", { running: true, since: 9 }));
  await h.settle();
  assert.equal(show(h.tree()), "w1[v:C]");
});

test("tree: a delivered job child stays as structural retention while a descendant runs", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    active: ["G"],
    jobRecords: [
      delegateRec("js", "S", "D", { tmuxSession: "p", status: "done", completionDelivery: "delivered" }),
      delegateRec("jg", "G", "S", { tmuxSession: "p" }),
    ],
    sessions: { D: {}, S: { parentID: "D", directory: "/work/p" }, G: { parentID: "S", directory: "/work/p" } },
    timelines: { D: [bgBlock("S")], S: [bgBlock("G")] },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1[v:S[v:G]]");
});

test("tree: a stopped job whose launch is uncertain is still a (virtual) row", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    jobRecords: [adoptedRec("j", "C", "D", { tmuxSession: "p", status: "stopped", launchState: "uncertain" })],
    sessions: { D: {}, C: { parentID: "D", directory: "/work/p" } },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1[v:C]");
});

test("tree: the linger timer fires a recompute that refreshes the list once the linger is over", async () => {
  const h = treeHarness({ projects: [pj("p", [])], active: ["C"], sessions: { C: { directory: "/work/p" } } });
  await h.boot();
  assert.equal(show(h.tree()), "v:C");
  h.st.observe(stream("turnComplete", "C", { running: false }));
  await h.settle();
  const timer = h.timers.find((t) => t.ms === LINGER_MS + 5);
  const changedBefore = h.calls.changed;
  h.clock.t += LINGER_MS + 10;
  timer.fn();
  await h.settle();
  assert.equal(h.calls.changed, changedBefore + 1, "the expired row triggered one list refresh");
  assert.equal(show(h.tree()), "");
});

test("tree: root placement — window project, then the job's tmuxSession, then the directory's owner; retained when a second window appears elsewhere", async () => {
  const projects = [pj("p", [w(1, "X")], "/work/p"), pj("q", [], "/work/q")];
  const h = treeHarness({
    projects,
    active: ["Y", "Z"],
    jobRecords: [delegateRec("jy", "Y", "gone", { tmuxSession: "q" })],
    sessions: { X: {}, Y: { directory: "/work/p/x" }, Z: { directory: "/work/q/deep" } },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), "w1");
  assert.equal(show(h.tree("q")), "v:Y v:Z", "Y by its job's tmuxSession (not its directory), Z by its directory");
  // X gets a second window in q: the root stays where it was decided.
  h.state.projects = [pj("p", [w(1, "X")], "/work/p"), pj("q", [w(4, "X")], "/work/q")];
  assert.equal(show(h.tree("p")), "w1");
  assert.deepEqual(h.tree("q").map((n) => n.key), ["window:q:4", "Y", "Z"], "the extra window is a childless row of its own");
  // The window it was decided by goes away: the reason lapses and the root moves.
  h.state.projects = [pj("p", [], "/work/p"), pj("q", [w(4, "X")], "/work/q")];
  assert.equal(show(h.tree("p")), "");
  assert.ok(h.tree("q").some((n) => n.key === "X" && n.kind === "window"));
});

test("tree: a parent whose root lies in another project makes the child a root of its own project; a session nobody can place is not shown", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "P")]), pj("q", [w(1, "J", { owner: "job" })])],
    active: ["V", "L"],
    jobRecords: [delegateRec("j", "J", "P"), delegateRec("v", "V", "P", { tmuxSession: "q" })],
    sessions: { P: {}, J: { parentID: "P" }, V: { parentID: "P" }, L: { directory: "/nowhere" } },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), "w1");
  assert.equal(show(h.tree("q")), "w1 v:V", "J and V sit in q (their own project), not under P");
  assert.ok(!flatNodes(h.tree("p")).concat(flatNodes(h.tree("q"))).some((n) => n.key === "L"), "no project owns L's directory");
});

test("tree: exclusions — internal marker and a provenance-internal session never show", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    active: ["M", "I"],
    sessions: {
      D: {},
      M: { directory: "/work/p", metadata: { manta: { internal: true } } },
      I: { directory: "/work/p" },
    },
    special: { internal: async (sid) => sid === "I" },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1", "neither M nor I is a row");
  const failing = treeHarness({ projects: [pj("p", [w(1, "D")])], active: ["X"], sessions: { D: {}, X: { directory: "/work/p" } }, special: { internal: async () => { throw new Error("store down"); } } });
  await failing.boot();
  assert.equal(show(failing.tree()), "w1", "a provenance store that cannot answer fails closed");
});

test("tree: unknown is not root — a windowless session whose ancestry is unread is not shown; a failed read keeps the last-known nesting", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D"), w(2, "J", { owner: "job" })])],
    jobRecords: [delegateRec("j", "J", "S")],
    sessions: { D: {}, S: { parentID: "D", directory: "/work/p" }, J: { parentID: "S" } },
    timelines: { D: [bgBlock("S")] },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w1[v:S[w2]]");
  // The edge S → D is lost (as an eviction would) and the box cannot be read.
  h.st._state.parentOf.delete("S");
  h.st._state.rootIds.delete("S");
  h.state.readFails = true;
  assert.equal(show(h.tree()), "w1[v:S[w2]]", "last-known nesting stands; nothing becomes a root");
  h.state.readFails = false;
  await h.settle();
  assert.equal(show(h.tree()), "w1[v:S[w2]]");
});

test("tree: explicit links add an edge, a suppression is not an edge, rule 1/2 beat a link, a link cycle breaks into roots", async () => {
  const projects = [pj("p", [w(1, "P"), w(2, "C", { owner: "user" }), w(3, "Q")])];
  const h = treeHarness({ projects, sessions: { P: {}, C: {}, Q: {} } });
  await h.boot();
  assert.equal(show(h.tree()), "w1 w2 w3");
  h.state.links = { C: { parent: "P" } };
  h.st.linksChanged();
  assert.equal(show(h.tree()), "w1[w2] w3", "rule 3: the link nests C under P");
  // rule 2 (opencode's own parent) wins over a link
  h.sessions.C = { parentID: "Q" };
  h.st._state.parentOf.set("C", "Q");
  assert.equal(show(h.tree()), "w1 w3[w2]", "opencode's parentID beats the link");
  h.st._state.parentOf.delete("C");
  h.st._state.rootIds.add("C");
  // a cycle made of links is two roots, not a loop
  h.state.links = { P: { parent: "Q" }, Q: { parent: "P" } };
  assert.equal(show(h.tree()), "w1 w2 w3");
  // a suppression is not an edge
  h.state.links = { C: { parent: null } };
  assert.equal(show(h.tree()), "w1 w2 w3");
});

test("tree: nothing is inferred — a root with no link stays a root; an explicit link nests it; a suppression makes it a root, durably", async () => {
  const projects = [pj("p", [w(1, "D"), w(2, "J", { owner: "job" })])];
  const mk = (links) => treeHarness({ projects, jobRecords: [delegateRec("j", "J", "R")], sessions: { D: {}, R: {}, J: { parentID: "R" } }, links, timelines: { D: [] } });
  const plain = mk({});
  await plain.boot();
  assert.equal(show(plain.tree()), "w1 w2", "no link: J is a root (R has no place of its own)");
  const suppressed = mk({ R: { parent: null } });
  await suppressed.boot();
  assert.equal(show(suppressed.tree()), "w1 w2", "a suppression: J is a root");
  const linked = mk({ R: { parent: "D" } });
  await linked.boot();
  assert.equal(show(linked.tree()), "w1[v:R[w2]]", "the link nests R (an idle windowless root holding a shown job) under D");
  linked.state.links = { R: { parent: null } };
  linked.st.linksChanged();
  assert.equal(show(linked.tree()), "w1 w2", "a later suppression replaces the link");
});

test("tree: a row keeps its slot when it gets a window — siblings are ordered by first appearance, not by window index", async () => {
  const projects = [pj("p", [w(5, "D"), w(7, "A", { owner: "job" }), w(9, "B", { owner: "job" })])];
  const h = treeHarness({
    projects,
    active: ["V"],
    jobRecords: [delegateRec("a", "A", "D"), delegateRec("b", "B", "D"), delegateRec("v", "V", "D", { tmuxSession: "p" })],
    sessions: { D: {}, A: { parentID: "D" }, B: { parentID: "D" }, V: { parentID: "D", directory: "/work/p" } },
  });
  await h.boot();
  assert.equal(show(h.tree()), "w5[w7,w9,v:V]");
  // The user opens V: it gets window 2 (a LOWER index than its siblings) and stays last.
  h.state.projects = [pj("p", [w(2, "V", { owner: "user" }), w(5, "D"), w(7, "A", { owner: "job" }), w(9, "B", { owner: "job" })])];
  assert.equal(show(h.tree()), "w5[w7,w9,w2]");
  assert.equal(h.tree()[0].children[2].key, "V", "the key is the same");
});

test("tree: counts and busy come from the graph — running descendants at any depth, collapsed or shown, plus pending asks", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])],
    sessions: { D: {}, S: { parentID: "D" }, T: { parentID: "S" }, U: { parentID: "S" } },
    timelines: { D: [fgBlock("S")] },
  });
  await h.boot();
  h.st.observe(stream("childSession", "D", { childSessionId: "S", parentSessionId: "D" }));
  h.st.observe(stream("childSession", "S", { childSessionId: "T", parentSessionId: "S" }));
  h.st.observe(stream("childSession", "S", { childSessionId: "U", parentSessionId: "S" }));
  h.st.observe(stream("running", "T", { running: true, since: 5 }));
  h.st.observe(stream("running", "U", { running: true, since: 6 }));
  h.st.observe(stream("attention", "S", { kind: "question" }));
  h.st.flush();
  const d = h.published.filter((e) => e.sessionId === "D").at(-1).payload;
  assert.equal(d.subagents, 3, "T and U running + S waiting on a question, all below D");
  assert.equal(d.busy, true);
  assert.equal(d.running, false);
  h.st.observe(stream("attention", "S", { kind: null }));
  h.st.observe(stream("turnComplete", "T", { running: false }));
  h.st.observe(stream("turnComplete", "U", { running: false }));
  h.st.flush();
  assert.deepEqual(h.published.filter((e) => e.sessionId === "D").at(-1).payload, { running: false, busy: false, startedAt: null, attention: null, attentionBelow: null, subagents: 0, stopped: false });
});

test("tree: busy for a running root with no children, and a pending ask the interpreter holds counts even when no frame was seen", async () => {
  const h = treeHarness({ projects: [pj("p", [w(1, "D"), w(2, "E")])], sessions: { D: {}, E: {}, Q: { parentID: "E" } }, asks: ["Q"], timelines: { E: [fgBlock("Q")] } });
  await h.boot();
  h.st.observe(stream("running", "D", { running: true, since: 3 }));
  h.st.flush();
  const frame = (sid) => h.published.filter((e) => e.sessionId === sid).at(-1).payload;
  assert.deepEqual(frame("D"), { running: true, busy: true, startedAt: 3, attention: null, attentionBelow: null, subagents: 0, stopped: false });
  assert.equal(frame("E").subagents, 1, "Q waits on an ask; E sees it");
});

test("tree: windowStatus frames cover virtual rows, and a window stamped with any member of a chain", async () => {
  const chain = ["pred", "succ"];
  const h = treeHarness({
    projects: [pj("p", [w(1, "D"), w(3, "pred")])],
    active: ["S"],
    chains: { pred: chain, succ: chain },
    succ: { pred: "succ" },
    sessions: { D: {}, pred: {}, succ: {}, S: { parentID: "D", directory: "/work/p" } },
    timelines: { D: [bgBlock("S")] },
  });
  await h.boot();
  h.st.flush();
  const sids = new Set(h.published.filter((e) => e.sub === "windowStatus").map((e) => e.sessionId));
  assert.ok(sids.has("S"), "a virtual node has a status frame");
  assert.ok(sids.has("D") && sids.has("pred"));
  assert.equal(h.published.filter((e) => e.sessionId === "S").at(-1).payload.running, true);
  assert.ok(Object.keys(h.st.windowStatusMap()).includes("S"));
  assert.equal(h.published.filter((e) => e.sessionId === "D").at(-1).payload.subagents, 1);
});

test("tree: hydration reads pending-ask sessions and link endpoints too; a directory move re-places a root; a retitle refreshes the row", async () => {
  const h = treeHarness({
    projects: [pj("p", [], "/work/p"), pj("q", [], "/work/q")],
    asks: ["A"],
    links: { L: { parent: "M" } },
    sessions: { A: { directory: "/work/p", title: "asking" }, L: {}, M: {} },
  });
  await h.boot();
  for (const sid of ["A", "L", "M"]) assert.ok(h.calls.read.includes(sid), `${sid} was read`);
  assert.equal(show(h.tree("p")), "v:A", "a session with a pending ask is shown");
  // opencode moves A's directory into q's tree.
  h.sessions.A = { directory: "/work/q/sub", title: "asking" };
  h.st.observe({ kind: "opencode", payload: { type: "session.updated", data: { sessionID: "A", location: { directory: "/work/q/sub" } } } });
  await h.settle();
  assert.equal(show(h.tree("p")), "");
  assert.equal(show(h.tree("q")), "v:A");
  // a retitle without a directory re-reads the session (throttled)
  h.sessions.A = { directory: "/work/q/sub", title: "renamed" };
  h.st.observe({ kind: "opencode", payload: { type: "session.updated", data: { sessionID: "A" } } });
  await h.settle();
  assert.equal(h.tree("q")[0].title, "renamed");
});

test("tree: placementOf answers the project, the canonical session and a starting directory for any member of a shown row", async () => {
  const chain = ["pred", "succ"];
  const h = treeHarness({
    projects: [pj("p", [w(1, "D", { paneCurrentPath: "/work/p/d" })], "/work/p")],
    active: ["S", "pred"],
    chains: { pred: chain, succ: chain },
    succ: { pred: "succ" },
    sessions: { D: {}, S: { parentID: "D", directory: "/work/p/s" }, pred: { directory: "/work/p/pred" }, succ: { directory: "/work/p/succ" } },
    timelines: { D: [bgBlock("S")] },
  });
  await h.boot();
  assert.deepEqual(h.st.placementOf("S"), { project: "p", canonicalSessionId: "S", cwd: "/work/p/s", rootPath: "/work/p/d", defaultCwd: "/work/p" });
  assert.deepEqual(h.st.placementOf("pred"), { project: "p", canonicalSessionId: "succ", cwd: "/work/p/succ", rootPath: null, defaultCwd: "/work/p" }, "either member of the chain finds the node");
  assert.deepEqual(h.st.placementOf("succ"), { project: "p", canonicalSessionId: "succ", cwd: "/work/p/succ", rootPath: null, defaultCwd: "/work/p" });
  assert.equal(h.st.placementOf("nobody"), null);
  // No directory known: the root window's pane path, else the project's default.
  const noDir = treeHarness({ projects: [pj("p", [w(1, "D", { paneCurrentPath: "/work/p/d" })])], active: ["S"], sessions: { D: {}, S: { parentID: "D" } }, timelines: { D: [bgBlock("S")] } });
  await noDir.boot();
  assert.deepEqual(noDir.st.placementOf("S"), { project: "p", canonicalSessionId: "S", cwd: "/work/p/d", rootPath: "/work/p/d", defaultCwd: "/work/p" });
  const root = treeHarness({ projects: [pj("p", [], "/work/p")], active: ["R"], sessions: { R: { directory: "/work/p/r" } } });
  await root.boot();
  assert.equal(root.st.placementOf("R").cwd, "/work/p/r");
});

test("tree: the cantina scenario (linked) — rows keep their root across 10 subagent turns (windows appearing and vanishing for the subagents)", async () => {
  const base = [w(16, "D"), w(10, "J1", { owner: "job" }), w(12, "J2", { owner: "job" })];
  const subs = [w(1, "S1", { owner: "job" }), w(2, "S2", { owner: "job" })];
  const h = treeHarness({
    projects: [pj("cantina", base)],
    jobRecords: [adoptedRec("s1", "S1", "R"), adoptedRec("s2", "S2", "R"), delegateRec("j1", "J1", "S1"), delegateRec("j2", "J2", "S2")],
    sessions: { D: {}, R: { directory: "/work/cantina" }, S1: { parentID: "R" }, S2: { parentID: "R" }, J1: { parentID: "S1" }, J2: { parentID: "S2" } },
    links: { R: { parent: "D" } },
    timelines: { R: [bgBlock("S1"), bgBlock("S2")] },
  });
  await h.boot();
  const rootOf = () => {
    const out = {};
    for (const root of h.tree("cantina")) for (const n of flatNodes([root])) out[n.key] = root.key;
    return out;
  };
  const settled = rootOf();
  assert.ok(["J1", "J2", "S1", "S2"].every((k) => settled[k] === "D"), JSON.stringify(settled));
  let on = false;
  for (let i = 0; i < 10; i++) {
    on = !on;
    h.state.projects = [pj("cantina", on ? [...base, ...subs] : base)];
    assert.deepEqual(rootOf(), settled, `round ${i}: no row changed root`);
    await h.settle();
    assert.deepEqual(rootOf(), settled, `round ${i} after reads`);
  }
  assert.equal(Object.values(flatNodes(h.tree("cantina")).reduce((a, n) => ({ ...a, [n.key]: 1 }), {})).length, flatNodes(h.tree("cantina")).length, "no row twice");
});

test("tree: a tree change refreshes the list and announces sessions.nesting once; an unchanged tree does neither", async () => {
  const h = treeHarness({ projects: [pj("p", [])], active: [], sessions: { C: { directory: "/work/p" } } });
  await h.boot();
  const nesting = () => h.published.filter((e) => e.kind === "sessions.nesting").length;
  assert.equal(nesting(), 0);
  h.st.observe(stream("running", "C", { running: true, since: 1 }));
  await h.settle();
  assert.equal(show(h.tree()), "v:C", "running → a virtual row");
  const changed = h.calls.changed;
  assert.ok(changed >= 1);
  h.st.observe({ kind: "sync", payload: { changed: { projects: [] } } });
  assert.equal(nesting(), 1);
  // a running frame that changes nothing in the tree does not refresh
  h.st.observe(stream("running", "C", { running: true, since: 2, type: "retry" }));
  await h.settle();
  assert.equal(h.calls.changed, changed);
});

test("tree: production wiring supplies session reads, exclusions, pending asks and push's annotated tree", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const block = index.slice(index.indexOf("const sessionStatus = createSessionStatus({"), index.indexOf("sessionStatusRef.current = sessionStatus;"));
  for (const text of [
    "readSession: (sid) => oc.readSession(sid)",
    "listRawTimeline: (sid, opts) => oc.listRawTimeline(sid, opts)",
    "handoffSuccessors: () => handoffEngine.successorsStarting()",
    "isInternalSession: (sid) => isInternalSession(sid)",
    "pendingAskSessionIds: () => streamInterp.knownSessionIds()",
    "state?.questions?.length > 0 || state?.permissions?.length > 0",
  ]) assert.ok(block.includes(text), text);
  assert.match(index, /push\.setSessionProjectsReader\(\(\) => syncState\.snapshot\(\)\.projects \?\? \[\]\)/);
  assert.ok(block.includes("linkOf: (sid) => sessionLinks.linkOf(sid)"), "explicit links feed the graph");
  assert.ok(block.includes("pruneLinks:"), "hydration prunes confirmed-deleted link endpoints");
});

test("tree: attention and childSession invalidate placement; committed handoff alone recomputes the canonical row", async () => {
  const successors = {};
  const h = treeHarness({
    projects: [pj("p", [w(1, "D")])], active: ["C"], succ: successors,
    chains: { C: ["C", "next"], next: ["C", "next"] },
    sessions: { D: {}, C: { directory: "/work/p", title: "Child" }, next: { directory: "/work/p", title: "Successor" } },
    timelines: { D: [bgBlock("C")] },
  });
  await h.boot();
  h.st.observe(stream("childSession", "D", { childSessionId: "C", parentSessionId: "D" }));
  await h.settle();
  assert.equal(h.tree()[0].children[0].key, "C");
  successors.C = "next";
  const before = h.calls.changed;
  h.st.observe({ kind: "handoff", payload: { state: "ready" } });
  await h.settle();
  assert.equal(h.calls.changed, before);
  h.st.observe({ kind: "handoff", payload: { state: "committed" } });
  await h.settle();
  assert.ok(h.calls.changed > before);
  assert.equal(h.tree()[0].children[0].sessionId, "next");

  const ask = treeHarness({ projects: [pj("p", [])], sessions: { A: { directory: "/work/p" } } });
  await ask.boot();
  ask.st.observe(stream("attention", "A", { kind: "permission" }));
  await ask.settle();
  assert.equal(show(ask.tree()), "v:A");
  ask.st.observe(stream("attention", "A", { kind: null }));
  await ask.settle();
  assert.equal(show(ask.tree()), "");
});

test("tree: job signature changes refresh only a changed tree and include parent-edge changes", async () => {
  const h = treeHarness({ projects: [pj("p", [w(1, "A"), w(2, "B"), w(3, "J", { owner: "job" })])],
    sessions: { A: {}, B: {}, J: {} }, jobRecords: [delegateRec("j", "J", "A")] });
  await h.boot();
  assert.equal(show(h.tree()), "w1[w3] w2");
  const before = h.calls.changed;
  h.state.jobs = [...h.state.jobs, { id: "no-child", status: "running", parentSessionID: "A" }];
  h.st.observe({ kind: "delegate.updated", payload: {} });
  await h.st.settled();
  await h.settle();
  assert.equal(h.calls.changed, before, "a record with no rendered row changes status, not the tree");
  h.state.jobs = h.state.jobs.map((j) => j.id === "j" ? { ...j, parentSessionID: "B" } : j);
  h.st.observe({ kind: "delegate.updated", payload: {} });
  await h.st.settled();
  await h.settle();
  assert.equal(show(h.tree()), "w1 w2[w3]");
  assert.equal(h.calls.changed, before + 1);
});

test("tree: live-job records cannot bypass internal or uncommitted-successor exclusions", async () => {
  const h = treeHarness({ projects: [pj("p", [w(1, "D")])],
    sessions: { D: {}, I: { metadata: { manta: { internal: true } } }, S: {} },
    isSuccessor: (sid) => sid === "S",
    jobRecords: [delegateRec("i", "I", "D"), delegateRec("s", "S", "D")] });
  await h.boot();
  assert.equal(show(h.tree()), "w1");
});

test("tree: a transient unreadable task timeline keeps retrying past the increasing backoff", async () => {
  const h = treeHarness({ projects: [pj("p", [w(1, "D")])], active: ["C"],
    sessions: { D: {}, C: { parentID: "D" } } });
  let available = false;
  h.timelines = new Proxy({}, { get: () => { if (!available) throw new Error("temporarily unavailable"); return [bgBlock("C")]; } });
  await h.boot();
  assert.equal(show(h.tree()), "w1");
  for (let i = 0; i < 6; i++) {
    const timer = h.timers.shift();
    assert.ok(timer, `retry ${i} remains scheduled`);
    h.clock.t += timer.ms;
    timer.fn();
    await h.settle();
  }
  available = true;
  for (let i = 0; i < 4 && !h.tree()[0].children.length; i++) {
    const timer = h.timers.shift();
    assert.ok(timer);
    h.clock.t += timer.ms;
    timer.fn();
    await h.settle();
  }
  assert.equal(show(h.tree()), "w1[v:C]");
});

test("tree: the default linger timer is unref'd", async (t) => {
  const handles = [];
  t.mock.method(globalThis, "setTimeout", (_fn, ms) => {
    const handle = { ms, unreferenced: false, unref() { this.unreferenced = true; return this; } };
    handles.push(handle);
    return handle;
  });
  const st = createSessionStatus({ publish: () => {}, windowedSessionIds: () => [], loadJobs: async () => [],
    listActiveSessionIds: async () => [], getSessionParent: async () => ({ status: "ok", parentID: null }), schedule: () => {} });
  st.observe(stream("running", "C", { running: true }));
  st.observe(stream("turnComplete", "C", { running: false }));
  const timer = handles.find((h) => h.ms === LINGER_MS + 5);
  assert.ok(timer?.unreferenced);
});

test("tree: a newly listed non-job window hydrates its parent instead of staying a false root", async () => {
  const h = treeHarness({ projects: [pj("p", [w(1, "D")])], sessions: { D: {}, C: { parentID: "D" } } });
  await h.boot();
  h.state.projects = [pj("p", [w(1, "D"), w(2, "C")])];
  h.annotate(); // the sync list reader sees the new window before it publishes its delta
  h.st.observe({ kind: "sync", payload: { changed: { projects: h.state.projects } } });
  await h.settle();
  assert.ok(h.calls.read.includes("C"));
  assert.equal(show(h.tree()), "w1[w2]");
});

test("tree: a windowless externally driven root is a root until a session_link nests it", async () => {
  const mk = (links) => treeHarness({ projects: [pj("p", [w(1, "D")])], active: ["R"], links,
    sessions: { D: {}, R: { directory: "/work/p", title: "Outside" } } });
  const plain = mk({});
  await plain.boot();
  assert.equal(show(plain.tree()), "w1 v:R", "driven from outside, no link: a root");
  const linked = mk({ R: { parent: "D" } });
  await linked.boot();
  assert.equal(show(linked.tree()), "w1[v:R]");
});

// ---- viewer windows (`@manta-owner=view`) ----
// A viewer window is armed only by OBSERVED work in its session (stamped on the window, so it survives a restart); only
// an armed window is ever closed, and only after its node has been finished for one linger.
function viewHarness({ armed = false, ...over } = {}) {
  const closed = [];
  const arms = [];
  const result = { closed: true };
  const h = treeHarness({
    projects: [pj("p", [w(1, "V", { owner: "view", ...(armed ? { viewArmed: true } : {}) })])],
    sessions: { V: { directory: "/work/p" } },
    closeViewWindow: async (a) => { closed.push(a); return result; },
    armViewWindow: async (a) => { arms.push(a); if (h.armFails) throw new Error("tmux down"); },
    ...over,
  });
  h.closed = closed;
  h.arms = arms;
  h.result = result;
  h.armFails = false;
  h.tick = async (ms = 0) => { h.clock.t += ms; h.annotate(); await h.settle(); };
  return h;
}

test("view windows: one opened on a session that is not running is never armed and never closed — not even after a restart", async () => {
  const h = viewHarness();
  await h.boot();
  await h.tick(10 * LINGER_MS);
  assert.deepEqual(h.arms, [], "nothing to observe, nothing to arm");
  assert.deepEqual(h.closed, [], "an unarmed window stays");
  assert.equal(h.timers.filter((t) => t.ms === LINGER_MS + 5).length, 0, "no countdown timer either");
  // A later "restart": a fresh status engine over the same unarmed window behaves the same.
  const restarted = viewHarness();
  await restarted.boot();
  await restarted.tick(10 * LINGER_MS);
  assert.deepEqual(restarted.closed, []);
});

test("view windows: seeing the session work arms the window; it closes one linger after the work ends", async () => {
  const h = viewHarness({ active: ["V"] });
  await h.boot();
  assert.deepEqual(h.arms, [{ project: "p", windowIndex: 1, sessionId: "V" }], "armed while it was seen running");
  await h.tick(10 * 60_000);
  assert.equal(h.arms.length, 1, "armed once");
  assert.deepEqual(h.closed, [], "running");
  h.state.active = [];
  h.st.observe(stream("turnComplete", "V", { running: false }));
  await h.settle();
  await h.tick(LINGER_MS - 1000);
  assert.deepEqual(h.closed, [], "ended < one linger ago");
  await h.tick(2000);
  assert.deepEqual(h.closed, [{ project: "p", windowIndex: 1, sessionId: "V" }]);
});

test("view windows: an armed window whose session is no longer running at boot closes after one linger", async () => {
  const h = viewHarness({ armed: true });
  await h.boot();
  assert.deepEqual(h.closed, [], "not at once");
  const timer = h.timers.find((t) => t.ms === LINGER_MS + 5);
  assert.ok(timer, "a timer re-evaluates when the linger is due");
  await h.tick(LINGER_MS - 1000);
  assert.deepEqual(h.closed, []);
  h.clock.t += 2000;
  timer.fn();
  await h.settle();
  assert.deepEqual(h.closed, [{ project: "p", windowIndex: 1, sessionId: "V" }]);
  assert.deepEqual(h.arms, [], "already armed: nothing re-stamped");
});

test("view windows: a pending question, a live job child, or work beneath it each arm the window, and hold it", async () => {
  const asking = viewHarness({ asks: ["V"] });
  await asking.boot();
  await asking.tick(5 * LINGER_MS);
  assert.equal(asking.arms.length, 1, "a pending ask is work");
  assert.deepEqual(asking.closed, [], "pending ask");
  asking.state.asks = [];
  await asking.tick(0);
  await asking.tick(LINGER_MS + 1);
  assert.equal(asking.closed.length, 1, "answered → closes after a linger");

  const job = viewHarness({ jobRecords: [delegateRec("j", "V", "P", { tmuxSession: "p" })] });
  await job.boot();
  await job.tick(5 * LINGER_MS);
  assert.equal(job.arms.length, 1);
  assert.deepEqual(job.closed, [], "the child of a live job record");

  const parent = viewHarness({ active: ["S"], sessions: { V: { directory: "/work/p" }, S: { parentID: "V", directory: "/work/p" } }, timelines: { V: [bgBlock("S")] } });
  await parent.boot();
  await parent.tick(5 * LINGER_MS);
  assert.equal(parent.arms.length, 1, "a subagent beneath it is work at its node");
  assert.deepEqual(parent.closed, [], "a subagent runs beneath it");
  parent.state.active = [];
  parent.st.observe(stream("turnComplete", "S", { running: false }));
  await parent.settle();
  await parent.tick(0);
  await parent.tick(2 * LINGER_MS);
  assert.equal(parent.closed.length, 1, "once the work beneath is done too");
});

test("view windows: a failed arm is retried while the work lasts; work that ended before any arm stuck never closes the window", async () => {
  const h = viewHarness({ active: ["V"] });
  h.armFails = true;
  await h.boot();
  await h.tick(1000);
  assert.ok(h.arms.length >= 2, "retried on the next pass");
  h.state.active = [];
  h.st.observe(stream("turnComplete", "V", { running: false }));
  await h.settle();
  await h.tick(10 * LINGER_MS);
  assert.deepEqual(h.closed, [], "never armed → stays");
  const ok = viewHarness({ active: ["V"] });
  ok.armFails = false;
  await ok.boot();
  assert.equal(ok.arms.length, 1);
});

test("view windows: a window the user owns (user / job / unstamped) is never armed or closed by this rule", async () => {
  for (const owner of ["user", "job", undefined]) {
    const h = viewHarness({ active: ["V"], projects: [pj("p", [w(1, "V", { owner, viewArmed: true })])] });
    await h.boot();
    h.state.active = [];
    h.st.observe(stream("turnComplete", "V", { running: false }));
    await h.settle();
    await h.tick(10 * LINGER_MS);
    assert.deepEqual(h.closed, [], `owner ${owner}`);
    assert.deepEqual(h.arms, [], `owner ${owner}`);
  }
});

test("view windows: promotion to user between evaluations cancels the close", async () => {
  const h = viewHarness({ armed: true });
  await h.boot();
  await h.tick(LINGER_MS - 1000);
  h.state.projects = [pj("p", [w(1, "V", { owner: "user", viewArmed: true })])];
  await h.tick(5 * LINGER_MS);
  assert.deepEqual(h.closed, []);
});

test("view windows: a refused close (still stamped / running) is retried after another linger, not in a loop", async () => {
  const h = viewHarness({ armed: true });
  h.result.closed = false;
  await h.boot();
  await h.tick(LINGER_MS + 1);
  assert.equal(h.closed.length, 1);
  for (let i = 0; i < 5; i++) await h.tick(1000);
  assert.equal(h.closed.length, 1, "no retry inside the next linger");
  await h.tick(LINGER_MS);
  assert.equal(h.closed.length, 2);
});

test("view windows: nothing is armed or closed before the first hydration", async () => {
  const cold = viewHarness({ active: ["V"], armed: true });
  cold.annotate();
  await cold.tick(10 * LINGER_MS);
  assert.deepEqual(cold.closed, [], "before hydration the running set is unknown");
  assert.deepEqual(cold.arms, []);
});

test("view windows: an arm the box refuses (the window is no longer that viewer) arms nothing, so nothing closes", async () => {
  const h = viewHarness({ active: ["V"], armViewWindow: async (a) => { h.arms.push(a); return { armed: false, reason: "changed" }; } });
  await h.boot();
  h.state.active = [];
  h.st.observe(stream("turnComplete", "V", { running: false }));
  await h.settle();
  await h.tick(10 * LINGER_MS);
  assert.ok(h.arms.length >= 1);
  assert.deepEqual(h.closed, [], "never armed → stays");
});

// ---- session roles (consolidated work, phase 1) ----

test("sessionRole: one role per combination of facts, in the order job > subagent > routine run > agent conversation > chat", () => {
  assert.equal(sessionRole({ sessionId: null }), "terminal");
  assert.equal(sessionRole({}), "terminal");
  assert.equal(sessionRole({ sessionId: "s" }), "chat");
  assert.equal(sessionRole({ sessionId: "s", jobRecord: true }), "job");
  assert.equal(sessionRole({ sessionId: "s", jobRecord: true, parentID: "p" }), "job", "a record wins over the parent");
  assert.equal(sessionRole({ sessionId: "s", parentID: "p" }), "subagent", "a child with no record (pruned, or a backgrounded task child)");
  assert.equal(sessionRole({ sessionId: "s", routineRun: true }), "routineRun");
  assert.equal(sessionRole({ sessionId: "s", routineRun: true, agentHome: true }), "routineRun");
  assert.equal(sessionRole({ sessionId: "s", agentHome: true }), "agentConversation");
  assert.equal(sessionRole({ sessionId: "s", parentID: null, jobRecord: false, routineRun: false, agentHome: false }), "chat");
});

const byKey = (tree) => Object.fromEntries(flatNodes(tree).map((n) => [n.key, n]));

test("tree: every node carries its role and live; a superseded job record, a record-less child, a routine run found by metadata, an agent home (live and retired) and Manta's home are told apart", async () => {
  const projects = [pj("p", [
    w(0, "chat"), w(1, "supersededJob"), w(2, "orphanChild"), w(3, "routineByMeta"), w(4, "routineByRun"), w(5, "agentConv"), w(6, "retiredConv"), w(7, "mantaHome"), w(8, null), w(9, "deletedAgent"),
  ])];
  const h = treeHarness({
    projects,
    sessions: {
      chat: { directory: "/work/p" },
      supersededJob: { parentID: "chat", directory: "/work/p" },
      orphanChild: { parentID: "chat", directory: "/work/p" },
      routineByMeta: { directory: "/work/p", metadata: { manta: { routineId: "rt_1" } } },
      routineByRun: { directory: "/work/p" },
      agentConv: { directory: "/home/u/.manta/agents/dev/home" },
      retiredConv: { directory: "/home/u/.manta/agents-removed-20261128/seo/home" },
      mantaHome: { directory: "/home/u/.manta/agents/manta/home" },
      // an agent that no longer exists: its conversation still runs in its old home and is still the agent's
      deletedAgent: { directory: "/home/u/.manta/agents/seo/home" },
    },
    jobRecords: [{ ...delegateRec("old", "supersededJob", "chat", { status: "done" }), supersededBy: "new" }],
    deps: {
      loadRoutineRunSessions: async () => ["routineByRun"],
      // the lead's home is not an agent's: Manta's own conversations are chats
      loadAgentHomes: async () => ({ roots: ["/home/u/.manta/agents", "/home/u/.manta/agents-removed-20261128"], leads: ["manta"] }),
    },
  });
  await h.boot();
  const nodes = flatNodes(h.tree("p"));
  const role = (key) => nodes.find((n) => n.key === key).role;
  assert.equal(role("chat"), "chat");
  assert.equal(role("supersededJob"), "job");
  assert.equal(role("orphanChild"), "subagent");
  assert.equal(role("routineByMeta"), "routineRun");
  assert.equal(role("routineByRun"), "routineRun");
  assert.equal(role("agentConv"), "agentConversation");
  assert.equal(role("retiredConv"), "agentConversation");
  assert.equal(role("mantaHome"), "chat");
  assert.equal(role("deletedAgent"), "agentConversation");
  assert.equal(role("window:p:8"), "terminal");
  assert.ok(nodes.every((n) => typeof n.live === "boolean"), "live is on every node");
});

test("tree: a routine run the person has written in is a chat; one with only the routine's own prompt stays a routine run (named by the run record or by metadata alike)", async () => {
  const projects = [pj("p", [w(0, "byRunTyped"), w(1, "byRunOwn"), w(2, "byMetaTyped"), w(3, "byMetaOwn"), w(4, "plain")])];
  const asked = [];
  const typed = new Set(["byRunTyped", "byMetaTyped"]);
  const h = treeHarness({
    projects,
    sessions: {
      byRunTyped: { directory: "/work/p" },
      byRunOwn: { directory: "/work/p" },
      byMetaTyped: { directory: "/work/p", metadata: { manta: { routineId: "rt_1" } } },
      byMetaOwn: { directory: "/work/p", metadata: { manta: { routineId: "rt_1" } } },
      plain: { directory: "/work/p" },
    },
    deps: {
      loadRoutineRunSessions: async () => ["byRunTyped", "byRunOwn"],
      routineRunPerson: async (ids) => {
        asked.push(ids);
        return ids.filter((i) => typed.has(i));
      },
    },
  });
  await h.boot();
  const role = (key) => flatNodes(h.tree("p")).find((n) => n.key === key).role;
  assert.equal(role("byRunTyped"), "chat");
  assert.equal(role("byRunOwn"), "routineRun");
  assert.equal(role("byMetaTyped"), "chat");
  assert.equal(role("byMetaOwn"), "routineRun");
  assert.equal(role("plain"), "chat");
  assert.ok(!asked.flat().includes("plain"), "only routine-run sessions are asked about");
});

test("tree: 'the person has written' is final once true and never re-read; 'has not' is re-read after a minute and flips the row when they write", async () => {
  const projects = [pj("p", [w(0, "run")])];
  let typed = false;
  let reads = 0;
  const h = treeHarness({
    projects,
    sessions: { run: { directory: "/work/p", metadata: { manta: { routineId: "rt_1" } } } },
    deps: { routineRunPerson: async (ids) => { reads++; return typed ? ids : []; } },
  });
  await h.boot();
  assert.equal(h.tree("p")[0].role, "routineRun");
  const first = reads;
  h.annotate();
  await h.settle();
  assert.equal(reads, first, "inside the minute the answer stands");
  typed = true;
  h.clock.t += 61_000;
  h.annotate();
  await h.settle();
  assert.equal(h.tree("p")[0].role, "chat", "the person wrote: the row is a chat now");
  const afterFlip = reads;
  h.clock.t += 10 * 60_000;
  h.annotate();
  await h.settle();
  h.annotate();
  await h.settle();
  assert.equal(reads, afterFlip, "once true it is not asked again");
  assert.equal(h.tree("p")[0].role, "chat");
});

test("tree: a failed or not-ready read never turns a routine run into a chat; the failure is reported once", async () => {
  const projects = [pj("p", [w(0, "run")])];
  let mode = "fail";
  let reads = 0;
  const h = treeHarness({
    projects,
    sessions: { run: { directory: "/work/p", metadata: { manta: { routineId: "rt_1" } } } },
    deps: {
      routineRunPerson: async () => {
        reads++;
        if (mode === "fail") throw new Error("db busy");
        return null; // not ready
      },
    },
  });
  const warn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await h.boot();
    await h.settle();
    assert.equal(h.tree("p")[0].role, "routineRun");
    assert.equal(warns.filter((m) => m.includes("routine runs the person")).length, 1);
    const failed = reads;
    h.annotate();
    await h.settle();
    assert.equal(reads, failed, "no retry loop inside the failure backoff");
    mode = "notReady";
    h.clock.t += 31_000;
    h.annotate();
    await h.settle();
    assert.equal(h.tree("p")[0].role, "routineRun");
  } finally {
    console.warn = warn;
  }
});

test("tree: a chat the migration turned into a project's topic history is role topicSource (not a root); the project chat's live node is flagged projectChat; a failed read leaves chats", async () => {
  const projects = [pj("p", [w(0, "projectChat"), w(1, "oldChat"), w(2, "otherChat")])];
  const h = treeHarness({
    projects,
    sessions: { projectChat: { directory: "/work/p" }, oldChat: { directory: "/work/p" }, otherChat: { directory: "/work/p" } },
    deps: { loadTopicRoles: async () => ({ topicSources: new Set(["oldChat"]), projectChats: new Set(["projectChat"]) }) },
  });
  await h.boot();
  const nodes = flatNodes(h.tree("p"));
  const by = (key) => nodes.find((n) => n.key === key);
  assert.equal(by("oldChat").role, "topicSource");
  assert.equal(by("projectChat").role, "chat");
  assert.equal(by("projectChat").projectChat, true);
  assert.equal(by("otherChat").role, "chat");
  assert.equal("projectChat" in by("otherChat"), false, "sent only when true (an older client ignores it either way)");

  const failing = treeHarness({ projects, sessions: { projectChat: {}, oldChat: {}, otherChat: {} }, deps: { loadTopicRoles: async () => { throw new Error("topic store unreadable"); } } });
  const warn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await failing.boot();
  } finally {
    console.warn = warn;
  }
  assert.equal(flatNodes(failing.tree("p")).find((n) => n.key === "oldChat").role, "chat");
  assert.ok(warns.some((m) => m.includes("became topics' history")));
});

test("tree: a project chat with no window is still a row (a virtual one) in the workspace that owns its folder", async () => {
  const projects = [pj("p", [w(1, "other")])];
  const h = treeHarness({
    projects,
    sessions: { other: { directory: "/work/p" }, C: { directory: "/work/p/sub", title: "Project chat" } },
    deps: { loadTopicRoles: async () => ({ topicSources: new Set(), projectChats: new Set(["C"]) }) },
  });
  await h.boot();
  const nodes = flatNodes(h.tree("p"));
  const c = nodes.find((n) => n.key === "C");
  assert.ok(c, "shown although nothing is running and no window is open");
  assert.equal(c.kind, "virtual");
  assert.equal(c.projectChat, true);
  assert.equal(c.role, "chat");
  const none = treeHarness({ projects, sessions: { other: { directory: "/work/p" }, C: { directory: "/work/p/sub" } } });
  await none.boot();
  assert.ok(!flatNodes(none.tree("p")).some((n) => n.key === "C"), "without the fact nothing changes");
});

test("tree: live = running, waiting on an answer, a live or paused job, or a result still being delivered; an ended job is not live", async () => {
  const projects = [pj("p", [w(0, "chat"), w(1, "running"), w(2, "asking"), w(3, "paused"), w(4, "pending"), w(5, "ended"), w(6, "idle")])];
  const h = treeHarness({
    projects,
    sessions: Object.fromEntries(["chat", "running", "asking", "paused", "pending", "ended", "idle"].map((id) => [id, { parentID: id === "chat" ? undefined : "chat" }])),
    jobRecords: [
      delegateRec("j1", "paused", "chat", { status: "paused" }),
      delegateRec("j2", "pending", "chat", { status: "done", completionDelivery: "pending" }),
      delegateRec("j3", "ended", "chat", { status: "done" }),
    ],
    active: ["running"],
    asks: ["asking"],
  });
  await h.boot();
  const live = Object.fromEntries(flatNodes(h.tree("p")).map((n) => [n.key, n.live]));
  assert.deepEqual(live, { chat: false, running: true, asking: true, paused: true, pending: true, ended: false, idle: false });
});

test("tree: a queued task has no session yet, so its record makes nothing live (a running one does)", async () => {
  const live = async (status) => {
    const h = treeHarness({
      projects: [pj("p", [w(0, "chat"), w(1, "child")])],
      sessions: { chat: {}, child: { parentID: "chat" } },
      jobRecords: [delegateRec("jq", "child", "chat", { status })],
    });
    await h.boot();
    return Object.fromEntries(flatNodes(h.tree("p")).map((n) => [n.key, n.live])).child;
  };
  assert.equal(await live("running"), true);
  assert.equal(await live("queued"), false);
});

test("tree: the roles' background facts are read once, then reused; a failed read leaves the rows as chats and says so", async () => {
  const projects = [pj("p", [w(0, "a")])];
  let reads = 0;
  const h = treeHarness({ projects, sessions: { a: { directory: "/x" } }, deps: { loadRoutineRunSessions: async () => { reads++; throw new Error("store unreadable"); }, loadAgentHomes: async () => ({ roots: [], leads: [] }) } });
  const warns = [];
  const warn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await h.boot();
    h.annotate();
    await h.settle();
  } finally {
    console.warn = warn;
  }
  assert.equal(reads, 1, "not re-read inside the minute");
  assert.equal(h.tree("p")[0].role, "chat");
  assert.ok(warns.some((m) => m.includes("routine runs")), "the failure is reported");
});

test("tree: a chat root with no message is sent empty with its creation time; it clears when a turn runs; a failed read never reads as empty", async () => {
  const projects = [pj("p", [w(0, "empty1"), w(1, "full"), w(2, "unknown")])];
  const asked = [];
  let fail = false;
  const answers = { empty1: { empty: true, createdAt: 5_000 }, full: { empty: false, createdAt: 6_000 } };
  const h = treeHarness({
    projects,
    sessions: { empty1: {}, full: {}, unknown: {} },
    deps: {
      sessionEmptiness: async (ids) => {
        asked.push(ids);
        if (fail) throw new Error("db busy");
        return Object.fromEntries(ids.filter((i) => answers[i]).map((i) => [i, answers[i]]));
      },
    },
  });
  const warn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await h.boot();
    await h.settle();
    const t = byKey(h.tree("p"));
    assert.equal(t.empty1.empty, true);
    assert.equal(t.empty1.createdAt, 5_000);
    assert.equal(t.full.empty, undefined, "empty is sent only when true");
    assert.equal(t.unknown.empty, undefined, "a session the db does not know is not empty");
    assert.deepEqual(asked.flat().sort(), ["empty1", "full", "unknown"], "one batched read for the chat roots");
    const before = asked.length;
    h.annotate();
    await h.settle();
    assert.equal(asked.length, before, "an answer is reused, not re-read, inside the minute");
    // a turn starts in it: a message exists now
    h.st.observe({ kind: "stream", sub: "running", sessionId: "empty1", payload: { running: true } });
    assert.equal(byKey(h.tree("p")).empty1.empty, undefined);
    // an empty answer is re-read after a minute; a failed read keeps what is known and warns
    h.st.observe({ kind: "stream", sub: "turnComplete", sessionId: "empty1", payload: { running: false } });
    answers.empty1 = { empty: true, createdAt: 5_000 };
    h.clock.t += 61_000;
    fail = true;
    const askedBefore = asked.length;
    h.annotate();
    await h.settle();
    assert.equal(asked.length, askedBefore + 1, "re-read after the minute");
    assert.equal(warns.length, 1, "the failed read is reported");
    assert.equal(byKey(h.tree("p")).empty1.empty, undefined, "a failed read keeps what is known: never empty by guess");
    h.annotate();
    await h.settle();
    assert.equal(asked.length, askedBefore + 1, "no retry loop inside the failure backoff");
  } finally {
    console.warn = warn;
  }
});

test("sessionEmptiness: answered by a db worker thread from a (fixture) V2 store — empty sessions and creation times, absent sessions omitted", { skip: !(await sqliteAvailable()) }, async () => {
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_empty", timeCreated: 1_000 }, { id: "ses_full", timeCreated: 2_000 }],
    messages: [{ id: "msg_1", sessionId: "ses_full", timeCreated: 2_100, data: { role: "user", text: "hi" } }],
  });
  _setOffloadMode("worker");
  try {
    await withFixtureDb(fx, async () => {
      const { results } = await runDbTask("sessionEmptiness", { ids: ["ses_empty", "ses_full", "ses_nope"] }, { timeoutMs: 10_000 });
      assert.deepEqual(results, { ses_empty: { empty: true, createdAt: 1_000 }, ses_full: { empty: false, createdAt: 2_000 } });
      assert.ok(_stats().workers > 0, "the read ran in the worker pool, not on the main thread");
    });
  } finally {
    await _shutdownOffload();
    fx.close();
  }
});

test("tree: a chat's own turn starting or ending does not re-send the session list (its live flag is not in the signature); work beneath it going live does", async () => {
  const projects = [pj("p", [w(0, "chat"), w(1, "job")])];
  const h = treeHarness({
    projects,
    sessions: { chat: { directory: "/work/p" }, job: { parentID: "chat", directory: "/work/p" } },
    jobRecords: [delegateRec("j1", "job", "chat", { status: "done" })],
  });
  await h.boot();
  const base = h.calls.changed;
  h.st.observe({ kind: "stream", sub: "running", sessionId: "chat", payload: { running: true } });
  await h.settle();
  assert.equal(h.tree("p")[0].live, true, "the chat's own turn is live on its row");
  h.st.observe({ kind: "stream", sub: "turnComplete", sessionId: "chat", payload: { running: false } });
  await h.settle();
  assert.equal(h.calls.changed, base, "no refresh for a chat's own turn");
  h.st.observe({ kind: "stream", sub: "running", sessionId: "job", payload: { running: true } });
  await h.settle();
  assert.ok(h.calls.changed > base, "the job beneath it running is a change the sidebar draws");
});

// ---- work a hidden session started (the tracker's own conversation): under the project's led chat ----------------------------------

const hiddenTracker = { directory: "/work/ronda", metadata: { manta: { internal: true } } };
const trackerJob = (id, child, extra = {}) => delegateRec(id, child, "tracker", { project: { slug: "ronda", name: "Ronda" }, tmuxSession: "p", ...extra });
// A chat plus two jobs the hidden tracker started in the same project (the `sessions` and `jobRecords` of a `treeHarness`).
const twoTrackerJobs = () => ({
  sessions: { chat: { directory: "/work/ronda" }, tracker: hiddenTracker, J1: { parentID: "tracker", directory: "/work/ronda" }, J2: { parentID: "tracker", directory: "/work/ronda" } },
  jobRecords: [trackerJob("j1", "J1"), trackerJob("j2", "J2")],
});

test("tree: work the hidden tracker started hangs under the chat Manta leads in its project (the one the tracker posts into); the box decides, not the client", async () => {
  const asked = [];
  const h = treeHarness({
    projects: [pj("p", [w(1, "chat")])],
    ...twoTrackerJobs(),
    deps: { loadLedChats: async (slugs) => (asked.push([...slugs]), { ronda: "chat" }) },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), `w1[v:J1,v:J2]`, "both jobs sit under the chat; no root-less rows");
  const kids = h.tree("p")[0].children;
  assert.deepEqual(kids.map((n) => [n.role, n.live]), [["job", true], ["job", true]]);
  assert.deepEqual(asked, [["ronda"]], "asked once, for the project that has such work");
  assert.equal(h.st.placementOf("J1").project, "p", "and placed in the chat's workspace");
});

test("tree: with no led chat for the project, the tracker's work stays root-less (the client folds it into one line); it nests as soon as a chat exists", async () => {
  let led = {};
  const h = treeHarness({
    projects: [pj("p", [w(1, "chat")])],
    ...twoTrackerJobs(),
    deps: { loadLedChats: async () => led },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), "w1 v:J1 v:J2");
  assert.deepEqual(h.tree("p").slice(1).map((n) => n.outside), [true, true]);
  led = { ronda: "chat" };
  h.clock.t += 61_000;
  h.annotate();
  await h.settle();
  assert.equal(show(h.tree("p")), "w1[v:J1,v:J2]");
});

test("tree: only work a HIDDEN session started is moved; a job whose starter is a shown chat stays under that chat, and a job with no project on its record stays root-less", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "chat"), w(2, "other")])],
    sessions: { chat: { directory: "/work/ronda" }, other: { directory: "/work/ronda" }, tracker: hiddenTracker, Jown: { parentID: "other", directory: "/work/ronda" }, Jnoproj: { parentID: "tracker", directory: "/work/ronda" } },
    jobRecords: [trackerJob("j1", "Jown", { parentSessionID: "other" }), delegateRec("j2", "Jnoproj", "tracker", { tmuxSession: "p" })],
    deps: { loadLedChats: async () => ({ ronda: "chat" }) },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), "w1 w2[v:Jown] v:Jnoproj");
});

test("tree: the led chat is read in the background once a minute at most, and a failed read leaves the work root-less and says so", async () => {
  let reads = 0;
  const h = treeHarness({
    projects: [pj("p", [w(1, "chat")])],
    sessions: { chat: { directory: "/work/ronda" }, tracker: hiddenTracker, J1: { parentID: "tracker", directory: "/work/ronda" } },
    jobRecords: [trackerJob("j1", "J1")],
    deps: { loadLedChats: async () => { reads++; throw new Error("sessions unreadable"); } },
  });
  const warns = [];
  const warn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    await h.boot();
    h.annotate();
    await h.settle();
    h.annotate();
    await h.settle();
  } finally {
    console.warn = warn;
  }
  assert.equal(reads, 1, "not re-read inside the minute");
  assert.equal(show(h.tree("p")), "w1 v:J1");
  assert.ok(warns.some((m) => m.includes("tracker started")));
});

test("tree: the tracker's work hangs under the project's led chat even when its own record names another workspace; it is placed in the chat's workspace", async () => {
  const h = treeHarness({
    projects: [pj("p", [w(1, "chat")]), pj("q", [w(1, "other")])],
    sessions: { chat: { directory: "/work/ronda" }, other: { directory: "/work/atlas" }, tracker: hiddenTracker, J1: { parentID: "tracker", directory: "/work/ronda" } },
    jobRecords: [trackerJob("j1", "J1", { tmuxSession: "q" })],
    deps: { loadLedChats: async () => ({ ronda: "chat" }) },
  });
  await h.boot();
  assert.equal(show(h.tree("p")), "w1[v:J1]");
  assert.equal(show(h.tree("q")), "w1");
  assert.equal(h.st.placementOf("J1").project, "p");
});

// ---- the workspace's one conversation (live feedback, phase 3; contract C1) ----

const thread = (project, liveSessionId, extra = {}) => ({ project, key: liveSessionId, liveSessionId, lineage: [liveSessionId], waiting: false, inProgress: false, ...extra });
const topicFacts = (threads, over = {}) => ({ topicSources: new Set(), projectChats: new Set(threads.map((t) => t.liveSessionId)), threads, ...over });
/** The conversation each workspace was sent with, by name. */
const conversations = (list) => Object.fromEntries(list.map((p) => [p.tmuxSession, p.conversation]));
/** A harness with every fact the conversation decision reads, counting each loader. */
function convHarness({ projects, sessions, threads = [], manta = { sessionId: null, lineage: [] }, folders = {}, deps = {}, ...rest }) {
  const loads = { topics: 0, manta: 0, folder: [] };
  const h = treeHarness({
    projects,
    sessions,
    ...rest,
    deps: {
      loadTopicRoles: async () => (loads.topics++, topicFacts(threads)),
      loadMantaConversation: async () => (loads.manta++, manta),
      projectOfFolder: async (f) => (loads.folder.push(f), folders[f] ?? null),
      ...deps,
    },
  });
  h.loads = loads;
  return h;
}

test("conversation: every workspace the facts allow carries its one conversation, in the cold pass and after hydration", async () => {
  const projects = [pj("p", [w(0, "other"), w(1, "chat")]), pj("manta-agents", [w(0, "mantaChat")], "/home/x/.manta/agents/manta/home"), pj("plain", [w(0, "b"), w(1, "a")])];
  const sessions = {
    other: { directory: "/work/p" },
    chat: { directory: "/work/p" },
    mantaChat: { directory: "/home/x/.manta/agents/manta/home" },
    a: { directory: "/work/plain", time: { updated: 10 } },
    b: { directory: "/work/plain", time: { updated: 50 } },
  };
  const h = convHarness({ projects, sessions, threads: [thread("proj", "chat")], manta: { sessionId: "mantaChat", lineage: ["mantaChat"] }, folders: { "/work/p": "proj" } });
  // before the facts are read: the list is exactly what it always was
  assert.ok(h.annotate().every((p) => !("conversation" in p)), "no fact loaded yet → no field");
  await h.settle();
  // cold pass (not hydrated yet): the field is there
  assert.equal(h.st._state.hydratedOnce, false);
  let got = conversations(h.annotate());
  assert.deepEqual(got.p, { sessionId: "chat", windowIndex: 1, kind: "project", slug: "proj", dot: "idle" });
  assert.deepEqual(got["manta-agents"], { sessionId: "mantaChat", windowIndex: 0, kind: "manta", dot: "idle" });
  // hydrated pass: the same, and a workspace with no project gets its newest chat (by the sessions' own last update)
  await h.boot();
  got = conversations(h.annotate());
  assert.deepEqual(got.p, { sessionId: "chat", windowIndex: 1, kind: "project", slug: "proj", dot: "idle" });
  assert.deepEqual(got["manta-agents"], { sessionId: "mantaChat", windowIndex: 0, kind: "manta", dot: "idle" });
  assert.deepEqual(got.plain, { sessionId: "b", windowIndex: 0, kind: "workspace", dot: "idle" }, "the chat changed last, not the one in the later window");
});

test("conversation: a project chat's live session that has no window anywhere is the row (the press opens it); a handoff's earlier window counts", async () => {
  const projects = [pj("e", [w(0, "x"), w(2, "oldPart")]), pj("r", [w(0, "y")])];
  const sessions = { x: { directory: "/work/e" }, oldPart: { directory: "/work/e" }, y: { directory: "/work/r" }, live: { directory: "/work/r" } };
  const h = convHarness({
    projects,
    sessions,
    threads: [thread("envie", "newPart", { lineage: ["oldPart", "newPart"] }), thread("ronda", "live")],
    folders: { "/work/e": "envie", "/work/r": "ronda" },
    chains: { oldPart: ["oldPart", "newPart"], newPart: ["oldPart", "newPart"] },
    succ: { oldPart: "newPart" },
  });
  await h.boot();
  const got = conversations(h.annotate());
  assert.deepEqual(got.e, { sessionId: "newPart", windowIndex: 2, kind: "project", slug: "envie", dot: "idle" }, "the live end, the window that holds an earlier part");
  assert.deepEqual(got.r, { sessionId: "live", windowIndex: null, kind: "project", slug: "ronda", dot: "idle" }, "live session, no window");
});

test("conversation: refreshRoleFacts takes a changed project chat now, not when the minute is up", async () => {
  let live = "chat"; // the project chat's live session in the topics store
  const h = convHarness({
    projects: [pj("p", [w(0, "chat"), w(1, "fresh")])],
    sessions: { chat: { directory: "/work/p" }, fresh: { directory: "/work/p" } },
    folders: { "/work/p": "proj" },
    deps: { loadTopicRoles: async () => topicFacts([thread("proj", live)]) },
  });
  await h.boot();
  assert.equal(conversations(h.annotate()).p.sessionId, "chat");
  live = "fresh"; // a clear moved it; the facts are not due for a re-read
  h.annotate();
  await h.settle();
  assert.equal(conversations(h.annotate()).p.sessionId, "chat", "inside the minute the old facts stand");
  await h.st.refreshRoleFacts();
  assert.deepEqual(conversations(h.annotate()).p, { sessionId: "fresh", windowIndex: 1, kind: "project", slug: "proj", dot: "idle" });
});

test("conversation: the dot follows the row's own status and the thread's waiting / in-progress topics", async () => {
  const h = convHarness({
    projects: [pj("p", [w(0, "chat")]), pj("q", [w(0, "chat2")])],
    sessions: { chat: { directory: "/work/p" }, chat2: { directory: "/work/q" } },
    threads: [thread("proj", "chat"), thread("proj2", "chat2", { inProgress: true })],
    folders: { "/work/p": "proj", "/work/q": "proj2" },
  });
  await h.boot();
  const dot = (name) => conversations(h.annotate())[name].dot;
  assert.equal(dot("p"), "idle");
  assert.equal(dot("q"), "running", "a topic with work in progress");
  h.st.observe({ kind: "stream", sub: "running", sessionId: "chat", payload: { running: true, since: 1 } });
  assert.equal(dot("p"), "running", "the row's own turn");
  h.st.observe({ kind: "stream", sub: "attention", sessionId: "chat", payload: { kind: "question" } });
  assert.equal(dot("p"), "waiting", "an open question");
});

test("conversation: a change republishes the list once (the usual nesting refresh, no new bus kind); an unchanged pass does not", async () => {
  const h = convHarness({
    projects: [pj("p", [w(0, "chat")])],
    sessions: { chat: { directory: "/work/p" } },
    threads: [thread("proj", "chat")],
    folders: { "/work/p": "proj" },
  });
  await h.boot();
  h.annotate();
  const before = h.calls.changed;
  h.annotate();
  h.annotate();
  assert.equal(h.calls.changed, before, "same facts → nothing to republish");
  h.st.observe({ kind: "stream", sub: "running", sessionId: "chat", payload: { running: true, since: 1 } });
  await h.settle();
  assert.equal(h.calls.changed, before + 1, "the row's dot flipped → the list is refreshed");
  assert.equal(conversations(h.annotate()).p.dot, "running");
  assert.ok(h.published.every((e) => e.kind === "stream" || e.kind === "sessions.nesting"), "no new kind of event");
});

const chatAndManta = () => ({
  projects: [pj("p", [w(0, "chat")]), pj("manta-agents", [w(0, "m")], "/home/x/.manta/agents/manta/home")],
  sessions: { chat: { directory: "/work/p" }, m: { directory: "/home/x/.manta/agents/manta/home" } },
  threads: [thread("proj", "chat")],
});

test("conversation: facts are read in the background once, never per pass — loaders are not asked again inside the minute; a stale answer is renewed after it", async () => {
  const h = convHarness({
    ...chatAndManta(),
    manta: { sessionId: "m", lineage: ["m"] },
    folders: { "/work/p": "proj" },
  });
  await h.boot();
  const read = () => ({ topics: h.loads.topics, manta: h.loads.manta, folders: h.loads.folder.length, sessionReads: h.calls.read.length });
  const first = read();
  assert.deepEqual([first.topics, first.manta, first.folders], [1, 1, 1], "one read of each fact (the Manta workspace's folder is never looked up)");
  for (let i = 0; i < 25; i++) {
    h.annotate();
    await h.settle(1);
  }
  assert.deepEqual(read(), first, "25 more passes read nothing");
  h.clock.t += 61_000;
  h.annotate();
  await h.settle();
  const later = read();
  assert.deepEqual([later.topics, later.manta, later.folders], [2, 2, 2], "renewed once after the minute");
  assert.equal(conversations(h.annotate()).p.sessionId, "chat", "the answer stood meanwhile");
});

test("conversation: nothing is guessed while a fact is missing — not-ready loaders leave the field off and are asked again on the next pass", async () => {
  let ready = false;
  const h = convHarness({
    ...chatAndManta(),
    folders: { "/work/p": "proj" },
    deps: {
      loadTopicRoles: async () => (ready ? topicFacts([thread("proj", "chat")]) : null),
      loadMantaConversation: async () => (ready ? { sessionId: "m", lineage: ["m"] } : null),
      projectOfFolder: async (f) => (ready ? (f === "/work/p" ? "proj" : null) : undefined),
    },
  });
  await h.boot();
  assert.ok(h.annotate().every((p) => !("conversation" in p)));
  ready = true;
  h.clock.t += 31_000; // the folder reader's own back-off
  h.annotate();
  await h.settle();
  const got = conversations(h.annotate());
  assert.equal(got.p?.sessionId, "chat");
  assert.equal(got["manta-agents"]?.kind, "manta");
});

test("conversation: a workspace for a folder with no project or a container, and a folder that cannot be looked up, falls back (no field when nothing can be chosen)", async () => {
  const h = convHarness({
    projects: [pj("none", [w(0, "a")])],
    sessions: { a: { directory: "/work/none", time: { updated: 5 } } },
    threads: [],
    folders: {},
  });
  await h.boot();
  assert.deepEqual(conversations(h.annotate()).none, { sessionId: "a", windowIndex: 0, kind: "workspace", dot: "idle" });
  const failing = convHarness({
    projects: [pj("none", [w(0, "a")])],
    sessions: { a: { directory: "/work/none" } },
    threads: [],
    deps: { projectOfFolder: async () => { throw new Error("registry unreadable"); } },
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await failing.boot();
  } finally {
    console.warn = warn;
  }
  assert.equal("conversation" in failing.annotate()[0], false, "not looked up → the old drawing, never a guess");
});

test("conversation: the dot also reflects a sibling chat of the workspace that has no row (hidden by the one-row rule)", async () => {
  const h = convHarness({
    projects: [pj("p", [w(0, "chat"), w(1, "sib")]), pj("q", [w(0, "other")])],
    sessions: { chat: { directory: "/work/p" }, sib: { directory: "/work/p" }, other: { directory: "/work/q" } },
    threads: [thread("proj", "chat")],
    folders: { "/work/p": "proj" },
  });
  await h.boot();
  const dot = (name) => conversations(h.annotate())[name].dot;
  assert.equal(dot("p"), "idle");
  h.st.observe({ kind: "stream", sub: "running", sessionId: "sib", payload: { running: true, since: 1 } });
  assert.equal(dot("p"), "running", "a hidden sibling is running");
  h.st.observe({ kind: "stream", sub: "attention", sessionId: "sib", payload: { kind: "permission" } });
  assert.equal(dot("p"), "waiting", "a hidden sibling waits on an ask");
  assert.equal(dot("q"), "idle", "another workspace is not affected");
  assert.equal(conversations(h.annotate()).p.sessionId, "chat", "the row is still the project chat");
});

test("conversation: the workspace's folder is the directory the workspace started in, not the first window's live directory (a terminal cd)", async () => {
  const projects = [{ ...pj("p", [w(0, "nchat", { paneCurrentPath: "/work/neighbour" }), w(1, "chat")], "/work/neighbour"), startPath: "/work/p" }];
  const h = convHarness({
    projects,
    sessions: { nchat: { directory: "/work/neighbour" }, chat: { directory: "/work/p" } },
    threads: [thread("neighbour", "nchat"), thread("proj", "chat")],
    folders: { "/work/p": "proj", "/work/neighbour": "neighbour" },
  });
  await h.boot();
  assert.equal(conversations(h.annotate()).p.sessionId, "chat");
  assert.deepEqual(h.loads.folder, ["/work/p"], "only the start directory is looked up");
  // a workspace with no start directory recorded keeps the old rule (the first window's directory)
  const old = convHarness({
    projects: [pj("p", [w(0, "nchat"), w(1, "chat")], "/work/neighbour")],
    sessions: { nchat: { directory: "/work/neighbour" }, chat: { directory: "/work/p" } },
    threads: [thread("neighbour", "nchat"), thread("proj", "chat")],
    folders: { "/work/p": "proj", "/work/neighbour": "neighbour" },
  });
  await old.boot();
  assert.equal(conversations(old.annotate()).p.sessionId, "nchat");
});

test("tree: one pass asks the handoff engine for its successors once, however many sessions it gates", async () => {
  const engine = createWorld().build();
  const records = engine._state.records;
  let reads = 0;
  Object.defineProperty(engine._state, "records", { get: () => (reads++, records) });
  const ids = Array.from({ length: 100 }, (_, i) => `s${i}`);
  const h = treeHarness({ projects: [pj("p", [])], active: ids, sessions: Object.fromEntries(ids.map((id) => [id, { directory: "/work/p" }])),
    deps: { isHandoffSuccessor: (sid) => engine.isSuccessor(sid), handoffSuccessors: () => engine.successorsStarting() } });
  await h.boot();
  for (let i = 0; i < 5; i++) await h.settle(); // the gates are read a bounded number at a time
  reads = 0;
  assert.equal(h.tree().length, 100);
  assert.equal(reads, 1);
});

test("tree: successors that can't be read exclude every windowless row, and no window's", async () => {
  let broken = false;
  const h = treeHarness({ projects: [pj("p", [w(1, "D")])], active: ["C"], sessions: { D: {}, C: { directory: "/work/p" } },
    deps: { handoffSuccessors: () => { if (broken) throw new Error("unreadable"); return new Set(); } } });
  await h.boot();
  assert.equal(show(h.tree()), "w1 v:C");
  broken = true;
  assert.equal(show(h.tree()), "w1");
});

test("every window holding a conversation carries its threadId (handoff-thread-1)", () => {
  const st = createSessionStatus({ publish: () => {}, threadResolver: () => (sid) => ({ threadId: `first-of-${sid}` }) });
  const [p] = st.annotateProjects([{ tmuxSession: "p", windows: [{ index: 0, name: "a", opencodeSessionId: "ses_a" }, { index: 1, name: "shell", opencodeSessionId: null }] }]);
  assert.equal(p.windows[0].threadId, "first-of-ses_a");
  assert.equal("threadId" in p.windows[1], false);
});

test("a subagent of a conversation that runs a turn is told, at any depth; a task's own session is not one", async () => {
  const jobs = [{ id: "job_1", childSessionID: "ses_task", parentSessionID: "ses_work", status: "running" }];
  const status = createSessionStatus({ publish: () => {}, windowedSessionIds: () => [], loadJobs: async () => jobs, listActiveSessionIds: async () => [], getSessionParent: async () => ({ status: "error" }), schedule: () => {} });
  status.observe({ kind: "delegate.updated" });
  await new Promise((r) => setImmediate(r));
  const child = (childSessionId, parentSessionId) => status.observe({ kind: "stream", sub: "childSession", payload: { childSessionId, parentSessionId } });
  child("ses_sub", "ses_work");
  child("ses_deeper", "ses_sub");
  child("ses_task", "ses_work");
  assert.equal(status.subagentRunning(["ses_work"]), false);
  assert.equal(status.subagentRunning(["ses_work"], ["ses_task", "ses_work"]), false);
  assert.equal(status.subagentRunning(["ses_work"], ["ses_deeper"]), true);
  status.observe({ kind: "stream", sub: "running", sessionId: "ses_sub", payload: { running: true } });
  assert.equal(status.subagentRunning(["ses_work"]), true);
});
