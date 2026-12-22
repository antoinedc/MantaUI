// The context-text engine (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §2.8 and §5; rounds 5 and 7): the short note a founder reads
// in the Context panel of an artifact or of a decision card. ONE engine, one table (`context_text`, contextSchema.mjs).
//
// When it runs (lead decisions, 18 Dec):
//  - Written ONCE, when the artifact or question appears: the raise site inserts a `due` row in the same transaction as the fact that makes the
//    thing visible (`raiseContext`). Opening a panel only READS (`read`); no read ever starts a model call.
//  - Rewritten only when the item changed before the question was answered / the artifact seen (`settle` ends that), at most once per 6 h per key.
//    Until it is rewritten a read answers the old text with `stale: true`.
// What it does to a row (one pass of the 60 s sweep takes at most 2, one at a time):
//  1. `gather(row)` (the caller's) returns the sources: compact blocks of text, the footer list, the item's last event seq, the asking agent's own words;
//  2. every block is redacted (secret scanner); a scanner that can't run stops the call (fail closed);
//  3. one prompt of at most 8 KB goes to the model through `ask` (the box's budgeted background runner: a hidden, tool-less session);
//  4. the reply must be JSON of the kind's shape, state only facts that are in the prompt, and quote / list only what it was given (contextOutput.mjs).
//     A reply that fails is asked for once more; the second failure makes the row `fallback`;
//  5. `fallback` is the asking agent's own words, labelled as such by the panel. It also happens when the budget refuses (retried ONCE after 30 min,
//     then it stays) and when the box's cap of 60 calls a day is reached. "A day" is a UTC day (00:00 to 24:00 UTC), whatever the box's time zone.
// A refresh that fails keeps the old text (stale) rather than replacing good text with the agent's words.
//
// `ask(prompt, gate)`: ONE model call at a time. It must take `gate.take()` right before every dispatch and not dispatch when refused; this is
// where the daily cap is counted, AFTER the budget agreed (a refused call is not a call). It answers
// `{ok: true, text, model?, tokensIn?, tokensOut?}` or `{ok: false, code, reason?}`.
import { buildContextPrompt } from "./contextPrompt.mjs";
import { checkReply } from "./contextOutput.mjs";

/** Calls per box per UTC day (the counter's key is the UTC date, so it resets at 00:00 UTC, not at the box's local midnight). */
export const DAILY_CAP = 60;
export const PASS_MAX = 2;
export const RETRY_MS = 30 * 60_000;
export const REFRESH_MS = 6 * 3_600_000;
export const SETTLED_KEEP_MS = 30 * 24 * 3_600_000;
/** A fallback that will never be retried is kept this long, then pruned (the client shows the agent's own words without it). */
export const FALLBACK_KEEP_MS = 30 * 24 * 3_600_000;
/** `attempts` of a fallback that is final; a fallback with 1 attempt is waiting for its one retry. */
const FINAL = 2;
export const ASKS_PER_ROW = 2;
/** What a call may wait, as the runner's allowance (it bounds the wait by the smaller of this and the class's own). */
export const ASK_WAIT_MS = 120_000;
const OWN_WORDS_MAX = 600;
const SOURCES_MAX = 20;
const PRUNE_BATCH = 200;
const RECHECK_BATCH = 50;
const KIND_OF_PREFIX = { "a:": "artifact", "q:": "question" };
const CALLS_KEY = "context_calls:";

/** Every statement the engine runs. `contextPlans.test.mjs` runs EXPLAIN QUERY PLAN on each and fails on a table scan. */
export const STATEMENTS = Object.freeze({
  insert: "INSERT OR IGNORE INTO context_text (key,kind,state,sources,next_at,item_id) VALUES (?,?,'due','[]',?,?)",
  byKey: "SELECT * FROM context_text WHERE key=?",
  dueRows: "SELECT * FROM context_text WHERE state='due' AND settled_at IS NULL AND next_at<=? ORDER BY next_at LIMIT ?",
  retryRows: "SELECT * FROM context_text WHERE state='fallback' AND attempts<2 AND settled_at IS NULL AND next_at<=? ORDER BY next_at LIMIT ?",
  finalFallbackOld: "SELECT key FROM context_text WHERE state='fallback' AND attempts>=2 AND settled_at IS NULL AND next_at<? ORDER BY next_at LIMIT ?",
  recheckRows: "SELECT * FROM context_text WHERE state='written' AND settled_at IS NULL AND next_at<=? ORDER BY next_at LIMIT ?",
  latestSeq: "SELECT MAX(seq) AS seq FROM item_event WHERE item_id=?",
  write: "UPDATE context_text SET state='written', text=?, sources=?, from_seq=?, attempts=0, next_at=?, written_at=?, model=?, tokens_in=?, tokens_out=? WHERE key=? AND settled_at IS NULL",
  fallback: "UPDATE context_text SET state='fallback', text=?, attempts=?, next_at=?, model=?, tokens_in=?, tokens_out=? WHERE key=? AND settled_at IS NULL",
  toDue: "UPDATE context_text SET state='due', attempts=0, next_at=? WHERE key=? AND state='written' AND settled_at IS NULL",
  keepWritten: "UPDATE context_text SET state='written', next_at=? WHERE key=? AND settled_at IS NULL",
  recheckAt: "UPDATE context_text SET next_at=? WHERE key=? AND state='written' AND settled_at IS NULL",
  settle: "UPDATE context_text SET settled_at=? WHERE key=? AND settled_at IS NULL",
  settledOld: "SELECT key FROM context_text WHERE settled_at IS NOT NULL AND settled_at<? ORDER BY settled_at LIMIT ?",
  deleteByKey: "DELETE FROM context_text WHERE key=?",
  metaGet: "SELECT value FROM work_meta WHERE key=?",
  metaSet: "INSERT INTO work_meta(key,value,at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at",
  oldCounters: "DELETE FROM work_meta WHERE key>=? AND key<?",
});

const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const dayKey = (ms) => `${CALLS_KEY}${new Date(ms).toISOString().slice(0, 10)}`;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The raise site's insert: ONE `due` row for `key`, in whatever transaction the caller has open (the fact that makes the artifact or question
 * visible and this row commit together). Raising a key again changes nothing. `a:<artifactId>` is an artifact, `q:<needsKey>` a question.
 * @param {{run: Function}} handle  the request store's `trackerHandle()`
 */
export function raiseContext(handle, { key, itemId = null, delayMs = 0 }, now = Date.now()) {
  const kind = Object.entries(KIND_OF_PREFIX).find(([p]) => typeof key === "string" && key.startsWith(p) && key.length > p.length)?.[1];
  if (!kind) throw new Error("a context key is a:<artifactId> or q:<needsKey>");
  handle.run(STATEMENTS.insert, key, kind, now + delayMs, itemId); // `delayMs`: its first due time (a settled row is never picked, so a question answered sooner costs no call)
}

/** The question was answered / dismissed, or the artifact seen / dismissed: the row is never written or shown again (a read of it is `pending`). Safe on a key with no row. */
export function settleContext(handle, key, now = Date.now()) {
  handle.run(STATEMENTS.settle, now, key);
}

/** The artifact left Ready and may come back: its row goes, so a later raise writes it afresh. Safe on a key with no row. */
export function dropContext(handle, key) {
  handle.run(STATEMENTS.deleteByKey, key);
}

/**
 * @param {{ handle: { get, all, run }, ask: (prompt: string, gate: object) => Promise<object>,
 *   gather: (row: object) => Promise<object|null>|object|null, scanner: { redact: (text: string) => Promise<{text: string, unavailable?: boolean}> },
 *   publish?: (evt: object) => void, now?: () => number, warn?: (...a) => void, cap?: number }} deps
 *   `gather(row)` → `{ blocks: [{label, text, max?}], sources: [{kind, ref, at}], seq?: number, options?: string[],
 *   request?: {text, messageRef}, agentOwn?: string }` or null when what the row is about is gone. It THROWS when it can't read (the row is retried).
 */
export function createContextText({ handle, ask, gather, scanner, publish = () => {}, now = Date.now, warn = console.warn, cap = DAILY_CAP }) {
  let busy = false;

  // ---- the daily call counter: persistent (a restart doesn't reset it), counted when a call is about to be dispatched ----
  const callsToday = () => Number(handle.get(STATEMENTS.metaGet, dayKey(now()))?.value ?? 0);
  function makeGate(state) {
    return {
      take() {
        const used = callsToday();
        if (used >= cap) { state.capHit = true; return { ok: false, reason: "daily-cap" }; }
        handle.run(STATEMENTS.metaSet, dayKey(now()), String(used + 1), now());
        state.calls++;
        return { ok: true };
      },
      remainingMs: () => ASK_WAIT_MS,
    };
  }

  const isStale = (r) => {
    if (r.item_id == null || r.from_seq == null) return false;
    const latest = handle.get(STATEMENTS.latestSeq, r.item_id)?.seq;
    return latest != null && latest > r.from_seq;
  };

  /**
   * The panel's read: the stored text, never a model call. `pending`: not written yet (the client shows the agent's own words at once).
   * A settled question is never shown; an artifact's panel is opened after it was seen (`settled: true`), so it keeps showing what was written.
   */
  function read(key, { settled = false } = {}) {
    const r = handle.get(STATEMENTS.byKey, key);
    if (!r || (r.settled_at != null && !settled)) return { state: "pending", text: null, sources: [], writtenAt: null, stale: false };
    if (r.state === "written" || (r.state === "due" && r.written_at != null)) {
      return { state: "written", text: parse(r.text), sources: parse(r.sources) ?? [], writtenAt: r.written_at, stale: isStale(r) };
    }
    if (r.state === "fallback") return { state: "fallback", text: parse(r.text) ?? { agentOwn: null }, sources: [], writtenAt: null, stale: false };
    return { state: "pending", text: null, sources: [], writtenAt: null, stale: false };
  }

  /** The question was answered / the artifact seen or dismissed: it is never shown or rewritten again, and is pruned 30 days on. */
  function settle(key) { settleContext(handle, key, now()); }

  // ---- one row ----
  async function redacted(sc, text) {
    const r = await sc.redact(String(text ?? ""));
    if (r.unavailable) throw new ScannerUnavailable();
    return r.text;
  }

  async function ownWords(sc, bundle, row) {
    const raw = bundle?.agentOwn ?? parse(row.text)?.agentOwn ?? null;
    if (raw == null) return null;
    try { return clip(await redacted(sc, String(raw).replace(/\s+/g, " ").trim()), OWN_WORDS_MAX); } catch (e) {
      if (e instanceof ScannerUnavailable) return null; // never stored unchecked
      throw e;
    }
  }

  const changed = (key) => publish({ kind: "needs.context", payload: { key } });

  /**
   * The agent's own words. `retry`: wait 30 min for the one retry (a refusal, a failed call); otherwise it is final and `next_at` is the time it
   * became final, which is what the 30-day pruning counts from.
   */
  async function toFallback(row, { sc, bundle, retry, spent }) {
    handle.run(STATEMENTS.fallback, JSON.stringify({ agentOwn: await ownWords(sc, bundle, row) }), retry ? row.attempts + 1 : FINAL, retry ? now() + RETRY_MS : now(), spent?.model ?? row.model ?? null, spent?.tokensIn ?? row.tokens_in ?? null, spent?.tokensOut ?? row.tokens_out ?? null, row.key);
    changed(row.key);
    return "fallback";
  }

  /** A call that could not be made (budget, provider, scanner, a store that wouldn't read): retried once after 30 min, then it stays fallback. */
  async function couldNotAsk(row, why, { sc, bundle = null, spent = null } = {}) {
    warn(`[context-text] ${row.key}: not written (${why})`);
    if (row.written_at != null) { handle.run(STATEMENTS.keepWritten, now() + REFRESH_MS, row.key); return "kept"; } // a refresh: the old text stays
    return toFallback(row, { sc, bundle, retry: row.attempts < 1, spent });
  }

  async function process(row) {
    const sc = scanner.snapshot(); // the secret values are read once for this row, not once per text
    let bundle;
    try { bundle = await gather(row); } catch (e) { return couldNotAsk(row, `its sources couldn't be read: ${e?.message ?? e}`, { sc }); }
    if (!bundle) { // what the row is about is gone (the item, the artifact, or nobody reads this kind of key): nothing to describe, now or later
      handle.run(STATEMENTS.settle, now(), row.key);
      return "settled";
    }
    let given;
    try {
      const blocks = [];
      if (bundle.request?.text) blocks.push({ label: "request", text: await redacted(sc, bundle.request.text), max: 1000, ref: bundle.request.messageRef });
      const options = bundle.options ? await Promise.all(bundle.options.map((o) => redacted(sc, o))) : [];
      if (options.length) blocks.push({ label: "options", text: options.map((o) => `- ${o}`).join("\n"), max: 800 });
      for (const b of bundle.blocks ?? []) blocks.push({ label: b.label, text: await redacted(sc, b.text), max: b.max });
      const kind = row.kind;
      const built = buildContextPrompt(kind, blocks);
      given = { kind, built, options, request: bundle.request?.text && built.bodies.request ? { text: built.bodies.request, messageRef: bundle.request.messageRef } : null };
    } catch (e) {
      if (e instanceof ScannerUnavailable) return couldNotAsk(row, "the secret scanner can't run", { sc, bundle });
      throw e;
    }

    const state = { capHit: false, calls: 0 };
    const gate = makeGate(state);
    const spent = { model: null, tokensIn: 0, tokensOut: 0 };
    let prompt = given.built.prompt, last = "";
    for (let tryNo = 1; tryNo <= ASKS_PER_ROW; tryNo++) {
      let r;
      try { r = await ask(prompt, gate); } catch (e) { return couldNotAsk(row, `the call failed: ${e?.message ?? e}`, { sc, bundle, spent }); }
      if (r?.model) spent.model = r.model;
      spent.tokensIn += r?.tokensIn ?? 0;
      spent.tokensOut += r?.tokensOut ?? 0;
      if (!r?.ok) {
        if (state.capHit) { warn(`[context-text] ${row.key}: the daily cap of ${cap} calls is reached`); return toFallback(row, { sc, bundle, retry: false, spent }); }
        return couldNotAsk(row, `${r?.code ?? "no answer"}${r?.reason ? `: ${r.reason}` : ""}`, { sc, bundle, spent });
      }
      const checked = checkReply(given.kind, r.text, { corpus: given.built.corpus, options: given.options, request: given.request });
      if (checked.ok) {
        const sources = (Array.isArray(bundle.sources) ? bundle.sources : []).slice(0, SOURCES_MAX).map((s) => ({ kind: String(s.kind), ref: String(s.ref), at: s.at ?? null }));
        const at = now();
        const res = handle.run(STATEMENTS.write, JSON.stringify(checked.value), JSON.stringify(sources), bundle.seq ?? null, at + REFRESH_MS, at, spent.model, spent.tokensIn, spent.tokensOut, row.key);
        if (res?.changes !== 0) changed(row.key);
        return "written";
      }
      last = checked.why;
      warn(`[context-text] ${row.key}: reply ${tryNo} rejected (${checked.why})`);
      prompt = `${given.built.prompt}\nYour last answer was rejected (${clip(last, 120)}). Answer again with only facts that are in the sources.`;
    }
    // rejected twice: the agent's own words (a refresh keeps its old text)
    if (row.written_at != null) { handle.run(STATEMENTS.keepWritten, now() + REFRESH_MS, row.key); return "kept"; }
    return toFallback(row, { sc, bundle, retry: false, spent });
  }

  /**
   * One pass of the 60 s sweep: look at written rows whose time to re-check has come (a new item event puts the row back to `due`, at most once per
   * 6 h), then write at most 2 rows, one at a time. Never overlaps itself.
   */
  async function pass() {
    if (busy) return { skipped: true };
    busy = true;
    const out = { rechecked: 0, written: 0, fallback: 0, kept: 0, settled: 0, errors: 0 };
    try {
      const t = now();
      for (const r of handle.all(STATEMENTS.recheckRows, t, RECHECK_BATCH)) {
        out.rechecked++;
        const latest = r.item_id == null ? null : handle.get(STATEMENTS.latestSeq, r.item_id)?.seq;
        if (r.from_seq != null && latest != null && latest > r.from_seq) handle.run(STATEMENTS.toDue, t, r.key);
        else handle.run(STATEMENTS.recheckAt, t + REFRESH_MS, r.key);
      }
      const rows = handle.all(STATEMENTS.dueRows, t, PASS_MAX);
      if (rows.length < PASS_MAX) rows.push(...handle.all(STATEMENTS.retryRows, t, PASS_MAX - rows.length));
      for (const row of rows) {
        try {
          const result = await process(row);
          out[result]++;
        } catch (e) { // a bug or a store error: the row stays as it is and is looked at again next pass; never silent
          out.errors++;
          warn(`[context-text] ${row.key}: ${e?.stack ?? e}`);
        }
      }
      return out;
    } finally { busy = false; }
  }

  /** Retention: settled rows go 30 days after they were settled, a final fallback 30 days after it became final; call counters of past days go after a week. */
  function prune() {
    const t = now();
    const keys = handle.all(STATEMENTS.settledOld, t - SETTLED_KEEP_MS, PRUNE_BATCH).map((r) => r.key);
    // a fallback that will never be retried: its words are the agent's own, which the client has anyway
    for (const r of handle.all(STATEMENTS.finalFallbackOld, t - FALLBACK_KEEP_MS, PRUNE_BATCH)) keys.push(r.key);
    for (const key of keys) handle.run(STATEMENTS.deleteByKey, key);
    handle.run(STATEMENTS.oldCounters, CALLS_KEY, dayKey(t - 7 * 86_400_000));
    return keys.length;
  }

  return { raise: (o) => raiseContext(handle, o, now()), read, settle, pass, prune, usage: () => ({ calls: callsToday(), cap }) };
}

class ScannerUnavailable extends Error { constructor() { super("the secret scanner can't run"); } }
