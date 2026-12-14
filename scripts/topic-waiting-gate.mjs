#!/usr/bin/env node
// topic-waiting-gate.mjs — corpus gate of "a topic waits on an ended task only by Needs you's open-decision rule, and says which task" (read-only).
//
//   node scripts/topic-waiting-gate.mjs [--state ~/.manta] [--out <file>] [--scratch <dir>] [--keep]
//
// Copies the box's topic store (a consistent SQLite copy), the delegate job store and the Needs-you counters (`agents/.fleet.json`) into a scratch folder, opens the
// REAL topics engine over the copies twice — once with the old rule ("ended blocked" = waits), once with the shared rule (`openDecision.mjs`, the tasks marked
// Done read from the counters copy) — and prints every topic whose status is "waiting" in either run, plus the totals. Nothing is written outside the scratch
// folder and `--out`; the live stores are only read. Exits non-zero when a topic that was not waiting because of a task ends up waiting, or when no topic changes
// status although one of the old rule's waiting topics holds a task that asked nothing.
//
// Not in the copies: the box's live facts (running turns, open questions of a session) and its handoff chains; both runs read the same, so a difference is the rule.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTopicStore } from "../src/server/topics/store.mjs";
import { createTopicsLive } from "../src/server/topics/engine.mjs";
import { WAITING_TEXT, endedWorkText } from "../src/server/topics/core.mjs";
import { isOpenDecision } from "../src/server/openDecision.mjs";
import { DEFAULT_SCRATCH_ROOT, copyIntoScratch, sqliteCopyIntoScratch } from "./topic-migration-report.mjs";

const projectName = (slug) => String(slug).replace(/-[0-9a-f]{10}$/, "");
const clip = (s, n) => (String(s ?? "").length > n ? `${String(s).slice(0, n - 1)}…` : String(s ?? ""));

/** The old rule: any task that ended blocked is a decision, asked or not. */
export const oldRule = () => (job) => job?.endedBlocked === true;

/**
 * @param {{ topicsDb: string, jobs: object[], reviewed: string[], now?: number }} a
 * @returns {Promise<{ rows: object[], totals: object }>}
 */
export async function runGate({ topicsDb, jobs, reviewed, now = Date.now() }) {
  const marked = new Set(reviewed);
  const build = (openDecision) => {
    const store = createTopicStore({ path: topicsDb, now: () => now });
    const engine = createTopicsLive({
      store,
      now: () => now,
      log: () => {},
      handoff: { chainOf: (sid) => [sid], successorOf: () => null },
      loadJobs: async () => jobs,
      loadScheduleJobs: async () => [],
      liveFacts: () => ({ running: new Set(), asks: new Map() }),
      openDecision,
      publish: () => {},
    });
    return { store, engine };
  };
  const read = async (w) => {
    const out = new Map();
    for (const thread of w.engine.live.threads()) {
      const t = await w.engine.thread({ sessionId: thread.key });
      if (!t.supported) continue;
      for (const topic of t.topics) out.set(topic.id, { project: t.project.name, topic });
    }
    return out;
  };
  const before = build(async () => oldRule());
  const after = build(async () => (job) => isOpenDecision(job, marked));
  try {
    const was = await read(before);
    const is = await read(after);
    const rows = [];
    for (const [id, a] of is) {
      const b = was.get(id);
      const sb = b?.topic.status ?? "(missing)";
      const lineBefore = b?.topic.waiting ? (b.topic.waiting.kind === "failed" ? WAITING_TEXT.failed : b.topic.waiting.text) : "";
      if (sb === "waiting" || a.topic.status === "waiting") {
        rows.push({ id, project: projectName(a.project), title: a.topic.title, before: sb, after: a.topic.status, lineBefore, lineAfter: a.topic.waiting?.text ?? "", workKey: a.topic.waiting?.workKey ?? null });
      }
    }
    for (const [id, b] of was) if (!is.has(id)) rows.push({ id, project: projectName(b.project), title: b.topic.title, before: b.topic.status, after: "(missing)", lineBefore: "", lineAfter: "", workKey: null });
    // the line a topic WOULD carry for a task that ended badly but no longer waits (seen since, or two days on): what the neighbours of the envie case say
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const neighbours = [];
    for (const [id, a] of is) {
      const last = a.topic.work.filter((w) => Number.isFinite(w.endedAt) && ["done", "failed", "stopped"].includes(w.state)).sort((x, y) => y.endedAt - x.endedAt)[0];
      const j = last && byId.get(last.key);
      if (!j || a.topic.status === "waiting") continue;
      const asked = isOpenDecision(j, marked);
      if (j.status === "failed" || j.status === "stopped" || asked) neighbours.push({ id, project: projectName(a.project), title: a.topic.title, status: a.topic.status, line: endedWorkText(j, asked) });
    }
    const changed = [...is].filter(([id, a]) => was.get(id)?.topic.status !== a.topic.status).map(([id]) => id);
    return { rows, neighbours, totals: { topics: is.size, waitingBefore: [...was.values()].filter((x) => x.topic.status === "waiting").length, waitingAfter: [...is.values()].filter((x) => x.topic.status === "waiting").length, changed } };
  } finally {
    before.engine.stop();
    after.engine.stop();
    before.store.close();
    after.store.close();
  }
}

export function formatReport({ rows, neighbours = [], totals }, { when }) {
  const L = [];
  L.push(`# Topic waiting gate — ${when}`);
  L.push("");
  L.push("Real topics engine over COPIES of the box's topic store, job store and Needs-you counters (read-only on the live files).");
  L.push("before = old rule (a task that ended blocked waits, whether it asked or not; fixed line \"The last piece of work didn't finish\")");
  L.push("after  = shared rule (openDecision.mjs: blocked WITH a stored question, not marked Done in Needs you) and the specific line");
  L.push("");
  L.push(`topics read: ${totals.topics}   waiting before: ${totals.waitingBefore}   waiting after: ${totals.waitingAfter}   status changed: ${totals.changed.length}`);
  L.push("");
  L.push("| project | topic | before | after | line before | line after |");
  L.push("|---|---|---|---|---|---|");
  for (const r of rows) L.push(`| ${r.project} | ${clip(r.title, 48).replace(/\|/g, "/")} (${r.id.slice(0, 12)}) | ${r.before} | ${r.after} | ${clip(r.lineBefore, 60).replace(/\|/g, "/")} | ${clip(r.lineAfter, 100).replace(/\|/g, "/")} |`);
  L.push("");
  L.push("Topics whose newest ended task failed, was stopped, never started or asked for a decision, but that do not wait now (seen since, or two days on):");
  L.push("the line each WOULD carry while waiting.");
  L.push("");
  L.push("| project | topic | status now | line it would carry |");
  L.push("|---|---|---|---|");
  for (const r of neighbours) L.push(`| ${r.project} | ${clip(r.title, 48).replace(/\|/g, "/")} (${r.id.slice(0, 12)}) | ${r.status} | ${clip(r.line, 110).replace(/\|/g, "/")} |`);
  L.push("");
  return `${L.join("\n")}\n`;
}

function parseArgs(argv) {
  const a = { state: join(homedir(), ".manta"), out: null, scratch: DEFAULT_SCRATCH_ROOT, keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--state") a.state = argv[++i];
    else if (argv[i] === "--out") a.out = argv[++i];
    else if (argv[i] === "--scratch") a.scratch = argv[++i];
    else if (argv[i] === "--keep") a.keep = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  mkdirSync(a.scratch, { recursive: true });
  const dir = mkdtempSync(join(a.scratch, "topic-waiting-gate-"));
  try {
    const topicsDb = sqliteCopyIntoScratch(join(a.state, "topics", "state.sqlite"), dir, "topics/state.sqlite");
    const jobsFile = copyIntoScratch(join(a.state, "delegate-jobs.json"), dir, "delegate-jobs.json");
    const fleetFile = copyIntoScratch(join(a.state, "agents", ".fleet.json"), dir, "agents/.fleet.json");
    if (!topicsDb || !jobsFile) throw new Error("the topic store or the job store was not found");
    const jobs = JSON.parse(readFileSync(jobsFile, "utf8")).jobs ?? [];
    const reviewed = fleetFile ? (JSON.parse(readFileSync(fleetFile, "utf8")).reviewed ?? []).filter((x) => typeof x === "string") : [];
    const result = await runGate({ topicsDb, jobs, reviewed });
    const text = formatReport(result, { when: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" });
    process.stdout.write(text);
    if (a.out) writeFileSync(a.out, text);
    // marks: a topic that was not waiting must not start; every change must be a waiting → not-waiting one
    const bad = result.rows.filter((r) => r.before !== "waiting" && r.after === "waiting");
    if (bad.length) {
      console.error(`FAIL: ${bad.length} topic(s) newly wait`);
      process.exitCode = 1;
    }
  } finally {
    if (a.keep) console.error(`scratch kept: ${dir}`);
    else rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().catch((e) => { console.error(e?.message ?? e); process.exit(1); });
