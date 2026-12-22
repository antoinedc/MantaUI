// Per-session tool scoping (docs/specs/token-optimisation.md, step 1).
//
// The `context` hook sees the request's tool definitions (`event.tools`: an OBJECT keyed by tool name on OpenCode 2.0.30, whose removal from it
// takes the tool out of the real provider request — proven by scripts/opencode-v2/tool-scope.e2e.mjs). The tools in tools/scopes.ts are only
// usable by one kind of conversation each, so this module removes a group from every session the box says does not keep it:
//
//   context hook → cached answer for the session? apply it.
//                  else GET /api/agents/tool-set?sessionID= (timeout 1.5 s), cache it and apply it.
//   `cache: false` in the answer (a live job's session is led once the job ends) → apply it and hold it for the rest of THIS REPLY, cache
//   nothing across replies: the next reply asks again (docs/audits/2026-12-20-fix-design-tool-set-cache-switches.md).
//
// THE TOOL LIST IS THE FIRST BLOCK OF THE CACHED PROMPT (tools → system → messages): any change of it makes the provider write the whole
// conversation again. So the box being slow or down must never change it:
//   - STICKY. The plugin remembers, per session, the list it last applied from an answer. A failed ask (a timeout, a 503, a transport error, a bad
//     body) reuses that list, and the hook still says "answered": the request carries the box's decision, unchanged. Only a session that has never
//     had an answer in this plugin process falls back to EVERY tool, and applies its first answer when one comes (one change, early, while the
//     prompt is small). A stale list is safe: every scoped tool is refused by the box outside its own kind of conversation, so an extra tool is a
//     refusal, never a wrong action; a missing one lasts until the next reply asks again.
//   - ONCE PER REPLY. A reply is a user message with text and every model request that answers it (lib/replyKey.ts, the key lib/lead.ts uses). An
//     answer the box marks "ask again" — and a failed ask that fell back to the last list — is the decision of the whole reply: a routine run
//     or a job is ONE reply of hundreds of requests and asks once, not once per request. When the event has no user text to count, each request
//     decides for itself, as before.
//
// A session that has never had an answer FAILS OPEN: a 503 (the box couldn't read a fact), any other status, a transport error, a timeout, a body
// without a keep list: the request keeps EVERY tool, exactly as before this existed. A failure is remembered for a few seconds so a down box
// doesn't add its timeout to every request. Never throws, never delays a request beyond the timeout, never touches a tool that isn't in a scoped group.
// session.compaction.ended → forget the answer and the reply's decision (the next request asks again; the last list stays for a failed ask);
// session.deleted → forget everything, the last list too.
//
// A failed ask logs ONE content-free line per session per reply (no session text, no tool input): the reason, and what the request kept.

import { firstToHear, lruSet, processWide, remember } from "./briefing.ts";
import { replyKeyOf, userTexts } from "./replyKey.ts";
import { authHeaders, serverUrl } from "./server.ts";
import { TOOL_SCOPES } from "../tools/scopes.ts";

export const TOOL_SCOPE_TIMEOUT_MS = 1500;
export const TOOL_SCOPE_FAIL_TTL_MS = 10_000;
const MAX_TRACKED = 500;

type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface ToolScopeDeps {
  /** What is remembered per chat (the real plugin keeps ONE for the opencode process). */
  memory?: ReturnType<typeof createToolScopeMemory>;
  fetch: FetchFn;
  base(): string;
  headers(body?: unknown): Record<string, string>;
  timeoutMs?: number;
  now?: () => number;
  /** Where the one-line failure reasons go (the plugin's console). */
  log?: (message: string) => void;
}

/** What the box said: the tool names to remove, and whether the answer may be remembered. */
interface Answer {
  drop: string[];
  cache: boolean;
}

/** What an ask came to: an answer, or why there is none ("timeout", "status 503", "transport", "bad body"). */
type Asked = { answer: Answer } | { failed: string };

const SCOPED_NAMES = Object.values(TOOL_SCOPES).flat();

/** The tool names of every group the session does NOT keep. Group names this plugin doesn't know are ignored; a known group is kept only when named. */
function namesToDrop(keep: string[]): string[] {
  const out: string[] = [];
  for (const [group, names] of Object.entries(TOOL_SCOPES)) if (!keep.includes(group)) out.push(...names);
  return out;
}

const isTimeout = (e: any): boolean => e?.name === "TimeoutError" || e?.name === "AbortError";

/** What is remembered per chat (the real plugin keeps ONE for the opencode process: an unloaded folder forgets nothing). */
export function createToolScopeMemory() {
  return {
    compactions: lruSet(MAX_TRACKED), // ids of the `session.compaction.ended` events already acted on
    held: new Map<string, { key: string; drop: string[] }>(), // sessionID → the decision of the reply `key` (an "ask again" answer, or the last list after a failed ask)
    last: new Map<string, string[]>(), // sessionID → the list last applied from an answer: what a failed ask falls back to
    failedAt: new Map<string, number>(), // sessionID → when the last question failed (only sessions with no last list use it to skip asking)
    loggedFor: new Map<string, string>(), // sessionID → the reply a failure line was logged for
    forgets: 0, // bumped by every forget: an answer fetched across one is not kept (it may be stale)
  };
}

export function createToolScope(deps: ToolScopeDeps) {
  const timeoutMs = deps.timeoutMs ?? TOOL_SCOPE_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(m));
  const memory = deps.memory ?? createToolScopeMemory();
  const { held, last, failedAt, loggedFor } = memory;
  // NOT in the memory: a new copy of the add-on asks the box again (a changed tool set reaches an open chat)
  const cache = new Map<string, string[]>(); // sessionID → the tool names to remove ([] = keep everything), for an answer that may be remembered
  const inflight = new Map<string, Promise<Asked>>();

  async function ask(sessionID: string): Promise<Asked> {
    let res;
    try {
      res = await deps.fetch(`${deps.base()}/api/agents/tool-set?${new URLSearchParams({ sessionID })}`, {
        method: "GET",
        headers: deps.headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      return { failed: isTimeout(e) ? "timeout" : "transport" };
    }
    if (!res.ok) return { failed: `status ${res.status}` };
    let json;
    try {
      json = await res.json();
    } catch (e) {
      return { failed: isTimeout(e) ? "timeout" : "bad body" };
    }
    const keep = json?.keep;
    if (!Array.isArray(keep) || !keep.every((g: unknown) => typeof g === "string")) return { failed: "bad body" };
    return { answer: { drop: namesToDrop(keep), cache: json.cache !== false } };
  }

  function remove(tools: Record<string, unknown>, names: string[]): void {
    for (const n of names) delete tools[n];
  }

  /** `shared: false`: only what this copy holds (another copy already cleared the rest for the same event). */
  function forget(sessionID: unknown, deleted = false, shared = true): void {
    if (typeof sessionID !== "string") return;
    cache.delete(sessionID);
    inflight.delete(sessionID);
    if (!shared) return;
    memory.forgets++;
    held.delete(sessionID);
    failedAt.delete(sessionID);
    if (deleted) {
      last.delete(sessionID);
      loggedFor.delete(sessionID);
    }
  }

  function logFailure(sessionID: string, key: string | null, reason: string, usedLast: boolean): void {
    if (key !== null && loggedFor.get(sessionID) === key) return; // once per session per reply
    if (key !== null) remember(loggedFor, sessionID, key, MAX_TRACKED);
    try {
      log(`[manta] tool-set ask failed: ${reason} (kept: ${usedLast ? "last" : "all"})`);
    } catch {
      /* a logger that throws must not break a request */
    }
  }

  return {
    /**
     * The `context` hook. Mutates `event.tools`; never throws. Resolves `true` when the request carries the box's decision for the session (a
     * fresh answer, a cached or held one, or the last list after a failed ask), `false` when nothing was applied because the session has never
     * had an answer and none could be had (the request keeps every tool: lib/codemode.ts then keeps every tool direct too) or the request has
     * no scoped tool to ask about.
     */
    async onContext(event: any): Promise<boolean> {
      try {
        const sessionID = event?.sessionID;
        const tools = event?.tools;
        // 2.0.30 gives an object keyed by tool name; anything else is not a shape this knows how to edit, so it is left alone
        if (typeof sessionID !== "string" || !sessionID || !tools || typeof tools !== "object" || Array.isArray(tools)) return false;
        // none of the scoped tools is in this request (a task whose rules already removed them, a tool-less one-shot): nothing to remove, so don't ask the box
        if (!SCOPED_NAMES.some((n) => n in tools)) return false;
        const texts = userTexts(event?.messages);
        const key = texts && texts.length > 0 ? replyKeyOf(texts) : null; // null: replies can't be told apart, every request decides for itself
        const kept = cache.get(sessionID);
        if (kept !== undefined) {
          remember(cache, sessionID, kept, MAX_TRACKED); // most recently used
          remember(last, sessionID, kept, MAX_TRACKED);
          remove(tools, kept);
          return true;
        }
        const decided = held.get(sessionID);
        if (key !== null && decided?.key === key) {
          remove(tools, decided.drop);
          return true;
        }
        /** The last list stands in for the answer: this request and (when replies can be told apart) the rest of the reply carry it. */
        const useLast = (drop: string[]): true => {
          if (key !== null) remember(held, sessionID, { key, drop }, MAX_TRACKED);
          remove(tools, drop);
          return true;
        };
        const failed = failedAt.get(sessionID);
        if (failed !== undefined && now() < failed + TOOL_SCOPE_FAIL_TTL_MS) {
          // asked and failed a moment ago: no new question
          const previous = last.get(sessionID);
          return previous === undefined ? false : useLast(previous); // never had an answer: keep every tool
        }
        const forgetsBefore = memory.forgets;
        let p = inflight.get(sessionID);
        if (!p) {
          p = ask(sessionID).finally(() => {
            if (inflight.get(sessionID) === p) inflight.delete(sessionID);
          });
          inflight.set(sessionID, p);
        }
        const asked = await p;
        const stillCurrent = memory.forgets === forgetsBefore; // a compaction / deletion that landed while we were asking may have made the result stale: use it, don't keep it
        if ("failed" in asked) {
          const fallback = last.get(sessionID);
          logFailure(sessionID, key, asked.failed, fallback !== undefined);
          if (stillCurrent) remember(failedAt, sessionID, now(), MAX_TRACKED);
          if (fallback === undefined) return false; // never had an answer: keep every tool
          if (stillCurrent) return useLast(fallback);
          remove(tools, fallback);
          return true;
        }
        const { answer } = asked;
        failedAt.delete(sessionID);
        if (stillCurrent) {
          remember(last, sessionID, answer.drop, MAX_TRACKED);
          if (answer.cache) remember(cache, sessionID, answer.drop, MAX_TRACKED);
          else if (key !== null) remember(held, sessionID, { key, drop: answer.drop }, MAX_TRACKED);
        }
        remove(tools, answer.drop);
        return true;
      } catch {
        /* fail open: a scoping bug must degrade to "every tool", never a broken turn */
        return false;
      }
    },

    /** One event of the plugin's event stream. */
    onEvent(ev: any): void {
      if (ev?.type === "session.compaction.ended") forget(ev?.data?.sessionID, false, firstToHear(memory.compactions, ev?.id));
      else if (ev?.type === "session.deleted") forget(ev?.data?.sessionID, true);
    },

    forget,

    /** Whether the box's last answer for this session keeps the lead's tools: a chat the lead leads. No answer yet = not known = false. */
    isLed(sessionID: string): boolean {
      const drop = last.get(sessionID);
      return drop !== undefined && !TOOL_SCOPES.lead.some((n) => drop.includes(n));
    },
  };
}

/** The tool scoping wired to the real manta-server. */
export function createDefaultToolScope() {
  return createToolScope({
    fetch: (url, init) => fetch(url, init as any) as any,
    base: () => serverUrl(),
    headers: (body) => authHeaders(body),
    memory: processWide("manta.tool-scope-memory", createToolScopeMemory),
  });
}
