// wiring.mjs — builds the topic store and the planner out of the box's real parts (consolidated work, stage 2). index.mjs calls
// `createTopicsEngine` once beside the requests engine and hands the result to the RPC map. Everything it reaches is passed in, so a test can give it
// stand-ins that fail loudly when anything is written, registered or posted.
//
// What this engine may touch: the topic store (its own file), the report file beside it, and READS of everything else. It creates no session, posts
// no message, writes no request, job, routine, schedule or handoff record, and calls the project registry's read-only `lookup` only.
import { mkdirSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { createTopicPlanner } from "./migration.mjs";
import { readRequestFacts, requestStorePath } from "./requestFacts.mjs";
import { createTopicStore } from "./store.mjs";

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
 * @param {object} p
 * @param {() => { windows?: { opencodeSessionId?: string|null, name?: string }[], tmuxSession?: string }[]} p.projects  the sidebar's own project list (the box's cached tmux listing): read, never refreshed from here
 * @param {() => Promise<object[]>} p.loadJobs  every delegate record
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
 * @param {{ store?: object, requestStorePath?: string, reportFile?: string, now?: () => number, delayMs?: number, log?: Function }} [p.options]
 */
export function createTopicsEngine(p) {
  const { options = {} } = p;
  const store = options.store ?? createTopicStore();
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
    messages: (ids) => p.runDbTask("topicUnitMessages", { sessionIds: ids, maxChars: 600, answerChars: 240, answersFor: 400, budgetMs: 10_000 }, { timeoutMs: 20_000 }),
    chainOf: (sid) => p.handoff.chainOf(sid),
    successorOf: (sid) => p.handoff.successorOf(sid),
    originOf: (id) => p.promptOrigins.getRecord(id),
    commandOf: (id) => p.commandOf(id),
    coverageStart: () => p.promptOrigins.userSessions().since,
    projectOf: async (directory) => (await p.registry.lookup(directory))?.slug ?? null,
    homes: async () => (await p.agentHomes()) ?? { roots: [], leads: [] },
    live: () => {
      const running = new Set();
      const asks = new Map();
      for (const [sid, st] of Object.entries(p.windowStatus() ?? {})) {
        if (st?.running) running.add(sid);
        if (st?.attention === "question" || st?.attention === "permission" || st?.attentionBelow) asks.set(sid, 1);
      }
      return { running, asks };
    },
    model: { resolveWriter: () => p.summaryModel.resolveCheapWriter(null), generate: (a) => p.oc.generateTextStrict(a), budget: p.backgroundBudget },
    writeReport: (markdown) => writeReportFile(options.reportFile ?? reportPath(), markdown),
  });

  return {
    store,
    planner,
    start: () => planner.start(),
    sweep: () => planner.sweep(),
    stop: () => planner.stop(),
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
