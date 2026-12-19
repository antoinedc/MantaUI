#!/usr/bin/env node
// Replay of the project status rule (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §4) over today's REAL data, read-only.
//
//   node scripts/work-modes/status-replay.mjs [--store ~/.manta/requests/state.sqlite] [--jobs ~/.manta/delegate-jobs.json] [--projects ~/.manta/knowledge/projects.json] [--json]
//
// Nothing of the box is written: the request store is copied with `sqlite3 -readonly … .backup` into a temp folder and everything below runs on the copy
// (the run table is made there and filled with the W1 backfill, because the box doesn't have it yet); the job records are only read; the Needs-you read is
// one read-only call to the running server (`agents:needs-you`), the same the sidebar makes. A call that fails stops the replay: a status computed without
// the person's questions would be wrong.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createRunBinder } from "../../src/server/work/runItem.mjs";
import { createStatusReads } from "../../src/server/work/statusReads.mjs";
import { needsCountsOf } from "../../src/server/work/needsCounts.mjs";
import { statusSentence } from "../../src/shared/workWords.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const storePath = arg("--store", join(homedir(), ".manta/requests/state.sqlite"));
const jobsPath = arg("--jobs", join(homedir(), ".manta/delegate-jobs.json"));
const projectsPath = arg("--projects", join(homedir(), ".manta/knowledge/projects.json"));
const server = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";

async function needsYou() {
  const token = process.env.MANTA_BOX_TOKEN || JSON.parse(readFileSync(join(homedir(), ".manta/auth.json"), "utf8")).box_token;
  const res = await fetch(`${server}/rpc/agents%3Aneeds-you`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ args: [] }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`agents:needs-you refused (${res.status}): ${body.error ?? "no reason given"}`);
  return body.result;
}

const dir = mkdtempSync(join(tmpdir(), "status-replay-"));
try {
  const copy = join(dir, "state.sqlite");
  execFileSync("sqlite3", ["-readonly", storePath, `.backup '${copy}'`]);
  const parsed = JSON.parse(readFileSync(jobsPath, "utf8"));
  const records = Array.isArray(parsed) ? parsed : parsed.jobs ?? [];
  const store = createRequestStore({ path: copy });
  const h = store.trackerHandle();
  // the run table of the copy: the W1 backfill (a seam of the store's own statements is all it needs)
  const binder = createRunBinder({ seam: { get: h.get, all: h.all, run: h.run, tx: (fn) => h.tx(fn) } });
  const backfill = binder.backfill(records);
  const needs = needsCountsOf(await needsYou());
  const listed = JSON.parse(readFileSync(projectsPath, "utf8")).projects ?? [];
  const registry = Array.isArray(listed) ? listed : Object.values(listed);
  const names = registry.map((p) => ({ slug: p.slug, name: p.displayName || p.name || p.slug }));
  const reads = createStatusReads({
    handle: h, versions: { box: () => 0 }, now: Date.now,
    needs: { get: async () => ({ stamp: 1, counts: needs }) }, readyCounts: () => ({ byProject: {}, total: 0 }), projects: async () => names,
  });
  const home = await reads.home();
  const out = [];
  for (const p of home.projects) {
    const status = await reads.statusOf(p.slug);
    out.push({ slug: p.slug, name: p.name, status: p.status, rule: Object.fromEntries(status.rule.map((r) => [r.state, `${r.matched ? "✓" : "·"} ${JSON.stringify(r.counts)}`])), facts: p.facts, strip: p.strip.join(","), sentence: statusSentence(p.facts) });
  }
  const active = out.filter((p) => p.status !== "quiet" || p.facts.finishedSinceLook > 0 || p.strip.split(",").some((n) => n !== "0"));
  if (process.argv.includes("--json")) console.log(JSON.stringify({ backfill, needs, box: home.box, projects: out }, null, 2));
  else {
    console.log(`run table: ${backfill.rows} runs from ${records.length} job records · Needs-you: ${needs.total} (${JSON.stringify(needs.byProject)}) · projects: ${out.length}`);
    for (const p of out) {
      const quiet = !active.includes(p);
      console.log(`\n${p.slug.padEnd(24)} ${p.status.toUpperCase()}${quiet ? " (no recent activity)" : ""}`);
      if (quiet) continue;
      for (const [state, text] of Object.entries(p.rule)) console.log(`   ${state.padEnd(10)} ${text}`);
      console.log(`   facts: ${JSON.stringify(p.facts)}`);
      console.log(`   strip: ${p.strip}`);
      console.log(`   sentence: ${p.sentence}`);
      // the failed runs behind a Failed status, so the number can be checked by hand
      for (const f of h.all(`SELECT r.job_id, r.title, r.ended_at, r.agent, i.number, i.state_category FROM item_run r JOIN item i ON i.id=r.item_id WHERE r.project_slug=? AND r.status='failed' AND r.ended_at>=? AND NOT EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=r.item_id AND n.created_at>r.ended_at) AND NOT EXISTS (SELECT 1 FROM item x WHERE x.id=r.item_id AND x.held IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=r.item_id AND d.state IN ('waiting','claimed'))`, p.slug, Date.now() - 86_400_000)) {
        console.log(`   failed: #${f.number} (${f.state_category}) ${f.title} · ${f.agent} · ${new Date(f.ended_at).toISOString()}`);
      }
    }
    console.log(`\nbox sentence: ${statusSentence(home.box.facts)}`);
  }
  store.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
