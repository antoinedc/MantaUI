import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { KINDS, RETENTION_MS, ArtifactError, createArtifactBook } from "./artifactBook.mjs";

const T0 = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;

function clock() { const c = { t: T0, now: () => c.t, tick(ms = 1) { c.t += ms; return c.t; } }; return c; }

// ---- A2.4: a newer version supersedes the older, and Ready counts only the newest ----------------------------------------------------------
test("A2.4 a new version with the same version key supersedes the older one; Ready counts only the newest", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const a = fx.book.record(input({ versionKey: "page:mock", sourceKey: "page:s:m1:c1", forUser: true, createdAt: c.t }));
    assert.equal(fx.book.ready().counts.total, 1);
    c.tick(5000);
    const b = fx.book.record(input({ versionKey: "page:mock", sourceKey: "page:s:m2:c2", forUser: true, createdAt: c.t }));
    const ready = fx.book.ready();
    assert.deepEqual(ready.rows.map((r) => r.id), [b.row.id]);
    assert.equal(ready.counts.total, 1);
    // an older row arriving later (a backfill order) is the superseded one, not the newest
    const old = fx.book.record(input({ versionKey: "page:mock", sourceKey: "page:s:m0:c0", createdAt: c.t - 60_000 }));
    assert.deepEqual(fx.book.ready().rows.map((r) => r.id), [b.row.id]);
    const all = fx.book.all({ includeOlder: true });
    assert.equal(all.rows.length, 3);
    assert.equal(fx.book.all({}).rows.length, 1, "superseded rows are hidden from the default list");
    assert.ok(a.created && old.created);
  } finally { fx.close(); }
});

test("A2.1 recording is idempotent on the source key", () => {
  const fx = openFixture();
  try {
    const first = fx.book.record(input({ sourceKey: "file:s:m:c" }));
    const again = fx.book.record(input({ sourceKey: "file:s:m:c", title: "changed" }));
    assert.equal(first.created, true);
    assert.equal(again.created, false);
    assert.equal(again.row.id, first.row.id);
    assert.equal(fx.book.all({}).rows.length, 1);
  } finally { fx.close(); }
});

// ---- S3: what the pings read from the book ------------------------------------------------------------------------------------------------
test("S3 the book tells the pings of each newly recorded artifact once, with its request, session and whether it is for the person and not yet seen", () => {
  const told = [];
  const fx = openFixture({ onRecorded: (r) => told.push(r) });
  try {
    const rec = fx.book.record(input({ sourceKey: "file:s:m:c", requestId: "req_1", sessionId: "ses_1", forUser: true }));
    fx.book.record(input({ sourceKey: "file:s:m:c", requestId: "req_1", forUser: true })); // (a retried write)
    fx.book.record(input({ sourceKey: "file:s:m:d", forUser: false, seen: true }));
    assert.equal(told.length, 2, "the repeat is not told again");
    assert.deepEqual([told[0].row.id, told[0].requestId, told[0].sessionId, told[0].forUser, told[0].seen], [rec.row.id, "req_1", "ses_1", true, false]);
    assert.deepEqual([told[1].forUser, told[1].seen], [false, true]);
  } finally { fx.close(); }
});

test("S3 a failing record hook never fails the record", () => {
  const fx = openFixture({ onRecorded: () => { throw new Error("hook down"); } });
  try {
    assert.equal(fx.book.record(input({ sourceKey: "file:s:m:c", forUser: true })).created, true);
  } finally { fx.close(); }
});

test("S3 isReady: true only for an unopened, undismissed, current artifact made for the person", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const mine = fx.book.record(input({ sourceKey: "file:s:m:1", versionKey: "v1", forUser: true, createdAt: c.t })).row.id;
    const notMine = fx.book.record(input({ sourceKey: "file:s:m:2", versionKey: "v2", forUser: false, createdAt: c.t })).row.id;
    assert.equal(fx.book.isReady(mine), true);
    assert.equal(fx.book.isReady(notMine), false);
    assert.equal(fx.book.isReady("art_missing"), false);
    fx.book.seen(mine);
    assert.equal(fx.book.isReady(mine), false, "opened");
    const dismissed = fx.book.record(input({ sourceKey: "file:s:m:3", versionKey: "v3", forUser: true, createdAt: c.t })).row.id;
    fx.book.dismiss(dismissed);
    assert.equal(fx.book.isReady(dismissed), false, "dismissed");
    const old = fx.book.record(input({ sourceKey: "file:s:m:4", versionKey: "v4", forUser: true, createdAt: c.t })).row.id;
    c.tick(1000);
    fx.book.record(input({ sourceKey: "file:s:m:5", versionKey: "v4", forUser: true, createdAt: c.t }));
    assert.equal(fx.book.isReady(old), false, "replaced by a newer version");
  } finally { fx.close(); }
});

// ---- A2.5: seen and dismiss are idempotent, leave Ready, and the counts match a brute-force count -----------------------------------------
test("A2.5 seen and dismiss are idempotent and drop the row from Ready", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const [a, b, d] = [1, 2, 3].map((i) => fx.book.record(input({ forUser: true, createdAt: c.t + i })).row);
    assert.equal(fx.book.ready().counts.total, 3);
    const s1 = fx.book.seen(a.id);
    c.tick(10_000);
    const s2 = fx.book.seen(a.id);
    assert.equal(s2.row.seenAt, s1.row.seenAt, "a second seen keeps the first time");
    const x1 = fx.book.dismiss(b.id);
    c.tick(10_000);
    const x2 = fx.book.dismiss(b.id);
    assert.equal(x2.row.dismissedAt, x1.row.dismissedAt);
    const ready = fx.book.ready();
    assert.deepEqual(ready.rows.map((r) => r.id), [d.id]);
    assert.equal(ready.counts.total, 1);
    assert.equal(s2.row.ready, false);
    assert.equal(fx.book.all({}).rows.length, 3, "seen and dismissed rows stay in the lists");
    assert.throws(() => fx.book.seen("art_00000000-0000-0000-0000-000000000000"), { code: "not_found", rpcStatus: 404 });
    assert.throws(() => fx.book.dismiss("nope"), { code: "invalid_input" });
  } finally { fx.close(); }
});

test("A2.5 Ready counts per project and for the box match a brute-force count on 5,000 rows", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const projects = ["envie", "ronda", "mantaui", "capo"];
    let seed = 7; // mulberry32: deterministic
    const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const rows = [];
    fx.handle.tx(() => {
      for (let i = 0; i < 5000; i++) {
        const r = { id: `art_${randomUUID()}`, project: projects[Math.floor(rnd() * 4)], kind: KINDS[Math.floor(rnd() * 4)], forUser: rnd() < 0.5,
          seen: rnd() < 0.4, dismissed: rnd() < 0.1, superseded: rnd() < 0.1, at: T0 - Math.floor(rnd() * 30 * DAY) };
        rows.push(r);
        fx.handle.run("INSERT INTO artifact (id,source_key,version_key,project_slug,kind,source,title,payload,for_user,created_at,seen_at,dismissed_at,superseded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          r.id, `k${i}`, `v${i}`, r.project, r.kind, "send_file", `t${i}`, "{}", r.forUser ? 1 : 0, r.at, r.seen ? r.at : null, r.dismissed ? r.at : null, r.superseded ? "art_x" : null);
      }
    });
    const isReady = (r) => r.forUser && !r.seen && !r.dismissed && !r.superseded;
    const want = {}; let total = 0;
    for (const r of rows) if (isReady(r)) { want[r.project] = (want[r.project] ?? 0) + 1; total++; }
    const box = fx.book.ready();
    assert.deepEqual(box.counts.byProject, want);
    assert.equal(box.counts.total, total);
    assert.equal(box.rows.length, 50, "the box list is capped at 50");
    for (const p of projects) {
      const one = fx.book.ready({ project: p });
      assert.equal(one.rows.length, Math.min(20, want[p]));
      assert.ok(one.rows.every((r) => r.project === p && r.ready));
      assert.equal(one.counts.byProject[p], want[p]);
    }
    const newest = (a, b) => b.at - a.at || (a.id < b.id ? 1 : -1);
    const perProject = projects.flatMap((p) => rows.filter((r) => r.project === p && isReady(r)).sort(newest).slice(0, 20));
    assert.deepEqual(box.rows.map((r) => r.id), perProject.sort(newest).slice(0, 50).map((r) => r.id), "newest first, at most 20 per project");
  } finally { fx.close(); }
});

// ---- A2.6: paging and filters ---------------------------------------------------------------------------------------------------------------
test("A2.5 the box's Ready list reads past a project that holds the newest rows, and keeps the 20-per-project and 50-for-the-box caps", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    // one project holds the 200 newest Ready rows; two others have older ones: the first 50 keys the box list reads are all the busy project's
    const rows = [];
    const add = (project, count, newest) => { for (let i = 0; i < count; i++) rows.push({ id: `art_${randomUUID()}`, project, at: newest - i * 1000 }); };
    add("busy", 200, T0);
    add("quiet-a", 30, T0 - 1_000_000);
    add("quiet-b", 30, T0 - 2_000_000);
    fx.handle.tx(() => rows.forEach((r, i) => fx.handle.run("INSERT INTO artifact (id,source_key,version_key,project_slug,kind,source,title,payload,for_user,created_at) VALUES (?,?,?,?,?,?,?,?,1,?)",
      r.id, `k${i}`, `v${i}`, r.project, "file", "send_file", `t${i}`, "{}", r.at)));
    const newest = (a, b) => b.at - a.at || (a.id < b.id ? 1 : -1);
    const want = ["busy", "quiet-a", "quiet-b"].flatMap((p) => rows.filter((r) => r.project === p).sort(newest).slice(0, 20)).sort(newest).slice(0, 50);
    const box = fx.book.ready();
    assert.deepEqual(box.rows.map((r) => r.id), want.map((r) => r.id), "newest first, at most 20 per project, at most 50 for the box");
    const by = (p) => box.rows.filter((r) => r.project === p).length;
    assert.deepEqual([by("busy"), by("quiet-a"), by("quiet-b")], [20, 20, 10], "the quiet projects' rows are in the list, though the 50 newest rows are all the busy project's");
    assert.equal(box.counts.total, 260);
  } finally { fx.close(); }
});

test("A2.6 paging has no duplicate and no gap when rows are inserted between page reads", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const originals = [];
    for (let i = 0; i < 120; i++) originals.push(fx.book.record(input({ createdAt: T0 - Math.floor(i / 3) * 1000 })).row.id); // groups of 3 share a time
    const seen = []; let cursor = null; let pages = 0;
    do {
      const page = fx.book.all({ limit: 25, ...(cursor ? { before: cursor } : {}) });
      seen.push(...page.rows.map((r) => r.id));
      cursor = page.nextCursor; pages++;
      // between page reads: newer rows arrive, and a row that ties with the cursor's time
      fx.book.record(input({ createdAt: T0 + pages * 1000 }));
      fx.book.record(input({ createdAt: T0 - Math.floor((pages * 25) / 3) * 1000 }));
    } while (cursor);
    assert.ok(pages >= 5, `read ${pages} pages`);
    assert.equal(new Set(seen).size, seen.length, "no duplicate");
    const originalSet = new Set(originals);
    const fromOriginals = seen.filter((id) => originalSet.has(id));
    assert.equal(fromOriginals.length, 120, "no gap: every row that existed at the first read arrived");
    const sorted = [...fx.handle.all("SELECT id FROM artifact WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC", JSON.stringify(fromOriginals))].map((r) => r.id);
    assert.deepEqual(fromOriginals, sorted, "newest first, ties broken by id");
  } finally { fx.close(); }
});

test("A2.6 filters combine any-of within a group and and-across groups; chip counts follow", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const plan = [["envie", "file", 3], ["envie", "link", 2], ["envie", "text", 1], ["ronda", "file", 4], ["ronda", "report", 2], ["capo", "link", 5], ["capo", "file", 1]];
    let i = 0;
    for (const [project, kind, n] of plan) for (let k = 0; k < n; k++) fx.book.record(input({ project, kind, createdAt: T0 - (i++) * 1000 }));
    fx.book.record(input({ project: "envie", kind: "file", createdAt: T0 - RETENTION_MS - DAY })); // outside the window: neither listed nor counted
    const titleSet = (r) => r.rows.map((x) => `${x.project}/${x.kind}`).sort();
    const both = fx.book.all({ projects: ["envie", "ronda"], kinds: ["file", "link"] });
    assert.deepEqual(titleSet(both), [...Array(3).fill("envie/file"), ...Array(2).fill("envie/link"), ...Array(4).fill("ronda/file")].sort());
    assert.deepEqual(both.counts.byProject, { capo: 6, envie: 5, ronda: 4 }, "per project, for the current kind filter (all projects shown)");
    assert.deepEqual(both.counts.byKind, { text: 1, link: 2, file: 7, report: 2, page: 0 }, "per kind, for the current project filter");
    const kindsOnly = fx.book.all({ kinds: ["report"] });
    assert.deepEqual(titleSet(kindsOnly), ["ronda/report", "ronda/report"]);
    assert.deepEqual(kindsOnly.counts.byProject, { capo: 0, envie: 0, ronda: 2 });
    assert.deepEqual(kindsOnly.counts.byKind, { text: 1, link: 7, file: 8, report: 2, page: 0 }, "no project filter: every project counts");
    const none = fx.book.all({ projects: ["envie"], kinds: ["report"] });
    assert.deepEqual(none.rows, []);
    assert.equal(fx.book.all({ limit: 100 }).rows.length, 18, "the old row is outside the window");
  } finally { fx.close(); }
});

test("filters and cursors are validated with safe sentences", () => {
  const fx = openFixture();
  try {
    for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { kinds: ["nope"] }, { projects: ["Bad Slug"] }, { projects: "envie" }, { before: "abc" }]) {
      assert.throws(() => fx.book.all(bad), (e) => e instanceof ArtifactError && e.rpcStatus === 400, JSON.stringify(bad));
    }
    assert.throws(() => fx.book.ready({ project: "../x" }), { code: "invalid_input" });
  } finally { fx.close(); }
});

// ---- cache and hints ----------------------------------------------------------------------------------------------------------------------
test("a repeated read is answered from memory until a write changes the store", () => {
  let calls = 0;
  const fx = openFixture({ wrapHandle: (h) => ({ ...h, all: (...a) => { calls++; return h.all(...a); }, get: (...a) => { calls++; return h.get(...a); } }) });
  try {
    fx.book.record(input({ forUser: true }));
    calls = 0;
    const first = fx.book.all({}); const firstReady = fx.book.ready();
    assert.ok(calls > 0);
    calls = 0;
    assert.deepEqual(fx.book.all({}), first);
    assert.deepEqual(fx.book.ready(), firstReady);
    assert.equal(calls, 0, "no statement ran for the second read");
    fx.book.record(input({ forUser: true }));
    assert.equal(fx.book.ready().counts.total, 2, "a write invalidates");
  } finally { fx.close(); }
});

test("100 writes to one project inside a second publish at most 2 artifacts.changed hints", () => {
  const c = clock(); const sent = []; const timers = [];
  const fx = openFixture({ now: c.now, publish: (e) => sent.push(e), setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; } });
  try {
    for (let i = 0; i < 100; i++) { fx.book.record(input({ createdAt: c.t })); c.tick(5); }
    while (timers.length) timers.shift().fn();
    assert.ok(sent.length >= 1 && sent.length <= 2, `sent ${sent.length}`);
    assert.deepEqual(sent[0], { kind: "artifacts.changed", payload: { project: "envie" } });
    fx.book.record(input({ project: "ronda" }));
    assert.equal(sent.at(-1).payload.project, "ronda", "another project has its own window");
    const before = sent.length;
    fx.book.seen(fx.book.all({}).rows[0].id); fx.book.seen(fx.book.all({}).rows[0].id);
    while (timers.length) timers.shift().fn();
    assert.ok(sent.length - before <= 2);
  } finally { fx.close(); }
});

test("seen and dismiss publish a hint only when they changed something", () => {
  const c = clock(); const sent = []; const timers = [];
  const fx = openFixture({ now: c.now, publish: (e) => sent.push(e), setTimer: (fn) => { timers.push(fn); return { unref() {} }; } });
  try {
    const { row } = fx.book.record(input({ forUser: true }));
    c.tick(5000); sent.length = 0;
    fx.book.seen(row.id);
    assert.equal(sent.length, 1);
    c.tick(5000);
    fx.book.seen(row.id);
    assert.equal(sent.length, 1, "a repeated seen is silent");
  } finally { fx.close(); }
});

// ---- get ----------------------------------------------------------------------------------------------------------------------------------
test("get returns the row, a text body and availability; markSeen marks it", async () => {
  const c = clock(); let dir;
  const fx = openFixture({ now: c.now, bodyPath: (id) => join(dir, `${id}.md`) });
  dir = fx.dir;
  try {
    const t = fx.book.record(input({ kind: "text", forUser: true, title: "Email draft", payload: { bodyFile: true } })).row;
    writeFileSync(join(dir, `${t.id}.md`), "Hello there");
    const got = await fx.book.get({ id: t.id });
    assert.equal(got.body, "Hello there");
    assert.equal(got.availability, "available");
    assert.equal(got.row.seenAt, undefined);
    assert.equal(got.context, null, "no context engine is wired in this fixture");
    const marked = await fx.book.get({ id: t.id, markSeen: true });
    assert.ok(marked.row.seenAt != null && marked.row.ready === false);
    const missing = fx.book.record(input({ kind: "report", title: "R" })).row;
    assert.equal((await fx.book.get({ id: missing.id })).availability, "missing");
    const link = fx.book.record(input({ kind: "link", payload: { url: "https://x.test/p" }, expiresAt: c.t - 1 })).row;
    const l = await fx.book.get({ id: link.id });
    assert.equal(l.availability, "expired");
    assert.equal(l.row.url, "https://x.test/p");
    assert.equal(l.row.action, "open");
    const file = fx.book.record(input({ kind: "file", payload: { path: join(dir, "nope.bin"), name: "nope.bin" }, sessionId: "ses_1" })).row;
    const f = await fx.book.get({ id: file.id });
    assert.equal(f.availability, "missing");
    // the download route's path comes from the box's own record: the client never builds it
    assert.deepEqual(f.file, { sessionId: "ses_1", name: "nope.bin", mime: null, path: join(dir, "nope.bin") });
    await assert.rejects(fx.book.get({ id: "art_00000000-0000-0000-0000-000000000000" }), { code: "not_found" });
  } finally { fx.close(); }
});

test("get with markSeen marks the row seen only after the report is found: a report whose body is missing, and an expired link, stay Ready", async () => {
  const c = clock(); let dir;
  const fx = openFixture({ now: c.now, bodyPath: (id) => join(dir, `${id}.md`) });
  dir = fx.dir;
  try {
    const gone = fx.book.record(input({ kind: "report", forUser: true, title: "Findings", payload: { bodyFile: true } })).row; // no body file written
    const g = await fx.book.get({ id: gone.id, markSeen: true });
    assert.equal(g.availability, "missing");
    assert.equal(g.row.seenAt, undefined, "nothing was shown, so nothing is seen");
    assert.equal(g.row.ready, true);
    assert.equal(fx.book.ready().rows.some((r) => r.id === gone.id), true, "still in Ready for you");
    const expired = fx.book.record(input({ kind: "link", forUser: true, payload: { url: "https://x.test/p" }, expiresAt: c.t - 1 })).row;
    assert.equal((await fx.book.get({ id: expired.id, markSeen: true })).row.seenAt, undefined);
    // once the body is there the same call marks it
    writeFileSync(join(dir, `${gone.id}.md`), "Findings");
    const found = await fx.book.get({ id: gone.id, markSeen: true });
    assert.equal(found.availability, "available");
    assert.ok(found.row.seenAt != null && found.row.ready === false);
  } finally { fx.close(); }
});

test("the row names its item number and the action its kind implies", () => {
  const fx = openFixture();
  try {
    const itemId = fx.addItem({ number: 42 });
    const rows = KINDS.map((kind) => fx.book.record(input({ kind, itemId })).row);
    assert.deepEqual(rows.map((r) => r.action), ["copy", "open", "download", "read", "open"]);
    assert.ok(rows.every((r) => r.number === 42 && r.itemId === itemId));
  } finally { fx.close(); }
});

// ---- retention ----------------------------------------------------------------------------------------------------------------------------
test("retention removes rows older than 90 days with their bodies, unless they are still Ready", async () => {
  const c = clock(); const removed = [];
  const fx = openFixture({ now: c.now, removeBody: (id) => { removed.push(id); } });
  try {
    const old = fx.book.record(input({ createdAt: T0 - RETENTION_MS - DAY, forUser: false })).row;
    const oldReady = fx.book.record(input({ createdAt: T0 - RETENTION_MS - DAY, forUser: true })).row;
    const fresh = fx.book.record(input({ createdAt: T0 - DAY })).row;
    const n = await fx.book.prune();
    assert.equal(n, 1);
    assert.equal(fx.handle.get("SELECT 1 AS x FROM artifact WHERE id=?", old.id), undefined);
    assert.ok(fx.handle.get("SELECT 1 AS x FROM artifact WHERE id=?", oldReady.id));
    assert.ok(fx.handle.get("SELECT 1 AS x FROM artifact WHERE id=?", fresh.id));
    assert.deepEqual(removed, [old.id], "its body file goes with it");
  } finally { fx.close(); }
});

// ---- S4: a row says where it was made, so a conversation can show it under its own reply ------------------------------------------------------
test("S4 a row carries the run that made it and the session it was made in, and neither when the record has none", () => {
  const fx = openFixture();
  try {
    const made = fx.book.record(input({ jobId: "job_0a1b2c3d-0000-4000-8000-000000000001", sessionId: "ses_task" })).row;
    const bare = fx.book.record(input()).row;
    const rows = new Map(fx.book.all({ projects: ["envie"] }).rows.map((r) => [r.id, r]));
    assert.equal(rows.get(made.id).jobId, "job_0a1b2c3d-0000-4000-8000-000000000001");
    assert.equal(rows.get(made.id).sessionId, "ses_task");
    assert.equal("jobId" in rows.get(bare.id), false);
    assert.equal("sessionId" in rows.get(bare.id), false);
  } finally { fx.close(); }
});

// ---- the routine report page: a routine's report row names its run and routine, so Read can open that run's page ---------------------------------
test("a routine report row carries the run and routine it came from; any other row carries neither", () => {
  const fx = openFixture();
  try {
    const made = fx.book.record(input({ kind: "report", source: "routine", payload: { bodyFile: "x.md", routineId: "3f0260e5", runId: "a1b2c3d4e5" } })).row;
    const other = fx.book.record(input({ kind: "report", source: "deliver", payload: { runId: "not-a-routine-run" } })).row;
    const bare = fx.book.record(input({ kind: "report", source: "routine" })).row;
    const rows = new Map(fx.book.all({ projects: ["envie"] }).rows.map((r) => [r.id, r]));
    assert.deepEqual([rows.get(made.id).runId, rows.get(made.id).routineId], ["a1b2c3d4e5", "3f0260e5"]);
    assert.equal("runId" in rows.get(other.id), false);
    assert.equal("routineId" in rows.get(other.id), false);
    assert.equal("runId" in rows.get(bare.id), false, "an older routine row with no run in its record has none");
  } finally { fx.close(); }
});

test("seenBySourceKey sets the artifact recorded under that key seen, once; a key with none changes nothing", () => {
  const told = [];
  const fx = openFixture({ onSeen: (e) => told.push(e.id) });
  try {
    const made = fx.book.record(input({ sourceKey: "routine-run:r1:1", forUser: true })).row;
    assert.equal(fx.book.seenBySourceKey("routine-run:r1:2"), false);
    assert.equal(fx.book.ready({ project: "envie" }).counts.total, 1);
    assert.equal(fx.book.seenBySourceKey("routine-run:r1:1"), true);
    assert.equal(fx.book.ready({ project: "envie" }).counts.total, 0);
    assert.equal(fx.book.seenBySourceKey("routine-run:r1:1"), true);
    assert.deepEqual(told, [made.id], "the producer is told once");
  } finally { fx.close(); }
});

// ---- pages (HTML artifacts, step 1) --------------------------------------------------------------------------------------------------------------------
const pagePayload = (n, feedback = []) => ({ pageId: `${n}`.repeat(64), feedback });
const pageInput = (n, over = {}) => input({ kind: "page", source: "deliver", versionKey: "deliver:envie:page:mock", sourceKey: `deliver:s:m${n}:c${n}`, title: "Mock", payload: pagePayload(n), createdAt: T0 + n * 1000, ...over });

test("a page is a kind of its own: `page` is a Pages chip with its own count, and its action is Open", () => {
  const fx = openFixture({ now: () => T0 + 10_000 });
  try {
    assert.ok(KINDS.includes("page"));
    const row = fx.book.record(pageInput(1)).row;
    assert.deepEqual([row.kind, row.action], ["page", "open"]);
    assert.equal(fx.book.all({ kinds: ["page"] }).rows.length, 1);
    assert.equal(fx.book.all({}).counts.byKind.page, 1);
    assert.deepEqual(fx.book.all({ kinds: ["report"] }).rows, []);
  } finally { fx.close(); }
});

test("a page's declared controls come back with it, and a page that declares none has no such field", async () => {
  const { fx, book } = pageBookWithoutAddress();
  try {
    const views = { choices: [{ name: "theme", label: "theme", values: [{ value: "dark", label: "dark" }] }], actions: [] };
    const declared = book.record(pageInput(1, { payload: { ...pagePayload(1), views } })).row;
    const plain = book.record(pageInput(2, { versionKey: "deliver:envie:page:plain" })).row;
    assert.deepEqual((await book.get({ id: declared.id })).page.views, views);
    assert.equal("views" in (await book.get({ id: plain.id })).page, false);
  } finally { fx.close(); }
});

test("get on a page answers its frame address, its version number, all its versions newest first (the older ones stay readable) and its marked feedback spots; the file's presence says whether it is available", async () => {
  const fx = openFixture({ now: () => T0 + 10_000 });
  try {
    const present = new Set(["1".repeat(64), "2".repeat(64), "3".repeat(64)]);
    const book = createArtifactBook({ handle: fx.handle, now: () => T0 + 10_000, warn: () => {}, pageUrl: (id) => `https://box.test/artifact-pages/${id}`, hasPage: async (id) => present.has(id) });
    const v1 = book.record(pageInput(1)).row, v2 = book.record(pageInput(2, { payload: pagePayload(2, [{ id: "headline", ask: "ok?" }]) })).row, v3 = book.record(pageInput(3)).row;
    assert.deepEqual(book.all({ kinds: ["page"] }).rows.map((r) => r.id), [v3.id], "the list shows the newest version only");
    const got = await book.get({ id: v2.id });
    assert.equal(got.availability, "available");
    assert.equal(got.page.url, `https://box.test/artifact-pages/${"2".repeat(64)}`);
    assert.equal(got.page.version, 2);
    assert.equal(got.page.latestId, v3.id);
    assert.deepEqual(got.page.versions.map((v) => [v.id, v.version]), [[v3.id, 3], [v2.id, 2], [v1.id, 1]]);
    assert.deepEqual(got.page.feedback, [{ id: "headline", ask: "ok?" }]);
    assert.equal(got.body, undefined, "no body: a page is shown by its address");
    assert.ok(!JSON.stringify(got).includes("pageId"), "the id is only inside the address");
    present.delete("2".repeat(64));
    assert.equal((await book.get({ id: v2.id })).availability, "missing");
  } finally { fx.close(); }
});

/** A fixture and a book over it whose pages have no address (the box has none published) and whose files are all there. */
const pageBookWithoutAddress = () => {
  const fx = openFixture({ now: () => T0 + 10_000 });
  return { fx, book: createArtifactBook({ handle: fx.handle, now: () => T0 + 10_000, warn: () => {}, pageUrl: () => null, hasPage: async () => true }) };
};

test("a page's lineage is the same for every version of it and different for any other page (the app keeps an unsent note under it)", async () => {
  const { fx, book } = pageBookWithoutAddress();
  try {
    const [a1, a2] = [book.record(pageInput(1)).row, book.record(pageInput(2)).row];
    const other = book.record(pageInput(3, { versionKey: "deliver:envie:page:other", title: "Other" })).row;
    const sameTitleElsewhere = book.record(pageInput(4, { versionKey: "deliver:ronda:page:mock" })).row;
    const lin = async (r) => (await book.get({ id: r.id })).page.lineage;
    assert.equal(await lin(a1), await lin(a2));
    assert.match(await lin(a1), /^[0-9a-f]{24}$/);
    assert.notEqual(await lin(a1), await lin(other));
    assert.notEqual(await lin(a1), await lin(sameTitleElsewhere), "the same title in another project or task is another page");
  } finally { fx.close(); }
});

test("two pages of different titles are two version lines; a page whose box has no address has url null", async () => {
  const { fx, book } = pageBookWithoutAddress();
  try {
    const a = book.record(pageInput(1)).row, b = book.record(pageInput(2, { versionKey: "deliver:envie:page:other", title: "Other" })).row;
    assert.deepEqual((await book.get({ id: a.id })).page.versions.map((v) => v.id), [a.id]);
    assert.equal((await book.get({ id: b.id })).page.url, null);
  } finally { fx.close(); }
});

test("get on a page answers what changed, for the version asked for and for each listed one; the oldest version has none", async () => {
  const fx = openFixture({ now: () => T0 + 10_000 });
  try {
    const book = createArtifactBook({ handle: fx.handle, now: () => T0 + 10_000, warn: () => {}, pageUrl: (id) => `https://box.test/artifact-pages/${id}`, hasPage: async () => true });
    const changed = (n, changes) => pageInput(n, { payload: { ...pagePayload(n), ...(changes ? { changes } : {}) } });
    // (v1 carries a text as a row left first by retention would: there is no previous version to compare it with)
    const v1 = book.record(changed(1)).row;
    fx.handle.run("UPDATE artifact SET payload=json_set(payload,'$.changes','Older than what is left.') WHERE id=?", v1.id);
    const v2 = book.record(changed(2, "The headline is shorter.")).row, v3 = book.record(changed(3)).row;
    const got = (await book.get({ id: v2.id })).page;
    assert.equal(got.changes, "The headline is shorter.");
    assert.deepEqual(got.versions.map((v) => [v.version, v.changes]), [[3, undefined], [2, "The headline is shorter."], [1, undefined]]);
    assert.equal(Object.hasOwn((await book.get({ id: v3.id })).page, "changes"), false);
    assert.equal(Object.hasOwn((await book.get({ id: v1.id })).page, "changes"), false);
  } finally { fx.close(); }
});

test("pageIdOf gives the box the store id of a page, and refuses any other kind", () => {
  const fx = openFixture();
  try {
    const page = fx.book.record(pageInput(1)).row, file = fx.book.record(input()).row;
    assert.deepEqual(fx.book.pageIdOf(page.id), { pageId: "1".repeat(64), title: "Mock", made: { project: "envie", itemId: null, requestId: null, jobId: null, sessionId: null, agent: null, agentName: null, model: null } });
    assert.throws(() => fx.book.pageIdOf(file.id), /not a page/);
    assert.throws(() => fx.book.pageIdOf("art_00000000-0000-0000-0000-000000000000"), (e) => e instanceof ArtifactError && e.rpcStatus === 404);
    assert.equal(fx.book.rowOf(page.id).kind, "page");
  } finally { fx.close(); }
});

test("retention removes a pruned page's stored file with its row", async () => {
  const c = clock(); const removed = [];
  const fx = openFixture({ now: c.now });
  try {
    const book = createArtifactBook({ handle: fx.handle, now: c.now, warn: () => {}, removePage: (id) => { removed.push(id); } });
    book.record(pageInput(1, { createdAt: T0 - RETENTION_MS - DAY, forUser: false }));
    book.record(pageInput(2, { versionKey: "x", createdAt: T0 - DAY }));
    assert.equal(await book.prune(), 1);
    assert.deepEqual(removed, ["1".repeat(64)]);
  } finally { fx.close(); }
});

test("version 201 is v201, not v200: a page with more versions than the list cap keeps absolute numbers, lists the NEWEST 200 and names the real latest", async () => {
  const fx = openFixture({ now: () => T0 + 1_000_000 });
  try {
    const book = createArtifactBook({ handle: fx.handle, now: () => T0 + 1_000_000, warn: () => {}, pageUrl: (id) => `https://box.test/artifact-pages/${id}`, hasPage: async () => true });
    const ids = [];
    for (let n = 1; n <= 201; n++) ids.push(book.record(pageInput(n, { sourceKey: `deliver:s:m${n}:c${n}`, payload: { pageId: n.toString(16).padStart(64, "0"), feedback: [] }, createdAt: T0 + n * 1000, jobId: `job_${n}` })).row.id);
    const latest = await book.get({ id: ids[200] });
    assert.equal(latest.page.version, 201);
    assert.equal(latest.page.latestId, ids[200]);
    assert.equal(latest.page.versions.length, 200);
    assert.deepEqual([latest.page.versions[0].version, latest.page.versions[0].id], [201, ids[200]]);
    assert.deepEqual([latest.page.versions.at(-1).version, latest.page.versions.at(-1).id], [2, ids[1]], "the oldest version is the one that falls off, not the newest");
    const middle = await book.get({ id: ids[99] });
    assert.equal(middle.page.version, 100);
    assert.equal(middle.page.latestId, ids[200], "an old version still names the real latest, whose producer gets the feedback");
    const oldest = await book.get({ id: ids[0] });
    assert.equal(oldest.page.version, 1, "a version past the listed window still has its own number");
    assert.equal(oldest.page.latestId, ids[200]);
    assert.equal(book.rowOf(oldest.page.latestId).jobId, "job_201");
  } finally { fx.close(); }
});

// ---- HTML artifacts step 2: the pages a routine run delivered ------------------------------------------------------------------------------------------------
test("pagesOfRun: the run's own pages, by its session or job, inside its time window and project; oldest first; the newest of a title; an older run's replaced page stays", () => {
  const c = clock(); const fx = openFixture({ now: c.now });
  try {
    const page = (over) => fx.book.record(input({ kind: "page", source: "deliver", forUser: false, ...over, payload: { pageId: over.pageId ?? "a".repeat(64) } }));
    const before = page({ sourceKey: "p:before", versionKey: "deliver:envie:page:funnel", title: "Funnel", sessionId: "ses_run", createdAt: T0 - 5000, pageId: "1".repeat(64) });
    const first = page({ sourceKey: "p:1", versionKey: "deliver:envie:page:funnel", title: "Funnel", sessionId: "ses_run", createdAt: T0 + 1000, pageId: "2".repeat(64) });
    const again = page({ sourceKey: "p:2", versionKey: "deliver:envie:page:funnel", title: "Funnel", sessionId: "ses_run", createdAt: T0 + 2000, pageId: "3".repeat(64) });
    const other = page({ sourceKey: "p:3", versionKey: "deliver:envie:page:sources", title: "Sources", jobId: "job_run", createdAt: T0 + 1500, pageId: "4".repeat(64) });
    page({ sourceKey: "p:4", versionKey: "deliver:envie:page:elsewhere", title: "Someone else's", sessionId: "ses_other", createdAt: T0 + 1200 });
    page({ sourceKey: "p:5", versionKey: "deliver:envie:page:late", title: "After the run", sessionId: "ses_run", createdAt: T0 + 90_000 });
    page({ sourceKey: "p:6", versionKey: "deliver:leasebot:page:x", title: "Other project", project: "leasebot", sessionId: "ses_run", createdAt: T0 + 1300 });
    fx.book.record(input({ sourceKey: "r:1", versionKey: "deliver:envie:report:x", title: "A report, not a page", kind: "report", source: "deliver", sessionId: "ses_run", createdAt: T0 + 1400, payload: { bodyFile: "x.md" } }));
    const pageUrl = (id) => `https://box.test/artifact-pages/${id}`;
    const book = createArtifactBook({ handle: fx.handle, now: c.now, warn: () => {}, pageUrl });
    const got = book.pagesOfRun({ project: "envie", sessionId: "ses_run", jobId: "job_run", from: T0, to: T0 + 60_000 });
    assert.deepEqual(got.map((p) => [p.title, p.createdAt, p.url]), [["Funnel", T0 + 2000, pageUrl("3".repeat(64))], ["Sources", T0 + 1500, pageUrl("4".repeat(64))]].sort((a, b) => a[1] - b[1]));
    assert.equal(got[0].id, other.row.id);
    assert.equal(got[1].id, again.row.id);
    // a later run's page of the same title replaces these as the latest; this run still shows its own numbers
    page({ sourceKey: "p:7", versionKey: "deliver:envie:page:funnel", title: "Funnel", sessionId: "ses_next", createdAt: T0 + 7 * DAY });
    assert.equal(fx.book.rowOf(again.row.id).ready, false);
    assert.deepEqual(book.pagesOfRun({ project: "envie", sessionId: "ses_run", jobId: null, from: T0, to: T0 + 60_000 }).map((p) => p.title), ["Funnel"]);
    // nothing to match on, or a malformed ask: nothing
    assert.deepEqual(book.pagesOfRun({ project: "envie", sessionId: null, jobId: null, from: T0, to: T0 + 60_000 }), []);
    assert.deepEqual(book.pagesOfRun({ project: "../x", sessionId: "ses_run", from: T0, to: T0 + 1 }), []);
    assert.deepEqual(book.pagesOfRun({ project: "envie", sessionId: "ses_run", from: NaN, to: T0 }), []);
    assert.ok(before.created && first.created);
    // at most `limit` pages
    assert.equal(book.pagesOfRun({ project: "envie", sessionId: "ses_run", jobId: "job_run", from: T0, to: T0 + 60_000, limit: 1 }).length, 1);
  } finally { fx.close(); }
});
