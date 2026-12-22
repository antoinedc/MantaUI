#!/usr/bin/env node
// tracker-pass-gate.mjs — how long one tracker pass takes on a copy of a real request store, and which statements take it.
//
// A pass runs on the server's main thread, so every second it takes is a second nothing else is answered (spec
// docs/superpowers/specs/2026-12-20-fix-design-tracker-pass-freeze.md). This opens a COPY of the store through the real store open (so the schema
// seam runs, indexes included), builds the tracker engine with every dependency stubbed (nothing is launched, asked or read from opencode), times three passes
// and prints the slowest statements with their query plans. Exit 1 when the slowest pass is over the limit.
//
// Usage: node scripts/tracker-pass-gate.mjs <copy of state.sqlite> [--max-pass-ms=500] [--drop-index]
//   --drop-index  drops `item_event_item_kind` from the copy first: the cost of a pass before that index existed.
// Take the copy first, never point this at the live file (it writes to its copy: a pass settles what is due):
//   sqlite3 "file:$HOME/.manta/requests/state.sqlite?mode=ro" ".backup /tmp/state-copy.sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const source = args.find((a) => !a.startsWith("--"));
const maxPassMs = Number(args.find((a) => a.startsWith("--max-pass-ms="))?.split("=")[1] ?? 500);
if (!source) {
  process.stderr.write("usage: node scripts/tracker-pass-gate.mjs <copy of state.sqlite> [--max-pass-ms=500] [--drop-index]\n");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "manta-tracker-gate-"));
// The copy is ~100 MB: remove it however the process ends (normal end, a throw, process.exit, Ctrl-C / kill). Only SIGKILL can leave it behind.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) process.on(signal, () => process.exit(code));
process.env.MANTA_STATE_HOME = dir; // before any server module loads: nothing here may touch the box's own state
const path = join(dir, "state.sqlite");
copyFileSync(source, path); // the file only: a copy taken with `.backup` has no WAL of its own

const { createRequestStore } = await import("../src/server/requests/store.mjs");
const { createTrackerEngine } = await import("../src/server/tracker/engine.mjs");
const { planOf } = await import("../src/server/work/queryPlan.mjs");

const store = createRequestStore({ path });
const base = store.trackerHandle();
if (args.includes("--drop-index")) base.run("DROP INDEX IF EXISTS item_event_item_kind");
const count = (sql) => Number(base.get(sql).n);
process.stdout.write(`store: ${count("SELECT COUNT(*) AS n FROM item")} items, ${count("SELECT COUNT(*) AS n FROM item_event")} events, ${count("SELECT COUNT(*) AS n FROM dispatch WHERE state='ended'")} ended dispatches` +
  `${args.includes("--drop-index") ? " (index item_event_item_kind dropped)" : ""}\n`);

const spent = new Map(); // sql → { ms, calls }
const timed = (fn) => (sql, ...a) => {
  const t = performance.now();
  try { return fn(sql, ...a); } finally {
    const s = spent.get(sql) ?? { ms: 0, calls: 0 };
    s.ms += performance.now() - t; s.calls += 1; spent.set(sql, s);
  }
};
const engine = createTrackerEngine({
  requestStore: { ...store, trackerHandle: () => ({ ...base, get: timed(base.get), all: timed(base.all), run: timed(base.run) }) },
  setup: async () => ({ labels: [], rules: [] }), autoKick: false, landed: async () => false,
  setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: (m) => process.stdout.write(`  (engine) ${m}\n`) },
});

const passes = [];
for (let n = 1; n <= 3; n++) {
  spent.clear();
  const t = performance.now();
  await engine.tick();
  passes.push(performance.now() - t);
  process.stdout.write(`pass ${n}: ${Math.round(passes[n - 1])} ms\n`);
}
// the statements of the last pass, slowest first
process.stdout.write("slowest statements of the last pass:\n");
for (const [sql, s] of [...spent].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8)) {
  process.stdout.write(`  ${s.ms.toFixed(1)} ms in ${s.calls} call(s): ${sql.replace(/\s+/g, " ").slice(0, 150)}\n`);
  if (/^\s*(SELECT|WITH)/i.test(sql)) for (const step of planOf(base, sql)) process.stdout.write(`      ${step}\n`);
}
engine.stop();
store.close();
const worst = Math.max(...passes);
process.stdout.write(`slowest pass ${Math.round(worst)} ms (limit ${maxPassMs} ms): ${worst <= maxPassMs ? "OK" : "TOO SLOW"}\n`);
process.exit(worst <= maxPassMs ? 0 : 1);
