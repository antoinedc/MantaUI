#!/usr/bin/env node
// Read-only report of the Code Mode trial (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5, "A/B check", live half):
// per arm, over the sessions that had Code Mode available: tool calls that failed or named a tool that doesn't exist, `execute` calls that only search,
// model calls per user message, prompt tokens per call; and the spec's keep / revert rule.
//
//   node scripts/audit/tokens/codemode-trial-report.mjs [--days 7] [--arms <codemode-arms.jsonl>] [--json]
//
// Reads the plugin's arm records (default ~/.manta/codemode-arms.jsonl and its one rotated file; content-free: session id, arm, three facts) and, for each
// session in them, its messages from OpenCode's SQLite store through a read-only handle (the path resolves like every other reader:
// src/server/opencodeDb.mjs; one indexed lookup per session). It is a script you run, never something the server runs.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sessionsFromRecords, statsOfSession, compareArms, renderComparison } from "./codemodeTrialCore.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const days = Number(opt("--days", 7));
const home = process.env.MANTA_STATE_HOME || homedir();
const armsPaths = opt("--arms", null) ? [opt("--arms", null)] : [join(home, ".manta", "codemode-arms.jsonl.1"), join(home, ".manta", "codemode-arms.jsonl")];

const lines = [];
for (const p of armsPaths) {
  if (!existsSync(p)) continue;
  for (const l of readFileSync(p, "utf8").split("\n")) {
    if (!l) continue;
    try {
      lines.push(JSON.parse(l));
    } catch {
      /* a write cut short */
    }
  }
}
if (!lines.length) {
  console.error(`no arm records in ${armsPaths.join(" / ")}: the trial has not run on this box (or MANTA_CODEMODE_TRIAL=0)`);
  process.exit(2);
}

const sessions = sessionsFromRecords(lines, { since: Date.now() - days * 86_400_000 });
const { resolveDbPath } = await import("../../../src/server/opencodeDb.mjs");
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(resolveDbPath(), { readOnly: true });
db.exec("PRAGMA query_only = 1");
const rowsOf = db.prepare("SELECT type, data FROM session_message WHERE session_id = ? AND type IN ('assistant', 'user') ORDER BY seq");
const measured = [];
for (const s of sessions) {
  const rows = [];
  for (const r of rowsOf.all(s.sid)) {
    try {
      rows.push({ type: r.type, data: JSON.parse(r.data) });
    } catch {
      /* skip a row that is not JSON */
    }
  }
  measured.push({ intended: s.intended, execute: s.execute, stats: statsOfSession(rows) });
}
db.close();

const cmp = compareArms(measured);
if (args.includes("--json")) console.log(JSON.stringify(cmp, null, 1));
else {
  console.log(`Code Mode trial: ${sessions.length} sessions recorded in the last ${days} days\n`);
  console.log(renderComparison(cmp));
}
