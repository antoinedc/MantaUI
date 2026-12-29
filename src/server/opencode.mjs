// @ts-check
// opencode HTTP client — server-side (OpenCode V2).
//
// OpenCode V2 runs on the SAME machine as this Node server, listening at
// http://127.0.0.1:4096 behind HTTP Basic auth (see opencodeAuthHeader). The
// desktop + mobile clients never talk to it: they reach THIS server over HTTPS
// (paired, Bearer-token auth) and see the same `/rpc` + `/events` contract as
// before the V2 cutover (spec K2) — V2's wire shapes are translated in
// src/shared/opencodeV2.mjs.
//
// Export names are kept exactly as the rpc-wiring task expects them (see
// task comments on each function).

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn as cpSpawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { readFileSync, existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import http from "node:http";
import { expandTilde, patchPath } from "../shared/paths.mjs";
import { readOpencodePassword } from "./upgradeV2Service.mjs";
import { isPlanAgent } from "../shared/planMode.mjs";
// @ts-ignore  src/shared/opencodeV2.d.mts declares only toolTitle, so these exports read as missing
import { mapTimeline, sessionFromV2, errorFromV2, permissionFromV2, permissionKeyToV2, isQuestionForm, questionFromForm, formAnswerFromAnswers } from "../shared/opencodeV2.mjs";
import { readModalities, isDeprecated } from "../shared/modelGuide.mjs";
import { startPoller } from "./startPoller.mjs";
import { createOcClient, statusError, plainError } from "./opencodeClient.mjs";
import { currentLane } from "./ocLane.mjs";
import { UNLOAD_TIMEOUT_MS } from "./locationUnload.mjs";
import { acquireOcSlot } from "./ocSource.mjs";
import { beginInternalSession } from "./internalSessions.mjs";
import { withInternalMarker } from "./internalSessionMarker.mjs";
import { assistantCompletion, classifyModelErrorCode } from "./runOutcome.mjs";
import { endpointKey } from "../shared/endpointKey.mjs";
import { splitPromptAttachments } from "./promptAttachments.mjs";
import { attachedFilesNoteFile, neutraliseNoteMarker, spokenNoteFile, withAttachedFiles } from "../shared/attachedFiles.mjs";
import { createCommandCorrelator, createOriginStore, mintPromptId, stampCommandOrigins } from "./commandOrigins.mjs";
import { spokenNoteText } from "./spokenNotes.mjs";
import { CARD_DISMISSED_REF, USER_COMMAND_REF } from "./chatCommandRules.mjs";
import { stampPromptOrigins } from "./promptOriginWire.mjs";
import { endpointAttempts, newAttemptId, quotaFieldFromError } from "./endpointAttempts.mjs";
import { parseRetryAfterMs } from "./usageAdapters/httpError.mjs";
import { readCodexExpiry, refreshCodexSeat, shouldRefreshCodexAhead } from "./codexRefresh.mjs";
import { createLiveCodexRefresher as createLiveCodexRefresherCore } from "./codexLiveRefresh.mjs";
import {
  CREDENTIALS_PATH,
  parseCredentials,
  isRefreshTokenExpired,
  classifyRefreshOutcome,
  isClaudeCredentialError,
  shouldAttemptRecovery,
  shouldRefreshAhead,
  extractClaudeAuthUrl,
  classifyClaudeLoginProgress,
  defaultCredentialsValidator,
  restoreFromBackup,
} from "./claudeAuth.mjs";
import { annotateView, annotateSingle } from "./transcriptView.mjs";
import { withoutHiddenCalls, withoutHiddenTurnFooters } from "./hiddenAsk.mjs";
import { readRecentOrAll } from "./recentMessages.mjs";
import { hardenGitArgs } from "./gitHardening.mjs";
// BET-418 §A removed the BET-380 background-job permission/question routing;
// delegate.mjs ownership helpers (relatedSessionIds/jobNameForSession) are no
// longer imported here.

const DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096";
let apiBase = DEFAULT_OPENCODE_URL;

/** Build the full URL for an opencode API path. */
export function apiUrl(path) {
  return `${apiBase}${path}`;
}

/** Test/smoke seam: point the client at another opencode (a sandbox). Pass null to restore 127.0.0.1:4096. */
export function _setApiBase(url) {
  apiBase = url ? String(url).replace(/\/+$/, "") : DEFAULT_OPENCODE_URL;
}

// ===== K1: authentication =====
//
// OpenCode V2 requires `Authorization: Basic base64("opencode:" + password)` on
// EVERY request, SSE included. The password is `~/.manta/opencode-password`
// (the service gets the same value as OPENCODE_PASSWORD); MANTA_OPENCODE_PASSWORD
// overrides it (tests / the sandbox smoke). This is the ONE helper that builds
// the header — every other module that talks to opencode imports it. The read is
// `readOpencodePassword` (upgradeV2Service.mjs): it re-reads the tiny file on
// EVERY call and caches nothing, so a password file created or rotated after
// boot is picked up by the next request.

/**
 * `Basic …` header value for opencode, or undefined when no password is
 * configured (no env override, file missing/empty) — the request then goes out
 * unauthenticated and opencode's own 401 is the error the caller sees.
 */
export async function opencodeAuthHeader() {
  try {
    const pw = await readOpencodePassword();
    return `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
  } catch {
    return undefined;
  }
}

async function withAuth(init) {
  const auth = await opencodeAuthHeader();
  if (!auth) return init;
  const headers = { ...(init?.headers ?? {}) };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) headers.authorization = auth;
  return { ...(init ?? {}), headers };
}


// ===== Loopback connection pooling =====
//
// Node's global `fetch` (undici) opens a FRESH TCP socket to 127.0.0.1:4096
// for every call and closes it when the response is consumed — each closed
// socket lingers in TIME_WAIT. Under load (a reconcile/list sweep across many
// sessions) this burst-creates thousands of one-shot sockets and can exhaust
// the loopback ephemeral-port range → new connect() fails with EADDRNOTAVAIL.
// Same socket-pooling rationale as the desktop's previous forwardFetch path —
// but here the connection goes straight to opencode on this same box (no SSH
// forward). There's no concurrency semaphore here (mobile fan-out is bounded by
// a single client), so we just pool the sockets.
//
// http.Agent gives fetch a keep-alive pool so it reuses a bounded set of
// sockets instead of burning one per call. maxSockets 16 matches the desktop
// FORWARD_FETCH_MAX_CONCURRENCY for consistency. The SSE stream path
// (openEventStream) deliberately does NOT use this agent — a long-lived
// streaming body would pin a pool socket forever.
const ocAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: 16,
  maxFreeSockets: 16,
});

/** Test-only accessor: assert the pool config / single-instance invariant. */
export function _getOcAgent() {
  return ocAgent;
}

// The INTERACTIVE lane (box saturation 2026-12-19, F3, ocLane.mjs): its own small pool, so a person's send, answer, Stop or the
// pending-ask reads never wait in the main pool's queue behind sweeps and list reads. Same keep-alive settings; 8 sockets is room for
// a few people's clicks at once and keeps the total to opencode at 24.
const INTERACTIVE_MAX_SOCKETS = 8;
const interactiveAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: INTERACTIVE_MAX_SOCKETS,
  maxFreeSockets: INTERACTIVE_MAX_SOCKETS,
});

/** Test-only accessor for the interactive lane's pool. */
export function _getInteractiveAgent() {
  return interactiveAgent;
}

function agentStats(agent) {
  let queued = 0;
  let busy = 0;
  for (const list of Object.values(agent.requests)) queued += list.length;
  for (const list of Object.values(agent.sockets)) busy += list.length;
  return { queued, busy, max: agent.maxSockets };
}

/** Both lanes' pool state: requests waiting for a socket, sockets in use, socket cap. Read-only, cheap. */
export function ocPoolStats() {
  return { main: agentStats(ocAgent), interactive: agentStats(interactiveAgent) };
}

/** Requests waiting for a socket in the MAIN pool: what a sweep checks before it adds more (ocBackoff.mjs). */
export function mainPoolQueued() {
  return agentStats(ocAgent).queued;
}

// MAINTENANCE (historyShrink.mjs): while the box rebuilds its history file opencode is stopped on purpose. Every request that needs it is
// refused with ONE fixed sentence (class 1: it can reach a user's screen; nothing of an underlying error is in it) as a 503, instead of a
// connection error that would show as a generic failure. The rebuild's own calls to opencode do not go through ocFetch.
let maintenanceMessage = null;

/** An error an rpc answers as `503 {error: message}` (rpc.mjs `rpcStatus`). */
export class MaintenanceError extends Error {
  constructor(message) {
    super(message);
    this.name = "MaintenanceError";
    this.rpcStatus = 503;
    this.code = "history_compacting";
  }
}

/** Refuse every request that needs opencode with `message` (null: stop refusing). */
export function holdOpencodeRequests(message) {
  maintenanceMessage = typeof message === "string" && message ? message : null;
}

// The transport ocFetch uses. Production = the pooled http.request impl below
// (`pooledOcRequest`). Tests can swap in a `(url, init) => Promise<Response>`
// stub via `_setOcTransport` so they intercept requests without a live server
// (the old tests mocked globalThis.fetch, which the pooled path bypasses).
let ocTransport = null; // lazily set to pooledOcRequest after it's defined

/** Test-only: override the transport ocFetch dispatches through. Pass null to
 *  restore the default pooled transport. */
export function _setOcTransport(fn) {
  ocTransport = fn;
  // A different transport is a different opencode: never serve the previous one's catalogue.
  _resetProvidersCacheForTests();
}

/** Test-only: exercise the real pooled transport directly (bypasses any
 *  installed test stub) so a socket-reuse test can hit a live local server. */
export function _pooledOcRequest(url, init) {
  return pooledOcRequest(url, init);
}

// A `fetch` replacement for opencode's NON-STREAMING endpoints that routes the
// request through the keep-alive pool via node:http.request (or a test stub).
//
// NOTE: undici's global `fetch` does NOT honor the classic `agent` option (nor
// can we pass a pooled undici `dispatcher` — the Node-bundled undici isn't a
// resolvable module, so importing it would mean a new npm dependency). Verified
// on this box: `fetch(url, { agent })` reuses undici's own default pool
// regardless of the agent passed, so it can't be capped/controlled. So we issue
// the request via http.request through our own http.Agent and adapt the
// IncomingMessage into a WHATWG Response — every caller keeps using `.ok` /
// `.status` / `.json()` / `.text()` unchanged. Same http.Agent-then-adapt
// technique the desktop's previous pooledRequest used (over the SSH forward);
// here the same pattern goes straight to opencode on this box.
let folderUseObserver = null;

/**
 * Told of every request about to go to opencode: the idle-folder unloader reads which folder it names (locationUnload.mjs). It may answer
 * `{ wait, done }`: the request is sent once `wait` settles (an unload of its folder), and `done` is called when opencode has answered.
 */
export function setOcFolderUseObserver(fn) {
  folderUseObserver = fn;
}

async function ocFetch(url, init) {
  if (maintenanceMessage) throw new MaintenanceError(maintenanceMessage);
  const use = folderUseObserver?.({ url: String(url), method: init?.method, body: init?.body });
  try {
    if (use?.wait) await use.wait;
    return await sendToOpencode(url, init);
  } finally {
    use?.done();
  }
}

// Sessions that run on a machine (src/coordinator/link/sessionHost.mjs). None set: every session is this box's opencode's.
/** @type {null | { owns: (id: any) => boolean, fetch: (url: string, init?: any) => Promise<Response>, running: () => string[], pending: (opts: { strict?: boolean, signal?: AbortSignal }) => Promise<Record<string, any[]>> }} */
let remote = null;

/** Send the requests of the host's sessions to it, and add what runs or waits there to the box-wide lists. Pass null to stop.
 *  @param {typeof remote} host */
export function setSessionHost(host) {
  remote = host;
}

// The conversation archive (historyArchive.mjs): a request about an archived conversation is answered from it, or brings it back first.
/** @type {null | { request: (url: string, init: any, forward: (url: string, init?: any) => Promise<Response>) => Promise<Response> }} */
let history = null;

/** @param {typeof history} archive */
export function setHistoryArchive(archive) {
  history = archive;
}

/** The session a request is about: `/api/session/{id}…`, or the parent whose children are listed. */
function sessionOfRequest(url) {
  const { pathname, searchParams } = new URL(url);
  return /^\/api\/session\/([^/]+)/.exec(pathname)?.[1] ?? (/^\/api\/session$/.test(pathname) ? searchParams.get("parentID") : null);
}

/** Set while the output of a remote session's command is read: that URL names no session. Never routed by the command's id, which a
 *  machine writes itself and could copy from another command. */
const onMachineOfSession = new AsyncLocalStorage();

async function sendToOpencode(url, init) {
  if (remote && (onMachineOfSession.getStore() || remote.owns(sessionOfRequest(url)))) return remote.fetch(url, init);
  return history ? history.request(url, init, sendToEngine) : sendToEngine(url, init);
}

async function sendToEngine(url, init) {
  const authed = await withAuth(init);
  // The request's source (a poller, an rpc channel: ocSource.mjs) may have only so many requests in flight: the rest wait in its own queue,
  // not in the pool's. The slot is held until the response is finished (the real transport releases it when the body is done; a test stub
  // is finished when its promise settles).
  const release = await acquireOcSlot({ signal: authed?.signal });
  if (ocTransport) {
    try {
      return await ocTransport(url, authed);
    } finally {
      release();
    }
  }
  return pooledOcRequest(url, authed, false, undefined, release);
}

// ---- reused-connection reset retry (GET / HEAD only) ----
function isReusedSocketReset(err, req, responded, method, signal) {
  return (
    req.reusedSocket === true &&
    !responded &&
    !signal?.aborted &&
    (method === "GET" || method === "HEAD") &&
    (err?.code === "ECONNRESET" || /socket hang up/i.test(String(err?.message ?? "")))
  );
}

const reuseResets = { retried: 0, failed: 0 };
let reuseResetTimer = null;

/** Test-only: the counters behind the `[oc] reused connection reset` line. */
export function _reuseResetStats() {
  return { ...reuseResets };
}

// Counts are kept in memory and reported as ONE line a minute while there is something to report (no per-request log). The timer
// is unref'd and stops itself after a quiet minute.
function noteReuseReset(kind) {
  reuseResets[kind] += 1;
  if (reuseResetTimer) return;
  reuseResetTimer = setInterval(() => {
    if (reuseResets.retried === 0 && reuseResets.failed === 0) {
      clearInterval(reuseResetTimer);
      reuseResetTimer = null;
      return;
    }
    console.log(`[oc] reused connection reset: retried ${reuseResets.retried}, failed ${reuseResets.failed} (last minute)`);
    reuseResets.retried = 0;
    reuseResets.failed = 0;
  }, 60_000);
  reuseResetTimer.unref?.();
}

function pooledOcRequest(url, init, retried = false, /** @type {http.Agent | false} */ agent = currentLane() === "interactive" ? interactiveAgent : ocAgent, release = null) {
  return new Promise((resolve, reject) => {
    const method = (init?.method ?? "GET").toString();
    /** @type {Record<string, string>} */
    const headers = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) headers[k] = String(v);
    }
    let responded = false;
    const req = http.request(url, { method, headers, agent, signal: init?.signal }, (msg) => {
      responded = true;
      msg.once("close", () => release?.()); // the socket is free again: so is the source's slot (ocSource.mjs)
      const body = new ReadableStream({
        start(controller) {
          msg.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
          msg.on("end", () => {
            try { controller.close(); } catch { /* already closed */ }
          });
          msg.on("error", (err) => {
            try { controller.error(err); } catch { /* already errored */ }
          });
        },
        cancel() {
          // Return the socket to the pool promptly when the body is discarded.
          msg.destroy();
        },
      });
      const status = msg.statusCode ?? 0;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(msg.headers)) {
        if (Array.isArray(v)) {
          for (const one of v) resHeaders.append(k, one);
        } else if (typeof v === "string") {
          resHeaders.set(k, v);
        }
      }
      const nullBody = status === 204 || status === 205 || status === 304;
      resolve(
        new Response(nullBody ? null : body, {
          status,
          statusText: msg.statusMessage ?? "",
          headers: resHeaders,
        }),
      );
    });
    req.on("error", (err) => {
      // opencode closes an idle keep-alive connection ~5 s after its last response; when this process's event loop lags, a
      // pooled socket whose close has not been processed yet is handed out and the request is reset (the race Node documents
      // for `request.reusedSocket`). Nothing reached opencode's handler, so an idempotent request is safe to send once more —
      // on a fresh connection (`agent: false`): the pool's other idle sockets may have been closed too. A reset on a FRESH
      // connection means opencode is down or dropping work: that still fails.
      if (!retried && isReusedSocketReset(err, req, responded, method, init?.signal)) {
        noteReuseReset("retried");
        pooledOcRequest(url, init, true, false, release).then(resolve, (second) => {
          noteReuseReset("failed");
          reject(second);
        });
        return;
      }
      release?.();
      reject(err);
    });
    const bodyInit = init?.body;
    if (bodyInit != null && method !== "GET" && method !== "HEAD") {
      req.write(bodyInit);
    }
    req.end();
  });
}

// Drain-and-discard a response body without reading its content. With a
// keep-alive pool, an UNCONSUMED body pins its socket open (undici won't
// return it to the pool until read/cancelled), defeating reuse and
// re-introducing the churn this fix removes. Every ocFetch caller that gets a
// Response but returns/throws WITHOUT reading the body must call this on the
// non-consuming exit. Safe on an already-consumed/bodyless Response.
export async function discardBody(res) {
  try {
    await res?.body?.cancel();
  } catch {
    /* already consumed / locked / errored */
  }
}

/**
 * Parse a single SSE text line into a JS object.
 * Returns null for comment lines (": …") and non-data lines.
 * Mirrors the per-line parsing inside opencode.ts's subscribeEvents gen().
 */
export function parseSseFrame(line) {
  if (!line.startsWith("data:")) return null;
  try {
    return JSON.parse(line.slice(5).trimStart());
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session → directory cache
// ---------------------------------------------------------------------------
//
// V2 session routes need no `?directory=` scope (the session id is global and
// there is ONE event stream), so this is only a lookup table for the callers
// that want a session's directory without a round trip (seat-retry sweep).
// There are no listeners, no per-directory streams and no readiness gate.

const sessionDirectoryCache = new Map();

export function rememberSessionDirectory(sessionId, directory) {
  if (!sessionId || typeof directory !== "string" || directory.length === 0) return;
  sessionDirectoryCache.set(sessionId, directory);
}

/** Test-only: reset cache between scenarios (also the fresh-chat marks below). */
export function _resetSessionDirectoryCache() {
  sessionDirectoryCache.clear();
  freshChats.clear();
}

// Chats this box created and nothing has been sent into yet. It is the ONLY positive evidence that a user message BEGAN a conversation: the prompt-origin
// store keeps rows for 90 days and a chat can predate recording, so "the earliest row we still hold" proves nothing (a chat resumed after 91 days, or one that
// began before recording, would read as new). In memory on purpose — a restart between a chat's creation and its first message just means that message is
// not claimed as a start. Bounded: a chat nobody ever writes into is evicted oldest-first.
const FRESH_CHATS_MAX = 2000;
const freshChats = new Set();
function markFreshChat(sessionId) {
  if (!sessionId) return;
  freshChats.delete(sessionId);
  freshChats.add(sessionId);
  while (freshChats.size > FRESH_CHATS_MAX) freshChats.delete(freshChats.values().next().value);
}
/** Anything about to be sent into a chat uses its freshness up; true when it was still fresh. */
const takeFreshChat = (sessionId) => freshChats.delete(sessionId);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The typed V2 client (opencodeClient.mjs): every request/response call below is
// one of its operations, run through `ocCall` over THIS file's transport (pooling,
// per-request auth, per-request base URL). A non-2xx throws
// `opencode <label> <status>: <body>` with `err.status` set so callers can tell a
// definitive refusal (4xx) from an unknown outcome (network / 5xx); a call that
// handles a refusal itself passes `onHttpError`. The SSE pump (`subscribeEvents`)
// is NOT a client call — the client has no replay or reconnect.
const { call: ocCall } = createOcClient({ send: (url, init) => ocFetch(url, init), resolveUrl: (pathAndQuery) => apiUrl(pathAndQuery) });

// The archive's mover (historyMover.mjs) talks to this box's OpenCode past the archive seam, which would answer for, or drop, the copy
// the mover just made.
const { call: engineCall } = createOcClient({ send: (url, init) => sendToEngine(url, init), resolveUrl: (pathAndQuery) => apiUrl(pathAndQuery) });

/** OpenCode's own record of a conversation, and its delete: no time limit, a delete cut off in the middle leaves subagents behind. */
export const archiveEngine = {
  info: (sessionId) => engineCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o)),
  async remove(sessionId) {
    let gone = false;
    await engineCall("deleteSession", (c, o) => c.session.remove({ sessionID: sessionId }, o), {
      ignoreBody: true,
      onHttpError: (f) => {
        if (f.status !== 404) throw statusError("deleteSession", f);
        gone = true;
      },
    });
    if (!gone) sessionDirectoryCache.delete(sessionId);
  },
};

// ---------------------------------------------------------------------------
// Session CRUD
// ---------------------------------------------------------------------------

// OpenCode 2.6.7 posts EVERY child session's reply into its parent as a `<background-result kind="subagent">` message, and wakes the parent
// (its session/execution/subagent-report.ts; 2.0.30 reported only the children its own `subagent` tool started). Manta's child sessions are
// tasks whose result the box posts itself, so each one carries OpenCode's own "quiet child" mark (its Code Mode agent marker, which names the
// session it is on: a subagent below that session inherits the metadata but not the mark, and still reports).
const QUIET_CHILD_KEY = "codemodeAgent";
const quietChildMark = (sessionId) => ({ childID: sessionId, structured: false, kind: "agent" });

/**
 * Give an existing Manta child session the quiet mark (tasks made before the upgrade). `marked`, or `skipped` (gone, not a child, already marked).
 * Throws when it can't be read or written.
 */
export async function quietChildSession(sessionId) {
  const read = await readSession(sessionId);
  if (read.state === "unknown") throw new Error(`could not read session ${sessionId}`);
  const s = /** @type {any} */ (read.state === "found" ? read.session : null);
  if (!s?.parentID || s.metadata?.[QUIET_CHILD_KEY]?.childID === sessionId) return "skipped";
  await writeQuietMark(s);
  return "marked";
}

// 2.6.7 takes a marked session for a script's worker: when another OpenCode service opens the history while a task is mid-turn, it rewrites
// the mark to `closed` and refuses every later message (409). The metadata write has no such check, so a Manta task (`metadata.manta`) is
// marked again. Returns false for anything else.
async function reopenClosedTask(sessionId) {
  const s = /** @type {any} */ (await readSession(sessionId)).session;
  const mark = s?.metadata?.[QUIET_CHILD_KEY];
  if (!s?.metadata?.manta || mark?.childID !== sessionId || !mark.closed) return false;
  await writeQuietMark(s);
  console.log(`[quiet-children] ${sessionId} was closed by OpenCode: marked again`);
  return true;
}

function writeQuietMark(s) {
  return ocCall("updateSession", (c, o) => c.session.update({ sessionID: s.id, metadata: { ...s.metadata, [QUIET_CHILD_KEY]: quietChildMark(s.id) } }, o), { ignoreBody: true });
}

/** Create a new session in the given directory with an optional title.
 *  `permission` is a Manta-spelled ruleset, `permissions` an already-V2 one (it wins); `model` is `{providerID, modelID, variant?}`.
 *  @param {{ directory: string, title?: string, permission?: Array<{ permission: string, pattern: string, action: "allow"|"deny"|"ask" }>, metadata?: object, signal?: AbortSignal, id?: string, parentID?: string, agent?: string, model?: { providerID: string, modelID: string, variant?: string }, permissions?: Array<{ action: string, resource: string, effect: "allow"|"deny"|"ask" }> }} opts
 *  @returns {Promise<{ id: string, title: string, directory: string, projectID: string }>}
 */
// opencode requires an ABSOLUTE directory: given `~/projects/x` it resolves
// the tilde against its own server cwd ($HOME), persisting the corrupt
// `/home/<user>/~/projects/x`. resolveProjectCwd-fed callers (/clear) pass tilde
// paths. The server runs ON the opencode host, so `expandTilde` from
// src/shared/paths.mjs expands against this process's own $HOME before
// opencode sees the path.
export async function createSession({ directory, title = "", permission, metadata, signal, id, parentID, agent, model, permissions }) {
  const absDir = expandTilde(directory);
  /** @type {{ -readonly [K in keyof import("@opencode/client").SessionCreateInput]: import("@opencode/client").SessionCreateInput[K] }} */
  const body = { location: { directory: absDir } };
  // A caller-minted id makes a create reconcilable after a lost response; a
  // parentID links the new session as a child (V2 places it at the parent's
  // location). `agent`/`model` are set explicitly so the session never falls
  // back to inheritance.
  if (id) body.id = id;
  if (parentID) {
    body.parentID = parentID;
    body.id ??= `ses_${randomUUID().replaceAll("-", "")}`; // the quiet mark names the session, so a child's id is always minted here
  }
  if (agent) body.agent = agent;
  if (model?.providerID && model?.modelID) {
    body.model = { providerID: model.providerID, id: model.modelID, ...(model.variant ? { variant: model.variant } : {}) };
  }
  // An empty title is left unset so V2 titles the session itself.
  if (title) body.title = title;
  // BET-418 §A: a background job is created with a permission ruleset so it
  // never asks once running. Callers still build the Manta ruleset
  // ({permission, pattern, action}, catch-all deny FIRST — V2 is last-match-
  // wins exactly like V1, verified on 2.0.30); V2 spells it
  // {action, resource, effect} with V2's own permission keys (shell, subagent…).
  if (Array.isArray(permission) && permission.length > 0) {
    body.permissions = permission.map((r) => ({
      action: permissionKeyToV2(String(r.permission)),
      resource: r.pattern === "**" ? "*" : String(r.pattern),
      effect: r.action,
    }));
  }
  // An already-V2 ruleset (a session's own `permissions`, copied verbatim to a
  // child) wins over the Manta-spelled one.
  if (Array.isArray(permissions) && permissions.length > 0) body.permissions = permissions;
  // A free-form `metadata` object stamped at
  // create — a session identity marker; it round-trips verbatim through
  // GET /api/session/{id}. Only plain objects are forwarded.
  if (metadata !== undefined) {
    if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("opencode createSession metadata must be a plain object");
    }
    body.metadata = metadata;
  }
  if (parentID) {
    // OpenCode copies the parent's metadata onto a child created without its own, so that copy is made here when the mark is added to it.
    let own = metadata;
    if (own === undefined) {
      const parent = await readSession(parentID, { signal });
      if (parent.state === "unknown") throw new Error(`could not read the parent session ${parentID}`);
      own = /** @type {any} */ (parent.state === "found" ? parent.session : null)?.metadata;
    }
    body.metadata = { ...own, [QUIET_CHILD_KEY]: quietChildMark(String(body.id)) };
  }
  // The numeric `err.status` (set by ocCall) lets callers distinguish a
  // DEFINITIVE rejection (4xx — nothing was created) from an unknown outcome
  // (network error, timeout, 5xx — the create may still have landed). The
  // binding service clears a reservation only on the former (P3a1 review blocker 1).
  const sess = sessionFromV2(await ocCall("createSession", (c, o) => c.session.create(body, o), { signal }));
  // Fall back to the EXPANDED dir, never the raw tilde (the bug we fixed).
  rememberSessionDirectory(sess.id, sess.directory || absDir);
  markFreshChat(sess.id);
  return sess;
}

/**
 * `POST /api/session/{id}/move {directory}` — re-point a session at another directory
 * of its project (a background job's child is created at its parent's location, then
 * moved into the job's worktree). V2 answers 204 and applies the move as an inbox item
 * at the session's next execution, so the session's own `directory` only changes once
 * its first turn starts; the cache is updated now because shell polling for that turn
 * must look in the new directory. `err.status` separates a definitive refusal (4xx)
 * from an unknown outcome.
 * @param {string} sessionId
 * @param {string} directory
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function moveSession(sessionId, directory, { signal } = {}) {
  const absDir = expandTilde(directory);
  await ocCall("moveSession", (c, o) => c.session.move({ sessionID: sessionId, directory: absDir }, o), { signal, ignoreBody: true });
  rememberSessionDirectory(sessionId, absDir);
  goneLocations.delete(sessionId); // the session lives in the new folder now: a folder that was gone before the move says nothing about it
}

// Part types the native iOS client does not need. `slim` drops them from the wire.
//
// The desktop renderer DOES render `reasoning` (ctrl+O) and `patch`/`file`
// parts, which is exactly why slim is OPT-IN and desktop never asks for it.
// Measured on a real 63-message session these are ~20% of the payload, decoded
// on-device and then dropped.
//
// `step-finish` is deliberately NOT here: it carries the provider's RAW finish
// reason (`reason`), which is the only source of the context-wall / tool-cutoff
// truncation kinds (`info.finish` is V2's normalised value), so the iOS turn
// footer needs it to show a truncation warning after a reload. It is tiny.
// `reasoning` stays dropped: iOS asks for an unslimmed transcript while its
// "Show reasoning & full output" switch is on (see ChatSessionStore).
const SLIM_DROP_PART_TYPES = new Set(["step-start", "reasoning", "snapshot"]);

/**
 * Shrink a transcript for a client that renders text, tool and step-finish parts.
 *
 * Two reductions, both lossless for such a client:
 *
 *  1. Drop the part types in SLIM_DROP_PART_TYPES. This is a DENY-list, not an
 *     allow-list, so a part type opencode adds later still reaches the client
 *     rather than silently vanishing.
 *  2. Drop `state.metadata.output` when it is byte-identical to `state.output`.
 *     opencode writes a tool's stdout to BOTH fields, and on a real session
 *     that duplicate alone was ~30% of the whole payload. `metadata.output` is
 *     the LIVE stream while a tool runs (`state.output` only exists once it
 *     completes), so it is dropped ONLY on the exact-match case — a running
 *     tool keeps its live text.
 *
 * Pure: takes and returns plain JSON, no I/O. The input is not mutated.
 * @param {any[]} messages
 */
export function slimTranscript(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((msg) => {
    const parts = Array.isArray(msg?.parts) ? msg.parts : null;
    if (!parts) return msg;
    const kept = [];
    for (const part of parts) {
      if (SLIM_DROP_PART_TYPES.has(part?.type)) continue;
      kept.push(stripDuplicateToolOutputPart(part));
    }
    return { ...msg, parts: kept };
  });
}

/** Strip a single message's byte-identical duplicate tool output — lossless.
 *  Only exact duplicates (metadata.output === state.output) are removed; the
 *  renderer's `resolveToolOutput` prefers `state.output`, so the live text is
 *  preserved. Applied to EVERY transcript for every client (listMessages and
 *  the single-message splice getMessage both run it), independent of the
 *  iOS-only `slim` option. Does not mutate the input. */
export function stripDuplicateToolOutput(message) {
  if (!message || !Array.isArray(message.parts)) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    const next = stripDuplicateToolOutputPart(part);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? { ...message, parts } : message;
}

/** Drop a tool part's duplicated stdout. Returns the part unchanged otherwise. */
function stripDuplicateToolOutputPart(part) {
  const state = part?.state;
  const metadata = state?.metadata;
  if (!metadata || typeof metadata !== "object") return part;
  if (typeof metadata.output !== "string") return part;
  if (metadata.output !== state.output) return part;
  const { output: _dropped, ...restMetadata } = metadata;
  return { ...part, state: { ...state, metadata: restMetadata } };
}

// V2 returns the timeline NEWEST-first in pages of at most 200 records.
const TIMELINE_PAGE = 200;
// A runaway guard, not a feature: 200 × 50 = 10,000 records.
const TIMELINE_MAX_PAGES = 50;

const isConversation = (m) => m?.type === "user" || m?.type === "assistant" || (m?.type === "compaction" && m?.status === "completed");

/**
 * Read a session's V2 timeline and return it CHRONOLOGICALLY. `limit` is the
 * number of CONVERSATION records wanted (the tail): the timeline also holds
 * idle / agent-switch records that are not messages, so pages are read until
 * enough conversation records have been seen.
 * @param {string} sessionId
 * `meta.exhausted` is set true when the whole history was read (no older page left).
 * @param {{ limit?: number|null, meta?: {exhausted?: boolean}, signal?: AbortSignal }} [opts] `signal` cancels the request (a read a caller gave up on
 *   must not keep holding one of the pool's sockets).
 */
async function readTimeline(sessionId, { limit, meta, signal } = {}) {
  const desc = [];
  if (meta) meta.exhausted = false;
  let convo = 0;
  let cursor = null;
  for (let page = 0; page < TIMELINE_MAX_PAGES; page++) {
    const body = await ocCall(
      "listMessages",
      (c, o) => c.message.list(cursor ? { sessionID: sessionId, cursor, limit: TIMELINE_PAGE } : { sessionID: sessionId, order: "desc", limit: TIMELINE_PAGE }, o),
      { signal, onHttpError: (f) => { throw plainError("listMessages", f); } },
    );
    const rows = Array.isArray(body?.data) ? body.data : [];
    for (const m of rows) {
      desc.push(m);
      if (isConversation(m)) convo++;
    }
    cursor = body?.cursor?.next ?? null;
    if (!cursor || rows.length === 0) {
      if (meta) meta.exhausted = true;
      break;
    }
    if (limit != null && convo >= limit) break;
  }
  return desc.reverse();
}

/** A running shell tool's live stdout lives behind GET /api/shell/{id}/output — pull it into `metadata.output` so a refetch keeps the tail. */
async function hydrateRunningShells(messages, sessionId) {
  const jobs = [];
  let directory;
  const dirOf = async () => (directory ??= cachedSessionDirectory(sessionId) ?? (await getSessionInfo(sessionId))?.directory ?? "");
  for (const m of messages) {
    for (const p of m.parts ?? []) {
      const id = p?.type === "tool" && p.state?.status === "running" ? p.state.metadata?.shellID : null;
      if (typeof id === "string" && id) {
        jobs.push(
          dirOf()
            .then((dir) => readShellOutput({ shellID: id, cursor: 0, directory: dir, sessionId }))
            .then((out) => {
              if (typeof out?.output === "string") p.state.metadata = { ...p.state.metadata, output: out.output };
            })
            .catch(() => {}),
        );
      }
    }
  }
  await Promise.all(jobs);
  return messages;
}

/**
 * One web search through OpenCode's own provider (`POST /api/websearch`, location-scoped; the default provider the user selected). Used by
 * Settings → Research sources → Test on the web row — an agent's `websearch` TOOL goes through the plugin's guard instead. Returns
 * `[{ url, title?, content?, time }]`; throws on a transport / HTTP error (the caller turns it into a sentence).
 */
export async function webSearch({ query, directory, signal = AbortSignal.timeout(30_000) }) {
  const body = await ocCall("webSearch", (c, o) => c.websearch.query({ query, ...(directory ? { location: { directory } } : {}) }, o), { signal });
  const results = body?.data?.results ?? body?.results;
  return Array.isArray(results) ? results : [];
}

/** The session's directory (cache first, one lookup on a miss); undefined when unknown. */
async function directoryForTitles(sessionId, signal) {
  return cachedSessionDirectory(sessionId) ?? (await getSessionInfo(sessionId, signal))?.directory ?? undefined;
}

/** How many extra conversation records a `view` fetch reads before its window (WS11 D11 "Window edges"). */
export const RUN_LOOKBACK = 40;

/** The canonical window a run-ledger rebuild reads: the 100-message tail PLUS the lookback, so a turn's first run keeps its true id. */
export const REBUILD_WINDOW = 100 + RUN_LOOKBACK;
export const listMessagesForRebuild = (sessionId) => listMessages(sessionId, { limit: REBUILD_WINDOW, client: true }); // it feeds the live run summaries

/** Fetch a session's message transcript, in the `{info, parts}[]` shape every client reads.
 *
 *  @param {string} sessionId
 *  @param {{limit?: number, client?: boolean, slim?: boolean, view?: boolean, running?: boolean, ledger?: object|null, signal?: AbortSignal, handoffMessage?: object|null}} [opts]
 *    signal — cancels the transcript requests (the timeline pages and the session lookup) once it aborts.
 *    client — this read goes to a client: the calls no chat shows are left out (hiddenAsk.mjs).
 *    limit — return only the most recent N messages (the TAIL, chronological).
 *      Omit for the whole history (the desktop's "Load earlier" / refetches).
 *    view  — add `message.view` (turn footer, truncation — WS11 D8; more per step): what the transcript MEANS,
 *      decided here so no client carries its own copy of the rules. `running` (the interpreter's, set by the caller)
 *      withholds the footer of the in-flight turn.
 *    slim  — additionally drop parts the iOS client never renders (opt-in;
 *      mobile only). Duplicate tool stdout is ALWAYS stripped for every
 *      client regardless of `slim` (see stripDuplicateToolOutput).
 */
export async function listMessages(sessionId, opts = {}) {
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : null;
  // A run can begin before the window: with `view`, read RUN_LOOKBACK extra records so it keeps its true id and owner.
  const wantView = opts.view === true;
  const meta = {};
  const signal = opts.signal;
  const timeline = await readTimeline(sessionId, { limit: limit != null && wantView ? limit + RUN_LOOKBACK : limit, meta, signal });
  const read = mapTimeline(timeline, { sessionID: sessionId, directory: await directoryForTitles(sessionId, signal) });
  signal?.throwIfAborted();
  const { messages: all, ids: hiddenIn } = opts.client === true ? withoutHiddenCalls(read) : { messages: read, ids: new Set() };
  let mapped = limit != null && all.length > limit ? all.slice(all.length - limit) : all;
  const context = wantView && mapped.length < all.length ? all : null;
  await hydrateRunningShells(mapped, sessionId);
  mapped = stampOrigins(stampCommandOrigins(mapped, commandCorrelator.originOf));
  const stripped = mapped.map(stripDuplicateToolOutput);
  // The view is computed over the FULL parts (a truncation reads the step-finish part), then slim may drop parts.
  const viewed = wantView
    ? annotateView(stripped, {
        running: opts.running === true,
        ledger: opts.ledger ?? null,
        runContext: context ? context.map(stripDuplicateToolOutput) : null,
        runContextOpen: meta.exhausted !== true,
        handoffMessage: opts.handoffMessage ?? null,
      })
    : stripped;
  const shown = withoutHiddenTurnFooters(viewed, hiddenIn);
  return opts.slim ? slimTranscript(shown) : shown;
}

const isMessageRecord = (m) => isConversation(m) || (m?.type === "synthetic" && m?.metadata?.source === "subagent");

/**
 * The messages AFTER a bookmark, oldest first, at most `max` of them (knowledge capture's catch-up). Pages the timeline
 * newest-first and stops at the bookmark, keeping a rolling buffer of the OLDEST `max` messages after it: newer ones stay
 * unread for a later call, which starts from a later bookmark. Never reads past the 10,000-record ceiling.
 *
 * @param {string} sessionId
 * @param {{ after?: {at:number, id:string}|null, max?: number, includeRecords?: boolean }} [opts]  `after` = the bookmark (a message's `time.created` and id)
 * @returns {Promise<{ messages: any[], hasMore: boolean, olderNotRead: boolean }>} `hasMore`: newer messages than the returned
 *   ones exist; `olderNotRead`: the record ceiling was hit before the bookmark was reached (the span's start is unknown)
 */
export async function listMessagesSince(sessionId, { after = null, max = 2000, includeRecords = false } = {}) {
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : 2000;
  const isAfter = (r) => {
    if (!after) return true;
    const at = Number(r?.time?.created) || 0;
    return at > after.at || (at === after.at && String(r.id) > String(after.id));
  };
  let buf = []; // newest first, only records after the bookmark
  let count = 0; // message records in buf
  let hasMore = false;
  let reached = false;
  let cursor = null;
  for (let page = 0; page < TIMELINE_MAX_PAGES && !reached; page++) {
    const body = await ocCall(
      "listMessagesSince",
      (c, o) => c.message.list(cursor ? { sessionID: sessionId, cursor, limit: TIMELINE_PAGE } : { sessionID: sessionId, order: "desc", limit: TIMELINE_PAGE }, o),
      { onHttpError: (f) => { throw plainError("listMessagesSince", f); } },
    );
    const rows = Array.isArray(body?.data) ? body.data : [];
    for (const r of rows) {
      if (isMessageRecord(r) && !isAfter(r)) {
        reached = true;
        break; // newest first: everything after this one is older still
      }
      if (!isMessageRecord(r) && !isAfter(r)) continue;
      buf.push(r);
      if (isMessageRecord(r)) count++;
    }
    if (count > cap) {
      let drop = count - cap;
      let n = 0;
      while (n < buf.length && drop > 0) {
        if (isMessageRecord(buf[n])) drop--;
        n++;
      }
      buf = buf.slice(n);
      count = cap;
      hasMore = true;
    }
    cursor = body?.cursor?.next ?? null;
    if (!cursor || rows.length === 0) {
      reached = true; // the start of the timeline: nothing older to find
      break;
    }
  }
  const chronological = buf.reverse();
  const messages = mapTimeline(chronological, { sessionID: sessionId, directory: await directoryForTitles(sessionId) });
  return { messages, hasMore, olderNotRead: !reached, ...(includeRecords ? { records: chronological.map((r) => ({ id: r.id, type: r.type, createdAt: r.time?.created, toolCallIds: r.type === "assistant" ? (r.content ?? []).filter((c) => c.type === "tool").map((c) => c.id) : [] })) } : {}) };
}

/** Fetch a single message by id (GET /api/session/{id}/message/{messageID}).
 *  Returns null on miss/error so the caller can fall back to a full refetch.
 *  @param {string} sessionId
 *  @param {string} messageId
 *  @param {{view?: boolean, client?: boolean, ledger?: object|null, handoffMessage?: object|null}} [opts]
 */
export async function getMessage(sessionId, messageId, opts = {}) {
  try {
    const record = await ocCall("getMessage", (c, o) => c.session.message.get({ sessionID: sessionId, messageID: messageId }, o), { onHttpError: () => null });
    if (record === null) return null;
    const [mapped] = stampOrigins(stampCommandOrigins(await hydrateRunningShells(mapTimeline(record ? [record] : [], { sessionID: sessionId, directory: await directoryForTitles(sessionId) }), sessionId), commandCorrelator.originOf));
    if (!mapped) return null;
    const whole = stripDuplicateToolOutput(mapped);
    const stripped = opts?.client === true ? withoutHiddenCalls([whole]).messages[0] : whole;
    return opts?.view === true ? annotateSingle(stripped, { ledger: opts.ledger ?? null, handoffMessage: opts.handoffMessage ?? null }) : stripped;
  } catch {
    return null;
  }
}

/**
 * Does a message exist? A STRICT read for decisions that must tell "not there" from "couldn't ask" (`getMessage` answers null
 * for both): `GET /api/session/{id}/message/{messageID}` — 2xx `found`, 404 `missing`, anything else (another status, a
 * network failure, a timeout) `unknown`. The record itself is not mapped or returned.
 * @param {string} sessionId
 * @param {string} messageId
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<{ state: "found" | "missing" | "unknown" }>}
 */
export async function readMessageStrict(sessionId, messageId, { signal } = {}) {
  if (!sessionId || !messageId) return { state: "unknown" };
  try {
    /** @type {{ state: "missing" | "unknown" } | undefined} */
    let refused;
    await ocCall("readMessageStrict", (c, o) => c.session.message.get({ sessionID: sessionId, messageID: messageId }, o), {
      signal,
      ignoreBody: true, // a 2xx is `found` even when the record can't be decoded
      onHttpError: (f) => {
        refused = f.status === 404 ? { state: "missing" } : { state: "unknown" };
      },
    });
    return refused ?? { state: "found" };
  } catch {
    return { state: "unknown" };
  }
}

// BET-1270 6c: transport-level refusals (a non-2xx on the prompt POST itself)
// carry the provider's Retry-After, but surface to the box as a THROWN error
// rather than a `session.error` stream event — so the Retry-After never
// reaches providerHealth and every rate-limit clamps to the 2-min floor. Record
// the transport refusal per-session at the point it is read, so the opencode
// pump's session.error enrichment can attach its retryAfterMs when the matching
// session.error arrives (a model-level 429 that streams via SSE carries no
// header). Best-effort bridge; nothing here is awaited.
const _transportRefusalBySession = new Map(); // sessionId -> { httpStatus, retryAfterMs? }

/**
 * Read + clear a session's most recent transport-level refusal. The pump calls
 * this while enriching a `session.error` for the same session, so the
 * Retry-After read at the prompt boundary reaches providerHealth / the Accounts
 * row. Returns undefined when there is no (or no more) recorded refusal.
 * @param {string} [sessionId]
 * @returns {{ httpStatus?: number, retryAfterMs?: number }|undefined}
 */
export function getAndClearSessionRefusal(sessionId) {
  if (!sessionId) return undefined;
  const r = _transportRefusalBySession.get(sessionId);
  if (r) _transportRefusalBySession.delete(sessionId);
  return r;
}

// Slash-command origin correlation (commandOrigins.mjs). The default is an
// in-memory instance so a bare import never touches state; index.mjs installs
// the durable one with setCommandCorrelator().
let commandCorrelator = createCommandCorrelator({ origins: createOriginStore() });

/** Install the (durable) command correlator. index.mjs, at boot. */
export function setCommandCorrelator(c) {
  commandCorrelator = c;
}
/** The active correlator — the pump feeds it enqueues / idles / disconnects. */
export function getCommandCorrelator() {
  return commandCorrelator;
}

// Prompt-origin record (promptOrigins.mjs, shared-knowledge §9.2). Null until
// index.mjs installs the durable store, so a bare import never touches state;
// with no store nothing is recorded, which reads as "not user-authored".
let promptOrigins = null;
let requestObserver = null;
/** Bookkeeping only: never changes delivery/model/permissions or owns a send. */
export function setRequestObserver(observer) { requestObserver = observer; }
// Topics (consolidated work, phase 3a): the one hook that records which topic a person's message belongs to, called at the chokepoint BEFORE the
// message is posted. With a `topicId` its failure is the send's failure (nothing is posted); without one it is bookkeeping and only logged.
let topicSendHook = null;
export function setTopicSendHook(hook) { topicSendHook = hook ?? null; }
// The reader of side chats (asks/reader): told of each accepted message of the user's. None until index.mjs installs it.
let askReader = null;
export function setAskReader(reader) { askReader = reader ?? null; }
async function observeRequest(method, fact) {
  try { await requestObserver?.[method]?.(fact); }
  catch (e) {
    console.warn("[opencode] request bookkeeping failed:", e?.code ?? "unavailable");
    // The send remains independent, but a failed metadata write must also
    // invalidate the tracking read, including when SQLite cannot write an error.
    requestObserver?.onError?.(fact, e);
  }
}

/**
 * Install the durable prompt-origin store (or null). index.mjs, at boot. Besides `record`, a store may carry `isBusy(sessionId) → boolean|null`:
 * is that session running right now (null: not known). It is read BEFORE a user prompt is sent (the send itself makes the session run) and
 * recorded with the prompt, so the project summaries can tell a message into a working session from one after it finished.
 */
export function setPromptOrigins(store) {
  promptOrigins = store ?? null;
}

/** `info.origin` onto the transcript's background user messages (promptOriginWire.mjs); a box with no origin store sends none. */
const stampOrigins = (messages) => stampPromptOrigins(messages, typeof promptOrigins?.getRecords === "function" ? (ids) => promptOrigins.getRecords(ids) : null);

/**
 * THE one place manta-server POSTs `/api/session/{id}/prompt`. It always sends a
 * message id (the caller's, else a freshly minted `msg_…`) and records it in
 * "our prompt ids" BEFORE the request, which is what lets the command
 * correlator tell a command's user message from ours. A definitive 4xx drops
 * the id again (it never reached the inbox). commandOrigins.test.mjs fails if a
 * session-prompt call appears anywhere else in src/server.
 *
 * `origin` (default "unknown") is recorded with the message id (§9.2) — but only
 * AFTER opencode answered 2xx, and never for a caller-chosen id that already
 * exists in the session (an existing assistant message must not become
 * "user-authored" by re-posting its id; an id we cannot check is not recorded
 * either). It is a server-set input: only callers inside manta-server pass it.
 * @param {string} sessionId
 * @param {{ text: string, id?: string, files?: any[], agents?: any[], skills?: any[], delivery?: "steer"|"queue" }} body
 * `sourceRef` is the id of the sender of a background prompt (a schedule job, hook, cap job, session, routine, tracker item), recorded beside the origin.
 * `typed` is the text as its sender wrote it, when `body.text` also names saved files.
 * @param {{ typed?: string, signal?: AbortSignal, origin?: string, sourceRef?: string, topicId?: string, cardAnswer?: boolean, idCheck?: Promise<{ state: "found" | "missing" | "unknown" }> }} [opts]
 * @returns {Promise<import("./opencodeClient.mjs").HttpFailure|null>} null once accepted; the refusal (a non-2xx) otherwise
 */
async function postPrompt(sessionId, body, { typed = body.text, signal, origin = "unknown", sourceRef, idCheck, topicId, cardAnswer } = {}) {
  // Was the session running when the user sent this? Read before the request: a steer / queue delivery only exists while it runs; an
  // idle send takes the store's own view (null = not known, nothing is claimed). Only a user prompt carries it.
  let busy;
  if (origin === "user" && promptOrigins) {
    try {
      busy = body.delivery ? true : (promptOrigins.isBusy?.(sessionId) ?? (promptOrigins.isBusy ? null : undefined));
    } catch {
      busy = null;
    }
  }
  // Was this the first thing ever sent into a chat this box created? Taken (used up) BEFORE the request, so two sends racing can't both claim it;
  // given back only when opencode definitively refused the message (4xx). Any other origin's prompt uses it up too: the owner's next message then
  // goes into a chat that already has work in it.
  const wasFresh = takeFreshChat(sessionId);
  const callerChoseId = typeof body.id === "string" && body.id !== "";
  const id = callerChoseId ? body.id : mintPromptId();
  if (topicSendHook && origin === "user") {
    try {
      await topicSendHook({ sessionId, messageId: id, topicId: topicId ?? null, origin, ...(cardAnswer ? { cardAnswer } : {}) });
    } catch (e) {
      if (topicId) throw e;
      console.warn("[opencode] topic bookkeeping failed:", e?.message ?? e);
    }
  }
  // Only a `user` origin is evidence, so only it needs the check: can that id already exist? A minted id cannot; a
  // caller's might. Checked BEFORE the send (afterwards it always exists) — `idCheck` lets the caller start it
  // alongside other work (see sendPrompt); otherwise it runs here.
  let mayRecord = true;
  if (promptOrigins && callerChoseId && origin === "user") mayRecord = ((await (idCheck ?? readMessageStrict(sessionId, id, { signal }))).state === "missing");
  const requestFact = { sessionId, messageId: id, text: typed, origin, mayRecord };
  await observeRequest("beforePrompt", requestFact);
  commandCorrelator.registerPromptId(sessionId, id);
  // (A transport failure / abort throws past here with the id still registered:
  // the server may have accepted it after all.)
  /** @type {import("./opencodeClient.mjs").HttpFailure|null} */
  let refused = null;
  const send = () => {
    refused = null;
    return ocCall("postPrompt", (c, o) => c.session.prompt({ ...body, sessionID: sessionId, id }, o), {
      signal,
      ignoreBody: true,
      onHttpError: (f) => {
        refused = f;
      },
    });
  };
  try {
    await send();
    if (refused?.status === 409 && (await reopenClosedTask(sessionId))) await send();
  } catch (e) {
    await observeRequest("afterPrompt", { ...requestFact, outcome: "unknown" });
    throw e;
  }
  if (refused && refused.status >= 400 && refused.status < 500) {
    commandCorrelator.unregisterPromptId(sessionId, id);
    if (wasFresh) markFreshChat(sessionId);
  }
  if (!refused && mayRecord) {
    try {
      promptOrigins?.record({ messageID: id, sessionID: sessionId, origin, ...(sourceRef ? { sourceRef } : {}), ...(busy !== undefined ? { busy } : {}), ...(wasFresh && origin === "user" ? { fresh: true } : {}) });
    } catch (e) {
      // Recording is evidence bookkeeping: a failure must never fail the user's (already accepted) message.
      console.warn("[opencode] could not record the prompt origin:", e?.message ?? e);
    }
  }
  await observeRequest("afterPrompt", { ...requestFact, outcome: !refused ? "accepted" : refused.status >= 400 && refused.status < 500 ? "refused" : "unknown" });
  // Not awaited: the reading is queued and a send is never delayed or refused by it.
  if (!refused && mayRecord && (origin === "user" || sourceRef === USER_COMMAND_REF) && sourceRef !== CARD_DISMISSED_REF) askReader?.noteAccepted({ sessionId, messageId: id, text: typed });
  return refused;
}

const DEFAULT_AGENT = "build";
const normVariant = (v) => (typeof v === "string" && v && v !== "default" ? v : "default");

/**
 * V2 keeps the model and the agent on the SESSION (the prompt body has neither
 * field) and every POST adds a record to the timeline, so a prompt that names
 * a model/agent first reads the session and only switches what differs.
 * An omitted agent after a plan-mode turn means "back to build" — V1's
 * per-prompt agent was never sticky, V2's is.
 * @param {string} sessionId
 * @param {{ model?: { providerID: string, modelID: string, variant?: string }, agent?: string, signal?: AbortSignal }} controls
 */
export async function syncSessionControls(sessionId, { model, agent, signal }) {
  let info;
  try {
    info = sessionFromV2(await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), { signal }));
  } catch (e) {
    if (e?.status === 404) throw e;
    info = null; // can't read it — set what was asked and let the prompt decide
  }
  const wantAgent = agent ?? (isPlanAgent(info?.agent) ? DEFAULT_AGENT : null);
  if (wantAgent && (info?.agent ?? DEFAULT_AGENT) !== wantAgent) {
    await ocCall("setAgent", (c, o) => c.session.switchAgent({ sessionID: sessionId, agent: wantAgent }, o), { signal, ignoreBody: true });
  }
  if (model?.providerID && model?.modelID) {
    const cur = info?.model;
    if (!cur || cur.providerID !== model.providerID || cur.id !== model.modelID || normVariant(cur.variant) !== normVariant(model.variant)) {
      await ocCall(
        "setModel",
        (c, o) =>
          c.session.switchModel(
            { sessionID: sessionId, model: { providerID: model.providerID, id: model.modelID, ...(model.variant ? { variant: model.variant } : {}) } },
            o,
          ),
        { signal, ignoreBody: true },
      );
    }
  }
}

/**
 * What the model that will answer takes (`model`, else the session's own), or null when that can't be told.
 * @param {string} sessionId
 * @param {{ providerID?: string, modelID?: string }} [model]
 * @param {AbortSignal} [signal]
 */
async function readModelInputs(sessionId, model, signal) {
  let { providerID, modelID } = model ?? {};
  if (!providerID || !modelID) {
    try {
      const info = sessionFromV2(await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), { signal }));
      ({ providerID, id: modelID } = info?.model ?? {});
    } catch (e) {
      console.warn(`[attachments] couldn't read the model of ${sessionId}: ${e?.message ?? e}`);
      return null;
    }
  }
  const { all } = await getProviders();
  const input = all?.find((p) => p.id === providerID)?.models?.[modelID]?.capabilities?.input;
  return input?.length ? input : null;
}

/**
 * `files` to attach, and the `saved` ones that don't go inside the message and are only named (promptAttachments.mjs).
 * @param {string} sessionId
 * @param {any[]} [attachments]
 * @param {{ model?: { providerID?: string, modelID?: string }, signal?: AbortSignal }} [opts]
 */
async function fileInputs(sessionId, attachments, { model, signal } = {}) {
  const { inline, saved } = await splitPromptAttachments(attachments, { sessionId, modelInputs: () => readModelInputs(sessionId, model, signal) });
  return { saved, files: inline.map((a) => ({ uri: `file://${a.remotePath}`, ...(a.filename ? { name: a.filename } : {}) })) };
}

/**
 * Send a user message (POST /api/session/{id}/prompt — enqueues into the
 * session inbox and returns immediately; the response streams via the event
 * stream). The model/agent are session state in V2 (see syncSessionControls).
 *
 * `messageID` is the caller-supplied identity:
 * opencode persists it verbatim as the user message id (V2 also treats it as an
 * idempotency key — re-posting the same id never enqueues twice), readable back
 * via getMessage/listMessages — the delivery receipt.
 *
 * `signal` bounds the call through the ACTUAL transport. Aborting the
 * client request does NOT prove the server didn't accept; the admission layer
 * classifies an abort as uncertainty (unknown), never a refusal.
 *
 * `delivery` ("steer" | "queue") is passed through when given. A set `delivery`
 * means "join the RUNNING turn": the model/agent sync is skipped entirely so a
 * steered message can never switch the session's model or agent mid-turn
 * (unset = an ordinary idle send, which syncs them as before).
 *
 * `origin` (default "unknown", see promptOrigins.mjs) is who authored the
 * message; only the `opencode:prompt` RPC handler passes "user".
 *
 * `topicId` (a person's send into one of a project chat's topics) is recorded by the topic hook BEFORE the post (setTopicSendHook).
 *
 * @param {{ sessionId: string, text: string, model?: { providerID: string, modelID: string, variant?: string }, agent?: string, attachments?: Array<{ remotePath: string, mime: string, filename?: string }>, mentions?: Array<{ name: string, source: { value: string, start: number, end: number } }>, skills?: Array<{ id: string, value: string, start: number, end: number }>, messageID?: string, delivery?: "steer"|"queue", origin?: string, sourceRef?: string, topicId?: string, spoken?: { noteId: string, recordedAt: number, said?: string }, cardAnswer?: boolean, metadata?: object, signal?: AbortSignal }} opts
 */
export async function sendPrompt({ sessionId, text, model, agent, attachments, mentions, skills, messageID, delivery, origin, sourceRef, topicId, spoken, cardAnswer, metadata, signal }) {
  // The user-origin id check (see postPrompt) runs alongside the session-controls sync, not after it.
  const idCheck = promptOrigins && messageID && origin === "user" ? readMessageStrict(sessionId, messageID, { signal }) : undefined;
  if (!delivery) await syncSessionControls(sessionId, { model, agent, signal });
  const sent = await fileInputs(sessionId, attachments, { model: delivery ? undefined : model, signal });
  const body = { text: withAttachedFiles(text, sent.saved) };
  // the model is told a message was spoken inside the message itself: one removed while it waits takes that with it
  const files = spoken ? [...sent.files, spokenNoteFile(spokenNoteText({ text: spoken.said ?? text, recordedAt: spoken.recordedAt }))] : sent.files;
  if (files.length) body.files = files;
  if (mentions?.length) {
    body.agents = mentions.map((m) => ({
      name: m.name,
      mention: { start: m.source.start, end: m.source.end, text: m.source.value },
    }));
  }
  if (skills?.length) {
    body.skills = skills.map((s) => ({ id: s.id, mention: { start: s.start, end: s.end, text: s.value } }));
  }
  if (messageID) body.id = messageID;
  if (delivery) body.delivery = delivery;
  if (metadata || spoken) body.metadata = { ...metadata, ...(spoken ? { spoken: { noteId: spoken.noteId, recordedAt: spoken.recordedAt } } : {}) };

  const refused = await postPrompt(sessionId, body, { typed: text, signal, origin, sourceRef, cardAnswer, idCheck, topicId: typeof topicId === "string" && topicId ? topicId : undefined });
  if (refused) {
    const err = /** @type {Error & { status?: number, retryAfterMs?: number }} */ (new Error(`opencode sendPrompt ${refused.status}: ${refused.text}`));
    // Mirror the usage-meter HTTP error shape (usageAdapters/httpError.mjs):
    // carry the real status + Retry-After so the provider-refusal path can
    // tell 402 (out of credit) from 429 (rate limited) from 5xx (broken)
    // without string-matching the body (BET-1230).
    err.status = refused.status;
    const retryAfterMs = parseRetryAfterMs(refused.headers?.get?.("retry-after"));
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
    // BET-1270 6c: stash the transport Retry-After for the session so the pump
    // can attach it to the matching session.error (see getAndClearSessionRefusal).
    _transportRefusalBySession.set(sessionId, {
      httpStatus: refused.status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    throw err;
  }
}

const MAX_BOX_ABORTS = 500;
const boxAborts = new Map(); // sessionId → when this box last interrupted it on its own

/** When the box itself (never the user's Stop) last interrupted this session, since manta-server started. opencode reports both as asked for. */
export const boxAbortedAt = (sessionId) => boxAborts.get(sessionId);

/**
 * Abort the running generation for a session (idempotent — interrupting an
 * idle session answers `{interrupted:false}`). P3a2 blocker 2: an optional
 * `{ signal }` bounds the call (the admission layer classifies a deadline hit
 * as an UNCERTAIN abort — the server may still process it, so the caller keeps
 * its barrier until a definitive response). V2 reports the stop as its own
 * `session.execution.interrupted` event, surfaced to clients as `aborted`.
 *
 * Always bounded: a task's Stop waits for this under the box-wide jobs lock, so an OpenCode that accepts
 * the call and never answers it would hold up every launch. The limit rejects like any other failure.
 * @param {string} sessionId
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function abortSession(sessionId, { signal = AbortSignal.timeout(8000) } = {}) {
  boxAborts.delete(sessionId); // re-inserted last, so the cap drops the oldest
  boxAborts.set(sessionId, Date.now());
  if (boxAborts.size > MAX_BOX_ABORTS) boxAborts.delete(boxAborts.keys().next().value);
  await ocCall("abortSession", (c, o) => c.session.interrupt({ sessionID: sessionId, resume: false }, o), { signal, ignoreBody: true });
}

/**
 * Interrupt with an explicit resume policy. `resume:true` is the USER's Stop:
 * V2 ends the turn, then runs pending STEERING input while queued prompts stay
 * parked. Every internal caller (seat retry, delegate pause, usage
 * stop) keeps `abortSession` (resume=false).
 * @param {string} sessionId
 * @param {{ resume?: boolean, signal?: AbortSignal }} [opts]
 */
export async function interruptSession(sessionId, { resume = false, signal } = {}) {
  await ocCall("interruptSession", (c, o) => c.session.interrupt({ sessionID: sessionId, resume: !!resume }, o), { signal, ignoreBody: true });
}

/**
 * The session's raw V2 inbox (`GET /api/session/{id}/inbox`): durable enqueued
 * work not yet delivered, oldest first — user, synthetic, compaction and move
 * items. The stream interpreter maps and filters it; nothing else reads it.
 * @param {string} sessionId
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<any[]>}
 */
export async function listInbox(sessionId, { signal } = {}) {
  const data = await ocCall("listInbox", (c, o) => c.session.inbox.list({ sessionID: sessionId }, o), { signal });
  return Array.isArray(data) ? data : [];
}

/** `DELETE /api/session/{id}/inbox/{inboxID}` — a 204 whether or not the item was still pending (the interpreter decides the outcome from events).
 *  @param {string} sessionId @param {string} inboxId @param {{ signal?: AbortSignal }} [opts] */
export async function cancelInboxItem(sessionId, inboxId, { signal } = {}) {
  await ocCall("cancelInboxItem", (c, o) => c.session.inbox.cancel({ sessionID: sessionId, inboxID: inboxId }, o), { signal, ignoreBody: true });
}

/** `PATCH /api/session/{id}/inbox/{inboxID} {delivery}` — switch a pending item between steer and queue (N1). The interpreter decides the outcome from events.
 *  @param {string} sessionId @param {string} inboxId @param {"steer"|"queue"} delivery @param {{ signal?: AbortSignal }} [opts] */
export async function setInboxDelivery(sessionId, inboxId, delivery, { signal } = {}) {
  await ocCall("setInboxDelivery", (c, o) => c.session.inbox.update({ sessionID: sessionId, inboxID: inboxId, delivery }, o), { signal, ignoreBody: true });
}

/**
 * The set of sessions with a turn in flight: GET /api/session/active → `{[sessionId]: {type:"running"}}`. An answer of another shape reads as
 * nobody, except with `strict`: then it throws, for a caller that must not take "couldn't tell" for "nobody".
 */
async function readActive({ timeoutMs = 8000, strict = false } = {}) {
  const data = await ocCall("session/active", (c, o) => c.session.active(o), {
    signal: AbortSignal.timeout(timeoutMs),
    onHttpError: (f) => {
      throw plainError("session/active", f);
    },
  });
  const map = Boolean(data) && typeof data === "object" && !Array.isArray(data);
  if (strict && !(map && Object.entries(data).every(([id, run]) => id.startsWith("ses_") && typeof run?.type === "string"))) {
    throw new Error("opencode session/active: unexpected answer");
  }
  if (!remote) return map ? data : {};
  return { ...(map ? data : {}), ...Object.fromEntries(remote.running().map((id) => [id, { type: "running" }])) };
}

/** Ids of every session with a turn in flight right now (GET /api/session/active). Throws on failure.
 *  `timeoutMs`: how long the read may take, queue wait included (default 8 s; a backstop sweep that has nobody waiting on it may allow more).
 *  `strict`: also throws on an answer that isn't the map of running sessions.
 *  @param {{ timeoutMs?: number, strict?: boolean }} [opts] */
export async function listActiveSessionIds({ timeoutMs, strict } = {}) {
  return Object.keys(await readActive({ timeoutMs, strict }));
}

/**
 * A running shell's output from `cursor` on (V2 pushes no per-chunk event):
 * `GET /api/shell/{id}/output?cursor=N` → only the bytes after N.
 * Shell resources are LOCATION-scoped: without the session's directory the
 * route answers 404 (ShellNotFound) for a shell that exists.
 * A command of a remote session is read where it runs, and no answer from there throws: it is never "gone" or empty.
 * @param {{ shellID: string, cursor?: number, directory?: string, sessionId?: string }} a  `sessionId`: the session that runs it
 * @returns {Promise<{ output: string, cursor: number, truncated: boolean }|null>} null once the shell is gone
 */
export async function readShellOutput({ shellID, cursor = 0, directory, sessionId }) {
  const elsewhere = remote?.owns(sessionId) === true;
  const read = () => ocCall(
    "readShellOutput",
    (c, o) => c.shell.output({ id: shellID, cursor: Math.max(0, cursor | 0), ...(directory ? { location: { directory } } : {}) }, o),
    {
      signal: AbortSignal.timeout(8000),
      onHttpError: (f) => {
        if (f.status === 404 && !elsewhere) return null;
        throw plainError("readShellOutput", f);
      },
    },
  );
  const body = await (elsewhere ? onMachineOfSession.run(true, read) : read());
  if (body === null) return null;
  const data = body?.data;
  if (elsewhere && typeof data?.output !== "string") throw new Error("opencode readShellOutput: the task machine sent no output");
  return data && typeof data.output === "string"
    ? { output: data.output, cursor: Number.isFinite(data.cursor) ? data.cursor : cursor, truncated: data.truncated === true }
    : null;
}

/**
 * The commands OpenCode lists as running for a folder: `GET /api/shell?location[directory]=<dir>` ("Exited commands are not included").
 * The list is per FOLDER, not per session; each entry carries `metadata.sessionID` of the session whose `shell` tool started it (the pinned
 * 2.0.30 binary was probed: docs/superpowers/specs/2026-12-05-honest-trials-job-ends-guidance.opencode-check.md).
 * Throws on a failed request or an answer that is not a list, so a caller never reads "nothing running" from a failure.
 * @param {{ directory: string, timeoutMs?: number }} a
 * @returns {Promise<{ id: string|null, status: string|null, command: string, sessionID: string|null, startedAt: number|null }[]>}
 */
export async function listRunningShells({ directory, timeoutMs = 4000 }) {
  if (typeof directory !== "string" || directory === "") throw new Error("listRunningShells: directory required");
  const body = await ocCall("listRunningShells", (c, o) => c.shell.list({ location: { directory } }, o), {
    signal: AbortSignal.timeout(timeoutMs),
    onHttpError: (f) => {
      if (locationNotFoundDirectory(f)) return { data: [] }; // the folder is gone (a removed worktree): nothing runs in it
      throw plainError("listRunningShells", f);
    },
  });
  if (!Array.isArray(body?.data)) throw new Error("opencode listRunningShells: unexpected answer");
  const elsewhere = remote ? (await remote.pending({ strict: true, signal: AbortSignal.timeout(timeoutMs) })).commands : [];
  // Only those of a session known to be in this folder: one whose folder is unknown would show under every folder asked.
  // An id this box's own list has is not a machine's to name.
  const own = new Set(body.data.map((s) => s?.id));
  const here = elsewhere.filter((s) => !own.has(s?.id) && sessionDirectoryCache.get(s?.metadata?.sessionID) === directory);
  return [...body.data, ...here].map((s) => ({
    id: typeof s?.id === "string" ? s.id : null,
    status: typeof s?.status === "string" ? s.status : null,
    command: typeof s?.command === "string" ? s.command : "",
    sessionID: typeof s?.metadata?.sessionID === "string" ? s.metadata.sessionID : null,
    startedAt: Number.isFinite(s?.time?.started) ? s.time.started : null,
  }));
}

/** `DELETE /api/shell/{id}`: end a running command, its whole process group included. A 204 also when it is already gone.
 *  `sessionId`: the session that runs it. */
export async function removeShell({ id, directory, sessionId, timeoutMs = 8000 }) {
  // This box's opencode doesn't have it and would answer "gone", which reads as stopped.
  if (remote?.owns(sessionId)) throw new Error("This command runs on a task machine, so it can't be stopped on its own. Stopping the task stops it.");
  await ocCall("removeShell", (c, o) => c.shell.remove({ id, location: { directory } }, o), {
    signal: AbortSignal.timeout(timeoutMs),
    ignoreBody: true,
    onHttpError: (f) => {
      if (f.status !== 404) throw plainError("removeShell", f);
    },
  });
}

// ---- loaded folders ("locations"): what the idle-folder unloader reads and does (locationUnload.mjs) ----

const locationInput = (ref) => ({ location: { directory: ref.directory, ...(ref.workspaceID ? { workspace: ref.workspaceID } : {}) } });

/** One of the reads below: the body, or a throw carrying `status` (a caller never reads "nothing there" from a failure). */
async function readStrict(label, read) {
  return ocCall(label, read, { signal: AbortSignal.timeout(8000) });
}

async function readList(label, read) {
  const body = await readStrict(label, read);
  const list = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(list)) throw new Error(`opencode ${label}: unexpected answer`);
  return list;
}

/** The folders opencode has loaded, as its own references (`GET /api/debug/location`). */
export async function listLoadedLocations() {
  return readList("listLocations", (c, o) => c.debug.location.list(o));
}

/** Unload one folder (`DELETE /api/debug/location`), named by opencode's own reference. Short: our writes to the folder wait for it. */
export async function unloadLocation(ref) {
  await ocCall("unloadLocation", (c, o) => c.debug.location.evict(locationInput(ref), o), { signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS) });
}

/** The folder opencode answers for when a request names none. */
export async function defaultLocationDirectory() {
  const body = await readStrict("defaultLocation", (c, o) => c.location.get(undefined, o));
  if (typeof body?.directory !== "string" || !body.directory) throw new Error("opencode defaultLocation: unexpected answer");
  return body.directory;
}

/** Is a command (background ones included) or a terminal running in the folder? Unloading it would kill them. */
export async function hasRunningProcess(ref) {
  const shells = await readList("listShells", (c, o) => c.shell.list(locationInput(ref), o));
  if (shells.length > 0) return true; // the list holds running commands only
  const ptys = await readList("listPtys", (c, o) => c.pty.list(locationInput(ref), o));
  return ptys.some((p) => p?.status !== "exited");
}

/** Does a question or a permission request wait in the folder? Unloading it would cancel them. */
export async function hasPendingAsk(ref) {
  const forms = await readList("listLocationForms", (c, o) => c.form.list(locationInput(ref), o));
  if (forms.length > 0) return true;
  return (await readList("listLocationPermissions", (c, o) => c.permission.request.list(locationInput(ref), o))).length > 0;
}

/** Ask opencode for a session's real status. Throws on non-2xx / network error
 *  so callers can leave their state untouched.
 *  @param {string} sessionId
 *  @returns {Promise<"busy"|"retry"|"idle">}
 */
export async function getSessionStatus(sessionId) {
  const active = await readActive();
  return active[sessionId] ? "busy" : "idle";
}

/** Every running session as `{[sessionId]: {type:"busy"}}` (an idle session is
 *  simply absent). `directory` is required for API compatibility but V2's
 *  running set is global, so the result is narrowed to sessions this server
 *  knows to live there when it can. A V2 retry is visible only as a stream
 *  event (`retry` frame / `session.status` retry), never in this map.
 *  @param {string} directory  absolute project directory
 */
export async function listSessionStatuses(directory) {
  if (typeof directory !== "string" || directory.length === 0) throw new Error("listSessionStatuses: directory required");
  const active = await readActive();
  const out = {};
  for (const id of Object.keys(active)) {
    const dir = sessionDirectoryCache.get(id);
    if (dir === undefined || dir === directory) out[id] = { type: "busy" };
  }
  return out;
}

/** Distinct directories of the sessions this server knows (the session→directory
 *  cache). `include(sessionId)` narrows it to the sessions that matter to the caller. */
export function knownSessionDirectories(include) {
  const out = new Set();
  for (const [sessionId, dir] of sessionDirectoryCache) {
    if (!include || include(sessionId)) out.add(dir);
  }
  return [...out];
}

/** The cached directory of a session, or null (never fetches). */
export function cachedSessionDirectory(sessionId) {
  return sessionDirectoryCache.get(sessionId) ?? null;
}

/** List sessions, newest first, optionally scoped to a project directory.
 *  Pages are followed up to 500 sessions (V1 capped at 100).
 *  @param {string} [directory]
 *  @param {{ signal?: AbortSignal }} [opts]
 */
export async function listSessions(directory, { signal } = {}) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const body = await ocCall(
      "listSessions",
      (c, o) => c.session.list({ limit: 100, ...(directory ? { directory } : {}), ...(cursor ? { cursor } : {}) }, o),
      { signal, onHttpError: (f) => { throw plainError("listSessions", f); } },
    );
    for (const s of Array.isArray(body?.data) ? body.data : []) {
      const mapped = sessionFromV2(s);
      rememberSessionDirectory(mapped.id, mapped.directory);
      out.push(mapped);
    }
    cursor = body?.cursor?.next ?? null;
    if (!cursor || !Array.isArray(body?.data) || body.data.length < 100) break;
  }
  return out;
}

/** Pages `listSessionsSince` will follow before it gives up: 2000 × 100 = 200 000 sessions, far beyond any 35-day window. */
export const SESSIONS_SINCE_MAX_PAGES = 2000;

/** Times one page of `listSessionsSince` is retried after a transient failure (so 4 attempts), with the delay doubling from `retryDelayMs`: 250, 500, 1000 ms. */
const SESSIONS_SINCE_PAGE_RETRIES = 3;
const TRANSIENT_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT"]);

/** A dropped connection or an opencode that answered 502/503 for a moment: worth asking the same page again. */
function isTransientPageError(e) {
  for (let err = e, depth = 0; err && depth < 4; err = err.cause, depth++) {
    if (TRANSIENT_NETWORK_CODES.has(err.code) || /socket hang up/i.test(String(err.message))) return true;
    if (err.httpStatus === 502 || err.httpStatus === 503) return true;
  }
  return false;
}

/**
 * Every session updated at or after `sinceMs`, newest update first, children and helper sessions included (the caller filters).
 * opencode's session list is ordered by `time.updated` (its page cursor is anchored on the last session's id and update time), so the walk
 * follows the cursor until the first session older than `sinceMs` and stops there: nothing further down can be newer. Unlike `listSessions`
 * (the 500 newest, which on a busy box is a couple of days) it covers the whole window; it THROWS when the window is not reached within
 * `SESSIONS_SINCE_MAX_PAGES` pages, never returning a silently short list. A session with no update time can't be placed and is kept.
 * A 35-day walk is ~130 requests, so one page that hits a dropped connection (ECONNRESET, socket hang up, ETIMEDOUT) or a 502/503 is asked
 * again from the same cursor up to `SESSIONS_SINCE_PAGE_RETRIES` times; once those are used up the error is thrown as it came.
 * @param {number} sinceMs  epoch milliseconds
 * @param {{ signal?: AbortSignal, retryDelayMs?: number }} [opts]  `retryDelayMs`: the first retry's delay (doubles each time; default 250)
 */
export async function listSessionsSince(sinceMs, { signal, retryDelayMs = 250 } = {}) {
  if (!Number.isFinite(sinceMs)) throw new Error("listSessionsSince: a start time is required");
  const out = [];
  let cursor = null;
  for (let page = 0; page < SESSIONS_SINCE_MAX_PAGES; page++) {
    let body;
    for (let attempt = 0; ; attempt++) {
      try {
        body = await ocCall(
          "listSessionsSince",
          (c, o) => c.session.list({ limit: 100, ...(cursor ? { cursor } : { order: "desc" }) }, o),
          { signal, onHttpError: (f) => { throw Object.assign(plainError("listSessionsSince", f), { httpStatus: f.status }); } },
        );
        break;
      } catch (e) {
        if (attempt >= SESSIONS_SINCE_PAGE_RETRIES || signal?.aborted || !isTransientPageError(e)) throw e;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** attempt));
      }
    }
    const data = Array.isArray(body?.data) ? body.data : [];
    for (const s of data) {
      const updated = s?.time?.updated;
      if (typeof updated === "number" && updated < sinceMs) return out;
      const mapped = sessionFromV2(s);
      rememberSessionDirectory(mapped.id, mapped.directory);
      out.push(mapped);
    }
    cursor = body?.cursor?.next ?? null;
    if (!cursor || data.length < 100) return out; // a short page is the last one
  }
  throw new Error(`listSessionsSince: the sessions since ${new Date(sinceMs).toISOString()} didn't end within ${SESSIONS_SINCE_MAX_PAGES} pages`);
}

/** One session record, mapped; null on miss/error. */
/**
 * A session's parent, with the three outcomes kept apart (getSessionInfo collapses the last two into null):
 * `ok` (parentID null = a root), `not-found` (the session was deleted), `error` (could not be determined).
 * @returns {Promise<{status:"ok", parentID: string|null}|{status:"not-found"}|{status:"error"}>}
 */
export async function getSessionParent(sessionId) {
  const NOT_FOUND = Symbol("not-found");
  try {
    const record = await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), {
      signal: AbortSignal.timeout(8000),
      onHttpError: (f) => {
        if (f.status === 404) return NOT_FOUND;
        throw plainError("getSession", f);
      },
    });
    if (record === NOT_FOUND) return { status: "not-found" };
    if (!record || typeof record !== "object") return { status: "error" };
    const parent = record.parentID ?? record.parentId;
    return { status: "ok", parentID: typeof parent === "string" && parent.length > 0 ? parent : null };
  } catch {
    return { status: "error" };
  }
}

async function getSessionInfo(sessionId, signal) {
  try {
    const record = await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), { signal, onHttpError: () => null });
    if (record === null) return null;
    const s = sessionFromV2(record);
    if (s?.id) rememberSessionDirectory(s.id, s.directory);
    return s;
  } catch {
    return null;
  }
}

/**
 * Read a single session's active `agent` field (BET-949). Used to seed the
 * plan-mode toggle from a session already set to plan, so the chip matches the
 * agent the next turn will actually run. Null when absent / unknown / error.
 *
 * @param {string} sessionId
 * @returns {Promise<string | null>}
 */
export async function getSessionAgent(sessionId) {
  const s = await getSessionInfo(sessionId);
  return typeof s?.agent === "string" && s.agent.length > 0 ? s.agent : null;
}

/**
 * A session's working directory, as opencode recorded it at creation. Used to
 * resolve (and confine) a plan file path server-side. Null when unknown.
 *
 * @param {string} sessionId
 * @returns {Promise<string | null>}
 */
export async function getSessionDirectory(sessionId) {
  const dir = (await getSessionInfo(sessionId))?.directory?.trim() ?? "";
  return dir.length > 0 ? dir : null;
}

/**
 * Does this opencode session still exist?
 *
 *   true   — 200, the session is alive
 *   false  — 404, the session is genuinely gone (the ONLY negative)
 *   true   — anything else (5xx, network error): best-effort "assume alive",
 *            so a transient opencode blip never orphans a healthy job (a false
 *            "gone" stops a delegated job). Only a definitive 404 is destructive.
 *
 * @param {string} sessionId
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<boolean>}
 */
export async function sessionExists(sessionId, { signal } = {}) {
  if (!sessionId) return false;
  try {
    let exists = true;
    await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), {
      signal,
      onHttpError: (f) => {
        exists = f.status !== 404;
      },
    });
    return exists;
  } catch {
    return true; // transient failure — never treat as "gone"
  }
}

/**
 * Read one session record with an EXPLICIT three-state outcome. Callers that
 * need the distinction sessionExists collapses read it here:
 * only a definitive 404 proves absence; anything else is "unknown" and must
 * never be read as "gone". Returns the FULL record (including `metadata`) so
 * callers can verify an identity marker stamped at create.
 *
 * @param {string} sessionId
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<{ state: "found", session: object } | { state: "missing" } | { state: "unknown" }>}
 */
export async function readSession(sessionId, { signal } = {}) {
  // Opencode refuses an id that does not start with "ses" as malformed (400), which reads as "unknown", so a stored id of
  // that shape (a test fixture that leaked into a store) was re-asked forever. It can never name a session: "missing", no request.
  if (typeof sessionId !== "string" || !sessionId.startsWith("ses")) return { state: "missing" };
  try {
    /** @type {{ state: "missing" } | { state: "unknown" } | undefined} */
    let refused;
    const record = await ocCall("getSession", (c, o) => c.session.get({ sessionID: sessionId }, o), {
      signal,
      onHttpError: (f) => {
        refused = f.status === 404 ? { state: "missing" } : { state: "unknown" };
      },
    });
    return refused ?? { state: "found", session: sessionFromV2(record) };
  } catch {
    return { state: "unknown" };
  }
}

/**
 * The direct children of a session (`GET /api/session?parentID=…`), mapped.
 * Throws on a non-2xx / network error: "no children" and "couldn't ask" must
 * never be confused by a caller deciding whether work is finished.
 * @param {string} parentId
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<any[]>}
 */
export async function listChildSessions(parentId, { signal } = {}) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const body = await ocCall(
      "listChildSessions",
      (c, o) => c.session.list({ parentID: parentId, limit: 100, ...(cursor ? { cursor } : {}) }, o),
      { signal, onHttpError: (f) => { throw plainError("listChildSessions", f); } },
    );
    const rows = Array.isArray(body?.data) ? body.data : [];
    for (const s of rows) {
      const mapped = sessionFromV2(s);
      rememberSessionDirectory(mapped.id, mapped.directory);
      out.push(mapped);
    }
    cursor = body?.cursor?.next ?? null;
    if (!cursor || rows.length < 100) break;
  }
  return out;
}

/**
 * A session's RAW V2 timeline records, chronological (nothing mapped or
 * dropped): job-completion evidence needs the `synthetic` records and the
 * `subagent` tool blocks that the message mapper hides or reshapes. `type`
 * narrows server-side ("synthetic", "assistant", "user", …). Throws on failure.
 * @param {string} sessionId
 * @param {{ type?: string, signal?: AbortSignal, maxPages?: number, limit?: number }} [opts] `maxPages` bounds the read to the NEWEST
 *   `maxPages` pages (a page is `limit` records, at most `TIMELINE_PAGE`); the result is still chronological
 * @returns {Promise<any[]>}
 */
export async function listRawTimeline(sessionId, { type, signal, maxPages = TIMELINE_MAX_PAGES, limit = TIMELINE_PAGE } = {}) {
  const desc = [];
  let cursor = null;
  for (let page = 0; page < Math.min(TIMELINE_MAX_PAGES, Math.max(1, maxPages)); page++) {
    const body = await ocCall(
      "listRawTimeline",
      (c, o) =>
        c.message.list(
          { sessionID: sessionId, limit: Math.min(TIMELINE_PAGE, Math.max(1, limit | 0)), ...(cursor ? { cursor } : { order: "desc" }), ...(type ? { type: /** @type {any} */ (type) } : {}) },
          o,
        ),
      { signal, onHttpError: (f) => { throw plainError("listRawTimeline", f); } },
    );
    const rows = Array.isArray(body?.data) ? body.data : [];
    desc.push(...rows);
    cursor = body?.cursor?.next ?? null;
    if (!cursor || rows.length === 0) break;
  }
  return desc.reverse();
}

/**
 * How a session's newest turns ended, from its `idle` records (`{ outcome: "succeeded"|"failed"|"interrupted", error?, time }`): one small read of
 * the newest 20 timeline records, never the whole transcript. `{ outcome, error (the stream's shape), at, succeededAt }` of the newest end, `succeededAt` being the newest
 * normal one among them (null: none in the window), or null when the session has no end yet. Throws on failure.
 * @param {string} sessionId
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function readLastTurnEnd(sessionId, { signal } = {}) {
  // (the API's `type` filter has no "idle": the newest page is read and the idle records picked out of it)
  const read = () => listRawTimeline(sessionId, { maxPages: 1, limit: 20, signal });
  const rows = await read();
  if (!isUnfinishedReply(rows.at(-1))) return lastTurnEndOf(rows);
  // An unfinished reply is a turn still running, or one a killed OpenCode left behind: only OpenCode says which (a failed read throws).
  if ((await listActiveSessionIds({ strict: true })).includes(sessionId)) return lastTurnEndOf(rows);
  return lastTurnEndOf(await read(), { running: false }); // (read again: it may have ended in between)
}

const isUnfinishedReply = (r) => r?.type === "assistant" && !r.error && !r.time?.completed && Number.isFinite(r.time?.created);

/** `readLastTurnEnd` over a session's newest records, oldest first. `running: false`: OpenCode said no turn of it runs. Pure.
 * @param {any[]} records @param {{ running?: boolean }} [options] */
export function lastTurnEndOf(records, { running } = {}) {
  const ends = records.filter((r) => r?.type === "idle" && Number.isFinite(r.time?.created) && typeof r.outcome === "string");
  const ok = [...ends].reverse().find((r) => r.outcome === "succeeded");
  const succeededAt = ok ? ok.time.created : null;
  // A turn cut by a restart of OpenCode leaves no idle record: only its reply, ended as aborted, with nothing after it.
  const tail = records.at(-1);
  if (tail?.type === "assistant" && tail.error?.type === "aborted" && Number.isFinite(tail.time?.created)) {
    return { outcome: "interrupted", at: tail.time.completed ?? tail.time.created, succeededAt };
  }
  // A killed OpenCode leaves the reply without even that. Its start is the time: a Stop the user pressed during it still covers it.
  if (running === false && isUnfinishedReply(tail)) return { outcome: "interrupted", at: tail.time.created, succeededAt };
  const last = ends[ends.length - 1];
  if (!last) return null;
  return { outcome: last.outcome, ...(last.error ? { error: errorFromV2(last.error) } : {}), at: last.time.created, succeededAt };
}

/**
 * How the first turn that ended at or after `since` ended: `{ outcome }`, `outcome: null` when none has. null when it can't
 * be told because the newest page doesn't reach back past `since`.
 * @param {string} sessionId
 * @param {number} since
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function readFirstTurnEndSince(sessionId, since, { signal } = {}) {
  const rows = await listRawTimeline(sessionId, { maxPages: 1, signal });
  if (!rows.some((r) => r?.time?.created < since)) return null;
  const end = rows.find((r) => r?.type === "idle" && r.time?.created >= since && typeof r.outcome === "string");
  return { outcome: end?.outcome ?? null };
}

/**
 * `POST /api/session/{id}/synthetic` — durable synthetic input (N7: a finished
 * job's result, posted to its parent). The explicit `id` makes a retry after an
 * uncertain response admit once. `err.status` carries a refusal (404 = the
 * parent session is gone).
 * @param {string} sessionId
 * @param {{ id: string, text: string, description?: string, metadata?: any, delivery?: "steer"|"queue", resume?: boolean }} body
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function postSynthetic(sessionId, body, { signal } = {}) {
  await ocCall("postSynthetic", (c, o) => c.session.synthetic({ ...body, sessionID: sessionId }, o), { signal, ignoreBody: true });
}

/**
 * Fork a session (copies history up to — not including — messageID into a new session).
 * @param {{ sessionId: string, messageID?: string }} opts
 */
export async function forkSession({ sessionId, messageID }) {
  const data = await ocCall("forkSession", (c, o) => c.session.fork({ sessionID: sessionId, ...(messageID ? { before: messageID } : {}) }, o));
  // `data` is the NEW session's record (`fork.sessionID` names the parent).
  const sess = sessionFromV2(data);
  rememberSessionDirectory(sess.id, sess.directory || cachedSessionDirectory(sessionId));
  return sess;
}

/** Summarize a session in-place to free context.
 *  @param {string} sessionId
 */
export async function compactSession(sessionId) {
  await ocCall("compactSession", (c, o) => c.session.compact({ sessionID: sessionId }, o), { ignoreBody: true });
}

// BET-1356: the background-compaction one-liner's "before → after" figure.
// opencode's compact/summarize endpoint returns no token count (its success
// body is just `true`), so the post-compaction context (`afterTokens`) has to
// be measured from the retained history. `estimateMessageListTokens` is the
// PURE estimate (chars of every text-bearing value ÷ 4, the same ~4
// chars/token heuristic opencode's own compaction retention uses);
// `measureSessionContextTokens` is the I/O wrapper that fetches the session's
// messages post-compaction and hands them to it. Degrades to null so the
// renderer falls back to the no-count wording rather than a wrong number.

/**
 * PURE. Estimate a session's context-token footprint from its message list.
 * Sums the characters of every text-bearing STRING value in the messages
 * (part text, tool inputs/outputs, etc.) and applies a 4 chars/token heuristic
 * — matching how opencode estimates context for its own compaction retention
 * (Token.estimate over the serialized messages). Structural keys (type/role/id/
 * status/index/timestamps) are not content and are skipped, so they add no
 * per-message noise, and the compaction summary's large `tokens.input` (a
 * number) never inflates the "after" figure. Input-robust: any shape degrades
 * to a sane number, never throws.
 * @param {unknown[]} [messages] opencode SessionV1.WithParts list
 * @returns {number} estimated context tokens (0 for empty/missing)
 */
const NON_CONTENT_KEYS = new Set(["type", "role", "id", "status", "index"]);

export function estimateMessageListTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  const acc = { chars: 0 };
  for (const m of messages) {
    if (m && typeof m === "object") collectTextChars(m, acc);
  }
  return Math.ceil(acc.chars / 4);
}

function isNonContentKey(key) {
  if (NON_CONTENT_KEYS.has(key)) return true;
  const lower = String(key).toLowerCase();
  return lower === "id" || lower.endsWith("id") || lower === "created" || lower === "completed" || lower === "started";
}

function collectTextChars(node, acc) {
  if (Array.isArray(node)) {
    for (const v of node) collectTextChars(v, acc);
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, v] of Object.entries(node)) {
      if (isNonContentKey(key)) continue;
      collectTextChars(v, acc);
    }
    return;
  }
  if (typeof node === "string" && node.length > 0) {
    acc.chars += node.length;
  }
}

/** I/O. Measure a session's current (post-compaction) context tokens, best
 *  effort — returns null when the session can't be read so callers fall back
 *  to the no-count wording. @param {string} sessionId @returns {Promise<number|null>}
 */
export async function measureSessionContextTokens(sessionId) {
  try {
    const messages = await listMessages(sessionId);
    return estimateMessageListTokens(messages);
  } catch {
    return null;
  }
}

/** Delete a session and its messages on the opencode server.
 *  Named deleteSessionRaw to distinguish from any local session cleanup.
 *  @param {string} sessionId
 */
export async function deleteSessionRaw(sessionId) {
  sessionDirectoryCache.delete(sessionId);
  await ocCall("deleteSession", (c, o) => c.session.remove({ sessionID: sessionId }, o), { ignoreBody: true });
}

// ---------------------------------------------------------------------------
// One-shot text generation (auto-rename, constraint extraction, condensed handoff)
// ---------------------------------------------------------------------------
//
// V1 had no one-shot completion endpoint, so a hidden session was created,
// prompted, polled and deleted. V2 has `POST /api/experimental/generate/text`
// ({prompt, model?} → {data:{text}}): no session, nothing to clean up. Without
// a model V2 falls back to its own default (the free tier, which refuses calls
// from outside opencode), so the CALLER always names the model: the Summary
// model, or the conversation's own. There is deliberately no "cheapest model on
// the box" picker any more — the user can see and change which model reads their
// conversation (src/server/summaryModel.mjs).

/** @param {any} model @returns {{ providerID: string, id: string, variant?: string }|null} */
function generateModelRef(model) {
  const id = model?.id ?? model?.modelID;
  return model?.providerID && id ? { providerID: model.providerID, id, ...(model.variant ? { variant: model.variant } : {}) } : null;
}

/**
 * Generate text from a prompt with no session, on an EXPLICIT model. THROWS (with
 * `err.status` on a refusal) so the caller can tell "the model returned nothing"
 * from "couldn't ask" and say why. 60 s unless the caller's signal is sooner.
 *
 * @param {{ instruction?: string, model?: { providerID: string, id?: string, modelID?: string, variant?: string }|null, signal?: AbortSignal }} [a]
 * @returns {Promise<string>}
 */
export async function generateTextStrict({ instruction, model, signal } = {}) {
  const ref = generateModelRef(model);
  if (!ref) throw Object.assign(new Error("no model given"), { status: 400 });
  const timeout = AbortSignal.timeout(60_000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (SESSION_SIGNED_PROVIDERS.has(ref.providerID)) return generateInHiddenSession({ instruction: /** @type {string} */ (instruction), ref, signal: bounded });
  const data = await ocCall(
    "generate",
    (c, o) => c.generate.text({ prompt: /** @type {string} */ (instruction), model: ref }, o),
    { signal: bounded },
  );
  return typeof data?.text === "string" ? data.text : "";
}

/**
 * Providers whose requests are signed by the `manta-claude-max` plugin's `http.request` hook (seat routing, the Claude Code identity).
 * That hook only runs for requests OpenCode makes ON BEHALF OF A SESSION; `POST /api/experimental/generate` calls the model client
 * directly, so the plugin never sees it and OpenCode signs with its OWN stored Anthropic credential — on a seat box a stale, revoked
 * one ("OAuth access token has been revoked", measured on the live box while chat turns on the same model worked). Anthropic
 * one-shots of the hooked providers (Anthropic, OpenAI) therefore go through a session.
 */
const SESSION_SIGNED_PROVIDERS = new Set(["anthropic", "openai"]);

/**
 * A one-shot on a hidden, empty, tool-less session pinned to `ref`, answered by `POST /api/session/{id}/generate` (transient text, adds
 * nothing to the history), then deleted. The request goes through the same hooks as a chat turn, so the plugin picks the seat and signs
 * it. Marked internal (no job / window adopts it) and recorded as an internal session like every other helper session. THROWS like
 * generateTextStrict (`err.status` on a refusal); the hidden session is deleted either way.
 *
 * @param {{ instruction: string, ref: { providerID: string, id: string, variant?: string }, signal: AbortSignal }} a
 */
async function generateInHiddenSession({ instruction, ref, signal }) {
  const finishCreation = beginInternalSession();
  let sid = null;
  try {
    try {
      const created = await createSession({
        directory: "~",
        title: "manta-oneshot",
        metadata: withInternalMarker(),
        permissions: [...DENY_ALL_TOOLS],
        model: { providerID: ref.providerID, modelID: ref.id, variant: ref.variant },
        signal,
      });
      sid = created?.id ?? null;
    } finally {
      // releases the provenance barrier even when the create failed (sid null = nothing to record)
      await finishCreation(sid).catch(() => {});
    }
    if (!sid) throw Object.assign(new Error("opencode createSession returned no session"), { status: 502 });
    return await generateInSession(sid, instruction, { signal });
  } finally {
    if (sid) await deleteSessionRaw(sid).catch(() => {});
  }
}

/**
 * Generate text from a prompt with no session, on an explicit model. Returns the
 * RAW text; "" on any failure/timeout (or when no model is given — the call is
 * never left to opencode's own default) so a caller can skip rather than error.
 *
 * @param {{ instruction?: string, model?: { providerID: string, id?: string, modelID?: string }|null, signal?: AbortSignal }} [a]
 */
export async function generateText({ instruction, model, signal } = {}) {
  if (!generateModelRef(model)) return "";
  try {
    return await generateTextStrict({ instruction, model, signal: signal ?? AbortSignal.timeout(30_000) });
  } catch {
    return "";
  }
}

/**
 * The model a session last answered with (its newest assistant message that names
 * one), or null. The fallback writer for titles / instruction extraction when no
 * Summary model is set — the model the user already chose for this conversation.
 * @param {string} sessionId
 * @returns {Promise<{ providerID: string, modelID: string }|null>}
 */
export async function lastUsedModel(sessionId) {
  try {
    return await lastUsedModelStrict(sessionId);
  } catch {
    /* unreadable → no fallback */
  }
  return null;
}

/** `lastUsedModel` for a caller that must tell "no reply yet" (null) from "couldn't read the history" (throws). */
export async function lastUsedModelStrict(sessionId) {
  return newestAnswerModel(await readRecentOrAll({ listMessages }, sessionId, newestAnswerModel));
}

/** @param {any[]} messages oldest first */
function newestAnswerModel(messages) {
  for (let i = (Array.isArray(messages) ? messages.length : 0) - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (info?.role === "assistant" && info.providerID && info.modelID) return { providerID: info.providerID, modelID: info.modelID };
  }
  return null;
}

/**
 * The session-scoped one-shot behind `/btw` (`POST /api/session/{id}/generate`):
 * answers `prompt` with the session's FULL history in context and adds nothing to
 * it (verified live). Used by auto-handoff to write the handoff text. Unlike
 * generateText this THROWS (with `err.status` on a refusal) — the caller must
 * tell "the model returned nothing" from "couldn't ask".
 * @param {string} sessionId
 * @param {string} prompt
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<string>}
 */
export async function generateInSession(sessionId, prompt, { signal } = {}) {
  const data = await ocCall("sessionGenerate", (c, o) => c.session.generate({ sessionID: sessionId, prompt }, o), { signal });
  return typeof data?.text === "string" ? data.text : "";
}

// Auto-rename: generate a 1-2 word title. Returns the RAW model reply; the
// renderer sanitizes it. "" on failure so the caller skips the rename.
export function generateSessionTitle({ instruction, model }) {
  return generateText({ instruction, model });
}

/**
 * The cheap one-shot call used by the optimizer's constraint extraction: run a
 * short instruction, return the RAW text ("" on any failure). Kept under its
 * old name for its callers; there is no throwaway session any more.
 *
 * @param {{ instruction: string, model?: { providerID: string, id?: string, modelID?: string }|null }} a
 * @returns {Promise<string>}
 */
export async function runThrowawayAgent({ instruction, model }) {
  return generateText({ instruction, model });
}

// The session ruleset of a tool-less one-shot (V2 spelling; the last matching rule wins, so this beats the agent's own allows).
const DENY_ALL_TOOLS = Object.freeze([Object.freeze({ action: "*", resource: "*", effect: "deny" })]);

// How long a one-shot waits for opencode to create its session. 10 s was too short on a loaded box: 12 of the 14 background
// transport errors in 1.5 days were this wait running out (#62).
export const SESSION_CREATE_TIMEOUT_MS = 30_000;

/**
 * The THROWAWAY-SESSION synchronous mechanism: create a hidden session in
 * `directory`, prompt it (optionally on a given agent with a routed model)
 * with an `instruction`, poll the assistant reply from the transcript for up to
 * ~`maxAttempts * pollIntervalMs`, then delete the session. Returns
 * `{ text, sid }`; `text` is "" on any failure/timeout so a caller can skip
 * rather than error.
 *
 * Unlike generateText this runs a REAL session (an agent, tools, a pinned
 * model), which the background model runner's sessions (BET-1378) and the W8
 * health probes need — so it stays. It is the ONE create→prompt→poll→read→
 * delete primitive; a second copy must not be built.
 *
 * `onCreated(sid)` (optional) is awaited right AFTER create and BEFORE the
 * prompt is sent, so a caller that must track the session while it runs (the
 * runner's `activeEphemeral` set, BET-1378) can record it before the model
 * starts, and clean it up in its own finally around this call.
 *
 * Parameters (one options object):
 *   directory       absolute session directory
 *   instruction     the prompt text
 *   agent           agent to run on (default: the "title" agent)
 *   model           structured { providerID, modelID, variant? } to pin (null/absent → box default)
 *   title           creation title tag for the hidden session
 *   pollIntervalMs  ms between message-list polls (default 1000)
 *   maxAttempts     max polls before giving up (default 30)
 *   onCreated       async (sid) => {} — called after create, before prompt
 *   trackCreation   internal-session provenance recorder (default: beginInternalSession)
 *   operation       operation label for the §4.1 record (default: the title tag)
 *   denyTools       create the session with every tool denied (last match wins), for a one-shot whose prompt carries
 *                   untrusted text and which must only answer — it can then run on an agent that has tools
 *   probe           W8 (BET-1536): mark the operation record AND its provider attempt as
 *                   probe evidence — recorded separately, never production evidence
 *                   (excluded from register statistics; no operation_outcome row)
 *   attempts        §4 recorder injection (default: the real endpoint-attempts store)
 *
 * @param {{ directory: string, instruction: string, agent?: string, model?: any, title?: string, pollIntervalMs?: number, maxAttempts?: number, onCreated?: (sid: string) => any, trackCreation?: () => any, operation?: string, probe?: boolean, attempts?: any, denyTools?: boolean, permissions?: any[] }} a
 * @returns {Promise<any>} `{ text, sid, ok, code, … }` — the result the caller reads
 */
export async function runSynchronousSession({
  directory,
  instruction,
  agent = "title",
  model,
  title = "manta-throwaway",
  pollIntervalMs = 1000,
  maxAttempts = 30,
  onCreated,
  trackCreation = beginInternalSession,
  operation,
  probe = false,
  attempts = endpointAttempts,
  denyTools = false,
  permissions,
}) {
  const absDir = expandTilde(directory);

  // §4.1/W2 — the operation record. The attemptId correlates the operation
  // record with its provider attempt; deadlineAt derives from the request's
  // own parameters (never a fixed wall clock), so the abandoned sweep's
  // deadlineAt+60s rule fires only for operations that truly could not finish.
  const attemptId = newAttemptId();
  const startedAt = Date.now();
  const pinned = !!(model && model.providerID && model.modelID);
  const deadlineAt = startedAt + SESSION_CREATE_TIMEOUT_MS + (maxAttempts + 1) * pollIntervalMs + 15_000;
  let dispatched = false;
  let createMs = null; // how long the create call took, failed or not (#62: the 10 s wait was hit 12 times in 1.5 days)
  let stage = "create";
  let providerAttempt = null; // §4.3 step 1: captured BEFORE deletion, persisted in the finally
  let promptRefusal = null;   // §4.1a: preserved status + Retry-After

  // §4.2 — a provider attempt keyed by the row's own identity. A row without
  // identity yields null (never an empty-keyed record).
  function attemptFromRow(info, extra) {
    const key = endpointKey({ providerID: info?.providerID, modelID: info?.modelID });
    if (!key) return null;
    return {
      attemptId, endpointKey: key, accountKey: info?.providerID ?? null,
      at: Date.now(), attribution: "observed",
      outcome: extra.outcome, errorName: extra.errorName ?? null,
      httpStatus: extra.httpStatus ?? null, retryable: extra.retryable ?? null,
      finish: extra.finish ?? null,
      ...(probe ? { probe: true } : {}),
      ...(extra.error ? quotaFieldFromError(extra.error, Date.now()) : {}),
    };
  }

  // §4.1a — the provider attempt for a prompt-boundary 402/429 refusal, only
  // on a pinned model (unpinned = opencode chose; we do not know what ran).
  function promptBoundaryAttempt() {
    if (!promptRefusal || !pinned) return null;
    if (promptRefusal.httpStatus !== 402 && promptRefusal.httpStatus !== 429) return null;
    return {
      attemptId, endpointKey: endpointKey(model), accountKey: model.providerID,
      at: Date.now(), attribution: "intended", outcome: "failure",
      errorName: null, httpStatus: promptRefusal.httpStatus, retryable: null, finish: null,
      ...(probe ? { probe: true } : {}),
      ...(promptRefusal.retryAfterMs !== undefined ? { retryAfterMs: promptRefusal.retryAfterMs } : {}),
    };
  }

  void attempts.beginOperation({
    attemptId, operation: operation ?? title, startedAt, deadlineAt,
    intendedEndpointKey: pinned ? endpointKey(model) : null,
    probe,
  }).catch(() => {});

  let sid = null;
  /** @type {any} */
  let result;
  const finish = (/** @type {any} */ out) => { result = out; return out; };
  let finishCreation = null;
  try {
    // §4.3 fix: trackCreation() runs INSIDE the try — a synchronous throw here
    // previously escaped the function with no finish(), no cleanup and no record.
    finishCreation = trackCreation();
    let createRefused = false;
    const createStartedAt = Date.now();
    let created;
    try {
      created = await ocCall("createSession", (c, o) => c.session.create({ location: { directory: absDir }, title, metadata: withInternalMarker(), ...(permissions ? { permissions } : denyTools ? { permissions: DENY_ALL_TOOLS } : {}) }, o), {
        signal: AbortSignal.timeout(SESSION_CREATE_TIMEOUT_MS),
        onHttpError: () => {
          createRefused = true;
        },
      });
    } finally {
      createMs = Date.now() - createStartedAt;
    }
    if (createRefused) return finish({ text: "", sid: null, ok: false, code: "create-http" });
    sid = created?.id;
    try { await finishCreation(sid); } catch {
      return finish({ text: "", sid, ok: false, code: "provenance-error" });
    }
    if (!sid || typeof sid !== "string") return finish({ text: "", sid: null, ok: false, code: "create-invalid" });
    if (typeof onCreated === "function") {
      try {
        await onCreated(sid);
      } catch {
        /* a failed tracker must not block the run (BET-1378 active set is best-effort) */
      }
    }

    stage = "prompt";
    dispatched = true;
    void attempts.markDispatched(attemptId, pinned).catch(() => {});
    // The model/agent are session state in V2 (the prompt body has neither).
    try {
      await syncSessionControls(sid, { model: pinned ? model : undefined, agent });
    } catch {
      return finish({ text: "", sid, ok: false, code: "prompt-http" });
    }
    const promptRefused = await postPrompt(sid, { text: instruction });
    if (promptRefused) {
      // §4.1a: preserve the refusal's status and Retry-After, mirroring sendPrompt.
      const status = promptRefused.status;
      const retryAfterMs = parseRetryAfterMs(promptRefused.headers?.get?.("retry-after"));
      promptRefusal = { httpStatus: status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
      return finish({ text: "", sid, ok: false, code: "prompt-http",
        httpStatus: status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    }
    stage = "poll";

    let readFailed = false;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      let msgs;
      try {
        msgs = await listMessages(sid);
      } catch {
        readFailed = true;
        continue;
      }
      readFailed = false;
      if (Array.isArray(msgs)) {
        // D7: build the provider attempt from the CAUSATIVE assistant row —
        // the message carrying the error, not merely the last row.
        const errorRow = msgs.find((m) => m?.info?.role === "assistant" && m.info.error);
        if (errorRow) {
          const err = errorRow.info.error;
          const status = err?.data?.statusCode;
          providerAttempt = attemptFromRow(errorRow.info, {
            outcome: "failure",
            errorName: typeof err?.name === "string" ? err.name : null,
            httpStatus: typeof status === "number" ? status : null,
            retryable: typeof err?.data?.isRetryable === "boolean" ? err.data.isRetryable : null,
            finish: null,
            error: err,
          });
          stage = "model";
          // W3/D6: the status bucket IS the code — bare "model-error" survives
          // only where no status is classifiable. Only structured cause fields
          // cross the boundary; never exception text.
          return finish({
            text: "", sid, ok: false, code: classifyModelErrorCode(err), ...usageField(msgs),
            errorName: typeof err?.name === "string" ? err.name : null,
            httpStatus: typeof status === "number" ? status : null,
            retryable: typeof err?.data?.isRetryable === "boolean" ? err.data.isRetryable : null,
          });
        }
      }
      const assistant = Array.isArray(msgs) ? msgs.filter((m) => m?.info?.role === "assistant").at(-1) : null;
      // A completed tool-use step is not the end of the assistant's turn.
      const completion = assistantCompletion(assistant?.info);
      if (!completion) continue;
      stage = "model";
      providerAttempt = attemptFromRow(assistant.info, {
        outcome: completion === "ok" ? "success" : "failure",
        errorName: null, httpStatus: null, retryable: null, finish: assistant?.info?.finish ?? null,
      });
      if (completion !== "ok") return finish({ text: "", sid, ok: false, code: completion, ...usageField(msgs) });
      const text = extractAssistantText([assistant]);
      return finish(text ? { text, sid, ok: true, ...usageField(msgs) } : { text: "", sid, ok: false, code: "empty-output", ...usageField(msgs) });
    }
    return finish({ text: "", sid, ok: false, code: readFailed ? "read-http" : "timeout" });
  } catch {
    // Died while creating the session: nothing was sent to a model, so the caller may safely make the call again (#62).
    return finish({ text: "", sid, ok: false, code: "transport-error", ...(stage === "create" && !sid ? { createFailed: true } : {}) });
  } finally {
    // §4.3 finalization order — capture was pure (above); now:
    // 1. persist the provider attempt (guarded; never skips cleanup),
    // 2. cleanup (provenance release + session delete, guarded),
    // 3. append the operation record stating the cleanup outcome truthfully.
    // The result stays built from locals; a persistence failure never changes
    // what the caller sees (it alarms instead — W7.3 reads the ledger rows).
    const boundaryAttempt = promptBoundaryAttempt();
    try {
      await attempts.recordProviderAttempt(providerAttempt ?? boundaryAttempt);
    } catch { /* guarded */ }
    try {
      await finishCreation?.(sid);
    } catch { /* already returned a safe runner failure */ }
    // The model/lifecycle outcome BEFORE the cleanup rewrite below — the
    // record keeps both truths (terminal code + cleanupCode), never merging them.
    const outcomeCode = result?.ok ? "ok" : (result?.code ?? "transport-error");
    if (sid) {
      try {
        await deleteSessionRaw(sid);
      } catch {
        // Never report a clean run when the internal session was left behind.
        result.cleanupCode = "cleanup-error";
        if (result.ok) Object.assign(result, { ok: false, code: "cleanup-error" });
      }
    }
    let attribution;
    if (boundaryAttempt && !providerAttempt) attribution = "intended";
    else if (providerAttempt) attribution = "observed";
    else if (!dispatched) attribution = "not-dispatched";
    else attribution = pinned ? "intended" : "dispatched-unattributed";
    try {
      await attempts.terminalizeOperation({
        attemptId, attribution,
        terminal: { at: Date.now(), code: outcomeCode, stage },
        cleanupCode: result?.cleanupCode,
        createMs,
      });
    } catch { /* guarded */ }
  }
}

/**
 * What the session's assistant messages recorded as spent: tokens by kind and opencode's own cost. The session is
 * deleted when the run ends, so a caller that wants the real figure has to take it from the result.
 * `undefined` when no assistant message carries tokens.
 * @returns {{ input: number, output: number, reasoning: number, cacheRead: number, cacheWrite: number, usd?: number } | undefined}
 */
export function sessionUsage(msgs) {
  const n = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let usd = 0;
  let seen = false;
  for (const m of Array.isArray(msgs) ? msgs : []) {
    if (m?.info?.role !== "assistant" || !m.info.tokens || typeof m.info.tokens !== "object") continue;
    const t = m.info.tokens;
    seen = true;
    sum.input += n(t.input);
    sum.output += n(t.output);
    sum.reasoning += n(t.reasoning);
    sum.cacheRead += n(t.cache?.read);
    sum.cacheWrite += n(t.cache?.write);
    usd += n(m.info.cost);
  }
  return seen ? { ...sum, ...(usd > 0 ? { usd } : {}) } : undefined;
}
const usageField = (msgs) => {
  const usage = sessionUsage(msgs);
  return usage ? { usage } : {};
};

function extractAssistantText(msgs) {
  const out = [];
  for (const m of msgs ?? []) {
    if (m?.info?.role !== "assistant") continue;
    for (const p of m.parts ?? []) {
      if (p?.type === "text" && typeof p.text === "string") out.push(p.text);
    }
  }
  return out.join("").trim();
}

// ---------------------------------------------------------------------------
// Permission flow (Write/Edit/Bash approval)
// ---------------------------------------------------------------------------

// Background delegation jobs no longer route their permission/question asks
// into the parent's panel (BET-418 §A): a job is created with a pre-flight
// permission ruleset so it never asks anything once running.

/** Read a pending-items listing and soften a non-OK response.
 *  The live stream is the primary source; these listings are reconciliation
 *  only, so a failing listing means "no pending items I can see" (warn once,
 *  return []) rather than blanking the card the user is waiting on.
 *  @param {(c: import("@opencode/client").OpenCodeClient, o: { headers: Record<string, string> }) => Promise<any>} read  the client listing
 *  @param {string} label     caller name, for the warning.
 *  @param {{ strict?: boolean, signal?: AbortSignal, sessionId?: string }} [o]  `signal` cancels the request; `strict`: a non-OK answer throws instead of reading as "nothing pending"
 *    (the periodic reconcile must never clear state because opencode answered badly); `sessionId`: the session the listing is for (a gone folder is remembered per session).
 *  @returns {Promise<any[]>}
 */
async function fetchPendingList(read, label, /** @type {{ strict?: boolean, signal?: AbortSignal, sessionId?: string, pendingKind?: string }} */ { strict = false, signal, sessionId, pendingKind = "questions" } = {}) {
  const gone = sessionId ? goneLocations.get(sessionId) : undefined;
  if (gone) {
    if (!existsSync(gone.directory)) {
      // still gone: opencode would answer the same 404, so it is not asked (the answer a strict reader gets is the one it got)
      if (strict) throw readError(label, gone.failure, sessionId);
      return [];
    }
    goneLocations.delete(sessionId); // the folder is back (a resumed job's worktree): read for real again
  }
  const body = await ocCall(label, read, {
    signal,
    onHttpError: (f) => {
      const directory = sessionId ? locationNotFoundDirectory(f) : null;
      if (directory) {
        if (!goneLocations.has(sessionId)) console.warn(`opencode ${label}: the folder of ${sessionId} is gone (${directory}); its pending items are not asked for again until the folder exists`);
        goneLocations.set(sessionId, { directory, failure: { status: f.status, text: f.text } });
        while (goneLocations.size > GONE_LOCATIONS_MAX) goneLocations.delete(goneLocations.keys().next().value);
        if (strict) throw readError(label, f, sessionId);
        return [];
      }
      if (strict) throw readError(label, f, sessionId);
      console.warn(`opencode ${label}: non-OK ${f.status} (${f.text}); treating as no pending items`);
      return [];
    },
  });
  const all = body && typeof body === "object" && !Array.isArray(body) ? body.data : body;
  const list = Array.isArray(all) ? all : [];
  if (sessionId || !remote) return list; // one session's list is already its own side's
  return [...list, ...(await remote.pending({ strict, signal }))[pendingKind]];
}

// A session whose folder is gone (a deleted worktree: its task ended and the worktree was removed) answers every read of its pending
// items with a 404 `LocationNotFoundError`, for ever: about 36 failing reads a minute on a busy box, each logged. The first such answer
// is remembered (session id -> the folder and the failure); the next reads of that session answer from it, with no request, until the
// folder exists again (a resumed job's worktree is put back), checked with one `existsSync` per read. Spec 2026-12-17-send-responsiveness §4.4.4.
const goneLocations = new Map();
const GONE_LOCATIONS_MAX = 500;
/** Test seam: forget every gone folder. */
export function _resetGoneLocations() {
  goneLocations.clear();
}
/** The error a strict pending-items read throws. A 404 on one session's own list means the session (or its folder) no longer exists: `sessionGone`, so the reconcile can tell "gone" from "unknown". */
function readError(label, f, sessionId) {
  const err = /** @type {Error & { sessionGone?: boolean }} */ (plainError(label, f));
  if (sessionId && f.status === 404) err.sessionGone = true;
  return err;
}
/** The folder a 404 `LocationNotFoundError` names, or null for any other failure. */
function locationNotFoundDirectory(f) {
  if (f?.status !== 404) return null;
  try {
    const body = JSON.parse(f.text);
    return body?._tag === "LocationNotFoundError" && typeof body.location?.directory === "string" && body.location.directory ? body.location.directory : null;
  } catch {
    return null; // (not JSON: some other 404, read as before)
  }
}

/** List pending tool-use permissions (one session's, or every session's), in the PermissionCard's shape.
 *  @param {string} [sessionId]
 *  @param {{ strict?: boolean, signal?: AbortSignal }} [opts]
 */
export async function listPermissions(sessionId, opts) {
  const list = await fetchPendingList(
    sessionId ? (c, o) => c.permission.list({ sessionID: sessionId }, o) : (c, o) => c.permission.request.list(undefined, o),
    "listPermissions",
    { ...opts, sessionId, pendingKind: "permissions" },
  );
  return list.map(permissionFromV2).filter((p) => !sessionId || p.sessionID === sessionId);
}

/** Approve or deny a permission request. V2 routes it by session, so without a
 *  `sessionId` the request is looked up first.
 *  @param {{ requestId: string, reply: "once"|"always"|"reject", sessionId?: string }} opts
 */
export async function replyPermission({ requestId, reply, sessionId }) {
  let sid = sessionId;
  if (!sid) sid = (await listPermissions()).find((p) => p.id === requestId)?.sessionID;
  if (!sid) throw new Error(`opencode replyPermission: no pending permission ${requestId}`);
  await ocCall("replyPermission", (c, o) => c.permission.reply({ sessionID: sid, requestID: requestId, decision: reply }, o), { ignoreBody: true });
}

// ---------------------------------------------------------------------------
// Question flow (the `question` tool is a V2 Form with metadata.kind "question")
// ---------------------------------------------------------------------------

/** Pending question forms (the model's `question` tool), in the QuestionRequest shape; the
 *  request `id` is the form id — the key reply/reject take.
 *  @param {string} [sessionId]
 *  @param {{ strict?: boolean, signal?: AbortSignal }} [opts]
 */
export async function listQuestions(sessionId, opts) {
  const forms = (
    await fetchPendingList(sessionId ? (c, o) => c.session.form.list({ sessionID: sessionId }, o) : (c, o) => c.form.list(undefined, o), "listQuestions", { ...opts, sessionId })
  ).filter(isQuestionForm);
  return forms.map(questionFromForm).filter((q) => !sessionId || q.sessionID === sessionId);
}

/** Pending question forms exactly as opencode holds them (the capture sweep captures one the box never saw `form.created` for: the reply needs its fields).
 *  @param {string} [sessionId]
 *  @param {{ strict?: boolean, signal?: AbortSignal }} [opts]
 */
export async function listQuestionForms(sessionId, opts) {
  const forms = (await fetchPendingList(sessionId ? (c, o) => c.session.form.list({ sessionID: sessionId }, o) : (c, o) => c.form.list(undefined, o), "listQuestionForms", { ...opts, sessionId })).filter(isQuestionForm);
  return forms.filter((f) => !sessionId || f.sessionID === sessionId);
}

async function findForm(requestId, sessionId) {
  if (sessionId) {
    const f = await ocCall("getForm", (c, o) => c.session.form.get({ sessionID: sessionId, formID: requestId }, o));
    if (f) return { form: f, sessionId };
  }
  const f = (await fetchPendingList((c, o) => c.form.list(undefined, o), "findForm")).find((x) => x?.id === requestId);
  if (!f) throw new Error(`opencode: no pending question ${requestId}`);
  return { form: f, sessionId: f.sessionID };
}

/**
 * Reply to a question (one answers array per question; a typed answer rides
 * along as an extra label). The V2 reply is `{answer:{<fieldKey>:value}}`.
 * @param {{ requestId: string, answers: string[][], sessionId?: string }} opts
 */
export async function replyQuestion({ requestId, answers, sessionId }) {
  let found;
  try {
    found = await findForm(requestId, sessionId);
  } catch (e) {
    // the form is gone (404 on its read, or absent from the list): it may be the same answer arriving twice
    if ((e?.status === 404 || /no pending question/.test(String(e?.message))) && (await timelineHoldsAnswer(sessionId, answers))) return;
    throw e;
  }
  const { form, sessionId: sid } = found;
  try {
    await ocCall("replyQuestion", (c, o) => c.session.form.reply({ sessionID: sid, formID: requestId, answer: formAnswerFromAnswers(form, answers) }, o), { ignoreBody: true });
  } catch (e) {
    // opencode says the form is already settled (409): the same answer again is no error
    if (e?.status === 409 && (await timelineHoldsAnswer(sid, answers))) return;
    throw e;
  }
}

/** The labels of one question's answer as the form answer holds them (a typed clarification rides along joined with ", "). */
const answerText = (a) => (Array.isArray(a) ? a.map(String).join(", ") : String(a ?? ""));

/**
 * Does the session's timeline show its NEWEST `question` tool call answered with exactly these answers? That is how a repeated reply of a
 * form whose first reply landed is told from one for a form that was never answered: the box's in-memory reply memory (replyOnce.mjs)
 * is gone after a restart, the timeline is not. Only the newest question call counts (an older identical answer proves nothing about this form).
 * A timeline that can't be read answers false: the caller then throws the error it had.
 * @param {string | undefined} sessionId
 * @param {string[][]} answers
 */
async function timelineHoldsAnswer(sessionId, answers) {
  if (!sessionId || !Array.isArray(answers)) return false;
  let timeline;
  try {
    timeline = await readTimeline(sessionId, { limit: 40 });
  } catch {
    return false;
  }
  for (let i = timeline.length - 1; i >= 0; i--) {
    const content = timeline[i]?.type === "assistant" && Array.isArray(timeline[i].content) ? timeline[i].content : [];
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j];
      if (part?.type !== "tool" || part.name !== "question") continue;
      const held = part.state?.status === "completed" ? part.state.metadata?.answers : null;
      return Array.isArray(held) && held.length === answers.length && held.every((a, k) => answerText(a) === answerText(answers[k]));
    }
  }
  return false;
}

/** Reject (dismiss) a question without answering.
 *  @param {{ requestId: string, sessionId?: string }} opts
 */
export async function rejectQuestion({ requestId, sessionId }) {
  const sid = sessionId ?? (await findForm(requestId)).sessionId;
  await ocCall("rejectQuestion", (c, o) => c.session.form.cancel({ sessionID: sid, formID: requestId }, o), { ignoreBody: true });
}

// ---------------------------------------------------------------------------
// Models / providers
// ---------------------------------------------------------------------------

/**
 * A V2 model record (`GET /api/model`) in the shape the model normalizer and
 * providers.mjs (cache-TTL fan-out) read: `capabilities.{toolcall,reasoning,
 * attachment,input[],output[]}`, a single `cost`, `limit`, `variants`.
 * @param {any} m
 */
export function _modelFromV2(m) {
  const caps = m?.capabilities ?? {};
  const input = Array.isArray(caps.input) ? caps.input : [];
  const costs = Array.isArray(m?.cost) ? m.cost : m?.cost ? [m.cost] : [];
  return {
    id: m.modelID ?? m.id,
    name: m.name,
    family: m.family,
    status: m.status,
    enabled: m.enabled,
    // The provider package V2 serves this model through — the signal that tells an Anthropic-SDK
    // model (the only kind the 1h cache TTL applies to) from the rest.
    package: m.package,
    limit: m.limit,
    // The first cost entry is the base tier; context-tiered pricing is not modelled.
    cost: costs.find((c) => !c?.tier) ?? costs[0],
    variants: m.variants,
    capabilities: {
      toolcall: caps.tools,
      reasoning: Array.isArray(m.variants) && m.variants.length > 0 ? true : caps.reasoning,
      attachment: input.includes("image") || input.includes("pdf"),
      input: caps.input,
      output: caps.output,
    },
  };
}

/** One client read that never throws: a non-2xx, a transport failure or an abort of `signal` is `null`. */
async function readSoft(read, signal) {
  try {
    return (await ocCall("readSoft", read, { onHttpError: () => null, signal })) ?? null;
  } catch {
    return null;
  }
}

/**
 * Read the live provider state from V2 as `{ connected, all, default }`:
 *   connected — provider ids with a credential/env key, or always-on (config) providers
 *   all       — every provider with its models: `{id, name, models:{[modelID]: raw model}}`
 *   default   — `{[providerID]: modelID}` for the default model's provider
 * Single source of truth for callers that need the authoritative `connected[]`
 * list. Never throws.
 *
 * CACHED: the catalogue rarely changes, and opencode's reads fail briefly during a config
 * reload or restart. A good snapshot is served for `PROVIDERS_CACHE_TTL_MS` without contacting
 * opencode, and `invalidateProvidersCache()` marks it stale on the events that really change it.
 * A refresh only counts when `/api/provider`, `/api/model` and `/api/integration` all answered
 * (`/api/model/default` failing alone keeps the previous default); a failed refresh serves the
 * last good snapshot and leaves it stale so the next call retries. Within
 * `PROVIDERS_RESTART_GRACE_MS` of an opencode restart, a read missing a previously-connected
 * provider is treated the same way (opencode answers before its auth plugins load); a read with
 * nothing connected is cached for only `PROVIDERS_EMPTY_TTL_MS`. `unavailable: true` (with
 * `connected: []`) appears only when nothing good was ever read.
 *
 * @returns {Promise<{ connected: string[], anonymous?: string[], all?: Array<{id:string, name?:string, models:Record<string,object>}>, default?: Record<string,string>, unavailable?: true }>}
 */
export function getProviders() {
  if (providersSnapshot && providersSnapshot.gen === providersGen && providersNow() - providersSnapshot.at < providersSnapshot.ttl) {
    return Promise.resolve(providersSnapshot.value);
  }
  // Single-flight: concurrent callers share ONE in-flight read. The catalogue behind it (every
  // provider's models) is large and opencode answers these one at a time, so N parallel callers
  // used to queue for N × the build time. Opening Settings → Models fires ~6 of them at once
  // (models list, config:get's cache-TTL reconcile, the identify card, the app-wide catalog),
  // pushing config:get past the renderer's 15 s fail-fast timeout — the "model list times out"
  // bug. Concurrent callers share the request already in flight (which may have started slightly
  // before them) unless an invalidation landed since it started — that read may predate the
  // change. Callers share the returned object and must treat it as read-only.
  if (providersInFlight && providersInFlight.gen === providersGen) return providersInFlight.promise;
  const gen = providersGen;
  const entry = {
    gen,
    promise: refreshProviders(gen).finally(() => {
      if (providersInFlight === entry) providersInFlight = null;
    }),
  };
  providersInFlight = entry;
  return entry.promise;
}

/** How long a good catalogue snapshot is served without re-reading opencode. */
export const PROVIDERS_CACHE_TTL_MS = 10 * 60_000;
/** How long a read with NO connected provider is served before re-reading opencode. */
export const PROVIDERS_EMPTY_TTL_MS = 30_000;
/** After an opencode restart/reload, how long a read missing previously-connected providers is distrusted. */
export const PROVIDERS_RESTART_GRACE_MS = 2 * 60_000;

/** @typedef {{ connected: string[], anonymous?: string[], all?: Array<{id:string, name?:string, models:Record<string,object>}>, default?: Record<string,string>, unavailable?: true }} ProvidersResult */

/** @type {{ gen: number, promise: Promise<ProvidersResult> }|null} */
let providersInFlight = null;
/** The last SUCCESSFUL read; `gen` is the invalidation generation it was read under. @type {{ value: ProvidersResult, at: number, gen: number, ttl: number }|null} */
let providersSnapshot = null;
let providersGen = 0;
let providersNow = () => Date.now();
/** When opencode last restarted/reloaded (opens the PROVIDERS_RESTART_GRACE_MS window). */
let providersRestartAt = -Infinity;
/** When this process started: after an update or a reboot, opencode started with it. */
let providersStartedAt = Date.now();
/** Whether the current grace window has already logged a refused read. */
let providersRestartWarned = false;
/** The longest one catalogue read waits for opencode: every caller shares it, so a silent request would hold them all (#422). */
const PROVIDERS_READ_TIMEOUT_MS = 20_000;
let providersReadTimeoutMs = PROVIDERS_READ_TIMEOUT_MS;

/**
 * Mark the cached catalogue stale WITHOUT discarding it: the next `getProviders()` re-reads
 * opencode, but if that read fails the previous good snapshot is still served. Call after
 * anything that changes the catalogue — a config reload/restart, a credential change, an
 * opencode restart.
 *
 * `restarted`: opencode restarted or reloaded, so its first reads may predate its auth
 * plugins — opens the grace window in which a read missing connected providers is distrusted.
 * `removed`: a credential was deliberately removed, so a provider dropping out is the expected
 * answer — closes any open grace window so the removal shows immediately.
 * @param {{ restarted?: boolean, removed?: boolean }} [opts]
 */
export function invalidateProvidersCache({ restarted = false, removed = false } = {}) {
  providersGen += 1;
  if (restarted) {
    providersRestartAt = providersNow();
    providersRestartWarned = false;
  }
  if (removed) providersRestartAt = -Infinity;
}

/**
 * How long until the model list can be taken as complete, 0 when it can. A just-started opencode lists providers before their
 * sign-ins and plugins have loaded, so a list read within the restart grace (of this server's start, or of an opencode
 * restart or reload) may be partial. For a reader whose answer is SAVED for good.
 */
export function modelListSettlesInMs() {
  return Math.max(0, Math.max(providersStartedAt, providersRestartAt) + PROVIDERS_RESTART_GRACE_MS - providersNow());
}

/** Resolves once the model list can be taken as complete (see `modelListSettlesInMs`). Await it before reading the list. */
export async function whenModelListSettled({ sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref()) } = {}) {
  for (let ms = modelListSettlesInMs(); ms > 0; ms = modelListSettlesInMs()) await sleep(ms);
}

/** Test-only: drop the snapshot and any in-flight read; optionally inject the clock, the start time and the read limit. */
/** @param {{ now?: () => number, startedAt?: number, readTimeoutMs?: number }} [opts] */
export function _resetProvidersCacheForTests({ now, startedAt = -Infinity, readTimeoutMs = PROVIDERS_READ_TIMEOUT_MS } = {}) {
  providersStartedAt = startedAt;
  providersReadTimeoutMs = readTimeoutMs;
  providersSnapshot = null;
  providersInFlight = null;
  providersGen += 1;
  providersNow = now ?? (() => Date.now());
  providersRestartAt = -Infinity;
  providersRestartWarned = false;
}

/** @param {number} gen @returns {Promise<ProvidersResult>} */
async function refreshProviders(gen) {
  const previous = providersSnapshot?.value;
  const fresh = await fetchProviders(previous);
  if (fresh) {
    // The opencode-restart race: a fresh opencode serves the catalogue before its auth plugins
    // have loaded, so providers that were connected a moment ago report no connection. Right
    // after a restart, a read that LOST a provider the last-good snapshot had is not trusted:
    // serve last-good and leave the snapshot stale so the next call re-reads. Bounded by the
    // grace window, so a provider genuinely gone across a restart still drops out shortly after.
    const lost = previous?.connected?.some((id) => !fresh.connected.includes(id));
    if (lost && providersNow() - providersRestartAt < PROVIDERS_RESTART_GRACE_MS) {
      if (!providersRestartWarned) {
        providersRestartWarned = true;
        console.warn("[providers] read after an opencode restart is missing connected providers, serving last-good snapshot");
      }
      return previous;
    }
    // Nothing connected is a legitimate answer (a fresh box, or the last provider removed) but
    // also the shape of a race we failed to spot (e.g. manta itself started mid-restart), so it
    // is only trusted briefly rather than for the full TTL.
    const ttl = fresh.connected.length === 0 ? PROVIDERS_EMPTY_TTL_MS : PROVIDERS_CACHE_TTL_MS;
    // Logged on the transition only (cold, or connected → none), so a fresh box is not spammed
    // every 30 s but the next "model picker went empty" leaves evidence of what opencode answered.
    if (fresh.connected.length === 0 && (previous?.connected?.length ?? 1) > 0) {
      console.warn(`[providers] opencode reports no connected provider (${fresh.all?.length ?? 0} in catalogue)`);
    }
    // A read that began before a newer one's invalidation must not clobber the newer snapshot.
    if (!providersSnapshot || gen >= providersSnapshot.gen) providersSnapshot = { value: fresh, at: providersNow(), gen, ttl };
    return fresh;
  }
  if (previous) {
    console.warn("[providers] refresh failed, serving last-good snapshot");
    return previous;
  }
  return { connected: [], unavailable: /** @type {const} */ (true) };
}

/** One full read, or `null` when any of provider/model/integration did not answer with data within the read limit.
 *  @param {ProvidersResult} [previous]
 *  @returns {Promise<ProvidersResult|null>} */
async function fetchProviders(previous) {
  try {
    const signal = AbortSignal.timeout(providersReadTimeoutMs);
    const [prov, integ, models, def] = await Promise.all([
      readSoft((c, o) => c.provider.list(undefined, o), signal),
      readSoft((c, o) => c.integration.list(undefined, o), signal),
      readSoft((c, o) => c.model.list(undefined, o), signal),
      readSoft((c, o) => c.model.default(undefined, o), signal),
    ]);
    if (!Array.isArray(prov?.data) || !Array.isArray(integ?.data) || !Array.isArray(models?.data)) return null;
    const hasConnection = new Map();
    for (const i of integ.data) {
      hasConnection.set(i.id, Array.isArray(i.connections) && i.connections.length > 0);
    }
    const modelsByProvider = new Map();
    for (const m of models.data) {
      const bucket = modelsByProvider.get(m.providerID) ?? {};
      bucket[m.modelID ?? m.id] = _modelFromV2(m);
      modelsByProvider.set(m.providerID, bucket);
    }
    const connected = [];
    const anonymous = [];
    const all = [];
    for (const p of prov.data) {
      const linked = hasConnection.get(p.integrationID ?? p.id);
      if (linked || p.activation === "enabled") connected.push(p.id);
      // OpenCode's built-in provider serves its free models on the key "public" while nobody has a sign-in or key for it.
      if (p.id === "opencode" && !linked && (!p.settings?.apiKey || p.settings.apiKey === "public")) anonymous.push(p.id);
      all.push({ id: p.id, name: p.name, models: modelsByProvider.get(p.id) ?? {} });
    }
    const d = def?.data;
    let defaults = d?.providerID && (d.modelID ?? d.id) ? { [d.providerID]: d.modelID ?? d.id } : undefined;
    // The default read failing (null) is not a failed refresh: keep the one we already had.
    if (!def && previous?.default) defaults = previous.default;
    return { connected, all, ...(defaults ? { default: defaults } : {}), ...(anonymous.length ? { anonymous } : {}) };
  } catch {
    return null;
  }
}

/**
 * The connected providers the user set up: every connected one but OpenCode's built-in provider while nobody has a sign-in
 * or key for it (its free models answer anyone). For a choice that is SAVED or made on the user's behalf.
 * Throws when the providers can't be read: that is not the same as nobody being signed in.
 * @returns {Promise<string[]>}
 */
export async function getUserSetUpProviderIds() {
  const { connected, anonymous = [], unavailable } = await getProviders();
  if (unavailable) throw new Error("couldn't read the providers");
  return connected.filter((id) => !anonymous.includes(id));
}

/**
 * The model a new chat starts on: the one configured in opencode when the box can run it, else opencode's default (the
 * first connected provider that has one). Null when opencode is unreachable or there is neither.
 *
 * The configured one is read from the config, never from `/api/model/default`: right after opencode starts, that answers
 * with the newest catalogue model until the config is applied.
 * @returns {Promise<{ providerID: string, modelID: string }|null>}
 */
export async function getDefaultModel() {
  const [{ connected, all, default: defaults }, set] = await Promise.all([getProviders(), readConfiguredModel()]);
  if (set && connected.includes(set.providerID) && all?.find((p) => p.id === set.providerID)?.models[set.modelID]) return set;
  for (const id of connected) {
    const modelID = defaults?.[id];
    if (modelID) return { providerID: id, modelID };
  }
  return null;
}

/** The model set in the config of opencode's own folder; null when none is set or the config can't be read (logged).
 *  @returns {Promise<{ providerID: string, modelID: string }|null>} */
async function readConfiguredModel() {
  try {
    let set;
    // documents come in precedence order: a later one wins
    for (const doc of await readList("config", (c, o) => c.config.get(undefined, o))) set = doc?.info?.model ?? set;
    return set ? { providerID: set.providerID, modelID: set.model } : null;
  } catch (e) {
    console.warn("[providers] couldn't read the configured model, using opencode's default:", e?.message ?? e);
    return null;
  }
}

/** The models a folder's config names: its own, and `agent`'s. */
async function readFolderModels(location, agent) {
  let folderModel;
  let agentModel;
  // documents come in precedence order: a later one wins
  for (const doc of await readList("folderConfig", (c, o) => c.config.get({ location }, o))) {
    folderModel = doc?.info?.model ?? folderModel;
    agentModel = doc?.info?.agents?.[agent]?.model ?? agentModel;
  }
  return { folderModel, agentModel };
}

/** The model `agent`'s own block names in `directory`, or null when it names none. Throws when the config can't be read.
 *  @returns {Promise<{ providerID: string, modelID: string }|null>} */
export async function getAgentModel(directory, agent) {
  const { agentModel } = await readFolderModels({ directory: expandTilde(directory) }, agent);
  return agentModel ? { providerID: agentModel.providerID, modelID: agentModel.model } : null;
}

/**
 * The model a task of `agent` in `directory` runs on when none is named, as OpenCode picks it: the agent's configured model, else the
 * folder's, else OpenCode's default. Never cached. The configured ones are read from the folder's config, which answers at once; for a
 * moment after OpenCode opens a folder `/api/model/default` there ignores it. Null or a throw when it can't be told.
 * @returns {Promise<{ providerID: string, modelID: string }|null>}
 */
export async function getTaskModel(directory, agent, { tries = 20, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const location = { directory: expandTilde(directory) };
  const { folderModel, agentModel } = await readFolderModels(location, agent);
  const set = agentModel ?? folderModel;
  if (set) return { providerID: set.providerID, modelID: set.model };
  // nothing configured. A folder only just opened has no default yet, so ask again for a few seconds.
  for (let i = 0; i < tries; i++) {
    const d = (await readStrict("folderDefaultModel", (c, o) => c.model.default({ location }, o)))?.data;
    if (d?.providerID) return { providerID: d.providerID, modelID: d.modelID ?? d.id };
    await sleep(250);
  }
  return null;
}

/**
 * List all models from CONNECTED providers only.
 * Strips raw API keys by reconstructing the model shape (normalizeProviderModel).
 * Routes through `getProviders()` so the live `/provider` fetch lives in
 * exactly one place (BET-342 — sibling of BET-320 for `getDefaultModel`).
 * Resolves `[]` when the catalogue is unavailable, unless `strict` — then it
 * rejects, so a caller that must tell "no models" from "couldn't read them"
 * (the `opencode:models` RPC) can keep its own last list.
 * @param {Record<string, any>} [overrides]
 * @param {{ strict?: boolean }} [opts]
 * @returns {Promise<Array<{ id: string, providerID: string, name: string, [key: string]: any }>>}
 */
export async function listModels(overrides = {}, { strict = false } = {}) {
  const out = [];
  const providers = await getProviders();
  if (strict && providers.unavailable) throw new Error("model list unavailable");
  try {
    const { connected: connectedIds, all } = providers;
    if (!Array.isArray(all)) return out;
    const connected = new Set(connectedIds);
    for (const p of all) {
      if (!p.id || !connected.has(p.id)) continue;
      for (const modelId of Object.keys(p.models ?? {})) {
        const m = _normalizeProviderModel(p.id, modelId, (p.models ?? {})[modelId]);
        if (!m) continue;
        const key = `${m.providerID}/${m.id}`;
        out.push(applyModelOverride(m, overrides?.[key]));
      }
    }
  } catch {
    /* non-fatal */
  }
  return out;
}

/**
 * The models Auto is allowed to choose from, for a given surface.
 *
 * A model is routable when ALL of these hold (checked in this order):
 *   1. it is in `listModels()` (i.e. its provider is connected);
 *   2. `status` is absent or `"active"`;
 *   3. `enabled` is not `false`;
 *   4. its "providerID/modelID" key is NOT in `deactivatedMainModels`
 *      (surface `"main"`) or `deactivatedSubagents` (surface `"sub"`);
 *   5. if it is deprecated (`isDeprecated` — BET-1139), its key IS in
 *      `optInModels`.
 *
 * The user's ticks are the only expression of "models I consent to run", so
 * routing must be a choice *within* this set — never over the raw connected
 * catalogue (which includes every model the user unticked).
 *
 * NOTE for future main-conversation routing: use `listRoutableModels("main",
 * cfg)` here too — the RPC issue in this epic will call it. Do NOT add a
 * second filter; this is the one place routing consent is computed.
 *
 * @param {"main"|"sub"} surface
 * @param {object} cfg  AppConfig (deactivatedMainModels, deactivatedSubagents, optInModels)
 * @param {Function} [models]  model-source to list from; defaults to `listModels`
 *        (the real one). Injectable so tests can pass a fake catalogue.
 * @returns {Promise<Array<{ id: string, providerID: string, [key: string]: any }>>}
 */
export async function listRoutableModels(surface, cfg, models = listModels) {
  const deactivated = new Set(
    surface === "main"
      ? cfg?.deactivatedMainModels ?? []
      : cfg?.deactivatedSubagents ?? [],
  );
  const optIn = new Set(cfg?.optInModels ?? []);
  const out = [];
  let listed = [];
  try {
    listed = await models();
    if (!Array.isArray(listed)) listed = [];
  } catch {
    /* non-fatal */
  }
  for (const m of listed) {
    if (!m || typeof m !== "object") continue;
    // A model the provider flags `status: "deprecated"` is decided by rule 5
    // below (opt-in), NOT hard-blocked here — otherwise no deprecated model
    // could ever be opted back in. Any other non-active status is excluded.
    const deprecated = isDeprecated(m);
    if (m.status && m.status !== "active" && !deprecated) continue;
    if (m.enabled === false) continue;
    const key = `${m.providerID}/${m.id}`;
    if (deactivated.has(key)) continue;
    if (deprecated && !optIn.has(key)) continue;
    out.push(m);
  }
  return out;
}

// applyModelOverride(m, override) — merge a user-supplied Settings → Models
// display override (name / description / context size) onto a normalized
// OpencodeModel. Pure and exported for tests. A non-falsy `override` yields a
// NEW model object (never mutates the input); omitted fields fall back to the
// provider's own values.
export function applyModelOverride(m, override) {
  if (!override || typeof override !== "object") return m;
  let next = m;
  if (typeof override.name === "string" && override.name.trim() !== "") {
    next = { ...next, name: override.name.trim() };
  }
  if (typeof override.description === "string" && override.description.trim() !== "") {
    next = { ...next, description: override.description.trim() };
  }
  const ctx = override.context;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    next = { ...next, limit: { ...(m.limit ?? {}), context: ctx } };
  }
  return next;
}

// Canonicalize a model's `cost` (opencode reports `cost: { input, output,
// cache: { read, write } }`). Keep only finite, non-negative numbers; a
// missing/NaN/negative value becomes `undefined`, NEVER `0` — the difference
// between "free" and "unknown" is load-bearing for the router (BET-1228).
// opencode's `cost.tiers`/`experimentalOver200K` are context-tiered pricing,
// deliberately not modelled here.
function _normalizePrice(raw) {
  const p = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  return {
    input: p(raw?.input),
    output: p(raw?.output),
    cacheRead: p(raw?.cache?.read),
    cacheWrite: p(raw?.cache?.write),
  };
}

// Canonicalize a model's `limit`. `context` is `number | null`; `null` means
// "the provider gave no usable limit — never fabricate one". `0`, negative,
// NaN, Infinity and missing all map to `null`. `output` is kept only when a
// positive finite number.
function _normalizeLimit(raw) {
  const limit = {};
  if (typeof raw?.context === "number" && Number.isFinite(raw.context) && raw.context > 0) {
    limit.context = raw.context;
  } else {
    limit.context = null;
  }
  if (typeof raw?.output === "number" && Number.isFinite(raw.output) && raw.output > 0) {
    limit.output = raw.output;
  }
  return limit;
}

// Normalize ONE raw provider model into the canonical OpencodeModel shape.
// This is the only chokepoint every raw provider model passes through — after
// it the shape must be canonical (capabilities always an object with array
// `input`/`output`; `limit.context` never fabricated). Returns null when the
// model is unaddressable (an empty/absent providerID would silently break
// grouping/auth/usage), in which case the caller must SKIP it.
export function _normalizeProviderModel(providerID, modelId, m) {
  if (typeof providerID !== "string" || providerID.length === 0) return null;
  let variants;
  const vRaw = m.variants;
  if (Array.isArray(vRaw)) {
    variants = vRaw
      .map((v) => (v && typeof v === "object" ? String(v.id ?? "") : ""))
      .filter(Boolean)
      .map((id) => ({ id }));
  } else if (vRaw && typeof vRaw === "object") {
    variants = Object.keys(vRaw).map((id) => ({ id }));
  }
  const caps = m.capabilities ?? {};
  return {
    id: String(m.id ?? modelId),
    providerID,
    family: typeof m.family === "string" ? m.family : undefined,
    name: typeof m.name === "string" ? m.name : String(m.id ?? modelId),
    status: typeof m.status === "string" ? m.status : undefined,
    enabled: typeof m.enabled === "boolean" ? m.enabled : undefined,
    limit: _normalizeLimit(m.limit),
    cost: _normalizePrice(m.cost),
    capabilities: {
      toolcall: typeof caps.toolcall === "boolean" ? caps.toolcall : undefined,
      reasoning: typeof caps.reasoning === "boolean" ? caps.reasoning : undefined,
      attachment: typeof caps.attachment === "boolean" ? caps.attachment : undefined,
      input: readModalities(caps.input),
      output: readModalities(caps.output),
    },
    variants: variants && variants.length > 0 ? variants : undefined,
  };
}

// ---------------------------------------------------------------------------
// Subscription provider auth (BET-308, BET-309)
// ---------------------------------------------------------------------------
//
// Thin proxies to V2's integration API: `GET /api/integration` (methods),
// `POST …/connect/key`, `POST …/connect/oauth` + `…/{attempt}/complete`, and
// `/api/credential` for removal. Policy (which method to pick, which shape to
// render) lives in src/server/subscriptionProviders.mjs; this file only
// transports the request and surfaces a structured failure
// (`{ok:false, error, detail?}`) on a non-2xx. Error vocabulary matches
// src/server/providers.mjs's discoverModels: "unreachable" | "unauthorized"
// | "bad_response" — reuse rather than invent.
//
// `setProviderApiKey` is the one path that handles a secret: the key is sent
// to opencode's credential store and NEVER echoed back, not in the return
// value and not in any log line.

// V2 method → the V1 method record resolveAuthMethod reads (type "oauth" | "api").
const AUTH_METHOD_TYPE = { key: "api" };
const toAuthMethod = (m) => ({ ...m, type: AUTH_METHOD_TYPE[m?.type] ?? m?.type, label: m?.label ?? (m?.type === "key" ? "API key" : String(m?.type ?? "")) });

async function integrationMethods(providerID) {
  const body = await ocCall("integration", (c, o) => c.integration.get({ integrationID: providerID }, o));
  return Array.isArray(body?.data?.methods) ? body.data.methods : [];
}

/** The structured failure a provider-auth call reports for a non-2xx (`ocCall`'s `onHttpError`). */
const failFrom = (f) => ({
  ok: false,
  error: f.status === 401 || f.status === 403 ? "unauthorized" : "bad_response",
  detail: f.text.slice(0, 200),
});

/**
 * The auth methods of every provider (GET /api/integration), keyed by provider id.
 * @returns {Promise<{ok:true, methods: Record<string, Array<{type:string,label?:string,id?:string}>>} | {ok:false, error:string, detail?:string}>}
 */
export async function listProviderAuthMethods() {
  try {
    let refused;
    const body = await ocCall("listProviderAuthMethods", (c, o) => c.integration.list(undefined, o), {
      onHttpError: (f) => {
        refused = { ...failFrom(f), error: "bad_response" };
      },
    });
    if (refused) return refused;
    /** @type {Record<string, any[]>} */
    const methods = {};
    for (const i of body?.data ?? []) {
      methods[i.id] = (Array.isArray(i.methods) ? i.methods : []).map(toAuthMethod);
    }
    return { ok: true, methods };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

// providerID:methodIndex -> {attemptID, expires} of the OAuth attempt a later
// `complete` call belongs to (`expires`: opencode's epoch-ms deadline, or null).
const oauthAttempts = new Map();

// How often an auto-mode (device-code) attempt's status is polled.
const OAUTH_STATUS_POLL_MS = 2000;
// Used only when opencode did not report the attempt's own expiry.
const OAUTH_FALLBACK_WAIT_MS = 15 * 60 * 1000;

/**
 * Start a provider's OAuth flow. Returns `{url, method:"auto"|"code", instructions}`;
 * the caller applies describeConnectShape to pick the renderer's UI.
 * @param {string} providerID
 * @param {number} methodIndex   resolved via resolveAuthMethod, NEVER a literal
 */
export async function startProviderOauth(providerID, methodIndex) {
  try {
    const m = (await integrationMethods(providerID))[methodIndex];
    if (m?.type !== "oauth") return { ok: false, error: "bad_response", detail: "no such oauth method" };
    let refused;
    const res = await ocCall("startProviderOauth", (c, o) => c.integration.oauth.connect({ integrationID: providerID, methodID: m.id }, o), {
      onHttpError: (f) => {
        refused = failFrom(f);
      },
    });
    if (refused) return refused;
    const data = res?.data;
    if (data?.attemptID) {
      const expires = typeof data?.time?.expires === "number" ? data.time.expires : null;
      oauthAttempts.set(`${providerID}:${methodIndex}`, { attemptID: data.attemptID, expires });
    }
    return {
      ok: true,
      url: typeof data?.url === "string" ? data.url : "",
      method: data?.mode === "code" ? "code" : "auto",
      instructions: typeof data?.instructions === "string" ? data.instructions : "",
    };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

/**
 * Complete an OAuth flow. Serves BOTH modes with one function: a `code`-mode
 * flow sends the user-typed code; an `auto`-mode flow (`code === ""`) waits
 * until the user approves on the provider's page, then resolves.
 *
 * The auto wait POLLS `GET …/connect/oauth/{attempt}` (pending | complete |
 * failed | expired): opencode finishes a device-code attempt itself, and its
 * `complete` call is for code-based attempts only — calling it without a code
 * fails at once (500), which is how a successful Codex sign-in used to read as
 * a failure. The poll is bounded by the attempt's own expiry.
 * @param {string} providerID
 * @param {number} methodIndex
 * @param {string} code   the user-typed code, or `""` for an `auto`-mode flow
 * @param {{pollMs?: number}} [opts]
 */
export async function completeProviderOauth(providerID, methodIndex, code, { pollMs = OAUTH_STATUS_POLL_MS } = {}) {
  const key = `${providerID}:${methodIndex}`;
  const attempt = oauthAttempts.get(key);
  if (!attempt) return { ok: false, error: "bad_response", detail: "no oauth attempt in progress" };
  const { attemptID } = attempt;
  // A newer start may have replaced the entry meanwhile; only forget our own.
  const forget = () => {
    if (oauthAttempts.get(key)?.attemptID === attemptID) oauthAttempts.delete(key);
  };
  if (typeof code !== "string" || code === "") return await waitForOauthAttempt(providerID, attempt, pollMs, forget);
  try {
    let refused;
    await ocCall(
      "completeProviderOauth",
      (c, o) => c.integration.oauth.complete({ integrationID: providerID, attemptID, code }, o),
      {
        ignoreBody: true,
        onHttpError: (f) => {
          refused = failFrom(f);
        },
      },
    );
    if (refused) return refused;
    forget();
    invalidateProvidersCache();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

/**
 * Poll an auto-mode OAuth attempt until opencode reports it complete, failed or
 * expired. A transient read failure keeps polling; an attempt opencode no longer
 * knows (4xx) or one past its deadline ends the wait.
 * @param {string} providerID
 * @param {{attemptID: string, expires: number|null}} attempt
 * @param {number} pollMs
 * @param {() => void} forget
 */
async function waitForOauthAttempt(providerID, { attemptID, expires }, pollMs, forget) {
  const deadline = (expires ?? Date.now() + OAUTH_FALLBACK_WAIT_MS) + pollMs;
  for (;;) {
    let refused;
    let status;
    try {
      const res = await ocCall("oauthStatus", (c, o) => c.integration.oauth.status({ integrationID: providerID, attemptID }, o), {
        onHttpError: (f) => {
          if (f.status < 500) refused = failFrom(f);
        },
      });
      status = res?.data;
    } catch {
      // opencode briefly unreachable: keep waiting until the deadline.
    }
    if (refused) {
      forget();
      return refused;
    }
    if (status?.status === "complete") {
      forget();
      invalidateProvidersCache();
      return { ok: true };
    }
    if (status?.status === "failed") {
      forget();
      return { ok: false, error: "failed", detail: String(status.message ?? "").slice(0, 200) };
    }
    if (status?.status === "expired" || Date.now() >= deadline) {
      forget();
      return { ok: false, error: "expired" };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Store an API key for a provider (POST /api/integration/{id}/connect/key).
 *
 * SECURITY: the key is NEVER echoed back to the caller and NEVER logged.
 * `setProviderApiKey` returns `{ok:boolean}` only; a logged error must not
 * contain the key, only the provider id.
 * @param {string} providerID
 * @param {string} key
 */
export async function setProviderApiKey(providerID, key) {
  try {
    let refused;
    await ocCall("setProviderApiKey", (c, o) => c.integration.connect.key({ integrationID: providerID, key }, o), {
      ignoreBody: true,
      onHttpError: (f) => {
        refused = failFrom(f);
      },
    });
    if (refused) return refused;
    invalidateProvidersCache();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

/**
 * Put a whole auth ENTRY back (`{type:"api"|"key", key}` or
 * `{type:"oauth", access, refresh, expires}`) — used to restore a previous
 * login when a seat sign-in borrowed the live slot. Only the fields opencode's
 * credential schema knows are forwarded.
 *
 * `accountId` (the ChatGPT/Codex account) and `enterpriseUrl` travel as `metadata.accountID` /
 * `metadata.enterpriseUrl` — the slots V2's own legacy-credential import writes and its OpenAI
 * provider reads (`chatgpt-account-id` header). A top-level `accountId` is NOT an error in V2: the
 * server answers 200 and silently drops it, so it must be placed explicitly or the id is lost.
 *
 * V2 has no in-place token replace (PATCH only renames), so this CREATES a credential and activates
 * it (`activate: true`, explicitly: the live-login readers select the ACTIVE credential); the
 * previous one stays as an inactive row.
 *
 * SECURITY: like `setProviderApiKey`, the entry is NEVER echoed back and NEVER logged; the result is
 * `{ok}` / `{ok:false, error}` only.
 * @param {string} providerID
 * @param {{type:string, access?:string, refresh?:string, expires?:number, accountId?:string, enterpriseUrl?:string, key?:string}} entry
 */
export async function setProviderAuthEntry(providerID, entry) {
  try {
    if (entry?.type === "api" || entry?.type === "key") return setProviderApiKey(providerID, entry.key);
    const oauth = (await integrationMethods(providerID)).find((m) => m?.type === "oauth");
    /** @type {Record<string, string>} */
    const metadata = {};
    if (typeof entry?.accountId === "string" && entry.accountId) metadata.accountID = entry.accountId;
    if (typeof entry?.enterpriseUrl === "string" && entry.enterpriseUrl) metadata.enterpriseUrl = entry.enterpriseUrl;
    let refused;
    await ocCall(
      "setProviderAuthEntry",
      (c, o) =>
        c.credential.create(
          {
            integrationID: providerID,
            activate: true,
            // The refresh/access/expires of a partial entry are sent as given (opencode is the validator).
            value: {
              type: "oauth",
              methodID: oauth?.id ?? "oauth",
              refresh: /** @type {string} */ (entry?.refresh),
              access: /** @type {string} */ (entry?.access),
              expires: /** @type {number} */ (entry?.expires),
              ...(Object.keys(metadata).length ? { metadata } : {}),
            },
          },
          o,
        ),
      {
        onHttpError: (f) => {
          refused = failFrom(f);
        },
      },
    );
    if (refused) return refused;
    invalidateProvidersCache();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

/**
 * Remove a provider's stored credentials. Idempotent — none stored is
 * `{ok:true}` (the user's intent is satisfied: the auth is gone).
 * @param {string} providerID
 */
export async function removeProviderAuth(providerID) {
  try {
    const creds = await listCredentials();
    let removed = false;
    for (const cred of creds.filter((x) => x?.integrationID === providerID)) {
      let refused;
      await ocCall("removeProviderAuth", (c, o) => c.credential.remove({ credentialID: cred.id }, o), {
        ignoreBody: true,
        onHttpError: (f) => {
          if (f.status !== 404) refused = failFrom(f);
        },
      });
      if (refused) {
        if (removed) invalidateProvidersCache({ removed: true });
        return refused;
      }
      removed = true;
    }
    invalidateProvidersCache({ removed: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: "unreachable", detail: String(e?.message ?? e) };
  }
}

/** Every stored credential: `[{id, integrationID, label, active, value:{type:"key"|"oauth"|…, …}}]`. */
async function listCredentials() {
  const data = await ocCall("credentials", (c, o) => c.credential.list(o));
  return Array.isArray(data) ? data : [];
}

// The live credential for a provider: the ACTIVE one, else the first.
const pickCredential = (creds, providerId) => {
  const mine = creds.filter((c) => c?.integrationID === providerId);
  return mine.find((c) => c.active) ?? mine[0];
};

/**
 * Read a provider's raw API key from opencode's credential store (BET-737's
 * usage engine needs it to call a provider's usage endpoint itself). A READER
 * only — the only writer is `setProviderApiKey` above. Returns `""` (this value
 * is used directly as a header) when there is none or opencode can't be asked;
 * NEVER throws.
 *
 * `listCredentials` is injectable so tests never talk to a real store.
 *
 * SECURITY: this resolves a LIVE credential. It must never log, echo, or
 * return the key anywhere but to its direct caller.
 *
 * @param {string} providerId
 * @param {{ listCredentials?: () => Promise<any[]> }} [opts]
 * @returns {Promise<string>}
 */
export async function readProviderApiKey(providerId, opts) {
  try {
    return await readProviderApiKeyOrThrow(providerId, opts);
  } catch {
    return "";
  }
}

/**
 * `readProviderApiKey` that tells "no key stored" (`""`) apart from "the store
 * could not be read" (throws). The usage poller needs the difference: the first
 * is a provider that is not connected, the second a failed poll that must keep
 * the last reading. Same SECURITY note: never log or echo the key.
 *
 * @param {string} providerId
 * @param {{ listCredentials?: () => Promise<any[]> }} [opts]
 * @returns {Promise<string>}
 */
export async function readProviderApiKeyOrThrow(providerId, { listCredentials: list = listCredentials } = {}) {
  const v = pickCredential(await list(), providerId)?.value;
  return v?.type === "key" && typeof v.key === "string" ? v.key : "";
}

/**
 * The sibling of `readProviderApiKey` for an OAuth login: the access token.
 * opencode owns the token's lifecycle (including refreshing it); an expired
 * token simply 401s at the usage endpoint. `""` when none; NEVER throws.
 *
 * @param {string} providerId
 * @param {{ listCredentials?: () => Promise<any[]> }} [opts]
 * @returns {Promise<string>}
 */
export async function readProviderOAuthToken(providerId, { listCredentials: list = listCredentials } = {}) {
  try {
    const v = pickCredential(await list(), providerId)?.value;
    return v?.type === "oauth" && typeof v.access === "string" ? v.access : "";
  } catch {
    return "";
  }
}

/**
 * Map a V2 credential back to the V1-shaped entry the accounts/usage/refresh code works with:
 * `{type:"oauth", access, refresh, expires, accountId?, enterpriseUrl?}`. The two optional
 * fields live in V2's `metadata` (`accountID`, `enterpriseUrl` — the slots `setProviderAuthEntry`
 * writes and V2's own import fills). Anything that is not a usable oauth credential is `null`.
 * Pure. The result carries tokens: never log it.
 * @param {{value?: any}|null|undefined} credential
 * @returns {{type:"oauth", access:string, refresh?:string, expires?:number, accountId?:string, enterpriseUrl?:string}|null}
 */
export function codexEntryFromCredential(credential) {
  const v = credential?.value;
  if (v?.type !== "oauth" || typeof v.access !== "string" || !v.access) return null;
  /** @type {any} */
  const entry = { type: "oauth", access: v.access };
  if (typeof v.refresh === "string") entry.refresh = v.refresh;
  if (typeof v.expires === "number") entry.expires = v.expires;
  const accountId = v.metadata?.accountID;
  if (typeof accountId === "string" && accountId) entry.accountId = accountId;
  const enterpriseUrl = v.metadata?.enterpriseUrl;
  if (typeof enterpriseUrl === "string" && enterpriseUrl) entry.enterpriseUrl = enterpriseUrl;
  return entry;
}

/**
 * The LIVE ChatGPT (Codex) login: the ACTIVE `openai` credential in opencode's own store
 * (`GET /api/credential`), as a V1-shaped entry. Strictly the active one — every write creates a
 * new credential and activates it, and the previous ones stay behind as inactive rows holding
 * rotated-out tokens, so "the first openai credential" would be a stale (burned) login. An active
 * credential that is an API key (or anything but oauth) is not a ChatGPT login → `null`.
 *
 * Replaces the reads of V1's `auth.json`, which V2 imported once and never updates. `null` when
 * there is none or opencode cannot be asked; NEVER throws. `listCredentials` is injectable.
 *
 * SECURITY: the result carries live tokens; callers must not log it.
 * @param {{ listCredentials?: () => Promise<any[]> }} [opts]
 */
export async function readLiveCodexEntry({ listCredentials: list = listCredentials } = {}) {
  try {
    const active = (await list()).find((c) => c?.integrationID === "openai" && c.active === true);
    return codexEntryFromCredential(active);
  } catch {
    return null;
  }
}

/**
 * The provider ids opencode currently holds a credential for. Both connect and
 * disconnect write the store, so this reflects a completed disconnect
 * immediately — unlike `GET /api/provider`/`connected[]`, which also counts
 * environment keys (BET-1319). `[]` when none or opencode can't be asked.
 *
 * @param {{ listCredentials?: () => Promise<any[]> }} [opts]
 * @returns {Promise<string[]>}
 */
export async function readAuthedProviderIds({ listCredentials: list = listCredentials } = {}) {
  try {
    return [...new Set((await list()).map((c) => c?.integrationID).filter((x) => typeof x === "string"))];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// VCS
// ---------------------------------------------------------------------------

/**
 * Get the current VCS branch for a working directory.
 *
 * We DO NOT call opencode's `GET /vcs` because that endpoint caches branch
 * state per-worker and never reflects a `git checkout` performed in the
 * user's terminal. Instead we shell out to `git -C <dir> branch --show-current`
 * directly. Returns null for empty dir, non-git, detached HEAD, or any
 * failure.
 *
 * @param {string} [directory]
 * @returns {Promise<string|null>}
 */
export async function getVcsBranch(directory) {
  if (!directory) return null;
  return new Promise((resolve) => {
    const proc = cpSpawn(
      "git",
      hardenGitArgs(["-C", directory, "branch", "--show-current"]),
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    proc.stdout.on("data", (b) => (stdout += b.toString()));
    proc.on("error", () => resolve(null));
    // "close", NOT "exit" — same trap as spawnRun in tmux.mjs: `exit` fires
    // before stdout is drained, so a live branch intermittently read back as
    // "" and this returned null ("not a git repo"), blanking the footer's
    // branch indicator at random.
    proc.on("close", () => {
      const name = stdout.trim();
      resolve(name ? name : null);
    });
  });
}

// ---------------------------------------------------------------------------
// Claude credential auto-refresh (BET-139, BET-280)
// ---------------------------------------------------------------------------

// Single-flight guard: concurrent auth-error events share one in-flight
// refresh promise instead of racing multiple `claude` spawns. The cooldown
// in `maybeRecoverCredentials` is the FIRST gate (saves most spawns);
// this guard catches whatever still gets through inside the same burst.
let _refreshInFlight = null;
// Last-recovery timestamp (epoch ms) for the cooldown gate. A single
// expired-credential burst on the live box produced ~12 error events in
// ~25 seconds; without a cooldown each one would spawn its own `claude`
// process.
let _lastRecoveryAt = null;
// §4.5a (W4/BET-1536): the timestamp of the last SUCCESSFUL credential
// recovery, in SECONDS. The health registers' 401 arming counter reads it:
// a successful recovery between two 401s means the credential the 401s were
// rejecting is gone, so the count restarts instead of arming the exclusion.
// A live ESM binding — importers see the update without a getter dance.
export let _lastRecoverySuccessAt = null;
/** Test-only: peek the recovery cooldown state. */
export function _getRecoveryCooldownState() {
  return { lastRecoveryAt: _lastRecoveryAt, lastRecoverySuccessAt: _lastRecoverySuccessAt };
}
/** Test-only: reset recovery cooldown state between scenarios. */
export function _resetRecoveryCooldownState() {
  _lastRecoveryAt = null;
  _lastRecoverySuccessAt = null;
}

/** Resolve the `claude` CLI binary. manta-server's service PATH excludes the
 *  user's ~/.local/bin (where the claude installer symlinks the binary), so a
 *  bare "claude" fails to spawn. Check the known install locations first and
 *  fall back to bare "claude" (resolved via the augmented PATH) if none match.
 *
 *  CLAUDE-SPECIFIC BY DESIGN: every other provider (Codex, Kimi, ...) uses
 *  opencode's native /provider/{id}/oauth/* flow — there is no external CLI
 *  to spawn, no credential to refresh, and the rest of this file's
 *  subscription-provider auth proxy is provider-agnostic. Do NOT generalize
 *  this helper; the auth-machinery it backs (`doRefresh`,
 *  `maybeRecoverCredentials`, `startCredentialRefreshPoller`) is similarly
 *  Claude-only and is kept that way to avoid papering over the differences. */
function resolveClaudeBin() {
  // `~/.local/bin` is the resolver's concern — that's where the official
  // `claude` CLI installer places its symlink. `/usr/local/bin` is a
  // generic POSIX fallback for hand-installed copies. We deliberately do
  // NOT include a macOS-only Homebrew candidate here: the PATH patch
  // below already prepends the macOS Homebrew prefix, so a Homebrew-
  // installed claude is visible to the spawned child without us probing
  // each Homebrew location explicitly.
  const candidates = [
    path.join(homedir(), ".local", "bin", "claude"),
    "/usr/local/bin/claude",
  ];
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c;
    } catch {
      // ignore and try the next candidate
    }
  }
  return "claude";
}

/**
 * BET-421 §E: is the `claude` CLI installed on this box? Used by the
 * connect card to decide whether to run the lazy installer before sign-in.
 * Pure over an injected `existsFn` so the decision is unit-testable.
 * Returns `{ installed, path }` — `path` is the resolved binary path, or
 * `"claude"` (the bare-name fallback) when nothing is on disk.
 */
export function claudeCliStatus({ existsFn = existsSync } = {}) {
  const bin = resolveClaudeBinExists(existsFn);
  return { installed: bin.installed, path: bin.path };
}

// Separated from resolveClaudeBin so claudeCliStatus can report the resolved
// path AND whether it actually exists (resolveClaudeBin returns "claude" as
// a last-resort bare name, which is NOT "installed").
function resolveClaudeBinExists(existsFn) {
  const candidates = [
    path.join(homedir(), ".local", "bin", "claude"),
    "/usr/local/bin/claude",
  ];
  for (const c of candidates) {
    try {
      if (existsFn(c)) return { installed: true, path: c };
    } catch {
      // ignore and try the next candidate
    }
  }
  return { installed: false, path: "claude" };
}

/** Best-effort read + parse of a Claude `.credentials.json`. Null on any
 *  read or parse failure (file missing, permissions, malformed JSON). */
function readCredsSnapshotAt(file) {
  try {
    return parseCredentials(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/** The LIVE login file (~/.claude/.credentials.json). */
function readCredsSnapshot() {
  return readCredsSnapshotAt(CREDENTIALS_PATH);
}

/**
 * Re-mint expired Claude OAuth credentials by shelling out to the `claude`
 * CLI — the exact fix the user performs by hand today. Mirrors getVcsBranch's
 * cpSpawn-wrapped-in-a-Promise shape.
 *
 * Triggered from exactly ONE place: `maybeRecoverCredentials` below, which is
 * called from the opencode event pump (`src/server/index.mjs`). Single-flight
 * guarded so concurrent auth errors share one refresh instead of duplicate
 * spawns.
 *
 * @returns {Promise<{ ok: boolean, reason?: "no-credentials" | "refresh-token-expired" | "failed", expiresAt?: number }>}
 */
export async function refreshClaudeCredentials() {
  if (_refreshInFlight) return _refreshInFlight;
  _refreshInFlight = doRefresh().finally(() => {
    _refreshInFlight = null;
  });
  return _refreshInFlight;
}

// ---------------------------------------------------------------------------
// Recovery gating (docs/superpowers/specs/2026-11-12-claude-seat-routing.md §3.5)
//
// Every 401 a seat request gets is reported by opencode as a session error, and
// the reactive recovery below used to treat each one as a LIVE-login problem: it
// ran `claude` against the live file (44 times on 11-12, all "refresh-token-
// expired") for failures that had nothing to do with it. The live login is only
// worth refreshing when it can matter and can work:
//   (a) the box has no Claude seats, or the failing session's conversation is
//       served by the live login (`isLiveServed`, injected by index.mjs);
//   (b) the live file holds a token;
//   (c) the live refresh has not already said "refresh-token-expired" for the
//       CURRENT content of the file (remembered until the file changes).
// ---------------------------------------------------------------------------

/** Content key of the live file when its refresh last answered "refresh-token-expired". */
let _liveRefreshDeadFor = null;

const contentKey = (raw) => (typeof raw === "string" ? createHash("sha256").update(raw).digest("hex").slice(0, 16) : null);

function readLiveRaw() {
  try {
    return readFileSync(CREDENTIALS_PATH, "utf-8");
  } catch {
    return null;
  }
}

/** Remember (or forget) what the live refresh just found out about the file's current content. */
export function rememberLiveRefreshOutcome(result, readRaw = readLiveRaw) {
  if (result?.ok === true) _liveRefreshDeadFor = null;
  else if (result?.reason === "refresh-token-expired") _liveRefreshDeadFor = contentKey(readRaw());
}

/** Test-only: forget which live-file content was found dead. */
export function _resetLiveRefreshMemory() {
  _liveRefreshDeadFor = null;
}

/** Gates (b) and (c): does the live file hold a token, and is its refresh not known to be dead? */
export function liveRefreshWorthTrying({ creds = undefined, readRaw = readLiveRaw } = {}) {
  const raw = readRaw();
  const parsed = creds !== undefined ? creds : raw == null ? null : parseCredentials(raw);
  if (!parsed || (!parsed.accessToken && !parsed.refreshToken)) return false;
  if (_liveRefreshDeadFor && contentKey(raw) === _liveRefreshDeadFor) return false;
  return true;
}

/**
 * Server-side trigger for the Claude credential auto-refresh (BET-280).
 * Called from the opencode event pump on every `session.error`; only fires
 * a refresh when the error matches our message-shape predicate (catches the
 * UnknownError wrapper the plugin throws today AND the legacy error-name
 * compatibility branch in `isClaudeCredentialError`), the live login is worth
 * refreshing (gates (a)–(c) above) AND the cooldown gate is open (catches the
 * burst). Skipped events do not consume the cooldown.
 *
 * Runs without a client attached — that's the BET-280 whole point. The
 * renderer used to drive this via an IPC channel + an SSE callback, which
 * required a chat panel for the session to be mounted in a connected client.
 * Errors on a session nobody was watching (the live failure) never recovered.
 *
 * Never throws — a rejection from `refreshClaudeCredentials` is swallowed
 * (the function logs its own outcome line and the caller doesn't await the
 * result anyway).
 *
 * @param {any} evt  opencode event from `subscribeEvents`
 * @param {{isLiveServed?: (sessionID: string|undefined) => boolean, readRaw?: () => string|null, refresh?: () => Promise<unknown>, now?: () => number}} [deps]
 */
export async function maybeRecoverCredentials(evt, { isLiveServed = undefined, readRaw = readLiveRaw, refresh = refreshClaudeCredentials, now = Date.now } = {}) {
  try {
    if (evt?.type !== "session.error") return;
    if (!isClaudeCredentialError(evt.properties?.error)) return;
    if (isLiveServed && !isLiveServed(evt.properties?.sessionID)) return;
    if (!liveRefreshWorthTrying({ readRaw })) return;
    if (!shouldAttemptRecovery(_lastRecoveryAt, now())) return;
    _lastRecoveryAt = now();
    // The refresh function logs its own outcome; we don't await it because
    // the pump must never block. A failure is benign (next event within the
    // cooldown won't retry; one past the cooldown will).
    void Promise.resolve(refresh()).catch(() => {});
  } catch (e) {
    // Defensive: a thrown predicate or unexpected shape must never escape
    // into the pump. Log so the operator can see it happened.
    console.warn("[claude-auth] maybeRecoverCredentials failed:", e?.message ?? e);
  }
}

/**
 * The environment for a `claude` CLI refresh run. `configDir` (a seat's own
 * directory) becomes CLAUDE_CONFIG_DIR so the CLI reads — and rewrites — THAT
 * seat's credentials instead of the live login. Pure; exported for tests.
 */
export function claudeRefreshEnv(baseEnv, platform, configDir = null) {
  const env = {
    ...baseEnv,
    PATH: [path.join(homedir(), ".local", "bin"), baseEnv.PATH ?? ""].filter(Boolean).join(path.delimiter),
    TERM: "dumb",
  };
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  return patchPath(env, platform);
}

/**
 * Re-mint one Claude login's OAuth credentials by running the `claude` CLI (the
 * "run claude" the user does by hand). `credentialsPath` is the file the CLI is
 * expected to rewrite: the live file by default, or `<seat dir>/.credentials.json`
 * when `configDir` points the CLI at a seat. All I/O is injectable.
 */
async function runClaudeRefresh({
  credentialsPath = CREDENTIALS_PATH,
  configDir = null,
  spawn = cpSpawn,
  now = Date.now,
  resolveBin = resolveClaudeBin,
} = {}) {
  const credsBefore = readCredsSnapshotAt(credentialsPath);

  // Pre-checks — no point spawning `claude` if we already know it can't work.
  if (!credsBefore) return { ok: false, reason: "no-credentials" };
  // `refreshTokenExpiresAt` is NOT a reason to skip the refresh: the auth
  // plugin's write-back renews the token without updating that field, so it
  // goes stale while the refresh token is still good. Short-circuiting on it
  // left Anthropic dead for ~20h while a plain `claude` run fixed it at once.
  // Always try; the file after the attempt is the verdict, and the stale
  // expiry only picks the failure reason shown to the user.
  const refreshLooksExpired = isRefreshTokenExpired(credsBefore, now());

  // Run the CLI refresh (this is the "run claude" the user does by hand).
  // Non-zero exit / spawn error (e.g. ENOENT) doesn't short-circuit — we
  // re-check the actual credentials file afterward, which is the source of
  // truth regardless of the process's exit code.
  //
  // manta-server runs as a `systemd --user` service whose PATH is the minimal
  // system PATH (/usr/local/bin:/usr/bin:/bin) — it does NOT include the
  // user's ~/.local/bin, where the `claude` CLI installer places its symlink.
  // A bare cpSpawn("claude") therefore ENOENTs, the refresh reports "failed",
  // and the auto-refresh card never clears. Resolve the binary explicitly and
  // augment PATH so the child (and any tool it re-execs) can find it.
  //
  // PATH augmentation is platform-aware: `patchPath` prepends the macOS
  // Homebrew prefix on darwin and leaves PATH byte-identical on every
  // other platform. We still need to prepend `~/.local/bin` here because
  // that's the resolver's concern, not the platform helper's — `patchPath`
  // doesn't know about Claude-specific install locations.
  const claudeBin = resolveBin();
  await new Promise((resolve) => {
    const proc = spawn(claudeBin, ["-p", ".", "--model", "haiku"], {
      cwd: tmpdir(),
      env: claudeRefreshEnv(process.env, process.platform, configDir),
      stdio: "ignore",
      timeout: 60_000,
    });
    proc.on("error", () => resolve());
    proc.on("exit", () => resolve());
  });

  const credsAfter = readCredsSnapshotAt(credentialsPath);
  const at = now();
  const outcome = classifyRefreshOutcome({ credsBefore, credsAfter, now: at });
  if (outcome === "ok") return { ok: true, expiresAt: credsAfter.expiresAt, at };
  return { ok: false, reason: refreshLooksExpired ? "refresh-token-expired" : outcome };
}

async function doRefresh() {
  const r = await runClaudeRefresh();
  rememberLiveRefreshOutcome(r);
  if (r.ok) _lastRecoverySuccessAt = Math.floor(r.at / 1000);
  return logAndReturn(r.ok ? { ok: true, expiresAt: r.expiresAt } : { ok: false, reason: r.reason });
}

// Per-seat refresh (multi-account §3): a Claude seat that is NOT read from the
// live file keeps its own directory, and its access token expires like any
// other. Same CLI run, pointed at the seat with CLAUDE_CONFIG_DIR, single-flight
// per seat directory so a slow run is never doubled.
const _seatRefreshInFlight = new Map();

/**
 * @param {{ seatId: string, dir: string }} target
 * @param {{ spawn?: any, now?: () => number, resolveBin?: () => string }} [deps]
 * @returns {Promise<{ ok: boolean, reason?: string, expiresAt?: number }>}
 */
export function refreshClaudeSeatCredentials({ seatId, dir }, deps = {}) {
  const inFlight = _seatRefreshInFlight.get(dir);
  if (inFlight) return inFlight;
  const run = runClaudeRefresh({
    credentialsPath: path.join(dir, ".credentials.json"),
    configDir: dir,
    ...deps,
  })
    .then((r) => {
      console.log("[claude-auth] seat refresh seat=%s ok=%s reason=%s expiresAt=%s", seatId, r.ok, r.reason ?? "-", r.expiresAt ?? "-");
      return r.ok ? { ok: true, expiresAt: r.expiresAt } : { ok: false, reason: r.reason };
    })
    .finally(() => {
      _seatRefreshInFlight.delete(dir);
    });
  _seatRefreshInFlight.set(dir, run);
  return run;
}

/** Refresh a Codex seat and fold the outcome into its status (same contract as
 *  refreshClaudeSeatAndNote). */
export async function refreshCodexSeatAndNote(seats, target, refresh = refreshCodexSeat) {
  const result = await refresh(target);
  try {
    await seats?.noteRefreshOutcome?.("codex", target.seatId, result);
  } catch {
    // status bookkeeping must never fail (or hide) the refresh itself
  }
  return result;
}

/**
 * The refresher for the LIVE ChatGPT (Codex) login: reads opencode's `openai`
 * entry, writes the rotated one back through opencode's own API
 * (`setProviderAuthEntry`, verified by reading it back), then mirrors it into
 * the seat directory it belongs to. See codexLiveRefresh.mjs for the rules.
 * @param {{mirrorLiveLogin?: (provider: string) => Promise<void>}|null} [seats]
 */
export function createLiveCodexRefresher(seats = null, overrides = {}) {
  return createLiveCodexRefresherCore({
    readEntry: () => readLiveCodexEntry(),
    persist: (entry) => setProviderAuthEntry("openai", entry),
    afterPersist: () => seats?.mirrorLiveLogin?.("codex"),
    // The login is not a file any more: a stable name for "the live openai login".
    flightKey: "opencode:openai",
    ...overrides,
  });
}

/** Refresh a Claude seat and fold the outcome into its status. Never throws on
 *  the bookkeeping; returns the refresh result unchanged. */
export async function refreshClaudeSeatAndNote(seats, target, refresh = refreshClaudeSeatCredentials) {
  const result = await refresh(target);
  try {
    await seats?.noteRefreshOutcome?.("claude", target.seatId, result);
  } catch {
    // status bookkeeping must never fail (or hide) the refresh itself
  }
  return result;
}

function logAndReturn(result) {
  console.log(
    "[claude-auth] refresh ok=%s reason=%s expiresAt=%s",
    result.ok,
    result.reason ?? "-",
    result.expiresAt ?? "-",
  );
  return result;
}

// ---------------------------------------------------------------------------
// Proactive pre-expiry refresh poller (BET-281)
// ---------------------------------------------------------------------------
//
// Today the access token is only refreshed reactively — `maybeRecoverCredentials`
// fires when an `session.error` matches the credential-expired predicate. The
// user eats one broken turn on every ~8h expiry window. This poller clocks
// `~/.claude/.credentials.json` and runs the existing `refreshClaudeCredentials`
// ahead of time, so the reactive path becomes a backup rather than the only
// line of defense.
//
// Shape mirrors `startCleanupPoller` / `createCleanupSweep` in servePage.mjs:
// factory body guarded by an `inFlight` boolean so a slow tick can't overlap
// the next, immediate `sweep()` at startup, `setInterval` with `unref()` so
// the timer never holds the event loop open.
//
// Every minute, because the `claude` CLI only renews a token in its last 5
// minutes (the lead time inside `shouldRefreshAhead`): a slower sweep left a
// login expired for minutes, and a task on a machine, which can't renew it
// itself, failed. What is already expired, and Codex, is tried every 10 min.

const CREDENTIAL_REFRESH_MS = 60 * 1000;
const EXPIRED_RETRY_MS = 10 * 60 * 1000;

export function createCredentialRefreshSweep({
  readCreds = readCredsSnapshot,
  refresh = refreshClaudeCredentials,
  shouldRefresh = shouldRefreshAhead,
  now = Date.now,
  // Multi-account (§3): the seats the LIVE file does not cover. Each is a
  // `{seatId, dir}`; the sweep refreshes it ahead of expiry exactly like the
  // live login. No seats (the default) → the sweep is exactly what it was.
  listSeatTargets = async () => [],
  readSeatCreds = (dir) => readCredsSnapshotAt(path.join(dir, ".credentials.json")),
  refreshSeat = refreshClaudeSeatCredentials,
  // Codex seats that are NOT opencode's live login: each `{seatId, file}` is
  // refreshed when its access token is within the 5-minute margin of expiry
  // (the refresh token rotates, so this must run before it is needed, not after
  // a 401). No seats (the default) → nothing happens.
  listCodexTargets = async () => [],
  readCodexExpiresAt = readCodexExpiry,
  refreshCodex = refreshCodexSeat,
  // The LIVE Codex login (opencode's own `openai` entry). opencode only
  // refreshes it on a model request, so an idle box lets it expire and the usage
  // poll 401s forever; this refreshes it ahead of expiry. The callback decides
  // for itself whether a refresh is due (it re-reads the entry). Null → nothing.
  refreshLiveCodex = null,
  // Seat-routing spec §3.5 (b)+(c): the live login is only refreshed while its
  // file holds a token and its refresh has not already said "refresh-token-
  // expired" for this very content. Seat refreshes are never gated by it.
  liveRefreshWorthIt = (creds) => liveRefreshWorthTrying({ creds }),
} = {}) {
  let inFlight = false;
  const tried = new Map(); // login → its last try
  const mayTry = (key, waits) => {
    if (waits && now() - (tried.get(key) ?? -Infinity) < EXPIRED_RETRY_MS) return false;
    tried.set(key, now());
    return true;
  };
  const isDue = (key, creds) => shouldRefresh(creds, now()) && mayTry(key, !(creds?.expiresAt > now()));

  async function sweep() {
    if (inFlight) return;
    inFlight = true;
    try {
      const creds = readCreds();
      if (liveRefreshWorthIt(creds) && isDue("live", creds)) {
        try {
          await refresh();
        } catch {
          // never throw — a refresh failure must not kill the timer
        }
      }
      let targets = [];
      try {
        targets = (await listSeatTargets()) ?? [];
      } catch {
        // a seat-store problem must never take the live refresh down with it
      }
      for (const target of targets) {
        try {
          if (isDue(target.dir, readSeatCreds(target.dir))) await refreshSeat(target);
        } catch {
          // one seat failing must not stop the next
        }
      }
      if (!mayTry("codex", true)) return;
      if (refreshLiveCodex) {
        try {
          await refreshLiveCodex();
        } catch {
          // never throw — and never stop the seat refreshes below
        }
      }
      let codexTargets = [];
      try {
        codexTargets = (await listCodexTargets()) ?? [];
      } catch {
        // as above: never take the other refreshes down
      }
      for (const target of codexTargets) {
        try {
          if (shouldRefreshCodexAhead(await readCodexExpiresAt(target.file), now())) await refreshCodex(target);
        } catch {
          // one seat failing must not stop the next
        }
      }
    } finally {
      inFlight = false;
    }
  }

  return { sweep };
}

export function startCredentialRefreshPoller({ intervalMs = CREDENTIAL_REFRESH_MS, seats = null, liveCodex = createLiveCodexRefresher(seats) } = {}) {
  const { sweep } = createCredentialRefreshSweep({
    refreshLiveCodex: liveCodex ? () => liveCodex.refresh() : undefined,
    listSeatTargets: seats ? () => seats.claudeRefreshTargets() : undefined,
    // A refresh whose refresh token is known-expired marks the seat "expired"
    // (and a later success clears it) — see accounts.noteRefreshOutcome.
    refreshSeat: seats ? (target) => refreshClaudeSeatAndNote(seats, target) : undefined,
    listCodexTargets: seats ? () => seats.codexRefreshTargets() : undefined,
    refreshCodex: seats ? (target) => refreshCodexSeatAndNote(seats, target) : undefined,
  });
  return startPoller(sweep, /** @type {any} */ ({ intervalMs, label: "opencode-credentials" }));
}

// ---------------------------------------------------------------------------
// Commands, agents, file search
// ---------------------------------------------------------------------------

/** Skills opencode knows about (GET /api/skill). V2 no longer lists skills as
 *  commands, so the composer's slash menu gets them from here. A failure is
 *  reported as "no skills" — commands must keep working without them. */
// Commands, skills and agents are LOCATION-scoped: a project's own
// `.opencode/commands` only show up when the request names its directory.
const locationOf = (directory) => (typeof directory === "string" && directory ? { location: { directory } } : {});

async function listSkills(directory) {
  try {
    const raw = (await ocCall("listSkills", (c, o) => c.skill.list(locationOf(directory), o)))?.data ?? [];
    return raw
      .filter((s) => typeof s?.id === "string" && s.id)
      .map((s) => ({ id: s.id, description: typeof s.description === "string" ? s.description : undefined }));
  } catch {
    return [];
  }
}

/** List slash commands plus skills (V2 reports only name + description).
 *  A skill hides a command of the same name: the command would be a wrapper
 *  (e.g. one an installer generates with `subtask: true`), which runs the skill
 *  in an isolated subagent that can't see the conversation, while the skill
 *  itself runs inline in the session — what typing `/<skill>` means.
 *  With a `directory` the project's own commands are included, and each entry
 *  is decorated `background: true` when `backgroundNames(directory)` (the N3
 *  reader) proves its definition runs in the background. An unreadable N3
 *  source never fails the list — nothing is marked.
 *  @param {{ directory?: string, backgroundNames?: (directory?: string) => Promise<Set<string>> }} [opts]
 *  @returns {Promise<Array<{ name: string, description?: string, source?: string, background?: true }>>}
 */
export async function listCommands({ directory, backgroundNames } = {}) {
  const [commands, skills] = await Promise.all([listRawCommands(directory), listSkills(directory)]);
  const skillNames = new Set(skills.map((s) => s.id));
  const list = [
    ...commands.filter((c) => !skillNames.has(c.name)),
    ...skills.map((s) => ({ name: s.id, description: s.description, source: "skill" })),
  ];
  if (typeof backgroundNames !== "function") return list;
  let names;
  try {
    names = await backgroundNames(directory);
  } catch (e) {
    console.warn("[opencode] background command names unavailable:", e?.message ?? e);
    return list;
  }
  if (!(names instanceof Set) || names.size === 0) return list;
  // A skill always runs inline, whatever a same-named command definition says.
  return list.map((c) => (c.source !== "skill" && names.has(c.name) ? { ...c, background: true } : c));
}

async function listRawCommands(directory) {
  const raw = (await ocCall("listCommands", (c, o) => c.command.list(locationOf(directory), o)))?.data ?? [];
  return raw.map((c) => ({
    name: String(c.name ?? ""),
    description: typeof c.description === "string" ? c.description : undefined,
    source: typeof c.source === "string" ? c.source : undefined,
    argumentHint: typeof c.argumentHint === "string" ? c.argumentHint : undefined,
    agent: typeof c.agent === "string" ? c.agent : undefined,
    model: typeof c.model === "string" ? c.model : undefined,
    template: typeof c.template === "string" ? c.template : undefined,
  }));
}

/** List primary and sub-agents.
 *  @returns {Promise<Array<{ name: string, description?: string, mode?: string, [key: string]: any }>>}
 */
export async function listAgents() {
  const raw = (await ocCall("listAgents", (c, o) => c.agent.list(undefined, o)))?.data ?? [];
  return raw.map((a) => ({
    name: String(a.id ?? a.name ?? ""),
    description: typeof a.description === "string" ? a.description : undefined,
    mode: typeof a.mode === "string" ? a.mode : undefined,
    native: typeof a.native === "boolean" ? a.native : undefined,
    builtIn: typeof a.builtIn === "boolean" ? a.builtIn : undefined,
    model:
      a.model && typeof a.model.providerID === "string" && typeof (a.model.id ?? a.model.modelID) === "string"
        ? { providerID: a.model.providerID, modelID: a.model.id ?? a.model.modelID }
        : undefined,
  }));
}

/** File search under a directory (GET /api/fs/find), as project-relative paths.
 *  @param {{ query: string, directory: string }} opts
 *  @returns {Promise<string[]>}
 */
export async function findFiles({ query, directory }) {
  const rows = (await ocCall("findFiles", (c, o) => c.file.find({ location: { directory }, query, limit: 50 }, o)))?.data ?? [];
  return rows.map((r) => (typeof r === "string" ? r : r?.path)).filter((p) => typeof p === "string");
}

/**
 * List configured opencode references (BET-1023).
 *
 * GET /api/reference returns a location-scoped payload:
 *   { location: { directory, project }, data: Reference.Info[] }
 * where each Info is
 *   { name, path, description?, hidden?,
 *     source: { type: "local", path, ... } | { type: "git", repository, branch?, ... } }
 *
 * We project each entry down to the flat shape the renderer needs for
 * `@`-mention autocomplete and the Settings list: alias (name) plus either a
 * local path or a git repository+branch, and an optional description.
 * Hidden references are kept — Manta's typeahead only renders non-hidden ones
 * (see useTypeahead), mirroring opencode's own autocomplete semantics.
 */
export async function listReferences() {
  const body = await ocCall("reference", (c, o) => c.reference.list(undefined, o), {
    onHttpError: (f) => {
      throw plainError("reference", f);
    },
  });
  const data = Array.isArray(body?.data) ? body.data : [];
  return data.map((r) => {
    const out = { name: r.name };
    if (r.description !== undefined) out.description = r.description;
    if (r.hidden !== undefined) out.hidden = r.hidden;
    if (r.source?.type === "git") {
      out.repository = r.source.repository;
      if (r.source.branch !== undefined) out.branch = r.source.branch;
    } else {
      out.path = r.path;
    }
    return out;
  });
}

/**
 * Invoke a slash command inside a session (POST /api/session/{id}/command
 * {name, text}); the expanded template arrives as the next user message.
 *
 * V2's command route takes no message id, so — unlike a prompt — a command
 * carries no delivery receipt.
 *
 * `userTyped`: the user typed this command in the app, so it counts as their message for Ask (chatCommandRules.mjs). Only the app's own
 * run-command handler (rpc.mjs) sets it.
 *
 * `noSync` skips the model/agent sync (N2): a command whose definition always
 * runs in the background makes its own child session, and the parent's
 * agent/model must stay exactly as they are, even mid-turn.
 *
 * @param {{ sessionId: string, command: string, arguments: string, attachments?: Array<{ remotePath: string, mime: string, filename?: string }>, model?: { providerID: string, modelID: string, variant?: string }, agent?: string, delivery?: "steer"|"queue", noSync?: boolean, userTyped?: boolean, signal?: AbortSignal }} opts
 */
export async function runCommand({ sessionId, command, arguments: argumentsStr, attachments, model, agent, delivery, noSync, userTyped, signal }) {
  // A skill isn't a V2 command (the command route 404s it, or runs a same-named
  // wrapper as a subagent): send `/<skill> <args>` as a prompt with the skill
  // attached, the way opencode's own composer does — opencode inlines the
  // skill's content into that user message. (A prompt carries its own id, so
  // it needs no command-origin correlation.)
  if ((await listSkills()).some((s) => s.id === command)) {
    const head = `/${command}`;
    const args = (argumentsStr ?? "").trim();
    return sendPrompt({
      sessionId,
      text: args ? `${head} ${args}` : head,
      model,
      agent,
      attachments,
      skills: [{ id: command, start: 0, end: head.length, value: head }],
      delivery,
      signal,
      ...(userTyped ? { sourceRef: USER_COMMAND_REF } : {}),
    });
  }
  // A set `delivery` joins the running turn: never switch its model/agent (see sendPrompt).
  if (!delivery && !noSync) await syncSessionControls(sessionId, { model, agent, signal });
  const sent = await fileInputs(sessionId, attachments, { model: delivery || noSync ? undefined : model, signal });
  // Never the note in the arguments: OpenCode substitutes them into a command's !`…` shell lines.
  const args = neutraliseNoteMarker(argumentsStr ?? "");
  const files = sent.saved.length ? [...sent.files, attachedFilesNoteFile(sent.saved)] : sent.files;
  const body = { name: command, text: args };
  if (files.length) body.files = files;
  if (delivery) body.delivery = delivery;
  // The command's user message is created by V2 itself, so it carries an id
  // manta-server did not choose: open a correlation window for it (§3).
  takeFreshChat(sessionId); // a command is something sent into the chat: the owner's next message does not begin it
  const win = commandCorrelator.openWindow(sessionId, { name: command, arguments: args, userTyped });
  /** @type {import("./opencodeClient.mjs").HttpFailure|null} */
  let refused = null;
  try {
    await ocCall("runCommand", (c, o) => c.session.command({ ...body, sessionID: sessionId }, o), {
      // Propagate the caller's bounded deadline signal to the actual POST (the
      // admission engine bounds every oc call; without this a hung command POST
      // would never surface as the "unknown" uncertainty it is).
      signal,
      ignoreBody: true,
      onHttpError: (f) => {
        refused = f;
      },
    });
  } catch (e) {
    win.finish({ ok: false });
    throw e;
  }
  if (refused) {
    win.finish({ ok: false, status: refused.status });
    const err = /** @type {Error & { status?: number }} */ (new Error(`opencode runCommand ${refused.status}: ${refused.text}`));
    // Carry the real HTTP status so admission can tell a DEFINITIVE 4xx
    // refusal (→ failed, proven not accepted) from anything else (→ unknown,
    // never resent).
    err.status = refused.status;
    throw err;
  }
  win.finish({ ok: true });
}

// ---------------------------------------------------------------------------
// SSE event subscription
// ---------------------------------------------------------------------------

// Transport used by the long-lived SSE stream. Production = the real global
// `fetch` (undici) — deliberately NOT the pooled ocFetch transport (a keep-alive
// pool socket would be pinned forever by a streaming body). Tests can override
// this to simulate a controllable SSE response without a live opencode server.
let eventStreamTransport = null;
/** Test-only: override the transport the event stream dispatches through.
 *  Pass null to restore the default (global fetch). */
export function _setEventStreamTransport(fn) {
  eventStreamTransport = fn;
}
async function eventFetch(url, init) {
  return (eventStreamTransport ?? fetch)(url, await withAuth(init));
}

/**
 * Incremental SSE framer, linear in bytes received. Events are separated by a
 * double newline ("\n\n" only). `push(text)` takes the next decoded piece and
 * returns the `data:` payload (lines joined with "\n") of every event completed
 * by it; event:/id:/retry:/comment lines (V2's `: heartbeat`) are ignored and
 * events with no data are dropped.
 *
 * Why not `buf += piece; buf.indexOf("\n\n")`: a single event can be megabytes,
 * delivered in ~64 KB reads. Concatenating onto a growing string and rescanning
 * from 0 on every read is quadratic. Here pieces accumulate in an array, only
 * NEW text is searched (plus a one-char carry for a separator split across
 * reads), and the pieces are joined once when an event completes.
 */
export function createSseFramer() {
  let pieces = [];
  let endsWithNewline = false;

  const payloadOf = (chunk) => {
    let data = "";
    for (const line of chunk.split("\n")) {
      if (line.startsWith("data:")) {
        data += (data ? "\n" : "") + line.slice(5).trimStart();
      }
    }
    return data;
  };

  return {
    push(text) {
      const out = [];
      if (!text) return out;
      let start = 0;
      // Separator split across reads: pending ends "\n" and this piece starts "\n".
      if (endsWithNewline && text.charCodeAt(0) === 10) {
        const data = payloadOf(pieces.join("").slice(0, -1));
        if (data) out.push(data);
        pieces = [];
        endsWithNewline = false;
        start = 1;
      }
      let idx;
      while ((idx = text.indexOf("\n\n", start)) >= 0) {
        pieces.push(start === 0 && idx === text.length ? text : text.slice(start, idx));
        const data = payloadOf(pieces.join(""));
        pieces = [];
        if (data) out.push(data);
        start = idx + 2;
      }
      if (start < text.length) {
        const rest = start === 0 ? text : text.slice(start);
        pieces.push(rest);
        endsWithNewline = rest.charCodeAt(rest.length - 1) === 10;
      } else if (start > 0) {
        endsWithNewline = false;
      }
      return out;
    },
  };
}

/**
 * Stall detector for the opencode event stream. opencode sends a `: heartbeat` comment every 15 s, so a stream that
 * is open but silent for long enough is dead (a half-open socket nothing else would ever notice). It is armed only
 * after a heartbeat has been seen on THIS connection — an opencode that sends none while idle must never trigger a
 * reconnect loop — and the threshold is the larger of `minMs` and `factor` × the longest heartbeat gap observed.
 */
export function createStallMonitor({ now = Date.now, minMs = 90_000, factor = 3 } = {}) {
  let lastByteAt = now();
  let lastBeatAt = null;
  let longestGapMs = 0;
  return {
    /** Every decoded piece read off the stream. */
    onText(text) {
      const t = now();
      lastByteAt = t;
      if (typeof text === "string" && text.includes(": heartbeat")) {
        if (lastBeatAt != null) longestGapMs = Math.max(longestGapMs, t - lastBeatAt);
        lastBeatAt = t;
      }
    },
    armed: () => lastBeatAt != null,
    thresholdMs: () => Math.max(minMs, factor * longestGapMs),
    silentMs: () => now() - lastByteAt,
    stalled() {
      return lastBeatAt != null && now() - lastByteAt > Math.max(minMs, factor * longestGapMs);
    },
  };
}

/**
 * Subscribe to opencode events: ONE global `GET /api/event` stream carries every
 * session of every directory (V2 has no per-directory streams), reconnecting
 * after 1.5 s on any drop. There is no replay: every (re)connect calls
 * `opts.onConnect({ reconnect })` so the caller can re-read what it missed
 * (`reconnect` is false for the very first connect). The cached model catalogue
 * is marked stale here, on every connect and on `model.updated`.
 *
 * @param {(event: object) => void} onEvent
 * `opts.onDisconnect()` fires when an established stream drops (events may have
 * been missed until the next `onConnect`).
 *
 * A stream that goes silent (see `createStallMonitor`) is aborted, so the normal reconnect + resync runs.
 *
 * @param {{ onConnect?: (info: { reconnect: boolean }) => void, onDisconnect?: () => void, reconnectMs?: number,
 *   stall?: { minMs?: number, factor?: number, checkMs?: number, now?: () => number } }} [opts]
 * @returns {() => void} stop
 */
export function subscribeEvents(onEvent, opts = {}) {
  const reconnectMs = opts.reconnectMs ?? 1500;
  const stallCfg = opts.stall ?? {};
  let stopped = false;
  let controller = null;
  let connects = 0;

  (async function loop() {
    while (!stopped) {
      controller = new AbortController();
      try {
        const res = await eventFetch(apiUrl("/api/event"), {
          signal: controller.signal,
          headers: { accept: "text/event-stream" },
        });
        if (!res.ok || !res.body) throw new Error(`opencode SSE ${res.status}: ${res.statusText}`);
        const reconnect = connects++ > 0;
        console.log(`[opencode-bus] stream CONNECTED${reconnect ? " (reconnect)" : ""}`);
        // Anything said while the stream was down is lost, "model.updated" included. A reconnect may also be a restarted
        // opencode, which lists providers before their sign-ins have loaded.
        invalidateProvidersCache({ restarted: reconnect });
        try {
          opts.onConnect?.({ reconnect });
        } catch (e) {
          console.warn("[opencode-bus] onConnect failed:", e?.message ?? e);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        const framer = createSseFramer();
        const stall = createStallMonitor(stallCfg);
        const ctl = controller;
        const stallTimer = setInterval(() => {
          if (!stall.stalled()) return;
          console.warn(`[opencode-bus] stream STALLED: nothing for ${Math.round(stall.silentMs() / 1000)}s (limit ${Math.round(stall.thresholdMs() / 1000)}s); reconnecting`);
          ctl.abort();
        }, stallCfg.checkMs ?? 10_000);
        stallTimer.unref?.();
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            const piece = dec.decode(value, { stream: true });
            stall.onText(piece);
            for (const data of framer.push(piece)) {
              try {
                const event = JSON.parse(data);
                // Also how opencode says it has applied its config after starting: what was read before that is provisional.
                if (event?.type === "model.updated") invalidateProvidersCache();
                onEvent(event);
              } catch {
                // skip malformed event
              }
            }
          }
        } finally {
          clearInterval(stallTimer);
          try { reader.releaseLock(); } catch { /* already released */ }
          controller.abort(); // always abort to release the connection
        }
      } catch {
        /* reconnect on error or AbortError from stop() */
      }
      if (!stopped) {
        console.log("[opencode-bus] stream DISCONNECTED");
        try {
          opts.onDisconnect?.();
        } catch (e) {
          console.warn("[opencode-bus] onDisconnect failed:", e?.message ?? e);
        }
        await sleep(reconnectMs);
      }
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
  };
}

// ---------------------------------------------------------------------------
// BET-354: in-app Claude connect flow
// ---------------------------------------------------------------------------
//
// The renderer's connect card spawns `claude auth login` on the box, streams
// its output via the existing pty bus, feeds the Anthropic callback code back
// through pty:write, and polls for completion. This module owns the IO: the
// completion-detection file stat + the opencode restart + the connected[]
// verification. Pure logic (URL extraction, classifyClaudeLoginProgress) lives
// in claudeAuth.mjs and is unit-tested there. The credential-overwrite hazard
// the POC flagged is mitigated by the file-mtime check in
// `pollClaudeLogin` — the flow only advances when the credentials file was
// modified AFTER the card mounted, so an existing valid login is never
// silently destroyed.
//
// BET-359 fold-in (BET-367 §4): the connect flow takes a one-shot snapshot
// of the existing credentials file at `startClaudeLogin` time
// (`backupClaudeCredentials` in claudeAuth.mjs) BEFORE the renderer spawns
// `claude auth login`. The backup path is plumbed through to
// `pollClaudeLogin` via the `backupPath` arg; on `"completed"` we validate
// the freshly-written file and call `restoreFromBackup` to roll back to
// the snapshot if the new file is empty / malformed.

import { stat as fsStat } from "node:fs/promises";
import { restartOpencode as restartOpencodeImpl } from "./opencodeAdmin.mjs";

/**
 * Poll the credentials file + opencode status. Called by the connect card on
 * its periodic tick (every 1s while `kind === "waiting"` or
 * `kind === "needsClaudeLogin"`).
 *
 * State machine:
 *   - `"no-file"`     — credentials file is missing. Keep polling.
 *   - `"pre-existing"`— file exists but was last modified BEFORE the card
 *                       mounted. The user already had a working login and
 *                       did not complete a fresh OAuth. Stop polling with
 *                       `ok: false` and a distinct reason; the renderer
 *                       surfaces this as a fail with the right copy.
 *   - `"completed"`   — file exists and was modified AT or AFTER the card
 *                       mounted. Call `restartOpencode()` (BET-354: a
 *                       restart is needed — verified live by BET-352 POC;
 *                       the Claude auth plugin reads the file at
 *                       startup, not at request time, despite the
 *                       RESULTS.md Q4 "no restart required" claim that was
 *                       not exercised against the positive path). Then
 *                       poll `GET /provider` until `anthropic` appears in
 *                       `connected[]` (or until the 15s deadline).
 *
 * BET-359 fold-in: when `backupPath` is supplied (set by `startClaudeLogin`),
 * the `"completed"` branch validates the freshly-written file and rolls
 * back from the snapshot via `restoreFromBackup` if the new file is empty
 * / malformed. A rollback is surfaced as `restore: { restored: true }` in
 * the response — never silent.
 *
 * Never throws. `restartOpencode` failure is non-fatal — the renderer can
 * still see `connected: true` on a slower retry.
 *
 * @param {{
 *   startedAt?: number,
 *   restartOpencode?: typeof restartOpencodeImpl,
 *   getProviders?: typeof getProviders,
 *   now?: number,
 *   backupPath?: string | null,
 *   validator?: (rawFileText: string) => boolean,
 *   credentialsPath?: string,
 *   isolated?: boolean,
 * }} [args]
 * @returns {Promise<
 *   | { state: "no-file" }
 *   | { state: "pre-existing" }
 *   | { state: "completed"; restart: { ok: true } | { ok: false; error: string }; connected: boolean; restartAttempts: number; restore?: { restored: true, from: string, to: string } | { restored: false, reason: string, error?: string } }
 * >}
 */
export async function pollClaudeLogin({
  startedAt,
  restartOpencode = restartOpencodeImpl,
  getProviders: getProvidersImpl = getProviders,
  now = Date.now(),
  backupPath = null,
  validator = defaultCredentialsValidator,
  // Multi-account seat sign-in: the login ran with CLAUDE_CONFIG_DIR pointing at
  // the new seat's own directory, so progress is read from THAT file and the
  // live login is not involved at all — nothing to roll back and nothing to
  // restart (opencode keeps serving the live login untouched).
  credentialsPath = CREDENTIALS_PATH,
  isolated = false,
} = {}) {
  let stat;
  try {
    stat = await fsStat(credentialsPath);
  } catch {
    stat = { mtimeMs: null };
  }
  const progress = classifyClaudeLoginProgress(stat, startedAt);
  if (progress !== "completed") {
    return { state: progress };
  }
  if (isolated) {
    return {
      state: "completed",
      restart: { ok: true },
      connected: true,
      restartAttempts: 0,
      restore: { restored: false, reason: "isolated" },
    };
  }

  // BET-359: validate the freshly-written file BEFORE bouncing opencode.
  // A `claude auth login` that overwrote the file with an empty / malformed
  // blob (mid-OAuth crash, disk-full, CLI bug) would otherwise be observed
  // as "completed" by the mtime check, and the subsequent restart would
  // leave every running session holding a half-broken token. The rollback
  // happens HERE — before restart — so a restored file is what opencode
  // sees on its next boot. Never throws (restoreFromBackup is contractually
  // non-throwing), so the surrounding flow is unaffected by a restore.
  const restore = await restoreFromBackup({
    credentialsFile: CREDENTIALS_PATH,
    backupPath,
    validator,
  });

  // Credentials updated → bounce opencode so the new tokens are read at
  // startup. Mirrors the desktop `restartOpencode()` from the existing
  // providers/subagents flow but called from the server side of the
  // connect card (the rpc.mjs wiring invokes it through this helper so
  // the restart happens with NO renderer involvement — the connect card
  // can be in any state, including "user is on another tab").
  //
  // We retry the restart up to 2 times because the `applying` phase in
  // ConnectProvider.tsx already polls `connected[]` and we want the second
  // restart attempt to win even if the first lost a systemctl race (the
  // opencode-serve unit may still be "activating" on the first try after
  // a fresh boot). The renderer's own 30s readiness poll (ConnectProvider
  // `applying` phase) is the source of truth for "user sees done".
  let restartResult;
  for (let attempt = 0; attempt < 2; attempt++) {
    restartResult = await restartOpencode();
    if (restartResult?.ok) break;
  }

  // Probe the provider list — opencode usually needs a moment to bind +
  // re-scan the auth store after a restart, so the first call often returns
  // an empty `connected[]`. The renderer's 30s readiness poll covers the
  // case where even our two-call attempt misses; this probe exists only so
  // a server-side caller (or a future non-renderer consumer) has a hint.
  let connected = false;
  try {
    const { connected: ids } = await getProvidersImpl();
    connected = Array.isArray(ids) && ids.includes("anthropic");
  } catch {
    connected = false;
  }

  return {
    state: "completed",
    restart: restartResult,
    connected,
    restartAttempts: 2,
    restore,
  };
}
