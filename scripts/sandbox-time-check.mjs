#!/usr/bin/env node
// The sandbox time report's figures on this box's own store, read by the product's own code: read-only, without the 30-day limit, no
// file written, totals only. `node scripts/sandbox-time-check.mjs [--until <ms>]` (`--until`: as the store stood then).
import { openStoreReader, storeFile } from "../src/coordinator/store/readers.mjs";
import { sandboxTimeSummary } from "../src/server/sandboxTime/task.mjs";

const at = process.argv.indexOf("--until");
const until = at === -1 ? undefined : Number(process.argv[at + 1]);
if (until !== undefined && !Number.isFinite(until)) throw new Error("--until needs a time in milliseconds");
const path = storeFile();
if (!path) throw new Error("there is no coordinator store on this box");

const started = performance.now();
const db = openStoreReader(path, { abandoned: true });
let tasks;
try {
  ({ tasks } = sandboxTimeSummary(db, { file: null, now: until ?? Date.now(), until, keepMs: null, budgetMs: Infinity }));
} finally {
  db.close();
}
const ms = {};
for (const t of tasks) for (const [kind, n] of Object.entries(t.ms)) ms[kind] = (ms[kind] ?? 0) + n;
const total = Object.values(ms).reduce((a, b) => a + b, 0);

console.log(`Tasks: ${tasks.length}`);
console.log(`Active hours: ${(total / 3_600_000).toFixed(1)}`);
for (const [kind, n] of Object.entries(ms).sort((a, b) => b[1] - a[1])) console.log(`${kind}: ${((100 * n) / total).toFixed(1)}%`);
console.log(`Read in ${((performance.now() - started) / 1000).toFixed(1)} s`);
