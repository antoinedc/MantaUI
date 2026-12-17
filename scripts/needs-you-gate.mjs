#!/usr/bin/env node
// Real-data check for "Needs you holds only what the user must answer, and clears itself" (docs/superpowers/specs/2026-12-17-needs-you-signal.md, AC9).
//
// READ-ONLY on the live store: it copies the request store (+ -wal, -shm) into a scratch folder, opens the tracker engine on the COPY with every outside call
// inert (no launch, the model answers nothing, the lead chat is a recorder), runs one pass, and compares it with the Needs-you snapshot taken before
// (`agents:needs-you`'s `itemWaits`). The scratch folder is removed when it ends. Item titles are never printed.
//
//   node scripts/needs-you-gate.mjs --snapshot <needs-you.json> [--expect scripts/needs-you-gate.expect-2026-12-17.json] [--store ~/.manta/requests/state.sqlite] [--scratch <dir>]
//
// `--snapshot` is the live `agents:needs-you` result (or its `result`): every entry of `itemWaits` is one hold the user saw. After one pass each is exactly one of:
//   lead     its hold is now the project's lead's (`manta.leadAt`) and the lead chat was told; `stays`: still in Needs you; `lapsed`: the hold is gone with a recorded
//   `answered {by:"facts"}`. Anything else (a hold that vanished with no move and no lapse) fails the gate.
// `--expect` is `{ "<project> #<n>": "lead" | "stays" | "lapsed" }` (the project is the part of its slug before the first dash): the outcome each named item must have.
// It also reports the posts (one per project, with how many items each lists) and checks that every answer the user gave that went to the sorter (which could
// not carry it out) within the last 7 days is named in its project's post.
// Exit 0 when every check passes, 1 otherwise.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { DAY_MS, createTrackerEngine } from "../src/server/tracker/engine.mjs";
import { LEAD_HOLD_REASONS, MANTA_HOLD_REASONS } from "../src/server/tracker/batch.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
const snapshotFile = arg("--snapshot", null);
const expectFile = arg("--expect", null);
if (!snapshotFile) { console.error("Name the Needs-you snapshot: --snapshot <json>"); process.exit(2); }
if (!existsSync(source)) { console.error(`No request store at ${source}`); process.exit(2); }
const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8"));
const waitsBefore = (snapshot.result ?? snapshot).itemWaits ?? [];
const expected = expectFile ? JSON.parse(readFileSync(expectFile, "utf8")) : null;

mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "needs-you-gate-"));
const copy = join(dir, "state.sqlite");
let store = null, engine = null;
try {
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
  const startedAt = Date.now();
  store = createRequestStore({ path: copy, now: () => startedAt });
  const posts = [];
  engine = createTrackerEngine({
    requestStore: store, now: () => startedAt, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
    ask: async () => ({ ok: false, code: "budget" }), // no model: what the box does by itself
    postToManta: async (post) => { posts.push(post); return { ok: true }; }, // the lead chat is a recorder
  });
  const h = store.trackerHandle();
  const projectOf = (slug) => String(slug).split("-")[0];
  const keyOf = (w) => `${projectOf(w.project)} #${w.number}`;
  const rowOf = (id) => h.get("SELECT id, project_slug AS project, number, state_category AS state, held FROM item WHERE id=?", id);

  await engine.tick();

  const stillAsked = new Set(engine.fleetView().waits.filter((w) => w.itemId).map((w) => w.itemId));
  const lapsedIds = new Set(h.all("SELECT item_id FROM item_event WHERE kind='answered' AND json_extract(data,'$.by')='facts' AND at>=?", startedAt).map((r) => r.item_id));
  const outcomes = new Map();
  for (const w of waitsBefore) {
    const row = rowOf(w.itemId);
    const held = row?.held ? JSON.parse(row.held) : null;
    let outcome = "vanished";
    if (stillAsked.has(w.itemId)) outcome = "stays";
    else if (held && held.manta?.leadAt && LEAD_HOLD_REASONS.includes(held.reason)) outcome = "lead";
    else if (lapsedIds.has(w.itemId)) outcome = "lapsed";
    outcomes.set(w.itemId, { outcome, held, row });
  }
  const count = (which) => waitsBefore.filter((w) => outcomes.get(w.itemId).outcome === which);
  const moved = count("lead");
  const kindOf = (w) => (MANTA_HOLD_REASONS.includes(outcomes.get(w.itemId).held?.reason) ? "bookkeeping" : "failure");
  console.log(`Needs-you gate: a COPY of the request store, read at ${new Date(startedAt).toISOString()}; nothing live was opened for writing.`);
  console.log(`Needs you before: ${waitsBefore.length} (${Object.entries(waitsBefore.reduce((m, w) => ({ ...m, [w.reason]: (m[w.reason] ?? 0) + 1 }), {})).map(([r, n]) => `${r} ${n}`).join(", ")})`);
  console.log(`Needs you after one pass: ${waitsBefore.length - moved.length - count("lapsed").length - count("vanished").length} of them still asked (${engine.fleetView().waits.length} entries in all)`);
  console.log(`Moved to the lead: ${moved.length} (${moved.filter((w) => kindOf(w) === "bookkeeping").length} bookkeeping, ${moved.filter((w) => kindOf(w) === "failure").length} task failures); lapsed: ${count("lapsed").length}; vanished unexplained: ${count("vanished").length}`);

  console.log("\nPosts to the lead chats (one per project):");
  const perProject = {};
  for (const w of moved) perProject[projectOf(w.project)] = (perProject[projectOf(w.project)] ?? 0) + 1;
  const postOf = (project) => posts.filter((p) => projectOf(p.project) === project);
  for (const [project, n] of Object.entries(perProject).sort()) console.log(`  ${project.padEnd(10)} ${postOf(project).length} post, ${n} items`);

  // answers the user gave that went to the sorter within the last 7 days: named in the post, in the lead's reach
  const unapplied = moved.filter((w) => h.get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(actor,'$.kind')='you' AND json_extract(data,'$.route')='sorter' AND json_extract(data,'$.dismissed') IS NULL AND at>?", w.itemId, startedAt - 7 * DAY_MS));
  const named = unapplied.filter((w) => postOf(projectOf(w.project)).some((p) => new RegExp(`#${w.number} [^\\n]*You answered`).test(p.text)));
  console.log(`\nAnswers the user gave that the sorter couldn't carry out (last 7 days): ${unapplied.length}; named in their post: ${named.length}`);

  const misses = [];
  for (const [key, want] of Object.entries(expected ?? {})) {
    if (key.startsWith("_")) continue;
    const w = waitsBefore.find((x) => keyOf(x) === key);
    if (!w) misses.push(`${key}: expected ${want}, but it was not in the snapshot`);
    else if (outcomes.get(w.itemId).outcome !== want) misses.push(`${key}: expected ${want}, got ${outcomes.get(w.itemId).outcome}`);
  }
  const stays = count("stays");
  const checks = [
    [`every hold that left Needs you moved to the lead or has a recorded lapse (${moved.length + count("lapsed").length}; ${count("vanished").length} vanished unexplained)`, count("vanished").length === 0],
    ...(expected ? [[`the ${Object.keys(expected).filter((k) => !k.startsWith("_")).length} expected outcomes hold${misses.length ? ` (${misses.join("; ")})` : ""}`, misses.length === 0]] : []),
    [`Needs you: ${waitsBefore.length} -> ${stays.length}`, true],
    [`each project got exactly one post`, Object.keys(perProject).every((p) => postOf(p).length === 1)],
    [`every item moved is named in its project's post`, moved.every((w) => postOf(projectOf(w.project)).some((p) => p.text.includes(`#${w.number}`)))],
    [`every unapplied answer is named in its post`, named.length === unapplied.length],
    [`every post was made to a chat it may create (the project's lead chat)`, posts.every((p) => p.createChat === true && p.messageId)],
  ];
  console.log("");
  let ok = true;
  for (const [text, pass] of checks) { console.log(`${pass ? "PASS" : "FAIL"}  ${text}`); ok &&= pass; }
  console.log(`\nStill in Needs you (${stays.length}): ${stays.map(keyOf).sort().join(", ")}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  engine?.stop();
  store?.close();
  rmSync(dir, { recursive: true, force: true }); // the copy is not kept
}
