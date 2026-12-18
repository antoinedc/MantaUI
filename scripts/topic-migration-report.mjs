#!/usr/bin/env node
// topic-migration-report.mjs — the corpus gate of the sorting plan (consolidated work, stage 2). Runs the REAL planner (src/server/topics/) over this
// box's own data and prints its report. Read-only on everything live:
//
//   node scripts/topic-migration-report.mjs [--no-model | --model <provider/model>] [--cache <dir>] [--apply-undo] [--project <slug>] [--state ~/.manta] [--db <opencode.db>] [--keep]
//     [--budget-state <background-budget.json>] [--force-refusal <reason>] [--fail-model <no-writer|throw|invalid|cost-cap>] [--clock <ISO>] [--resort]
//
// Inputs, none written: `tmux list-windows -a`; COPIES (taken into a scratch folder) of the delegate, routines, schedule and handoff stores, of the
// project registry, of the request store and of the prompt-origin store (SQLite files are copied with `VACUUM INTO` from a read-only connection); the
// OpenCode database opened read-only. The topic store is a SCRATCH one inside that folder, never `~/.manta/topics`: every path this script writes goes
// through `assertScratchPath`, which refuses anything outside the scratch folder.
//
//   --no-model        no writer: every conversation that needs the model WAITS (there is no rougher plan to fall back to)
//   --model p/m       the writer for the model pass. It is built by the SAME function the box uses (`createTopicModel`, src/server/topics/wiring.mjs), over
//                     the box's own budget module, so the background-work setting IS consulted (and a re-sort goes over its plan-quota refusals, as on the box).
//                     `--model summary` takes the box's own Summary model (read from its configuration, nothing written)
//   --budget-state f  a COPY of background-budget.json: the real budget module runs over it in the scratch folder, its evidence log redirected there
//   --force-refusal r the budget copy is set so that `check` answers r (level-cap, off, exhausted, usd-cap, window-busy, projected-high, unavailable);
//                     level-cap is the state the box logged at 09:31 UTC on 11 Dec: weekly 5.97 % of a 5 % cap, the plan at 7 %
//   --fail-model m    the writer fails: no-writer, throw, invalid (an answer that is not JSON) or cost-cap (the planner's caps set to zero)
//   --clock <ISO>     the planner's, the budget's and the engine's clock (default: now)
//   --resort          copy the live topic store into the scratch folder, run the planner on it (a store whose applied run is older than the planner re-sorts:
//                     a verified copy is made first), apply the re-sort the way the box does, and print per project the active topics before and after
//   --cache <dir>     keep and reuse the model's answers there, one file per conversation content: a second run with the same cache makes no call
//   --apply-undo      after planning, apply the run to the scratch store, print the row counts, undo it, print them again
//   --apply           after planning, apply the run to the scratch store the way the box does on update (stage 3a: no model call, nothing posted) and print,
//                     per project, the project chat chosen and the topics by status. The applied store stays in the scratch folder (use --keep, then
//                     `node scripts/sidebar-roles-report.mjs --topics <scratch>/topics/state.sqlite`)
//   --project <slug>  print only that project's section (plus the totals)
//   --read-ms <n>     the time one conversation's messages may take to read (default: the box's own budget, `READ_BUDGET_MS`). The box is shared and often
//                     loaded: a larger value only changes whether a slow read is waited for, never what is read
//   --keep            leave the scratch folder in place (its path is printed)
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { READ_BUDGET_MS } from "../src/server/topics/migration.mjs";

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

export const FORCE_REFUSALS = Object.freeze(["level-cap", "off", "exhausted", "usd-cap", "window-busy", "projected-high", "unavailable"]);
export const FAIL_MODELS = Object.freeze(["no-writer", "throw", "invalid", "cost-cap"]);
const WEEK_MS = 7 * 24 * 3600_000;
const SESSION_MS = 5 * 3600_000;

function parseArgs(argv) {
  const a = { readMs: READ_BUDGET_MS, model: null, noModel: false, cache: null, applyUndo: false, apply: false, project: null, keep: false, state: join(homedir(), ".manta"), db: null, budgetState: null, forceRefusal: null, failModel: null, clock: null, resort: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--no-model") a.noModel = true;
    else if (k === "--apply-undo") a.applyUndo = true;
    else if (k === "--apply") a.apply = true;
    else if (k === "--resort") a.resort = true;
    else if (k === "--keep") a.keep = true;
    else if (["--model", "--cache", "--project", "--state", "--db"].includes(k)) a[k.slice(2)] = argv[++i];
    else if (k === "--budget-state") a.budgetState = argv[++i];
    else if (k === "--force-refusal") a.forceRefusal = argv[++i];
    else if (k === "--fail-model") a.failModel = argv[++i];
    else if (k === "--clock") a.clock = argv[++i];
    else if (k === "--read-ms") a.readMs = Number(argv[++i]);
    else throw new Error(`unknown argument ${k}`);
  }
  return validateArgs(a);
}

export function validateArgs(a) {
  if (a.model && a.noModel) throw new Error("--model and --no-model together make no sense");
  if (a.apply && a.applyUndo) throw new Error("--apply and --apply-undo together make no sense (one leaves the rows, the other takes them back)");
  if (a.forceRefusal && !FORCE_REFUSALS.includes(a.forceRefusal)) throw new Error(`--force-refusal wants one of ${FORCE_REFUSALS.join(", ")}`);
  if (a.failModel && !FAIL_MODELS.includes(a.failModel)) throw new Error(`--fail-model wants one of ${FAIL_MODELS.join(", ")}`);
  if (a.forceRefusal && !a.budgetState) throw new Error("--force-refusal needs --budget-state (the copy of the budget it is applied to)");
  if (a.clock && !Number.isFinite(Date.parse(a.clock))) throw new Error("--clock wants an ISO date");
  if ((a.budgetState || a.failModel) && !a.model) throw new Error("--budget-state and --fail-model need --model (they are about the writer)");
  return a;
}

/**
 * The box's background budget, as a module over a COPY of its state file (the real `createBackgroundBudget`; the copy and its evidence log live in the
 * scratch folder). The box's plan readings are not on disk, so the usage snapshot is rebuilt from the copy's own windows (the plan's last reported
 * percentage and reset). `forceRefusal` sets the copy so that `check` answers that reason.
 * @returns {{ budget: ReturnType<typeof import("../src/server/backgroundBudget.mjs").createBackgroundBudget>, evidence: object[], savedTo: string }}
 */
export async function buildBudgetCopy({ stateFile, scratch, configFile, forceRefusal = null, now }) {
  const { createBackgroundBudget } = await import("../src/server/backgroundBudget.mjs");
  const { adapterForProviderID } = await import("../src/server/usage.mjs");
  const stored = JSON.parse(readFileSync(stateFile, "utf8"));
  const savedTo = assertScratchPath(join(scratch, "background-budget.json"), scratch);
  const evidence = [];
  const cfg = JSON.parse(readFileSync(configFile, "utf8"))?.backgroundWork ?? {};
  const config = { level: cfg.level ?? "normal", dailyCapUsd: cfg.dailyCapUsd ?? 5, runWhenBusy: cfg.runWhenBusy === true };
  const windows = {};
  for (const [key, w] of Object.entries(stored.windows ?? {})) {
    if (!key.startsWith("claude:")) continue;
    const kind = key.slice("claude:".length);
    windows[kind] = { kind, pct: w.lastTick?.pct ?? 0, resetsAt: w.resetsAt, spanMs: kind === "weekly" ? WEEK_MS : SESSION_MS, active: true };
  }
  if (!windows.weekly) windows.weekly = { kind: "weekly", pct: 10, resetsAt: now + 3 * 24 * 3600_000, spanMs: WEEK_MS, active: true };
  const state = JSON.parse(JSON.stringify(stored));
  state.windows ??= {};
  let exhausted = false;
  let payg = false;
  let breaks = false;
  const wk = () => (state.windows["claude:weekly"] ??= { resetsAt: windows.weekly.resetsAt, windowStart: windows.weekly.resetsAt - WEEK_MS, bgPct: 0, batchPct: 0, bgTokensSinceTick: 0, batchTokensSinceTick: 0, bgNotInLedgerSinceTick: 0, lastTick: { at: now, pct: windows.weekly.pct }, tokensPerPct: null, hit100At: null, seenAt: now });
  if (forceRefusal === "level-cap") {
    // the state the box logged at 09:31 UTC on 11 Dec: weekly 5.97 % of a 5 % cap, the plan at 7 %
    Object.assign(wk(), { bgPct: 5.97, batchPct: 0, bgTokensSinceTick: 0, batchTokensSinceTick: 0 });
    windows.weekly.pct = 7;
  } else if (forceRefusal === "off") config.level = "off";
  else if (forceRefusal === "exhausted") exhausted = true;
  else if (forceRefusal === "usd-cap") { payg = true; config.dailyCapUsd = 0; }
  else if (forceRefusal === "window-busy") { config.runWhenBusy = false; if (windows.session) windows.session.pct = 95; else windows.session = { kind: "session", pct: 95, resetsAt: now + 3600_000, spanMs: SESSION_MS, active: true }; }
  else if (forceRefusal === "projected-high") { config.runWhenBusy = false; windows.weekly.pct = 96; windows.weekly.resetsAt = now + 12 * 3600_000; wk().resetsAt = windows.weekly.resetsAt; }
  else if (forceRefusal === "unavailable") breaks = true;
  const snapshot = { provider: "claude", kind: "subscription", exhausted, windows: Object.values(windows) };
  const budget = createBackgroundBudget({
    store: { load: async () => JSON.parse(JSON.stringify(state)), save: async (data) => void writeFileSync(savedTo, JSON.stringify(data)) },
    log: { append: (row) => void evidence.push(row) },
    configGet: async () => { if (breaks) throw new Error("the configuration can't be read"); return { backgroundWork: config }; },
    listSnapshots: () => [snapshot],
    adapterForProviderID: (providerID) => (payg ? null : adapterForProviderID(providerID)),
    resolveDefaultModel: async () => null,
    userAway: () => true,
    now: () => now,
  });
  return { budget, evidence, savedTo };
}

/** The writer's failure modes (`--fail-model`), over the same model object the box builds. */
function failing(model, mode, caps) {
  if (mode === "no-writer") return { ...model, resolveWriter: async () => null };
  if (mode === "throw") return { ...model, generate: async () => { throw new Error("the model failed (forced)"); } };
  if (mode === "invalid") return { ...model, generate: async () => "this is not JSON" };
  if (mode === "cost-cap") return { ...model, caps: { ...(caps ?? {}), callsPerRun: 0, callsPerDay: 0, inputTokensPerRun: 0, outputTokensPerRun: 0 } };
  return model;
}

/**
 * Everything the planner and the live engine read, copied into a scratch folder, and a planner built over it with the box's own model wiring.
 * @param {object} args  parsed CLI arguments (see the header)
 * @returns {Promise<object>} the world: `{ scratch, store, planner, makeEngine, modelCalls, evidence, budget, summary, now, clock, close }`
 */
export async function buildCorpusWorld(args) {
  const [sidebar, { TASKS }, { createTopicStore }, { createTopicPlanner }, { containerSlugs }, { readRequestFacts }, { createPromptOrigins }, { resolveDbPath }, { createOriginStore }, { createTopicModel }] = await Promise.all([
    import("./sidebar-roles-report.mjs"),
    import("../src/server/dbTasks.mjs"),
    import("../src/server/topics/store.mjs"),
    import("../src/server/topics/migration.mjs"),
    import("../src/server/topics/container.mjs"),
    import("../src/server/topics/requestFacts.mjs"),
    import("../src/server/promptOrigins.mjs"),
    import("../src/server/opencodeDb.mjs"),
    import("../src/server/commandOrigins.mjs"),
    import("../src/server/topics/wiring.mjs"),
  ]);
  const dbPath = args.db ?? resolveDbPath();
  if (!dbPath || !existsSync(dbPath) || statSync(dbPath).size === 0) throw new Error(`no readable OpenCode database at ${dbPath}`);
  const root = process.env.MANTA_REPORT_TMP ?? DEFAULT_SCRATCH_ROOT;
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, "topic-migration-"));
  const here = (name) => assertScratchPath(join(scratch, name), scratch, args.state);
  const clock = { now: args.clock ? Date.parse(args.clock) : Date.now() };
  const now = () => clock.now;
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
    // the scratch topic store: empty, or (--resort) a copy of the live one
    const storePath = args.resort ? sqliteCopyIntoScratch(join(state, "topics", "state.sqlite"), scratch, join("topics", "state.sqlite")) : here(join("topics", "state.sqlite"));
    if (!storePath) throw new Error("--resort needs the box's topic store (~/.manta/topics/state.sqlite): none found");
    const store = createTopicStore({ path: storePath, now });
    // The box's project registry also knows a folder by its git remote (another checkout of the same repository); that is not on disk as a path. For a folder the
    // first sorting already placed, the answer the box recorded then is the registry's answer: used when the path lookup finds nothing.
    const containerSet = containerSlugs(Object.values(registry?.projects ?? {}));
    const recorded = new Map();
    if (args.resort) for (const u of store.unitsOfRun(store.appliedRun()?.runId ?? "")) if (u.plan?.kind === "chat" && u.plan.project && u.plan.directory) recorded.set(u.plan.directory, u.plan.project);
    const modelCalls = { n: 0 };
    let model;
    let budgetCopy = null;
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
      if (args.budgetState) {
        const configFile = join(state, "config.json");
        budgetCopy = await buildBudgetCopy({ stateFile: args.budgetState, scratch, configFile, forceRefusal: args.forceRefusal, now: now() });
      }
      // the box's own model wiring: the same function builds it in wiring.mjs
      const generate = (a) => (modelCalls.n++, oc.generateTextStrict(a));
      model = createTopicModel({
        summaryModel: { resolveCheapWriter: async () => ({ providerID, modelID }) },
        oc: { generateTextStrict: args.wrapGenerate ? args.wrapGenerate(generate) : generate }, // `wrapGenerate`: a programmatic seam for experiments, not a flag
        budget: budgetCopy?.budget ?? null,
      });
      if (args.failModel) model = failing(model, args.failModel, model.caps);
    }
    const answerCache = args.cache ? fileAnswerCache(resolve(args.cache), state) : undefined;
    const markdown = [];
    const plannerLog = []; // what the planner said, kept for the gate's report (the keys dropped from model answers are named here)
    const planner = createTopicPlanner({
      store,
      now,
      log: (...a) => {
        plannerLog.push(a.join(" "));
        console.error("[planner]", ...a);
      },
      delayMs: 0,
      windows: async () => windows,
      jobs: async () => jobs,
      routineRuns: async () => routines?.runs ?? [],
      scheduleJobs: async () => schedule,
      requestFacts: async () => (requestsCopy ? readRequestFacts({ path: requestsCopy, now: now() }) : { requests: [] }),
      sessionFacts: async (a) => TASKS.topicSessionFacts(db, a),
      messages: async (ids) => TASKS.topicUnitMessages(db, { sessionIds: ids, maxChars: 600, answerChars: 240, answersFor: 400, budgetMs: args.readMs }),
      chainOf,
      successorOf,
      originOf: (id) => origins.getRecord(id),
      commandOf: (id) => commandOrigins.get(id),
      coverageStart: () => origins.userSessions().since,
      // the path lookup answers a folder inside a workspace root with that ROOT (a container, which is no project): the recorded answer is better then
      projectOf: async (directory) => {
        const found = lookup(directory);
        return found && !containerSet.has(found) ? found : recorded.get(directory) ?? found ?? null;
      },
      containers: async () => containerSet,
      homes: async () => homes,
      live: () => ({ running: new Set(), asks: new Map() }),
      model,
      answerCache,
      backup: (a) => engineRef.current?.backup(a) ?? Promise.resolve({ ok: false, reason: "no engine" }),
      writeReport: (md) => void markdown.push(md),
    });
    const engineRef = { current: null };
    /** The live engine over the same copies (what the box applies with): no model call, nothing posted. */
    const makeEngine = async ({ store: engineStore = store } = {}) => {
      const { createTopicsLive } = await import("../src/server/topics/engine.mjs");
      const { sourceMessageOfChild, requestTitleOfChild, requestTitleOfMessage } = await import("../src/server/topics/requestFacts.mjs");
      const counters = { posts: 0 };
      const engine = createTopicsLive({
        store: engineStore,
        now,
        log: (...a) => console.error("[apply]", ...a),
        handoff: { chainOf, successorOf },
        loadJobs: async () => jobs,
        loadScheduleJobs: async () => schedule,
        liveFacts: () => ({ running: new Set(), asks: new Map() }),
        history: async (a) => TASKS.topicHistory(db, a),
        messagesOf: async (sid) => TASKS.topicUnitMessages(db, { sessionIds: [sid], maxChars: 200, answerChars: 0, answersFor: 0, budgetMs: args.readMs }),
        originOf: (id) => origins.getRecord(id),
        commandOf: (id) => commandOrigins.get(id),
        coverageStart: () => origins.userSessions().since,
        // the request lookups the box wires (index.mjs), over the copy of its request store
        sourceMessageOfChild: (child) => (requestsCopy ? sourceMessageOfChild(child, { path: requestsCopy }) : null),
        requestTitleOfChild: (child) => (requestsCopy ? requestTitleOfChild(child, { path: requestsCopy }) : null),
        requestTitleOfMessage: (messageId) => (requestsCopy ? requestTitleOfMessage(messageId, { path: requestsCopy }) : null),
        postSynthetic: async () => { counters.posts++; throw new Error("the report never posts"); },
      });
      engineRef.current = engine;
      return Object.assign(engine, { counters });
    };
    return {
      scratch, store, planner, makeEngine, modelCalls, db, clock, now, markdown, plannerLog, requestsCopy,
      get evidence() { return budgetCopy?.evidence ?? []; },
      budgetSavedTo: budgetCopy?.savedTo ?? null,
      lastMarkdown: () => markdown.at(-1) ?? "",
      close() {
        planner.stop();
        engineRef.current?.stop?.();
        try { store.close(); } catch { /* already closed */ }
        try { db.close(); } catch { /* already closed */ }
        if (!args.keep) rmSync(scratch, { recursive: true, force: true });
      },
    };
  } catch (e) {
    if (!args.keep) rmSync(scratch, { recursive: true, force: true });
    throw e;
  }
}

/**
 * The active topics (waiting, in progress, open) of every project chat, each with why it is active; and what the engine counts as closed. Read from the store the engine reads.
 * `lastMessageAt(topicId)` (optional) answers for a whole-conversation topic, which has no message rows of its own: the plan's `lastMessageAt`.
 */
export async function activeTopics(engine, lastMessageAt = null) {
  const out = {};
  for (const thread of engine.live.threads()) {
    const { list, facts } = await engine.core.summaries(thread);
    const newest = new Map([...facts.stats].map(([id, s]) => [id, s.newest]));
    const iso = (t) => (Number.isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : "—");
    const active = list.filter((t) => !t.older && ["waiting", "inProgress", "open"].includes(t.status));
    out[thread.project] = {
      total: list.length,
      active: active.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        createdBy: t.createdBy,
        why: t.status === "waiting" ? `waiting: ${t.waiting?.text ?? ""}` : t.status === "inProgress" ? `running: ${t.work.filter((w) => ["running", "paused", "queued"].includes(w.state)).map((w) => w.title).join("; ") || "a turn"}` : `founder message at ${iso(newest.get(t.id) || lastMessageAt?.(t.id))}`,
      })),
      done: list.filter((t) => t.status === "done" && !t.older).length,
      older: list.filter((t) => t.older).length,
    };
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const w = await buildCorpusWorld(args);
  const { store, planner, modelCalls } = w;
  try {
    const t0 = Date.now();
    let engine = null;
    let before = null;
    if (args.resort) {
      engine = await w.makeEngine();
      before = await activeTopics(engine);
    }
    const result = await planner.runToCompletion();
    if (!result.finished) throw new Error(`the plan did not finish: ${JSON.stringify(result)}`);
    const report = result.report;
    let md = w.lastMarkdown();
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
      waiting: report.plan.totals.waiting,
      perRequestTopics: report.plan.totals.perRequestTopics,
      modelCallsThisRun: report.run.modelCalls,
      modelTokensInThisRun: report.run.modelTokensIn,
      modelTokensOutThisRun: report.run.modelTokensOut,
      modelCallsBehindPlans: report.plan.totals.modelCallsBehindPlans,
      overLimit: report.run.overLimit,
      durationMs: Date.now() - t0,
      planHash,
    };
    if (args.apply || args.resort) {
      engine ??= await w.makeEngine();
      const callsBefore = modelCalls.n;
      const applied = await engine.applyLatest();
      console.log(`\nApplied run ${applied.runId} to the scratch store: ${applied.applied} unit(s), ${applied.failed} failed; model calls during the apply: ${modelCalls.n - callsBefore}; posts attempted: ${engine.counters.posts}`);
      const after = await activeTopics(engine);
      const lines = [];
      const byStatus = {};
      for (const thread of engine.live.threads()) {
        const { list } = await engine.core.summaries(thread);
        const counts = list.reduce((o, t) => ((o[t.older ? "older" : t.status] = (o[t.older ? "older" : t.status] ?? 0) + 1), o), {});
        for (const [k, n] of Object.entries(counts)) byStatus[k] = (byStatus[k] ?? 0) + n;
        const unit = store.unitsOfRun(report.run.runId).find((u) => u.unitKey === `thread:${thread.project}`);
        lines.push(`  ${thread.project.padEnd(24)} project chat ${thread.key}${thread.liveSessionId !== thread.key ? ` (live ${thread.liveSessionId})` : ""} "${unit?.plan?.chosen?.title ?? ""}" — ${list.length} topic(s): ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}${before ? `; active ${before[thread.project]?.active.length ?? 0} → ${after[thread.project]?.active.length ?? 0}` : ""}`);
      }
      console.log(`Project chats and topics:\n${lines.join("\n") || "  (none)"}\nTopics by status over the whole box: ${JSON.stringify(byStatus)}`);
      const roles = engine.roleFacts();
      console.log(`Conversations that leave the sidebar (topicSource): ${roles.topicSources.size}; project chats: ${roles.projectChats.size}`);
      summary.apply = { runId: applied.runId, units: applied.applied, failed: applied.failed, modelCallsDuringApply: modelCalls.n - callsBefore, projectChats: engine.live.threads().length, topicsByStatus: byStatus, topicSources: roles.topicSources.size, activeBefore: before ? Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.active.length])) : null, activeAfter: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v.active.length])) };
      engine.stop();
    }
    if (args.applyUndo) {
      const counts = store.rowCounts();
      const applied = store.applyRun(report.run.runId);
      const afterApply = store.rowCounts();
      const undone = store.undoRun(report.run.runId);
      const afterUndo = store.rowCounts();
      const same = JSON.stringify(strip(counts)) === JSON.stringify(strip(afterUndo));
      console.log(`\nApply and undo on the scratch store (run ${report.run.runId}):\n  before:      ${JSON.stringify(strip(counts))}\n  after apply: ${JSON.stringify(strip(afterApply))} (${applied.applied} unit(s) applied, ${applied.failed.length} failed)\n  after undo:  ${JSON.stringify(strip(afterUndo))}\n  ${same ? "OK: the counts after undo equal the counts before apply" : "MISMATCH: undo left rows behind"} (undone: ${undone.undone})`);
      summary.applyUndo = { applied: applied.applied, failed: applied.failed.length, rowsAfterApply: strip(afterApply), countsRestored: same };
    }
    console.log(`\n${JSON.stringify(summary)}`);
    if (args.keep) console.log(`scratch folder kept: ${w.scratch}`);
  } finally {
    w.close();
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
