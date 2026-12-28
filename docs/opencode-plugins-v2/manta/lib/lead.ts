// The lead brief (Agents Phase 2, spec docs/superpowers/specs/2026-11-22-agents-phase2.md §4 / §7).
//
// Manta leads every chat: its instructions, the user's roster of agents and how to hand work off are appended to the
// system prompt of a chat the BOX says is led. The decision is the server's (agents.classifySession); this module only
// fetches and caches the answer per session.
//
// ONE RULE FOR EVERY BLOCK (token-optimisation spec, Brief R3): what Manta adds is DECIDED ONCE PER REPLY, at the first model request of
// the reply, and every later request of that reply carries exactly that decision, whatever its fetches would have said.
//
// WHERE IT GOES (consolidated work, phase 3c owner review, rounds 1-2): the STABLE part — the brief — is the system prompt and is the same
// text at every reply of a chat. The PER-REPLY state (the tracker's notes, the work already going, the topic line) changes almost every
// reply, and anything changed in the system prompt (or in the first user message, which is where a Claude login puts the system text)
// makes the provider write the whole conversation into its cache again. So that state is never put in the system prompt: it is ONE extra
// text part, BEFORE the founder's words, on the message the reply answers (the newest user message with text), marked as a note from the
// box and not the founder's words, byte-identical at every request of the reply.
//
// THE RULE: NEVER CHANGE THE BYTES OF A MESSAGE ALREADY SENT. The provider writes its cache entry at a breakpoint, and OpenCode puts the message
// breakpoint on the newest message; an entry only matches while everything before it is unchanged. A note taken OFF a message at the next reply
// would change history the provider has already cached, so every reply would re-write the whole conversation. So each reply's note is
// REMEMBERED here (plugin memory only, once per opencode process: an unloaded folder forgets nothing) and put back, unchanged, on its own message at every later request. It is keyed by the reply's
// user-turn number plus a fingerprint of the answered message's own text, so an undo / edit that puts a different message at that position gets
// no stale note. A reply whose note is identical to the last note still in the history adds none. A session's notes are forgotten when it is
// compacted or deleted (the history is rewritten then anyway); they are bounded per session (MAX_NOTES_PER_SESSION) and by the session cap.
// Past the per-session cap the oldest HALF is dropped in one step, so a long chat costs one re-cache of the conversation per
// MAX_NOTES_PER_SESSION / 2 noted replies (never one per reply); a plugin restart, or a session pushed out by the session cap, also costs one.
// A system block that appears, disappears or changes between two requests of one reply breaks the cache the same
// way, so nothing is added at request N+1 that request N lacked.
// A reply is told apart by how many user messages with text the conversation holds (a tool result is not one) and the fingerprint of the newest
// of them. When the turns can't be counted (no messages in the event) each request decides for itself. The decision is dropped by a compaction / deletion.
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
//                  A settings change reaches a chat on a new chat, after a compaction, or when OpenCode loads the add-on again (a config
//                  reload, an unloaded folder): the answered brief is kept per add-on copy, so a new copy asks once — same answer, same
//                  bytes; no answer, the last text. Everything else remembered here is kept once per opencode process.
//   session.created  → the brief is fetched at once, so the first request already has it. Only a NON-EMPTY answer is kept: an empty one
//                  (which the box also gives for "no lead found") is not remembered, so the chat isn't treated as never led.
//   session.compaction.ended / session.deleted → forget, so the next request refetches (a roster change shows up then). The last
//                  text is kept through a compaction (it is what a failed ask falls back to) and dropped by a deletion.
//
// The work tracker's one-line notes (spec 2026-12-07-work-item-tracker §11 Q1) ride in the box note of a chat that HAS a brief: the
// box hands each note over once (GET /api/tracker/notes?sessionID=), asked once per reply; the next reply asks again and hears
// nothing, so a note shows in one reply only. The work already going in the chat's project (launch visibility, GET
// /api/agents/running-work?sessionID=) rides in the same note, but it is a STATE: the box answers it afresh at the
// first request of each reply. The topic line (consolidated work, phase 3c: GET /api/topics/lead/turn-context — the topic of the message
// being answered and the project's active topics; empty outside a project chat) rides after the running work, the same way: a STATE asked
// afresh at each reply's first request and then repeated byte-identical for the rest of that reply. For all three, a failed ask
// reuses the session's last text byte-identical, else adds nothing, for the whole reply (never a retry in the middle of it). The ask record's
// lines (spec 2026-12-26-asks §2.3, GET /api/asks/note: open asks, undecided messages; empty outside the trial) are one more such state, last.
// Never throws, never delays a request beyond the timeout.

import { append, firstToHear, lruSet, processWide, remember } from "./briefing.ts";
import { BOX_NOTE_START, replyKeyOf, userTexts, type UserText } from "./replyKey.ts";
import { authHeaders, serverUrl } from "./server.ts";

export const LEAD_TIMEOUT_MS = 1500;
/** The one retry of a failed brief ask (only when the session has no earlier brief to reuse): a short attempt, never longer than the first. */
export const LEAD_RETRY_TIMEOUT_MS = 500;

/** What starts and ends the box note on a message: it says whose words these are, that it describes the moment that message arrived, and where the founder's own begin. */
export { BOX_NOTE_START };
export const BOX_NOTE_END = "[End of the box note. The founder's message follows.]";
/**
 * The most notes remembered for one chat. Past it the oldest HALF is dropped in one step (those messages lose their notes): one re-cache of the
 * conversation per MAX_NOTES_PER_SESSION / 2 noted replies, not one per reply.
 */
export const MAX_NOTES_PER_SESSION = 200;

/** Put the note on message `at`, as one text part before the founder's own. The message is copied, never edited in place. */
function addNoteAt(messages: any[], at: number, note: string): void {
  const m = messages[at];
  const parts: any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
  if (parts[0]?.type === "text" && parts[0].text === note) return; // already there: never twice
  messages[at] = { ...m, content: [{ type: "text", text: note }, ...parts] };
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
  /** Ask the box for the open asks and the undecided messages (the real plugin does; a bare lead brief does not). */
  asks?: boolean;
  /** What is remembered per chat (the real plugin keeps ONE for the opencode process). */
  memory?: LeadMemory;
}

// sessionID → what was decided for the reply it was decided in: the system blocks (in the order they are appended; [] = none) and the box note ("" = none)
type Decision = { blocks: string[]; note: string };

export function createLeadMemory() {
  return {
    compactions: lruSet(MAX_TRACKED), // ids of the `session.compaction.ended` events already acted on
    // `key` = the reply: its user-turn number + a fingerprint of the message it answers (see userTexts)
    decided: new Map<string, { key: string } & Decision>(),
    // sessionID → (reply key → the box note that reply was decided with): put back on its message, unchanged, at every later request
    notes: new Map<string, Map<string, string>>(),
    // sessionID → the last text each block had ("" = the box said nothing): what a failed ask falls back to
    lastBrief: new Map<string, string>(),
    lastNotes: new Map<string, string>(),
    lastWork: new Map<string, string>(),
    lastTopics: new Map<string, string>(),
    lastAsks: new Map<string, string>(),
    forgets: 0, // bumped by every forget: an answer fetched across one is not cached (it may be stale)
  };
}
export type LeadMemory = ReturnType<typeof createLeadMemory>;

export function createLead(deps: LeadDeps) {
  const timeoutMs = deps.timeoutMs ?? LEAD_TIMEOUT_MS;
  const memory = deps.memory ?? createLeadMemory();
  const { decided, notes, lastBrief, lastNotes, lastWork, lastTopics, lastAsks } = memory;
  // NOT in the memory: a new copy of the add-on asks the box again, so a changed team list or rule reaches a chat that is already open
  const cache = new Map<string, string>(); // sessionID → the brief ("" = deliberately not led)
  const inflight = new Map<string, Promise<string | typeof FALLBACK | typeof UNCACHED | null>>();
  const deciding = new Map<string, { key: string; promise: Promise<Decision> }>();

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

  /** Decide, for ONE reply, everything this chat carries. `keep` = the decision may be reused by the rest of the reply. */
  async function decide(sessionID: string): Promise<Decision & { keep: boolean }> {
    const before = memory.forgets;
    let brief = cache.get(sessionID);
    if (brief !== undefined) {
      remember(cache, sessionID, brief, MAX_TRACKED); // most recently used
    } else {
      let got = await askBrief(sessionID);
      // nothing to reuse and the ask failed: one more short attempt now, so a blip at the start of a chat doesn't cost the whole reply
      if (got === null && !lastBrief.has(sessionID)) got = await fetchText(sessionID, Math.min(timeoutMs, LEAD_RETRY_TIMEOUT_MS));
      // a compaction / deletion that landed while we were asking may have made this answer stale: use it, don't keep it
      const fresh = memory.forgets === before;
      if (got === FALLBACK) return { blocks: [AUTONOMY_FALLBACK], note: "", keep: fresh };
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
      if (!fresh) return { blocks: brief ? [brief] : [], note: "", keep: false };
    }
    if (!brief) return { blocks: [], note: "", keep: true };
    // the per-reply state: ONE note for the message being answered, never part of the system prompt (see the header)
    const state: string[] = [];
    const tracker = deps.notes ? await blockText(lastNotes, "/api/tracker/notes", sessionID) : "";
    if (tracker) state.push(tracker);
    const work = deps.work ? await blockText(lastWork, "/api/agents/running-work", sessionID) : "";
    if (work) state.push(work);
    const topics = deps.topics ? await blockText(lastTopics, "/api/topics/lead/turn-context", sessionID) : "";
    if (topics) state.push(topics);
    const asks = deps.asks ? await blockText(lastAsks, "/api/asks/note", sessionID) : "";
    if (asks) state.push(asks);
    const note = state.length > 0 ? [BOX_NOTE_START, ...state.map((t) => t.trim()), BOX_NOTE_END].join("\n\n") : "";
    return { blocks: [brief], note, keep: memory.forgets === before };
  }

  /** The note of the newest earlier message that still carries one (what the history already holds); "" = none. */
  function lastCarried(sessionID: string, texts: UserText[]): string {
    const mem = notes.get(sessionID);
    if (!mem) return "";
    for (let i = texts.length - 2; i >= 0; i--) {
      const n = mem.get(texts[i].key);
      if (n !== undefined) return n;
    }
    return "";
  }

  /** What this request carries: the reply's decision, made by the first request that asks. */
  function decisionFor(sessionID: string, texts: UserText[] | null): Promise<Decision> {
    if (texts === null) return decide(sessionID).then(({ blocks }) => ({ blocks, note: "" })); // replies can't be told apart (no messages to put a note on): every request decides
    const key = replyKeyOf(texts);
    const done = decided.get(sessionID);
    if (done && done.key === key) return Promise.resolve(done);
    const live = deciding.get(sessionID);
    if (live && live.key === key) return live.promise;
    const settle = (d: Decision, keep: boolean): Decision => {
      if (deciding.get(sessionID)?.promise === promise) deciding.delete(sessionID);
      // a note identical to the last one the history carries says nothing new: none is added
      if (d.note && d.note === lastCarried(sessionID, texts)) d = { ...d, note: "" };
      if (keep) {
        remember(decided, sessionID, { key, ...d }, MAX_TRACKED);
        if (d.note && texts.length > 0) {
          const mem = notes.get(sessionID) ?? new Map<string, string>();
          mem.set(key, d.note);
          // Past the cap drop the oldest half in ONE step (Map order = insertion order). Evicting one note per reply would edit an
          // old message at every noted reply and re-write the whole conversation into the provider's cache each time.
          if (mem.size > MAX_NOTES_PER_SESSION) {
            for (const old of [...mem.keys()].slice(0, mem.size - MAX_NOTES_PER_SESSION / 2)) mem.delete(old);
          }
          remember(notes, sessionID, mem, MAX_TRACKED);
        }
      }
      return d;
    };
    // a bug while deciding is a decision too: this reply carries nothing, at any of its requests
    const promise: Promise<Decision> = decide(sessionID).then(
      ({ keep, ...d }) => settle(d, keep),
      (e) => {
        console.log(`[manta] lead instructions left out of this reply: ${e?.message ?? e}`);
        return settle({ blocks: [], note: "" }, true);
      },
    );
    deciding.set(sessionID, { key, promise });
    return promise;
  }

  /** Put every remembered note back on its message, and this reply's note on the message being answered. The messages are copied, never edited in place. */
  function applyNotes(sessionID: string, messages: any[], texts: UserText[], note: string): void {
    const mem = notes.get(sessionID);
    if (mem) remember(notes, sessionID, mem, MAX_TRACKED); // most recently used
    texts.forEach((t, i) => {
      const n = mem?.get(t.key) ?? (i === texts.length - 1 ? note : "");
      if (n) addNoteAt(messages, t.index, n);
    });
  }

  /** `shared: false`: only what this copy holds (another copy already cleared the rest for the same event). */
  function forget(sessionID: unknown, deleted = false, shared = true): void {
    if (typeof sessionID !== "string") return;
    cache.delete(sessionID);
    inflight.delete(sessionID);
    if (!shared) return;
    memory.forgets++;
    decided.delete(sessionID);
    deciding.delete(sessionID);
    notes.delete(sessionID); // the history is rewritten (compacted) or gone (deleted): its notes no longer belong to it
    if (deleted) {
      lastBrief.delete(sessionID);
      lastNotes.delete(sessionID);
      lastWork.delete(sessionID);
      lastTopics.delete(sessionID);
      lastAsks.delete(sessionID);
    }
  }

  return {
    /** The `context` hook. Appends the brief to `event.system` and puts the box notes on their messages (the reply's own on the message being answered); never throws. */
    async onContext(event: any): Promise<void> {
      try {
        const sessionID = event?.sessionID;
        const system = event?.system;
        if (typeof sessionID !== "string" || !sessionID || !Array.isArray(system)) return;
        const texts = userTexts(event?.messages);
        const { blocks, note } = await decisionFor(sessionID, texts);
        for (const text of blocks) append(system, text);
        if (texts) applyNotes(sessionID, event.messages, texts, note);
      } catch {
        /* fail open — a lead-brief bug must degrade to "no brief", never a broken turn */
      }
    },

    /** `session.created` event data: ask for the brief now, so the first request of the chat already has it. */
    onSessionCreated(data: any): void {
      try {
        const sessionID = data?.sessionID;
        if (typeof sessionID !== "string" || !sessionID || cache.has(sessionID) || inflight.has(sessionID)) return;
        const before = memory.forgets;
        void askBrief(sessionID).then((got) => {
          // only a non-empty answer is kept; a failed / empty / "not led yet" / fallback one leaves the first request to ask for itself
          if (typeof got !== "string" || got === "" || memory.forgets !== before || cache.has(sessionID)) return;
          remember(cache, sessionID, got, MAX_TRACKED);
          remember(lastBrief, sessionID, got, MAX_TRACKED);
        });
      } catch {
        /* the prefetch is an optimisation: fail open */
      }
    },

    /** One event of the plugin's event stream. */
    onEvent(ev: any): void {
      if (ev?.type === "session.compaction.ended") forget(ev?.data?.sessionID, false, firstToHear(memory.compactions, ev?.id));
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
    asks: true,
    memory: processWide("manta.lead-memory", createLeadMemory),
  });
}
