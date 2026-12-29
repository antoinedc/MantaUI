// Seat resolution against manta-server: `GET /api/accounts/resolve`, a 30 s
// cache per session (500 entries) and single-flight lookups. Each answer names its
// conversation, so dropping one drops them all. A server that names none (older)
// is cached per conversation as before: a sub-agent shares its parent's entry.
//
// A conversation we have never seen is ONE request with the full budget
// (RESOLVE_BUDGET_MS, 10 s) — never abort-and-retry, which only queues more work
// on the server. A conversation with a cached answer refreshes it under the short
// RESOLVE_TIMEOUT_MS and keeps the last answer when that fails. `seatFor` says WHY
// it has no answer (`unreachable` | `timeout` | `warming`) so the exchange can
// choose the right error instead of guessing. `POST /api/accounts/refresh` (30 s)
// and `/limit` (10 s) are single-purpose round trips; refresh is also
// single-flight per seat.

import { readFileSync, existsSync as movedExists } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, dirname } from "node:path";
import type { Provider } from "./creds.ts";

/** The home, or once the lock is installed the folder the secret files moved to: never through the link left in the home. */
function movedHome(home: string): string {
  const hidden = join(dirname(home), `.manta-${userInfo().username}`);
  return movedExists(join(hidden, "bin", "manta-lock")) ? hidden : home;
}

export const DEFAULT_SERVER = "http://127.0.0.1:8787";
export const RESOLVE_CACHE_MS = 30_000;
/** A cached conversation's refresh: short, because the last answer is the fallback. */
export const RESOLVE_TIMEOUT_MS = 1_500;
/** A conversation with no cached answer: ONE request, no retry. */
export const RESOLVE_BUDGET_MS = 10_000;
/** The one more lookup made for an unsigned request, once its response is back. */
export const LATE_RESOLVE_BUDGET_MS = 3_000;
export const REFRESH_TIMEOUT_MS = 30_000;
export const LIMIT_TIMEOUT_MS = 10_000;
export const MAX_CACHE_ENTRIES = 500;

/** The conversation a request belongs to, plus its model when known. */
export interface RequestIds {
  sessionID: string;
  parentSessionID: string | null;
  model?: string | null;
}

/** manta-server's answer: which seat, and where its credential file is. */
export interface Resolved {
  seatId: string | null;
  live: boolean;
  credentialFile?: string;
  moved?: boolean;
  /** Why the server moved the conversation to this seat, on the answer that moved it (exhausted / load / manual …). Also how a lookup says it moved. */
  moveReason?: string;
  /** Why there is no seat (only sent with `seatId: null`; older servers omit it). */
  reason?: NoSeatReason;
  /** The conversation this session belongs to (older servers omit it). */
  conversation?: string;
  /** The conversation has its own account: no other login may sign its requests. */
  held?: true;
}

export type NoSeatReason = "no-seats" | "no-usable-seat";
export type LimitReason = "limit" | "auth";
export type SeatLookupFailure = "unreachable" | "timeout" | "warming";
export type SeatLookup = { ok: true; result: Resolved } | { ok: false; why: SeatLookupFailure };

/** The key an older server's answers are cached under: a sub-agent shares its parent's seat. */
export const rootKey = (provider: Provider, ids: { sessionID: string; parentSessionID: string | null }): string =>
  `${provider}|${ids.parentSessionID ?? ids.sessionID}`;

/** Validate a resolve/refresh/limit answer. Anything unusable degrades to "live". */
export function parseResolved(json: any): Resolved | null {
  if (!json || typeof json !== "object") return null;
  const seatId = typeof json.seatId === "string" ? json.seatId : null;
  const moved = typeof json.moved === "boolean" ? json.moved : undefined;
  const reason = json.reason === "no-seats" || json.reason === "no-usable-seat" ? (json.reason as NoSeatReason) : undefined;
  const moveReason = typeof json.moveReason === "string" && /^[a-z-]{1,24}$/.test(json.moveReason) ? json.moveReason : undefined;
  const conversation = typeof json.conversation === "string" && json.conversation.length > 0 && json.conversation.length <= 200 ? json.conversation : undefined;
  const extra = {
    ...(moved === undefined ? {} : { moved }),
    ...(reason === undefined ? {} : { reason }),
    ...(moveReason === undefined ? {} : { moveReason }),
    ...(conversation === undefined ? {} : { conversation }),
    ...(json.held === true ? { held: true as const } : {}),
  };
  if (json.live === false && typeof json.credentialFile === "string" && json.credentialFile) {
    return { seatId, live: false, credentialFile: json.credentialFile, ...extra };
  }
  return { seatId, live: true, ...extra };
}

/** Only a loopback http(s) URL is ever accepted from the environment. */
export function loopbackBase(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function serverBase(env: Record<string, string | undefined> = process.env): string {
  return loopbackBase(env.MANTA_ACCOUNTS_SERVER) ?? loopbackBase(env.MANTA_SERVER_URL) ?? DEFAULT_SERVER;
}

/** Same lookup as the shared manta-auth helper (a plugin cannot import the tools dir). */
export function boxToken(env: Record<string, string | undefined> = process.env): string | null {
  if (env.MANTA_BOX_TOKEN) return env.MANTA_BOX_TOKEN;
  try {
    const tok = JSON.parse(readFileSync(join(movedHome(homedir()), ".manta", "auth.json"), "utf-8"))?.box_token;
    return typeof tok === "string" && /^[0-9a-f]{32}$/.test(tok) ? tok : null;
  } catch {
    return null;
  }
}

export interface SeatResolverDeps {
  fetch: typeof fetch;
  base: () => string;
  token?: () => string | null;
  now?: () => number;
}

export interface SeatResolver {
  /**
   * Which seat serves this conversation (cached 30 s). `budgetMs` overrides the
   * default timeout (10 s uncached, 1.5 s refreshing a cached answer).
   */
  seatFor(provider: Provider, ids: RequestIds, opts?: { budgetMs?: number }): Promise<SeatLookup>;
  /** Refresh a seat server-side (single-flight). null = refused/unreachable. */
  refresh(provider: Provider, seatId: string): Promise<Resolved | null>;
  /**
   * The seat hit a usage limit (default) or rejected its credentials (`"auth"`):
   * re-place the conversation and answer where it goes now.
   */
  limit(provider: Provider, ids: RequestIds, reason?: LimitReason): Promise<Resolved | null>;
  /** Drop the cached placement of the whole conversation (the next seatFor of each of its sessions asks again). */
  forget(provider: Provider, ids: RequestIds, conversation?: string): void;
  /** Remember a placement we learned from a /limit answer. */
  remember(provider: Provider, ids: RequestIds, result: Resolved): void;
}

type Raw = { ok: true; json: unknown } | { ok: false; why: SeatLookupFailure };

export function createSeatResolver(deps: SeatResolverDeps): SeatResolver {
  const now = deps.now ?? (() => Date.now());
  const token = deps.token ?? (() => boxToken());
  const bySession = new Map<string, { result: Resolved; at: number }>();
  /** Does the server name conversations? null until its first answer. */
  let named: boolean | null = null;
  /** Counts forgets: a lookup that was in flight across one is not cached. */
  let forgotten = 0;
  const sessionKey = (provider: Provider, ids: RequestIds) => `${provider}|${ids.sessionID}`;
  const lookupKey = (provider: Provider, ids: RequestIds) => (named === false ? rootKey(provider, ids) : sessionKey(provider, ids));
  const resolving = new Map<string, Promise<SeatLookup>>();
  const refreshing = new Map<string, Promise<Resolved | null>>();

  const put = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_CACHE_ENTRIES) map.delete(map.keys().next().value as string);
  };

  async function request(
    pathAndQuery: string,
    opts: { method: "GET" | "POST"; body?: unknown; timeoutMs: number },
  ): Promise<Raw> {
    const headers: Record<string, string> = {};
    const tok = token();
    if (tok) headers["authorization"] = `Bearer ${tok}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, opts.timeoutMs);
    try {
      const res = await deps.fetch(`${deps.base()}${pathAndQuery}`, {
        method: opts.method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: ctl.signal,
      });
      if (!res.ok) {
        if (res.status === 503) {
          // the server is up but its seat table has not finished its first build
          const j: any = await res.json().catch(() => null);
          if (j?.error === "warming") return { ok: false, why: "warming" };
        }
        return { ok: false, why: "unreachable" };
      }
      return { ok: true, json: await res.json() };
    } catch {
      return { ok: false, why: timedOut ? "timeout" : "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function call(
    pathAndQuery: string,
    opts: { method: "GET" | "POST"; body?: unknown; timeoutMs: number },
  ): Promise<Resolved | null> {
    const raw = await request(pathAndQuery, opts);
    return raw.ok ? parseResolved(raw.json) : null;
  }

  return {
    async seatFor(provider, ids, opts = {}) {
      const key = lookupKey(provider, ids);
      const cached = bySession.get(key);
      if (cached && now() - cached.at < RESOLVE_CACHE_MS) return { ok: true, result: cached.result };
      let run = resolving.get(key);
      if (!run) {
        const q = new URLSearchParams({ provider, sessionID: ids.sessionID });
        if (ids.parentSessionID) q.set("parentSessionID", ids.parentSessionID);
        if (ids.model) q.set("model", ids.model);
        // this plugin keeps a conversation that has its own account on it (the box offers that only to a plugin that says so)
        q.set("own", "1");
        const timeoutMs = opts.budgetMs ?? (cached ? RESOLVE_TIMEOUT_MS : RESOLVE_BUDGET_MS);
        run = request(`/api/accounts/resolve?${q}`, { method: "GET", timeoutMs })
          .then((raw): SeatLookup => {
            if (!raw.ok) return raw;
            const result = parseResolved(raw.json);
            return result ? { ok: true, result } : { ok: false, why: "unreachable" };
          })
          .catch((): SeatLookup => ({ ok: false, why: "unreachable" }))
          .finally(() => resolving.delete(key));
        resolving.set(key, run);
      }
      const since = forgotten;
      const out = await run;
      if (out.ok) {
        named = out.result.conversation !== undefined;
        // the conversation moved: what is cached for its other sessions is the old account
        if ((out.result.moved || out.result.moveReason) && out.result.conversation !== undefined) {
          for (const [k, v] of bySession) if (k.startsWith(`${provider}|`) && v.result.conversation === out.result.conversation) bySession.delete(k);
        }
        // "No usable seat" is a state to re-ask about on the next request, not to cache.
        if (out.result.reason === "no-usable-seat") bySession.delete(lookupKey(provider, ids));
        else if (since === forgotten) put(bySession, lookupKey(provider, ids), { result: out.result, at: now() });
        return out;
      }
      // FAIL-SAFE: the last answer for this conversation, however old.
      if (cached) return { ok: true, result: cached.result };
      return out;
    },

    refresh(provider, seatId) {
      const key = `${provider}|${seatId}`;
      let run = refreshing.get(key);
      if (!run) {
        run = call("/api/accounts/refresh", {
          method: "POST",
          body: { provider, seatId },
          timeoutMs: REFRESH_TIMEOUT_MS,
        })
          .catch(() => null)
          .finally(() => refreshing.delete(key));
        refreshing.set(key, run);
      }
      return run;
    },

    async limit(provider, ids, reason = "limit") {
      const body: Record<string, string> = { provider, sessionID: ids.sessionID };
      if (ids.parentSessionID) body.parentSessionID = ids.parentSessionID;
      if (ids.model) body.model = ids.model;
      body.reason = reason;
      return call("/api/accounts/limit", { method: "POST", body, timeoutMs: LIMIT_TIMEOUT_MS }).catch(() => null);
    },

    forget(provider, ids, conversation) {
      forgotten++;
      const key = lookupKey(provider, ids);
      const of = conversation ?? bySession.get(key)?.result.conversation;
      bySession.delete(key);
      if (of === undefined) return;
      for (const [k, v] of bySession) if (k.startsWith(`${provider}|`) && v.result.conversation === of) bySession.delete(k);
    },

    remember(provider, ids, result) {
      named = result.conversation !== undefined;
      put(bySession, lookupKey(provider, ids), { result, at: now() });
    },
  };
}
