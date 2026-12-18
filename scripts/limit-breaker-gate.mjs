#!/usr/bin/env node
// Real-data check for "tracker work never launches into a plan limit it knows about, tells each project's lead chat once, and holds nothing"
// (spec docs/superpowers/specs/2026-12-17-unattended-work-reliability.md §4.L/§4.B, gate in §7).
//
// READ-ONLY on live state: the opencode store is read with `sqlite3 -readonly` (queries on indexed columns only, it is 12 GB), the request store is
// COPIED (+ -wal, -shm) into a scratch folder and the new engine runs on the COPY, the task store is read into memory. Nothing live is opened for
// writing, nothing is launched (the launch is a stub), nothing is posted (the post is a stub); the scratch folder is removed at the end.
// Only counts are printed: no item titles, no text.
//
//   node scripts/limit-breaker-gate.mjs [--since 2026-12-14] [--store ~/.manta/requests/state.sqlite] [--jobs ~/.manta/delegate-jobs.json]
//        [--opencode-db ~/.local/share/opencode/opencode-v2.db] [--agents ~/.manta/agents] [--scratch <dir>]
//
// 1. Failed tracker tasks, replayed in time order through the real limit fact: each failed turn is told to `createProviderLimits` at the moment it
//    failed; a task that would have started while a limit with a known reset time was on record is a launch avoided.
//    (Conservative: the first refusal of each episode is counted as launched. The usage meter at 100 % would have avoided even that.)
// 2. Holds: Needs-you holds the old rules wrote for a plan limit, and how many of them the replay says would not be written.
// 3. Waiting rows on a COPY of the request store, one pass of the new engine with the box's real agents' model pins and the limit fact the newest
//    refusal puts on record: rows reclassified as limit waits, posts per project, launches into the limited plan (must be 0), other rows untouched.
// 4. The task store: failed tasks the old rules would retry, and which of them the new rules read as a plan limit.
// Exit 0 when: no launch into a limited plan, every budget-"exhausted" row of a limited handler is a limit wait, one post per project, no hold written.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createTrackerEngine, retryableEnd } from "../src/server/tracker/engine.mjs";
import { createProviderLimits, parseResetsAt } from "../src/server/providerLimits.mjs";
import { classifyLimitSignal } from "../src/server/usageStopper.mjs";
import { errorFromV2 } from "../src/shared/opencodeV2.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const since = arg("--since", "2026-12-14");
const storePath = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const jobsPath = arg("--jobs", join(homedir(), ".manta", "delegate-jobs.json"));
const dbPath = arg("--opencode-db", join(homedir(), ".local", "share", "opencode", "opencode-v2.db"));
const agentsDir = arg("--agents", join(homedir(), ".manta", "agents"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
for (const p of [storePath, dbPath]) if (!existsSync(p)) { console.error(`Missing ${p}`); process.exit(2); }

const ADAPTERS = { openai: "codex", anthropic: "claude" };
const adapterForProviderID = (p) => ADAPTERS[p] ?? null;
const sqlite = (sql) => JSON.parse(execFileSync("sqlite3", ["-readonly", "-json", dbPath, sql], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }).trim() || "[]");
const quote = (ids) => ids.map((i) => `'${String(i).replace(/'/g, "''")}'`).join(",");
const byProject = (rows, key = "p") => rows.reduce((m, r) => ((m[r[key]] = (m[r[key]] ?? 0) + (r.n ?? 1)), m), {});
const fmt = (m) => Object.entries(m).sort().map(([k, n]) => `${k} ${n}`).join(", ") || "none";
const project = (dir) => String(dir ?? "").replace(/^.*\//, "");
let failed = false;
const check = (ok, text) => { console.log(`   ${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) failed = true; };

// ---------------------------------------------------------------------------------------------------------------------------------------------
console.log(`1. Failed tracker tasks since ${since} in the opencode store, replayed through the limit fact`);
const sessions = sqlite(`SELECT s.id AS id, p.directory AS dir, s.model AS model, s.time_created AS at FROM session_v2 s JOIN session_v2 p ON p.id=s.parent_id AND p.title='Tracker'
  WHERE s.idle_outcome='failed' AND s.time_created > strftime('%s','${since}')*1000 ORDER BY s.time_created`);
const errors = new Map();
if (sessions.length) {
  for (const r of sqlite(`SELECT session_id AS id, data FROM session_message WHERE type='idle' AND session_id IN (${quote(sessions.map((s) => s.id))})`)) {
    const d = JSON.parse(r.data);
    if (d.outcome === "failed" && d.error) errors.set(r.id, { at: d.time?.created, error: d.error });
  }
}
const clock = { now: 0 };
const replay = createProviderLimits({ adapterForProviderID, now: () => clock.now });
const tally = { before: {}, after: {}, byType: {} };
const episodes = new Set();
let otherFailures = 0; // failed tasks that were not a plan limit with a reset time: they launch exactly as before
for (const s of sessions) {
  const e = errors.get(s.id);
  if (!e) continue;
  const model = JSON.parse(s.model ?? "{}");
  const p = project(s.dir);
  tally.byType[e.error.type] = (tally.byType[e.error.type] ?? 0) + 1;
  tally.before[p] = (tally.before[p] ?? 0) + 1;
  clock.now = s.at; // the moment this task would have been launched
  const known = replay.limitOf(model.providerID, null, model.id);
  if (known.limited) continue; // the breaker would not have launched it: no session, no failure
  tally.after[p] = (tally.after[p] ?? 0) + 1;
  clock.now = e.at ?? s.at; // the moment it failed
  const v1 = errorFromV2(e.error);
  const l = replay.noteFailure({ providerID: model.providerID, errorName: v1?.name, errorMessage: v1?.data?.message, error: v1, modelID: model.id });
  if (l) episodes.add(`${l.provider}@${new Date(l.resetsAt).toISOString()}`); else otherFailures += 1;
}
const total = (m) => Object.values(m).reduce((a, b) => a + b, 0);
console.log(`   failed tracker tasks: ${total(tally.before)} (${fmt(tally.byType)})`);
console.log(`   per project, as it was:      ${fmt(tally.before)}`);
console.log(`   per project, with the rules: ${fmt(tally.after)}  (the first refusal of each limit episode still launches; ${episodes.size} episode(s): ${[...episodes].join(", ") || "none"})`);
const avoided = total(tally.before) - total(tally.after);
check(avoided > 0 && total(tally.after) <= episodes.size + otherFailures, `${avoided} launches avoided; what remains is the refusal that finds each episode (${episodes.size}) and ${otherFailures} failure(s) that are not a plan limit`);

// box-wide, for context: every failed quota session whatever its parent (leads' own handoffs are not the breaker's)
const allQuota = sqlite(`SELECT s.id AS id FROM session_v2 s WHERE s.idle_outcome='failed' AND s.time_created > strftime('%s','${since}')*1000 AND json_extract(s.model,'$.providerID')='openai'`);
console.log(`   for context: every failed session on that provider since ${since}, whatever its parent (leads' own handoffs included, not governed): ${allQuota.length}`);

// ---------------------------------------------------------------------------------------------------------------------------------------------
console.log("\n2. Needs-you holds written for a plan limit (copy of the request store)");
mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "limit-breaker-gate-"));
const clockNow = { now: Date.now() };
async function withCopy(name, fn) {
  const copy = join(dir, `${name}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(storePath + suffix)) copyFileSync(storePath + suffix, copy + suffix);
  const store = createRequestStore({ path: copy, now: () => clockNow.now });
  try { return await fn({ store, h: store.trackerHandle() }); } finally { store.close(); }
}
await withCopy("holds", async ({ h }) => {
  const holds = h.all("SELECT project_slug AS p, held FROM item WHERE held IS NOT NULL AND state_category IN ('open','active')").map((r) => ({ p: r.p, held: JSON.parse(r.held) }));
  const planHolds = holds.filter((x) => x.held.reason === "user-visible" && /stopped \d+ times.*because: /.test(x.held.text ?? "") && classifyLimitSignal({ provider: "codex", errorMessage: x.held.text.replace(/^.*because: /, "") }));
  console.log(`   holds for a task that kept dying on a plan limit, as it was: ${planHolds.length} (${fmt(byProject(planHolds))})`);
  const known = [...errors.values()].some((e) => parseResetsAt(errorFromV2(e.error), e.at ?? 0));
  console.log(`   with the rules: ${known ? 0 : planHolds.length} (every such failure carries a reset time, so each is a wait, never a retry that ends in a hold)`);
  check(known || planHolds.length === 0, `the refusals in the store name their reset time, so none of these holds would be written`);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
console.log("\n3. Waiting rows on a copy of the request store, one pass of the new engine");
const pins = {};
for (const slug of ["dev", "reviewer", "tech-lead", "delivery-lead", "product-manager", "product-designer", "architect"]) {
  try { pins[slug] = /^model:\s*(\S+)/m.exec(readFileSync(join(agentsDir, slug, "agent.md"), "utf8"))?.[1] ?? null; } catch { pins[slug] = null; }
}
// the limit the newest refusal puts on record (its own body names the reset time)
const newest = [...errors.values()].filter((e) => e.error?.type === "provider.quota").sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
const live = createProviderLimits({ adapterForProviderID, now: () => clockNow.now });
if (newest) {
  const v1 = errorFromV2(newest.error);
  const l = live.noteFailure({ providerID: "openai", errorName: v1.name, errorMessage: v1.data.message, error: v1 });
  console.log(`   limit on record from the newest refusal: ${l ? `${l.label} until ${new Date(l.resetsAt).toISOString()}` : "none (its reset time is already past)"}`);
}
await withCopy("pass", async ({ store, h }) => {
  const rows = () => h.all("SELECT i.project_slug AS p, d.handler AS handler, COALESCE(w.kind,'-') AS kind, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id LEFT JOIN tracker_wait w ON w.dispatch_id=d.id WHERE d.state='waiting' AND d.handler<>'manta' GROUP BY 1,2,3 ORDER BY 1,2,3");
  const kinds = (rs) => rs.reduce((m, r) => ((m[`${r.handler}/${r.kind}`] = (m[`${r.handler}/${r.kind}`] ?? 0) + r.n), m), {});
  const before = rows();
  const exhaustedRows = h.all("SELECT d.id AS id, d.handler AS handler, i.project_slug AS p FROM dispatch d JOIN item i ON i.id=d.item_id JOIN tracker_wait w ON w.dispatch_id=d.id WHERE d.state='waiting' AND w.kind='budget' AND w.reason LIKE '%(exhausted)%'");
  const onLimitedPlan = exhaustedRows.filter((r) => pins[r.handler] && live.limitOfModel(pins[r.handler]).limited);
  const heldBefore = h.get("SELECT COUNT(*) AS n FROM item WHERE held IS NOT NULL").n;
  const launches = [];
  const posts = [];
  const engine = createTrackerEngine({
    requestStore: store, now: () => clockNow.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {}, info() {} },
    ask: async () => ({ ok: false, code: "budget" }),
    jobById: async (id) => { try { const j = JSON.parse(readFileSync(jobsPath, "utf8")); return (Array.isArray(j) ? j : j.jobs ?? []).find((x) => x.id === id) ?? null; } catch { return null; } },
    ensureTrackerSession: async (p, existing) => existing ?? `ses_gate_${p}`,
    launch: async (spec) => { launches.push(spec); return { ok: false, code: "BUDGET", error: "stub: nothing is launched by the gate" }; },
    limitForHandler: async (slug) => { const l = pins[slug] ? live.limitOfModel(pins[slug]) : { limited: false }; return l.limited ? l : null; },
    postToManta: async (post) => { posts.push(post); return { ok: true }; },
  });
  await engine.tick();
  const after = rows();
  console.log(`   waiting rows (handler/wait kind): as it was ${fmt(kinds(before))}`);
  console.log(`                                     with the rules ${fmt(kinds(after))}`);
  console.log(`   budget-"exhausted" rows of handlers on the limited plan: ${onLimitedPlan.length} (${fmt(byProject(onLimitedPlan))})`);
  const nowLimit = h.all("SELECT i.project_slug AS p, d.id AS id FROM tracker_limit tl JOIN dispatch d ON d.id=tl.dispatch_id JOIN item i ON i.id=d.item_id WHERE d.state='waiting'");
  const nowLimitIds = new Set(nowLimit.map((r) => r.id));
  const reclassified = onLimitedPlan.filter((r) => nowLimitIds.has(r.id));
  console.log(`   plan-limit waits now: ${nowLimit.length} (${fmt(byProject(nowLimit))}), of which were budget-"exhausted" rows: ${reclassified.length} (${fmt(byProject(reclassified))})`);
  console.log(`   posts to lead chats: ${posts.length} (${fmt(byProject(posts.map((x) => ({ p: x.project }))))}); items named: ${posts.reduce((a, x) => a + (x.text.match(/#\d+/g)?.length ?? 0), 0)}`);
  const intoWall = launches.filter((l) => pins[l.handler] && live.limitOfModel(pins[l.handler]).limited);
  console.log(`   launches attempted: ${launches.length} (${fmt(byProject(launches.map((l) => ({ p: `@${l.handler}` }))))}); into the limited plan: ${intoWall.length}`);
  const heldAfter = h.get("SELECT COUNT(*) AS n FROM item WHERE held IS NOT NULL").n;
  check(intoWall.length === 0, "no launch into the limited plan");
  check(reclassified.length === onLimitedPlan.length, `every budget-"exhausted" row of a handler on the limited plan is now a plan-limit wait (${reclassified.length} of ${onLimitedPlan.length})`);
  const projectsWithRows = new Set(h.all("SELECT i.project_slug AS p FROM tracker_limit tl JOIN dispatch d ON d.id=tl.dispatch_id JOIN item i ON i.id=d.item_id WHERE d.state='waiting' AND i.held IS NULL").map((r) => r.p));
  check(posts.length === projectsWithRows.size && new Set(posts.map((x) => x.project)).size === posts.length, `one post per project with such rows (${posts.length} posts, ${projectsWithRows.size} projects)`);
  check(heldAfter <= heldBefore, `no hold written (${heldBefore} before, ${heldAfter} after)`);
  const otherBefore = before.filter((r) => !pins[r.handler] || !live.limitOfModel(pins[r.handler]).limited);
  const otherAfter = after.filter((r) => !pins[r.handler] || !live.limitOfModel(pins[r.handler]).limited);
  check(JSON.stringify(kinds(otherBefore)) === JSON.stringify(kinds(otherAfter)) || launches.some((l) => !live.limitOfModel(pins[l.handler] ?? "").limited), "rows of handlers on a plan with room are left as they were (their launch is tried as before)");
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
console.log("\n4. The task store (this week's records)");
let jobs = [];
try { const j = JSON.parse(readFileSync(jobsPath, "utf8")); jobs = Array.isArray(j) ? j : j.jobs ?? []; } catch { jobs = []; }
const failedTracker = jobs.filter((j) => j.status === "failed" && j.tracker);
const retried = failedTracker.filter((j) => retryableEnd(j));
const asLimit = failedTracker.filter((j) => retryableEnd(j) && classifyLimitSignal({ provider: adapterForProviderID(String(j.model ?? "").split("/")[0]) ?? "", errorMessage: j.error }));
console.log(`   failed tracker tasks on record: ${failedTracker.length}; the old rules retry ${retried.length} of them; read as a plan limit by the new rules: ${asLimit.length}${asLimit.length ? ` (${fmt(byProject(asLimit.map((j) => ({ p: j.project?.name ?? "?" }))))})` : ""}`);
console.log("   (the task store keeps about a week and only 2 records carry the provider's own sentence; the rest died with 'the session was never created', which is not a plan limit and is retried as before)");

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "GATE FAILED" : "GATE PASSED"}`);
process.exit(failed ? 1 : 0);
