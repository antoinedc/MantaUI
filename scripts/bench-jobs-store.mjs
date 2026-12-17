#!/usr/bin/env node
// Benchmark of the background-jobs store under the steady-state progress traffic of a busy box (spec
// docs/superpowers/specs/2026-12-17-send-responsiveness.md §4.4.2: delegate-jobs.json, 3.4 MB, rewritten ~17 times a minute, ~170 ms of
// frozen main thread each). Runs the REAL store code of a checkout against a store the size of the live one, in a throwaway state dir.
//
//   node scripts/bench-jobs-store.mjs [--root <checkout>] [--minutes 5] [--critical-per-min 0.5]
//
// `--root` picks which checkout's src/server/delegate.mjs is measured, so the same script gives the "before" (a checkout of the base
// commit) and the "after". Each simulated minute is the observed mix of 17 progress writes: 6 activity ticks (activity + model of every
// running job) and 11 progress reports (label), plus `--critical-per-min` changes that matter (a launch / an end: a full save either way).
// What it counts: renames of the main file and of the live file (every store write ends in one), reads of the main file, and how long the
// event loop was blocked (a 2 ms ticker: sum of the gaps over 20 ms, the longest gap, gaps over 50 ms). Simulated minutes run back to back.
import fsp from "node:fs/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
};
const root = resolve(arg("root", new URL("..", import.meta.url).pathname));
const minutes = Number(arg("minutes", "5"));
const criticalPerMin = Number(arg("critical-per-min", "0.5"));

const home = mkdtempSync(join(tmpdir(), "bench-jobs-"));
process.env.MANTA_STATE_HOME = home;
mkdirSync(join(home, ".manta"), { recursive: true });
const MAIN = join(home, ".manta", "delegate-jobs.json");
const LIVE = `${MAIN}.live`;

// ---- count the I/O of the store (before the code under test is imported) -------------------------------------------------------------
const io = { mainRenames: 0, liveRenames: 0, mainReads: 0, mainReadBytes: 0 };
const origRename = fsp.rename;
fsp.rename = async (from, to) => {
  if (to === MAIN) io.mainRenames++;
  else if (to === LIVE) io.liveRenames++;
  return origRename(from, to);
};
const origReadSync = fs.readFileSync;
fs.readFileSync = (p, ...rest) => {
  const out = origReadSync(p, ...rest);
  if (p === MAIN) {
    io.mainReads++;
    io.mainReadBytes += out.length;
  }
  return out;
};
const origReadFile = fsp.readFile;
fsp.readFile = async (p, ...rest) => {
  const out = await origReadFile(p, ...rest);
  if (p === MAIN) {
    io.mainReads++;
    io.mainReadBytes += out.length;
  }
  return out;
};
syncBuiltinESMExports();

const delegate = await import(pathToFileURL(join(root, "src/server/delegate.mjs")).href);
const { saveJobs, tickActivity, setJobLabel, repointJobSessions } = delegate;
const { defaultJobProgress } = await import(pathToFileURL(join(root, "src/server/jobProgressView.mjs")).href);

// ---- a store the size of the live one: 171 jobs, 12 running, 3.4 MB ------------------------------------------------------------------
const text = (n) => "lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27)).slice(0, n);
const RUNNING = 12;
const jobs = [];
for (let i = 0; i < RUNNING; i++) {
  jobs.push({
    id: `run${i}`, name: `run${i}`, status: "running", engine: "v2", origin: "delegate", completionOwner: "manta", childSessionID: `ses_run${i}`, parentSessionID: "ses_p", attempt: 1,
    createdAt: 1, startedAt: Date.now(), launchState: "running", baseCeilingMs: 4 * 3600_000, ceilingMs: 4 * 3600_000, extensions: [], ceilingWarnedFor: null, endReason: null,
    endedBlocked: false, lastProgressAt: null, activity: "starting", model: "anthropic/claude-a", prompt: text(9000), permission: [{ permission: "edit", pattern: "**", action: "allow" }],
    jobProgress: { ...defaultJobProgress(), checklist: Array.from({ length: 6 }, (_, k) => ({ text: `step ${k}`, status: "pending" })) },
  });
}
for (let i = 0; i < 159; i++) {
  jobs.push({ id: `done${i}`, name: `done${i}`, status: "done", engine: "v2", completionOwner: "manta", childSessionID: `ses_done${i}`, parentSessionID: "ses_p", attempt: 1, createdAt: 1, finishedAt: 2, prompt: text(6000), result: text(14000), jobProgress: defaultJobProgress() });
}
await saveJobs(jobs);
const storeBytes = statSync(MAIN).size;

// ---- the workload ---------------------------------------------------------------------------------------------------------------------
let blocked = 0;
let longest = 0;
let over50 = 0;
let last = performance.now();
const ticker = setInterval(() => {
  const now = performance.now();
  const gap = now - last;
  last = now;
  if (gap > 20) blocked += gap - 2;
  if (gap > 50) over50++;
  if (gap > longest) longest = gap;
}, 2);

const messages = (n) => async () => [{ info: { providerID: "anthropic", modelID: `model-${n}` }, parts: [] }];
Object.assign(io, { mainRenames: 0, liveRenames: 0, mainReads: 0, mainReadBytes: 0 });
const cpu0 = process.cpuUsage();
const t0 = performance.now();
let tick = 0;
let critical = 0;
let criticalDue = 0;
for (let minute = 0; minute < minutes; minute++) {
  for (let k = 0; k < 6; k++) await tickActivity({ listMessages: messages(++tick) });
  for (let k = 0; k < 11; k++) await setJobLabel(`run${(minute * 11 + k) % RUNNING}`, `report ${minute}.${k}`, {}, {});
  criticalDue += criticalPerMin;
  while (criticalDue >= 1) {
    criticalDue -= 1;
    critical++;
    await repointJobSessions({ fromSessionId: critical % 2 ? "ses_p" : "ses_q", toSessionId: critical % 2 ? "ses_q" : "ses_p", child: false }, {});
  }
}
const wallMs = performance.now() - t0;
await new Promise((r) => setTimeout(r, 30));
clearInterval(ticker);
const cpu = process.cpuUsage(cpu0);

const perMin = (n) => +(n / minutes).toFixed(2);
const result = {
  root,
  storeMB: +(storeBytes / 1e6).toFixed(2),
  minutes,
  progressWritesPerMin: 17,
  criticalPerMin,
  mainFileWritesPerMin: perMin(io.mainRenames),
  liveFileWritesPerMin: perMin(io.liveRenames),
  mainFileReadsPerMin: perMin(io.mainReads),
  mainFileReadMBPerMin: +(io.mainReadBytes / 1e6 / minutes).toFixed(1),
  blockedMsPerMin: Math.round(blocked / minutes),
  longestBlockMs: Math.round(longest),
  blocksOver50msPerMin: perMin(over50),
  cpuMsPerMin: Math.round((cpu.user + cpu.system) / 1000 / minutes),
  wallMsPerMin: Math.round(wallMs / minutes),
};
console.log(JSON.stringify(result, null, 2));
rmSync(home, { recursive: true, force: true });
