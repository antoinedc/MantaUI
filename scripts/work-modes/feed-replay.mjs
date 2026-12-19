#!/usr/bin/env node
// Replay of the project feed (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §3) over a COPY of the box's request store: what `work:project`
// would answer for a project today (Earlier / Now / Next, the summary line), and how long each read takes cold and from cache. Nothing live is touched:
// pass a copy made with `sqlite3 -readonly ~/.manta/requests/state.sqlite ".backup <copy>"` (the replay creates the run table in the COPY and backfills it
// from the job records, as the box does at its first boot of this version, when the copy has none).
//
//   node scripts/work-modes/feed-replay.mjs <request-store-copy.sqlite> <delegate-jobs.json> <project> [--now <ms>] [--looked <ms>] [--routines <routines.json>] [--agents <dir>] [--json]
//
// What it can't know offline, and says so: the activity line of a running job (it is in the box's memory), the project of a routine (it takes the routines
// whose folder is named like the project), an agent's configured model (it reads `model:` from each agent.md under --agents, default ~/.manta/agents).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createRunBinder } from "../../src/server/work/runItem.mjs";
import { backfillEventProjects } from "../../src/server/work/schema.mjs";
import { createWorkFeed } from "../../src/server/work/feed.mjs";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null; };
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--") && argv[i - 1] !== "--json"));
if (positional.length < 3) {
  console.error("usage: feed-replay.mjs <request-store-copy.sqlite> <delegate-jobs.json> <project> [--now <ms>] [--looked <ms>] [--routines <routines.json>] [--agents <dir>] [--json]");
  process.exit(2);
}
const [storePath, jobsPath, project] = positional;
const now = Number(flag("now")) || Date.now();
const looked = flag("looked") ? Number(flag("looked")) : null;

const store = createRequestStore({ path: storePath, now: () => now });
const handle = store.trackerHandle();
const parsed = JSON.parse(readFileSync(jobsPath, "utf8"));
const records = Array.isArray(parsed) ? parsed : parsed.jobs ?? [];
let backfilled = null;
if (!Number(handle.get("SELECT COUNT(*) AS n FROM item_run").n)) {
  backfilled = createRunBinder({ seam: { ...handle, tx: handle.tx }, now: () => now }).backfill(records);
}

backfilled = { ...backfilled, eventsGivenTheirProject: backfillEventProjects(handle, { now }) }; // (what the box does at boot)
const agentsDir = flag("agents") ?? join(homedir(), ".manta", "agents");
const models = {};
if (existsSync(agentsDir)) {
  for (const slug of readdirSync(agentsDir)) {
    const file = join(agentsDir, slug, "agent.md");
    if (existsSync(file)) models[slug] = /^model:\s*(.+)$/m.exec(readFileSync(file, "utf8").split("\n---")[0])?.[1]?.trim() ?? null;
  }
}
const routinesPath = flag("routines");
const scheduled = [];
if (routinesPath && existsSync(routinesPath)) {
  for (const r of JSON.parse(readFileSync(routinesPath, "utf8")).routines ?? []) {
    if (r.enabled !== false && r.nextRunAt && project.startsWith(`${String(r.directory ?? "").split("/").pop()}-`)) scheduled.push({ project, id: r.id, name: r.name, nextAt: r.nextRunAt });
  }
}

const feed = createWorkFeed({ handle, versionOf: () => 0, now: () => now, lastLooked: () => looked, scheduled: async () => scheduled, agentModels: async () => models });
const timed = async (fn) => { const t = performance.now(); const out = await fn(); return [out, Number((performance.now() - t).toFixed(2))]; };
const [first, coldMs] = await timed(() => feed.project({ project }));
const [, cachedMs] = await timed(() => feed.project({ project }));
const [activity, activityMs] = await timed(() => feed.activity({ project, after: first.earlier?.since ?? now - 86_400_000, limit: 100 }));

// the sentence the client builds from `earlier` (round 6 §2): counts on one line, names on the next
const clock = (ms) => new Date(ms).toISOString().slice(11, 16);
const summary = (e) => {
  if (!e) return null;
  const c = e.counts;
  const parts = [`Since ${clock(e.since)}`];
  if (c.shipped) parts.push(`${c.shipped} shipped`);
  if (c.checks) parts.push(`${c.checks} checks ran`);
  if (c.decisions) parts.push(`${c.decisions} decisions`);
  if (c.failed) parts.push(`${c.failed} didn't finish${c.failedThenPassed ? `, ${c.failedThenPassed} then passed` : ""}`);
  const label = { shipped: "Shipped", checks: "Checks", decisions: "Decided", failed: "Didn't finish" }[e.names?.kind];
  const names = e.names ? `${label} ${e.names.items.map((i) => `#${i.number} ${i.title}`).join(", ")}${e.names.more ? ` and ${e.names.more} more` : ""}` : null;
  return { line1: parts.join(" · "), line2: names };
};
const countBy = (rows, key) => rows.reduce((o, r) => ({ ...o, [r[key]]: (o[r[key]] ?? 0) + 1 }), {});
const result = {
  project, at: new Date(now).toISOString(), backfilled,
  earlier: first.earlier && { since: new Date(first.earlier.since).toISOString(), counts: first.earlier.counts, total: first.earlier.total, names: first.earlier.names && { kind: first.earlier.names.kind, shown: first.earlier.names.items.length, more: first.earlier.names.more } },
  summary: summary(first.earlier),
  now: { rows: first.now.length, runs: first.now.reduce((n, r) => n + r.runs, 0), withModel: first.now.filter((r) => r.model).length, byAgent: countBy(first.now, "agent"), sample: first.now.slice(0, 3).map((r) => ({ number: r.number, title: r.title, agent: r.agent, model: r.model, step: r.step })) },
  next: { rows: first.next.length, byKind: countBy(first.next, "kind"), waits: first.next.filter((r) => r.kind === "wait"), queuedWithModel: first.next.filter((r) => r.kind === "queued" && r.model).length, queued: first.next.filter((r) => r.kind === "queued").length, scheduled: first.next.filter((r) => r.kind === "scheduled").length },
  activityRowsSinceBoundary: activity.rows.length, activityByKind: countBy(activity.rows, "kind"),
  readMs: { projectCold: coldMs, projectCached: cachedMs, activityCold: activityMs },
};
console.log(JSON.stringify(result, null, 2));
store.close();
