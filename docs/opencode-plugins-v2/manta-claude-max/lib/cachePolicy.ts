// Which Anthropic prompt-cache lifetime a session's requests ask for (spec docs/specs/token-optimisation.md, Brief R1).
//
//   The user chose a TTL in Settings (stored `cacheTtl` "5m" | "1h") .. that lifetime on every breakpoint of every
//                                                                        session, whatever the model
//   The user never chose, the session is a CONVERSATION ................. "1h" on every breakpoint
//       (no parent session, not marked `metadata.manta.internal`)
//   The user never chose, anything else (jobs, subagents, routine runs, one-shots) ... "5m" (OpenCode's own default)
//   Anything unknown (the setting or the session record can't be read) .. as OpenCode built it
//
// The lifetime is applied HERE, to the request, not by a per-model option in OpenCode's config: that option is written once
// per model OpenCode listed when Settings was saved, so a model added later (the 5.5 models were) silently kept 5 minutes.
// This policy never looks at the model, so every Anthropic model, present or future, gets the lifetime the box decided.
//
// Why: a conversation pauses 5-60 minutes and then rewrites its whole history on a cold cache; background work makes
// requests seconds apart, so the 1-hour write (2x) only costs it.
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
}): (sessionID: string) => Promise<CacheTtl | null> {
  const stored = deps.stored ?? (() => storedCacheTtl());
  return async (sessionID) => {
    try {
      const choice = stored();
      if (choice === "5m" || choice === "1h") return choice; // a choice: every session, every model
      if (choice !== "never-chosen") return null; // an unreadable setting: change nothing
      const facts = await deps.facts(sessionID);
      if (!facts) return null;
      return facts.root && !facts.internal ? "1h" : "5m";
    } catch {
      return null;
    }
  };
}
