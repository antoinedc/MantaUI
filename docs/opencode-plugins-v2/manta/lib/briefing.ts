// Shared-knowledge briefing delivery (spec docs/superpowers/specs/2026-11-16-shared-knowledge.md §7.1).
//
//   session.created  → prefetch GET /api/knowledge/briefing (warm before the first request)
//   context hook     → await the prefetch ≤ waitMs, APPEND the text after the existing system
//                      blocks (manta-claude-max keeps its identity first), ack once
//   later requests   → append the SAME text again (byte-stable for the prompt cache)
//   compaction       → the `compaction` hook only NOTES that a compaction began; once it has COMPLETED
//                      (the `session.compaction.ended` event, what OpenCode 2.0.30 sends) → POST /briefing/reset
//                      once, however many folders' copies hear it, and forget the cached text (one fresh start
//                      allowed). The next request waits for that event (`settled`), so a message queued behind
//                      the compaction never goes out with the old instructions. A compaction that fails
//                      (`session.compaction.failed`) resets nothing. Without the event stream the fallback is
//                      documented in onContext: reset on the first request after the compaction hook ran.
//
// A start gets its briefing at its first request or not at all: a timeout and a failed fetch both mean "missed for this start" (the next
// compaction starts afresh), so the block never appears at request N+1 of a reply that request N lacked. A FAILED fetch (not a timeout)
// is tried once more, within that same first request, for at most RETRY_WAIT_MS.
//
// Fail-open everywhere: nothing here may delay a request beyond waitMs (+ the one short retry of a failed fetch) or break it.
// Only the `context` and `compaction` hook kinds are registered, so title / generate
// requests never see it.

import { authHeaders, serverUrl } from "./server.ts";

export const BRIEFING_WAIT_MS = 3000; // the first request only: right after a task starts the box can be slow to answer
/** The one retry of a failed first fetch: a short attempt, never longer than the first wait. */
export const BRIEFING_RETRY_WAIT_MS = 500;
const REQUEST_TIMEOUT_MS = 5000;
const RESET_TIMEOUT_MS = 2000;
/** The longest a request waits for the end of its session's compaction to be heard (it is published before the request is built). */
export const COMPACTION_WAIT_MS = 1000;
const MAX_TRACKED = 500;

type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface BriefingDeps {
  fetch: FetchFn;
  base(): string;
  headers(body?: unknown): Record<string, string>;
  /** The session's directory: sync sources first, then (async) the session record. */
  directory(sessionID: string): string | undefined | Promise<string | undefined>;
  waitMs?: number;
  requestTimeoutMs?: number;
  memory?: ReturnType<typeof createBriefingMemory>;
}

interface Fetched {
  text: string;
  token: string | null;
}

interface Applied {
  text: string;
  token: string;
  ack: "no" | "inflight" | "done";
}

const TIMEOUT = Symbol("timeout");

/** A set that keeps at most `max` members, forgetting the least recently used (no unbounded growth over a long-lived server). */
export function lruSet(max: number) {
  const m = new Map<string, true>();
  return {
    has(k: string): boolean {
      if (!m.has(k)) return false;
      m.delete(k);
      m.set(k, true);
      return true;
    },
    add(k: string): void {
      m.delete(k);
      m.set(k, true);
      if (m.size > max) m.delete(m.keys().next().value as string);
    },
    delete(k: string): void {
      m.delete(k);
    },
  };
}

/** Set `key` as the most recently used entry; the least recently used one is forgotten past `max`. */
export function remember<V>(map: Map<string, V>, key: string, value: V, max: number = MAX_TRACKED): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as string);
}

/**
 * State kept ONCE per opencode process. OpenCode loads the add-on as a fresh module copy, and runs its setup again, at every folder boot, so
 * anything in module or setup variables is gone once a folder is unloaded, and a chat that goes on afterwards would send other bytes than
 * before (its history re-written into the prompt cache). Everything kept here is bounded.
 * An update can be loaded without an OpenCode restart: what the version before it kept goes on, and a field that version didn't have is added.
 */
export function processWide<T extends object>(name: string, make: () => T): T {
  const kept = ((globalThis as any)[Symbol.for(name)] ??= make());
  for (const [field, empty] of Object.entries(make())) kept[field] ??= empty;
  return kept as T;
}

/**
 * One event reaches the copy of every loaded folder. What is kept once per process must be cleared by the first of them only: a later one would
 * clear what a request has built since. True the first time `eventID` is seen (and always for an event without an id).
 */
export function firstToHear(seen: { has(k: string): boolean; add(k: string): void }, eventID: unknown): boolean {
  if (typeof eventID !== "string" || !eventID) return true;
  if (seen.has(eventID)) return false;
  seen.add(eventID);
  return true;
}

/** What a chat's briefing was, per session: the applied text, and the starts that got none. */
export function createBriefingMemory() {
  return {
    applied: new Map<string, Applied>(),
    empty: lruSet(MAX_TRACKED), // the server deliberately answered "" — no briefing for this start
    missed: lruSet(MAX_TRACKED), // abandoned after waitMs — no briefing for this start
    resets: new Map<string, Promise<unknown>>(), // reset POSTs still in flight, awaited before the next fetch (another folder's copy may have sent one)
    compactions: lruSet(MAX_TRACKED), // ids of the `session.compaction.ended` events already acted on
  };
}

function countAssistants(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) if (m?.role === "assistant") n++;
  return n;
}

/** Append `text` as one more system block (once: an identical block already there is left alone). */
export function append(system: any[], text: string): void {
  if (system.some((b) => b?.text === text)) return;
  system.push({ type: "text", text });
}

async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
    (timer as any)?.unref?.();
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createBriefing(deps: BriefingDeps) {
  const waitMs = deps.waitMs ?? BRIEFING_WAIT_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

  const { applied, empty, missed, resets, compactions } = deps.memory ?? createBriefingMemory();
  // a compaction of this folder's session began and has not ended/failed yet; `done` resolves when it has
  const compacting = new Map<string, { done: Promise<void>; over(): void }>();
  let eventsLive = false; // the plugin's event stream is subscribed, so `session.compaction.ended` will be seen
  const prefetches = new Map<string, { directory: string | undefined; promise: Promise<Fetched | null> }>();
  const pending = new Map<string, Promise<Applied | null>>();
  const acks = new Set<Promise<void>>();

  async function fetchBriefing(sessionID: string, directory: string | undefined, assistantMessages: number): Promise<Fetched | null> {
    try {
      const qs = new URLSearchParams({ sessionID, assistantMessages: String(assistantMessages) });
      if (directory) qs.set("directory", directory);
      const res = await deps.fetch(`${deps.base()}/api/knowledge/briefing?${qs}`, {
        method: "GET",
        headers: deps.headers(),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (!res.ok) return null;
      const json = await res.json();
      return {
        text: typeof json?.text === "string" ? json.text : "",
        token: typeof json?.token === "string" && json.token !== "" ? json.token : null,
      };
    } catch {
      return null;
    }
  }

  function post(path: string, body: unknown, timeoutMs: number): Promise<{ ok: boolean; status: number } | null> {
    return Promise.resolve()
      .then(() =>
        deps.fetch(`${deps.base()}${path}`, {
          method: "POST",
          headers: deps.headers(body),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        }),
      )
      .catch(() => null);
  }

  function ack(sessionID: string, entry: Applied): void {
    if (entry.ack !== "no") return;
    entry.ack = "inflight";
    const p = post("/api/knowledge/briefing/ack", { sessionID, token: entry.token }, requestTimeoutMs).then((res) => {
      // 409 stale-token: the server holds other bytes; ours stay cached for this session, nothing to retry
      entry.ack = res && (res.ok || res.status === 409) ? "done" : "no";
    });
    acks.add(p);
    void p.finally(() => acks.delete(p));
  }

  /** Start (or reuse) the fetch for a session's first briefing. */
  async function fetchFor(sessionID: string, assistants: number): Promise<Fetched | null> {
    const current = await deps.directory(sessionID);
    const pf = prefetches.get(sessionID);
    prefetches.delete(sessionID);
    // A prefetch assumed a brand-new session in the directory it was created in.
    if (pf && assistants <= 1 && !(pf.directory && current && pf.directory !== current)) return pf.promise;
    return fetchBriefing(sessionID, current, assistants);
  }

  async function run(sessionID: string, assistants: number): Promise<Applied | null> {
    let got = await raceTimeout(fetchFor(sessionID, assistants), waitMs);
    if (got === null) {
      // the fetch FAILED (not slow): one more short attempt in this same request, then missed for this start
      got = await raceTimeout(
        Promise.resolve(deps.directory(sessionID)).then((d) => fetchBriefing(sessionID, d, assistants)),
        Math.min(waitMs, BRIEFING_RETRY_WAIT_MS),
      );
    }
    if (got === TIMEOUT) {
      missed.add(sessionID);
      return null;
    }
    if (!got) {
      // transport / HTTP failure: missed for this start, like a timeout. Asking again on the next request would add the
      // briefing in the middle of a reply (a changed system prompt breaks the prompt cache); a compaction starts afresh.
      missed.add(sessionID);
      return null;
    }
    if (got.text === "") {
      // A 2xx with no text is the server's deliberate "none" (an excluded session, the feature off, nothing
      // known): remember it for this start rather than asking again on every request.
      empty.add(sessionID);
      return null;
    }
    if (got.token === null) {
      missed.add(sessionID); // text without a token cannot be acknowledged: a failure, missed for this start
      return null;
    }
    const entry: Applied = { text: got.text, token: got.token, ack: "no" };
    remember(applied, sessionID, entry);
    ack(sessionID, entry);
    return entry;
  }

  function compactionOver(sessionID: string): void {
    compacting.get(sessionID)?.over();
    compacting.delete(sessionID);
  }

  function forgetCopy(sessionID: string): void {
    prefetches.delete(sessionID);
    pending.delete(sessionID);
  }

  function forget(sessionID: string): void {
    applied.delete(sessionID);
    empty.delete(sessionID);
    missed.delete(sessionID);
    compactionOver(sessionID);
    forgetCopy(sessionID);
  }

  async function finishCompaction(sessionID: string): Promise<void> {
    forget(sessionID);
    const p = post("/api/knowledge/briefing/reset", { sessionID }, RESET_TIMEOUT_MS);
    resets.set(sessionID, p);
    try {
      await p;
    } finally {
      if (resets.get(sessionID) === p) resets.delete(sessionID);
    }
  }

  return {
    /** `session.created` event data: warm the briefing before the first request. */
    onSessionCreated(data: any): void {
      try {
        const sessionID = data?.sessionID;
        if (typeof sessionID !== "string" || !sessionID) return;
        if (applied.has(sessionID) || prefetches.has(sessionID)) return;
        const directory = typeof data?.location?.directory === "string" ? data.location.directory : undefined;
        remember(prefetches, sessionID, { directory, promise: fetchBriefing(sessionID, directory, 0) });
      } catch {
        /* fail open */
      }
    },

    onSessionDeleted(sessionID: unknown): void {
      if (typeof sessionID === "string") forget(sessionID);
    },

    /** The `context` hook. Mutates `event.system`; never throws. */
    async onContext(event: any): Promise<void> {
      try {
        const sessionID = event?.sessionID;
        const system = event?.system;
        if (typeof sessionID !== "string" || !sessionID || !Array.isArray(system)) return;
        // Fallback when the event stream is not available (so `session.compaction.ended` can never arrive): the first
        // request after the compaction hook ran is the earliest point we can call the compaction over. If that
        // compaction in fact failed this starts one extra briefing — harmless, and only without the stream.
        if (!eventsLive && compacting.has(sessionID)) await finishCompaction(sessionID);
        // A reset still on its way must land BEFORE we ask for a briefing, or the server would answer from the old state.
        const resetting = resets.get(sessionID);
        if (resetting) await resetting;
        let entry = applied.get(sessionID) ?? null;
        if (!entry) {
          if (empty.has(sessionID) || missed.has(sessionID)) return;
          let p = pending.get(sessionID);
          if (!p) {
            p = run(sessionID, countAssistants(event.messages)).finally(() => pending.delete(sessionID));
            pending.set(sessionID, p);
          }
          entry = await p;
          if (!entry) return;
        }
        append(system, entry.text);
        ack(sessionID, entry); // no-op unless an earlier ack did not land
      } catch {
        /* fail open — a briefing bug must degrade to "no briefing", never a broken turn */
      }
    },

    /**
     * The `compaction` hook: a compaction is BEGINNING. Nothing is reset yet — it may still fail, and a reset
     * would let a fresh briefing in after a conversation that was never compacted.
     */
    async onCompaction(event: any): Promise<void> {
      try {
        const sessionID = event?.sessionID;
        if (typeof sessionID !== "string" || !sessionID) return;
        let over = () => {};
        const done = new Promise<void>((resolve) => (over = resolve));
        remember(compacting, sessionID, { done, over });
      } catch {
        /* fail open */
      }
    },

    /** `session.compaction.ended`: the conversation WAS compacted — the next request may start a fresh briefing. */
    async onCompactionEnded(sessionID: unknown, eventID?: unknown): Promise<void> {
      try {
        if (typeof sessionID !== "string" || !sessionID) return;
        if (firstToHear(compactions, eventID)) await finishCompaction(sessionID);
        else {
          forgetCopy(sessionID);
          compactionOver(sessionID);
        }
      } catch {
        /* fail open */
      }
    },

    /** `session.compaction.failed`: nothing changed, nothing to reset. */
    onCompactionFailed(sessionID: unknown): void {
      if (typeof sessionID === "string") compactionOver(sessionID);
    },

    /**
     * Before a request of `sessionID` is built: when a compaction of it began and its end has not been heard yet, wait for it, so this request
     * and every later one of the reply see the same instructions.
     */
    async settled(sessionID: unknown): Promise<void> {
      if (typeof sessionID !== "string" || !eventsLive) return;
      const running = compacting.get(sessionID);
      if (!running) return;
      if ((await raceTimeout(running.done, COMPACTION_WAIT_MS)) === TIMEOUT) compacting.delete(sessionID); // no end heard: don't wait again
    },

    /** The plugin's event stream is up: `session.compaction.ended` is authoritative from now on. */
    setEventsLive(live: boolean): void {
      eventsLive = live;
    },

    /** Test seam: resolves once every in-flight ack has settled. */
    async flush(): Promise<void> {
      while (acks.size) await Promise.all([...acks]);
    },
  };
}

export interface InstallOptions {
  /** Register the `context` hook here (default). The plugin entry sets false and composes one hook over several appenders. */
  contextHook?: boolean;
  /** Called for every event of the plugin's event stream, after the briefing's own handling. Never throws into the stream. */
  onEvent?(ev: any): void;
  /** Called for every `session.created` of this plugin instance's own location (the same filter the briefing's prefetch uses). Never throws into the stream. */
  onSessionCreated?(data: any): void;
}

const STREAMS_KEY = Symbol.for("manta.event-streams");
/** Readers running in this process (started minus ended), on `globalThis` so every module copy counts into the same cell; the load probe reads it. */
export const READERS_KEY = Symbol.for("manta.event-readers");

function readerCount(): { live: number } {
  return ((globalThis as any)[READERS_KEY] ??= { live: 0 });
}

export interface EventConsumer {
  stopped: boolean;
  /** Hand over the stream's iterator once it exists; a consumer stopped before that releases it at once. */
  attach(iterator: any): void;
  /** Ask the reader to end: it ends at its next event, and its subscription is released now. Safe to call twice. */
  stop(): void;
}

/**
 * Each location boot subscribes to the plugin event stream and reads it forever; OpenCode gives a plugin no dispose hook, so a location it
 * evicted can leave its reader (and the context, hooks and caches the reader's closures hold) running beside the next boot of the same folder.
 * This registry is process-wide (on `globalThis`, so every fresh copy of this module sees it) and holds ONE weak entry per folder: a new setup
 * for a folder stops the previous reader of that folder. Nothing here keeps a reader alive, and dead entries are dropped at each boot.
 * The reader itself is a plain `await iterator.next()` loop that checks `stopped` after each event: the stream is process-wide, every reader
 * takes every event, and anything allocated per event and tied to a long-lived promise would be kept for good.
 */
export function takeOverEventStream(directory: string | undefined): EventConsumer {
  let iterator: any;
  let released = false;
  const release = () => {
    if (released || !iterator) return;
    released = true;
    try {
      Promise.resolve(iterator.return?.()).catch(closeError);
    } catch (e) {
      closeError(e);
    }
  };
  const consumer: EventConsumer = {
    stopped: false,
    attach(it) {
      iterator = it;
      if (consumer.stopped) release();
    },
    stop() {
      consumer.stopped = true;
      release();
    },
  };
  if (directory === undefined) return consumer; // a location-less context: nothing to take over from
  const g = globalThis as any;
  const readers: Map<string, WeakRef<{ stop(): void }>> = (g[STREAMS_KEY] ??= new Map());
  for (const [dir, ref] of readers) if (!ref.deref()) readers.delete(dir);
  readers.get(directory)?.deref()?.stop();
  readers.set(directory, new WeakRef(consumer));
  return consumer;
}

function closeError(e: unknown): void {
  console.log(`[manta] event_stream_close_error ${JSON.stringify({ msg: String((e as any)?.message ?? e) })}`);
}

// Every loaded folder has its own reader, and unfiltered each one is handed every event of every folder (each token of each reply). Asked for
// these types only, OpenCode's bus hands a reader nothing else (2.6.7: bus.ts `typed`). A new `ev.type` below, or in an `onEvent` listener
// (lib/lead.ts, lib/toolScope.ts), must be listed here.
export const EVENT_TYPES = ["session.created", "session.deleted", "session.compaction.ended", "session.compaction.failed", "session.execution.interrupted"] as const;

/** Wire the briefing into a plugin context: the two hooks + the session event stream. */
export async function installBriefing(ctx: any, overrides: Partial<BriefingDeps> = {}, options: InstallOptions = {}) {
  const learned = new Map<string, string>();
  const directory = async (sessionID: string): Promise<string | undefined> => {
    const own = ctx?.location?.directory;
    if (typeof own === "string" && own !== "") return own;
    const seen = learned.get(sessionID);
    if (seen) return seen;
    try {
      const r = await ctx.session.get({ sessionID });
      const d = (r?.data ?? r)?.location?.directory;
      return typeof d === "string" && d !== "" ? d : undefined;
    } catch {
      return undefined;
    }
  };
  const briefing = createBriefing({
    fetch: (url, init) => fetch(url, init as any) as any,
    base: () => serverUrl(),
    headers: (body) => authHeaders(body),
    directory,
    memory: processWide("manta.briefing-memory", createBriefingMemory),
    ...overrides,
  });

  if (options.contextHook !== false) await ctx.session.hook("context", (event: any) => briefing.onContext(event));
  await ctx.session.hook("compaction", (event: any) => briefing.onCompaction(event));

  // The prefetch is an optimisation: without the stream the hook still fetches within its wait.
  const subscribe = ctx?.event?.subscribe;
  if (typeof subscribe === "function") {
    const mine = ctx?.location?.directory;
    const consumer = takeOverEventStream(typeof mine === "string" && mine !== "" ? mine : undefined);
    const readers = readerCount();
    readers.live++;
    void (async () => {
      try {
        const stream = await subscribe.call(ctx.event, { types: EVENT_TYPES });
        briefing.setEventsLive(true);
        const iterator = (stream[Symbol.asyncIterator] ?? stream[Symbol.iterator]).call(stream);
        consumer.attach(iterator);
        while (!consumer.stopped) {
          const next = await iterator.next();
          if (consumer.stopped || next.done) break;
          const ev = next.value;
          try {
            options.onEvent?.(ev);
          } catch {
            /* a listener must never break the stream */
          }
          if (ev?.type === "session.created") {
            const d = ev?.data?.location?.directory;
            if (typeof mine === "string" && mine !== "" && typeof d === "string" && d !== "" && d !== mine) continue;
            if (typeof ev?.data?.sessionID === "string" && typeof d === "string" && d !== "") remember(learned, ev.data.sessionID, d);
            briefing.onSessionCreated(ev.data);
            try {
              options.onSessionCreated?.(ev.data);
            } catch {
              /* a listener must never break the stream */
            }
          } else if (ev?.type === "session.deleted") {
            briefing.onSessionDeleted(ev?.data?.sessionID);
          } else if (ev?.type === "session.compaction.ended") {
            void briefing.onCompactionEnded(ev?.data?.sessionID, ev?.id);
          } else if (ev?.type === "session.compaction.failed") {
            briefing.onCompactionFailed(ev?.data?.sessionID);
          }
        }
      } catch {
        /* stream unavailable — fail open */
      }
      // The stream ended, was replaced by a newer setup of this folder, or never came up: `session.compaction.ended` can no longer be relied on.
      briefing.setEventsLive(false);
      readers.live--;
    })();
  }
  return briefing;
}
