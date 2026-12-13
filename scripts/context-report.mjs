#!/usr/bin/env node
// context-report.mjs — pull the context reports of a set of background tasks (read-only).
//
//   node scripts/context-report.mjs [--state ~/.manta] [--kind task|routine|trial] [--agent dev] [--project manta]
//                                   [--since <epoch ms>] [--ids a,b,c] [--last N] [--json]
//
// Every delegate job, routine run and trial case records which instruction sources it started with and how big each was
// (src/server/contextReport.mjs; spec docs/superpowers/specs/2026-11-30-project-context-architecture.md §4 step 1). This reads those
// records straight from the box's own stores and prints the per-source totals, so "before / after" for a set of tasks is one command:
//   tasks     <state>/delegate-jobs.json            (job.contextReport)
//   routines  <state>/routines.json                 (run.contextReport)
//   trials    <state>/agents/.trials/<id>/result.json (cases[].contextReport)
// Sizes are bytes; a "token" is bytes / 4. Records older than the report have none and are counted apart.

import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeReports } from "../src/server/contextReport.mjs";
import { statePath } from "../src/shared/paths.mjs";

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** Every record that can carry a report: `{ id, kind, label, agent, project, at, contextReport? }`. */
export async function collectRecords({ stateDir = statePath() } = {}) {
  const rows = [];
  const jobs = (await readJson(join(stateDir, "delegate-jobs.json")))?.jobs;
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const name = j.agentName || (typeof j.agent === "string" ? j.agent.replace(/^agent-/, "") : "") || "task";
    rows.push({
      id: j.id,
      kind: "task",
      label: [name, j.project?.name].filter(Boolean).join(" · "),
      agent: typeof j.agent === "string" ? j.agent.replace(/^agent-/, "") : "",
      project: [j.project?.slug, j.project?.name, j.parentDirectory].filter(Boolean).join(" "),
      at: Number(j.createdAt) || 0,
      contextReport: j.contextReport,
    });
  }
  const routines = await readJson(join(stateDir, "routines.json"));
  const byId = new Map((routines?.routines ?? []).map((r) => [r.id, r]));
  for (const r of Array.isArray(routines?.runs) ? routines.runs : []) {
    rows.push({
      id: r.id,
      kind: "routine",
      label: byId.get(r.routineId)?.name ?? r.routineId ?? "routine",
      // the run knows its agent's key; the routine knows its agent and the folder (the project) it runs in
      agent: String(r.agentKey ?? "").replace(/^agent-/, "") || (byId.get(r.routineId)?.agent ?? ""),
      project: byId.get(r.routineId)?.directory ?? "",
      at: Number(r.queuedAt ?? r.startedAt) || 0,
      contextReport: r.contextReport,
    });
  }
  const trialsDir = join(stateDir, "agents", ".trials");
  let ids = [];
  try {
    ids = await readdir(trialsDir);
  } catch {
    ids = [];
  }
  for (const id of ids) {
    const doc = await readJson(join(trialsDir, id, "result.json"));
    for (const c of Array.isArray(doc?.cases) ? doc.cases : []) {
      rows.push({
        id: `${doc.id ?? id}/${c.name}`,
        kind: "trial",
        label: `${doc.agentSlug ?? "agent"} trial · ${c.name}`,
        agent: doc.agentSlug ?? "",
        project: c.project ?? "",
        at: Number(doc.finishedAt) || 0,
        contextReport: c.contextReport ?? undefined,
      });
    }
  }
  return rows;
}

/** Filter (kind, agent, project, since, ids) and order newest first; `last` keeps the newest N. */
export function selectRecords(rows, { kind, agent, project, since, ids, last } = {}) {
  let out = rows.filter((r) => (!kind || r.kind === kind) && (!agent || r.agent === agent) && (!project || r.project.includes(project)) && (!Number.isFinite(since) || r.at >= since) && (!ids || ids.includes(r.id)));
  out = [...out].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  return Number.isFinite(last) && last > 0 ? out.slice(0, last) : out;
}

const n = (v) => Math.round(v).toLocaleString("en-US");

export function renderTable(summary) {
  const lines = [`${summary.withReport} with a report, ${summary.without} without`];
  if (summary.withReport > 0) {
    lines.push(`total ${n(summary.bytes.total)} B · mean ${n(summary.bytes.mean)} B (≈${n(summary.bytes.mean / 4)} tokens) · max ${n(summary.bytes.max)} B`);
    lines.push("", "source".padEnd(22) + "bytes".padStart(12) + "tasks".padStart(8));
    for (const [kind, v] of Object.entries(summary.byKind).sort((a, b) => b[1].bytes - a[1].bytes)) lines.push(kind.padEnd(22) + n(v.bytes).padStart(12) + String(v.tasks).padStart(8));
  }
  return lines.join("\n") + "\n";
}

const FLAGS = new Set(["state", "kind", "agent", "project", "since", "ids", "last"]);

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a.startsWith("--") && FLAGS.has(a.slice(2))) o[a.slice(2)] = argv[++i];
  }
  return o;
}

/** The CLI body; returns the exit code (always 0: a set that matches nothing is a result, not an error). */
export async function run(argv, { write = (s) => process.stdout.write(s) } = {}) {
  const o = parseArgs(argv);
  const rows = selectRecords(await collectRecords({ stateDir: o.state ? resolve(o.state) : statePath() }), {
    kind: o.kind,
    agent: o.agent,
    project: o.project,
    since: o.since === undefined ? undefined : Number(o.since),
    ids: o.ids ? o.ids.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    last: o.last === undefined ? undefined : Number(o.last),
  });
  const summary = summarizeReports(rows.map((r) => ({ id: r.id, contextReport: r.contextReport })));
  if (o.json) write(JSON.stringify({ summary, rows: rows.map(({ id, kind, label, at, contextReport }) => ({ id, kind, label, at, contextReport: contextReport ?? null })) }, null, 2) + "\n");
  else write(renderTable(summary));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => process.exit(code));
}
