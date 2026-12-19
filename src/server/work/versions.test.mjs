// The per-project version and the `work.changed` hint (spec §6 bus hints, §9.3, acceptance A9.4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkVersions, HINT_WINDOW_MS } from "./versions.mjs";

function world() {
  const w = { t: 1_000_000, hints: [], timers: [] };
  w.v = createWorkVersions({ publish: (e) => w.hints.push(e), now: () => w.t, setTimer: (fn, ms) => { const timer = { fn, ms, unref() {} }; w.timers.push(timer); return timer; } });
  w.fire = () => { const due = w.timers.splice(0); for (const x of due) x.fn(); };
  return w;
}

test("a project's version moves when it is touched, the box's with any project, and another project's not at all", () => {
  const { v } = world();
  assert.deepEqual([v.of("a"), v.of("b"), v.box()], [0, 0, 0]);
  v.touch(["a"]);
  assert.deepEqual([v.of("a"), v.of("b"), v.box()], [1, 0, 1]);
  v.touch(["b", "a"]);
  assert.ok(v.of("a") > 1 && v.of("b") > 0 && v.box() > 2);
});

test("a write that can't name its project moves every project", () => {
  const { v } = world();
  v.touch(["a"]);
  const before = v.of("a");
  v.touch(undefined);
  assert.ok(v.of("a") > before && v.of("zzz") > 0, "also a project that was never touched");
  const second = v.of("a");
  v.touch([]);
  assert.ok(v.of("a") > second);
  const box = v.box();
  v.touch([null, ""]);
  assert.equal(v.box(), box, "an item of no project is in no project's read");
});

test("A9.4 a hundred writes to one project within a second publish at most two hints, the second carrying the newest version", () => {
  const w = world();
  for (let i = 0; i < 100; i++) w.v.touch(["envie"]);
  assert.equal(w.hints.length, 1, "the first goes out at once");
  w.t += HINT_WINDOW_MS - 1;
  w.fire();
  assert.equal(w.hints.length, 2, "one more for everything that arrived in the window");
  assert.deepEqual(w.hints[1], { kind: "work.changed", payload: { projects: ["envie"], version: 100 } });
  w.t += 10 * HINT_WINDOW_MS;
  w.fire();
  assert.equal(w.hints.length, 2, "nothing more");
});

test("hints are per project: two busy projects each get theirs, and an idle window sends the next write at once", () => {
  const w = world();
  w.v.touch(["a"]);
  w.v.touch(["b"]);
  assert.deepEqual(w.hints.map((h) => h.payload.projects), [["a"], ["b"]]);
  w.t += 5 * HINT_WINDOW_MS;
  w.v.touch(["a"]);
  assert.equal(w.hints.length, 3);
});

test("a write that names no project goes out as a hint with no project: refetch everything", () => {
  const w = world();
  w.v.touch([]);
  assert.deepEqual(w.hints.at(-1), { kind: "work.changed", payload: { projects: [], version: 1 } });
});
