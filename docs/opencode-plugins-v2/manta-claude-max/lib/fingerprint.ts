// The per-request fingerprint log (docs/specs/token-optimisation.md, Brief R3).
//
// A prompt-cache loss in the middle of a conversation has one of a few causes: the account changed, the model changed, the tool
// list changed, a system block changed, or the history itself was rewritten. The store of OpenCode records the loss but not the
// cause. This module appends ONE JSON line per Anthropic / OpenAI request to a bounded file, saying what each section of the
// request hashes to and which section is the first to differ from the previous request of the same session, so
// scripts/audit/tokens/runtime-report.mjs can count losses per cause.
//
// CONTENT-FREE: a line holds a time, the session id, the provider, the model, the seat id (or "live" / "none"), short hashes, counts
// and the cache ttl names. It never holds message text, system text, tool text or a credential. The hashes are of the request as
// OpenCode built it (`incoming`: that is where the blocks Manta adds are still separate system blocks; the claude plugin later moves
// them into the first user message), minus every cache_control (a breakpoint moving with the end of the history is not a change).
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
const MAX_SESSIONS = 256;
const RESTAT_EVERY = 64; // another opencode instance may write the same file: re-read the size now and then

export type FingerprintProvider = "claude" | "codex";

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
}

interface Snapshot {
  model: string;
  seat: string;
  tools: string;
  system: string[];
  billing: string | null;
  msgs: string[];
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

/** The section hashes of one request body; an unparseable or missing body is an empty request. */
function analyse(incoming: string | null, outgoing: string | null): Pick<Snapshot, "tools" | "system" | "billing" | "msgs"> {
  let parsed: any = null;
  try {
    parsed = incoming ? JSON.parse(incoming) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = {};
  const blocks: unknown[] = Array.isArray(parsed.system)
    ? parsed.system
    : typeof parsed.system === "string" && parsed.system
      ? [parsed.system]
      : typeof parsed.instructions === "string" && parsed.instructions
        ? [parsed.instructions] // the ChatGPT Codex endpoint's system prompt
        : [];
  const system = blocks.map((b: any) => hash(typeof b === "string" ? b : typeof b?.text === "string" ? b.text : withoutCacheControl(JSON.stringify(b) ?? "")));
  const history: unknown[] = Array.isArray(parsed.messages) ? parsed.messages : Array.isArray(parsed.input) ? parsed.input : [];
  const msgs = history.map((m) => hash(withoutCacheControl(JSON.stringify(m) ?? "")));
  const tools = Array.isArray(parsed.tools) ? hash(withoutCacheControl(JSON.stringify(parsed.tools))) : "-";
  const billing = outgoing?.match(BILLING)?.[1];
  return { tools, system, billing: billing ? hash(billing) : null, msgs };
}

/** The cache ttl names the request asks for ("default" = a breakpoint without a ttl, i.e. Anthropic's 5 minutes). */
function ttlsOf(outgoing: string | null): string[] {
  if (!outgoing || !outgoing.includes('"cache_control"')) return [];
  const names = new Set<string>();
  for (const m of outgoing.match(CACHE_CONTROL) ?? []) names.add(m.match(/"ttl":"([^"]*)"/)?.[1] ?? "default");
  return [...names].sort();
}

/** The first section, in the order the provider's cache reads a request, whose hash differs from the previous request's. */
function firstDifference(prev: Snapshot | undefined, cur: Snapshot): { diff: string; at?: number } {
  if (!prev) return { diff: "start" };
  if (prev.model !== cur.model) return { diff: "model" };
  if (prev.seat !== cur.seat) return { diff: "seat" };
  if (prev.tools !== cur.tools) return { diff: "tools" };
  for (let i = 0; i < Math.max(prev.system.length, cur.system.length); i++) if (prev.system[i] !== cur.system[i]) return { diff: `system[${i}]` };
  if (prev.billing !== cur.billing) return { diff: "billing" };
  if (cur.msgs.length < prev.msgs.length) return { diff: "messages", at: cur.msgs.length };
  for (let i = 0; i < prev.msgs.length; i++) if (prev.msgs[i] !== cur.msgs[i]) return { diff: "messages", at: i };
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
}

/** More queued requests than this (each holds its body strings) are worked off inline instead of growing the queue. */
const MAX_PENDING = 64;

export function createFingerprinter(opts: FingerprinterOptions = {}) {
  const dir = opts.dir ?? (() => fingerprintDir());
  const now = opts.now ?? Date.now;
  const maxBytes = opts.maxBytes ?? FINGERPRINT_MAX_BYTES;
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  const log = opts.log ?? (() => {});
  const schedule = opts.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const pending: { r: FingerprintInput; t: number }[] = [];
  let scheduled = false;
  const previous = new Map<string, Snapshot>();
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

  /** Compare one captured request with the session's previous one and append its line. Never throws. */
  function processOne(r: FingerprintInput, t: number): void {
    try {
      const a = analyse(r.incoming, r.outgoing);
      const cur: Snapshot = { model: r.model, seat: r.seat, ...a };
      const key = `${r.sessionID}\u0000${r.kind ?? ""}`;
      const prev = previous.get(key);
      previous.delete(key);
      previous.set(key, cur);
      if (previous.size > maxSessions) previous.delete(previous.keys().next().value as string);
      const { diff, at } = firstDifference(prev, cur);
      const line = {
        t,
        sid: r.sessionID,
        prov: r.provider === "claude" ? "anthropic" : "openai",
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
      };
      append(`${JSON.stringify(line)}\n`);
    } catch (e) {
      const msg = String((e as any)?.message ?? e);
      if (msg === lastError) return;
      lastError = msg;
      try {
        log("fingerprint_error", { msg });
      } catch {
        /* logging must never throw */
      }
    }
  }

  function drainOne(): void {
    scheduled = false;
    const job = pending.shift();
    if (job) processOne(job.r, job.t);
    if (pending.length && !scheduled) {
      scheduled = true;
      schedule(drainOne);
    }
  }

  /** Queue one line for this request: nothing is parsed, hashed or written until the caller has returned. Never throws. */
  function record(r: FingerprintInput): void {
    try {
      pending.push({ r, t: now() });
      while (pending.length > MAX_PENDING) {
        const old = pending.shift()!;
        processOne(old.r, old.t);
      }
      if (!scheduled) {
        scheduled = true;
        schedule(drainOne);
      }
    } catch (e) {
      try {
        log("fingerprint_error", { msg: String((e as any)?.message ?? e) });
      } catch {
        /* logging must never throw */
      }
    }
  }

  /** Work off everything queued now, in order. */
  function flushSync(): void {
    while (pending.length) {
      const job = pending.shift()!;
      processOne(job.r, job.t);
    }
  }

  return { record, flushSync };
}
