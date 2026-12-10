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
