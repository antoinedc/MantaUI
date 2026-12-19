// "Last looked" (spec 2026-12-18-work-modes-backend §3.3, acceptance A3.2 and A3.3) against a real request store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { P, Q, statusWorld, T0 } from "./statusWorld.mjs";
import { buildWorkStatusHandlers, WorkError } from "./statusRpc.mjs";
import { seedProjectMarks, SEED_MARKER } from "./projectMark.mjs";
import { dispatch } from "../rpc.mjs";

const channels = (w) => buildWorkStatusHandlers({ reads: w.reads, handle: w.store.trackerHandle(), versions: w.versions, projects: async () => w.projectList, now: () => w.now }, { warn: () => {} });
const markOf = (w, project = P) => w.sql("SELECT last_looked_at FROM project_mark WHERE project_slug=?", project)?.last_looked_at ?? null;

test("A3.2 work:looked stores the time, and an earlier time never lowers it", async (t) => {
  const w = statusWorld(t);
  const h = channels(w);
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 - 5000 }]), { lastLookedAt: T0 - 5000 });
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 - 9000 }]), { lastLookedAt: T0 - 5000 }, "an earlier time is ignored");
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 - 1000 }]), { lastLookedAt: T0 - 1000 });
  assert.equal(markOf(w), T0 - 1000);
  assert.equal(markOf(w, Q), null, "each project has its own mark");
});

test("A3.2 work:looked ignores a time more than 60 s ahead of the box, and accepts one within 60 s", async (t) => {
  const w = statusWorld(t);
  const h = channels(w);
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 + 61_000 }]), { lastLookedAt: null });
  assert.equal(markOf(w), null);
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 + 59_000 }]), { lastLookedAt: T0 + 59_000 });
  assert.deepEqual(await dispatch(h, "work:looked", [{ project: P, at: T0 + 3_600_000 }]), { lastLookedAt: T0 + 59_000 }, "a far-future time doesn't move a mark that exists");
});

test("work:looked moves the project's version (and so the hint) only when the mark moved", async (t) => {
  const w = statusWorld(t);
  const h = channels(w);
  const before = w.versions.of(P);
  await dispatch(h, "work:looked", [{ project: P, at: T0 - 1000 }]);
  const after = w.versions.of(P);
  assert.ok(after > before);
  await dispatch(h, "work:looked", [{ project: P, at: T0 - 2000 }]);
  assert.equal(w.versions.of(P), after, "an ignored time changes nothing");
  assert.equal(w.versions.of(Q), 0);
});

test("work:looked refuses what isn't a project or a time, in sentences", async (t) => {
  const w = statusWorld(t);
  const h = channels(w);
  for (const [input, status] of [[{ project: "", at: T0 }, 400], [{ project: "../x", at: T0 }, 400], [{ project: P, at: "now" }, 400], [{ project: P, at: -1 }, 400], [{ project: P, at: NaN }, 400], [{ project: "nope", at: T0 }, 404], [undefined, 400]]) {
    await assert.rejects(dispatch(h, "work:looked", input === undefined ? [] : [input]), (e) => e instanceof WorkError && e.rpcStatus === status && !/SQL|\//.test(e.message), JSON.stringify(input));
  }
  assert.equal(markOf(w), null);
});

test("the channels are class 1: a store failure is one safe sentence and the detail goes to the log; unwired answers 503", async () => {
  const warnings = [];
  const broken = buildWorkStatusHandlers({ reads: { counts: async () => { throw new Error("SQLITE_CORRUPT at /home/dev/.manta/requests/state.sqlite"); }, home: async () => ({}) }, projects: async () => [] }, { warn: (...a) => warnings.push(a.join(" ")) });
  await assert.rejects(broken["work:counts"]({}), (e) => e.rpcStatus === 503 && e.message === "Couldn't load your projects. Try again" && !/SQLITE|\/home/.test(e.message));
  assert.match(warnings.join("\n"), /SQLITE_CORRUPT/);
  const off = buildWorkStatusHandlers(null);
  for (const name of ["work:counts", "work:home", "work:looked"]) await assert.rejects(off[name]({}), (e) => e.rpcStatus === 503);
});

function topicsFixture(rows) {
  const dir = mkdtempSync(join(tmpdir(), "topics-"));
  const path = join(dir, "state.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE project_thread (key TEXT PRIMARY KEY, project_slug TEXT UNIQUE, live_session_id TEXT, created_by TEXT, last_seen_at INTEGER, run_id TEXT)");
  for (const [slug, seen] of rows) db.prepare("INSERT INTO project_thread(key,project_slug,last_seen_at) VALUES (?,?,?)").run(`ses_${slug}`, slug, seen);
  db.close();
  return { dir, path };
}

test("A3.3 the seed copies last_seen_at from the topics store once, and leaves a project with none at null", async (t) => {
  const w = statusWorld(t);
  const topics = topicsFixture([[P, 1_700_000_000_000], ["other", 1_700_000_500_000]]);
  t.after(() => rmSync(topics.dir, { recursive: true, force: true }));
  const h = w.store.trackerHandle();
  assert.deepEqual(seedProjectMarks({ handle: h, topicsPath: topics.path, now: () => T0 }), { seeded: 2, already: false });
  assert.equal(markOf(w), 1_700_000_000_000);
  assert.equal(markOf(w, "other"), 1_700_000_500_000);
  assert.equal(markOf(w, Q), null);
  assert.ok(h.get("SELECT 1 AS x FROM work_meta WHERE key=?", SEED_MARKER));
  // a second boot: nothing is copied again, whatever the topics store says now and whatever the person has done meanwhile
  h.run("UPDATE project_mark SET last_looked_at=? WHERE project_slug=?", 1_750_000_000_000, P);
  const later = topicsFixture([[P, 1_790_000_000_000], [Q, 1_790_000_000_000]]);
  t.after(() => rmSync(later.dir, { recursive: true, force: true }));
  assert.deepEqual(seedProjectMarks({ handle: h, topicsPath: later.path, now: () => T0 }), { seeded: 0, already: true });
  assert.equal(markOf(w), 1_750_000_000_000);
  assert.equal(markOf(w, Q), null);
});

test("A3.3 the seed never overwrites a mark that exists, and a missing topics store seeds nothing but is not retried", async (t) => {
  const w = statusWorld(t);
  const h = w.store.trackerHandle();
  h.run("INSERT INTO project_mark(project_slug,last_looked_at,updated_at) VALUES (?,?,?)", P, 5, 5);
  const topics = topicsFixture([[P, 1_700_000_000_000]]);
  t.after(() => rmSync(topics.dir, { recursive: true, force: true }));
  seedProjectMarks({ handle: h, topicsPath: topics.path, now: () => T0 });
  assert.equal(markOf(w), 5);
  const none = statusWorld(t);
  assert.deepEqual(seedProjectMarks({ handle: none.store.trackerHandle(), topicsPath: join(tmpdir(), "no-such-topics-store.sqlite"), now: () => T0 }), { seeded: 0, already: false });
  assert.deepEqual(seedProjectMarks({ handle: none.store.trackerHandle(), topicsPath: topics.path, now: () => T0 }), { seeded: 0, already: true });
});

test("A3.3 a topics store that exists but can't be read leaves no marker, so the next boot tries again", async (t) => {
  const w = statusWorld(t);
  const dir = mkdtempSync(join(tmpdir(), "topics-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  (await import("node:fs")).writeFileSync(path, "this is not a database, it is some text that sqlite cannot open at all ".repeat(10));
  assert.throws(() => seedProjectMarks({ handle: w.store.trackerHandle(), topicsPath: path, now: () => T0 }));
  assert.equal(w.sql("SELECT 1 AS x FROM work_meta WHERE key=?", SEED_MARKER), undefined);
});
