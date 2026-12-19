// modelRetryLog.mjs — one journal line per opencode model-request retry, and one outcome line per incident
// (docs/superpowers/specs/2026-12-17-model-retry-backoff.md §5.2).
//
// opencode 2.0.30 retries model requests itself (capped exponential back-off, Retry-After honoured, up to 10 retries, and a
// continuation after a stream that dropped mid-reply). It records a retry only while it waits, so without this the number of 5xx
// and drops it fixed silently is unmeasurable. This module only LOGS. It never aborts, resends, wakes or decides anything, and it
// adds no retry layer (a second layer multiplies attempts: spec §3.5).
//
// It reads the RAW V2 events (the same ones `streamInterp` reads):
//   session.step.started    the step's provider/model; a NEW assistantMessageID while a retry incident is open = a continuation
//   session.retry.scheduled one retry: { attempt, at, error:{type,message,status} }
//   session.step.failed     the step's error (kept for the give-up line)
//   session.step.ended      the open incident's step ended normally → recovered
//   session.execution.*     the turn ended: failed → gave-up, interrupted → interrupted
//
// Lines (provider/model are left out when unknown):
//   [model-retry] session=<id> kind=<chat|job|subagent|routine|other> provider=<p> model=<m> attempt=<n> status=<http|-> type=<t> wait=<s>s msg="<80 chars>"
//   [model-retry] recovered session=<id> retries=<n> after=<s>s
//   [model-retry] continued session=<id> retries=<n>
//   [model-retry] gave-up session=<id> retries=<n> type=<t> status=<s>
//   [model-retry] interrupted session=<id> retries=<n>          (a Stop during the wait: the one outcome the spec didn't list)
//
// Per-event observer rules (src/server/handoff/AGENTS.md): every event of a session with no open incident returns at once (only
// `session.step.started` stores the session's model, in a bounded map); no store is read or written per event. The one I/O is a
// single session read, only when a retry is logged, to name the session's kind; it runs off the event path and its answer is cached.

const MODELS_CAP = 500;
const KINDS_CAP = 500;
const INCIDENTS_CAP = 500;
const MSG_MAX = 80;

/** Keep a Map at most `cap` long, dropping the oldest entries. */
function bound(map, cap) {
  while (map.size > cap) map.delete(map.keys().next().value);
}

const seconds = (ms) => Math.round(Math.max(0, ms) / 100) / 10;
const statusOf = (e) => (typeof e?.status === "number" && e.status >= 400 ? e.status : "-");
const typeOf = (e) => (typeof e?.type === "string" && e.type ? e.type : "unknown");

/**
 * @param {object} [deps]
 * @param {(sessionId: string) => Promise<string>} [deps.kindOf]  "chat" | "job" | "subagent" | "routine" | "other"
 * @param {(line: string) => void} [deps.log]
 * @param {(...a: unknown[]) => void} [deps.warn]
 * @param {() => number} [deps.now]
 */
export function createModelRetryLog({ kindOf = async () => "other", log = (l) => console.log(l), warn = (...a) => console.warn(...a), now = () => Date.now() } = {}) {
  /** sessionId → { provider, model } of its latest step. */
  const models = new Map();
  /** sessionId → "chat" | … (a session's kind does not change). */
  const kinds = new Map();
  /** sessionId → the open retry incident of its current step. */
  const incidents = new Map();

  async function kindFor(sid) {
    const known = kinds.get(sid);
    if (known) return known;
    let kind = "other";
    try {
      kind = (await kindOf(sid)) || "other";
    } catch (e) {
      warn("[model-retry] couldn't tell what kind of session", sid, "is:", e?.message ?? e);
    }
    kinds.set(sid, kind);
    bound(kinds, KINDS_CAP);
    return kind;
  }

  /** Lines of one incident go out in order, whatever the kind lookup takes. */
  function emit(inc, make) {
    inc.chain = inc.chain
      .then(async () => log(await make()))
      .catch((e) => warn("[model-retry] writing a line failed:", e?.message ?? e));
    return inc.chain;
  }

  function close(sid) {
    incidents.delete(sid);
  }

  /**
   * Feed one raw V2 event. Returns a promise tests can await; the pump ignores it. Never rejects, never throws.
   * @param {any} raw
   */
  function observeRaw(raw) {
    try {
      const d = raw?.data;
      const sid = typeof d?.sessionID === "string" && d.sessionID ? d.sessionID : null;
      if (!sid) return Promise.resolve();
      const at = typeof raw.created === "number" ? raw.created : now();
      const inc = incidents.get(sid);
      switch (raw.type) {
        case "session.step.started": {
          if (d.model && typeof d.model === "object") {
            models.delete(sid);
            models.set(sid, { provider: d.model.providerID, model: d.model.id });
            bound(models, MODELS_CAP);
          }
          // A different assistant message while an incident is open: the failed step was kept and opencode started a new one.
          if (inc && d.assistantMessageID && d.assistantMessageID !== inc.messageID) {
            close(sid);
            return emit(inc, () => `[model-retry] continued session=${sid} retries=${inc.retries}`);
          }
          return Promise.resolve();
        }
        case "session.retry.scheduled": {
          let cur = inc;
          if (!cur) {
            cur = { messageID: d.assistantMessageID, retries: 0, firstAt: at, lastError: undefined, model: models.get(sid), chain: Promise.resolve() };
            incidents.set(sid, cur);
            bound(incidents, INCIDENTS_CAP);
          }
          cur.retries += 1;
          cur.lastError = d.error;
          const e = d.error ?? {};
          const wait = typeof d.at === "number" ? seconds(d.at - at) : "-";
          const msg = JSON.stringify(String(e.message ?? "").replace(/\s+/g, " ").slice(0, MSG_MAX));
          const m = cur.model;
          return emit(
            cur,
            async () =>
              `[model-retry] session=${sid} kind=${await kindFor(sid)}${m?.provider ? ` provider=${m.provider}` : ""}${m?.model ? ` model=${m.model}` : ""} attempt=${d.attempt} status=${statusOf(e)} type=${typeOf(e)} wait=${wait}s msg=${msg}`,
          );
        }
        case "session.step.failed":
          if (inc) inc.lastError = d.error ?? inc.lastError;
          return Promise.resolve();
        case "session.step.ended":
          if (!inc) return Promise.resolve();
          close(sid);
          return emit(inc, () => `[model-retry] recovered session=${sid} retries=${inc.retries} after=${seconds(at - inc.firstAt)}s`);
        case "session.execution.failed": {
          if (!inc) return Promise.resolve();
          close(sid);
          const e = d.error ?? inc.lastError;
          return emit(inc, () => `[model-retry] gave-up session=${sid} retries=${inc.retries} type=${typeOf(e)} status=${statusOf(e)}`);
        }
        case "session.execution.interrupted":
          if (!inc) return Promise.resolve();
          close(sid);
          return emit(inc, () => `[model-retry] interrupted session=${sid} retries=${inc.retries}`);
        case "session.execution.succeeded":
          close(sid);
          return Promise.resolve();
        case "session.deleted":
          close(sid);
          models.delete(sid);
          kinds.delete(sid);
          return Promise.resolve();
        default:
          return Promise.resolve();
      }
    } catch (e) {
      warn("[model-retry] observeRaw failed:", e?.message ?? e);
      return Promise.resolve();
    }
  }

  return { observeRaw, _sizes: () => ({ models: models.size, kinds: kinds.size, incidents: incidents.size }) };
}
