// `needs:context {key}` (spec §5.2, §6): the context text of one Needs-you entry, for its panel. A READ of what the 60 s pass wrote: it never starts a
// model call (A5.7). `pending` means it hasn't been written yet and the client shows the agent's own words at once. A failure's question is not
// written by the pass: it is worded from the recovery records at each read (`failures`), and `pending` once it is settled.
//
// Errors are class 1 (BET-1460): a ContextError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the client
// gets one fixed sentence.
import { FAILURE_PREFIX } from "./contextKeys.mjs";

const UNAVAILABLE = "Couldn't load this note. Try again";
const PENDING = Object.freeze({ state: "pending", text: null, sources: [], writtenAt: null, stale: false });
const KEY_RE = /^q:(item|task|chat|review|failure):\S{1,200}$/;

export class ContextError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = "ContextError"; this.code = code; this.rpcStatus = status; }
}

/** @param {{ read(key: string): object } | null} text  the context engine (`createContextText`); null when not wired (tests): the channel then answers 503.
 * @param {{ failures?: { context(waitId: string): Promise<object|null> } | null }} [deps] `failures`: failure recovery, when it is on */
export function buildContextHandlers(text, { failures = null, warn = console.warn } = {}) {
  return {
    "needs:context": async (input) => {
      const key = input && typeof input === "object" ? input.key : undefined;
      if (typeof key !== "string" || !KEY_RE.test(key)) throw new ContextError("invalid_input", "Invalid key", 400);
      const failure = key.startsWith(FAILURE_PREFIX);
      if (!failure && !text) throw new ContextError("unavailable", UNAVAILABLE, 503);
      try {
        if (!failure) return text.read(key);
        return (await failures?.context(key.slice(FAILURE_PREFIX.length))) ?? PENDING;
      } catch (e) {
        warn("[context-text] needs:context failed:", e?.code ?? e?.message ?? e);
        throw new ContextError("unavailable", UNAVAILABLE, 503);
      }
    },
  };
}
