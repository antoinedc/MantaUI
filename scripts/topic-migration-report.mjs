#!/usr/bin/env node
// topic-migration-report.mjs — the corpus gate of the sorting plan (consolidated work, stage 2). Runs the REAL planner (src/server/topics/) over this
// box's own data and prints its report. Read-only on everything live:
//
//   node scripts/topic-migration-report.mjs [--no-model | --model <provider/model>] [--cache <dir>] [--apply-undo] [--project <slug>] [--state ~/.manta] [--db <opencode.db>] [--keep]
//
// Inputs, none written: `tmux list-windows -a`; COPIES (taken into a scratch folder) of the delegate, routines, schedule and handoff stores, of the
// project registry, of the request store and of the prompt-origin store (SQLite files are copied with `VACUUM INTO` from a read-only connection); the
// OpenCode database opened read-only. The topic store is a SCRATCH one inside that folder, never `~/.manta/topics`: every path this script writes goes
// through `assertScratchPath`, which refuses anything outside the scratch folder.
//
//   --no-model        deterministic plan only (no writer is consulted)
//   --model p/m       the writer for the one-time model pass (the cost caps of the planner apply; the founder's background-work setting is NOT consulted).
//                     `--model summary` takes the box's own Summary model (read from its configuration, nothing written)
//   --cache <dir>     keep and reuse the model's answers there, one file per conversation content: a second run with the same cache makes no call
//   --apply-undo      after planning, apply the run to the scratch store, print the row counts, undo it, print them again
//   --apply           after planning, apply the run to the scratch store the way the box does on update (stage 3a: no model call, nothing posted) and print,
//                     per project, the project chat chosen and the topics by status. The applied store stays in the scratch folder (use --keep, then
//                     `node scripts/sidebar-roles-report.mjs --topics <scratch>/topics/state.sqlite`)
//   --project <slug>  print only that project's section (plus the totals)
//   --read-ms <n>     the time one conversation's messages may take to read (default 10000, the box's own budget). The box is shared and often
//                     loaded: a larger value only changes whether a slow read is waited for, never what is read
//   --keep            leave the scratch folder in place (its path is printed)
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

export const DEFAULT_SCRATCH_ROOT = "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp";

/** Refuse any path that is not inside `scratchDir`, and anything under the box's own state folder. Returns the resolved path. */
export function assertScratchPath(path, scratchDir, stateDir = join(homedir(), ".manta")) {
  const p = resolve(path);
  const root = resolve(scratchDir);
  const state = resolve(stateDir);
  if (p === state || p.startsWith(state + sep)) throw new Error(`refusing to write under the box's state folder: ${p}`);
  if (p !== root && !p.startsWith(root + sep)) throw new Error(`refusing to write outside the scratch folder: ${p}`);
  return p;
}

/** Copy a file into the scratch folder (the only way this script copies anything). Returns the copy's path, or null when the source does not exist. */
export function copyIntoScratch(src, scratchDir, name) {
  if (!existsSync(src)) return null;
  const dest = assertScratchPath(join(scratchDir, name), scratchDir);
  mkdirSync(join(dest, ".."), { recursive: true });
  copyFileSync(src, dest);
  return dest;
}

/** A consistent copy of a SQLite file (its write-ahead log included), made from a read-only connection. */
export function sqliteCopyIntoScratch(src, scratchDir, name) {
  if (!existsSync(src)) return null;
  const dest = assertScratchPath(join(scratchDir, name), scratchDir);
  mkdirSync(join(dest, ".."), { recursive: true });
  const db = new DatabaseSync(src, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  return dest;
}

const readJson = (path) => (path ? JSON.parse(readFileSync(path, "utf8")) : null);

/** Handoff links → the two lookups the planner needs. */
export function chainFunctions(links) {
  const successor = (sid) => links?.[sid]?.replacedBy ?? null;
  const predecessor = (sid) => links?.[sid]?.replaces ?? null;
  const chainOf = (sid) => {
    const out = [sid];
    for (let s = predecessor(sid); s && !out.includes(s); s = predecessor(s)) out.push(s);
    for (let s = successor(sid); s && !out.includes(s); s = successor(s)) out.push(s);
    return out;
  };
  return { chainOf, successorOf: successor };
}

/** The cache folder outlives a run, so it may be anywhere but the box's own state folder. */
export function assertNotUnderState(path, stateDir = join(homedir(), ".manta")) {
  const p = resolve(path);
  const state = resolve(stateDir);
  if (p === state || p.startsWith(state + sep)) throw new Error(`refusing to write under the box's state folder: ${p}`);
  return p;
}

/** A model answer cache in a folder: one file per content hash. */
export function fileAnswerCache(dir, stateDir) {
  assertNotUnderState(dir, stateDir);
  return {
    get(key) {
      const file = join(dir, `${key}.json`);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    },
    put(key, value) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));
    },
  };
}

function parseArgs(argv) {
  const a = { readMs: 10_000, model: null, noModel: false, cache: null, applyUndo: false, apply: false, project: null, keep: false, state: join(homedir(), ".manta"), db: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--no-model") a.noModel = true;
    else if (k === "--apply-undo") a.applyUndo = true;
    else if (k === "--apply") a.apply = true;
    else if (k === "--keep") a.keep = true;
    else if (["--model", "--cache", "--project", "--state", "--db"].includes(k)) a[k.slice(2)] = argv[++i];
    else if (k === "--read-ms") a.readMs = Number(argv[++i]);
    else throw new Error(`unknown argument ${k}`);
  }
  if (a.model && a.noModel) throw new Error("--model and --no-model together make no sense");
  if (a.apply && a.applyUndo) throw new Error("--apply and --apply-undo together make no sense (one leaves the rows, the other takes them back)");
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [sidebar, { TASKS }, { createTopicStore }, { createTopicPlanner }, { containerSlugs }, { readRequestFacts }, { createPromptOrigins }, { resolveDbPath }, { createOriginStore }] = await Promise.all([
    import("./sidebar-roles-report.mjs"),
    import("../src/server/dbTasks.mjs"),
    import("../src/server/topics/store.mjs"),
    import("../src/server/topics/migration.mjs"),
    import("../src/server/topics/container.mjs"),
    import("../src/server/topics/requestFacts.mjs"),
    import("../src/server/promptOrigins.mjs"),
    import("../src/server/opencodeDb.mjs"),
    import("../src/server/commandOrigins.mjs"),
  ]);
  const dbPath = args.db ?? resolveDbPath();
  if (!dbPath || !existsSync(dbPath) || statSync(dbPath).size === 0) throw new Error(`no readable OpenCode database at ${dbPath}`);
  const root = process.env.MANTA_REPORT_TMP ?? DEFAULT_SCRATCH_ROOT;
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, "topic-migration-"));
  const here = (name) => assertScratchPath(join(scratch, name), scratch, args.state);
  try {
    const state = args.state;
    const jobs = readJson(copyIntoScratch(join(state, "delegate-jobs.json"), scratch, "delegate-jobs.json"))?.jobs ?? [];
    const routines = readJson(copyIntoScratch(join(state, "routines.json"), scratch, "routines.json"));
    const schedule = readJson(copyIntoScratch(join(state, "schedule.json"), scratch, "schedule.json"))?.jobs ?? [];
    const handoffs = readJson(copyIntoScratch(join(state, "handoffs.json"), scratch, "handoffs.json"));
    const registry = readJson(copyIntoScratch(join(state, "knowledge", "projects.json"), scratch, "projects.json"));
    const requestsCopy = sqliteCopyIntoScratch(join(state, "requests", "state.sqlite"), scratch, "requests-state.sqlite");
    const originsCopy = sqliteCopyIntoScratch(join(state, "knowledge", "state.sqlite"), scratch, "knowledge-state.sqlite");
    const origins = originsCopy ? createPromptOrigins({ path: originsCopy, warn: () => {} }) : { getRecord: () => null, userSessions: () => ({ since: null }) };
    const commandOrigins = createOriginStore({ load: () => readJson(copyIntoScratch(join(state, "command-origins.json"), scratch, "command-origins.json")) ?? {} });
    const windows = sidebar
      .parseTmuxWindows(execFileSync("tmux", ["list-windows", "-a", "-F", "#{session_name}\t#{window_index}\t#{window_name}\t#{pane_current_path}\t#{@manta-session-id}"], { encoding: "utf8" }))
      .map((w) => ({ workspace: w.workspace, sessionId: w.sessionId, name: w.name }));
    const homes = sidebar.agentHomeRoots(state);
    const lookup = sidebar.projectLookup(registry);
    const { chainOf, successorOf } = chainFunctions(handoffs?.links);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = 1");
    const store = createTopicStore({ path: here(join("topics", "state.sqlite")) });
    const markdown = [];
    let model;
    const modelCalls = { n: 0 };
    if (args.model) {
      let spec = args.model;
      if (spec === "summary") {
        const [{ configGet }, { readStoredSummaryModel }] = await Promise.all([import("../src/server/local.mjs"), import("../src/server/summaryModel.mjs")]);
        const stored = readStoredSummaryModel(await configGet());
        if (!stored) throw new Error("this box has no Summary model chosen; pass --model provider/model");
        spec = `${stored.providerID}/${stored.modelID}`;
        console.error(`[topic-migration-report] the box's Summary model is ${spec}`);
      }
      const [providerID, ...rest] = spec.split("/");
      const modelID = rest.join("/");
      if (!providerID || !modelID) throw new Error("--model wants provider/model");
      const oc = await import("../src/server/opencode.mjs");
      model = { resolveWriter: async () => ({ providerID, modelID }), generate: (a) => (modelCalls.n++, oc.generateTextStrict(a)), budget: null };
    }
    const answerCache = args.cache ? fileAnswerCache(resolve(args.cache), state) : undefined;
    const planner = createTopicPlanner({
      store,
      log: (...a) => console.error("[planner]", ...a),
      delayMs: 0,
      windows: async () => windows,
      jobs: async () => jobs,
      routineRuns: async () => routines?.runs ?? [],
      scheduleJobs: async () => schedule,
      requestFacts: async () => (requestsCopy ? readRequestFacts({ path: requestsCopy }) : { requests: [] }),
      sessionFacts: async (a) => TASKS.topicSessionFacts(db, a),
      messages: async (ids) => TASKS.topicUnitMessages(db, { sessionIds: ids, maxChars: 600, answerChars: 240, answersFor: 400, budgetMs: args.readMs }),
      chainOf,
      successorOf,
      originOf: (id) => origins.getRecord(id),
      commandOf: (id) => commandOrigins.get(id),
      coverageStart: () => origins.userSessions().since,
      projectOf: async (directory) => lookup(directory),
      containers: async () => containerSlugs(Object.values(registry?.projects ?? {})),
      homes: async () => homes,
      live: () => ({ running: new Set(), asks: new Map() }),
      model,
      answerCache,
      writeReport: (md) => void markdown.push(md),
    });
    const t0 = Date.now();
    const result = await planner.runToCompletion();
    if (!result.finished) throw new Error(`the plan did not finish: ${JSON.stringify(result)}`);
    const report = result.report;
    let md = markdown.at(-1) ?? "";
    if (args.project) md = onlyProject(md, args.project);
    console.log(md);
    const planHash = createHash("sha256").update(JSON.stringify(report.plan)).digest("hex").slice(0, 16);
    const summary = {
      runId: report.run.runId,
      mode: args.noModel ? "no-model" : args.model ?? "none",
      units: report.plan.totals.units,
      byDisposition: report.plan.totals.byDisposition,
      topics: report.plan.totals.topics,
      projectChats: report.plan.totals.projectChats,
      failures: report.plan.failures.length,
      modelCallsThisRun: report.run.modelCalls,
      modelTokensInThisRun: report.run.modelTokensIn,
      modelTokensOutThisRun: report.run.modelTokensOut,
      modelCallsBehindPlans: report.plan.totals.modelCallsBehindPlans,
      fallbacks: report.plan.fallbacks.length,
      durationMs: Date.now() - t0,
      planHash,
    };
    if (args.apply) {
      const { createTopicsLive } = await import("../src/server/topics/engine.mjs");
      const callsBefore = modelCalls.n;
      let posts = 0;
      const engine = createTopicsLive({
        store,
        log: (...a) => console.error("[apply]", ...a),
        handoff: { chainOf, successorOf },
        loadJobs: async () => jobs,
        loadScheduleJobs: async () => schedule,
        liveFacts: () => ({ running: new Set(), asks: new Map() }),
        history: async (a) => TASKS.topicHistory(db, a),
        messagesOf: async (sid) => TASKS.topicUnitMessages(db, { sessionIds: [sid], maxChars: 200, answerChars: 0, answersFor: 0, budgetMs: args.readMs }),
        originOf: (id) => origins.getRecord(id),
        postSynthetic: async () => { posts++; throw new Error("the report never posts"); },
      });
      const applied = await engine.applyLatest();
      console.log(`\nApplied run ${applied.runId} to the scratch store: ${applied.applied} unit(s), ${applied.failed} failed; model calls during the apply: ${modelCalls.n - callsBefore}; posts attempted: ${posts}`);
      const lines = [];
      const byStatus = {};
      for (const thread of engine.live.threads()) {
        const { list } = await engine.core.summaries(thread);
        const counts = list.reduce((o, t) => ((o[t.older ? "older" : t.status] = (o[t.older ? "older" : t.status] ?? 0) + 1), o), {});
        for (const [k, n] of Object.entries(counts)) byStatus[k] = (byStatus[k] ?? 0) + n;
        const unit = store.unitsOfRun(report.run.runId).find((u) => u.unitKey === `thread:${thread.project}`);
        lines.push(`  ${thread.project.padEnd(24)} project chat ${thread.key}${thread.liveSessionId !== thread.key ? ` (live ${thread.liveSessionId})` : ""} "${unit?.plan?.chosen?.title ?? ""}" — ${list.length} topic(s): ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);
      }
      console.log(`Project chats and topics:\n${lines.join("\n") || "  (none)"}\nTopics by status over the whole box: ${JSON.stringify(byStatus)}`);
      const roles = engine.roleFacts();
      console.log(`Conversations that leave the sidebar (topicSource): ${roles.topicSources.size}; project chats: ${roles.projectChats.size}`);
      summary.apply = { runId: applied.runId, units: applied.applied, failed: applied.failed, modelCallsDuringApply: modelCalls.n - callsBefore, projectChats: engine.live.threads().length, topicsByStatus: byStatus, topicSources: roles.topicSources.size };
      engine.stop();
    }
    if (args.applyUndo) {
      const before = store.rowCounts();
      const applied = store.applyRun(report.run.runId);
      const afterApply = store.rowCounts();
      const undone = store.undoRun(report.run.runId);
      const afterUndo = store.rowCounts();
      const same = JSON.stringify(strip(before)) === JSON.stringify(strip(afterUndo));
      console.log(`\nApply and undo on the scratch store (run ${report.run.runId}):\n  before:      ${JSON.stringify(strip(before))}\n  after apply: ${JSON.stringify(strip(afterApply))} (${applied.applied} unit(s) applied, ${applied.failed.length} failed)\n  after undo:  ${JSON.stringify(strip(afterUndo))}\n  ${same ? "OK: the counts after undo equal the counts before apply" : "MISMATCH: undo left rows behind"} (undone: ${undone.undone})`);
      summary.applyUndo = { applied: applied.applied, failed: applied.failed.length, rowsAfterApply: strip(afterApply), countsRestored: same };
    }
    console.log(`\n${JSON.stringify(summary)}`);
    if (args.keep) console.log(`scratch folder kept: ${scratch}`);
    store.close();
    db.close();
  } finally {
    if (!args.keep) rmSync(scratch, { recursive: true, force: true });
  }
}

/** The topic rows are counted; the run bookkeeping rows are not part of "what a run added". */
const strip = (counts) => Object.fromEntries(Object.entries(counts).filter(([k]) => !k.startsWith("topic_migration") && k !== "topic_model_usage"));

/** The Markdown report cut down to the totals and one project's section. */
export function onlyProject(markdown, slug) {
  const parts = markdown.split(/\n(?=## )/);
  return parts.filter((p, i) => i === 0 || p.startsWith(`## ${slug}\n`) || p.startsWith("## Totals")).join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(`topic-migration-report: ${e?.message ?? e}`);
    process.exit(1);
  });
}
