// The one WebSocket the worker dials out, and the HTTPS addresses beside it: both carry the worker's own credential and nothing else.
// What the frames mean and in which order they go is the worker core's business; this only moves them and keeps the link alive:
// a ping when quiet (15 s), a new socket when nothing is heard (45 s), after a lost one (1 → 30 s, with jitter) or when the clock
// jumped (a paused machine woke). A refusal stops the dialling for good: `onRefused` decides what comes next.
import WebSocket from "ws";
import { CLOSE, decode, draft, encode, HTTP, MAX_FRAME_BYTES, stamp, SUBPROTOCOL, TIMERS } from "../shared/workerProtocol/index.mjs";

const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const HANDSHAKE_MS = 10000;
/** A tick this much later than due means the machine was asleep. */
const CLOCK_JUMP_MS = 10000;

/** `(path, init) → Response` on the server, as this worker. A redirect is an error: the credential goes nowhere else. */
export function createApi({ url, credential, fetch: fetchImpl = fetch }) {
  return (path, init = {}) => fetchImpl(`${url().replace(/\/+$/, "")}${path}`, { ...init, redirect: "error", headers: { ...init.headers, authorization: `Worker ${credential()}` } });
}

export function createLink({ url, credential, core, ulid, onRefused, onState = () => {}, log = () => {}, now = Date.now, random = Math.random, tickMs = 1000, Socket = WebSocket }) {
  const address = `${url.replace(/\/+$/, "").replace(/^http/, "ws")}${HTTP.link}`;
  let socket = null;
  let stopped = false;
  let backoff = BACKOFF_FIRST_MS;
  let timers = { heartbeatMs: TIMERS.heartbeatMs, deadAfterMs: TIMERS.deadAfterMs };
  let retry = null;
  let tick = null;
  let lastTick = now();
  let lastReceived = 0;
  let lastSent = 0;
  const unknown = new Set();

  function transmit(frame) {
    if (socket?.readyState !== 1) return; // the journal replays it, tool calls are sent again after the next welcome
    socket.send(encode(frame));
    lastSent = now();
  }

  /** The socket is finished; nothing more is heard from it. */
  function release() {
    const old = socket;
    socket = null;
    core.offline();
    old?.terminate();
  }

  function refused(reason) {
    if (stopped) return;
    stop();
    onState("refused");
    onRefused(reason);
  }

  function lost(of, code) {
    if (socket !== of) return;
    release();
    if (stopped) return;
    if (code === CLOSE.refused || code === CLOSE.foreign) return refused("revoked");
    if (code === CLOSE.version) return refused("version");
    onState("offline");
    const wait = Math.round(backoff * (0.5 + random() * 0.5));
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    log("info", `link lost${code ? ` (${code})` : ""}, dialling again in ${wait} ms`);
    retry = setTimeout(connect, wait);
  }

  function connect() {
    clearTimeout(retry);
    if (stopped) return;
    onState("connecting");
    const sock = new Socket(address, SUBPROTOCOL, { headers: { authorization: `Worker ${credential}` }, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES, handshakeTimeout: HANDSHAKE_MS });
    socket = sock;
    sock.on("open", () => {
      lastReceived = lastSent = now();
      // whatever the last connection's frames still had on their way to disk lands before this hello is written
      core.settled().then(() => socket === sock && transmit(core.hello()), (e) => log("error", `no hello: ${e?.message}`));
    });
    sock.on("message", (data) => {
      if (socket !== sock) return;
      lastReceived = now();
      const d = decode(String(data), { requireAck: true });
      if (!d.ok) {
        log("error", `bad frame from the server: ${d.error}`);
        return sock.close(d.close);
      }
      if (d.unknown) {
        if (!unknown.has(d.type)) log("warn", `unknown frame type ${d.type}, ignored`);
        unknown.add(d.type);
        return;
      }
      const { type, body } = d.frame;
      if (type === "refuse") return refused(body.reason === "version" ? "version" : "revoked");
      if (type === "revoke") return refused("revoked");
      if (type === "welcome") {
        backoff = BACKOFF_FIRST_MS;
        timers = body.timers;
      }
      // a failure here is the journal's, and the core has already told `fatal`
      core.onFrame(d.frame).then(() => type === "welcome" && socket === sock && onState("online"), () => {});
    });
    sock.on("unexpected-response", (request, response) => {
      request.destroy();
      log("warn", `the server answered the dial with HTTP ${response.statusCode}`);
      if (response.statusCode === 401 || response.statusCode === 403) return refused("revoked");
      lost(sock);
    });
    sock.on("error", (e) => log("warn", `link: ${e.code ?? e.message}`));
    sock.on("close", (code) => lost(sock, code));
  }

  function beat() {
    const t = now();
    const jumped = t - lastTick > tickMs + CLOCK_JUMP_MS;
    lastTick = t;
    if (jumped) {
      log("info", "the clock jumped: this machine slept, dialling anew");
      release();
      backoff = BACKOFF_FIRST_MS;
      return connect();
    }
    if (socket?.readyState !== 1) return;
    if (t - lastReceived >= timers.deadAfterMs) return lost(socket);
    if (t - lastSent >= timers.heartbeatMs) transmit(stamp(draft("ping", { t }), { id: ulid() }));
  }

  function stop() {
    stopped = true;
    clearTimeout(retry);
    clearInterval(tick);
    release();
  }

  return {
    start() {
      lastTick = now();
      tick = setInterval(beat, tickMs);
      connect();
    },
    stop,
    transmit,
  };
}
