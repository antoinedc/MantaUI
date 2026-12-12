import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSnapshotCache, deepFreeze } from "./fileSnapshot.mjs";

function setup(initial = { a: 1 }) {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  const path = join(dir, "store.json");
  writeFileSync(path, JSON.stringify(initial));
  let reads = 0;
  const cache = createFileSnapshotCache({
    readText: (p) => {
      reads++;
      return readFileSync(p, "utf-8");
    },
    freeze: deepFreeze,
  });
  return { dir, path, cache, reads: () => reads };
}

test("N reads of an unchanged file read and parse it once and share ONE object", () => {
  const { path, cache, reads, dir } = setup({ jobs: [{ id: "a" }] });
  const first = cache.get(path, null);
  for (let i = 0; i < 50; i++) assert.equal(cache.get(path, null), first);
  assert.equal(reads(), 1);
  assert.equal(cache.stats.hits, 50);
  rmSync(dir, { recursive: true });
});

test("a change of size, of mtime, or an in-process invalidate is seen by the next read", () => {
  const { path, cache, reads, dir } = setup({ v: 1 });
  assert.deepEqual(cache.get(path, null), { v: 1 });

  // size change
  writeFileSync(path, JSON.stringify({ v: 22 }));
  assert.deepEqual(cache.get(path, null), { v: 22 });
  assert.equal(reads(), 2);

  // same size, newer mtime (an external writer)
  writeFileSync(path, JSON.stringify({ v: 33 }));
  const future = new Date(Date.now() + 5000);
  utimesSync(path, future, future);
  assert.deepEqual(cache.get(path, null), { v: 33 });
  assert.equal(reads(), 3);

  // invalidate (the engine's own write): re-read even though stat may look identical
  cache.invalidate(path);
  cache.get(path, null);
  assert.equal(reads(), 4);
  rmSync(dir, { recursive: true });
});

test("a missing or unparseable file answers the fallback and is never cached", () => {
  const { path, cache, dir } = setup({ ok: true });
  assert.deepEqual(cache.get(path, null), { ok: true });
  writeFileSync(path, "{ not json");
  assert.equal(cache.get(path, "FALLBACK"), "FALLBACK");
  writeFileSync(path, JSON.stringify({ ok: 2 }));
  assert.deepEqual(cache.get(path, "FALLBACK"), { ok: 2 });
  rmSync(path);
  assert.equal(cache.get(path, "GONE"), "GONE");
  rmSync(dir, { recursive: true });
});

test("a mutation of the shared snapshot throws (frozen)", () => {
  const { path, cache, dir } = setup({ jobs: [{ id: "a", nested: { n: 1 } }, { id: "z" }] });
  const snap = cache.get(path, null);
  assert.throws(() => snap.jobs.push({}), TypeError);
  assert.throws(() => {
    snap.jobs[0].id = "b";
  }, TypeError);
  assert.throws(() => {
    snap.jobs[0].nested.n = 2;
  }, TypeError);
  assert.throws(() => snap.jobs.reverse(), TypeError);
  rmSync(dir, { recursive: true });
});

test("select() shapes what is shared (the jobs list out of the store object)", () => {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  const path = join(dir, "s.json");
  writeFileSync(path, JSON.stringify({ jobs: [{ id: "x" }] }));
  const cache = createFileSnapshotCache({ select: (p) => (Array.isArray(p?.jobs) ? p.jobs : []) });
  assert.deepEqual(cache.get(path, []), [{ id: "x" }]);
  rmSync(dir, { recursive: true });
});

test("getStrict: a missing file is the fallback, every other failure throws, and a parse that is not a store throws from the same cached parse", () => {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  const path = join(dir, "s.json");
  let reads = 0;
  const cache = createFileSnapshotCache({
    select: (p) => (Array.isArray(p?.jobs) ? p.jobs : []),
    validate: (p) => Array.isArray(p?.jobs),
    readText: (f) => (reads++, readFileSync(f, "utf-8")),
  });
  assert.deepEqual(cache.getStrict(path, "EMPTY"), "EMPTY", "never written");
  writeFileSync(path, "{ torn");
  assert.throws(() => cache.getStrict(path, "EMPTY"), SyntaxError, "unreadable is not empty");
  assert.equal(cache.get(path, "FALLBACK"), "FALLBACK", "the lenient reader still answers its fallback");
  writeFileSync(path, JSON.stringify({ other: 1 }));
  reads = 0;
  assert.throws(() => cache.getStrict(path, "EMPTY"), /well-formed/);
  assert.deepEqual(cache.get(path, "FALLBACK"), [], "what the lenient reader made of it");
  assert.throws(() => cache.getStrict(path, "EMPTY"), /well-formed/);
  assert.equal(reads, 1, "one parse served all three reads");
  writeFileSync(path, JSON.stringify({ jobs: [{ id: "a" }, { id: "b" }] }));
  const first = cache.getStrict(path, "EMPTY");
  assert.equal(cache.getStrict(path, "EMPTY"), first);
  assert.equal(cache.get(path, "FALLBACK"), first);
  rmSync(dir, { recursive: true });
});
