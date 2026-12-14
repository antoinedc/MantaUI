// client.mjs — the app side of the wire, as the apps do it. Talks to ANY server given { baseUrl, token }.
//
//   rpc(channel, ...args)  POST /rpc/<channel>  body {args}   → { status, body }   (desktop httpApi.ts, iOS MantaAPIClient.call)
//   http(method, path, …)  plain JSON / raw HTTP with the Bearer header           → { status, headers, body, raw }
//   events({kinds})        WS /events?kinds=…  (token in the query, as the desktop does)  → collector
//   pty({session, …})      WS /pty?session=…&cwd=…&cols=…&rows=…&launcher=…            → collector
//
// Nothing here knows about recordings; cases (cases/*.mjs) drive it through `ctx` (lib/context.mjs).

import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createClient({ baseUrl, token }) {
  const base = baseUrl.replace(/\/+$/, "");
  const authHeaders = (extra = {}) => ({ ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra });

  async function http(method, path, { body, headers = {}, rawBody, auth = true, redirect = "manual" } = {}) {
    const init = {
      method,
      redirect,
      headers: { ...(auth ? authHeaders() : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (rawBody !== undefined) init.body = rawBody;
    const res = await fetch(`${base}${path}`, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get("content-type") ?? "";
    let parsed = null;
    if (/json/.test(ct)) {
      try {
        parsed = JSON.parse(buf.toString("utf8"));
      } catch {
        parsed = null;
      }
    }
    const h = {};
    for (const k of ["content-type", "content-disposition", "content-length", "content-range", "accept-ranges", "cache-control", "content-security-policy", "location"]) {
      const v = res.headers.get(k);
      if (v != null) h[k] = v;
    }
    return { status: res.status, headers: h, body: parsed, raw: buf, text: parsed == null ? buf.toString("utf8") : null };
  }

  /** POST /rpc/<channel> {args} — the reply is `{result}` or `{error}`; non-JSON bodies surface as text. */
  async function rpc(channel, ...args) {
    const r = await http("POST", `/rpc/${encodeURIComponent(channel)}`, { body: { args } });
    return { status: r.status, body: r.body ?? { _text: r.text } };
  }

  /** A WebSocket collector: every text frame JSON-parsed (raw string kept when not JSON); binary kept as Buffers. */
  function collect(url, { headers } = {}) {
    const frames = [];
    const waiters = [];
    const ws = new WebSocket(url, { headers });
    const state = { opened: false, closed: null, error: null };
    const notify = () => {
      for (const w of [...waiters]) w();
    };
    ws.on("open", () => {
      state.opened = true;
      notify();
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) frames.push({ binary: true, data: Buffer.from(data) });
      else {
        const text = data.toString("utf8");
        try {
          frames.push(JSON.parse(text));
        } catch {
          frames.push({ text });
        }
      }
      notify();
    });
    ws.on("close", (code, reason) => {
      state.closed = { code, reason: reason.toString("utf8") };
      notify();
    });
    ws.on("error", (e) => {
      state.error = String(e?.message ?? e);
      notify();
    });
    const api = {
      frames,
      state,
      ws,
      send: (msg) => ws.send(typeof msg === "string" ? msg : JSON.stringify(msg)),
      close: () => {
        try {
          ws.close();
        } catch {
          /* closed */
        }
      },
      /** Resolve with the first frame (from `from`) matching `pred`, or reject on timeout / close. */
      waitFor(pred, { timeoutMs = 20_000, from = 0, what = "frame" } = {}) {
        return new Promise((resolve, reject) => {
          let timer;
          const finish = (fn, value) => {
            clearTimeout(timer);
            const i = waiters.indexOf(check);
            if (i >= 0) waiters.splice(i, 1);
            fn(value);
          };
          function check() {
            for (let i = from; i < frames.length; i++) {
              if (pred(frames[i], i)) return finish(resolve, { frame: frames[i], index: i });
            }
            if (state.closed || state.error) {
              return finish(reject, new Error(`${what}: socket ended before it arrived (${JSON.stringify(state.closed ?? state.error)})`));
            }
            return undefined;
          }
          timer = setTimeout(
            () => finish(reject, new Error(`${what}: not seen within ${timeoutMs}ms (have ${frames.length} frames; last: ${JSON.stringify(frames.at(-1))?.slice(0, 300)})`)),
            timeoutMs,
          );
          waiters.push(check);
          check();
        });
      },
      async opened(timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        while (!state.opened) {
          if (state.closed || state.error) throw new Error(`socket did not open: ${JSON.stringify(state.closed ?? state.error)}`);
          if (Date.now() > deadline) throw new Error("socket did not open in time");
          await sleep(20);
        }
      },
      async closedWithin(timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        while (!state.closed) {
          if (Date.now() > deadline) throw new Error("socket did not close in time");
          await sleep(20);
        }
        return state.closed;
      },
    };
    return api;
  }

  const wsBase = base.replace(/^http/, "ws");
  const withToken = (path, query) => {
    const u = new URL(`${wsBase}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    if (token) u.searchParams.set("token", token);
    return u.toString();
  };

  /** /events — the desktop's socket (token in the query). `kinds` narrows the stream (C1). */
  function events({ kinds } = {}) {
    return collect(withToken("/events", kinds ? { kinds: kinds.join(",") } : {}));
  }
  /** /pty — query: session, cwd, cols, rows, launcher (JSON). */
  function pty({ session, cwd, cols, rows, launcher } = {}) {
    return collect(withToken("/pty", { session, cwd, cols, rows, launcher: launcher ? JSON.stringify(launcher) : undefined }));
  }
  /** A WS handshake that must be REFUSED (no/invalid token): resolves with the HTTP status of the refusal. */
  function refusedUpgrade(path, query, { useToken = false } = {}) {
    return new Promise((resolve) => {
      const u = new URL(`${wsBase}${path}`);
      for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, String(v));
      if (useToken && token) u.searchParams.set("token", token);
      const ws = new WebSocket(u.toString());
      ws.on("unexpected-response", (_req, res) => resolve({ refused: true, status: res.statusCode }));
      ws.on("open", () => {
        ws.close();
        resolve({ refused: false, status: 101 });
      });
      ws.on("error", () => resolve({ refused: true, status: null }));
    });
  }

  return { baseUrl: base, token, http, rpc, events, pty, refusedUpgrade, sleep };
}
