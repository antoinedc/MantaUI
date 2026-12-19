#!/usr/bin/env node
// Read-only report: which tools the sessions on this box really call, per kind of session, as a share of the model calls
// (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5: a tool used on >= 1% of calls stays direct, the rest may move behind Code Mode).
//
//   node scripts/audit/tokens/tool-usage.mjs [--days 7] [--json] [--no-placement]
//
// Reads OpenCode's SQLite store through a read-only handle (the path resolves like every other reader: src/server/opencodeDb.mjs), one day at a
// time so no query is large (the time index makes each cheap). A model call is an assistant message; a tool call is a `tool` part of one; a call made
// inside `execute` is counted under its own name too (the part's `metadata.toolCalls`). Prints a placement table (direct / code mode) for the Manta tools
// from docs/opencode-plugins-v2/manta/tools/codemode.ts and flags any tool that is behind Code Mode but used on >= 1% of lead-chat calls.
// It is a script you run, never something the server runs.

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KINDS, usageByKind, placementReport, renderUsage } from "./toolUsageCore.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const days = Number(opt("--days", 7));
const DAY = 86_400_000;

const KIND_SQL = `CASE WHEN json_extract(m.data,'$.agent') = 'build' AND s.parent_id IS NULL THEN 'lead chat' WHEN json_extract(m.data,'$.agent') LIKE 'agent-%' THEN 'task' END`;

const { resolveDbPath } = await import("../../../src/server/opencodeDb.mjs");
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(resolveDbPath(), { readOnly: true });
db.exec("PRAGMA query_only = 1");
const callsQ = db.prepare(`SELECT ${KIND_SQL} AS kind, COUNT(*) AS n FROM session_message m JOIN session_v2 s ON s.id = m.session_id WHERE m.time_created > ? AND m.time_created <= ? AND m.type = 'assistant' GROUP BY 1`);
const toolsQ = db.prepare(`SELECT ${KIND_SQL} AS kind, json_extract(j.value,'$.name') AS tool, COUNT(*) AS n FROM session_message m JOIN session_v2 s ON s.id = m.session_id, json_each(m.data,'$.content') j WHERE m.time_created > ? AND m.time_created <= ? AND m.type = 'assistant' AND json_extract(j.value,'$.type') = 'tool' GROUP BY 1, 2`);
const nestedQ = db.prepare(`SELECT ${KIND_SQL} AS kind, json_extract(c.value,'$.tool') AS tool, COUNT(*) AS n FROM session_message m JOIN session_v2 s ON s.id = m.session_id, json_each(m.data,'$.content') j, json_each(j.value,'$.state.metadata.toolCalls') c WHERE m.time_created > ? AND m.time_created <= ? AND m.type = 'assistant' AND json_extract(j.value,'$.name') = 'execute' GROUP BY 1, 2`);

const now = Date.now();
const calls = [];
const tools = [];
for (let d = 0; d < days; d++) {
  const to = now - d * DAY;
  const from = to - DAY;
  for (const r of callsQ.all(from, to)) if (r.kind) calls.push({ kind: r.kind, n: r.n });
  for (const r of toolsQ.all(from, to)) if (r.kind && r.tool) tools.push({ kind: r.kind, tool: r.tool, n: r.n });
  for (const r of nestedQ.all(from, to)) if (r.kind && r.tool) tools.push({ kind: r.kind, tool: r.tool, n: r.n });
}
db.close();

const usage = usageByKind(calls, tools);
let report = null;
if (!args.includes("--no-placement")) {
  const { transpileTree } = await import("../../opencode-v2/ts-loader.mjs");
  const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(ROOT, "scripts", "opencode-v2", "v2-plugin-stub.mjs")).href}"`);
  const tree = await transpileTree(join(ROOT, "docs", "opencode-plugins-v2", "manta"), { rewrite: stub });
  try {
    const mod = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
    const { allTools } = await mod("tools/index.mjs");
    const { CODE_MODE_TOOLS } = await mod("tools/codemode.mjs");
    report = placementReport(usage, { registered: allTools.map((t) => t.name), codeMode: CODE_MODE_TOOLS });
  } finally {
    tree.cleanup();
  }
}
if (args.includes("--json")) console.log(JSON.stringify({ days, usage, report }, null, 1));
else {
  console.log(`window: last ${days} days to ${new Date(now).toISOString()}; kinds: ${KINDS.join(", ")}\n`);
  console.log(renderUsage(usage, report));
}
process.exitCode = report?.violations.length ? 1 : 0;
