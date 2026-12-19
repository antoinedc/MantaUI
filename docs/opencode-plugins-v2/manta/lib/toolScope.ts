// Per-session tool scoping (docs/specs/token-optimisation.md, step 1).
//
// The `context` hook sees the request's tool definitions (`event.tools`: an OBJECT keyed by tool name on OpenCode 2.0.30, whose removal from it
// takes the tool out of the real provider request — proven by scripts/opencode-v2/tool-scope.e2e.mjs). The tools in tools/scopes.ts are only
// usable by one kind of conversation each, so this module removes a group from every session the box says does not keep it:
//
//   context hook → cached answer for the session? apply it.
//                  else GET /api/agents/tool-set?sessionID= (timeout 1.5 s), cache it and apply it.
//   `cache: false` in the answer (a live job's session is led once the job ends) → apply it, cache NOTHING: the next request asks again.
//
// FAIL OPEN. A 503 (the box couldn't read a fact), any other status, a transport error, a timeout, a body without a keep list: the request
// keeps EVERY tool, exactly as before this existed. A failure is remembered for a few seconds so a down box doesn't add its timeout to every
// request. Never throws, never delays a request beyond the timeout, never touches a tool that isn't in a scoped group.
// session.compacted / session.deleted → forget, so the next request asks again.

import { remember } from "./briefing.ts";
import { authHeaders, serverUrl } from "./server.ts";
import { TOOL_SCOPES } from "../tools/scopes.ts";

export const TOOL_SCOPE_TIMEOUT_MS = 1500;
export const TOOL_SCOPE_FAIL_TTL_MS = 10_000;
const MAX_TRACKED = 500;

type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface ToolScopeDeps {
  fetch: FetchFn;
  base(): string;
  headers(body?: unknown): Record<string, string>;
  timeoutMs?: number;
  now?: () => number;
}

/** What the box said: the tool names to remove, and whether the answer may be remembered. `null`: no usable answer (keep every tool). */
interface Answer {
  drop: string[];
  cache: boolean;
}

const SCOPED_NAMES = Object.values(TOOL_SCOPES).flat();

/** The tool names of every group the session does NOT keep. Group names this plugin doesn't know are ignored; a known group is kept only when named. */
function namesToDrop(keep: string[]): string[] {
  const out: string[] = [];
  for (const [group, names] of Object.entries(TOOL_SCOPES)) if (!keep.includes(group)) out.push(...names);
  return out;
}

export function createToolScope(deps: ToolScopeDeps) {
  const timeoutMs = deps.timeoutMs ?? TOOL_SCOPE_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, string[]>(); // sessionID → the tool names to remove ([] = keep everything)
  const failedAt = new Map<string, number>(); // sessionID → when the last question failed
  const inflight = new Map<string, Promise<Answer | null>>();
  let forgets = 0; // bumped by every forget: an answer fetched across one is not cached (it may be stale)

  async function ask(sessionID: string): Promise<Answer | null> {
    try {
      const res = await deps.fetch(`${deps.base()}/api/agents/tool-set?${new URLSearchParams({ sessionID })}`, {
        method: "GET",
        headers: deps.headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const keep = json?.keep;
      if (!Array.isArray(keep) || !keep.every((g: unknown) => typeof g === "string")) return null;
      return { drop: namesToDrop(keep), cache: json.cache !== false };
    } catch {
      return null;
    }
  }

  function remove(tools: Record<string, unknown>, names: string[]): void {
    for (const n of names) delete tools[n];
  }

  function forget(sessionID: unknown): void {
    if (typeof sessionID !== "string") return;
    forgets++;
    cache.delete(sessionID);
    failedAt.delete(sessionID);
    inflight.delete(sessionID);
  }

  return {
    /**
     * The `context` hook. Mutates `event.tools`; never throws. Resolves `true` when the box's answer for the session was applied (a cached
     * one included), `false` when nothing was applied because no answer could be had (the request keeps every tool: lib/codemode.ts then
     * keeps every tool direct too) or the request has no scoped tool to ask about.
     */
    async onContext(event: any): Promise<boolean> {
      try {
        const sessionID = event?.sessionID;
        const tools = event?.tools;
        // 2.0.30 gives an object keyed by tool name; anything else is not a shape this knows how to edit, so it is left alone
        if (typeof sessionID !== "string" || !sessionID || !tools || typeof tools !== "object" || Array.isArray(tools)) return false;
        // none of the scoped tools is in this request (a task whose rules already removed them, a tool-less one-shot): nothing to remove, so don't ask the box
        if (!SCOPED_NAMES.some((n) => n in tools)) return false;
        const kept = cache.get(sessionID);
        if (kept !== undefined) {
          remember(cache, sessionID, kept, MAX_TRACKED); // most recently used
          remove(tools, kept);
          return true;
        }
        const failed = failedAt.get(sessionID);
        if (failed !== undefined && now() < failed + TOOL_SCOPE_FAIL_TTL_MS) return false; // asked and failed a moment ago: keep every tool
        const before = forgets;
        let p = inflight.get(sessionID);
        if (!p) {
          p = ask(sessionID).finally(() => {
            if (inflight.get(sessionID) === p) inflight.delete(sessionID);
          });
          inflight.set(sessionID, p);
        }
        const answer = await p;
        if (!answer) {
          if (forgets === before) remember(failedAt, sessionID, now(), MAX_TRACKED);
          return false;
        }
        failedAt.delete(sessionID);
        // a compaction / deletion that landed while we were asking may have made this answer stale: use it, don't keep it
        if (answer.cache && forgets === before) remember(cache, sessionID, answer.drop, MAX_TRACKED);
        remove(tools, answer.drop);
        return true;
      } catch {
        /* fail open: a scoping bug must degrade to "every tool", never a broken turn */
        return false;
      }
    },

    /** One event of the plugin's event stream. */
    onEvent(ev: any): void {
      if (ev?.type === "session.compacted" || ev?.type === "session.deleted") forget(ev?.data?.sessionID);
    },

    forget,
  };
}

/** The tool scoping wired to the real manta-server. */
export function createDefaultToolScope() {
  return createToolScope({
    fetch: (url, init) => fetch(url, init as any) as any,
    base: () => serverUrl(),
    headers: (body) => authHeaders(body),
  });
}
