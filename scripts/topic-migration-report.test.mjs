import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertNotUnderState, assertScratchPath, chainFunctions, copyIntoScratch, fileAnswerCache, onlyProject, sqliteCopyIntoScratch } from "./topic-migration-report.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "topic-report-test-"));

test("a path outside the scratch folder, or anywhere under the box's own state folder, is refused for writing", () => {
  const s = scratch();
  try {
    const state = join(homedir(), ".manta");
    assert.equal(assertScratchPath(join(s, "topics", "state.sqlite"), s, state), join(s, "topics", "state.sqlite"));
    for (const bad of [join(homedir(), ".manta", "topics", "state.sqlite"), join(homedir(), ".manta"), "/tmp/elsewhere/state.sqlite", join(s, "..", "other.sqlite"), `${s}-sibling/x`]) {
      assert.throws(() => assertScratchPath(bad, s, state), /refusing to write/, bad);
    }
    // a scratch folder placed INSIDE the state folder is refused too: nothing of the box's own is ever a scratch
    assert.throws(() => assertScratchPath(join(state, "scratch", "x"), join(state, "scratch"), state), /state folder/);
    assert.throws(() => assertNotUnderState(join(state, "cache"), state), /state folder/);
    assert.ok(assertNotUnderState("/mnt/somewhere/cache", state));
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("copies are made into the scratch folder, the source is left alone, and a missing source is null", () => {
  const s = scratch();
  const src = scratch();
  try {
    writeFileSync(join(src, "a.json"), '{"x":1}');
    const before = readFileSync(join(src, "a.json"));
    const copy = copyIntoScratch(join(src, "a.json"), s, "a.json");
    assert.equal(copy, join(s, "a.json"));
    assert.equal(readFileSync(copy, "utf8"), '{"x":1}');
    assert.ok(before.equals(readFileSync(join(src, "a.json"))));
    assert.equal(copyIntoScratch(join(src, "nope.json"), s, "nope.json"), null);
    assert.throws(() => copyIntoScratch(join(src, "a.json"), s, "../escape.json"), /outside the scratch/);
    const db = new DatabaseSync(join(src, "x.sqlite"));
    db.exec("CREATE TABLE t (n); INSERT INTO t VALUES (7)");
    db.close();
    const dbCopy = sqliteCopyIntoScratch(join(src, "x.sqlite"), s, "sub/x.sqlite");
    const c = new DatabaseSync(dbCopy, { readOnly: true });
    assert.equal(c.prepare("SELECT n FROM t").get().n, 7);
    c.close();
    assert.equal(sqliteCopyIntoScratch(join(src, "none.sqlite"), s, "n.sqlite"), null);
  } finally {
    rmSync(s, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});

test("handoff links give the chain and the successor; the answer cache keeps one file per key and refuses the state folder", () => {
  const { chainOf, successorOf } = chainFunctions({ a: { replacedBy: "b" }, b: { replaces: "a", replacedBy: "c" }, c: { replaces: "b" } });
  assert.deepEqual(chainOf("b").sort(), ["a", "b", "c"]);
  assert.equal(successorOf("a"), "b");
  assert.equal(successorOf("c"), null);
  const s = scratch();
  try {
    const cache = fileAnswerCache(join(s, "cache"));
    assert.equal(cache.get("k"), null);
    cache.put("k", { ok: true });
    assert.deepEqual(cache.get("k"), { ok: true });
    assert.ok(existsSync(join(s, "cache", "k.json")));
    assert.throws(() => fileAnswerCache(join(homedir(), ".manta", "cache"), join(homedir(), ".manta")), /state folder/);
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("--project keeps the totals and that project's section only", () => {
  const md = "# Sorting report\n\nintro\n\n## Totals\n\n- t\n\n## envie\n\nE\n\n## ronda\n\nR\n";
  const out = onlyProject(md, "envie");
  assert.match(out, /## Totals/);
  assert.match(out, /## envie/);
  assert.doesNotMatch(out, /## ronda/);
});
