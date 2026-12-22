// Which Anthropic prompt-cache lifetime a session's requests ask for (spec docs/specs/token-optimisation.md, Brief R1).
//
//   The user chose a TTL in Settings (stored `cacheTtl` "5m" | "1h") .. that lifetime on every breakpoint of every
//                                                                        session, whatever the model
//   The user never chose, the session is a CONVERSATION ................. "1h" on every breakpoint
//       (no parent session, not marked `metadata.manta.internal`)
//   The user never chose, anything else (jobs, subagents, routine runs, one-shots) ... "5m" (OpenCode's own default) UNTIL the
//       session has paused: once two of its request starts were more than 5 minutes apart it is "1h" from then on (below)
//   Anything unknown (the setting or the session record can't be read) .. as OpenCode built it
//
// The lifetime is applied HERE, to the request, not by a per-model option in OpenCode's config: that option is written once
// per model OpenCode listed when Settings was saved, so a model added later (the 5.5 models were) silently kept 5 minutes.
// This policy never looks at the model, so every Anthropic model, present or future, gets the lifetime the box decided.
//
// Why: a conversation pauses 5-60 minutes and then rewrites its whole history on a cold cache; background work makes
// requests seconds apart, so the 1-hour write (2x) only costs it.
//
// Background work that pauses (a long build or test run it waits for) comes back to a cold 5-minute cache and rewrites its whole
// prefix; measured at 45 % of all cache writes. The request that comes after the first such pause rewrites anyway, so it is written
// for an hour (spec docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md): the later pauses of that session then read.
//
// The server keeps the same rule to predict when a cache goes cold (src/shared/cacheTtlPolicy.mjs): keep the two in step.
// This file is copied to the box on its own, so it cannot import from there.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The lifetimes this policy imposes: "5m" is Anthropic's default (a breakpoint with no ttl), "1h" the extended one. */
export type CacheTtl = "5m" | "1h";

/** What the user's Settings say: a choice, nothing chosen, or "could not read it". */
export type StoredCacheTtl = "5m" | "1h" | "never-chosen" | "unreadable";

/** Relative to the state home: the box config (the same file manta-server owns; written atomically). */
export const CONFIG_FILE = join(".manta", "config.json");

/** Agents OpenCode runs its own housekeeping sessions on (mirrors INTERNAL_AGENTS in src/server/internalSessionMarker.mjs). */
const INTERNAL_AGENTS = new Set(["title", "compaction", "summary"]);

const MAX_SESSION_CACHE = 500;

/** A gap between two request STARTS of one session longer than this means its 5-minute cache has expired (Anthropic counts from the start). */
export const PAUSE_SWITCH_MS = 5 * 60_000;

/** How many (session, kind) pairs the request history remembers; the least recently used are forgotten. */
const MAX_REQUEST_HISTORY = 2000;

/** When each (session, kind) last sent an Anthropic request, and whether it has paused. */
export interface RequestHistory {
  /**
   * Records a request of `sessionID` / `kind` that starts at `at` (epoch ms) and returns whether that pair has had a gap of more
   * than PAUSE_SWITCH_MS between two request starts, this one included. Once true it stays true while the pair is remembered.
   */
  note(sessionID: string, kind: string, at: number): boolean;
  size(): number;
}

export function createRequestHistory(max: number = MAX_REQUEST_HISTORY): RequestHistory {
  const entries = new Map<string, { at: number; switched: boolean }>();
  return {
    note(sessionID, kind, at) {
      const key = `${sessionID}\u0000${kind}`;
      const prev = entries.get(key);
      const switched = !!prev && (prev.switched || at - prev.at > PAUSE_SWITCH_MS);
      entries.delete(key); // re-inserted last: Map order is least- to most-recently used
      entries.set(key, { at, switched });
      if (entries.size > max) entries.delete(entries.keys().next().value as string);
      return switched;
    },
    size: () => entries.size,
  };
}

/**
 * The history of THIS PROCESS, on `globalThis` on purpose: OpenCode loads this plugin as a fresh module copy at every folder boot (a config
 * edit, or a folder unloaded and used again), and a session that has paused must not go back to 5 minutes because of it. Only a real process
 * restart forgets it.
 */
const processHistory: RequestHistory = ((globalThis as any)[Symbol.for("manta.claude-max.request-history")] ??= createRequestHistory());

// path -> last read, keyed on mtime so a request costs one stat, not a read + parse.
const fileCache = new Map<string, { mtimeMs: number; value: StoredCacheTtl }>();

/**
 * The user's stored cache TTL choice. Never throws. A missing file is a box that never saved anything: "never-chosen".
 * A file that exists but can't be read or parsed is "unreadable" (the caller then changes nothing).
 */
export function storedCacheTtl(env: Record<string, string | undefined> = process.env): StoredCacheTtl {
  const home = env.MANTA_STATE_HOME?.trim() || env.HOME?.trim();
  if (!home) return "unreadable";
  const path = join(home, CONFIG_FILE);
  try {
    const { mtimeMs } = statSync(path);
    const hit = fileCache.get(path);
    if (hit && hit.mtimeMs === mtimeMs) return hit.value;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config is not an object");
    const v = parsed.cacheTtl;
    const value: StoredCacheTtl = v === "5m" || v === "1h" ? v : "never-chosen";
    fileCache.set(path, { mtimeMs, value });
    return value;
  } catch (e) {
    fileCache.delete(path);
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "never-chosen" : "unreadable";
  }
}

/** What the plugin needs to know about a session. */
export interface SessionFacts {
  /** No parent session. */
  root: boolean;
  /** Manta's own session (`metadata.manta.internal`, e.g. a routine run or a one-shot) or a housekeeping agent. */
  internal: boolean;
}

/**
 * Wraps `get` (the plugin context's `session.get`) so each session record is read once; the answer is fixed for the
 * session's life. Fails open: a failed read is `null` and is NOT cached, so the next request asks again.
 */
export function createSessionFactsLookup(get: (sessionID: string) => Promise<unknown>): (sessionID: string) => Promise<SessionFacts | null> {
  const cache = new Map<string, SessionFacts>();
  return async (sessionID) => {
    const hit = cache.get(sessionID);
    if (hit) return hit;
    try {
      const r: any = await get(sessionID);
      const info = r?.data ?? r;
      if (!info || typeof info !== "object") return null;
      const parent = info.parentID ?? info.parentId;
      const facts: SessionFacts = {
        root: !(typeof parent === "string" && parent.length > 0),
        internal: info.metadata?.manta?.internal === true || (typeof info.agent === "string" && INTERNAL_AGENTS.has(info.agent)),
      };
      cache.set(sessionID, facts);
      if (cache.size > MAX_SESSION_CACHE) cache.delete(cache.keys().next().value as string);
      return facts;
    } catch {
      return null;
    }
  };
}

/**
 * The lifetime to impose on `sessionID`'s Anthropic requests, or null = leave the request as OpenCode built it.
 * A stored choice applies to every session without asking what it is. Never throws.
 */
export function createCacheTtlPolicy(deps: {
  facts: (sessionID: string) => Promise<SessionFacts | null>;
  stored?: () => StoredCacheTtl;
  now?: () => number;
  history?: RequestHistory;
}): (sessionID: string, kind?: string | null) => Promise<CacheTtl | null> {
  const stored = deps.stored ?? (() => storedCacheTtl());
  const now = deps.now ?? Date.now;
  const history = deps.history ?? processHistory;
  return async (sessionID, kind) => {
    // Stamped first, for every request, whatever is decided below: the next request's gap is measured from this start.
    let paused = false;
    try {
      paused = history.note(sessionID, kind ?? "", now());
    } catch {
      /* no clock: this request is simply not counted as a pause */
    }
    try {
      const choice = stored();
      if (choice === "5m" || choice === "1h") return choice; // a choice: every session, every model
      if (choice !== "never-chosen") return null; // an unreadable setting: change nothing
      const facts = await deps.facts(sessionID);
      if (!facts) return null;
      if (facts.root && !facts.internal) return "1h"; // a conversation
      return paused ? "1h" : "5m"; // background work: 5 minutes until its first pause
    } catch {
      return null;
    }
  };
}
