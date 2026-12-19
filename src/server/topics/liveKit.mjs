// liveKit.mjs — a small world for the live topics engine's tests: a scratch topic store, a fixed clock, fake jobs / sessions / history, and every side effect
// (hints, posted cards, writer calls) recorded. Test infrastructure only; production code never imports it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore } from "./store.mjs";
import { createTopicsLive } from "./engine.mjs";
import { chainOfSuccessors } from "./testKit.mjs";

export const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;

/** A delegate record the way the engine reads it. */
export const job = (id, over = {}) => ({
  id, name: `slug-${id}`, title: `Task ${id}`, status: "running", parentSessionID: "ses_chat", childSessionID: `ses_child_${id}`, createdAt: NOW - HOUR, startedAt: NOW - HOUR,
  finishedAt: null, agentName: "Dev", launchState: "running", ...over,
});

/**
 * @param {{ successors?: Record<string,string>, jobs?: object[], openDecision?: () => Promise<(job: object) => boolean>, schedule?: object[], running?: string[], asks?: Record<string,string>, history?: Function,
 *   projects?: Record<string,string>, thread?: false|object, postFails?: number|"gone", writer?: Function|null, forge?: Function, origins?: Record<string,string>, requestTitles?: Record<string,string>, messageRequestTitles?: Record<string,string>, jobsOnItem?: (ref: { item: string, project: string|null }) => string[],
 *   isUserMessage?: Function, now?: number }} [spec]
 */
export function makeLive(spec = {}) {
  const dir = mkdtempSync(join(tmpdir(), "topics-live-"));
  const clock = { now: spec.now ?? NOW };
  const store = createTopicStore({ path: join(dir, "topics", "state.sqlite"), now: () => clock.now });
  const successors = spec.successors ?? {};
  const chainOf = chainOfSuccessors(successors);
  const state = {
    jobs: spec.jobs ?? [],
    schedule: spec.schedule ?? [],
    running: new Set(spec.running ?? []),
    asks: new Map(Object.entries(spec.asks ?? {})),
    postFails: spec.postFails ?? 0,
    liveCards: new Map(),
  };
  const rec = { hints: [], posts: [], history: [], writer: [], forge: [], logs: [] };
  const deps = {
    store,
    now: () => clock.now,
    log: (...a) => rec.logs.push(a.join(" ")),
    hintEveryMs: spec.hintEveryMs ?? 60,
    handoff: { chainOf, successorOf: (sid) => successors[sid] ?? null },
    loadJobs: async () => state.jobs,
    ...(spec.openDecision ? { openDecision: spec.openDecision } : {}),
    loadScheduleJobs: async () => state.schedule,
    liveFacts: () => ({ running: state.running, asks: state.asks }),
    projectOfSession: async (sid) => (spec.projects?.[sid] ? { slug: spec.projects[sid] } : null),
    projectName: async (slug) => (slug === "envie" ? "Envie" : null),
    sessionTitle: (sid) => (sid === "ses_old" ? "Old conversation" : null),
    isUserMessage: spec.isUserMessage ?? (async () => true),
    history: async (a) => {
      rec.history.push(a);
      if (spec.history) return spec.history(a);
      return {};
    },
    messagesOf: async () => ({ complete: true, sessions: {} }),
    originOf: (id) => (spec.origins?.[id] ? { origin: spec.origins[id] } : null),
    commandOf: (id) => spec.commands?.[id] ?? null,
    coverageStart: () => spec.coverageStart ?? null,
    postSynthetic: async (sid, body) => {
      if (state.postGate) await state.postGate; // a test holds the answer
      if (state.postFails === "gone") throw Object.assign(new Error("gone"), { status: 404 });
      if (state.postFails > 0) {
        state.postFails--;
        throw new Error("opencode is restarting");
      }
      rec.posts.push({ sid, body });
    },
    forgePulls: async (a) => {
      rec.forge.push(a);
      return spec.forge ? spec.forge(a) : { ok: false, reason: "no_forge" };
    },
    // a string names the message only; `{ messageId, guessed }` says whether the caller named it, like the request store
    sourceOfChild: (child) => {
      const v = spec.sourceMessages?.[child];
      return v ? (typeof v === "string" ? { messageId: v } : v) : null;
    },
    requestTitleOfChild: (child) => spec.requestTitles?.[child] ?? null,
    requestTitleOfMessage: (messageId) => spec.messageRequestTitles?.[messageId] ?? null,
    jobsOnItem: async (ref) => spec.jobsOnItem?.(ref) ?? [],
    writer: spec.writer === undefined ? null : spec.writer && (async (a) => (rec.writer.push(a), spec.writer(a))),
    liveCards: { running: (id) => state.liveCards.get(id)?.running === true, ids: (id) => state.liveCards.get(id)?.ids ?? [] },
    publish: (evt) => rec.hints.push(evt),
  };
  let engine = createTopicsLive(deps);
  const live = engine.live;
  if (spec.thread !== false) live.createThread({ project: "envie", key: "ses_chat", liveSessionId: "ses_chat", createdBy: "migration", ...(spec.thread ?? {}) });
  rec.hints.length = 0;
  return {
    get engine() { return engine; },
    live, store, clock, state, rec, deps,
    /** A restart of the box: a new engine over the same file. */
    restart() {
      engine.stop();
      engine = createTopicsLive({ ...deps, live: undefined });
      return engine;
    },
    /** A topic with member messages in the live chat. */
    topic(id, { title = `Topic ${id}`, messages = [], createdBy = "manta", at = NOW - 5 * HOUR, sessionId = "ses_chat", doneAt = null, doneKind = null } = {}) {
      live.createTopic({ id, project: "envie", threadKey: "ses_chat", title, createdBy, at });
      messages.forEach((m, i) => live.setRow({ sessionId, messageId: m, topicId: id, reason: "manta", at: at + i }));
      if (doneAt) live.setDone({ id, at: doneAt, kind: doneKind ?? "done" });
      return id;
    },
    /** A topic of ANOTHER project's chat (its own thread), for the refusals that keep one project's tools off another's topics. */
    foreignTopic(id = "t_x") {
      live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
      live.createTopic({ id, project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
      return id;
    },
    close: () => {
      engine.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
