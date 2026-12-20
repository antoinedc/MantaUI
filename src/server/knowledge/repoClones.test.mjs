// repoClones tests: the clean-up of the repository writer's clones under `<store>/.repos`, on real temp folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLONES_MAX_BYTES, CLONE_MAX_AGE_MS, collectRepoClones, outwardProjectSlugs } from "./repoClones.mjs";
import { tmpDir } from "./testHelpers.mjs";

const DAY = 24 * 3600 * 1000;
const MiB = 1024 * 1024;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

/** A fake clone `<reposDir>/<slug>` holding `mib` MiB, last fetched `daysAgo` days before NOW. */
async function clone(reposDir, slug, { mib = 1, daysAgo = 0 } = {}) {
  const path = join(reposDir, slug);
  await mkdir(join(path, ".git"), { recursive: true });
  await writeFile(join(path, ".git", "pack"), Buffer.alloc(mib * MiB, 1));
  const fetchHead = join(path, ".git", "FETCH_HEAD");
  await writeFile(fetchHead, "");
  const at = new Date(NOW - daysAgo * DAY);
  await utimes(fetchHead, at, at);
  await utimes(path, at, at);
  return path;
}

/** Several clones at once: `[slug, options]` pairs → their paths, in order. */
const clones = (reposDir, specs) => Promise.all(specs.map(([slug, o]) => clone(reposDir, slug, o)));

const exists = (p) => stat(p).then(() => true, () => false);

async function rig({ live = [], ...opts } = {}) {
  const store = await tmpDir("repoclones-");
  const reposDir = join(store, ".repos");
  await mkdir(reposDir);
  const lines = [];
  const run = (over = {}) => collectRepoClones({ reposDir, referenced: async () => new Set(live), now: () => NOW, log: (l) => lines.push(l), ...opts, ...over });
  return { reposDir, lines, run };
}

test("a clone no project writes to any more is removed; one that is still referenced stays", async () => {
  const t = await rig({ live: ["kept-0000000001"] });
  const kept = await clone(t.reposDir, "kept-0000000001");
  const gone = await clone(t.reposDir, "gone-0000000002");
  const r = await t.run();
  assert.equal(await exists(gone), false);
  assert.equal(await exists(kept), true);
  assert.deepEqual(r.removed.map((x) => [x.slug, x.reason]), [["gone-0000000002", "unreferenced"]]);
});

test("a clone that is in use is never removed, however unreferenced, old or oversized", async () => {
  const t = await rig({ live: [], maxBytes: 1 });
  const busy = await clone(t.reposDir, "busy-0000000001", { mib: 2, daysAgo: 400 });
  const r = await t.run({ isBusy: (slug) => slug === "busy-0000000001" });
  assert.equal(await exists(busy), true);
  assert.deepEqual(r.removed, []);
});

test("a clone not used for the age limit is removed, one used just inside it stays", async () => {
  const t = await rig({ live: ["old-0000000001", "recent-000000002"] });
  const old = await clone(t.reposDir, "old-0000000001", { daysAgo: CLONE_MAX_AGE_MS / DAY + 1 });
  const recent = await clone(t.reposDir, "recent-000000002", { daysAgo: CLONE_MAX_AGE_MS / DAY - 1 });
  const r = await t.run();
  assert.equal(await exists(old), false);
  assert.equal(await exists(recent), true);
  assert.deepEqual(r.removed.map((x) => x.reason), ["idle"]);
});

test("the total is bounded: least recently used clones go first, until the rest fits", async () => {
  const t = await rig({ live: ["a-0000000001", "b-0000000002", "c-0000000003", "d-0000000004"] });
  // a is the newest, b the oldest
  const [a, b, c, d] = await clones(t.reposDir, [["a-0000000001", { mib: 2, daysAgo: 1 }], ["b-0000000002", { mib: 2, daysAgo: 9 }], ["c-0000000003", { mib: 2, daysAgo: 5 }], ["d-0000000004", { mib: 2, daysAgo: 3 }]]);
  const r = await t.run({ maxBytes: 5 * MiB }); // 8 MiB + git bookkeeping: two oldest must go, the two newest fit
  assert.deepEqual(r.removed.map((x) => [x.slug, x.reason]), [["b-0000000002", "over-size"], ["c-0000000003", "over-size"]]);
  assert.equal(await exists(b) || (await exists(c)), false);
  assert.equal(await exists(a) && (await exists(d)), true);
  assert.ok(r.totalBytes <= 5 * MiB, `${r.totalBytes} bytes left`);
});

test("a clone in use counts towards the total but is skipped, and the next least recently used goes instead", async () => {
  const t = await rig({ live: ["a-0000000001", "b-0000000002", "c-0000000003"] });
  const [a, b, c] = await clones(t.reposDir, [["a-0000000001", { mib: 2, daysAgo: 1 }], ["b-0000000002", { mib: 2, daysAgo: 9 }], ["c-0000000003", { mib: 2, daysAgo: 5 }]]); // b is the oldest, but in use
  const r = await t.run({ maxBytes: 4.5 * MiB, isBusy: (slug) => slug === "b-0000000002" });
  assert.deepEqual(r.removed.map((x) => x.slug), ["c-0000000003"]);
  assert.equal(await exists(b), true);
  assert.equal(await exists(a), true);
  assert.equal(await exists(c), false);
});

test("the default bound is 512 MiB and the default age limit 30 days", () => {
  assert.equal(CLONES_MAX_BYTES, 512 * MiB);
  assert.equal(CLONE_MAX_AGE_MS, 30 * DAY);
});

test("what it removes is logged, one line per clone with the reason and the size", async () => {
  const t = await rig({ live: [] });
  await clone(t.reposDir, "gone-0000000002", { mib: 3 });
  await t.run();
  assert.equal(t.lines.length, 1);
  assert.match(t.lines[0], /removed repository clone gone-0000000002 \(unreferenced, 3\.\d MiB, last used 2026-12-20\)/);
});

test("without a .repos folder there is nothing to do; files and links in it are left alone", async () => {
  const t = await rig({ live: [] });
  assert.deepEqual((await collectRepoClones({ reposDir: join(t.reposDir, "missing"), referenced: async () => new Set(), now: () => NOW, log: () => {} })).removed, []);
  const target = await clone(t.reposDir, "target-000000001");
  await writeFile(join(t.reposDir, "stray.txt"), "x");
  await symlink(target, join(t.reposDir, "link-0000000002"));
  const r = await t.run({ live: [], referenced: async () => new Set(["target-000000001"]) });
  assert.deepEqual(r.removed, []);
  assert.equal(await exists(join(t.reposDir, "stray.txt")), true);
  assert.equal(await exists(target), true);
});

test("when it can't tell which projects use clones, nothing is removed and the failure surfaces", async () => {
  const t = await rig({ live: [] });
  const c = await clone(t.reposDir, "a-0000000001", { daysAgo: 400 });
  await assert.rejects(t.run({ referenced: async () => Promise.reject(new Error("settings unreadable")) }), /settings unreadable/);
  assert.equal(await exists(c), true);
});

test("a clone that can't be removed is reported and logged, and the others are still handled", async () => {
  const t = await rig({ live: [] });
  const bad = await clone(t.reposDir, "bad-0000000001", { daysAgo: 5 });
  const ok = await clone(t.reposDir, "ok-00000000002", { daysAgo: 4 });
  const { rm } = await import("node:fs/promises");
  const r = await t.run({ remove: async (p) => (p === bad ? Promise.reject(new Error("EBUSY")) : rm(p, { recursive: true, force: true })) });
  assert.deepEqual(r.removed.map((x) => x.slug), ["ok-00000000002"]);
  assert.deepEqual(r.errors.map((x) => x.slug), ["bad-0000000001"]);
  assert.ok(t.lines.some((l) => /couldn't remove repository clone bad-0000000001.*EBUSY/.test(l)));
  assert.equal(await exists(ok), false);
});

test("each removal runs through the project's lock, and a clone used while it waited is kept", async () => {
  const t = await rig({ live: ["a-0000000001"] });
  const a = await clone(t.reposDir, "a-0000000001", { daysAgo: 40 }); // idle when looked at
  const locked = [];
  const r = await t.run({
    exclusive: async (slug, fn) => {
      locked.push(slug);
      const at = new Date(NOW); // somebody fetched it while this removal waited for the lock
      await utimes(join(a, ".git", "FETCH_HEAD"), at, at);
      return fn();
    },
  });
  assert.deepEqual(locked, ["a-0000000001"]);
  assert.deepEqual(r.removed, []);
  assert.equal(await exists(a), true);
});

test("the projects a clone is kept for: registered ones with an outward mode, by their own setting or the default", async () => {
  const registry = { list: async () => ["a-0000000001", "b-0000000002", "c-0000000003", "d-0000000004"].map((slug) => ({ slug })) };
  const boxDefault = { get: async () => ({ repoRules: "box-only", projects: { "a-0000000001": { repoRules: "direct" }, "b-0000000002": { repoRules: "pull-request" } } }) };
  assert.deepEqual([...(await outwardProjectSlugs({ settings: boxDefault, registry }))], ["a-0000000001", "b-0000000002"]);
  const outwardDefault = { get: async () => ({ repoRules: "pull-request", projects: { "c-0000000003": { repoRules: "box-only" } } }) };
  assert.deepEqual([...(await outwardProjectSlugs({ settings: outwardDefault, registry }))], ["a-0000000001", "b-0000000002", "d-0000000004"]);
});
