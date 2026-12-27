// The request/response pipeline behind the `http.request` / `http.response`
// hooks, with every effect injected so it can be unit-tested without OpenCode:
//
//   onRequest   pick the identity (seat or live login) → rewrite headers/body
//               (the body is read ONCE from a clone and the Request is
//               rebuilt) → remember what was sent
//   onResponse  recover (401 refresh+retry, short 429/529 backoff, long-context
//               beta exclusion, 401/429 → ONE resend on another seat) → un-prefix (R1)
//
// A box WITH Claude seats never sends a request signed by OpenCode's own stored
// Anthropic key or by a dead live login. When no identity can be found the hook
// still NEVER THROWS (OpenCode wraps promise hooks in `Effect.promise`, so a
// rejection would be an unhandled defect): it strips `authorization` + `x-api-key`
// (marking the request "unsigned"), and `onResponse` makes one more lookup — a
// seat found → the request is resent signed; none → the response is replaced by a
// synthetic Anthropic-shaped error (529 retryable / 401 final).
//   Why 529 and not another 5xx: in OpenCode 2.0.30 `classifyProviderFailure`
//   (ai/src/provider-error.ts) turns any status >= 500 into ProviderInternal and
//   `isRetryable` (same file) is true for it; the executor reads `retry-after`
//   into `retryAfterMs` (ai/src/route/executor.ts) and the runner's schedule
//   (core/src/session/runner/retry.ts) honours it, 10 tries at most. A 401 is
//   `Authentication`, which `isRetryable` refuses.
// A box with NO seats (an API-key user, or one login) fails OPEN as before: any
// throw leaves the request/response exactly as the hook received it.
// Tokens are never logged (sha12 at most).

import { createHash } from "node:crypto";
import { LONG_CONTEXT_BETAS, isLongContextError } from "./config.ts";
import type { CacheTtl } from "./cachePolicy.ts";
import { claudeHeaders, normalizeCacheControlBody, transformBody, withBetaParam } from "./body.ts";
import { codexHeaders, decodeBody, encodeBody } from "./codex.ts";
import type { CacheResult, FingerprintInput } from "./fingerprint.ts";
import type { CodexReasoning } from "./codexReasoning.ts";
import { expiresSoon, type CredentialReader, type Provider, type SeatCredentials } from "./creds.ts";
import { LATE_RESOLVE_BUDGET_MS, RESOLVE_TIMEOUT_MS, type LimitReason, type RequestIds, type Resolved, type SeatResolver } from "./seats.ts";
import { unprefixResponse } from "./sse.ts";
import { createUsageTap, tapResponse } from "./usage.ts";

/** V1 `fetchWithRetry`: a retry-after beyond this is a quota reset, not a blip. */
export const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const TRANSIENT_RETRIES = 2;
const MAX_PARENT_CACHE = 500;
const MAX_DEAD_LIVE_TOKENS = 32;

/** What the user sees when a request is refused instead of sent. Fixed strings: never a token. */
export type FailClosed = "seat-service-unavailable" | "no-usable-seat";
export const FAIL_CLOSED_MESSAGES: Record<FailClosed, string> = {
  "seat-service-unavailable": "Manta could not reach its seat service to pick a Claude seat for this conversation; retrying.",
  "no-usable-seat":
    "Manta has no usable Claude seat right now (all seats are signed out or failing). Open Settings → Accounts.",
};

/** The Anthropic-shaped error replacing the response of a request we refused to sign. */
export function syntheticErrorResponse(kind: FailClosed): Response {
  const retryable = kind === "seat-service-unavailable";
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: retryable ? "overloaded_error" : "authentication_error", message: FAIL_CLOSED_MESSAGES[kind] },
    }),
    {
      status: retryable ? 529 : 401,
      headers: { "content-type": "application/json", ...(retryable ? { "retry-after": "3" } : {}) },
    },
  );
}

export const sha12 = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 12);

/**
 * On a task workspace of the user's own server the model login is not on the machine's side of the wall: a proxy there holds it
 * (scripts/worker/server/login-proxy.mjs), and Claude's calls go to it, signed with the workspace's placeholder. Only a port on
 * 127.0.0.1; null (no variable): calls go to Anthropic as always.
 *
 * With a proxy, the only login here is that placeholder. A 401 therefore never retires it (the real one is renewed behind the
 * proxy), and no Claude call goes anywhere but the proxy, signed or not.
 */
export function loginProxyOrigin(env: Record<string, string | undefined>): string | null {
  const raw = env.MANTA_CLAUDE_LOGIN_PROXY;
  if (!raw) return null;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(raw)) throw new Error("MANTA_CLAUDE_LOGIN_PROXY must be http://127.0.0.1:<port>");
  return new URL(raw).origin;
}

/** Which provider's MODEL endpoint is this request for, if any. `proxy`: the login proxy's origin, which stands for Anthropic's. */
export function matchTarget(rawUrl: string, method: string, proxy: string | null = null): Provider | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (proxy && u.origin === proxy && u.pathname === "/v1/messages") return "claude";
  if (u.protocol !== "https:") return null;
  if (u.hostname === "api.anthropic.com") return "claude";
  if (u.hostname === "chatgpt.com" && u.pathname.startsWith("/backend-api/codex/") && method.toUpperCase() === "POST") {
    return "codex";
  }
  return null;
}

/** The Codex endpoint as a WebSocket (`experimental.ws.handshake`): the seat target of OpenAI's primary requests. `matchTarget` stays HTTP-only. */
export function isCodexSocket(rawUrl: unknown): boolean {
  try {
    const u = new URL(String(rawUrl));
    return u.protocol === "wss:" && u.hostname === "chatgpt.com" && u.pathname.startsWith("/backend-api/codex/");
  } catch {
    return false;
  }
}

/** The OpenAI API (API-key) Responses endpoint: not a seat target, only the refused-reasoning filter applies. */
export function isOpenAIResponses(rawUrl: string, method: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && u.hostname === "api.openai.com" && u.pathname === "/v1/responses" && method.toUpperCase() === "POST";
  } catch {
    return false;
  }
}

interface Identity {
  kind: "seat" | "live";
  seatId: string | null;
  /** Credential file a seat identity was read from. */
  file?: string;
  /** null = "the original request identity" (codex on the live login). */
  creds: SeatCredentials | null;
}

/** What a request was, so the response hook can replay it under another identity. */
interface Base {
  provider: Provider;
  ids: RequestIds;
  url: string;
  method: string;
  /** Headers as OpenCode built them (before the identity was applied). */
  incoming: Headers;
  /** The final body (already rewritten), or null. Bytes for Codex: OpenCode sends that body zstd-compressed. */
  body: string | Uint8Array | null;
  signal: AbortSignal;
  model: string;
  nameMap: Map<string, string>;
  excluded: Set<string>;
  /** Does the box have Claude seats? (decided at request time) */
  seatsExist: boolean;
}

/** What went out. */
interface Sent extends Base {
  identity: Identity;
}

/** A request sent WITHOUT credentials, awaiting its response hook. */
interface Unsigned {
  base: Base;
  kind: FailClosed;
}

interface Decision {
  identity: Identity | null;
  /** Why the server moved the conversation onto this seat, when this very answer moved it. Diagnostics only. */
  moveReason?: string;
  /** No identity and seats exist: refuse rather than send OpenCode's own credential. */
  closed?: FailClosed;
  /** Codex only: refuse as for Claude, this conversation is held to its own account. */
  held?: boolean;
  seatsExist: boolean;
}

export interface ExchangeDeps {
  resolver: SeatResolver;
  credentials: CredentialReader;
  /** The parent session id of `sessionID`, or null. Never throws. */
  parentOf(sessionID: string): Promise<string | null>;
  /**
   * The cache lifetime to impose on `sessionID`'s Anthropic requests (every breakpoint gets it), or null = leave the request
   * as OpenCode built it (see cachePolicy.ts). `kind` is OpenCode's request kind: the policy records this request's start per
   * (session, kind), so it is asked for EVERY Anthropic request that has a session. Never throws. Absent = never imposes anything.
   */
  cacheTtlFor?(sessionID: string, kind?: string | null): Promise<CacheTtl | null>;
  /** Sends a REPLAYED request (the real fetch in production). */
  send(request: Request): Promise<Response>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  env?: Record<string, string | undefined>;
  /** OpenAI reasoning refused after an account change: left out of a request body that was built before the refusal. */
  codexReasoning?: CodexReasoning;
  log?: (tag: string, fields: Record<string, unknown>) => void;
  /**
   * Called once per request that has a session, with what OpenCode built and what is sent (lib/fingerprint.ts). Diagnostics only.
   * Returns the id to give `fingerprintResult` (null / undefined: no result wanted).
   */
  fingerprint?: (request: FingerprintInput) => string | null | void;
  /** Called when that request's response ended, with what it said about the cache. Diagnostics only. */
  fingerprintResult?: (id: string, result: CacheResult) => void;
}

/** Abort-aware sleep. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Wraps `get` so each session is looked up once (fail open: null on any error). */
export function createParentLookup(get: (sessionID: string) => Promise<unknown>): (sessionID: string) => Promise<string | null> {
  const cache = new Map<string, string | null>();
  return async (sessionID) => {
    if (cache.has(sessionID)) return cache.get(sessionID) ?? null;
    try {
      const r: any = await get(sessionID);
      const info = r?.data ?? r;
      const parent = typeof info?.parentID === "string" && info.parentID ? info.parentID : null;
      cache.set(sessionID, parent);
      if (cache.size > MAX_PARENT_CACHE) cache.delete(cache.keys().next().value as string);
      return parent;
    } catch {
      return null; // not cached: the next request asks again
    }
  };
}

function maxRetryDelayMs(env: Record<string, string | undefined>): number {
  const parsed = parseInt(env.OPENCODE_CLAUDE_AUTH_MAX_RETRY_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_RETRY_DELAY_MS;
}

/** Milliseconds a 429/529 asks us to wait; the V1 backoff when it names none. */
function retryDelayMs(res: Response, attempt: number): number {
  const parsed = parseInt(res.headers.get("retry-after") ?? "", 10);
  return Number.isNaN(parsed) ? (attempt + 1) * 2000 : parsed * 1000;
}

export function createExchange(deps: ExchangeDeps) {
  const { resolver, credentials, parentOf } = deps;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? sleepUnlessAborted;
  const env = deps.env ?? process.env;
  const log = deps.log ?? (() => {});
  const proxy = loginProxyOrigin(env); // throws at setup: a wrong address must not end as calls Anthropic refuses one by one
  // A task machine: the login here is a placeholder that the network edge replaces (manta-worker.service). A 401 says the edge
  // did not, never that the placeholder is dead.
  const loginAtEdge = env.MANTA_CLAUDE_LOGIN_AT_EDGE === "1";
  const viaProxy = (url: string): string => {
    if (!proxy) return url;
    const u = new URL(url);
    return `${proxy}${u.pathname}${u.search}`;
  };
  // Keyed by the Request OpenCode hands the response hook (verified identical to
  // the one this plugin set on the request event).
  const sent = new WeakMap<Request, Sent>();
  const unsigned = new WeakMap<Request, Unsigned>();
  // The fingerprint line of the request that went out as this Request, waiting for its response's cache result.
  const logged = new WeakMap<Request, { id: string; provider: Provider }>();
  // A move this plugin made itself after a 429 / 401 (the server's `moved` answer names the others): consumed by the next line.
  const ownMoves = new Map<string, string>();

  // ---- identity ----------------------------------------------------------

  /** A seat's credentials, refreshed first when they are about to expire. */
  async function seatIdentity(provider: Provider, seat: Resolved): Promise<Identity | null> {
    let file = seat.credentialFile;
    let creds = credentials.readSeat(provider, file);
    if (!creds) return null; // unreadable / outside the seats dir → live login
    if (expiresSoon(creds.expiresAt, now()) && seat.seatId) {
      const fresh = await resolver.refresh(provider, seat.seatId);
      // the seat became the live login: the caller signs with it (a held conversation's caller can't tell that from a failure)
      if (fresh?.live) return seat.held ? liveIdentity(provider, seat.seatId) : null;
      if (fresh) {
        credentials.invalidate(file);
        file = fresh.credentialFile ?? file;
        creds = credentials.readSeat(provider, file) ?? creds;
      }
    }
    return { kind: "seat", seatId: seat.seatId, file, creds };
  }

  /** Remember a live token Anthropic rejected (by sha12; a token never leaves this plugin instance). */
  const deadLive = new Set<string>();
  function markDead(token: string): void {
    deadLive.add(sha12(token));
    if (deadLive.size > MAX_DEAD_LIVE_TOKENS) deadLive.delete(deadLive.values().next().value as string);
  }

  /** A live token we may still send: not actually expired, not one that already got a 401. */
  function liveUsable(creds: SeatCredentials | null): creds is SeatCredentials {
    if (!creds) return false; // an empty / unreadable login is absent
    if (typeof creds.expiresAt === "number" && creds.expiresAt <= now()) return false;
    return !deadLive.has(sha12(creds.accessToken));
  }

  /**
   * The single login. Claude reads its file; Codex keeps OpenCode's own auth.
   * Soon-to-expire is NOT a reason to refuse (a single-login box would then have
   * nothing): the server is asked to refresh first, then the file is re-read and
   * only an expired or known-dead token is refused.
   */
  async function liveIdentity(provider: Provider, seatId: string | null): Promise<Identity | null> {
    if (provider === "codex") return { kind: "live", seatId, creds: null };
    let creds = credentials.readLive();
    if (creds && expiresSoon(creds.expiresAt, now()) && seatId) {
      // The server never refreshes the live login (the `claude` CLI owns it); asking
      // keeps the contract uniform and the re-read picks up a CLI-side refresh.
      await resolver.refresh(provider, seatId);
      creds = credentials.readLive();
    }
    return liveUsable(creds) ? { kind: "live", seatId, creds } : null;
  }

  /** Do seats exist, going by what the server answered (older servers send no reason: scan the directory). */
  function seatsExistFor(answer: Resolved): boolean {
    if (answer.reason === "no-seats") return false;
    if (answer.reason === "no-usable-seat" || answer.seatId !== null) return true;
    return credentials.hasSeats("claude");
  }

  async function pickDecision(provider: Provider, ids: RequestIds, budgetMs?: number): Promise<Decision> {
    if (provider === "codex") {
      // Codex behaves exactly as before seat routing hardened Claude.
      const look = await resolver.seatFor(provider, ids, { budgetMs: budgetMs ?? RESOLVE_TIMEOUT_MS });
      const seat = look.ok ? look.result : null;
      if (seat && !seat.live && seat.seatId) {
        const id = await seatIdentity(provider, seat);
        if (id) return { identity: id, seatsExist: false };
      }
      // A conversation held to its own account never falls back to the single login.
      if (seat?.held && (seat.reason === "no-usable-seat" || !seat.live)) return { identity: null, closed: "no-usable-seat", held: true, seatsExist: true };
      return { identity: await liveIdentity(provider, seat?.seatId ?? null), seatsExist: false };
    }

    const look = await resolver.seatFor(provider, ids, budgetMs === undefined ? undefined : { budgetMs });
    if (!look.ok) {
      // Server unreachable / slow / warming, and no earlier answer for this conversation.
      if (credentials.hasSeats(provider)) return { identity: null, closed: "seat-service-unavailable", seatsExist: true };
      const live = await liveIdentity(provider, null);
      return { identity: live, seatsExist: false };
    }
    const answer = look.result;
    if (answer.reason === "no-usable-seat") return { identity: null, closed: "no-usable-seat", seatsExist: true };
    const seatsExist = seatsExistFor(answer);
    const moveReason = answer.moveReason;
    if (!answer.live && answer.seatId) {
      const id = await seatIdentity(provider, answer);
      if (id) return { identity: id, seatsExist, ...(moveReason ? { moveReason } : {}) };
      if (answer.held) return { identity: null, closed: "no-usable-seat", seatsExist: true };
    }
    const live = await liveIdentity(provider, answer.seatId);
    if (live) return { identity: live, seatsExist, ...(moveReason ? { moveReason } : {}) };
    // The server DID answer, so this is not "unreachable": a seat that cannot sign will not heal by retrying.
    return seatsExist ? { identity: null, closed: "no-usable-seat", seatsExist } : { identity: null, seatsExist };
  }

  /** The identity for a seat answer (limit / refresh), or null when unusable. */
  async function identityFor(provider: Provider, answer: Resolved): Promise<Identity | null> {
    if (answer.reason === "no-usable-seat") return null;
    if (!answer.live && answer.seatId) return seatIdentity(provider, answer);
    return liveIdentity(provider, answer.seatId);
  }

  // ---- building the outgoing request ------------------------------------

  function headersFor(s: Base, identity: Identity): Headers {
    if (s.provider === "codex") return identity.creds ? codexHeaders(s.incoming, identity.creds) : new Headers(s.incoming);
    // claude: an identity without credentials cannot exist (pickIdentity returns null)
    return claudeHeaders(s.incoming, identity.creds!.accessToken, s.model, s.excluded, env);
  }

  function build(s: Base, identity: Identity): Request {
    return new Request(s.url, {
      method: s.method,
      headers: headersFor(s, identity),
      body: (s.body ?? undefined) as BodyInit | undefined, // bytes for Codex: a Uint8Array is a valid body at runtime
      signal: s.signal,
    });
  }

  // ---- request hook ------------------------------------------------------

  /**
   * Fail closed WITHOUT throwing: send the request with its credentials removed (so
   * a stored key can never leave) and let `onResponse` decide — resend signed if a
   * seat turned up, else substitute a synthetic error. The body keeps the
   * cache_control fix.
   */
  function refuse(event: any, req: Request, text: string | null, base: Base, kind: FailClosed, ttl: CacheTtl | null = null): void {
    const headers = new Headers(req.headers);
    headers.delete("authorization");
    headers.delete("x-api-key");
    let body = text;
    if (base.provider === "claude" && text !== null) {
      const n = normalizeCacheControlBody(text, ttl);
      if (n.changed) {
        body = n.body;
        headers.delete("content-length"); // the body length changed
      }
    }
    const next = new Request(base.provider === "claude" ? viaProxy(req.url) : req.url, { method: req.method, headers, body: body ?? undefined, signal: req.signal });
    unsigned.set(next, { base, kind });
    event.request = next;
    log("unsigned", { provider: base.provider, sessionID: base.ids.sessionID, kind, seatsExist: base.seatsExist });
  }

  /**
   * Leave refused OpenAI reasoning out of a body that is already built: compaction resends its request as it is (lib/codexReasoning.ts).
   * Never throws; anything it cannot read goes out unchanged.
   */
  async function dropRefusedReasoning(event: any): Promise<void> {
    try {
      const req: Request = event.request;
      if (!deps.codexReasoning || typeof event.sessionID !== "string" || !req.body) return;
      if (matchTarget(req.url, req.method) !== "codex" && !isOpenAIResponses(req.url, req.method)) return;
      const encoding = req.headers.get("content-encoding");
      const text = await decodeBody(new Uint8Array(await req.clone().arrayBuffer()), encoding);
      const next = text === null ? null : deps.codexReasoning.filterBody(event.sessionID, text);
      const bytes = next === null ? null : await encodeBody(next, encoding);
      if (!bytes) return;
      const headers = new Headers(req.headers);
      headers.delete("content-length"); // the body length changed
      event.request = new Request(req.url, { method: req.method, headers, body: bytes as BodyInit, signal: req.signal });
    } catch (e) {
      log("codex_reasoning_error", { name: "http.request", msg: String((e as any)?.message ?? e) });
    }
  }

  async function onRequest(event: any): Promise<void> {
    let fpId: string | null = null;
    try {
      await dropRefusedReasoning(event);
      const req: Request = event.request;
      const provider = matchTarget(req.url, req.method);
      if (!provider) return;

      // A Request body is a one-shot stream. Read it ONCE, from a clone.
      let text: string | null = null;
      // Codex: the body OpenCode built, exactly as it will go out (zstd-compressed), so a replay can never alter it.
      let wire: Uint8Array | null = null;
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && !!req.body;
      // Codex text is needed by the fingerprint log only (R3, wired in production), so it is decoded only when that exists. Without
      // text a seat still gets the original bytes and the model comes from the event.
      if (hasBody && provider === "codex") {
        wire = new Uint8Array(await req.clone().arrayBuffer());
        if (deps.fingerprint) text = await decodeBody(wire, req.headers.get("content-encoding"));
      } else if (hasBody) text = await req.clone().text();

      // Every Anthropic request gets the cache_control fix, whatever happens next:
      // a request with no session, or one we sign for no identity (API-key auth,
      // where the plugin deliberately leaves headers and the rest of the body alone),
      // is still sent with the cache normalisation applied.
      const cacheOnly = (ttl: CacheTtl | null = null) => {
        if (provider !== "claude" || text === null) return;
        const n = normalizeCacheControlBody(text, ttl);
        if (!n.changed) return;
        const headers = new Headers(req.headers);
        headers.delete("content-length"); // the body length changed
        event.request = new Request(req.url, { method: req.method, headers, body: n.body, signal: req.signal });
        log("cache_normalized", { sessionID: event.sessionID ?? null, signed: false });
      };

      if (typeof event.sessionID !== "string" || !event.sessionID) return cacheOnly();

      // The session's cache lifetime (null = leave OpenCode's own). Anthropic only; a failed lookup changes nothing.
      let cacheTtl: CacheTtl | null = null;
      if (provider === "claude" && deps.cacheTtlFor) {
        try {
          cacheTtl = await deps.cacheTtlFor(event.sessionID, typeof event.kind === "string" ? event.kind : null);
        } catch (e) {
          log("cache_ttl_error", { msg: String((e as any)?.message ?? e) });
        }
        if (cacheTtl) log("cache_ttl", { sessionID: event.sessionID, ttl: cacheTtl }); // MANTA_CLAUDE_MAX_DEBUG=1 only
      }

      let model = typeof event.model?.id === "string" ? event.model.id : "";
      let body: string | Uint8Array | null = provider === "codex" ? wire : text;
      // The body as TEXT, as it goes out (the fingerprint reads strings; Codex `body` is bytes). null when it could not be decoded.
      let outgoingText: string | null = text;
      let nameMap = new Map<string, string>();
      let url = req.url;
      const incoming = new Headers(req.headers);
      if (provider === "claude" && text !== null) {
        const tb = transformBody(text, env, cacheTtl);
        if (tb.rewritten) {
          body = tb.body;
          outgoingText = tb.body;
          nameMap = tb.nameMap;
        }
        if (tb.model) model = tb.model;
      } else if (text !== null) {
        try {
          const m = JSON.parse(text)?.model;
          if (typeof m === "string" && m) model = m;
        } catch {
          /* model unknown — resolve still works without it */
        }
      }
      if (provider === "claude") url = viaProxy(withBetaParam(url));

      const ids: RequestIds = {
        sessionID: event.sessionID,
        parentSessionID: await parentOf(event.sessionID),
        model: model || null,
      };
      let decision: Decision;
      try {
        decision = await pickDecision(provider, ids);
      } catch (e) {
        // An unexpected failure must not hand OpenCode's own key to Anthropic on a box with seats.
        log("pick_error", { msg: String((e as any)?.message ?? e) });
        const seats = provider === "claude" && credentials.hasSeats(provider);
        decision = { identity: null, seatsExist: seats, ...(seats ? { closed: "seat-service-unavailable" as const } : {}) };
      }
      try {
        const via = decision.identity;
        const own = ownMoves.get(event.sessionID);
        ownMoves.delete(event.sessionID);
        const id = deps.fingerprint?.({
          sessionID: event.sessionID,
          kind: event.kind ?? null,
          provider,
          model,
          seat: !via ? "none" : via.kind === "seat" ? (via.seatId ?? "seat") : "live",
          incoming: text,
          outgoing: outgoingText,
          agent: typeof event.agent === "string" ? event.agent : null,
          variant: typeof event.model?.variant === "string" ? event.model.variant : null,
          moveReason: own ?? decision.moveReason ?? null,
          awaitResult: !!deps.fingerprintResult,
        });
        if (typeof id === "string") fpId = id;
      } catch (e) {
        log("fingerprint_error", { msg: String((e as any)?.message ?? e) }); // diagnostics must never touch the request
      }
      const base: Base = {
        provider,
        ids,
        url,
        method: req.method,
        incoming,
        body,
        signal: req.signal,
        model,
        nameMap,
        excluded: new Set(),
        seatsExist: decision.seatsExist,
      };
      const identity = decision.identity;
      if (!identity) {
        // The box has seats but none can sign this request: never let OpenCode's own key go out.
        if (decision.closed && (provider === "claude" || decision.held)) return refuse(event, req, text, base, decision.closed, cacheTtl);
        if (proxy && provider === "claude") return refuse(event, req, text, base, "no-usable-seat", cacheTtl);
        return cacheOnly(cacheTtl); // fail open: send what OpenCode built (cache fix and lifetime aside)
      }
      if (provider === "codex" && !identity.creds) return; // live Codex login: the request stays as OpenCode built it

      const s: Sent = { ...base, identity };
      const next = build(s, identity);
      sent.set(next, s);
      event.request = next;
      log("signed", {
        provider,
        kind: event.kind ?? null,
        sessionID: event.sessionID,
        via: identity.kind,
        seatId: identity.seatId,
        tokenSha12: identity.creds ? sha12(identity.creds.accessToken) : null,
        model,
        rewritten: provider === "claude" && body !== text,
      });
    } catch (e) {
      log("http_request_error", { msg: String((e as any)?.message ?? e) });
      stripStoredCredentials(event);
    } finally {
      await keepOnProxy(event);
      // whatever Request finally goes out (signed, unsigned, or the original) is the one whose response reports the cache result
      if (fpId && deps.fingerprintResult && event?.request) {
        const provider = matchTarget(event.request.url, event.request.method, proxy);
        if (provider) logged.set(event.request, { id: fpId, provider });
      }
    }
  }

  /**
   * Last resort after an unexpected throw in `onRequest`: on a box with Claude seats,
   * OpenCode's own `authorization` / `x-api-key` must not go out. Best effort, never
   * throws, and the body is left alone. Not registered as unsigned (there may be too
   * little state to resend), so Anthropic's own 401 is what passes through.
   */
  function stripStoredCredentials(event: any): void {
    try {
      const req: Request | undefined = event?.request;
      if (!req || sent.has(req) || unsigned.has(req)) return; // already ours
      if (matchTarget(req.url, req.method) !== "claude" || !credentials.hasSeats("claude")) return;
      try {
        req.headers.delete("authorization");
        req.headers.delete("x-api-key");
      } catch {
        const headers = new Headers(req.headers);
        headers.delete("authorization");
        headers.delete("x-api-key");
        event.request = new Request(req, { headers });
      }
      log("unsigned_after_error", { sessionID: typeof event.sessionID === "string" ? event.sessionID : null });
    } catch {
      /* nothing more can be done without throwing */
    }
  }

  /** A Claude call that was not signed or refused above (no session, an unexpected throw): to the proxy, without credentials. */
  async function keepOnProxy(event: any): Promise<void> {
    try {
      const req: Request | undefined = event?.request;
      if (!proxy || !req || sent.has(req) || unsigned.has(req) || matchTarget(req.url, req.method) !== "claude") return;
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      headers.delete("x-api-key");
      const body = req.body ? await req.clone().arrayBuffer() : undefined;
      event.request = new Request(viaProxy(req.url), { method: req.method, headers, body, signal: req.signal });
    } catch (e) {
      log("http_request_error", { msg: String((e as any)?.message ?? e) });
      // never directly: an empty call that the proxy refuses, with its own reason
      if (proxy) event.request = new Request(`${proxy}/v1/messages`, { method: "POST" });
    }
  }

  // ---- response hook -----------------------------------------------------

  /** Refresh the identity that just got a 401; a usable DIFFERENT identity or null. */
  async function reauth(s: Sent): Promise<Identity | null> {
    const cur = s.identity;
    const before = cur.creds?.accessToken;
    if (cur.kind === "seat" && cur.seatId) {
      const fresh = await resolver.refresh(s.provider, cur.seatId);
      if (!fresh) return null;
      if (fresh.live) return liveIdentity(s.provider, fresh.seatId ?? cur.seatId).then((i) => (i?.creds?.accessToken !== before ? i : null));
      credentials.invalidate(cur.file);
      const file = fresh.credentialFile ?? cur.file;
      const creds = credentials.readSeat(s.provider, file);
      return creds && creds.accessToken !== before ? { kind: "seat", seatId: cur.seatId, file, creds } : null;
    }
    if (cur.kind === "live" && s.provider === "claude") {
      if (cur.seatId) await resolver.refresh(s.provider, cur.seatId);
      const creds = credentials.readLive();
      return liveUsable(creds) && creds.accessToken !== before ? { kind: "live", seatId: cur.seatId, creds } : null;
    }
    return null;
  }

  /**
   * A 429 ("limit") or a seat that rejected its credentials ("auth"): report it, and
   * return the identity of a DIFFERENT seat when the conversation moved.
   */
  async function switchSeat(s: Sent, reason: LimitReason): Promise<Identity | null> {
    let answer: Resolved | null = null;
    try {
      answer = await resolver.limit(s.provider, s.ids, reason);
    } catch {
      answer = null;
    }
    // whatever the answer, the cached placement is stale
    resolver.forget(s.provider, s.ids, answer?.conversation);
    if (!answer || answer.seatId === s.identity.seatId) return null;
    const identity = await identityFor(s.provider, answer);
    if (!identity) return null;
    resolver.remember(s.provider, s.ids, answer);
    ownMoves.set(s.ids.sessionID, reason);
    if (ownMoves.size > MAX_PARENT_CACHE) ownMoves.delete(ownMoves.keys().next().value as string);
    return identity;
  }

  /**
   * A 401 that a refresh did not cure: the identity of a DIFFERENT seat to resend on,
   * or null. A seat is reported to the server (`/limit {reason:"auth"}`); a dead live
   * login with seats on the box is re-placed on a seat instead.
   */
  async function anotherSeatAfterAuth(s: Sent): Promise<Identity | null> {
    if (s.provider !== "claude") return null;
    if (s.identity.kind === "seat") return switchSeat(s, "auth");
    if (s.identity.kind === "live" && s.seatsExist) {
      resolver.forget(s.provider, s.ids);
      const look = await resolver.seatFor(s.provider, s.ids, { budgetMs: LATE_RESOLVE_BUDGET_MS });
      if (!look.ok || look.result.reason || look.result.live || !look.result.seatId) return null;
      return seatIdentity(s.provider, look.result);
    }
    return null;
  }

  async function replay(s: Sent, identity: Identity): Promise<Response> {
    return deps.send(build(s, identity));
  }

  /** The recovery ladder. Returns the response to hand on (maybe the original). */
  async function recover(s: Sent, first: Response): Promise<Response> {
    let res = first;
    // `resend`: at most ONE resend on another seat per original request, whichever path asks for it.
    const used = { auth: 0, transient: 0, beta: 0, resend: 0 };
    const maxDelay = maxRetryDelayMs(env);

    /** Swap in a retried response; the first one is discarded only once the retry exists. */
    const adopt = async (next: Response) => {
      try {
        await res.body?.cancel();
      } catch {
        /* the earlier response is discarded either way */
      }
      res = next;
    };

    try {
    for (let step = 0; step < 8; step++) {
      // 1. rejected token → refresh server-side, re-read, retry once; if that does not
      //    cure it, move to another seat (once)
      if (res.status === 401) {
        if (!proxy && !loginAtEdge && s.provider === "claude" && s.identity.kind === "live" && s.identity.creds) markDead(s.identity.creds.accessToken);
        if (used.auth < 1) {
          used.auth++;
          const identity = await reauth(s);
          if (identity) {
            const next = await replay(s, identity);
            s.identity = identity;
            await adopt(next);
            log("auth_retry", { provider: s.provider, status: next.status });
            continue;
          }
        }
        if (used.resend < 1 && s.provider === "claude") {
          used.resend++;
          const identity = await anotherSeatAfterAuth(s);
          if (identity) {
            const next = await replay(s, identity);
            s.identity = identity;
            await adopt(next);
            log("seat_switched", { provider: s.provider, seatId: identity.seatId, status: next.status, why: "auth" });
            continue;
          }
        }
        break;
      }

      // 2. a blip: honour a SHORT retry-after ourselves (V1 fetchWithRetry)
      if ((res.status === 429 || res.status === 529) && used.transient < TRANSIENT_RETRIES) {
        const delay = retryDelayMs(res, used.transient);
        if (delay <= maxDelay) {
          used.transient++;
          await sleep(delay, s.signal);
          if (s.signal.aborted) break;
          await adopt(await replay(s, s.identity));
          continue;
        }
      }

      // 3. "long context" rejections: drop one long-context beta and retry
      if ((res.status === 400 || res.status === 429) && s.provider === "claude" && used.beta < LONG_CONTEXT_BETAS.length) {
        const bodyText = await res.clone().text();
        if (isLongContextError(bodyText)) {
          const beta = LONG_CONTEXT_BETAS.find((b) => !s.excluded.has(b));
          if (beta) {
            used.beta++;
            s.excluded.add(beta);
            await adopt(await replay(s, s.identity));
            log("beta_excluded", { model: s.model, beta });
            continue;
          }
        }
      }

      // 4. the seat hit its usage limit → report, retry ONCE if the seat moved
      if (res.status === 429 && used.resend < 1) {
        used.resend++;
        const identity = await switchSeat(s, "limit");
        if (identity) {
          const next = await replay(s, identity);
          s.identity = identity;
          await adopt(next);
          log("seat_switched", { provider: s.provider, seatId: identity.seatId, status: next.status, why: "limit" });
          continue;
        }
      }
      break;
    }
    } catch (e) {
      // `res` is whatever was last adopted: never throw a half-consumed response away
      log("recover_error", { msg: String((e as any)?.message ?? e) });
    }
    return res;
  }

  /** What the caller finally sees: un-prefixed on success; a quota 429 made visible. */
  function finalize(s: Sent, res: Response): Response {
    if (res.ok) return s.provider === "claude" ? unprefixResponse(res, s.nameMap) : res;
    if ((res.status === 429 || res.status === 529) && retryDelayMs(res, 0) > maxRetryDelayMs(env)) {
      // A quota reset hours away must surface as an error, not park the turn in
      // OpenCode's own retry loop (V1: "surfaced rather than hung on").
      const headers = new Headers(res.headers);
      headers.delete("retry-after");
      headers.delete("x-should-retry");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    return res;
  }

  /** An unsigned request's response: resend signed if a seat turns up, else answer with a synthetic error. */
  async function onUnsignedResponse(event: any, u: Unsigned): Promise<void> {
    try {
      await event.response?.body?.cancel();
    } catch {
      /* the credential-less response is discarded either way */
    }
    let kind = u.kind;
    try {
      const again = await pickDecision(u.base.provider, u.base.ids, LATE_RESOLVE_BUDGET_MS);
      if (again.identity && !u.base.signal.aborted) {
        const s: Sent = { ...u.base, seatsExist: again.seatsExist, identity: again.identity };
        log("unsigned_resent", { provider: s.provider, sessionID: s.ids.sessionID, via: again.identity.kind, seatId: again.identity.seatId });
        event.response = finalize(s, await recover(s, await replay(s, again.identity)));
        return;
      }
      if (again.closed) kind = again.closed;
    } catch (e) {
      log("http_response_error", { msg: String((e as any)?.message ?? e) });
    }
    event.response = syntheticErrorResponse(kind);
    log("unsigned_refused", { sessionID: u.base.ids.sessionID, kind });
  }

  /** Pass the final response through a tap that reports what it said about the cache (unchanged otherwise). */
  function tapForFingerprint(event: any, request: Request): void {
    const l = logged.get(request);
    if (!l || !deps.fingerprintResult || !event.response) return;
    logged.delete(request);
    const report = deps.fingerprintResult;
    const id = l.id;
    event.response = tapResponse(event.response, l.provider, (r) => report(id, r));
  }

  async function onResponse(event: any): Promise<void> {
    const request: Request | undefined = event?.request;
    try {
      await handleResponse(event);
    } finally {
      try {
        if (request) tapForFingerprint(event, request);
      } catch (e) {
        log("fingerprint_error", { msg: String((e as any)?.message ?? e) });
      }
    }
  }

  async function handleResponse(event: any): Promise<void> {
    try {
      const u = unsigned.get(event.request);
      if (u) {
        unsigned.delete(event.request);
        return await onUnsignedResponse(event, u);
      }
      const s = sent.get(event.request);
      if (!s) return;
      sent.delete(event.request);
      event.response = finalize(s, await recover(s, event.response));
    } catch (e) {
      log("http_response_error", { msg: String((e as any)?.message ?? e) });
    }
  }

  // ---- OpenAI WebSocket: the handshake is signed, the frames are only observed ------------------
  //
  // OpenCode sends a session's OpenAI Responses requests over a WebSocket (`experimental.ws.*` hooks; re-checked on 2.6.7 with
  // openai-ws-fingerprint.e2e.mjs), so they never reach `onRequest`. A socket's identity is fixed when it opens (a frame carries no headers), so the seat is applied in
  // `experimental.ws.handshake`, which OpenCode runs before EVERY request: same seat decision as HTTP, and a seat move changes the
  // headers, which makes OpenCode open a new socket. The live login leaves the headers untouched, so the socket (and its
  // continuation) is kept.
  //
  // A frame is the same JSON body (`response.create`); a frame with `previous_response_id` carries only the messages added since
  // the last response. `onWsSend` / `onWsReceive` never change a frame, never throw, and `onWsReceive` does nothing for the many
  // text-delta frames of a response (an error frame about a usage limit drops the cached seat placement).
  const wsOpen = new Map<string, string>(); // session id -> fingerprint id of the request waiting for its response
  const wsSeat = new Map<string, string>(); // session id -> the seat its last handshake was signed with (absent: the live login)
  const MANAGED_WS_HEADERS = ["authorization", "chatgpt-account-id", "x-openai-internal-codex-residency"];

  /** Never throws: any failure leaves the handshake as OpenCode built it (Codex fails open, as on HTTP). */
  async function onWsHandshake(event: any): Promise<void> {
    try {
      if (!isCodexSocket(event?.url)) return;
      const sessionID = event.sessionID;
      if (typeof sessionID !== "string" || !sessionID || !event.headers || typeof event.headers !== "object") return;
      wsSeat.delete(sessionID); // before anything can fail: the log must never name an earlier handshake's seat
      const ids: RequestIds = {
        sessionID,
        parentSessionID: await parentOf(sessionID),
        model: typeof event.model?.id === "string" && event.model.id ? event.model.id : null,
      };
      const decision = await pickDecision("codex", ids);
      const identity = decision.identity;
      // the live login (or no answer): OpenCode's headers go out untouched. Held to an account that can't serve: they are removed.
      if (!identity?.creds && !decision.held) return;
      const signed = identity?.creds ? codexHeaders(new Headers(event.headers), identity.creds) : new Headers();
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(event.headers as Record<string, string>)) {
        if (!MANAGED_WS_HEADERS.includes(name.toLowerCase())) headers[name] = value; // drops other-case duplicates of the three below
      }
      for (const name of MANAGED_WS_HEADERS) {
        const value = signed.get(name);
        if (value !== null) headers[name] = value;
      }
      event.headers = headers;
      if (!identity?.creds) return log("unsigned", { provider: "codex", sessionID, kind: decision.closed, seatsExist: true });
      wsSeat.set(sessionID, identity.seatId ?? "seat");
      if (wsSeat.size > MAX_PARENT_CACHE) wsSeat.delete(wsSeat.keys().next().value as string);
      log("ws_signed", { sessionID, seatId: identity.seatId, tokenSha12: sha12(identity.creds.accessToken), model: ids.model });
    } catch (e) {
      log("ws_handshake_error", { msg: String((e as any)?.message ?? e) });
    }
  }

  const frameText = (frame: unknown): string | null => {
    if (typeof frame === "string") return frame;
    if (frame instanceof Uint8Array) return new TextDecoder().decode(frame);
    if (frame instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(frame));
    return null;
  };

  function onWsSend(event: any): void {
    try {
      if (!deps.fingerprint || typeof event?.sessionID !== "string" || !event.sessionID) return;
      const text = frameText(event.frame);
      if (text === null) return;
      // the model is the event's (the frame is never parsed here: a full frame is the whole history, and this runs in the request's path)
      const model = typeof event.model?.id === "string" ? event.model.id : "";
      const older = wsOpen.get(event.sessionID);
      if (older) deps.fingerprintResult?.(older, { status: null, read: null, write: null, input: null }); // its response never completed
      wsOpen.delete(event.sessionID);
      const id = deps.fingerprint({
        sessionID: event.sessionID,
        kind: event.kind ?? null,
        provider: "codex",
        model,
        seat: wsSeat.get(event.sessionID) ?? "live", // the seat the handshake was signed with; none: OpenCode's own login
        incoming: text,
        outgoing: text,
        agent: typeof event.agent === "string" ? event.agent : null,
        variant: typeof event.model?.variant === "string" ? event.model.variant : null,
        awaitResult: !!deps.fingerprintResult,
      });
      if (typeof id === "string" && deps.fingerprintResult) {
        wsOpen.set(event.sessionID, id);
        if (wsOpen.size > MAX_PARENT_CACHE) wsOpen.delete(wsOpen.keys().next().value as string);
      }
    } catch (e) {
      log("fingerprint_error", { msg: String((e as any)?.message ?? e) });
    }
  }

  /** A usage-limit error frame: the cached placement is stale (the server moves the conversation), so the next request asks again. */
  async function forgetAfterLimit(sessionID: string, text: string): Promise<void> {
    if (!/usage_limit_(reached|exceeded)|"status(_code)?":429\b/.test(text)) return;
    resolver.forget("codex", { sessionID, parentSessionID: await parentOf(sessionID), model: null });
  }

  /** An error frame is awaited (the next request must not beat the forget); every other frame is handled synchronously. */
  function onWsReceive(event: any): void | Promise<void> {
    const sid = event?.sessionID;
    const frame = event?.frame;
    if (typeof sid !== "string" || !sid) return;
    recordResult(sid, frame);
    if (typeof frame !== "string" || !frame.startsWith('{"type":"error"')) return;
    return forgetAfterLimit(sid, frame).catch((e) => log("ws_receive_error", { msg: String((e as any)?.message ?? e) }));
  }

  function recordResult(sid: string, frame: unknown): void {
    try {
      if (!deps.fingerprintResult) return;
      const id = wsOpen.get(sid);
      if (!id) return;
      const text = frameText(frame);
      if (text === null) return;
      const done = text.includes('"response.completed"');
      if (!done && !text.includes('"response.failed"') && !text.includes('"response.incomplete"') && !text.startsWith('{"type":"error"')) return;
      wsOpen.delete(sid);
      const tap = createUsageTap("codex");
      tap.push(`${text}\n\n`);
      const c = tap.counts();
      deps.fingerprintResult(id, { status: null, read: c?.read ?? null, write: c?.write ?? null, input: c?.input ?? null });
    } catch (e) {
      log("fingerprint_error", { msg: String((e as any)?.message ?? e) });
    }
  }

  return { onRequest, onResponse, onWsHandshake, onWsSend, onWsReceive };
}
