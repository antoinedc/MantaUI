#!/usr/bin/env node
// Prints what the repeat gate (src/server/work/recovery) says about every failed run in COPIES of a box's stores. READ-ONLY on them.
//
//   cp ~/.manta/delegate-jobs*.json ~/.manta/routines.json /tmp/replay/
//   sqlite3 ~/.local/share/opencode/opencode.db ".backup /tmp/replay/opencode.db"
//   node scripts/replay-outside-check.mjs --jobs /tmp/replay/delegate-jobs.json --db /tmp/replay/opencode.db \
//     [--routines /tmp/replay/routines.json] [--days 14] [--run-checks <opencode url> [--model provider/model]]
//
// Without --run-checks no model is called: each line says whether the gate answers by itself or would run the check.
// With it the real check runs on that OpenCode (password in MANTA_OPENCODE_PASSWORD): one hidden read-only session per check, deleted
// after, reading the run's folder where it still is on this machine. It costs model calls.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: { jobs: { type: "string" }, db: { type: "string" }, routines: { type: "string" }, days: { type: "string" }, "run-checks": { type: "string" }, model: { type: "string" } },
});
if (!args.jobs || !args.db) {
  console.error("usage: replay-outside-check.mjs --jobs <delegate-jobs.json copy> --db <opencode.db copy> [--routines <copy>] [--days N] [--run-checks <url>] [--model p/m]");
  process.exit(2);
}
// whatever the server modules would write goes to a throwaway folder, never the box's own
const scratch = mkdtempSync(join(tmpdir(), "replay-check-"));
process.env.MANTA_STATE_HOME = scratch;
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const { loadJobsStrict } = await import("../src/server/delegate.mjs");
const { createOutsideCheck, callsInDoubt, canActOutside } = await import("../src/server/work/recovery/outsideCheck.mjs");
const { createRepeatGate } = await import("../src/server/work/recovery/repeatGate.mjs");

const db = new DatabaseSync(args.db, { readOnly: true });
const history = db.prepare("SELECT data FROM session_message WHERE session_id=? AND type='assistant' ORDER BY seq");
const children = db.prepare("SELECT id FROM session_v2 WHERE parent_id=?");
const known = db.prepare("SELECT 1 AS x FROM session_v2 WHERE id=?");
const readHistory = async (sid) => {
  if (!known.get(sid)) throw new Error("the session isn't in the database");
  return history.all(sid).map((r) => JSON.parse(r.data));
};

let ask = async () => { throw new Error("no --run-checks"); };
if (args["run-checks"]) {
  const oc = await import("../src/server/opencode.mjs");
  oc._setApiBase(args["run-checks"]);
  const [providerID, ...rest] = (args.model ?? "").split("/");
  ask = async ({ instruction, directory, permissions }) => {
    const out = await oc.runSynchronousSession({
      directory: directory ?? scratch, instruction, permissions, denyTools: true, agent: "general", title: "knowledge:outside-check", maxAttempts: 180,
      ...(rest.length ? { model: { providerID, modelID: rest.join("/") } } : {}),
    });
    if (!out.ok) throw new Error(`the check didn't run: ${out.code}`);
    return out.text;
  };
}

const since = Date.now() - Number(args.days ?? 14) * 24 * 60 * 60_000;
const failed = (await loadJobsStrict(args.jobs)).filter((j) => j.status === "failed" && (j.finishedAt ?? 0) >= since);
if (args.routines) {
  const store = JSON.parse(readFileSync(args.routines, "utf8"));
  for (const r of store.runs ?? []) {
    if (!["failed", "timed_out"].includes(r.status) || (r.endedAt ?? 0) < since) continue;
    const routine = (store.routines ?? []).find((x) => x.id === r.routineId);
    failed.push({ id: r.id, name: `routine run: ${routine?.name ?? r.routineId}`, childSessionID: r.sessionID, parentDirectory: routine?.directory, worktree: r.worktree, error: r.error, finishedAt: r.endedAt });
  }
}

const gate = createRepeatGate({ loadJobs: async () => failed, readHistory, listChildSessions: async (sid) => children.all(sid), folderExists: existsSync, check: createOutsideCheck({ ask }), log: { log: (m) => console.log(`    ${m}`), warn: (m) => console.log(`    ${m}`) } });

async function verdict(job, how) {
  // a session that isn't in the database never will be: tried once, not waited for as the gate waits for one it can't read yet
  if (job.childSessionID && job.submittedAt !== null && !known.get(job.childSessionID)) return "ask (the session isn't in the database)";
  if (!args["run-checks"] && job.childSessionID && job.submittedAt !== null) {
    try {
      const calls = callsInDoubt(await readHistory(job.childSessionID), how);
      for (const c of children.all(job.childSessionID)) calls.push(...callsInDoubt(await readHistory(c.id), how));
      return canActOutside(calls) ? `would run the check (${calls.length} calls in doubt)` : "yes (nothing that could act outside)";
    } catch (e) {
      return `ask (${e.message})`;
    }
  }
  for (;;) {
    const v = await gate.mayRepeat({ jobId: job.id, how });
    if (v !== "checking") return v;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

console.log(`${failed.length} failed runs since ${new Date(since).toISOString().slice(0, 10)}`);
for (const job of failed.sort((a, b) => a.finishedAt - b.finishedAt)) {
  console.log(`\n${new Date(job.finishedAt).toISOString()} ${job.id} ${job.name ?? ""}\n  error: ${String(job.error ?? job.endReason ?? "").slice(0, 160)}`);
  console.log(`  resume (same session): ${await verdict(job, "resume")}`);
  console.log(`  retry (fresh session): ${await verdict(job, "retry")}`);
}
db.close();
process.exit(0);
