#!/usr/bin/env node
// bench-spawn-helper.mjs — how long `spawn("git", ["--version"])` blocks the calling thread, direct and through the spawn helper, in a
// process holding ~1.5 GB resident (B2 acceptance: direct p50 > 30 ms, through the helper p50 < 2 ms).
// Run it on a Freestyle VM, not on the dev box:  node scripts/bench-spawn-helper.mjs [GiB=1.5] [runs=40]
// Prints one JSON line. The blocked time is the synchronous part of the call (what the event loop waits for), as in spawnCounter.mjs.

import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { installSpawnHelper } from "../src/server/spawnHelper.mjs";

const gib = Number(process.argv[2] ?? 1.5);
const runs = Number(process.argv[3] ?? 40);
const real = createRequire(import.meta.url)("node:child_process");
const cp = { spawn: real.spawn, execFile: real.execFile };

const pct = (xs, q) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the helper starts while this process is still small, as it does at server boot
const helper = installSpawnHelper({ cp, log: () => {}, cleanupOnExit: true });
while (helper.status().state !== "ready") await sleep(20);

// fill this process: written pages count in RSS (a never-touched allocation would not)
const hold = Buffer.alloc(Math.round(gib * 2 ** 30), 1);
const rssGiB = process.memoryUsage().rss / 2 ** 30;

async function measure(spawnFn) {
  const blocked = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const child = spawnFn("git", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    blocked.push(performance.now() - t0);
    await new Promise((res, rej) => (child.on("close", res), child.on("error", rej)));
  }
  return { p50: +pct(blocked, 0.5).toFixed(2), p95: +pct(blocked, 0.95).toFixed(2), max: +Math.max(...blocked).toFixed(2) };
}

const direct = await measure(real.spawn);
const proxied = await measure((...a) => cp.spawn(...a));
const before = helper.status().proxied;
helper.stop();
console.log(JSON.stringify({ uv: process.versions.uv, node: process.version, rssGiB: +rssGiB.toFixed(2), runs, directMs: direct, helperMs: proxied, proxiedCalls: before, heldBytes: hold.length }));
