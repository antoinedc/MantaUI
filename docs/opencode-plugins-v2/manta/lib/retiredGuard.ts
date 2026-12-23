// A handed-off chat must not act on a background result that lands on it afterwards.
//
// OpenCode posts a `task` subagent's or a background shell command's result to the session that launched it, and wakes
// it. When that chat has been handed off, the box relays the result to the chat that continues it
// (src/server/handoff/engine.mjs); interrupting the old chat's turn from outside is a race. So before the model request
// that ANSWERS a result, the plugin asks the box, and throws for a retired chat: OpenCode then ends the turn as failed,
// with this message, without calling the model (checked on 2.6.7: scripts/opencode-v2/shell-relay.e2e.mjs).
//
// Only such a request is asked about (the newest message is the result's envelope), so every other request costs nothing.
// The box answers `run`, `refuse`, or `wait` (the handoff is still starting, or the box is still reading what woke a replaced chat:
// the request is held until it says which).
// A box that can't be reached (restarting) is asked again for a while; then the request runs, as it did before this
// existed, and the box's interrupt is what is left.

import { authHeaders, serverUrl } from "./server.ts";

// OpenCode 2.6.7 wraps a background result as `<background-result kind="shell"|"subagent" …>`; 2.0.30 (and Manta's own results) as `<shell id="…">`
// / `<subagent sessionID="…">`, which can still be waiting in a chat's inbox across the upgrade.
const RESULT_ENVELOPE = /^<(?:background-result kind="(?:shell|subagent)"|shell id="|subagent sessionID=")/;
export const REFUSED = "This chat was handed off: the background result goes to the chat that continues it.";
const ASK_TIMEOUT_MS = 5000;
const POLL_MS = 1000;
/** How long an unreachable box is asked again (a restart takes seconds). */
const UNREACHABLE_MS = 30_000;
/** The longest a request is held for a handoff to commit or roll back. */
const WAIT_MS = 10 * 60_000;

export interface RetiredGuardDeps {
  fetch(input: string, init?: Record<string, unknown>): Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
  base(): string;
  headers(): Record<string, string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  log?: (message: string) => void;
}

/** The id of the background result this request answers, or null when it answers something else. */
function answeredResult(event: any): string | null {
  const last = Array.isArray(event?.messages) ? event.messages.at(-1) : null;
  if (last?.role !== "user" || typeof last.id !== "string" || !Array.isArray(last.content)) return null;
  return last.content.some((p: any) => p?.type === "text" && RESULT_ENVELOPE.test(String(p.text))) ? last.id : null;
}

export function createRetiredGuard(deps: RetiredGuardDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const log = deps.log ?? ((m: string) => console.log(m));

  /** `"run" | "refuse" | "wait"`, or null when the box didn't say. */
  async function ask(sessionID: string, messageID: string): Promise<string | null> {
    try {
      const url = `${deps.base()}/api/handoff/result-wake?sessionID=${encodeURIComponent(sessionID)}&messageID=${encodeURIComponent(messageID)}`;
      const res = await deps.fetch(url, { headers: deps.headers(), signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
      if (res.status === 404) return "run"; // a box from before this route: nothing to refuse
      if (!res.ok) return null;
      const verdict = (await res.json())?.verdict;
      return typeof verdict === "string" ? verdict : null;
    } catch {
      return null; // unreachable, timed out or a bad body: the caller asks again, and logs when it gives up
    }
  }

  return {
    /** THROWS to stop the model request. */
    async onContext(event: any): Promise<void> {
      const messageID = answeredResult(event);
      if (messageID === null || typeof event.sessionID !== "string") return;
      const started = now();
      let held = false;
      for (;;) {
        const verdict = await ask(event.sessionID, messageID);
        if (verdict === "run") return;
        if (verdict === "refuse") throw new Error(REFUSED);
        held ||= verdict === "wait";
        if (now() - started >= (held ? WAIT_MS : UNREACHABLE_MS)) {
          if (held) throw new Error(REFUSED);
          log("[manta] result-wake ask failed: the box didn't answer; the request runs");
          return;
        }
        await sleep(POLL_MS);
      }
    },
  };
}

export function createDefaultRetiredGuard() {
  return createRetiredGuard({ fetch: (input, init) => fetch(input, init), base: serverUrl, headers: () => authHeaders() });
}
