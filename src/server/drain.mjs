// drain.mjs — a graceful stop for the HTTP surface (send-responsiveness spec §4.5, step 7).
//
// On SIGTERM (a deploy's `systemctl restart`) the server used to exit at once: every request in flight was cut, and the
// app saw "Failed to fetch" for a send the box was still carrying out. A drain:
//   1. stops accepting: from now on a request is answered 503 + Retry-After + the CORS headers, a readable status the app
//      classifies as transient. The listeners stay open for the drain on purpose: a closed listener turns the same request
//      into a refused connection, which Cloudflare reports as a CORS-less 502 and the browser as "Failed to fetch";
//   2. lets the requests already in flight finish, up to a deadline;
//   3. ends the /events streams, closes every WebSocket with 1012 "Service Restart" (the standard "reconnect" hint) and
//      closes the listeners;
//   4. returns, and the caller exits.
//
// It reacts to nothing by itself: no process handler is installed here (shutdownFlush.mjs calls `drain()` on SIGTERM /
// SIGINT only), so a crash or a SIGKILL never waits on it and `Restart=on-failure` restarts as fast as before.
// The /events SSE streams and WebSockets are open for hours, so they are not "in flight": they are closed after the wait.

export const DRAIN_DEADLINE_MS = 15_000;
export const WS_CLOSE_GRACE_MS = 1_000;
/** RFC 6455 / IANA 1012 "Service Restart": the server is restarting, a client should reconnect. */
export const WS_CLOSE_RESTART = 1012;

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "*, Authorization",
};

const pathOf = (req) => String(req.url ?? "/").split("?")[0];
const isEventsStream = (req) => req.method === "GET" && pathOf(req) === "/events";

/**
 * @param {{
 *   wsClients?: () => Iterable<{close: Function, terminate?: Function}>,
 *   deadlineMs?: number, wsGraceMs?: number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, now?: () => number,
 *   log?: (line: string) => void,
 * }} [opts]
 */
export function createDrain({ wsClients = () => [], deadlineMs = DRAIN_DEADLINE_MS, wsGraceMs = WS_CLOSE_GRACE_MS, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, log = (l) => console.log(l) } = {}) {
  const servers = new Set();
  /** res → "METHOD /path" for every request in flight (not the long-lived /events streams). */
  const inFlight = new Map();
  const streams = new Set();
  let draining = false;
  let onChange = () => {};
  let drainPromise = null;

  function refuse(req, res) {
    const body = JSON.stringify({ error: "The box is restarting; try again in a moment.", restarting: true });
    const headers = { ...CORS_HEADERS, "retry-after": "2", connection: "close" };
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers).end();
      return;
    }
    res.writeHead(503, { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  }

  return {
    /** Register a listener so the drain stops it accepting. Returns the server. */
    attach(server) {
      servers.add(server);
      return server;
    },

    /** Wrap the request handler: counts requests in flight, and answers 503 once draining. */
    wrap(handler) {
      return (req, res) => {
        if (draining) return refuse(req, res);
        if (isEventsStream(req)) {
          streams.add(res);
          res.once("close", () => streams.delete(res));
        } else {
          inFlight.set(res, `${req.method} ${pathOf(req)}`);
          res.once("close", () => {
            if (inFlight.delete(res)) onChange();
          });
        }
        return handler(req, res);
      };
    },

    isDraining: () => draining,
    inFlightCount: () => inFlight.size,

    /** Stop accepting, wait for the in-flight requests (up to the deadline), close the streams and sockets. Runs once. */
    drain() {
      if (drainPromise) return drainPromise;
      drainPromise = (async () => {
        draining = true;
        const startedAt = now();
        // A response finishing during the drain should not leave its connection open for another request.
        for (const res of inFlight.keys()) if (!res.headersSent) res.setHeader("Connection", "close");

        const startedWith = inFlight.size;
        await new Promise((resolve) => {
          const timer = setTimer(resolve, deadlineMs);
          onChange = () => {
            if (inFlight.size === 0) {
              clearTimer(timer);
              resolve();
            }
          };
          if (inFlight.size === 0) {
            clearTimer(timer);
            resolve();
          }
        });
        const cut = [...inFlight.values()];

        for (const res of streams) {
          try { res.end(); } catch { /* peer gone */ }
        }
        const clients = [...wsClients()];
        for (const ws of clients) {
          try { ws.close(WS_CLOSE_RESTART, "server restarting"); } catch { /* already closing */ }
        }
        if (clients.length > 0) {
          await new Promise((resolve) => {
            const timer = setTimer(resolve, wsGraceMs);
            let left = clients.length;
            for (const ws of clients) {
              const settled = () => {
                if (--left === 0) {
                  clearTimer(timer);
                  resolve();
                }
              };
              if (ws.readyState === 3 /* CLOSED */) settled();
              else ws.once?.("close", settled) ?? settled();
            }
          });
          for (const ws of clients) {
            try { if (ws.readyState !== 3) ws.terminate?.(); } catch { /* already gone */ }
          }
        }
        for (const server of servers) {
          server.close((e) => {
            if (e && e.code !== "ERR_SERVER_NOT_RUNNING") console.warn("[drain] listener close failed:", e?.message ?? e);
          });
        }

        const ms = now() - startedAt;
        const result = { startedWith, cut: cut.length, ms };
        log(
          cut.length === 0
            ? `[drain] finished ${startedWith} in-flight request(s) in ${ms} ms; closed ${clients.length} socket(s)`
            : `[drain] deadline ${deadlineMs} ms: cut ${cut.length} of ${startedWith} in-flight request(s): ${cut.slice(0, 5).join(", ")}`,
        );
        return result;
      })();
      return drainPromise;
    },
  };
}
