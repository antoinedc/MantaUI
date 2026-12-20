// The Manta plugins hold nothing across repeated loads (spec docs/reviews/2026-12-20-fix-design-backend-speed.md, B3 step 2).
// OpenCode loads each plugin as a FRESH module copy at every location boot; whatever a copy registers process-wide stays reachable for the
// life of the process, together with everything the setup that made it closed over. Fresh copies here are real: a module imported with a
// distinct query string (or a tree transpiled again) is evaluated again, with its own module variables.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import v8 from "node:v8";
import vm from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadClaudeMax } from "./claude-max-kit.mjs";
import { loadManta } from "./manta-plugin-kit.mjs";

const COPIES = 50;
const first = await loadClaudeMax();
const manta = await loadManta("load-safe-token");
const trees = [first];
const scratch = mkdtempSync(join(tmpdir(), "manta-load-safe-"));
after(async () => {
  rmSync(scratch, { recursive: true, force: true });
  for (const t of trees) await t.tree.cleanup();
  await manta.tree.cleanup();
});

const fpUrl = (tree) => pathToFileURL(join(tree.dir, "lib", "fingerprint.mjs")).href;
const STATE = Symbol.for("manta.claude-max");

describe("manta-claude-max: one recorder and one exit hook per process", () => {
  test(`${COPIES} fresh copies of the fingerprint module add no exit listener after the first and share one recorder`, async () => {
    const copies = [];
    for (let i = 0; i < COPIES; i++) copies.push(await import(`${fpUrl(first.tree)}?copy=${i}`));
    assert.equal(new Set(copies.map((c) => c.createFingerprinter)).size, COPIES, "every import really is a new copy of the module");
    const dir = () => join(scratch, "fp");
    const recorder = copies[0].processFingerprinter({ dir });
    const listeners = process.listenerCount("exit");
    const live = globalThis[STATE].instances.size;
    for (const c of copies) assert.equal(c.processFingerprinter({ dir }), recorder, "the same recorder");
    assert.equal(process.listenerCount("exit"), listeners, "no exit listener per copy");
    assert.equal(globalThis[STATE].instances.size, live, "no fingerprinter per copy kept alive");
  });

  test("whole plugin setups from fresh copies of the plugin do not add exit listeners or recorders either", async () => {
    const ctx = () => ({ provider: { transform: async () => {} }, session: { hook: async () => {}, get: async () => ({}) } });
    const entry = async (t) => (await import(pathToFileURL(join(t.tree.dir, "index.mjs")).href)).default;
    await (await entry(first)).setup(ctx());
    const listeners = process.listenerCount("exit");
    const live = globalThis[STATE].instances.size;
    for (let i = 0; i < 5; i++) {
      const copy = await loadClaudeMax(); // transpiled again: a second, third… copy of the whole plugin
      trees.push(copy);
      await (await entry(copy)).setup(ctx());
    }
    assert.equal(process.listenerCount("exit"), listeners);
    assert.equal(globalThis[STATE].instances.size, live);
  });

  test("after repeated setups every setup's context can be garbage collected: nothing process-wide holds one", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc");
    const entry = (await import(pathToFileURL(join(first.tree.dir, "index.mjs")).href)).default;
    const refs = [];
    const setupMany = async () => {
      for (let i = 0; i < 5; i++) {
        const ctx = { provider: { transform: async () => {} }, session: { hook: async () => {}, get: async () => ({ i }) }, big: new Array(1000).fill(i) };
        refs.push(new WeakRef(ctx));
        await entry.setup(ctx);
      }
    };
    await setupMany();
    for (let i = 0; i < 10 && refs.some((r) => r.deref()); i++) {
      await new Promise((r) => setTimeout(r, 20)); // lets the probe's pending import settle and drops its closure
      gc();
    }
    assert.equal(refs.filter((r) => r.deref()).length, 0, "no setup context is kept alive");
  });
});

describe("manta: one event reader per folder", () => {
  // a stream whose reader we can feed and whose release we can see
  function fakeStream() {
    const queue = [];
    let wake = null;
    const s = { returned: false, push: (e) => (queue.push(e), wake?.()) };
    s.iterable = {
      [Symbol.asyncIterator]: () => ({
        async next() {
          while (!queue.length) {
            if (s.returned) return { done: true, value: undefined };
            await new Promise((r) => (wake = r));
          }
          return { done: false, value: queue.shift() };
        },
        async return() {
          s.returned = true;
          wake?.();
          return { done: true, value: undefined };
        },
      }),
    };
    return s;
  }
  const ctxFor = (directory, stream) => ({
    location: { directory },
    session: { hook: async () => {} },
    event: { subscribe: () => stream.iterable },
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const briefingCopy = (i) => import(`${pathToFileURL(join(manta.tree.dir, "lib", "briefing.mjs")).href}?copy=${i}`);

  test("a new setup for a folder releases the previous reader of that folder, even from a fresh module copy; other folders keep theirs", async () => {
    const seen = { a1: [], a2: [], b: [] };
    const sa1 = fakeStream();
    const sa2 = fakeStream();
    const sb = fakeStream();
    const c1 = await briefingCopy(1);
    const c2 = await briefingCopy(2);
    await c1.installBriefing(ctxFor("/work/a", sa1), {}, { contextHook: false, onEvent: (e) => seen.a1.push(e.type) });
    await c1.installBriefing(ctxFor("/work/b", sb), {}, { contextHook: false, onEvent: (e) => seen.b.push(e.type) });
    sa1.push({ type: "x.one" });
    await settle();
    assert.deepEqual(seen.a1, ["x.one"]);

    await c2.installBriefing(ctxFor("/work/a", sa2), {}, { contextHook: false, onEvent: (e) => seen.a2.push(e.type) });
    await settle();
    assert.equal(sa1.returned, true, "the first reader of /work/a was released");
    assert.equal(sb.returned, false, "another folder's reader is untouched");
    sa1.push({ type: "x.late" });
    sa2.push({ type: "x.two" });
    sb.push({ type: "x.b" });
    await settle();
    assert.deepEqual(seen.a1, ["x.one"], "the released reader sees nothing more");
    assert.deepEqual(seen.a2, ["x.two"]);
    assert.deepEqual(seen.b, ["x.b"]);
  });

  test("a reader keeps nothing per event: 200 000 events through a live reader leave the heap where it was", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc");
    const EVENTS = 200_000;
    let delivered = 0;
    let returned = false;
    const waiting = []; // the idle stream holds its reader's pending read, as a real stream does: without this the reader would simply be collected
    // a stream that hands out events as fast as they are asked for, then waits for good, like an idle process-wide stream
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        async next() {
          if (delivered < EVENTS) return { done: false, value: { type: "x.event", n: delivered } };
          return new Promise((resolve) => waiting.push(resolve));
        },
        async return() {
          returned = true;
          return { done: true, value: undefined };
        },
      }),
    };
    const c = await briefingCopy(4);
    const collect = async () => {
      for (let i = 0; i < 3; i++) {
        gc();
        await new Promise((r) => setTimeout(r, 5));
      }
      return process.memoryUsage().heapUsed;
    };
    const before = await collect();
    await c.installBriefing(
      { location: { directory: "/work/retention" }, session: { hook: async () => {} }, event: { subscribe: () => iterable } },
      {},
      { contextHook: false, onEvent: () => void delivered++ },
    );
    for (let i = 0; i < 400 && delivered < EVENTS; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(delivered, EVENTS, "the reader took every event");
    const after = await collect();
    assert.ok(after - before < 1024 * 1024, `the reader retained ${((after - before) / 1048576).toFixed(1)} MB over ${EVENTS} events`);
    assert.equal(returned, false, "and it is still reading");
    assert.equal(waiting.length, 1, "parked on the idle stream");
  });

  test("liveReaders counts readers started minus ended: a stopped reader and a finished stream both leave it", async () => {
    const live = () => globalThis[Symbol.for("manta.event-readers")]?.live ?? 0;
    const c = await briefingCopy(5);
    const base = live();
    const s1 = fakeStream();
    await c.installBriefing(ctxFor("/work/count", s1), {}, { contextHook: false });
    assert.equal(live(), base + 1);
    const s2 = fakeStream();
    await c.installBriefing(ctxFor("/work/count", s2), {}, { contextHook: false }); // takes over: the first one ends at its release
    await settle();
    assert.equal(live(), base + 1, "one ended, one started");
    s2.returned = true; // the stream ends by itself
    s2.push({ type: "x.last" });
    await settle();
    assert.equal(live(), base);
  });

  test("the registry holds one weak entry per folder and no reader strongly", async () => {
    const reg = globalThis[Symbol.for("manta.event-streams")];
    assert.ok(reg instanceof Map);
    for (const ref of reg.values()) assert.equal(typeof ref.deref, "function", "a WeakRef, not the reader");
  });

  test("a context without a folder is never taken over and never takes over", async () => {
    const s1 = fakeStream();
    const s2 = fakeStream();
    const c = await briefingCopy(3);
    await c.installBriefing({ ...ctxFor(undefined, s1), location: undefined }, {}, { contextHook: false });
    await c.installBriefing({ ...ctxFor(undefined, s2), location: undefined }, {}, { contextHook: false });
    await settle();
    assert.deepEqual([s1.returned, s2.returned], [false, false]);
  });
});
