// Test helpers for background routing: an in-memory sqlite store in a throwaway folder, a fake opencode, a manual clock and a scripted "model".
// Not a test file (no `.test.mjs`): the node:test glob never runs it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackgroundEngine } from "./engine.mjs";
import { createBackgroundStore } from "./store.mjs";

const nodeSqlite = await import("node:sqlite");

export function manualClock(start = 1_700_000_000_000) {
  let t = start;
  const timers = new Set();
  return {
    now: () => t,
    advance(ms) {
      t += ms;
      for (const h of [...timers]) {
        if (h.at <= t && timers.has(h)) {
          timers.delete(h);
          h.fn();
        }
      }
    },
    setTimer(fn, ms) {
      const h = { fn, at: t + ms, unref() {} };
      timers.add(h);
      return h;
    },
    clearTimer(h) {
      timers.delete(h);
    },
    pending: () => timers.size,
  };
}

/**
 * node:sqlite with a switch: while `flaky.failWrites` is true every INSERT / UPDATE / DELETE fails the way a full disk does
 * (SQLITE_FULL, errcode 13), reads and BEGIN / COMMIT still work.
 */
export function flakySqlite() {
  const real = nodeSqlite;
  const flaky = { failWrites: false, module: null };
  class FlakyDb extends real.DatabaseSync {
    prepare(sql) {
      const st = super.prepare(sql);
      if (!/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) return st;
      return new Proxy(st, {
        get(target, prop) {
          if (prop === "run") {
            return (...a) => {
              if (flaky.failWrites) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
              return target.run(...a);
            };
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    }
  }
  flaky.module = { DatabaseSync: FlakyDb };
  return flaky;
}
export function tempStore(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-bg-"));
  const clock = opts.clock ?? manualClock();
  const store = createBackgroundStore({ path: join(dir, "background", "state.sqlite"), now: clock.now, warn: () => {}, ...opts.store });
  return { store, dir, clock, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * A whole engine over a temp store with a fake opencode.
 * `script({ sessionId, text, n, engine })` is the "model": called once per prompt sent to a hidden session (after the send is accepted);
 * it may call `engine.decide(...)` and then ends the turn with `end(sessionId, outcome)`.
 */
export function harness({ script = async () => {}, target = {}, scheduleJobs = {}, deps = {}, nowStart, store: storeOpts } = {}) {
  const clock = manualClock(nowStart);
  const t = tempStore({ clock, store: storeOpts });
  const calls = { createSession: [], sendPrompt: [], deleteSession: [], abort: [], fallback: [], synthetic: [], ask: [], hints: [], hold: [], clear: [], cardChanged: [] };
  const prompts = new Map(); // sessionId -> count
  const alive = new Set();
  let engine;
  const targetInfo = {
    routable: true,
    project: { slug: "proj", name: "Proj" },
    directory: "/work/proj",
    agent: "build",
    model: { providerID: "anthropic", id: "claude-x" },
    permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    ...target,
  };
  const oc = {
    async createSession(a) {
      calls.createSession.push(a);
      alive.add(a.id);
      return { id: a.id };
    },
    async sendPrompt(a) {
      calls.sendPrompt.push(a);
      const n = (prompts.get(a.sessionId) ?? 0) + 1;
      prompts.set(a.sessionId, n);
      setImmediate(() => {
        Promise.resolve(script({ sessionId: a.sessionId, text: a.text, n, engine, end: (sid, outcome = "succeeded") => engine.observeRaw({ type: `session.execution.${outcome}`, data: { sessionID: sid } }) })).catch((e) => {
          throw e;
        });
      });
    },
    async deleteSessionRaw(sid) {
      calls.deleteSession.push(sid);
      alive.delete(sid);
    },
    async abortSession(sid) {
      calls.abort.push(sid);
    },
  };
  engine = createBackgroundEngine({
    store: t.store,
    oc,
    classifyTarget: async (sid) => (typeof targetInfo.routable === "function" ? targetInfo.routable(sid) : targetInfo),
    deliverFallback: async (a) => {
      if (deps.deliverFallback) await deps.deliverFallback(a);
      calls.fallback.push(a);
      return deps.fallbackResult ?? { delivered: true, queued: false };
    },
    postSynthetic: async (sid, body) => {
      if (deps.postSynthetic) return deps.postSynthetic(sid, body);
      calls.synthetic.push({ sid, body });
    },
    postAsk: async (a) => {
      if (deps.postAsk) return deps.postAsk(a);
      calls.ask.push(a);
    },
    messageAdmitted: deps.messageAdmitted ?? (async () => true),
    scheduleJob: async (id) => scheduleJobs[id] ?? null,
    nextAt: (cron, from) => from + 30 * 60_000,
    publish: (evt) => calls.hints.push(evt),
    lineageOf: deps.lineageOf,
    postTargetOf: deps.postTargetOf,
    topicBrief: deps.topicBrief ?? null,
    topicOfScheduleJob: deps.topicOfScheduleJob ?? null,
    addHold: deps.addHold ? (a) => { calls.hold.push(a); return deps.addHold(a); } : null,
    clearHold: deps.clearHold ? (a) => { calls.clear.push(a); return deps.clearHold(a); } : null,
    onLiveCardChange: deps.onLiveCardChange ? (a) => { calls.cardChanged.push(a); return deps.onLiveCardChange(a); } : null,
    topicDone: deps.topicDone ?? null,
    readUsage: deps.readUsage ?? (async () => ({ input: 1000, output: 50 })),
    isSessionActive: deps.isSessionActive ?? null,
    runDir: "/run/background-run",
    ensureDir: (d) => d,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: { warn: () => {}, log: () => {} },
    ...(deps.engine ?? {}),
  });
  return { engine, store: t.store, clock, calls, alive, oc, cleanup: t.cleanup, dir: t.dir, targetInfo };
}

/** A delivery as a sender makes it. */
export const delivery = (over = {}) => ({ sessionId: "ses_chat", text: "Check the listings", origin: "schedule", sourceRef: "job1", coalesceKey: "sched:job1", ...over });

/** Let queued microtasks / immediates settle (the fake model answers on setImmediate). */
export async function settle(h) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
    await h.engine.idle();
  }
}
