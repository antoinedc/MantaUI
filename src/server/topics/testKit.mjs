// testKit.mjs — a small world for the planner's tests: a synthetic OpenCode V2 database, the stores' records as plain arrays, and a planner built on
// them. Test infrastructure only; production code never imports it.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFixtureDb } from "../fixtures/opencodeV2DbFixture.mjs";
import { TASKS } from "../dbTasks.mjs";
import { attachArchive } from "../historyArchiveFile.mjs";
import { createTopicStore } from "./store.mjs";
import { createTopicPlanner } from "./migration.mjs";

export const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
export const DAY = 24 * 3600_000;
export const AGENT_ROOTS = { roots: ["/home/u/.manta/agents"], leads: ["manta"] };
export const LEAD_HOME = "/home/u/.manta/agents/manta/home";
export const AGENT_HOME = "/home/u/.manta/agents/dev/home";

/** `chainOf` for a map of session → successor (every session of the handoff chain, the session itself first). */
export const chainOfSuccessors = (successors) => {
  const predecessors = Object.fromEntries(Object.entries(successors).map(([a, b]) => [b, a]));
  return (sid) => {
    const out = [sid];
    for (let s = predecessors[sid]; s; s = predecessors[s]) out.push(s);
    for (let s = successors[sid]; s; s = successors[s]) out.push(s);
    return out;
  };
};

/** A request record the way requestFacts.mjs returns it. */
let reqCount = 0;
export const request = (id, sourceSession, sourceMessageId, over = {}) => ({
  id, revision: 1, title: id, sourceSession, sourceMessageId, createdAt: NOW - 10 * DAY + ++reqCount, project: "envie",
  commits: [], evidence: [`ev_${id}`], refs: [], inputs: [], childSessions: [], ...over,
});

/**
 * @param {{ sessions: object[], messages: [string, string, number, string, string?][], jobs?: object[], routineRuns?: object[], schedule?: object[],
 *   requests?: object[], commands?: Record<string, object>, coverageStart?: number|null, successors?: Record<string,string>, origins?: Record<string,string>, projects?: Record<string,string>, windows?: object[],
 *   live?: { running?: string[], asks?: Record<string,number> }, writer?: Function|null, budget?: object|null, caps?: object, readBudgetMs?: number,
 *   readFails?: string[], now?: number, delayMs?: number }} spec
 *   `messages`: [sessionId, messageId, time, "user"|"assistant", text]
 */
export async function makeWorld(spec) {
  const messages = spec.messages.map(([sessionId, id, timeCreated, role, text]) => ({ sessionId, id, timeCreated, role, text }));
  const fx = await createFixtureDb({
    sessions: spec.sessions.map((s) => ({ id: s.id, parentId: s.parentId, directory: s.directory, title: s.title ?? "", agent: s.agent, timeCreated: s.createdAt ?? NOW - 20 * DAY, timeUpdated: s.updatedAt ?? NOW - DAY })),
    messages: messages.map((m) => ({ id: m.id, sessionId: m.sessionId, timeCreated: m.timeCreated, data: { role: m.role === "user" ? "user" : "assistant" } })),
    parts: messages.map((m) => ({ id: `p_${m.id}`, messageId: m.id, sessionId: m.sessionId, timeCreated: m.timeCreated, data: { type: "text", text: m.text ?? "" } })),
  });
  const db = new DatabaseSync(fx.dbPath);
  attachArchive(db, fx.dbPath); // the views every history handle has
  const dir = mkdtempSync(join(tmpdir(), "topics-world-"));
  const store = createTopicStore({ path: join(dir, "topics", "state.sqlite"), now: () => clock.now });
  const clock = { now: spec.now ?? NOW };
  const successors = spec.successors ?? {};
  const chainOf = chainOfSuccessors(successors);
  const calls = { writer: 0, messages: [], projectOf: [], reports: [] };
  const state = { readFails: new Set(spec.readFails ?? []), readFlaky: new Set(spec.readFlaky ?? []), jobs: spec.jobs ?? [], requests: spec.requests ?? [], writer: spec.writer ?? null, budget: spec.budget ?? null, live: spec.live ?? {} };
  const deps = {
    store,
    now: () => clock.now,
    log: () => {},
    windows: async () => spec.windows ?? spec.sessions.map((s) => ({ workspace: "ws", sessionId: s.id, name: s.title ?? s.id })),
    jobs: async () => state.jobs,
    routineRuns: async () => spec.routineRuns ?? [],
    scheduleJobs: async () => spec.schedule ?? [],
    requestFacts: async () => ({ requests: state.requests }),
    sessionFacts: async (a) => TASKS.topicSessionFacts(db, a),
    messages: async (ids) => {
      calls.messages.push(ids);
      if (ids.some((i) => state.readFails.has(i))) return { sessions: {}, complete: false };
      if (ids.some((i) => state.readFlaky?.has(i))) {
        ids.forEach((i) => state.readFlaky.delete(i));
        return { sessions: {}, complete: false };
      }
      return TASKS.topicUnitMessages(db, { sessionIds: ids, budgetMs: spec.readBudgetMs ?? 10_000 });
    },
    chainOf,
    successorOf: (sid) => successors[sid] ?? null,
    originOf: (id) => (spec.origins?.[id] ? { origin: spec.origins[id] } : null),
    commandOf: (id) => spec.commands?.[id] ?? null,
    coverageStart: async () => spec.coverageStart ?? null,
    projectOf: async (dirPath) => (calls.projectOf.push(dirPath), spec.projects?.[dirPath] ?? null),
    containers: async () => new Set(spec.containers ?? []),
    homes: async () => AGENT_ROOTS,
    live: () => ({ running: new Set(state.live.running ?? []), asks: new Map(Object.entries(state.live.asks ?? {})) }),
    model: state.writer === null ? undefined : { resolveWriter: async () => ({ providerID: "p", modelID: "cheap" }), generate: async (a) => (calls.writer++, state.writer(a)), budget: state.budget, caps: spec.caps, ...(spec.summary ? { summary: spec.summary } : {}) },
    writeReport: async (md) => void calls.reports.push(md),
    delayMs: spec.delayMs ?? 0,
  };
  const planner = createTopicPlanner(deps);
  return {
    deps, planner, store, calls, clock, state, db,
    /** A message typed into a conversation after the world was built. */
    addUser: (sessionId, id, at, text) => {
      const seq = Number(db.prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM session_message WHERE session_id = ?").get(sessionId).n);
      db.prepare("INSERT INTO main.session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)").run(id, sessionId, "user", seq, at, at, JSON.stringify({ text, time: { created: at } }));
    },
    /** Plan one full run to the end. */
    run: async () => (await planner.runToCompletion()).report,
    plans: (runId) => Object.fromEntries(store.unitsOfRun(runId).map((u) => [u.unitKey, u])),
    /** The plan of the conversation whose first session is `root`. */
    unit: (runId, root) => store.unitsOfRun(runId).find((u) => u.plan?.root === root)?.plan ?? null,
    done: () => {
      planner.stop();
      store.close();
      db.close();
      fx.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A writer reply that puts the given messages (by their number in the window) into one topic each. */
export const reply = (topics, plainChat = []) => JSON.stringify({ topics: topics.map(([title, ids]) => ({ title, messageIds: ids })), plainChat });
