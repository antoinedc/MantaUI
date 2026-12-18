// wiring.mjs — builds the topic store and the planner out of the box's real parts (consolidated work, stage 2). index.mjs calls
// `createTopicsEngine` once beside the requests engine and hands the result to the RPC map. Everything it reaches is passed in, so a test can give it
// stand-ins that fail loudly when anything is written, registered or posted.
//
// What this engine may touch: the topic store (its own file), the report file beside it, and READS of everything else. It creates no session, posts
// no message, writes no request, job, routine, schedule or handoff record, and calls the project registry's read-only `lookup` only.
import { mkdirSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { createTopicPlanner, READ_BUDGET_MS } from "./migration.mjs";
import { readRequestFacts, requestStorePath } from "./requestFacts.mjs";
import { createTopicStore } from "./store.mjs";
import { createTopicsLive } from "./engine.mjs";
import { estimateTokens, MODEL_CAPS, TOPIC_WORK_TYPE } from "./modelPass.mjs";
import { PLANNER_VERSION } from "./unitPlan.mjs";

/** Where the latest report is written as Markdown. */
export const reportPath = () => statePath("topics", "migration-report.md");

/** Write a file in one atomic step, readable by the box's user only. */
export function writeReportFile(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * What the one-time re-sort may do over the background-work limit: the refusals that are about the plan's quota only. It still stops on `off` (the
 * person's own setting), `exhausted`, `usd-cap` (money) and `unavailable`, and a call on a pay-per-token key is decided by the plain budget (its refusal
 * is a dollar cap, which is never one of these).
 */
export const RESORT_OVERRIDES = Object.freeze(["level-cap", "window-busy", "projected-high"]);

/**
 * The ONE budget gate of topic sorting, for the box and for the corpus gate script alike. A call asks the box's background budget; a refusal in
 * RESORT_OVERRIDES is let through only for a pass that belongs to a re-sort run (`resort: true`). Every call is still booked with the budget's own
 * `record`; what went ahead over which refusal is counted for the log line and the report (`takeSummary`).
 * @param {{ budget: { check: Function, record: Function } }} p
 */
export function createTopicBudgetGate({ budget }) {
  const byReason = {};
  return {
    async check({ workType = TOPIC_WORK_TYPE, model, resort = false } = {}) {
      const d = await budget.check({ workType, model, quiet: true });
      if (d?.ok || resort !== true || !RESORT_OVERRIDES.includes(d?.reason)) return d;
      return { ...d, ok: true, overridden: d.reason };
    },
    record({ over, ...a } = {}) {
      if (over) byReason[over] = (byReason[over] ?? 0) + 1;
      return budget.record(a);
    },
    /** The calls that went ahead over a refusal since the last time this was read. */
    takeSummary() {
      const total = Object.values(byReason).reduce((a, b) => a + b, 0);
      const out = { total, byReason: { ...byReason } };
      for (const k of Object.keys(byReason)) delete byReason[k];
      return out;
    },
  };
}

/**
 * The hand-off join check (floor.mjs): is this work part of an open topic? It counts toward the topics' daily call ledger and its cap (the one the sorting
 * planner uses); over the cap it refuses, and the floor then makes a new topic.
 * @param {{ store: { modelUsage: Function, addModelUsage: Function }, now: () => number, oneShot: (a: { instruction: string, sessionId: string|null, signal?: AbortSignal }) => Promise<{ text: string, inTokens: number, outTokens: number }> }} p
 */
export function createJoinCheck({ store, now, oneShot }) {
  return async function joinCheck({ instruction, sessionId, signal }) {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (store.modelUsage(day).calls >= MODEL_CAPS.callsPerDay) throw new Error("cost cap: calls per day");
    const r = await oneShot({ instruction, sessionId, signal });
    store.addModelUsage(day, { calls: 1, inTokens: r.inTokens, outTokens: r.outTokens });
    return r.text;
  };
}

/**
 * The model side of the planner, built from the box's own parts: the Summary model's writer, the hidden-session one-shot, and the gate above over the
 * background budget. The corpus gate script builds its planner with this same function.
 * @param {{ summaryModel: { resolveCheapWriter: (sid: string|null) => Promise<{ providerID: string, modelID: string }|null> }, oc: { generateTextStrict: Function },
 *   budget?: { check: Function, record: Function }|null, caps?: object }} p
 */
export function createTopicModel({ summaryModel, oc, budget = null, caps }) {
  const gate = budget ? createTopicBudgetGate({ budget }) : null;
  return { resolveWriter: () => summaryModel.resolveCheapWriter(null), generate: (a) => oc.generateTextStrict(a), budget: gate, summary: () => gate?.takeSummary() ?? null, ...(caps ? { caps } : {}) };
}

/**
 * @param {object} p
 * @param {() => { windows?: { opencodeSessionId?: string|null, name?: string }[], tmuxSession?: string }[]} p.projects  the sidebar's own project list (the box's cached tmux listing): read, never refreshed from here
 * @param {() => Promise<object[]>} p.loadJobs  every delegate record
 * @param {() => Promise<(job: object) => boolean>} [p.openDecision]  the shared open-decision test (`openDecision.mjs`) bound to the tasks marked Done
 * @param {() => Promise<string[]>} p.runSessionIds  the sessions routine runs name
 * @param {() => Promise<object[]>} p.loadScheduleJobs
 * @param {{ lookup: (directory: string) => Promise<{ slug: string }|null> }} p.registry  only `lookup` is ever called
 * @param {{ getRecord: (messageId: string) => { origin?: string, sourceRef?: string|null }|null, userSessions: () => { since: number|null } }} p.promptOrigins  `userSessions().since` = when the box began recording who sent each prompt; it THROWS when the record can't be read
 * @param {(messageId: string) => object|null} p.commandOf  the slash command record of a message a person ran
 * @param {{ chainOf: (sid: string) => string[], successorOf: (sid: string) => string|null }} p.handoff
 * @param {() => Promise<{ roots: string[], leads: string[] }|null>} p.agentHomes
 * @param {() => Record<string, { running?: boolean, attention?: string|null, attentionBelow?: string|null }>} p.windowStatus
 * @param {(task: string, args: object, opts?: object) => Promise<any>} p.runDbTask
 * @param {{ resolveCheapWriter: (sid: string|null) => Promise<{ providerID: string, modelID: string }|null> }} p.summaryModel
 * @param {{ generateTextStrict: Function }} p.oc
 * @param {{ check: Function, record: Function }} p.backgroundBudget
 * Stage 3a (all optional: without them the live engine still reads and records, it just places, posts and looks up nothing):
 * @param {() => Promise<Set<string>>} [p.containers]  the slugs of registered folders that hold other registered projects (`container.mjs`): not projects
 * @param {(sessionId: string) => Promise<{ slug: string }|null>} [p.projectOfSession]  a led chat of a registered project (the first-send rule)
 * @param {(slug: string) => string|null} [p.projectName]
 * @param {(sessionId: string) => string|null} [p.sessionTitle]
 * @param {(sessionId: string, messageId: string) => Promise<boolean>} [p.isUserMessage]
 * @param {(sessionId: string, body: object) => Promise<unknown>} [p.postSynthetic]  the outcome card's poster (`oc.postSynthetic`)
 * @param {(a: { cwd: string, branch: string }) => Promise<object>} [p.forgePulls]
 * @param {(childSessionId: string) => { messageId: string, sessionId: string|null, guessed?: boolean }|null} [p.sourceOfChild]
 * @param {(childSessionId: string) => string|null} [p.requestTitleOfChild]
 * @param {(messageId: string) => string|null} [p.requestTitleOfMessage]
 * @param {(ref: { item: string, project: string|null }) => Promise<string[]>|string[]} [p.jobsOnItem]  the tasks linked to a tracker item (the floor's item rule)
 * @param {(evt: object) => void} [p.publish]
 * @param {{ running?: Function, ids?: Function }} [p.liveCards]  stage 4a
 * @param {{ store?: object, requestStorePath?: string, reportFile?: string, now?: () => number, delayMs?: number, log?: Function }} [p.options]
 */
export const WINDOW_STATUS_TTL_MS = 2_000;

export function createTopicsEngine(p) {
  const { options = {} } = p;
  const store = options.store ?? createTopicStore();
  // Every window's status is computed over all of the box's windows, and the topics engine asks for it once per thread
  // it summarizes: on a busy box that was a tenth of the server's main thread. Running/asking state a second or two old
  // is fine for SUMMARIES, so one computation is shared for WINDOW_STATUS_TTL_MS. Anything that ACTS on the state (posting
  // an outcome card, closing a topic and its refusals) reads it fresh (`liveFactsFresh`): a turn that has just started
  // must not be missed.
  let statusCache = null;
  const windowStatus = () => {
    const t = Date.now();
    if (!statusCache || t - statusCache.at >= WINDOW_STATUS_TTL_MS) statusCache = { at: t, value: p.windowStatus?.() ?? {} };
    return statusCache.value;
  };
  const freshWindowStatus = () => p.windowStatus?.() ?? {};
  const readRequests = () => readRequestFacts({ path: options.requestStorePath ?? requestStorePath(), now: (options.now ?? Date.now)() });
  const planner = createTopicPlanner({
    store,
    now: options.now,
    delayMs: options.delayMs,
    log: options.log,
    windows: async () => {
      const out = [];
      for (const proj of p.projects() ?? []) for (const w of proj.windows ?? []) out.push({ workspace: proj.tmuxSession ?? "", sessionId: w.opencodeSessionId ?? null, name: w.name ?? "" });
      return out;
    },
    jobs: () => p.loadJobs(),
    routineRuns: async () => (await p.runSessionIds()).map((sessionID) => ({ sessionID })),
    scheduleJobs: () => p.loadScheduleJobs(),
    requestFacts: async () => readRequests(),
    sessionFacts: (a) => p.runDbTask("topicSessionFacts", a, { timeoutMs: 20_000 }),
    messages: (ids) => p.runDbTask("topicUnitMessages", { sessionIds: ids, maxChars: 600, answerChars: 240, answersFor: 400, budgetMs: READ_BUDGET_MS }, { timeoutMs: READ_BUDGET_MS + 15_000 }),
    chainOf: (sid) => p.handoff.chainOf(sid),
    successorOf: (sid) => p.handoff.successorOf(sid),
    originOf: (id) => p.promptOrigins.getRecord(id),
    commandOf: (id) => p.commandOf(id),
    coverageStart: () => p.promptOrigins.userSessions().since,
    projectOf: async (directory) => (await p.registry.lookup(directory))?.slug ?? null,
    containers: p.containers,
    homes: async () => (await p.agentHomes()) ?? { roots: [], leads: [] },
    live: () => {
      const running = new Set();
      const asks = new Map();
      for (const [sid, st] of Object.entries(windowStatus())) {
        if (st?.running) running.add(sid);
        if (st?.attention === "question" || st?.attention === "permission" || st?.attentionBelow) asks.set(sid, 1);
      }
      return { running, asks };
    },
    model: createTopicModel({ summaryModel: p.summaryModel, oc: p.oc, budget: p.backgroundBudget }),
    backup: (a) => liveEngine.backup(a),
    writeReport: (markdown) => writeReportFile(options.reportFile ?? reportPath(), markdown),
  });

  const factsOf = (status) => {
    const running = new Set();
    const asks = new Map();
    for (const [sid, st] of Object.entries(status)) {
      if (st?.running) running.add(sid);
      if (st?.attention === "permission") asks.set(sid, "permission");
      else if (st?.attention === "question" || st?.attentionBelow) asks.set(sid, "question");
    }
    return { running, asks };
  };
  const liveFacts = () => factsOf(windowStatus());
  const liveFactsFresh = () => factsOf(freshWindowStatus());
  /** One call on the Summary model, on a hidden session, inside the background budget: the single path of the quiet-close writer and the hand-off join check. */
  async function oneShot({ instruction, sessionId, signal }) {
    const model = await p.summaryModel.resolveCheapWriter(sessionId);
    if (!model) throw new Error("no writer");
    const gate = p.backgroundBudget ? await p.backgroundBudget.check({ workType: TOPIC_WORK_TYPE, model }) : { ok: true };
    if (!gate?.ok) throw new Error("background budget");
    const text = await p.oc.generateTextStrict({ instruction, model: { providerID: model.providerID, modelID: model.modelID }, ...(signal ? { signal } : {}) });
    await p.backgroundBudget?.record?.({ workType: TOPIC_WORK_TYPE, model, usage: { input: estimateTokens(instruction), output: estimateTokens(text) }, inLedger: false });
    return { text, inTokens: estimateTokens(instruction), outTokens: estimateTokens(text) };
  }
  /** The cheap writer's "where it stood" for a topic that went quiet. */
  async function writer({ input, sessionId }) {
    const instruction = `Below is a conversation topic that went quiet. In at most three short plain sentences say what was settled and what was left open. No heading, no list, no advice.\n\n${input}`;
    return (await oneShot({ instruction, sessionId })).text;
  }
  const joinCheck = createJoinCheck({ store, now: options.now ?? Date.now, oneShot });
  const history = (args) => p.runDbTask("topicHistory", args, { timeoutMs: 8_000 });
  const liveEngine = createTopicsLive({
    store,
    now: options.now,
    log: options.log,
    handoff: p.handoff,
    loadJobs: p.loadJobs,
    openDecision: p.openDecision,
    loadScheduleJobs: p.loadScheduleJobs,
    liveFacts,
    liveFactsFresh,
    projectOfSession: p.projectOfSession,
    projectName: p.projectName,
    sessionTitle: p.sessionTitle,
    isUserMessage: p.isUserMessage,
    history,
    messagesOf: (sid) => p.runDbTask("topicUnitMessages", { sessionIds: [sid], maxChars: 200, answerChars: 0, answersFor: 0, budgetMs: 8_000 }, { timeoutMs: 12_000 }),
    originOf: (id) => p.promptOrigins.getRecord(id),
    commandOf: (id) => p.commandOf(id),
    coverageStart: () => p.promptOrigins.userSessions().since,
    postSynthetic: p.postSynthetic,
    forgePulls: p.forgePulls,
    sourceOfChild: p.sourceOfChild,
    requestTitleOfChild: p.requestTitleOfChild,
    requestTitleOfMessage: p.requestTitleOfMessage,
    jobsOnItem: p.jobsOnItem,
    writer,
    joinCheck,
    liveCards: p.liveCards,
    publish: p.publish,
  });

  /**
   * A planner version is applied ONCE (spec §13): after its run has been applied, and nothing of it is still waiting for the model (or for a read), the
   * planner starts no new run, so there is no daily re-plan and no daily model spend. A box that applied an OLDER version is not done: it re-sorts. The
   * apply itself keeps resuming the run's unapplied units. A store that can't be read counts as "not applied yet": the planner's own tick then meets the
   * same error, logs it once and switches sorting off.
   */
  const planningIsOver = () => {
    try {
      const applied = store.appliedRun();
      return applied !== null && applied.version >= PLANNER_VERSION && store.retryableCount(applied.runId) === 0;
    } catch {
      return false; // reported by the planner's tick, which opens the same store right after
    }
  };

  return {
    store,
    planner,
    live: liveEngine,
    start: () => {
      if (!planningIsOver()) planner.start();
    },
    /** The 60 s sweep: the planner (carries a run on, or starts the first one) until the migration has been applied, then everything the live engine keeps up. */
    sweep: async () => {
      await Promise.all([planningIsOver() ? null : planner.sweep(), liveEngine.sweep()]);
    },
    stop: () => {
      planner.stop();
      liveEngine.stop();
    },
    /**
     * `topics:migration {runId?}` — the named run (else the newest that finished, else the newest) and its report. Reads the store only.
     * @returns {{ run: object|null, report: object|null }}
     */
    migration(input) {
      const runId = typeof input?.runId === "string" && input.runId ? input.runId : undefined;
      const run = runId ? store.latestRun({ runId }) : (store.latestRun({ finishedOnly: true }) ?? store.latestRun());
      if (!run) return { run: null, report: null };
      return { run: { runId: run.runId, version: run.version, mode: run.mode, startedAt: run.startedAt, finishedAt: run.finishedAt }, report: run.report };
    },
  };
}
