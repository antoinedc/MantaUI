#!/usr/bin/env node
// The real-data coverage check of the work-modes backend (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §8 A1.11, W7). It reports, over the last N days:
// the share of runs that have an item, which items filed for a task the closing rule would close and why the rest stay open (a dry run; the landed
// check only reads the repositories, apart from the one unreferenced object a squash probe makes), artifact counts by kind, every project's status, and the Overview (`work:project`) of one project (Envie by default).
//
//   node scripts/work-modes/coverage-gate.mjs [--days 7] [--project <slug>] [--no-needs] [--strict] [--json]
//     [--store ~/.manta/requests/state.sqlite] [--jobs ~/.manta/delegate-jobs.json] [--projects ~/.manta/knowledge/projects.json] [--routines ~/.manta/routines.json] [--questions ~/.manta/agents/.questions.json]
//
// SAFE ON THE BOX: it copies first and never writes a live store. The request store is read through a read-only connection into a temp folder, the JSON files are
// copied there, and everything runs on the copies (the run table and artifact backfill the live box doesn't have yet are made in the copy). The one call to the live
// server is the read-only `agents:needs-you`, the same the sidebar makes; without it the statuses would read too calm, so a failure stops the run unless --no-needs.
// --strict: exit 1 when fewer than 99 % of runs have an item, or a project had more filed items in a day than the topic baseline (for a daily routine).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../../src/shared/paths.mjs";
import { agentModelsOf, copyStores, coverageReport, liveStores, renderReport } from "../../src/server/work/coverageGate.mjs";
import { needsCountsOf } from "../../src/server/work/needsCounts.mjs";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null; };
const has = (name) => argv.includes(`--${name}`);
const live = { ...liveStores() };
for (const k of ["store", "jobs", "projects", "routines", "questions"]) if (flag(k)) live[k] = flag(k);
const server = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";

async function needsYou() {
  const token = process.env.MANTA_BOX_TOKEN || JSON.parse(readFileSync(statePath("auth.json"), "utf8")).box_token;
  const res = await fetch(`${server}/rpc/agents%3Aneeds-you`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ args: [] }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`agents:needs-you refused (${res.status}): ${body.error ?? "no reason given"}. Run with --no-needs to leave Needs you out.`);
  return body.result;
}

const dir = mkdtempSync(join(tmpdir(), "work-coverage-"));
let code = 0;
try {
  const copies = copyStores({ live, dir });
  const needs = has("no-needs") ? null : needsCountsOf(await needsYou());
  const report = await coverageReport({ copies, needs, days: Number(flag("days")) || 7, project: flag("project"), models: agentModelsOf() });
  console.log(has("json") ? JSON.stringify(report, null, 2) : renderReport(report));
  if (has("strict") && (!report.runs.meetsTarget || report.filedForLaunches.overBaseline.length)) code = 1;
} catch (e) {
  console.error(`coverage-gate: ${e?.message ?? e}`);
  code = 2;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
