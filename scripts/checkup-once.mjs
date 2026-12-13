#!/usr/bin/env node
// checkup-once.mjs — run the team check-up once, by hand, over a longer lookback than the scheduled week (a first run).
//
//   node scripts/checkup-once.mjs --days 35     # conversations and repeated work of the last 35 days (7 to 35)
//
// Runs ON THE BOX as the box user. It asks the running manta-server (127.0.0.1:8787) to start the check-up routine's run now, with the
// lookback (`routines:run-now` with `{ windowDays }`), exactly like "Run now" on the Routines page does without one. The scheduled Monday
// run never takes a lookback and keeps reading a week. Everything the check-up proposes still waits for a click.
// Prints the run it started; read the report on the Routines page.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SERVER = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";
const CHECKUP_KIND = "fleet-checkup";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const i = process.argv.indexOf("--days");
const days = i > 0 ? Number(process.argv[i + 1]) : NaN;
if (!Number.isInteger(days) || days < 7 || days > 35) fail("Usage: node scripts/checkup-once.mjs --days <7 to 35>");

function token() {
  if (process.env.MANTA_BOX_TOKEN) return process.env.MANTA_BOX_TOKEN;
  try {
    const t = JSON.parse(readFileSync(join(homedir(), ".manta", "auth.json"), "utf-8"))?.box_token;
    if (typeof t === "string" && t) return t;
  } catch (e) {
    fail(`Can't read the box token from ~/.manta/auth.json: ${e.message}`);
  }
  return fail("No box token in ~/.manta/auth.json.");
}

async function rpc(channel, ...args) {
  let res;
  try {
    res = await fetch(`${SERVER}/rpc/${encodeURIComponent(channel)}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
      body: JSON.stringify({ args }),
    });
  } catch (e) {
    return fail(`Can't reach manta-server at ${SERVER}: ${e.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) return fail(`${channel} refused (${res.status}): ${json.error ?? "no reason given"}`);
  return json.result;
}

const summary = await rpc("routines:summary");
const routine = (summary?.routines ?? []).find((r) => r.kind === CHECKUP_KIND);
if (!routine) fail("This box has no team check-up routine yet (it is made once the Architect exists).");
const { run } = await rpc("routines:run-now", routine.id, { windowDays: days });
console.log(`Started the team check-up over the last ${days} days: run ${run.id} (${run.status}). Its report arrives on the Routines page.`);
