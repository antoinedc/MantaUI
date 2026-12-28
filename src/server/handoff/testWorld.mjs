// A fake opencode + tmux + disk for the handoff engine tests. Nothing here
// touches a real opencode, tmux or ~/.manta — the engine reaches the world only
// through the objects built below, and "disk" is a string the test owns, so a
// crash is simulated by building a second engine on the same disk and world.

import { afterEach } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createHandoffEngine } from "./engine.mjs";
import { memoryFiles } from "./memoryFiles.mjs";
import { createHandoffStore } from "./store.mjs";
import { TEMPLATE_HEADINGS } from "./text.mjs";

export const FULL_BODY = TEMPLATE_HEADINGS.map((h) => `## ${h}\nsomething about ${h}`).join("\n\n");

export class Crash extends Error {
  constructor(at) {
    super(`simulated crash at ${at}`);
    this.crash = true;
    this.at = at;
  }
}

export const httpError = (status, msg = "refused") => Object.assign(new Error(`opencode ${status}: ${msg}`), { status });

// engine.onStore.test.mjs sets this before loading the engine suite: every world's disk is then the box's real store
// (store.mjs) over in-memory files, and after every landed save "disk" must read back as the state that was saved.
const onStore = () => process.env.HANDOFF_TEST_STORE === "files";
const storeMismatches = [];
if (onStore()) afterEach(() => assert.deepEqual(storeMismatches.splice(0), [], "a landed save did not read back as the saved state"));

/** `loaded` holds every saved section and record; it may also hold pruned records whose files are not deleted yet. */
function readsBack(loaded, state) {
  const { records: got, ...rest } = loaded ?? {};
  const { records: saved, ...expected } = state;
  return isDeepStrictEqual(rest, expected) && Object.entries(saved).every(([id, r]) => isDeepStrictEqual(got?.[id], r));
}

/**
 * The world's disk on the store. `w.disk.json` is still the whole state as one JSON string: reading it reads the files
 * back, writing it (a test arranging a disk) replaces them. Each engine gets its own store, as after a restart.
 */
function storeDisk(w) {
  const files = memoryFiles();
  let current = null; // the newest engine's store: an older engine is a dead process and writes nothing more
  let saving = null; // a test's own `save` is under way: its write of `disk.json` means "this save lands"
  const read = () => createHandoffStore({ files, warn: () => {} }).load();
  w.files = files;
  w.taken = new Map();
  w.disk = {
    get json() {
      const loaded = read();
      return loaded && JSON.stringify(loaded);
    },
    set json(text) {
      if (saving) saving.landed = true;
      else {
        files.main = text;
        files.records.clear();
      }
    },
  };
  return (ownSave) => {
    const store = createHandoffStore({ files, warn: (...a) => w.logs.push(a.join(" ")) });
    current = store;
    const land = async ({ snap, state }) => {
      if (current !== store) return;
      await store.write(snap);
      if (!readsBack(read(), state)) storeMismatches.push({ state, loaded: read() });
    };
    return {
      load: () => store.load(),
      snapshot: (state) => {
        const taken = { snap: store.snapshot(state), state: JSON.parse(JSON.stringify(state)) };
        w.taken.set(taken.snap.main, taken.state); // a crash test asks what the main file on disk stands for
        return taken;
      },
      save: !ownSave
        ? land
        : async (taken) => {
            const mine = (saving = { landed: false });
            try {
              await ownSave(taken.state);
            } finally {
              if (saving === mine) saving = null;
              if (mine.landed) await land(taken);
            }
          },
    };
  };
}

export function createWorld({ mode = "auto" } = {}) {
  const w = {
    mode,
    sessions: new Map(),
    messages: new Map(), // sid -> Map(id -> {id, text, args})
    inbox: new Map(),
    idles: new Map(), // sid -> the turn end(s) {outcome, at} in its history (an Error: the read fails)
    active: new Set(),
    windows: [],
    posts: [], // every sendPrompt/postSynthetic call, accepted or not
    created: [],
    deleted: [],
    interrupted: [],
    cancelled: [], // [sid, inboxId] of every cancelInboxItem
    timelines: new Map(), // sid -> raw timeline records (chronological)
    timelineReads: [],
    beforeInbox: null, // async (sid) => void, run before every inbox read answers
    emit: null, // (rawEvent) => void: where the fake opencode publishes its raw events (a test points it at engine.observeRaw)
    onCancel: null, // async (sid, inboxId) => void: replaces the fake cancel
    beforeTimeline: null, // async (sid, opts, nthRead) => void, run before every raw timeline read answers
    jobs: [], // the delegate job records the engine's loadJobs dep returns
    failReads: new Set(), // sessions whose inbox / message / timeline reads fail (the destination can't be asked)
    unreadable: new Set(), // sessions whose read answers "unknown" (opencode unreachable for them)
    failMessageReads: new Set(), // sessions whose message read alone answers "unknown" (the inbox still answers)
    beforeRead: null, // async (sid) => void, run at the start of every readSession
    statuses: new Map(), // session -> job status, for the engines that are given jobStatusOf by the world
    repointed: [],
    cleared: [],
    published: [],
    heldFailures: [],
    timers: [],
    pauseTimers: [], // the handoff deadlines, apart from the retry timers
    disk: { json: null },
    failures: { send: [], create: [], generate: [], cheap: [] }, // queues of {status?, land?, hang?}
    generateText: FULL_BODY,
    generateCalls: [],
    // ---- cold-cache handoff: the Summary model, the cache TTL, prices, the transcript the engine reads ----
    summary: null, // the Summary model dep: { providerID, modelID, name, limit: { context } } | null
    cacheTtl: 300_000,
    cheapText: FULL_BODY, // string | (call) => string
    cheapCalls: [],
    prices: null, // the listPrice dep's answer
    transcript: null, // gather.messages: {info, parts}[] | null
    measure: null, // gather.measureContext
    factsArgs: [],
    transcriptReads: 0,
    logs: [],
    crashAt: null,
    seq: 0,
  };

  w.addSession = (id, props = {}) => {
    const s = { id, directory: "/proj", title: `title ${id}`, agent: "build", model: { providerID: "anthropic", id: "claude-opus-4-8", variant: "high" }, permissions: [{ action: "shell", resource: "*", effect: "allow" }], ...props };
    w.sessions.set(id, s);
    return s;
  };
  w.addWindow = (sessionName, windowIndex, name, sid) => w.windows.push({ sessionName, windowIndex, name, cwd: "/proj", sid });
  const msgs = (sid) => (w.messages.get(sid) ?? w.messages.set(sid, new Map()).get(sid));
  w.accepted = (sid) => [...msgs(sid).values()];
  w.acceptedIds = (sid) => [...msgs(sid).keys()];

  const accept = (target, id, text, args) => {
    if (!msgs(target).has(id)) msgs(target).set(id, { id, text, args });
  };
  const failureFor = (queue) => (w.failures[queue].length ? w.failures[queue].shift() : null);

  const oc = {
    readSession: async (id) => {
      await w.beforeRead?.(id);
      if (w.unreadable.has(id)) return { state: "unknown" };
      return w.sessions.has(id) ? { state: "found", session: { ...w.sessions.get(id), location: { directory: w.sessions.get(id).directory } } } : { state: "missing" };
    },
    createSession: async (input) => {
      await w.beforeCreate?.(input);
      const f = failureFor("create");
      if (f) {
        if (f.land) {
          w.sessions.set(input.id, { id: input.id, ...input });
          w.created.push(input);
        }
        throw f.status ? httpError(f.status) : new Error("network down");
      }
      if (w.sessions.has(input.id)) return;
      w.sessions.set(input.id, { id: input.id, directory: input.directory, agent: input.agent, model: input.model && { providerID: input.model.providerID, id: input.model.modelID, variant: input.model.variant }, permissions: input.permissions, parentID: input.parentID });
      w.created.push(input);
    },
    deleteSession: async (id) => {
      w.deleted.push(id);
      w.sessions.delete(id);
    },
    generate: async (id, prompt) => {
      w.generateCalls.push({ id, prompt });
      const f = failureFor("generate");
      if (f) throw f.status ? httpError(f.status) : new Error("timeout");
      return typeof w.generateText === "function" ? w.generateText(id) : w.generateText;
    },
    sendPrompt: async (args) => {
      w.posts.push({ kind: "prompt", target: args.sessionId, id: args.messageID, text: args.text, args });
      const f = failureFor("send");
      if (f) {
        if (f.land) accept(args.sessionId, args.messageID, args.text, args);
        if (f.park) await f.park;
        throw f.status ? httpError(f.status) : new Error("connection reset");
      }
      if (args.park) await args.park;
      accept(args.sessionId, args.messageID, args.text, args);
    },
    postSynthetic: async (target, body) => {
      w.posts.push({ kind: "synthetic", target, id: body.id, text: body.text, args: body });
      const f = failureFor("send");
      if (f) {
        if (f.land) accept(target, body.id, body.text, body);
        if (f.park) await f.park;
        throw f.status ? httpError(f.status) : new Error("connection reset");
      }
      accept(target, body.id, body.text, body);
    },
    listInbox: async (id, { signal } = {}) => {
      const held = w.beforeInbox?.(id);
      // as the real client does: an aborted signal ends a read opencode never answers
      await (signal ? Promise.race([held, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]) : held);
      if (w.failReads.has(id)) throw new Error("opencode unreachable");
      return w.inbox.get(id) ?? [];
    },
    readMessage: async (sid, mid) => {
      if (w.failReads.has(sid) || w.failMessageReads.has(sid)) return { state: "unknown" };
      return { state: msgs(sid).has(mid) ? "found" : "missing" };
    },
    cancelInboxItem: async (sid, inboxId) => {
      w.cancelled.push([sid, inboxId]);
      if (w.onCancel) return w.onCancel(sid, inboxId); // a test's own race (the item was delivered meanwhile, …)
      w.inbox.set(sid, (w.inbox.get(sid) ?? []).filter((i) => i.id !== inboxId));
      w.emit?.({ type: "session.inbox.cancelled", data: { sessionID: sid, inboxID: inboxId } }); // opencode's evidence for a real cancel
    },
    listRawTimeline: async (sid, opts = {}) => {
      w.timelineReads.push([sid, opts]);
      if (w.failReads.has(sid)) throw new Error("opencode unreachable");
      await w.beforeTimeline?.(sid, opts, w.timelineReads.length);
      if (w.failures.timeline) throw new Error("timeline unreadable");
      const all = w.timelines.get(sid) ?? [];
      return opts.type ? all.filter((r) => r.type === opts.type) : all;
    },
    getMessage: async (sid, mid) => msgs(sid).get(mid) ?? null,
    listActive: async () => [...w.active],
    readFirstTurnEndSince: async (sid, since) => {
      const ends = w.idles.get(sid);
      if (ends instanceof Error) throw ends;
      return { outcome: [ends ?? []].flat().find((e) => e.at >= since)?.outcome ?? null };
    },
    interrupt: async (id) => {
      w.interrupted.push(id);
      await w.onInterrupt?.(id);
    },
  };

  const tmux = {
    findWindow: async (sid) => w.windows.find((x) => x.sid === sid) ?? null,
    findWindowByName: async (name) => w.windows.find((x) => x.name === name) ?? null,
    restamp: async (sessionName, windowIndex, sid) => {
      const win = w.windows.find((x) => x.sessionName === sessionName && x.windowIndex === windowIndex);
      win.sid = sid;
    },
    createStampedWindow: async ({ sessionName, tempName, cwd, sessionId }) => {
      const idx = 100 + w.windows.length;
      w.windows.push({ sessionName, windowIndex: idx, name: tempName, cwd, sid: sessionId });
      return idx;
    },
    rename: async ({ sessionName, windowIndex, newName }) => {
      w.windows.find((x) => x.sessionName === sessionName && x.windowIndex === windowIndex).name = newName;
    },
  };

  w.tmux = tmux; // so a test can step in on a tmux call
  const onDisk = onStore() ? storeDisk(w) : null;
  w.build = ({ save: ownSave, factory = createHandoffEngine, ...overrides } = {}) =>
    factory({
      ...(onDisk
        ? onDisk(ownSave)
        : {
            load: () => (w.disk.json ? JSON.parse(w.disk.json) : null),
            save:
              ownSave ??
              (async (snap) => {
                w.disk.json = JSON.stringify(snap);
              }),
          }),
      now: () => (w.clock += 1),
      getMode: () => w.mode,
      publish: (e) => w.published.push(e),
      warn: () => {},
      oc,
      tmux,
      ownership: { repoint: async (pred, succ) => void w.repointed.push([pred, succ]) },
      jobStatusOf: async (sid) => w.statuses.get(sid) ?? null,
      loadJobs: async () => w.jobs,
      onPendingSendCleared: (sid) => w.cleared.push(sid),
      onHeldFailure: (f) => w.heldFailures.push(f),
      gather: {
        facts: async (sid, o) => (w.factsArgs.push(o ?? null), null),
        measureContext: async () => w.measure,
        messages: async () => (w.transcriptReads++, w.transcript),
      },
      log: (line) => w.logs.push(line),
      cacheTtlMs: async () => w.cacheTtl,
      summaryModel: async () => w.summary,
      listPrice: async () => w.prices,
      generateCheap: async (model, instruction, opts) => {
        w.cheapCalls.push({ model, instruction, opts });
        const f = failureFor("cheap");
        if (f) throw f.status ? httpError(f.status) : new Error("timeout");
        return typeof w.cheapText === "function" ? w.cheapText({ model, instruction }) : w.cheapText;
      },
      contextLimitFor: () => 400_000, // budget = 60% = 240k; the over-budget fixtures use 250k+
      hooks: { step: async (name) => { if (w.crashAt === name) throw new Crash(name); } },
      timers: { setTimeout: (fn) => { w.timers.push(fn); return { unref() {} }; } },
      pauseTimers: { setTimeout: (fn) => { w.pauseTimers.push(fn); return { unref() {} }; } },
      sleep: async () => {},
      retryDelayMs: 0,
      quietDelayMs: 0,
      mintSessionId: () => `ses_new${++w.seq}`,
      mintMessageId: () => `msg_n${++w.seq}`,
      // on the store, an id must be a real one for its record to get its own file
      mintRecordId: () => (onStore() ? `hof_${`rec${++w.seq}`.padStart(20, "0")}` : `hof_rec${++w.seq}`),
      ...overrides,
    });
  w.clock = 1_000;
  w.runTimers = async () => {
    const t = w.timers.splice(0);
    for (const fn of t) await fn();
    await settle();
  };
  return w;
}

/** Let detached promise chains run to completion (several microtask/macrotask turns). */
export async function settle(n = 6) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

/** A world with a predecessor conversation in a window and an engine, ready to hand off. */
export function standardWorld(opts = {}) {
  const w = createWorld(opts);
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  w.engine = w.build();
  return w;
}

/** Create a ready (card) record on ses_p via the agent path. */
export async function readyRecord(w, { sessionId = "ses_p", engine = w.engine, trigger = "agent" } = {}) {
  const r = await engine.create({ sessionId, trigger, action: "suggest", body: FULL_BODY });
  if (r.state !== "ready") throw new Error(`expected ready, got ${r.state}`);
  return r;
}

export const SUMMARY_MODEL = Object.freeze({ providerID: "deepseek", modelID: "deepseek-chat", name: "DeepSeek Chat", limit: { context: 128_000 } });
export const OPUS_PRICES = Object.freeze({ listPrice: { input: 15, output: 75, cacheWrite: 18.75, source: "catalog" }, oneHour: false, subscription: false });

/** A transcript whose last assistant message completed at `completedAt` (idle time = now − that). */
export function transcriptAt(completedAt, { users = ["Fix the login bug in auth.ts"] } = {}) {
  const msgs = [];
  users.forEach((u, i) => {
    msgs.push({ info: { id: `u${i}`, role: "user", time: { created: completedAt - 1000 + i } }, parts: [{ type: "text", text: u }] });
    msgs.push({ info: { id: `a${i}`, role: "assistant", providerID: "anthropic", modelID: "claude-opus-4-8", time: { created: completedAt - 900 + i, completed: completedAt + i } }, parts: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "x".repeat(5000) } }, { type: "text", text: "Done." }] });
  });
  return msgs;
}

/**
 * A world whose conversation is large and has been idle past the cache TTL, with a Summary model and prices:
 * a user-triggered handoff takes the cold (condensed) path.
 */
export function coldWorld(opts = {}) {
  const w = createWorld(opts);
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  w.clock = 4_000_000;
  w.transcript = transcriptAt(1_000);
  w.measure = { tokens: 120_000, providerID: "anthropic", modelID: "claude-opus-4-8" };
  w.summary = SUMMARY_MODEL;
  w.prices = OPUS_PRICES;
  w.engine = w.build();
  return w;
}
