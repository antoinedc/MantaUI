// Items the box filed for a launch close by facts (#464): the newest run ended
// done, nothing is open or running, and every commit is on the default branch or there was none. The store, the run binder and the engine are
// the real ones; the git cases run real git with the box's own landed check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLandedCheck } from "../agents.mjs";
import { planProblems } from "../work/queryPlan.mjs";
import { P, runWorld, you } from "../work/runItemWorld.mjs";
import { SQL as FINISHED_SQL } from "./finished.mjs";

function world(t, engine = {}) {
  const w = { landed: new Set(), cards: [], posts: [], asks: [] };
  const made = runWorld(t, { engine: {
    landed: async (_project, versions) => versions.every((v) => w.landed.has(v.commitSha)),
    openQuestions: async () => w.cards,
    postToManta: async (...a) => { w.posts.push(a); return true; },
    ask: async (prompt) => { w.asks.push(prompt); return { ok: false, code: "budget" }; },
    ...engine,
  } });
  Object.assign(made, w, { landed: w.landed, cards: w.cards, posts: w.posts, asks: w.asks });
  const h = made.store.trackerHandle();
  h.run("PRAGMA foreign_keys=OFF"); // (the request records are written without their whole request: only their source keys and kinds are read)
  /** What the request tracking records when a tracked task ends (requests/delivery.mjs): one row per fact, keyed by the task. */
  made.record = (jobId, ...kinds) => {
    const payload = typeof kinds.at(-1) === "object" ? kinds.pop() : {};
    for (const kind of kinds) h.run("INSERT INTO evidence(id,request_id,request_revision,source_key,input_hash,kind,recorded_at,data) VALUES (?,'req_x',1,?,'h',?,?,?)", `ev_${kind}_${jobId}`, `${kind}:${jobId}`, kind, made.now, JSON.stringify({ payload }));
  };
  /** A chat's task that named no item, from launch to end. `commit` = the commit it left; `facts` = what the request record holds. */
  made.task = async ({ commit = null, facts = ["work-ended"], status = "done", end = true, over = {} } = {}) => {
    const job = made.job({ title: `Task ${made.seq + 1}`, ...over });
    const { item } = await made.bind(job);
    if (end) {
      made.now += 1000;
      made.end(job, { status, ...(commit ? { baseSha: "0".repeat(40), endHead: commit } : {}) });
      made.record(job.id, ...facts);
    }
    return { job, id: item.id, number: item.number };
  };
  made.pass = async () => { made.now += 1000; await made.engine.tick(); };
  made.state = (id) => made.item(id).state_category;
  return made;
}
const sha = (c) => c.repeat(40);
const closing = (w, id) => w.events(id, "state-set").filter((e) => e.data.state === "done").map((e) => [e.actor.kind, e.data.reason]);

test("a chat's task that ends done with no commit closes its item, and nothing is asked or posted", async (t) => {
  const w = world(t);
  const { id } = await w.task();
  await w.pass();
  assert.equal(w.state(id), "done");
  assert.deepEqual(closing(w, id), [["system", "the task finished; nothing to merge"]]);
  w.now += 72 * 3_600_000;
  await w.pass();
  assert.equal(w.item(id).held, null);
  assert.equal(w.events(id, "chased").length, 0);
  assert.deepEqual([w.posts.length, w.asks.filter((p) => p.includes("Task 1")).length], [0, 0]);
});

test("a task that left a commit stays open until the commit is on the default branch", async (t) => {
  const w = world(t);
  const { id } = await w.task({ commit: sha("a"), facts: ["code-version", "work-ended"] });
  await w.pass();
  assert.equal(w.state(id), "open");
  w.landed.add(sha("a"));
  await w.pass();
  assert.equal(w.state(id), "done");
  assert.deepEqual(closing(w, id), [["system", "the task's work is on the default branch"]]);
});

for (const [name, opts] of [
  ["failed", { status: "failed" }],
  ["was stopped", { status: "stopped" }],
  ["left uncommitted changes", { facts: ["ended-uncommitted", "work-ended"] }],
  ["left a landed commit and uncommitted changes", { commit: sha("a"), facts: ["code-version", "ended-uncommitted", "work-ended"] }],
  ["has no record of what it left", { facts: [] }],
  ["left a commit but has no record of uncommitted files", { commit: sha("a"), facts: [] }],
  ["recorded a commit its row doesn't know", { facts: ["code-version", "work-ended"] }],
]) {
  test(`an item whose task ${name} stays open`, async (t) => {
    const w = world(t);
    w.landed.add(sha("a"));
    const { id } = await w.task(opts);
    await w.pass();
    assert.equal(w.state(id), "open");
  });
}

test("a lost task, an earlier run with no facts, and a git error each keep the item open", async (t) => {
  const w = world(t, { landed: async () => { throw new Error("git is down"); } });
  const lost = await w.task({ end: false });
  await w.binder.sweep([]);
  const before = await w.task({ facts: [] });
  await w.task({ over: { item: undefined, continues: before.job.id } });
  const broken = await w.task({ commit: sha("a") });
  await w.pass();
  assert.deepEqual([lost, before, broken].map((x) => w.state(x.id)), ["open", "open", "open"]);
});

test("an open step, a hold, a live second run or an open question card keeps the item open", async (t) => {
  const w = world(t);
  const step = await w.task();
  await w.engine.label(you(), { item: step.id, add: ["L1"], note: "n" });
  w.store.trackerHandle().run("UPDATE dispatch SET state='ended' WHERE item_id=?", step.id); // the step is still open though nothing is queued for it
  const held = await w.task();
  await w.engine.set(you(), { item: held.id, ask: { reason: "scope", text: "which?" } });
  const live = await w.task({ end: false });
  await w.task({ over: { continues: live.job.id } }); // a later run ended done while the first is still going
  w.record(live.job.id, "work-ended"); // (so only its still running is left to hold the item)
  const card = await w.task();
  w.cards.push({ rootJobId: card.job.id, jobId: card.job.id });
  const named = await w.task();
  w.cards.push({ rootJobId: "", jobId: "", project: P, numbers: [named.number] });
  await w.pass();
  assert.deepEqual([step, held, live, card, named].map((x) => w.state(x.id) === "done"), [false, false, false, false, false]);
  w.cards.length = 0;
  await w.pass();
  assert.deepEqual([w.state(card.id), w.state(named.id)], ["done", "done"]);
});

test("when the question cards can't be read, nothing closes", async (t) => {
  const w = world(t, { openQuestions: async () => { throw new Error("unreadable"); } });
  const { id } = await w.task();
  await w.pass();
  assert.equal(w.state(id), "open");
  assert.match(w.warnings.join("\n"), /question cards.*unreadable/);
});

test("an item the user reopens or comments on stays open; a new run makes it eligible again", async (t) => {
  const w = world(t);
  const reopened = await w.task();
  await w.pass();
  await w.engine.set(you(), { item: reopened.id, state: "open", reason: "not finished" });
  const commented = await w.task();
  await w.engine.comment(you(), { item: commented.id, text: "keep this" });
  await w.pass();
  await w.pass();
  assert.deepEqual([w.state(reopened.id), w.state(commented.id)], ["open", "open"]);
  await w.task({ over: { continues: reopened.job.id } });
  await w.pass();
  assert.equal(w.state(reopened.id), "done");
});

test("a new run on an item the box closed sets it active again, then it closes on the same rule", async (t) => {
  const w = world(t);
  const first = await w.task();
  await w.pass();
  const second = await w.task({ end: false, over: { continues: first.job.id } });
  assert.equal(second.id, first.id);
  assert.equal(w.state(first.id), "active");
  assert.equal(w.events(first.id, "state-set").at(-1).data.state, "active");
  await w.pass();
  assert.equal(w.state(first.id), "active");
  w.end(second.job);
  w.record(second.job.id, "work-ended");
  await w.pass();
  assert.equal(w.state(first.id), "done");
});

test("a landed item a person filed stays open while a new run works on it, then closes", async (t) => {
  const w = world(t);
  const mine = await w.file("My own item");
  w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'code-version','{}',?,?)", mine.id, JSON.stringify({ commitSha: sha("a") }), w.now);
  w.landed.add(sha("a"));
  await w.pass();
  assert.equal(w.state(mine.id), "done");
  const job = w.job();
  await w.bind(job, { named: { item: `#${mine.number}` } });
  await w.pass();
  assert.equal(w.state(mine.id), "active");
  assert.equal(w.events(mine.id, "shipped").length, 1);
  w.end(job);
  await w.pass();
  assert.equal(w.state(mine.id), "done");
});

test("a new run on an item a person closed leaves it closed", async (t) => {
  const w = world(t);
  const first = await w.task({ facts: [] });
  await w.engine.set(you(), { item: first.id, state: "done", reason: "enough" });
  await w.task({ end: false, over: { continues: first.job.id } });
  assert.equal(w.state(first.id), "done");
});

test("a routine's item and an item a person filed never close this way", async (t) => {
  const w = world(t);
  const routine = await w.task({ over: { routine: { routineId: "r1", runId: "run1" } } });
  const mine = await w.file("My own item");
  await w.task({ over: { item: undefined } });
  const onMine = w.job();
  await w.bind(onMine, { named: { item: `#${mine.number}` } });
  w.end(onMine);
  w.record(onMine.id, "work-ended");
  await w.pass();
  assert.deepEqual([w.state(routine.id), w.state(mine.id)], ["open", "open"]);
  assert.deepEqual((await w.engine.finishedPlan()).open.map((o) => [o.number, o.why]).filter(([n]) => n === routine.number), [[routine.number, "routine"]]);
});

test("unfinished work of an item merged into this one keeps it open", async (t) => {
  const w = world(t);
  const kept = await w.task();
  const merged = await w.task({ commit: sha("c"), facts: ["code-version", "work-ended"] });
  await w.engine.set(you(), { item: merged.id, mergeInto: kept.id });
  await w.task({ over: { continues: kept.job.id } });
  await w.pass();
  assert.equal(w.state(kept.id), "open");
  w.landed.add(sha("c"));
  await w.pass();
  assert.equal(w.state(kept.id), "done");
});

test("the plan lists what would close and why the rest stays open, and writes nothing", async (t) => {
  const w = world(t);
  const done = await w.task();
  const failed = await w.task({ status: "failed" });
  const unmerged = await w.task({ commit: sha("a"), facts: ["code-version", "work-ended"] });
  const plan = await w.engine.finishedPlan();
  assert.deepEqual(plan.close.map((c) => [c.number, c.why]), [[done.number, "the task finished; nothing to merge"]]);
  assert.deepEqual(plan.open.map((o) => [o.number, o.why]), [[failed.number, "failed or stopped"], [unmerged.number, "commits not landed"]]);
  assert.equal(w.state(done.id), "open");
});

test("a task that ended needing a decision keeps its item open, until a later run ends normally", async (t) => {
  const w = world(t);
  w.landed.add(sha("a"));
  const plain = await w.task({ facts: [] });
  const committed = await w.task({ commit: sha("a"), facts: ["code-version"] });
  for (const x of [plain, committed]) w.record(x.job.id, "work-ended", { endedBlocked: true });
  await w.pass();
  assert.deepEqual([w.state(plain.id), w.state(committed.id)], ["open", "open"]);
  assert.deepEqual((await w.engine.finishedPlan()).open.map((o) => o.why), ["needs a decision", "needs a decision"]);
  for (const x of [plain, committed]) await w.task({ over: { continues: x.job.id } });
  await w.pass();
  assert.deepEqual([w.state(plain.id), w.state(committed.id)], ["done", "done"]);
});

/** A task the tracker started on `itemId`: no request record; its commit, when it left one, is on its row and in a `code-version` event. */
async function trackerRound(w, first, commit = null) {
  const round = await w.task({ commit, facts: [], over: { continues: first.job.id } });
  const h = w.store.trackerHandle();
  h.run("UPDATE item_run SET kind='tracker' WHERE job_id=?", round.job.id);
  if (commit) h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'code-version','{}',?,?)", first.id, JSON.stringify({ commitSha: commit, jobId: round.job.id }), w.now);
}

test("a tracker task that left no commit, after one that did, doesn't keep a landed item open", async (t) => {
  const w = world(t);
  w.landed.add(sha("a"));
  const landed = await w.task();
  const unlanded = await w.task();
  const chat = await w.task({ commit: sha("c"), facts: ["code-version", "work-ended"] });
  const nothing = await w.task();
  await trackerRound(w, landed, sha("a"));
  await trackerRound(w, unlanded, sha("b"));
  await trackerRound(w, chat, sha("a"));
  for (const x of [landed, unlanded, chat, nothing]) await trackerRound(w, x); // the review step
  await w.pass();
  assert.deepEqual([landed, unlanded, chat, nothing].map((x) => w.state(x.id)), ["done", "open", "open", "open"]);
  assert.deepEqual((await w.engine.finishedPlan()).open.map((o) => o.why), ["commits not landed", "commits not landed", "unknown"]);
});

test("a code version event with no commit closes nothing", async (t) => {
  const w = world(t);
  const mine = await w.file("My own item");
  w.store.trackerHandle().run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'code-version','{}','{}',?)", mine.id, w.now);
  await w.pass();
  assert.equal(w.state(mine.id), "open");
});

// ---- real git: the box's own landed check ----

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-finished-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  const commit = (file) => { writeFileSync(join(dir, file), `${file}\n`); git(dir, "add", "-A"); git(dir, "commit", "-qm", file); return git(dir, "rev-parse", "HEAD"); };
  commit("base");
  const squash = (branch) => { git(dir, "checkout", "-q", "main"); git(dir, "merge", "-q", "--squash", branch); git(dir, "commit", "-qm", `squash ${branch}`); };
  return { dir, commit, squash, git: (...a) => git(dir, ...a) };
}

test("two rounds on one branch merged as one squash close the item; an unmerged second round keeps it open", async (t) => {
  const r = repo(t);
  const w = world(t, { landed: createLandedCheck({ recheckMs: 0 }) });
  r.git("checkout", "-qb", "topic");
  const one = r.commit("one");
  const two = r.commit("two");
  r.git("checkout", "-qb", "other");
  const three = r.commit("three");
  const task = (commit, over = {}) => w.task({ commit, facts: ["code-version", "work-ended"], over: { parentDirectory: r.dir, ...over } });
  const both = await task(one);
  await task(two, { continues: both.job.id });
  const half = await task(two);
  await task(three, { continues: half.job.id });
  await w.pass();
  assert.deepEqual([w.state(both.id), w.state(half.id)], ["open", "open"], "nothing is merged yet");
  r.squash("topic");
  await w.pass();
  assert.deepEqual([w.state(both.id), w.state(half.id)], ["done", "open"]);
});

test("an item a person filed, worked in two tracker rounds merged as one squash, closes too", async (t) => {
  const r = repo(t);
  const w = world(t, { landed: createLandedCheck({ recheckMs: 0 }) });
  r.git("checkout", "-qb", "topic");
  const one = r.commit("one");
  const two = r.commit("two");
  r.squash("topic");
  const mine = await w.file("My own item");
  const h = w.store.trackerHandle();
  for (const commitSha of [one, two]) h.run("INSERT INTO item_event(item_id,kind,actor,data,at) VALUES (?,'code-version','{}',?,?)", mine.id, JSON.stringify({ commitSha, directory: r.dir, branch: "topic" }), w.now);
  await w.pass();
  assert.equal(w.state(mine.id), "done");
});

test("git says whether a version contains an earlier one, and whether a branch only wrote documents", async (t) => {
  const r = repo(t);
  const landed = createLandedCheck({ recheckMs: 0 });
  r.git("checkout", "-qb", "topic");
  const [one, two] = [r.commit("one"), r.commit("two")];
  assert.deepEqual([await landed.holds(r.dir, two, one), await landed.holds(r.dir, one, two)], [true, false]);
  assert.equal(await landed.onlyDocuments(r.dir, two), false);
  r.git("checkout", "-q", "main");
  const branch = (name, ...files) => {
    r.git("checkout", "-q", "main");
    r.git("checkout", "-qb", name);
    mkdirSync(join(r.dir, "docs"), { recursive: true });
    return files.map((f) => r.commit(f)).at(-1);
  };
  const page = branch("mockup", "docs/mockup.html", "docs/review.md");
  const tips = new Map();
  assert.equal(await landed.onlyDocuments(r.dir, page, tips), true);
  for (const [name, ...files] of [["mixed", "docs/guide.md", "shop.js"], ["docs-code", "docs/tool.ts"], ["prompt", "prompt.md"]]) {
    assert.equal(await landed.onlyDocuments(r.dir, branch(name, ...files)), false, name);
  }
  assert.equal(await landed.onlyDocuments(r.dir, "f".repeat(40)), false, "a commit git doesn't have proves nothing");
  rmSync(r.dir, { recursive: true, force: true });
  assert.deepEqual([await landed.holds(r.dir, two, one), await landed.onlyDocuments(r.dir, page, tips)], [true, true], "answers about commits are remembered");
});

test("one pass asks git about at most 20 items it has no answer for; the rest follow in later passes", async (t) => {
  const r = repo(t);
  const landed = createLandedCheck({ recheckMs: 60_000 });
  const w = world(t, { landed });
  r.git("checkout", "-qb", "topic");
  const commits = Array.from({ length: 25 }, (_, n) => r.commit(`c${n}`));
  r.git("checkout", "-q", "main");
  r.git("merge", "-q", "--ff-only", "topic");
  const tasks = [];
  for (const commit of commits) tasks.push(await w.task({ commit, facts: ["code-version", "work-ended"], over: { parentDirectory: r.dir } }));
  const done = () => tasks.filter((x) => w.state(x.id) === "done").length;
  await w.pass();
  assert.equal(done(), 20);
  await w.pass();
  assert.equal(done(), 25);
});

test("every statement of the closing rule starts from an index", (t) => {
  const h = runWorld(t).store.trackerHandle();
  assert.deepEqual(planProblems(h, FINISHED_SQL, { forbid: ["item_run", "item_event", "item", "dispatch", "item_label", "evidence"] }), []);
});

test("a closing pass looks up the labels only Manta handles as often for twelve items as for two", async (t) => {
  const lookUps = async (items) => {
    let closing = false, seen = 0;
    const w = world(t, { openQuestions: async () => { closing = true; return []; } }); // (the closing pass starts by reading the question cards)
    for (let n = 0; n < items; n++) await w.task({ commit: sha("a"), facts: ["code-version", "work-ended"] });
    const prepare = DatabaseSync.prototype.prepare;
    const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
      if (closing && (sql === "SELECT * FROM label" || /FROM duty WHERE .* label_id=\?/.test(sql))) seen += 1;
      return prepare.call(this, sql);
    });
    await w.pass();
    mock.mock.restore();
    return seen;
  };
  const two = await lookUps(2);
  assert.ok(two > 0, "the pass no longer issues the look-ups this test counts");
  assert.equal(await lookUps(12), two);
});

test("a long closing pass lets other work run between items, and a second pass asked meanwhile is the same one", async (t) => {
  const ITEMS = 25;
  let asked = 0, askedWhenOtherRan = null, again = null;
  const w = world(t, {
    openQuestions: async () => {
      setImmediate(() => { askedWhenOtherRan = asked; again = w.engine.tick(); });
      return [];
    },
    landed: async () => { asked += 1; return false; },
  });
  for (let n = 0; n < ITEMS; n++) await w.task({ commit: sha("a"), facts: ["code-version", "work-ended"] });
  w.now += 1000;
  const pass = w.engine.tick();
  await pass;
  assert.ok(askedWhenOtherRan !== null && askedWhenOtherRan < ITEMS, `other work ran after ${askedWhenOtherRan} of ${ITEMS} items`);
  assert.equal(again, pass);
  assert.equal(asked, ITEMS, "every item was still looked at, once");
});
