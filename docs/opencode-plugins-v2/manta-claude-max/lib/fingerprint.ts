// The per-request fingerprint log (docs/specs/token-optimisation.md, Brief R3).
//
// A prompt-cache loss in the middle of a conversation has one of a few causes: the account changed, the model changed, the tool
// list changed, a system block changed, or the history itself was rewritten. The store of OpenCode records the loss but not the
// cause. This module appends ONE JSON line per Anthropic / OpenAI request to a bounded file, saying what each section of the
// request hashes to and which section is the first to differ from the previous request of the same session, so
// scripts/audit/tokens/runtime-report.mjs can count losses per cause.
//
// CONTENT-FREE: a line holds a time, the session id, the provider, the model, the seat id (or "live" / "none"), short hashes, counts,
// the cache ttl names and the cache RESULT of the response (token counts). It never holds message text, system text, tool text or a credential.
//
// What a line says beyond the section hashes (observation only, nothing here changes a request):
//   diff / at / tool   the first differing section; for `messages`, the index of the first message that differs (= how many messages
//                      came before it) and whether that message is a tool output (OpenCode pruning an old tool result reads `tool: true`).
//                      Every message is hashed as it was built (the snapshot keeps one hash per message, the line only the verdict).
//   out                the cache result: {s: HTTP status, cr: cache read, cw: cache write, in: uncached input tokens}. Written when the response
//                      ends or is cut (an aborted HTTP body, an OpenAI frame replaced by the next one, a failed response): counts the response
//                      did not carry are null, so `out` with null counts means "ended, said nothing about the cache". The line waits for the
//                      response, at most AWAIT_MS / MAX_AWAITING lines; a line whose end was never seen is written WITHOUT `out`: when it is
//                      that old, or when the process exits (the one `exit` handler of the process).
//                      A kill -9 / crash loses the lines still waiting (at most MAX_AWAITING).
//   eff, agent         the reasoning effort / variant and the agent id of the request.
//   proc, gen          the OpenCode process id and a counter of the fingerprinters the process has made (the plugin makes ONE, shared by
//                      every location boot, so `gen` stays 1 and a session's previous request survives a reload): a restart is the only
//                      reason a session's next line says `start` after earlier lines.
//   cmp                compaction requests of the session since its previous primary line.
//   par                other requests of the same session and kind still waiting for their response when this one was sent.
//   from, mv           when the seat changed: the seat the session left and why (the server's reason, or limit / auth after a 429 / 401).
//   sys                one hash per system block. For OpenAI that is the leading `developer` item of `input` (or `instructions`), which is
//                      then not counted in `msgs` / `at`.
//   inc                an OpenAI WebSocket frame that continues an earlier response (`previous_response_id`): it carries only the new
//                      messages, so `msgs` counts those and the history is not compared. It carries no system prompt either: its
//                      `sys` is [] and the next full frame is compared with the last full one. The hashes are of the request as
// OpenCode built it (`incoming`: that is where the blocks Manta adds are still separate system blocks; the claude plugin later moves
// them into the first user message), minus every cache_control (a breakpoint moving with the end of the history is not a change).
//
// TOO LARGE TO ANALYSE: a body over MAX_ANALYSED_CHARS (that size is page images) is not parsed or hashed a second time: `record` drops
// both body strings and the line says only who sent how much (sid, prov, model, seat, kind, agent, bytes, diff "too-large", out). The
// session's previous request is forgotten, so its next one says `start`.
//
// OFF THE REQUEST'S PATH: `record` only captures what it is handed (the two body strings are immutable, the time is read) and queues it;
// parsing, hashing and the file append run from `setImmediate`, after the hook has returned (hashing a 4 MB body cost ~64 ms inline on the
// one thread every session shares). The queue is FIFO and drained one request per turn, so the comparison with the session's previous
// request is made in the order the requests were issued. `flushSync` drains it at once (tests, shutdown).
//
// File: <state home>/.manta/request-fingerprints.jsonl (0600), rotated at ~20 MB to .jsonl.1 (ONE old file, replaced by the next
// rotation). Never throws: a failure is reported once per distinct message through `log` and the request goes on untouched.

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const FINGERPRINT_FILE = "request-fingerprints.jsonl";
export const FINGERPRINT_MAX_BYTES = 20 * 1024 * 1024;
/** A longer incoming body is not analysed: about a million tokens of text, so what is over it is images. */
export const MAX_ANALYSED_CHARS = 4_000_000;
const MAX_SESSIONS = 256;
const RESTAT_EVERY = 64; // another opencode instance may write the same file: re-read the size now and then

export type FingerprintProvider = "claude" | "codex";

/** A response that did not finish is written without a result after this long (the line waits for it, never longer). */
export const AWAIT_MS = 10 * 60_000;
/** More lines than this waiting for a response and the oldest is written without one. */
const MAX_AWAITING = 128;

/** What the response said about the cache. Token counts are null when the response did not carry them. */
export interface CacheResult {
  /** HTTP status; null for a WebSocket response. */
  status: number | null;
  read: number | null;
  write: number | null;
  /** Input tokens that were neither read from nor written to the cache. */
  input: number | null;
}

export interface FingerprintInput {
  sessionID: string;
  /** What OpenCode calls this request (the exchange passes `event.kind`). Requests of other kinds keep their own history. */
  kind?: string | null;
  provider: FingerprintProvider;
  model: string;
  /** The seat id the request was signed with, "live" for the single login, "none" when nobody could sign it. */
  seat: string;
  /** The body as OpenCode built it. */
  incoming: string | null;
  /** The body as it is sent (after the plugin's rewrites): the cache ttls and the billing header are read from it. */
  outgoing: string | null;
  /** The agent id OpenCode runs the request for. */
  agent?: string | null;
  /** The model variant OpenCode selected (used for the effort when the body names none). */
  variant?: string | null;
  /** Why the server moved the session to this seat, when it just did (exhausted / load / manual / limit / auth …). */
  moveReason?: string | null;
  /** The line waits for `result()` (the response's cache result) before it is written. Default: written at once. */
  awaitResult?: boolean;
}

interface Snapshot {
  model: string;
  seat: string;
  effort: string | null;
  tools: string;
  /** null = not known: a continuation sends no system prompt, and none was seen earlier. */
  system: string[] | null;
  billing: string | null;
  msgs: string[];
  /** msgs[i] is a tool output. */
  toolOut: boolean[];
  /** An OpenAI WebSocket frame that continues an earlier response: `msgs` holds only the new messages. */
  incremental: boolean;
}

/** `<state home>/.manta`, the state home honouring MANTA_STATE_HOME (the test seam; production resolves to $HOME). */
export function fingerprintDir(env: Record<string, string | undefined> = process.env): string {
  const o = env.MANTA_STATE_HOME;
  return join(typeof o === "string" && o.trim() !== "" ? o : homedir(), ".manta");
}

const hash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 10);
// a breakpoint is flat ({type, ttl}); strings are escaped in JSON text, so only a structural `"cache_control":{…}` matches
const CACHE_CONTROL = /"cache_control":\{[^{}]*\}/g;
const withoutCacheControl = (json: string): string => json.replace(/,"cache_control":\{[^{}]*\}/g, "").replace(/"cache_control":\{[^{}]*\},?/g, "");
const BILLING = /x-anthropic-billing-header: cc_version=([^;"]+)/;

const clip = (v: unknown, max: number): string | null =>
  typeof v === "string" && v ? v.replace(/[^A-Za-z0-9._:/-]/g, "_").slice(0, max) : null;

/** The reasoning effort a body asks for ("high", "think:8000" …), a short enumeration: never free text. */
function effortOf(parsed: any): string | null {
  const e = parsed?.output_config?.effort ?? parsed?.reasoning?.effort;
  if (typeof e === "string") return clip(e, 24);
  const t = parsed?.thinking;
  if (t && typeof t === "object" && typeof t.type === "string") return clip(typeof t.budget_tokens === "number" ? `${t.type}:${t.budget_tokens}` : t.type, 24);
  return null;
}

/** Is this message a tool output (an Anthropic tool_result block, an OpenAI function_call_output item, a `tool` role)? */
function isToolOutput(m: any): boolean {
  if (!m || typeof m !== "object") return false;
  if (m.role === "tool" || (typeof m.type === "string" && m.type.endsWith("_output"))) return true;
  return Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_result");
}

/**
 * The system prompt of an OpenAI body without `instructions`: the text of a leading `developer` item of `input` (what OpenCode 2.6.7
 * sends), as a string or a list of text parts. null: the first item is something else.
 */
function developerPrompt(item: any): string | null {
  if (item?.role !== "developer") return null;
  const c = item.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((p: any) => typeof p?.text === "string")) return c.map((p: any) => p.text).join("");
  return withoutCacheControl(JSON.stringify(c) ?? "");
}

/** The section hashes of one request body; an unparseable or missing body is an empty request. */
function analyse(incoming: string | null, outgoing: string | null): Pick<Snapshot, "tools" | "billing" | "msgs" | "toolOut" | "incremental" | "effort"> & { system: string[] } {
  let parsed: any = null;
  try {
    parsed = incoming ? JSON.parse(incoming) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = {};
  const incremental = typeof parsed.previous_response_id === "string" && parsed.previous_response_id !== "";
  let history: unknown[] = Array.isArray(parsed.messages) ? parsed.messages : Array.isArray(parsed.input) ? parsed.input : [];
  let blocks: unknown[] = Array.isArray(parsed.system)
    ? parsed.system
    : typeof parsed.system === "string" && parsed.system
      ? [parsed.system]
      : typeof parsed.instructions === "string" && parsed.instructions
        ? [parsed.instructions]
        : [];
  // in a continuation a developer item is just a new message: the system prompt was sent by an earlier frame
  const prompt = !blocks.length && !incremental && Array.isArray(parsed.input) ? developerPrompt(history[0]) : null;
  if (prompt !== null) {
    blocks = [prompt];
    history = history.slice(1); // it is the system prompt, not a message: `msgs` and `at` count what follows it
  }
  const system = blocks.map((b: any) => hash(typeof b === "string" ? b : typeof b?.text === "string" ? b.text : withoutCacheControl(JSON.stringify(b) ?? "")));
  const msgs = history.map((m) => hash(withoutCacheControl(JSON.stringify(m) ?? "")));
  const toolOut = history.map(isToolOutput);
  const tools = Array.isArray(parsed.tools) ? hash(withoutCacheControl(JSON.stringify(parsed.tools))) : "-";
  const billing = outgoing?.match(BILLING)?.[1];
  return { tools, system, billing: billing ? hash(billing) : null, msgs, toolOut, incremental, effort: effortOf(parsed) };
}

/** The cache ttl names the request asks for ("default" = a breakpoint without a ttl, i.e. Anthropic's 5 minutes). */
function ttlsOf(outgoing: string | null): string[] {
  if (!outgoing || !outgoing.includes('"cache_control"')) return [];
  const names = new Set<string>();
  for (const m of outgoing.match(CACHE_CONTROL) ?? []) names.add(m.match(/"ttl":"([^"]*)"/)?.[1] ?? "default");
  return [...names].sort();
}

/** The first section, in the order the provider's cache reads a request, whose hash differs from the previous request's. */
function firstDifference(prev: Snapshot | undefined, cur: Snapshot): { diff: string; at?: number; tool?: boolean } {
  if (!prev) return { diff: "start" };
  if (prev.model !== cur.model) return { diff: "model" };
  if (prev.seat !== cur.seat) return { diff: "seat" };
  if (prev.tools !== cur.tools) return { diff: "tools" };
  if (prev.system && cur.system) {
    for (let i = 0; i < Math.max(prev.system.length, cur.system.length); i++) if (prev.system[i] !== cur.system[i]) return { diff: `system[${i}]` };
  }
  if (prev.billing !== cur.billing) return { diff: "billing" };
  // a changed thinking budget / effort invalidates the cached messages (not tools or system), so it comes after them
  if (prev.effort !== cur.effort) return { diff: "effort" };
  // a frame that continues an earlier OpenAI response carries only the new messages: there is no history to compare
  if (prev.incremental || cur.incremental) return { diff: "none" };
  if (cur.msgs.length < prev.msgs.length) return { diff: "messages", at: cur.msgs.length, tool: prev.toolOut[cur.msgs.length] === true };
  for (let i = 0; i < prev.msgs.length; i++) {
    if (prev.msgs[i] !== cur.msgs[i]) return { diff: "messages", at: i, tool: prev.toolOut[i] === true || cur.toolOut[i] === true };
  }
  return { diff: "none" };
}

export interface FingerprinterOptions {
  /** The directory of the log file (default: `<state home>/.manta`). Read at each write, so a test can move it. */
  dir?: () => string;
  now?: () => number;
  maxBytes?: number;
  /** How many sessions' previous requests are remembered (least recently used are forgotten). */
  maxSessions?: number;
  log?: (tag: string, fields: Record<string, unknown>) => void;
  /** Runs the drain after the caller has returned (default: setImmediate). A test seam. */
  schedule?: (fn: () => void) => void;
  /** The OpenCode process id written on every line (default: process.pid). A test seam. */
  proc?: number;
}

/** More queued requests than this (each may hold its body strings) are worked off inline instead of growing the queue. */
const MAX_PENDING = 64;

/**
 * What is process-wide, kept ONCE per process on `globalThis[Symbol.for("manta.claude-max")]` and not in module variables. OpenCode loads
 * this plugin as a fresh module copy at every location boot (~870 a day), so a module variable is a new one per boot, and anything
 * registered process-wide from a copy (an `exit` listener, an entry in a set) keeps that copy and everything its setup closed over alive for
 * the life of the process. Here every copy finds the same state: one `exit` listener ever, one set of live fingerprinters.
 */
interface ProcessState {
  /** How many fingerprinters this process has made: a reload that makes another one forgets every session's previous request. */
  generations: number;
  /**
   * Every fingerprinter made by `createFingerprinter`. The held lines of one are written (without a result) when the process exits, and
   * when a new one is created. The plugin itself makes ONE (`processFingerprinter`), so this holds one entry in production.
   */
  instances: Set<{ flushSync(): void }>;
  exitHooked: boolean;
  /** The plugin's fingerprinter, made by the first setup and shared by every later one. */
  shared: ReturnType<typeof createFingerprinter> | null;
}
const STATE_KEY = Symbol.for("manta.claude-max");
function processState(): ProcessState {
  const g = globalThis as any;
  return (g[STATE_KEY] ??= { generations: 0, instances: new Set(), exitHooked: false, shared: null });
}

function flushAll(): void {
  for (const i of processState().instances) i.flushSync(); // never throws: processOne / purge report to the log instead
}

type Line = Record<string, unknown>;

export function createFingerprinter(opts: FingerprinterOptions = {}) {
  const dir = opts.dir ?? (() => fingerprintDir());
  const now = opts.now ?? Date.now;
  const maxBytes = opts.maxBytes ?? FINGERPRINT_MAX_BYTES;
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  const log = opts.log ?? (() => {});
  const schedule = opts.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const proc = opts.proc ?? process.pid;
  const state = processState();
  const gen = ++state.generations;
  flushAll(); // another fingerprinter in this process: what the previous one still holds is written now
  /** `bytes` is set for a body too large to analyse: such a job holds no body. */
  type Job = { r: FingerprintInput; t: number; id: string; bytes?: number };
  const pending: Job[] = [];
  let scheduled = false;
  const previous = new Map<string, Snapshot>();
  /** Lines built and waiting for their response's cache result, oldest first. */
  const awaiting = new Map<string, { line: Line; at: number }>();
  /** A result that arrived before its request was processed. */
  const early = new Map<string, CacheResult>();
  /** Compaction requests per session since its previous primary line. */
  const compactions = new Map<string, number>();
  let seq = 0;
  let size: number | null = null; // null = not read yet
  let writes = 0;
  let lastError = "";
  let madeDir = "";

  function append(line: string): void {
    const d = dir();
    const file = join(d, FINGERPRINT_FILE);
    if (madeDir !== d) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      madeDir = d;
      size = null;
    }
    if (size === null || ++writes % RESTAT_EVERY === 0) {
      try {
        size = statSync(file).size;
      } catch {
        size = 0; // no file yet
      }
    }
    if (size >= maxBytes) {
      renameSync(file, `${file}.1`); // replaces the previous old file: one old file is kept
      size = 0;
    }
    appendFileSync(file, line, { mode: 0o600 });
    size += Buffer.byteLength(line);
  }

  const writeLine = (line: Line): void => append(`${JSON.stringify(line)}\n`);

  const outOf = (res: CacheResult) => ({ s: res.status, cr: res.read, cw: res.write, in: res.input });

  /** Write the lines whose response never reported (aborted, hung) once they are old, and the oldest when too many wait. Never throws. */
  function purge(force = false): void {
    const t = now();
    for (const [id, w] of awaiting) {
      if (!force && awaiting.size <= MAX_AWAITING && t - w.at < AWAIT_MS) break; // oldest first: the rest are younger
      awaiting.delete(id);
      try {
        writeLine(w.line);
      } catch (e) {
        report(e);
      }
    }
  }

  function report(e: unknown): void {
    const msg = String((e as any)?.message ?? e);
    if (msg === lastError) return;
    lastError = msg;
    try {
      log("fingerprint_error", { msg });
    } catch {
      /* logging must never throw */
    }
  }

  const keyOf = (r: FingerprintInput): string => `${r.sessionID}\u0000${r.kind ?? ""}`;

  /** The compaction requests to put on this request's line (a primary one), counting this one if it is a compaction. */
  function compactionsBefore(r: FingerprintInput): number {
    let cmp = 0;
    if (r.kind === "compaction") compactions.set(r.sessionID, (compactions.get(r.sessionID) ?? 0) + 1);
    else if (r.kind === "primary") {
      cmp = compactions.get(r.sessionID) ?? 0;
      compactions.delete(r.sessionID);
    }
    if (compactions.size > maxSessions) compactions.delete(compactions.keys().next().value as string);
    return cmp;
  }

  const providerName = (r: FingerprintInput): string => (r.provider === "claude" ? "anthropic" : "openai");

  /** Compare one captured request with the session's previous one and return its line. */
  function comparedLine(r: FingerprintInput, t: number): Line {
    const a = analyse(r.incoming, r.outgoing);
    // a continuation without a system prompt did not send one: that is not an empty one
    const cur: Snapshot = { model: r.model, seat: r.seat, ...a, system: a.incremental && !a.system.length ? null : a.system };
    const key = keyOf(r);
    const prev = previous.get(key);
    previous.delete(key);
    // the last known system prompt is carried over a continuation, so the next full frame is compared with the last full one
    previous.set(key, { ...cur, system: cur.system ?? prev?.system ?? null });
    if (previous.size > maxSessions) previous.delete(previous.keys().next().value as string);
    const { diff, at, tool } = firstDifference(prev, cur);
    // requests of this session and kind still waiting for their response (before this one joins them): they share its cache prefix
    let par = 0;
    for (const w of awaiting.values()) if (w.line.sid === r.sessionID && w.line.kind === (r.kind ?? null)) par++;
    const cmp = compactionsBefore(r);
    const agent = clip(r.agent, 40);
    const eff = a.effort ?? clip(r.variant, 24);
    const mv = prev && prev.seat !== cur.seat ? clip(r.moveReason, 24) : null;
    return {
      t,
      sid: r.sessionID,
      prov: providerName(r),
      model: r.model,
      seat: r.seat,
      kind: r.kind ?? null,
      tools: a.tools,
      sys: a.system,
      billing: a.billing,
      msgs: a.msgs.length,
      ttl: ttlsOf(r.outgoing),
      diff,
      ...(at === undefined ? {} : { at }),
      ...(tool === undefined ? {} : { tool }),
      ...(eff ? { eff } : {}),
      ...(agent ? { agent } : {}),
      proc,
      gen,
      ...(cmp > 0 ? { cmp } : {}),
      ...(par > 0 ? { par } : {}),
      ...(prev && prev.seat !== cur.seat ? { from: prev.seat, ...(mv ? { mv } : {}) } : {}),
      ...(a.incremental ? { inc: 1 } : {}),
    };
  }

  /** The line of a body too large to analyse. There is nothing to compare the session's next request with, so that says `start`. */
  function tooLargeLine(r: FingerprintInput, t: number, bytes: number): Line {
    previous.delete(keyOf(r));
    compactionsBefore(r); // still counted: a later line must not inherit compactions from before this request
    const agent = clip(r.agent, 40);
    return { t, sid: r.sessionID, prov: providerName(r), model: r.model, seat: r.seat, kind: r.kind ?? null, ...(agent ? { agent } : {}), bytes, diff: "too-large", proc, gen };
  }

  /** Build one captured request's line and append it (or hold it for its result). Never throws. */
  function processOne({ r, t, id, bytes }: Job): void {
    try {
      const line = bytes === undefined ? comparedLine(r, t) : tooLargeLine(r, t, bytes);
      const res = early.get(id);
      early.delete(id);
      if (res) {
        writeLine({ ...line, out: outOf(res) });
      } else if (r.awaitResult) {
        awaiting.set(id, { line, at: now() });
        purge();
      } else {
        writeLine(line);
      }
    } catch (e) {
      report(e);
    }
  }

  function drainOne(): void {
    scheduled = false;
    const job = pending.shift();
    if (job) processOne(job);
    if (pending.length && !scheduled) {
      scheduled = true;
      schedule(drainOne);
    }
  }

  /**
   * Queue one line for this request: nothing is parsed, hashed or written until the caller has returned. Returns the id to hand to
   * `result()` (null when nothing could be queued). Never throws.
   */
  function record(r: FingerprintInput): string | null {
    try {
      const id = `${proc}.${gen}.${seq++}`;
      const chars = r.incoming?.length ?? 0;
      pending.push(
        chars > MAX_ANALYSED_CHARS
          ? { r: { ...r, incoming: null, outgoing: null }, t: now(), id, bytes: Buffer.byteLength(r.incoming!) }
          : { r, t: now(), id },
      );
      while (pending.length > MAX_PENDING) processOne(pending.shift()!);
      if (!scheduled) {
        scheduled = true;
        schedule(drainOne);
      }
      return id;
    } catch (e) {
      report(e);
      return null;
    }
  }

  /** The response of request `id` ended: its cache result goes on the line, which is written now. Never throws. */
  function result(id: string | null, res: CacheResult): void {
    if (!id) return;
    try {
      const w = awaiting.get(id);
      if (w) {
        awaiting.delete(id);
        writeLine({ ...w.line, out: outOf(res) });
      } else if (pending.some((p) => p.id === id)) {
        early.set(id, res); // the request has not been processed yet: its line takes the result when it is
        if (early.size > MAX_AWAITING) early.delete(early.keys().next().value as string);
      }
      purge();
    } catch (e) {
      report(e);
    }
  }

  /** Work off everything queued now, in order, and write the lines still waiting for a response (without a result). */
  function flushSync(): void {
    while (pending.length) processOne(pending.shift()!);
    purge(true);
  }

  const self = { record, result, flushSync };
  state.instances.add(self);
  if (!state.exitHooked) {
    state.exitHooked = true;
    process.on("exit", flushAll); // once per process, whichever module copy gets here first; synchronous writes only
  }
  return self;
}

/**
 * The plugin's fingerprinter: the first setup of the process makes it, every later setup (a fresh module copy per location boot) gets the
 * same one. `opts` only matter to the first call and must not close over a setup's context: the recorder lives as long as the process.
 */
export function processFingerprinter(opts: FingerprinterOptions = {}): ReturnType<typeof createFingerprinter> {
  const state = processState();
  return (state.shared ??= createFingerprinter(opts));
}
