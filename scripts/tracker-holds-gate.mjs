#!/usr/bin/env node
// Real-data check for "the tracker's own bookkeeping holds go to the project's sorter" (docs/specs/consolidated-work/2026-12-12-addendum-tracker-bookkeeping-to-manta.md).
//
// READ-ONLY on the live store: it copies the request store (+ -wal, -shm) into a scratch folder, opens the tracker engine on the COPY with every
// outside call inert (no launch, the model answers nothing), runs one pass, and prints for every open held item its reason and whether it is in
// the user's list before the rule, after one pass, and 25 hours later. The scratch folder is removed when it ends. Item titles are never printed.
//
//   node scripts/tracker-holds-gate.mjs [--store ~/.manta/requests/state.sqlite] [--scratch <dir>] [--landed <json>] [--expect <json>]
//
// Second report (docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §A): the items whose hold is the USER's (Needs you) before and after one pass,
// each marked shipped / lapsed / back with the sorter / still the user's, and which of them are same-second boomerangs (an escalation written in the
// same second as the sorter's own answer: the old rule sent them to the user; the pass can't undo old data, the cleanup script does).
// `--landed <json>` is `{ "<commit sha>": true|false }`: the landed check's answers, worked out where the repositories are (the box this runs on may
// have none). Without it nothing lands and the shipping lines read "not checked".
//
// `--expect <json>` is `{ "<project> #<n>": "shipped" | "lapsed" | "stays" | "cleanup" }` (the project is the part of its slug before the first dash): the
// outcome each named item must have after the pass. `stays` = still the user's, `cleanup` = a same-second boomerang the pass can't undo (listed
// apart: the cleanup script gives it back to the sorter). Without it, the one rule is that a hold may only leave the list by shipping the item or
// by a recorded answer (`answered` by the facts or the re-check with its reason, or by the user in Needs you): any other vanished hold fails the gate.
//
// Exit 0 when the rule holds on this store: every bookkeeping hold left the user's list after the first pass, every real ask stayed, and after a
// simulated 25 hours every bookkeeping hold is back in the list marked "Manta couldn't settle this on its own". Exit 1 otherwise.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { DAY_MS, HOUR, createTrackerEngine } from "../src/server/tracker/engine.mjs";
import { MANTA_HOLD_REASONS, holdIsForUser } from "../src/server/tracker/batch.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
const landedFile = arg("--landed", null);
const expectFile = arg("--expect", null);
const expected = expectFile ? JSON.parse(readFileSync(expectFile, "utf8")) : null;
const landedMap = landedFile ? JSON.parse(readFileSync(landedFile, "utf8")) : null;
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
    ...(landedMap ? { landed: async (_project, versions) => versions.length > 0 && versions.every((v) => landedMap[v.commitSha] === true) } : {}),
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
  // the user's own holds before the pass (a real ask, or a bookkeeping hold the sorter had its day with)
  const userRows = rows.filter((r) => holdIsForUser(r.held));
  const sameSecondBoomerang = (id) => {
    const esc = h.all("SELECT at FROM item_event WHERE item_id=? AND kind='held-escalated' AND json_extract(data,'$.reason')='label-repeat'", id);
    const answers = h.all("SELECT at FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(data,'$.by')='sorter'", id); // any reason: the pick of a stalled item can be the third repeat
    return esc.some((e) => answers.some((a) => Math.floor(a.at / 1000) === Math.floor(e.at / 1000)));
  };
  const boomerang = new Set(userRows.filter((r) => sameSecondBoomerang(r.id)).map((r) => r.id));
  const inWaits = () => new Map(engine.fleetView().waits.filter((w) => w.itemId).map((w) => [w.itemId, w]));

  await engine.tick();
  const afterPass = inWaits();
  const itemAfter = new Map(h.all("SELECT id, state_category AS state, held FROM item").map((r) => [r.id, { state: r.state, held: r.held ? parse(r.held) : null }]));
  const lapsedIds = new Set(h.all("SELECT item_id FROM item_event WHERE kind='answered' AND json_extract(data,'$.by')='facts'").map((r) => r.item_id));
  clock.now += 25 * HOUR;
  await engine.tick();
  const afterDay = inWaits();
  const goneAfterDay = new Map(h.all("SELECT id, state_category AS state, held FROM item").map((r) => [r.id, r.state === "done" || !r.held]));

  const age = (r) => ((startedAt - r.held.since) / DAY_MS).toFixed(1);
  const yn = (b) => (b ? "yes" : "no ");
  console.log(`Tracker holds gate: a COPY of the request store, read at ${new Date(startedAt).toISOString()}; nothing live was opened for writing.`);
  console.log(`Open held items: ${rows.length}\n`);
  console.log(`${"project / item".padEnd(26)} ${"reason".padEnd(15)} age(d)  in Needs you: before  after pass  after +25h`);
  for (const r of rows) {
    const back = afterDay.get(r.id);
    console.log(`${`${r.project} #${r.number}`.padEnd(26)} ${r.held.reason.padEnd(15)} ${age(r).padStart(6)}  ${yn(before.has(r.id)).padStart(20)}  ${yn(afterPass.has(r.id)).padStart(10)}  ${yn(!!back).padStart(10)}${back?.afterManta ? " (marked: Manta couldn't settle this on its own)" : ""}`);
  }

  console.log(`\nUser holds (Needs you) before the pass: ${userRows.length}${landedMap ? "" : "   (no --landed file: shipping is not checked)"}`);
  console.log(`${"project / item".padEnd(26)} ${"reason".padEnd(15)} after one pass`);
  const lapsedWhy = new Map(h.all("SELECT item_id, data FROM item_event WHERE kind='answered' AND json_extract(data,'$.by') IN ('facts','recheck','you') ORDER BY seq").map((r) => [r.item_id, parse(r.data).why ?? `answered by ${parse(r.data).by}`]));
  const shippedIds = new Set(h.all("SELECT item_id FROM item_event WHERE kind='shipped'").map((r) => r.item_id));
  // one outcome per item: shipped | lapsed | sorter | cleanup | stays | vanished (gone with no shipping and no recorded lapse)
  const outcomeOf = (r) => {
    const a = itemAfter.get(r.id);
    if (a.state === "done") return shippedIds.has(r.id) ? "shipped" : "vanished";
    if (!a.held) return lapsedWhy.has(r.id) ? "lapsed" : "vanished";
    if (!holdIsForUser(a.held)) return "sorter";
    return boomerang.has(r.id) ? "cleanup" : "stays";
  };
  const outcomes = new Map(userRows.map((r) => [r.id, outcomeOf(r)]));
  const WORDS = { shipped: "SHIPPED", lapsed: "LAPSED", sorter: "back with the sorter", cleanup: "still the user's: same-second boomerang, planned cleanup", stays: "still the user's", vanished: "VANISHED with no shipping and no recorded lapse" };
  for (const r of userRows) console.log(`${`${r.project} #${r.number}`.padEnd(26)} ${r.held.reason.padEnd(15)} ${WORDS[outcomes.get(r.id)]}${outcomes.get(r.id) === "lapsed" ? ` (${lapsedWhy.get(r.id)})` : ""}`);
  const keyOf = (r) => `${r.project.split("-")[0]} #${r.number}`;
  const misses = [];
  for (const [key, want] of Object.entries(expected ?? {})) {
    if (key.startsWith("_")) continue;
    const r = userRows.find((x) => keyOf(x) === key);
    if (!r) misses.push(`${key}: expected ${want}, but it is not a user hold on this store`);
    else if (outcomes.get(r.id) !== want) misses.push(`${key}: expected ${want}, got ${outcomes.get(r.id)}`);
  }
  const cleanup = userRows.filter((r) => outcomes.get(r.id) === "cleanup");
  console.log(`\nPlanned cleanup (same-second boomerangs, still the user's until the cleanup script runs): ${cleanup.map(keyOf).join(", ") || "none"}`);
  const vanished = userRows.filter((r) => outcomes.get(r.id) === "vanished");

  const bookkeeping = rows.filter((r) => MANTA_HOLD_REASONS.includes(r.held.reason) && r.project != null);
  const asks = rows.filter((r) => !bookkeeping.includes(r));
  // a hold the work overtook (shipped, lapsed) is gone, which is the rule working: only the ones still held are judged below
  const gone = (r) => { const a = itemAfter.get(r.id); return a.state === "done" || !a.held; };
  const fresh = bookkeeping.filter((r) => !holdIsForUser(r.held) && !gone(r)); // not yet sent back to the user by an earlier day
  const checks = [
    [`every user hold that left the list shipped its item or has a recorded lapse (${userRows.filter((r) => ["shipped", "lapsed"].includes(outcomes.get(r.id))).length} did; ${vanished.length} vanished unexplained)`, vanished.length === 0],
    ...(expected ? [[`the ${Object.keys(expected).filter((k) => !k.startsWith("_")).length} expected outcomes hold${misses.length ? ` (${misses.join("; ")})` : ""}`, misses.length === 0]] : []),
    [`before the rule: ${before.size} open held items were in Needs you`, true],
    [`after one pass: ${afterPass.size} in Needs you`, fresh.every((r) => !afterPass.has(r.id)) && asks.every((r) => !before.has(r.id) || gone(r) || afterPass.has(r.id))],
    [`the ${fresh.length} bookkeeping holds still with Manta; the ${asks.length} real asks stayed (or were overtaken by the work)`, true],
    [`after +25h: ${afterDay.size} in Needs you, the ${fresh.length} bookkeeping holds still held were sent back, all marked (or overtaken by the work)`, fresh.every((r) => afterDay.get(r.id)?.afterManta === true || goneAfterDay.get(r.id)) && asks.every((r) => !before.has(r.id) || goneAfterDay.get(r.id) || afterDay.has(r.id))],
  ];
  console.log("");
  let ok = true;
  for (const [text, pass] of checks) { console.log(`${pass ? "PASS" : "FAIL"}  ${text}`); ok &&= pass; }
  const unmarked = fresh.filter((r) => afterDay.get(r.id)?.afterManta !== true && !goneAfterDay.get(r.id));
  if (unmarked.length) console.log(`      not marked after +25h: ${unmarked.map((r) => `${r.project} #${r.number} (${r.held.reason}; ${itemAfter.get(r.id).state}, ${afterDay.has(r.id) ? "in Needs you" : "not in Needs you"})`).join(", ")}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  engine?.stop();
  store?.close();
  rmSync(dir, { recursive: true, force: true }); // the copy is not kept
}
