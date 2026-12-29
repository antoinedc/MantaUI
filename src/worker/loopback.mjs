// The server address the add-ons and Manta's tools use on a worker: `127.0.0.1`. No box token exists on the machine.
//
// Each request becomes a `tool.call` of the calling session's conversation, run at the server from its allowlist. The running tool
// call is put in the journal first (`flush`), because the server checks the call against the stored conversation.
//
// `git_publish` is sent only once this machine's commits are on the box: the server publishes what it has there.
//
// With a `token` (a server of the user's own, where other tasks share the loopback interface) every request needs it, reads too.
//
// `secrets_provide` is answered once the secret's file is on this machine (secrets.mjs).
//
// Answered here, never sent: what the add-ons ask before a model step (the box is too far to ask each time, and for a task on a
// machine the answer is fixed), the Claude sign-in add-on's questions about seats, `git_fetch`, which needs this machine's files, and
// `resource_snapshot`, whose figures are this machine's own.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { resourceSnapshot } from "../server/resourceSnapshot.mjs";
import { TOOL_SCOPE } from "../server/toolScopes.mjs";
import { FileRefusal } from "./files.mjs";

const NO_SEAT = { seatId: null, live: true }; // the Claude add-on then uses its placeholder login, which the edge replaces
/** A task's session is never a chat Manta leads, never handed off. */
const LOCAL = {
  "GET /api/agents/lead-brief": { text: "" },
  "GET /api/handoff/result-wake": { verdict: "run" },
  // the box's guard keeps a chat to its project's folders; this machine holds only the task's own, and an edit must not need the link
  "POST /api/agent/write-check": { refuse: null },
  "GET /api/accounts/resolve": NO_SEAT,
  "POST /api/accounts/limit": NO_SEAT,
  "POST /api/accounts/refresh": NO_SEAT,
};
/** A frame holds 1 MiB; the rest is the envelope's. */
const MAX_BODY_BYTES = 900 * 1024;
/** media_save may carry its bytes: they are uploaded, not framed. */
const MAX_MEDIA_BODY_BYTES = 140 * 1024 * 1024;
const FAILED = {
  unreachable: [503, "Manta's server could not be reached; nothing was done."],
  timeout: [504, "Manta's server did not answer in time."],
  outcome_unknown: [504, "The connection to Manta's server was lost: this may or may not have happened. Check before doing it again."],
  denied: [403, "This is not available to a task on a separate machine."],
  not_found: [404, "Manta's server does not know this conversation."],
  too_large: [413, "Too large."],
  busy: [503, "Manta's server is busy; try again."],
  unsupported: [501, "Manta's server does not support this."],
  failed: [502, "Manta's server could not do this."],
};

const digest = (s) => createHash("sha256").update(s).digest();

export function createLoopback({ token, core, conversationOf, rootConversation, flush, deliver, fetchCopy, prepareFile = async (_convId, _pathname, payload) => payload, architect = () => false, secretFile = async () => { throw new Error("this worker keeps no secrets"); }, ulid, ready, log = () => {} }) {
  async function answer(req) {
    if (token && !timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${token}`))) return [401, { error: "unauthorized" }];
    const url = new URL(req.url, "http://127.0.0.1");
    const local = `${req.method} ${url.pathname}`;
    if (Object.hasOwn(LOCAL, local)) return [200, LOCAL[local]];
    // which groups of Manta's tools the session keeps (src/server/toolScopes.mjs)
    if (local === "GET /api/agents/tool-set") return [200, { keep: architect() ? [TOOL_SCOPE.architect] : [] }];
    if (local === "GET /api/resource-snapshot") {
      const snapshot = await resourceSnapshot({ directory: url.searchParams.get("directory") });
      return [snapshot.ok ? 200 : 400, snapshot];
    }
    if (!["GET", "POST", "DELETE"].includes(req.method)) return [405, { error: "method not allowed" }];
    const most = url.pathname === "/api/media" ? MAX_MEDIA_BODY_BYTES : MAX_BODY_BYTES;
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size <= most) chunks.push(c);
    }
    if (size > most) return [413, { error: FAILED.too_large[1] }];
    let payload;
    if (size) {
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return [400, { error: "the body is not JSON" }];
      }
    }
    await ready;
    // an add-on's own question names no session: a GET goes under the task's root, for the server's allowlist to judge
    const sessionId = url.searchParams.get("sessionID") || payload?.sessionID;
    const convId = sessionId ? await conversationOf(sessionId) : req.method === "GET" ? rootConversation() : null;
    if (!convId) return [409, { error: "no conversation on this worker matches this session" }];
    if (req.method === "POST" && url.pathname === "/api/agent/fetch") {
      try {
        return [200, await fetchCopy(convId, payload?.branch)];
      } catch (e) {
        log("warn", `git_fetch failed: ${e?.message}`);
        return [200, { ok: false, error: "fetch_failed", message: `The fetch failed: ${e?.message}` }];
      }
    }
    if (req.method === "POST" && url.pathname === "/api/agent/publish") {
      try {
        await deliver(convId);
      } catch (e) {
        log("warn", `git_publish: the delivery failed: ${e?.message}`);
        return [200, { ok: false, error: "delivery_failed", message: `Nothing was published: this task's latest commits could not be delivered to the box (${e?.message}). Try git_publish again.` }];
      }
    }
    if (req.method === "POST") {
      try {
        payload = await prepareFile(convId, url.pathname, payload);
      } catch (e) {
        if (e instanceof FileRefusal) return [403, { error: e.message }];
        throw e;
      }
      if (Buffer.byteLength(JSON.stringify(payload ?? null)) > MAX_BODY_BYTES) return [413, { error: FAILED.too_large[1] }];
    }
    await flush(convId);
    const r = await core.toolCall({ callId: ulid(), convId, method: req.method, path: `${url.pathname}${url.search}`, payload });
    // the answer names a file: it is brought here first
    if (!r.error && r.status === 200 && local === "POST /api/secrets/provide") {
      try {
        await secretFile(convId, payload?.key);
      } catch (e) {
        log("warn", `secrets_provide: ${e.message}`);
        return [502, { error: `The secret could not be brought to this machine: ${e.message}` }];
      }
    }
    if (!r.error) return [r.status, r.body];
    const [status, message] = FAILED[r.error] ?? FAILED.failed;
    return [status, { error: r.message || message }];
  }

  const server = createServer((req, res) => {
    answer(req)
      .catch((e) => {
        log("error", `${req.method} ${req.url.split("?")[0]}: ${e?.message}`);
        return [500, { error: "the worker could not handle this request" }];
      })
      .then(([status, body]) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(status === 204 ? undefined : JSON.stringify(body));
      });
  });

  return {
    /** `port`, or `{ fd }`: a socket already listening (systemd holds it). → the address, `http://127.0.0.1:<port>`. */
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        const listening = () => resolve(`http://127.0.0.1:${server.address().port}`);
        if (typeof port === "object") server.listen(port, listening);
        else server.listen(port, "127.0.0.1", listening);
      });
    },
    close() {
      server.closeAllConnections();
      return new Promise((r) => server.close(() => r()));
    },
  };
}
