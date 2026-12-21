#!/usr/bin/env node
// Read-only report of the shell-output cap trial, measured where the cap acts (design: docs/reviews/2026-12-20-fix-design-shell-cap-verdict-measurement.md):
// per shell result over 20,000 characters, "on" vs "off": the carry the cap saved (exact from sizes and later requests), the same command run again,
// the cut file read back, failure lines the cut hid; then the whole-job figures (cost, calls, rounds) with 95% intervals as guardrails.
//
//   node scripts/audit/tokens/shellCapEvents.mjs [--since 2026-12-17T14:35:00+01:00] [--until <ISO>] [--db <path>]
//
// The window starts at the 14:35 box-time restart that put the cap into effect (the 12:17 one did not: 30 results over 20k went through uncut between
// them). Reads OpenCode's SQLite store through a read-only handle, like runtime-scan.mjs. It is a script you run, never something manta-server runs.

import { DatabaseSync } from "node:sqlite";
import { makeCarry } from "./carryCore.mjs";
import { eventsOfSession, renderEvents, summarizeEvents } from "./shellCapEventsCore.mjs";
import { renderShellCapArms, splitByShellCapArm } from "./shellCapArms.mjs";
import { scanTrialSessions } from "./shellCapScan.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const instant = (name, value) => {
  const t = Date.parse(value);
  if (Number.isNaN(t)) {
    console.error(`${name}: "${value}" is not a date (use an ISO time such as 2026-12-17T14:35:00+01:00)`);
    process.exit(2);
  }
  return t;
};
const since = instant("--since", opt("--since", "2026-12-17T14:35:00+01:00"));
const until = opt("--until", null) ? instant("--until", opt("--until", null)) : Date.now();
const dbPath = opt("--db", null) ?? (await import("../../../src/server/opencodeDb.mjs")).resolveDbPath();

const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec("PRAGMA query_only = 1; PRAGMA busy_timeout = 5000;");
const { sessions } = scanTrialSessions(db, { since, until });
db.close();

const inWindow = (t) => t >= since && t < until;
const allReqs = sessions.flatMap((s) => s.reqs);
const carry = makeCarry(allReqs, sessions.flatMap((s) => s.comps));
const events = sessions.flatMap((s) => eventsOfSession(s, { carry, from: since, to: until }));
const iso = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const windowText = `Window ${iso(since)} to ${iso(until)} UTC; ${sessions.length} trial sessions.`;

for (const line of renderEvents(summarizeEvents(events), windowText)) console.log(line);

console.log("\nWhole-job guardrails (per JOB; the intervals are 95% bootstrap intervals of on vs off):");
const meta = new Map(sessions.map((s) => [s.sid, s.meta]));
const parent = new Map(sessions.map((s) => [s.sid, s.parent]));
const arms = splitByShellCapArm({
  reqs: allReqs.filter((r) => inWindow(r.t)),
  tools: sessions.flatMap((s) => s.calls.filter((c) => inWindow(c.t)).map((c) => ({ s: s.sid, seq: c.seq, name: c.name, out: c.out }))),
  metaOf: (sid) => meta.get(sid),
  parentOf: (sid) => parent.get(sid) ?? null,
  carry,
});
for (const line of renderShellCapArms(arms)) console.log(line);
