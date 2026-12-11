import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { createBackgroundStore, defaultBackgroundStorePath, ITEM_MAX_ROWS, ITEM_RETENTION_MS, CARD_RETENTION_MS, QUEUE_RETENTION_MS } from "./store.mjs";
import { tempStore } from "./fakes.mjs";

const row = (id, over = {}) => ({ id, projectSlug: "p", targetSessionId: "ses_a", origin: "schedule", sourceRef: "job1", text: "hi", ...over });

test("the default file lives under the sandboxed state home, in its own folder", () => {
  assert.equal(defaultBackgroundStorePath(), statePath("background", "state.sqlite"));
});

test("opens lazily: nothing is created until first use; then the file is 0600 in a 0700 folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-bg-"));
  try {
    const path = join(dir, "background", "state.sqlite");
    const s = createBackgroundStore({ path, warn: () => {} });
    assert.equal(existsSync(path), false, "constructing the store touches nothing");
    assert.equal(s.ready(), true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "background")).mode & 0o777, 0o700);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an outcome is recorded once per queue row; the row moves to done / fallback with it", () => {
  const t = tempStore();
  try {
    const s = t.store;
    assert.equal(s.enqueue(row("q1")), true);
    assert.equal(s.recordItem({ queueId: "q1", action: "quiet", summary: "nothing" }), true);
    assert.equal(s.recordItem({ queueId: "q1", action: "tell", summary: "x" }), false, "a second outcome is refused");
    assert.equal(s.getQueue("q1").state, "done");
    assert.equal(s.countItems(), 1);
    assert.equal(s.readItemsForBox()[0].action, "quiet");
    s.enqueue(row("q2"));
    s.recordItem({ queueId: "q2", action: "fallback", reason: "model error" });
    assert.equal(s.getQueue("q2").state, "fallback");
    assert.throws(() => s.recordItem({ queueId: "q2", action: "bogus" }), /unknown background action/);
  } finally {
    t.cleanup();
  }
});

test("a revision per session moves with every outcome and card write", () => {
  const t = tempStore();
  try {
    const s = t.store;
    assert.equal(s.revisionOf(["ses_a"]), 0);
    s.enqueue(row("q1"));
    s.recordItem({ queueId: "q1", action: "quiet" });
    assert.equal(s.revisionOf(["ses_a"]), 1);
    s.saveCard({ id: "lc_job1", scheduleJobId: "job1", targetSessionId: "ses_a", watched: "w", status: "s", checkedAt: 1, history: [] });
    assert.equal(s.revisionOf(["ses_a"]), 2);
  } finally {
    t.cleanup();
  }
});

test("retention: items 30 days or 5,000 rows, ended cards 30 days, finished queue rows 7 days", () => {
  const t = tempStore();
  try {
    const s = t.store;
    const start = t.clock.now();
    s.enqueue(row("old"));
    s.recordItem({ queueId: "old", action: "quiet" });
    s.saveCard({ id: "lc_dead", scheduleJobId: "dead", targetSessionId: "ses_a", watched: "w", status: "s", checkedAt: start, history: [], endedAt: start });
    s.saveCard({ id: "lc_live", scheduleJobId: "live", targetSessionId: "ses_a", watched: "w", status: "s", checkedAt: start, history: [] });
    t.clock.advance(ITEM_RETENTION_MS + 1000);
    s.enqueue(row("new"));
    s.recordItem({ queueId: "new", action: "quiet" });
    s.prune();
    assert.deepEqual(s.readItemsForBox().map((i) => i.queue_id), ["new"], "the old item went, the new one stayed");
    assert.equal(s.getCard("lc_dead"), null, "an ended card older than 30 days went");
    assert.ok(s.getCard("lc_live"), "an active card is never pruned");
    assert.equal(s.getQueue("old"), null, "a finished queue row older than 7 days went");
    assert.ok(s.getQueue("new"));
    assert.ok(QUEUE_RETENTION_MS < ITEM_RETENTION_MS && CARD_RETENTION_MS === ITEM_RETENTION_MS);
  } finally {
    t.cleanup();
  }
});

test("retention: items beyond the row cap are dropped, newest kept (the cap is 5,000)", () => {
  assert.equal(ITEM_MAX_ROWS, 5000);
  const t = tempStore({ store: { itemMaxRows: 20 } });
  try {
    const s = t.store;
    for (let i = 0; i < 25; i++) {
      s.enqueue(row(`q${i}`));
      s.recordItem({ queueId: `q${i}`, action: "quiet" });
      t.clock.advance(1);
    }
    s.prune();
    assert.equal(s.countItems(), 20);
    assert.equal(s.readItemsForBox({ limit: 1 })[0].queue_id, "q24");
  } finally {
    t.cleanup();
  }
});

test("a corrupt file switches routing off, logs once, and nothing throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-bg-"));
  try {
    mkdirSync(join(dir, "background"), { recursive: true });
    const path = join(dir, "background", "state.sqlite");
    writeFileSync(path, "this is not a sqlite database at all, just text ".repeat(50));
    const warnings = [];
    const s = createBackgroundStore({ path, warn: (...a) => warnings.push(a.join(" ")) });
    assert.equal(s.isOff(), true);
    assert.equal(s.enqueue(row("q1")), false);
    assert.equal(s.countOpen("p"), 0);
    assert.equal(s.recordItem({ queueId: "q1", action: "quiet" }), false);
    assert.equal(s.ready(), false);
    assert.equal(warnings.length, 1, "logged once");
    assert.match(warnings[0], /routing is OFF/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file written by a newer layout switches routing off and is left untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-bg-"));
  try {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(join(dir, "background"), { recursive: true });
    const path = join(dir, "background", "state.sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE future_thing (x)");
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    const warnings = [];
    const s = createBackgroundStore({ path, warn: (...a) => warnings.push(a.join(" ")) });
    assert.equal(s.isOff(), true);
    assert.match(warnings[0], /newer version/);
    s.close();
    const again = new DatabaseSync(path);
    assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 99, "the newer file was not downgraded");
    assert.equal(again.prepare("SELECT name FROM sqlite_master WHERE name = 'triage_queue'").get(), undefined, "and no table was added to it");
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no sqlite on the runtime: off, never a throw", () => {
  const s = createBackgroundStore({ path: "/nonexistent/x.sqlite", sqliteModule: null, warn: () => {} });
  assert.equal(s.isOff(), true);
  assert.equal(s.enqueue(row("q")), false);
});

test("a write that fails for a reason that may pass pauses routing without switching it off; retry() brings it back", async () => {
  const { flakySqlite } = await import("./fakes.mjs");
  const flaky = flakySqlite();
  const warnings = [];
  const t = tempStore({ store: { sqliteModule: flaky.module, warn: (...a) => warnings.push(a.join(" ")) } });
  try {
    const s = t.store;
    assert.equal(s.enqueue(row("q1")), true);
    flaky.failWrites = true;
    assert.equal(s.enqueue(row("q2")), false);
    assert.equal(s.isDegraded(), true);
    assert.equal(s.isOff(), false, "not off for good");
    assert.equal(s.ready(), false, "but paused: every delivery goes the old way");
    assert.equal(s.retry(), false, "still failing");
    assert.equal(s.isDegraded(), true);
    flaky.failWrites = false;
    assert.equal(s.retry(), true);
    assert.equal(s.isDegraded(), false);
    assert.equal(s.getQueue("q1").id, "q1", "what was written before is there");
    assert.equal(s.enqueue(row("q2")), true);
    assert.equal(s.getQueue("q2").id, "q2");
    assert.equal(warnings.filter((w) => /routing is OFF/.test(w)).length, 0);
    assert.equal(s.retry(), true, "retrying a store that is fine changes nothing");
  } finally {
    t.cleanup();
  }
});

test("a store that is off for good stays off: retry() does not reopen a corrupt file", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-bg-"));
  try {
    mkdirSync(join(dir, "background"), { recursive: true });
    const path = join(dir, "background", "state.sqlite");
    writeFileSync(path, "this is not a sqlite database at all, just text ".repeat(50));
    const s = createBackgroundStore({ path, warn: () => {} });
    assert.equal(s.isOff(), true);
    assert.equal(s.retry(), false);
    assert.equal(s.isOff(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recentOutcomes: same origin + reference (or origin + chat when there is none), newest first, within the window, never a hand-back, never the item itself", () => {
  const t = tempStore();
  try {
    const { store: s, clock } = t;
    const put = (id, over, action, summary) => {
      s.enqueue(row(id, over));
      clock.advance(1000);
      s.recordItem({ queueId: id, action, summary });
    };
    put("a", { sourceRef: "j1" }, "tell", "one");
    put("b", { sourceRef: "j2" }, "tell", "other job");
    put("c", { sourceRef: "j1" }, "fallback", null);
    put("d", { sourceRef: "j1" }, "quiet", "two");
    put("e", { sourceRef: null, origin: "webhook" }, "quiet", "no ref, chat ses_a");
    put("f", { sourceRef: null, origin: "webhook", targetSessionId: "ses_b" }, "quiet", "no ref, chat ses_b");
    const q = { origin: "schedule", sourceRef: "j1", sinceMs: 60_000, limit: 3 };
    assert.deepEqual(s.recentOutcomes(q).map((o) => o.summary), ["two", "one"]);
    assert.deepEqual(s.recentOutcomes({ ...q, excludeQueueId: "d" }).map((o) => o.summary), ["one"]);
    assert.deepEqual(s.recentOutcomes({ origin: "webhook", sourceRef: null, targetSessionId: "ses_a", sinceMs: 60_000 }).map((o) => o.summary), ["no ref, chat ses_a"]);
    clock.advance(120_000);
    assert.deepEqual(s.recentOutcomes(q), [], "outside the window");
  } finally {
    t.cleanup();
  }
});

test("queryItems filters by project, origin, age and a piece of the summary, newest first, at most 100", () => {
  const t = tempStore();
  try {
    const { store: s, clock } = t;
    const put = (id, over, action, summary) => {
      s.enqueue(row(id, over));
      clock.advance(1000);
      s.recordItem({ queueId: id, action, summary });
    };
    put("a", { projectSlug: "p1" }, "quiet", "Rent unchanged");
    put("b", { projectSlug: "p2", origin: "webhook" }, "tell", "Build failed");
    put("c", { projectSlug: "p1", origin: "webhook" }, "quiet", "RENT went up");
    assert.deepEqual(s.queryItems({}).map((r) => r.queue_id), ["c", "b", "a"]);
    assert.deepEqual(s.queryItems({ project: "p1" }).map((r) => r.queue_id), ["c", "a"]);
    assert.deepEqual(s.queryItems({ origin: "webhook" }).map((r) => r.queue_id), ["c", "b"]);
    assert.deepEqual(s.queryItems({ query: "rent" }).map((r) => r.queue_id), ["c", "a"]);
    assert.deepEqual(s.queryItems({ sinceMs: 500 }).map((r) => r.queue_id), ["c"]);
    assert.equal(s.queryItems({ limit: 1 }).length, 1);
  } finally {
    t.cleanup();
  }
});
