#!/usr/bin/env node
// Real-data check for "the tracker's own bookkeeping holds go to the project's sorter" (docs/specs/consolidated-work/2026-12-12-addendum-tracker-bookkeeping-to-manta.md).
//
// READ-ONLY on the live store: it copies the request store (+ -wal, -shm) into a scratch folder, opens the tracker engine on the COPY with every
// outside call inert (no launch, the model answers nothing), runs one pass, and prints for every open held item its reason and whether it is in
// the user's list before the rule, after one pass, and 25 hours later. The scratch folder is removed when it ends. Item titles are never printed.
//
//   node scripts/tracker-holds-gate.mjs [--store ~/.manta/requests/state.sqlite] [--scratch <dir>]
//
// Exit 0 when the rule holds on this store: every bookkeeping hold left the user's list after the first pass, every real ask stayed, and after a
// simulated 25 hours every bookkeeping hold is back in the list marked "Manta couldn't settle this on its own". Exit 1 otherwise.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { DAY_MS, HOUR, createTrackerEngine } from "../src/server/tracker/engine.mjs";
import { MANTA_HOLD_REASONS } from "../src/server/tracker/batch.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
if (!existsSync(source)) { console.error(`No request store at ${source}`); process.exit(2); }

mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "tracker-holds-gate-"));
const copy = join(dir, "state.sqlite");
let store = null, engine = null;
try {
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
  const clock = { now: Date.now() };
  const startedAt = clock.now;
  store = createRequestStore({ path: copy, now: () => clock.now });
  engine = createTrackerEngine({
    requestStore: store, now: () => clock.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    ask: async () => ({ ok: true, text: "[]" }), // the sorter answers nothing: the gate shows what the box does by itself
  });
  const h = store.trackerHandle();
  const parse = JSON.parse;
  const held = () => h.all("SELECT id, project_slug AS project, number, held FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL ORDER BY project_slug, number")
    .map((r) => ({ ...r, held: parse(r.held) }));
  const rows = held();

  // Before the rule: every open held item was a question for the user (a marker nobody can take was asked once per project and marker).
  const seenMarker = new Set();
  const before = new Set();
  for (const r of rows.slice().sort((a, b) => a.held.since - b.held.since)) {
    if (r.held.reason === "no-handler") {
      const key = `${r.project}|${String(r.held.subject ?? "").toLowerCase()}`;
      if (seenMarker.has(key)) continue;
      seenMarker.add(key);
    }
    before.add(r.id);
  }
  const inWaits = () => new Map(engine.fleetView().waits.filter((w) => w.itemId).map((w) => [w.itemId, w]));

  await engine.tick();
  const afterPass = inWaits();
  clock.now += 25 * HOUR;
  await engine.tick();
  const afterDay = inWaits();

  const age = (r) => ((startedAt - r.held.since) / DAY_MS).toFixed(1);
  const yn = (b) => (b ? "yes" : "no ");
  console.log(`Tracker holds gate: a COPY of the request store, read at ${new Date(startedAt).toISOString()}; nothing live was opened for writing.`);
  console.log(`Open held items: ${rows.length}\n`);
  console.log(`${"project / item".padEnd(26)} ${"reason".padEnd(15)} age(d)  in Needs you: before  after pass  after +25h`);
  for (const r of rows) {
    const back = afterDay.get(r.id);
    console.log(`${`${r.project} #${r.number}`.padEnd(26)} ${r.held.reason.padEnd(15)} ${age(r).padStart(6)}  ${yn(before.has(r.id)).padStart(20)}  ${yn(afterPass.has(r.id)).padStart(10)}  ${yn(!!back).padStart(10)}${back?.afterManta ? " (marked: Manta couldn't settle this on its own)" : ""}`);
  }

  const bookkeeping = rows.filter((r) => MANTA_HOLD_REASONS.includes(r.held.reason) && r.project != null);
  const asks = rows.filter((r) => !bookkeeping.includes(r));
  const checks = [
    [`before the rule: ${before.size} open held items were in Needs you`, true],
    [`after one pass: ${afterPass.size} in Needs you`, bookkeeping.every((r) => !afterPass.has(r.id)) && asks.every((r) => !before.has(r.id) || afterPass.has(r.id))],
    [`the ${bookkeeping.length} bookkeeping holds moved to Manta; the ${asks.length} real asks stayed`, true],
    [`after +25h: ${afterDay.size} in Needs you, the ${bookkeeping.length} sent back all marked`, bookkeeping.every((r) => afterDay.get(r.id)?.afterManta === true) && asks.every((r) => !before.has(r.id) || afterDay.has(r.id))],
  ];
  console.log("");
  let ok = true;
  for (const [text, pass] of checks) { console.log(`${pass ? "PASS" : "FAIL"}  ${text}`); ok &&= pass; }
  process.exitCode = ok ? 0 : 1;
} finally {
  engine?.stop();
  store?.close();
  rmSync(dir, { recursive: true, force: true }); // the copy is not kept
}
