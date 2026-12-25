// /api/accounts/resolve, /refresh and /limit — extracted from index.mjs
// (the projectsRoute.mjs pattern) so the REAL route logic is testable, and so a
// harness can serve it without booting the whole server.
//
// The ONLY consumer is the manta-accounts opencode plugin. Both routes answer
// `{seatId, live:true}` or `{seatId, live:false, provider, credentialFile,
// expiresAt?}` — NEVER a token: the plugin reads the seat's credential file
// itself (same OS user). With no seat the answer also carries `reason`:
// "no-seats" (the provider has none) or "no-usable-seat" (seats exist, none can
// serve). `/limit` answers the resolve shape plus `moved`, and takes an optional
// `reason: "limit" | "auth"` (default "limit"; anything else is a 400): "auth"
// means the seat's credentials were rejected even after a refresh. `/resolve`
// answers `503 {"error":"warming"}` while the seat table has not finished its
// first build (the plugin treats it as "server unreachable"). 400 on bad input,
// 404 on an unknown seat, 405 on a wrong method. Resolve and limit take an optional `model` (the request's model id)
// that scopes model-limited usage windows; a malformed one is ignored, never a 400.
// A thrown error is the caller's to turn into a 500 (index.mjs owns that, with its
// class-2 marker).
//
// DEFENCE IN DEPTH: besides the Bearer gate, both routes insist on a DIRECT
// loopback caller. The box is reachable from the internet through a reverse
// proxy that connects FROM loopback, so the socket address alone proves nothing;
// proxied public traffic always carries at least one forwarding header, which a
// local plugin never does. Anything else is a 403, before any work is done.

import { resolveRoot, SEAT_TABLE_WARMING_CODE } from "./seatAssignment.mjs";

const PROVIDERS = ["claude", "codex"];
const MAX_ID = 200;

const MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

/** The request's model id when it is well-formed (1–200 chars of [A-Za-z0-9._:/-]),
 *  else null. A bad one is "unknown", never an error: an old or odd plugin keeps working. */
export function validModel(v) {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_ID && MODEL_RE.test(v) ? v : null;
}

/** The `/limit` reasons: a usage limit, or credentials the seat's own refresh could not save. */
const LIMIT_REASONS = ["limit", "auth"];

export const ACCOUNTS_ROUTE_PATHS = ["/api/accounts/resolve", "/api/accounts/refresh", "/api/accounts/limit"];

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
// Headers a reverse proxy / CDN adds to traffic it forwards (Caddy, cloudflared).
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded", "cf-connecting-ip", "cdn-loop"];

/**
 * Is this request from a process on this machine talking to us DIRECTLY — a
 * loopback socket and no proxy header? Pure.
 * @param {{socket?: {remoteAddress?: string}, headers?: Record<string, unknown>}} req
 */
export function isDirectLoopbackRequest(req) {
  const addr = req?.socket?.remoteAddress;
  if (typeof addr !== "string" || !LOOPBACK_ADDRESSES.has(addr)) return false;
  const headers = req?.headers ?? {};
  return !PROXY_HEADERS.some((h) => headers[h] !== undefined);
}

/**
 * @param {{ seatAssigner: {resolve: Function, refreshSeat: Function, markLimited?: Function, markAuthFailed?: Function, reconsider?: Function, _store?: Function},
 *           readJson: (req: any) => Promise<any>,
 *           respondJson: (res: any, status: number, body: object) => void,
 *           refreshUsageInBackground?: (provider: string) => void }} deps
 *        `refreshUsageInBackground` kicks the (debounced) usage refresh WITHOUT awaiting it:
 *        /limit is on the plugin's 10 s budget and a usage poll can take longer.
 */
export function createAccountsRouteHandler({ seatAssigner, readJson, respondJson, refreshUsageInBackground = () => {} }) {
  // A model request got an HTTP 429 on the seat this conversation is on: mark the
  // seat full, start a fresh usage reading in the background, re-decide the
  // conversation NOW, and answer where its requests go from here. The
  // conversation is the ROOT: a sub-agent's id (or, for a child not linked yet,
  // its parent's) resolves to it, because assignments are per conversation.
  async function handleLimit(provider, sessionID, parentSessionID, model, reason = "limit") {
    const { children = {}, own } = seatAssigner._store?.() ?? {};
    const { root } = resolveRoot({ sessionID, parentSessionID, children, own });
    if (reason === "auth") {
      // Dead credentials, not a full seat: the seat is unusable for a few minutes
      // (the assigner also rebuilds the table and retries a refresh of it itself).
      seatAssigner.markAuthFailed(provider, root);
    } else {
      seatAssigner.markLimited(provider, root);
      try {
        refreshUsageInBackground(provider);
      } catch {
        /* a refresh that cannot start must not fail the switch */
      }
    }
    const reconsidered = await seatAssigner.reconsider(provider, root, { model });
    const resolved = await seatAssigner.resolve(provider, sessionID, parentSessionID, { model });
    return { ...named(resolved, sessionID, parentSessionID), moved: !!reconsidered?.moved };
  }

  // Every answer names the conversation it belongs to: the plugin caches per session, and drops all of a conversation's together.
  function named(answer, sessionID, parentSessionID) {
    const conversation = seatAssigner.rootOf?.(sessionID, parentSessionID);
    return conversation ? { ...answer, conversation } : answer;
  }

  /** @returns {Promise<boolean>} true when the path was one of ours (and answered) */
  // Does the Claude plugin that is running keep a task on its own account? It says so on each lookup; an older one (still loaded after an
  // update) says nothing, and nothing has been asked since a restart of the box: then no account choice is offered or made.
  let keepsTaskAccounts = false;

  async function handleAccountsRoute(req, res, url) {
    const path = url.pathname;
    if (!ACCOUNTS_ROUTE_PATHS.includes(path)) return false;
    if (!isDirectLoopbackRequest(req)) {
      respondJson(res, 403, { error: "forbidden" });
      return true;
    }
    const isResolve = path === ACCOUNTS_ROUTE_PATHS[0];
    const isLimit = path === ACCOUNTS_ROUTE_PATHS[2];
    if (req.method !== (isResolve ? "GET" : "POST")) {
      respondJson(res, 405, { error: "method not allowed" });
      return true;
    }
    if (isResolve) {
      const provider = url.searchParams.get("provider") || "";
      const sessionID = url.searchParams.get("sessionID") || "";
      const parentSessionID = url.searchParams.get("parentSessionID") || null;
      if (!PROVIDERS.includes(provider) || !sessionID || sessionID.length > MAX_ID || (parentSessionID && parentSessionID.length > MAX_ID)) {
        respondJson(res, 400, { error: "invalid" });
        return true;
      }
      if (provider === "claude") keepsTaskAccounts = url.searchParams.get("own") === "1";
      try {
        const answer = await seatAssigner.resolve(provider, sessionID, parentSessionID, { model: validModel(url.searchParams.get("model")) });
        respondJson(res, 200, named(answer, sessionID, parentSessionID));
      } catch (e) {
        if (e?.code !== SEAT_TABLE_WARMING_CODE) throw e;
        respondJson(res, 503, { error: "warming" });
      }
      return true;
    }
    const body = await readJson(req).catch(() => null);
    if (isLimit) {
      const sessionID = body?.sessionID;
      const parent = body?.parentSessionID ?? null;
      const parentSessionID = parent === "" ? null : parent;
      if (
        !PROVIDERS.includes(body?.provider) ||
        typeof sessionID !== "string" || !sessionID || sessionID.length > MAX_ID ||
        (parentSessionID !== null && (typeof parentSessionID !== "string" || parentSessionID.length > MAX_ID))
      ) {
        respondJson(res, 400, { error: "invalid" });
        return true;
      }
      const reason = body?.reason ?? "limit";
      if (!LIMIT_REASONS.includes(reason)) {
        respondJson(res, 400, { error: "invalid" });
        return true;
      }
      try {
        respondJson(res, 200, await handleLimit(body.provider, sessionID, parentSessionID, validModel(body?.model), reason));
      } catch (e) {
        if (e?.code !== SEAT_TABLE_WARMING_CODE) throw e;
        respondJson(res, 503, { error: "warming" });
      }
      return true;
    }
    const provider = body?.provider;
    const seatId = body?.seatId;
    if (!PROVIDERS.includes(provider) || typeof seatId !== "string" || !seatId || seatId.length > MAX_ID) {
      respondJson(res, 400, { error: "invalid" });
      return true;
    }
    const result = await seatAssigner.refreshSeat(provider, seatId);
    if (!result) {
      respondJson(res, 404, { error: "unknown seat" });
      return true;
    }
    respondJson(res, 200, result);
    return true;
  }

  handleAccountsRoute.keepsTaskAccounts = () => keepsTaskAccounts;
  return handleAccountsRoute;
}
