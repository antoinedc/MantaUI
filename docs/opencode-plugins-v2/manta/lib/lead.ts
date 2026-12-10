// The lead brief (Agents Phase 2, spec docs/superpowers/specs/2026-11-22-agents-phase2.md §4 / §7).
//
// Manta leads every chat: its instructions, the user's roster of agents and how to hand work off are appended to the
// system prompt of a chat the BOX says is led. The decision is the server's (agents.classifySession); this module only
// fetches and caches the answer per session.
//
// ONE RULE FOR EVERY BLOCK (token-optimisation spec, Brief R3): what Manta adds to the system prompt is DECIDED ONCE PER REPLY, at the
// first model request of the reply, and every later request of that reply carries exactly that decision, whatever its fetches would
// have said. A system block that appears, disappears or changes between two requests of one reply breaks Anthropic's prompt cache from
// the system prompt on (the whole conversation is written again), so a block is never added at request N+1 that request N lacked.
// A reply is told apart by how many user messages with text the conversation holds (a tool result is not one). When the turns can't
// be counted (no messages in the event) each request decides for itself. The decision is dropped by a compaction / deletion.
//
//   the brief      cached text for the session? use it (byte-stable for the prompt cache).
//                  else GET /api/agents/lead-brief?sessionID= (timeout 1.5 s), cache the answer — an empty text too.
//                  a failed ask (503 "couldn't classify", a transport error, a bad body) → the session's LAST brief, byte-identical,
//                  else ONE more short ask (≤ 500 ms) within this same first request, else nothing, for the whole reply (the retry
//                  is the only one: no ask in the middle of a reply); nothing is cached, the next reply asks again.
//                  an empty answer flagged `cache: false` (not led NOW, but a routine run's chat can become led once the run is over and
//                  the person writes in it) → nothing for this reply, nothing cached: the next reply asks again. A plain "" is cached.
//                  a 503 that says the user's autonomy settings couldn't be read (`autonomy: "unreadable"`) → a fixed fallback block
//                  for the whole reply: Manta must not act on rules it couldn't load (Agents Phase 3 §3). Nothing is cached.
//                  A settings change reaches a chat on a new chat or after a compaction (the cache is per session).
//   session.created  → the brief is fetched at once, so the first request already has it. Only a NON-EMPTY answer is kept: an empty one
//                  (which the box also gives for "no lead found") is not remembered, so the chat isn't treated as never led.
//   session.compacted / session.deleted → forget, so the next request refetches (a roster change shows up then). The last
//                  text is kept through a compaction (it is what a failed ask falls back to) and dropped by a deletion.
//
// The work tracker's one-line notes (spec 2026-12-07-work-item-tracker §11 Q1) ride after the brief of a chat that HAS one: the
// box hands each note over once (GET /api/tracker/notes?sessionID=), asked once per reply; the next reply asks again and hears
// nothing, so a note shows in one reply only. The work already going in the chat's project (launch visibility, GET
// /api/agents/running-work?sessionID=) rides after the brief the same way, but it is a STATE: the box answers it afresh at the
// first request of each reply. The topic line (consolidated work, phase 3c: GET /api/topics/lead/turn-context — the topic of the message
// being answered and the project's active topics; empty outside a project chat) rides after the running work, the same way: a STATE asked
// afresh at each reply's first request and then repeated byte-identical for the rest of that reply. For all three, a failed ask
// reuses the session's last text byte-identical, else adds nothing, for the whole reply (never a retry in the middle of it).
// Never throws, never delays a request beyond the timeout.

import { append, remember } from "./briefing.ts";
import { authHeaders, serverUrl } from "./server.ts";

export const LEAD_TIMEOUT_MS = 1500;
/** The one retry of a failed brief ask (only when the session has no earlier brief to reuse): a short attempt, never longer than the first. */
export const LEAD_RETRY_TIMEOUT_MS = 500;

/** How many messages the user wrote (a message with a text part; a tool result carries none); null when the event has no messages to count. */
function userTurns(messages: unknown): number | null {
  if (!Array.isArray(messages)) return null;
  let n = 0;
  for (const m of messages) {
    if (m?.role !== "user") continue;
    const c = m.content;
    if (typeof c === "string" ? c !== "" : Array.isArray(c) && c.some((p: any) => p?.type === "text")) n++;
  }
  return n;
}
export const AUTONOMY_FALLBACK =
  "Your lead settings couldn't be loaded for this turn. Don't hand off work, and don't merge, deploy, publish, send anything outside this box, delete data or spend money this turn.";
const FALLBACK = Symbol("autonomy-unreadable");
const UNCACHED = Symbol("not-led-yet");
const MAX_TRACKED = 500;

type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface LeadDeps {
  fetch: FetchFn;
  base(): string;
  headers(body?: unknown): Record<string, string>;
  timeoutMs?: number;
  /** Ask the box for the tracker's one-line notes (the real plugin does; a bare lead brief does not). */
  notes?: boolean;
  /** Ask the box for the work already going in the chat's project (the real plugin does; a bare lead brief does not). */
  work?: boolean;
  /** Ask the box for the topic line of the reply (the real plugin does; a bare lead brief does not). */
  topics?: boolean;
}

export function createLead(deps: LeadDeps) {
  const timeoutMs = deps.timeoutMs ?? LEAD_TIMEOUT_MS;
  const cache = new Map<string, string>(); // sessionID → the brief ("" = deliberately not led)
  const inflight = new Map<string, Promise<string | typeof FALLBACK | typeof UNCACHED | null>>();
  // sessionID → the blocks decided for the reply they were decided in (in the order they are appended; [] = none)
  const decided = new Map<string, { turn: number; blocks: string[] }>();
  const deciding = new Map<string, { turn: number; promise: Promise<string[]> }>();
  // sessionID → the last text each block had ("" = the box said nothing): what a failed ask falls back to
  const lastBrief = new Map<string, string>();
  const lastNotes = new Map<string, string>();
  const lastWork = new Map<string, string>();
  const lastTopics = new Map<string, string>();
  let forgets = 0; // bumped by every forget: an answer fetched across one is not cached (it may be stale)

  async function fetchText(sessionID: string, timeout: number = timeoutMs): Promise<string | typeof FALLBACK | typeof UNCACHED | null> {
    try {
      const res = await deps.fetch(`${deps.base()}/api/agents/lead-brief?${new URLSearchParams({ sessionID })}`, {
        method: "GET",
        headers: deps.headers(),
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) {
        // 503 = the box couldn't classify the chat right now. One that names the autonomy settings
        // means the chat IS led but its rules couldn't be read: the reply gets the fallback block instead
        if (res.status === 503) {
          try {
            if ((await res.json())?.autonomy === "unreadable") return FALLBACK;
          } catch {
            /* an unreadable body is an ordinary 503 */
          }
        }
        return null;
      }
      const json = await res.json();
      if (typeof json?.text !== "string") return null;
      // not led NOW but able to become led (a routine run's chat the person takes over): append nothing, remember nothing
      if (json.cache === false && json.text === "") return UNCACHED;
      return json.text;
    } catch {
      return null;
    }
  }

  /** The brief's one fetch per session at a time (the session.created prefetch and the first request share it). */
  function askBrief(sessionID: string): Promise<string | typeof FALLBACK | typeof UNCACHED | null> {
    let p = inflight.get(sessionID);
    if (!p) {
      p = fetchText(sessionID).finally(() => {
        if (inflight.get(sessionID) === p) inflight.delete(sessionID);
      });
      inflight.set(sessionID, p);
    }
    return p;
  }

  /** One of the box's per-reply texts (notes, running work). null = the ask failed. */
  async function askBlock(path: string, sessionID: string): Promise<string | null> {
    try {
      const res = await deps.fetch(`${deps.base()}${path}?${new URLSearchParams({ sessionID })}`, {
        method: "GET",
        headers: deps.headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = await res.json();
      return typeof json?.text === "string" ? json.text : null;
    } catch {
      return null;
    }
  }
  /** The text for this reply: the box's answer, else (failed ask) the last text this session had, else nothing. */
  async function blockText(last: Map<string, string>, path: string, sessionID: string): Promise<string> {
    const got = await askBlock(path, sessionID);
    if (got === null) return last.get(sessionID) ?? "";
    remember(last, sessionID, got, MAX_TRACKED);
    return got;
  }

  /** Decide, for ONE reply, every block this chat carries. `keep` = the decision may be reused by the rest of the reply. */
  async function decide(sessionID: string): Promise<{ blocks: string[]; keep: boolean }> {
    const before = forgets;
    let brief = cache.get(sessionID);
    if (brief !== undefined) {
      remember(cache, sessionID, brief, MAX_TRACKED); // most recently used
    } else {
      let got = await askBrief(sessionID);
      // nothing to reuse and the ask failed: one more short attempt now, so a blip at the start of a chat doesn't cost the whole reply
      if (got === null && !lastBrief.has(sessionID)) got = await fetchText(sessionID, Math.min(timeoutMs, LEAD_RETRY_TIMEOUT_MS));
      // a compaction / deletion that landed while we were asking may have made this answer stale: use it, don't keep it
      const fresh = forgets === before;
      if (got === FALLBACK) return { blocks: [AUTONOMY_FALLBACK], keep: fresh };
      if (got === UNCACHED) {
        lastBrief.delete(sessionID);
        brief = "";
      } else if (got === null) {
        brief = lastBrief.get(sessionID) ?? "";
      } else {
        brief = got;
        if (fresh) {
          remember(cache, sessionID, got, MAX_TRACKED);
          remember(lastBrief, sessionID, got, MAX_TRACKED);
        }
      }
      if (!fresh) return { blocks: brief ? [brief] : [], keep: false };
    }
    if (!brief) return { blocks: [], keep: true };
    const blocks = [brief];
    const notes = deps.notes ? await blockText(lastNotes, "/api/tracker/notes", sessionID) : "";
    if (notes) blocks.push(notes);
    const work = deps.work ? await blockText(lastWork, "/api/agents/running-work", sessionID) : "";
    if (work) blocks.push(work);
    const topics = deps.topics ? await blockText(lastTopics, "/api/topics/lead/turn-context", sessionID) : "";
    if (topics) blocks.push(topics);
    return { blocks, keep: forgets === before };
  }

  /** The blocks of this request: the reply's decision, made by the first request that asks. */
  function blocksFor(sessionID: string, turn: number | null): Promise<string[]> {
    if (turn === null) return decide(sessionID).then((d) => d.blocks); // replies can't be told apart: every request decides
    const done = decided.get(sessionID);
    if (done && done.turn === turn) return Promise.resolve(done.blocks);
    const live = deciding.get(sessionID);
    if (live && live.turn === turn) return live.promise;
    const settle = (blocks: string[], keep: boolean): string[] => {
      if (deciding.get(sessionID)?.promise === promise) deciding.delete(sessionID);
      if (keep) remember(decided, sessionID, { turn, blocks }, MAX_TRACKED);
      return blocks;
    };
    // a bug while deciding is a decision too: this reply carries no block, at any of its requests
    const promise: Promise<string[]> = decide(sessionID).then(
      (d) => settle(d.blocks, d.keep),
      () => settle([], true),
    );
    deciding.set(sessionID, { turn, promise });
    return promise;
  }

  function forget(sessionID: unknown, deleted = false): void {
    if (typeof sessionID !== "string") return;
    forgets++;
    cache.delete(sessionID);
    inflight.delete(sessionID);
    decided.delete(sessionID);
    deciding.delete(sessionID);
    if (deleted) {
      lastBrief.delete(sessionID);
      lastNotes.delete(sessionID);
      lastWork.delete(sessionID);
      lastTopics.delete(sessionID);
    }
  }

  return {
    /** The `context` hook. Mutates `event.system`; never throws. */
    async onContext(event: any): Promise<void> {
      try {
        const sessionID = event?.sessionID;
        const system = event?.system;
        if (typeof sessionID !== "string" || !sessionID || !Array.isArray(system)) return;
        for (const text of await blocksFor(sessionID, userTurns(event?.messages))) append(system, text);
      } catch {
        /* fail open — a lead-brief bug must degrade to "no brief", never a broken turn */
      }
    },

    /** `session.created` event data: ask for the brief now, so the first request of the chat already has it. */
    onSessionCreated(data: any): void {
      try {
        const sessionID = data?.sessionID;
        if (typeof sessionID !== "string" || !sessionID || cache.has(sessionID) || inflight.has(sessionID)) return;
        const before = forgets;
        void askBrief(sessionID).then((got) => {
          // only a non-empty answer is kept; a failed / empty / "not led yet" / fallback one leaves the first request to ask for itself
          if (typeof got !== "string" || got === "" || forgets !== before || cache.has(sessionID)) return;
          remember(cache, sessionID, got, MAX_TRACKED);
          remember(lastBrief, sessionID, got, MAX_TRACKED);
        });
      } catch {
        /* the prefetch is an optimisation: fail open */
      }
    },

    /** One event of the plugin's event stream. */
    onEvent(ev: any): void {
      if (ev?.type === "session.compacted") forget(ev?.data?.sessionID);
      else if (ev?.type === "session.deleted") forget(ev?.data?.sessionID, true);
    },

    forget,
  };
}

/** The lead brief wired to the real manta-server. */
export function createDefaultLead() {
  return createLead({
    fetch: (url, init) => fetch(url, init as any) as any,
    base: () => serverUrl(),
    headers: (body) => authHeaders(body),
    notes: true,
    work: true,
    topics: true,
  });
}
