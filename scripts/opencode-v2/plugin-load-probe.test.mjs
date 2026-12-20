// The plugin-load probe (docs/opencode-plugins-v2/manta/lib/loadProbe.ts; spec docs/reviews/2026-12-20-fix-design-backend-speed.md, B3 step 1):
// every plugin setup appends one content-free line to plugin-loads.jsonl. Pure logic + a temp dir; no OpenCode, no network.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadClaudeMax } from "./claude-max-kit.mjs";
import { loadManta, pluginCtx } from "./manta-plugin-kit.mjs";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const manta = await loadManta("probe-token");
const claudeMax = await loadClaudeMax();
const optimizerTree = await transpileTree(join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-optimizer"), {
  rewrite: (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`),
});
const probe = await manta.imp("lib/loadProbe.mjs");
const claudeMaxEntry = (await import(pathToFileURL(join(claudeMax.tree.dir, "index.mjs")).href)).default;
const optimizerEntry = (await import(pathToFileURL(join(optimizerTree.dir, "index.mjs")).href)).default;
const mantaEntry = (await manta.imp("index.mjs")).default;

const scratch = mkdtempSync(join(tmpdir(), "manta-probe-test-"));
after(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await manta.tree.cleanup();
  await claudeMax.tree.cleanup();
  await optimizerTree.cleanup();
});
let n = 0;
const freshDir = () => join(scratch, `d${n++}`);
const linesIn = (dir) => {
  const file = join(dir, probe.PLUGIN_LOADS_FILE);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const heap = { objectCount: 10, heapSize: 20, ModuleRecord: 3, GlobalObject: 2, FunctionExecutable: 5 };

describe("probe line", () => {
  test("one line per load: time, pid, plugin, per-plugin load counter, module generation, folder, exit listeners, memory", async () => {
    const dir = freshDir();
    const before = process.listenerCount("exit");
    await probe.recordPluginLoad("probe.a", { location: { directory: "/work/proj" } }, 1, { dir: () => dir, now: () => 1_000, pid: 77, heapStats: async () => null });
    await probe.recordPluginLoad("probe.a", { location: { directory: "/work/other" } }, 2, { dir: () => dir, now: () => 2_000, pid: 77, heapStats: async () => null });
    await probe.recordPluginLoad("probe.b", {}, 1, { dir: () => dir, now: () => 3_000, pid: 77, heapStats: async () => null });
    const [a1, a2, b1] = linesIn(dir);
    assert.deepEqual([a1.t, a1.pid, a1.plugin, a1.moduleGen, a1.directory], [1_000, 77, "probe.a", 1, "/work/proj"]);
    assert.equal(a1.exitListeners, before);
    assert.ok(a1.rss > 0 && a1.heapUsed > 0);
    assert.equal(a2.loadSeq, a1.loadSeq + 1, "the counter is per plugin and moves on every load");
    assert.equal(a2.moduleGen, 2);
    assert.equal(b1.loadSeq, 1, "another plugin counts on its own");
    assert.equal(b1.directory, null, "a location-less context has no folder");
  });

  test("the engine's cell counts ride the line at most once per hour", async () => {
    const dir = freshDir();
    let walks = 0;
    const heapStats = async () => (walks++, heap);
    const at = (t) => probe.recordPluginLoad("probe.heap", {}, 1, { dir: () => dir, now: () => t, heapStats });
    const base = 10 * probe.HEAP_SAMPLE_EVERY_MS; // later than any earlier test's sample
    await at(base);
    await at(base + 1_000);
    await at(base + probe.HEAP_SAMPLE_EVERY_MS - 1);
    await at(base + probe.HEAP_SAMPLE_EVERY_MS);
    const lines = linesIn(dir);
    assert.deepEqual(lines.map((l) => l.heap ?? null), [heap, null, null, heap]);
    assert.equal(walks, 2);
  });

  test("no census on a heap at or over the limit (it freezes the process for seconds); MANTA_PLUGIN_PROBE_HEAP=1 allows it, still hourly; the rest of the line is written", async () => {
    const dir = freshDir();
    let walks = 0;
    const heapStats = async () => (walks++, heap);
    const big = () => ({ rss: 6e9, heapUsed: probe.HEAP_SAMPLE_MAX_BYTES });
    const small = () => ({ rss: 1e9, heapUsed: probe.HEAP_SAMPLE_MAX_BYTES - 1 });
    const base = 50 * probe.HEAP_SAMPLE_EVERY_MS; // after the hourly test's 10×, before the later tests' 100×, 200×, 300×
    const at = (t, memory, env = {}) => probe.recordPluginLoad("probe.limit", {}, 1, { dir: () => dir, now: () => t, heapStats, memory, env });
    await at(base, big);
    await at(base + 1, big);
    assert.equal(walks, 0, "a big heap is not walked");
    await at(base + 2, small);
    assert.equal(walks, 1, "a heap just under the limit is");
    await at(base + 3, big, { MANTA_PLUGIN_PROBE_HEAP: "1" });
    assert.equal(walks, 1, "the opt-in does not lift the hourly rate");
    await at(base + probe.HEAP_SAMPLE_EVERY_MS + 2, big, { MANTA_PLUGIN_PROBE_HEAP: "1" });
    assert.equal(walks, 2, "opted in, a later sample is taken on a big heap");
    const lines = linesIn(dir);
    assert.deepEqual(lines.map((l) => "heap" in l), [false, false, true, false, true]);
    assert.equal(lines[0].rss, 6e9, "the other fields are still written");
  });

  test("every line says how many event readers are alive in the process", async () => {
    const dir = freshDir();
    const key = Symbol.for("manta.event-readers");
    const prev = globalThis[key];
    try {
      delete globalThis[key];
      await probe.recordPluginLoad("probe.readers", {}, 1, { dir: () => dir, now: () => 1, heapStats: async () => null });
      globalThis[key] = { live: 7 };
      await probe.recordPluginLoad("probe.readers", {}, 2, { dir: () => dir, now: () => 2, heapStats: async () => null });
    } finally {
      if (prev === undefined) delete globalThis[key];
      else globalThis[key] = prev;
    }
    assert.deepEqual(linesIn(dir).map((l) => l.liveReaders), [0, 7]);
  });

  test("a runtime without bun:jsc (this one) still writes the line, without cell counts, and nothing is thrown", async () => {
    const dir = freshDir();
    await probe.recordPluginLoad("probe.node", {}, 1, { dir: () => dir, now: () => 100 * probe.HEAP_SAMPLE_EVERY_MS });
    const [l] = linesIn(dir);
    assert.equal(l.plugin, "probe.node");
    assert.equal("heap" in l, false);
  });

  test("a failing heap sample or an unwritable folder never throws: it is reported once through the log", async () => {
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));
    try {
      const blocker = join(scratch, "a-file");
      writeFileSync(blocker, "x");
      const bad = { dir: () => join(blocker, "sub"), now: () => 200 * probe.HEAP_SAMPLE_EVERY_MS, heapStats: async () => null };
      await probe.recordPluginLoad("probe.err", {}, 1, bad);
      await probe.recordPluginLoad("probe.err", {}, 2, bad);
      const dir = freshDir();
      await probe.recordPluginLoad("probe.err", {}, 3, { dir: () => dir, now: () => 300 * probe.HEAP_SAMPLE_EVERY_MS, heapStats: async () => { throw new Error("jsc exploded"); } });
      assert.equal(linesIn(dir).length, 1, "the line is written without the sample");
    } finally {
      console.log = realLog;
    }
    assert.equal(logged.filter((l) => l.includes("plugin_load_probe_error")).length, 2, "one report for the folder, one for the sample");
  });

  test("the file rotates at the size cap and keeps one old file", async () => {
    const dir = freshDir();
    const o = { dir: () => dir, now: () => 1, heapStats: async () => null, maxBytes: 600 };
    for (let i = 0; i < 12; i++) await probe.recordPluginLoad("probe.rot", {}, i + 1, o);
    const file = join(dir, probe.PLUGIN_LOADS_FILE);
    assert.ok(existsSync(`${file}.1`), "rotated");
    assert.ok(readFileSync(file, "utf8").length < 1200 && !existsSync(`${file}.2`));
  });
});

describe("the probe-import error is logged once per process, whichever plugin or boot hits it", () => {
  test("claude-max and the optimizer, set up repeatedly with the probe module failing to load, log it once", async () => {
    const broken = join(scratch, "broken-probe.mjs");
    writeFileSync(broken, 'throw new Error("probe module is broken");\n');
    const missing = pathToFileURL(broken).href;
    const gone = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`).replaceAll("../manta/lib/loadProbe.ts", missing);
    const cm = await transpileTree(join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-claude-max"), { rewrite: gone });
    const op = await transpileTree(join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-optimizer"), { rewrite: gone });
    const key = Symbol.for("manta.probe-import-error");
    const prev = globalThis[key];
    delete globalThis[key];
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));
    try {
      const ctx = { location: { directory: "/work/x" }, provider: { transform: async () => {} }, session: { hook: async () => {}, get: async () => ({}) } };
      for (let i = 0; i < 3; i++) {
        await (await import(`${pathToFileURL(join(cm.dir, "index.mjs")).href}?boot=${i}`)).default.setup(ctx);
        await (await import(`${pathToFileURL(join(op.dir, "index.mjs")).href}?boot=${i}`)).default.setup(ctx);
      }
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      console.log = realLog;
      if (prev === undefined) delete globalThis[key];
      else globalThis[key] = prev;
      await cm.cleanup();
      await op.cleanup();
    }
    assert.equal(logged.filter((l) => l.includes("plugin_load_probe_error")).length, 1);
  });
});

describe("the three plugins record their setup", () => {
  test("setup of manta, manta-claude-max and manta-optimizer each append a line and none of them waits for it or throws", async () => {
    const dir = freshDir();
    const prev = process.env.MANTA_STATE_HOME;
    process.env.MANTA_STATE_HOME = dir; // probeDir() reads this at write time
    try {
      const folder = { location: { directory: "/work/probe-wiring" } };
      await mantaEntry.setup({ ...pluginCtx(), ...folder });
      await claudeMaxEntry.setup({ ...folder, provider: { transform: async () => {} }, session: { hook: async () => {}, get: async () => ({}) } });
      await optimizerEntry.setup({ ...folder, session: { hook: async () => {}, get: async () => ({}) } });
      const lines = await until(() => {
        const l = linesIn(join(dir, ".manta"));
        return l.length >= 3 && l;
      }, "three probe lines");
      assert.deepEqual(lines.map((l) => l.plugin).sort(), ["manta", "manta.claude-max", "manta.optimizer"]);
      for (const l of lines) assert.deepEqual([l.moduleGen, l.directory], [1, "/work/probe-wiring"]);
    } finally {
      if (prev === undefined) delete process.env.MANTA_STATE_HOME;
      else process.env.MANTA_STATE_HOME = prev;
    }
  });
});
