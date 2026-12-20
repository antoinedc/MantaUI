// spawnHelper.mjs — a small process that starts child processes on manta-server's behalf (brief B2b,
// docs/reviews/2026-12-20-fix-design-backend-speed.md §2).
//
// WHY. On Linux, Node 22 (libuv 1.51) starts a child with fork(); the kernel copies the parent's page tables on the calling thread, so
// a start costs 40–130 ms of main-thread time at manta-server's 1–2 GB, ~465 times a minute. A process started at boot while the server
// is small stays small (~50 MB): a start from it costs well under a millisecond. libuv ≥ 1.53 uses posix_spawn and needs none of this
// (`needsHelper()`), so the helper is a bridge, not a permanent part of the design.
//
// ONE MODULE, TWO ROLES. Run as `node spawnHelper.mjs --helper <socket>` it is the helper (builtins only, no other file of ours);
// imported, it is the client that `installSpawnHelper()` puts under `child_process.spawn` / `execFile`, so every caller (20 modules
// and simple-git) goes through it without changes.
//
// PROTOCOL. The server makes a private directory (mode 0700) holding one Unix socket the helper listens on. Each child gets its own
// connection: the first frame asks for the spawn, then stdin / stdout / stderr, kill requests and the exit travel as frames
// [type:1][length:4 BE][payload]. A pipe on the helper's own stdin carries nothing but "the server is alive": when it closes (the
// server died, by any means) the helper kills every child it started and exits.
//
// WHAT IS NOT PROXIED (the call goes to the real child_process, unchanged): helper not ready or down, `shell`, `uid`/`gid`, `signal`,
// `argv0`, `stdio` other than pipe/ignore on the three standard streams, and a DAEMON (`detached` with nothing piped: the self-update
// script and opencode itself must outlive the server, and with it this helper).
//
// DIFFERENCES a caller can see: `child.pid` is set when the 'spawn' event fires, not synchronously (nothing in src/ reads it earlier,
// checked 2026-12-20); a helper that dies kills what it had started (SIGKILL: the child ends with signal SIGKILL) and the helper is
// restarted with a growing delay while calls go direct; stdout/stderr have no pipe back-pressure (a consumer slower than the child
// buffers in memory, as a Readable does; the 64 KB pipe limit that would stall an unread stderr is not reproduced).

import cpModule from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { getSystemErrorName } from "node:util";
import { definePromisifiedExec } from "./execPromisified.mjs";

const SELF = fileURLToPath(import.meta.url);

/** libuv from which Linux starts children with posix_spawn (no page-table copy): the helper is then pass-through. */
export const POSIX_SPAWN_UV = [1, 53, 0];

/** Does this runtime need the helper? Linux with a libuv older than 1.53 (macOS already uses posix_spawn). Pure. */
export function needsHelper(versions = process.versions, platform = process.platform) {
  if (platform !== "linux") return false;
  const have = String(versions?.uv ?? "").split(".").map((n) => Number.parseInt(n, 10));
  if (have.length < 2 || have.some((n) => !Number.isFinite(n))) return true; // unknown: the helper is the safe side of a slow start
  for (let i = 0; i < POSIX_SPAWN_UV.length; i++) {
    const a = have[i] ?? 0;
    if (a !== POSIX_SPAWN_UV[i]) return a < POSIX_SPAWN_UV[i];
  }
  return false;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

const T = {
  SPAWN: 0x53, // S  client → helper: JSON {file, args, cwd, env, detached, stdio:[bool,bool,bool]}
  STDIN: 0x49, // I  client → helper: bytes for the child's stdin
  STDIN_END: 0x45, // E  client → helper: close the child's stdin
  KILL: 0x4b, // K  client → helper: JSON {signal}
  SPAWNED: 0x50, // P  helper → client: JSON {pid}
  OUT: 0x4f, // O  helper → client: stdout bytes
  ERR: 0x52, // R  helper → client: stderr bytes
  EXIT: 0x58, // X  helper → client: JSON {code, signal}, after the child's streams closed
  FAIL: 0x46, // F  helper → client: JSON error fields
};
const MAX_FRAME = 256 * 1024 * 1024;
const NONE = Buffer.alloc(0);

/** Send one frame; `done()` (optional) runs when it has been handed to the socket, or at once when the connection is gone. */
function writeFrame(sock, type, payload = NONE, done) {
  if (sock.destroyed || !sock.writable) {
    done?.(); // the child ending is reported by its exit; a write to a gone peer is the EPIPE a caller already tolerates
    return false;
  }
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  sock.cork();
  sock.write(head);
  sock.write(body, done ? () => done() : undefined);
  sock.uncork();
  return true;
}
const writeJson = (sock, type, obj) => writeFrame(sock, type, JSON.stringify(obj));

/** `feed(chunk)` calls `onFrame(type, payload)` for each complete frame; a frame over MAX_FRAME calls `onBad()`. */
function frameReader(onFrame, onBad) {
  let buf = NONE;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (len > MAX_FRAME) return onBad();
      if (buf.length < 5 + len) return;
      const type = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      onFrame(type, payload);
    }
  };
}

const errorFields = (e) => ({ message: String(e?.message ?? e), code: e?.code, errno: e?.errno, syscall: e?.syscall, path: e?.path, spawnargs: e?.spawnargs });

// ---------------------------------------------------------------------------
// The helper process
// ---------------------------------------------------------------------------

/** Run as the helper: listen on `socketPath`, start children for each connection, die with the server. Never returns. */
function runHelper(socketPath) {
  const live = new Set(); // { child, detached }

  function killAll() {
    for (const { child, detached } of live) {
      try {
        if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  function shutdown(code) {
    killAll();
    process.exit(code);
  }

  const server = net.createServer((sock) => {
    let entry = null;
    const feed = frameReader(
      (type, payload) => {
        if (type === T.SPAWN && !entry) return startChild(sock, JSON.parse(payload.toString()), (e) => (entry = e));
        if (!entry) return;
        if (type === T.STDIN) entry.child.stdin?.write(payload);
        else if (type === T.STDIN_END) entry.child.stdin?.end();
        else if (type === T.KILL) {
          try {
            entry.child.kill(JSON.parse(payload.toString()).signal);
          } catch {
            /* the child ended between the request and the signal */
          }
        }
      },
      () => sock.destroy(),
    );
    sock.on("data", feed);
    sock.on("error", () => {});
    // the connection going away while the child runs means the caller is gone: nobody will read its output or kill it
    sock.on("close", () => {
      if (!entry || entry.done) return;
      try {
        if (entry.detached && entry.child.pid) process.kill(-entry.child.pid, "SIGKILL");
        else entry.child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    });
  });

  function startChild(sock, req, setEntry) {
    let child;
    try {
      child = cpModule.spawn(req.file, req.args, {
        cwd: req.cwd,
        env: req.env,
        detached: !!req.detached,
        stdio: req.stdio.map((piped) => (piped ? "pipe" : "ignore")),
      });
    } catch (e) {
      writeJson(sock, T.FAIL, errorFields(e));
      writeJson(sock, T.EXIT, { code: -1, signal: null });
      sock.end();
      return;
    }
    const entry = { child, detached: !!req.detached, done: false };
    setEntry(entry);
    live.add(entry);
    child.on("spawn", () => writeJson(sock, T.SPAWNED, { pid: child.pid }));
    child.on("error", (e) => writeJson(sock, T.FAIL, errorFields(e)));
    child.stdin?.on("error", () => {}); // EPIPE: the child stopped reading; the caller sees it exit
    for (const [stream, type] of [[child.stdout, T.OUT], [child.stderr, T.ERR]]) {
      stream?.on("data", (chunk) => writeFrame(sock, type, chunk));
    }
    child.on("close", (code, signal) => {
      entry.done = true;
      live.delete(entry);
      writeJson(sock, T.EXIT, { code, signal });
      sock.end();
    });
  }

  server.listen(socketPath, () => process.stdout.write("ready\n"));
  server.on("error", (e) => {
    console.error(`[spawn-helper] cannot listen on ${socketPath}: ${e?.message ?? e}`);
    process.exit(2);
  });
  // the server's end of this pipe closes when it dies for any reason
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.on("error", () => shutdown(0));
  process.stdin.resume();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => shutdown(0));
}

// ---------------------------------------------------------------------------
// The client: a ChildProcess look-alike backed by one connection to the helper
// ---------------------------------------------------------------------------

const SPAWN_KEYS = new Set(["cwd", "env", "stdio", "detached", "timeout", "killSignal", "windowsHide", "windowsVerbatimArguments"]);
const EXEC_KEYS = new Set([...SPAWN_KEYS, "encoding", "maxBuffer"]);

/**
 * The plan for sending a call to the helper, or null when it must go to the real child_process (see the header). Pure.
 * `allowed`: the option names this kind of call may carry.
 */
export function planSpawn(file, args, options, allowed = SPAWN_KEYS) {
  if (typeof file !== "string" || file === "" || file.includes("\0")) return null;
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) return null;
  const o = options ?? {};
  if (typeof o !== "object") return null;
  for (const [k, v] of Object.entries(o)) if (v !== undefined && !allowed.has(k)) return null;
  if (o.cwd != null && typeof o.cwd !== "string") return null;
  if (o.env != null && typeof o.env !== "object") return null;
  if (o.timeout != null && (typeof o.timeout !== "number" || !(o.timeout >= 0))) return null;
  if (o.killSignal != null && typeof o.killSignal !== "string" && typeof o.killSignal !== "number") return null;
  let stdio;
  const s = o.stdio;
  if (s == null || s === "pipe") stdio = [true, true, true];
  else if (s === "ignore") stdio = [false, false, false];
  else if (Array.isArray(s) && s.length === 3) {
    stdio = s.map((x) => (x == null || x === "pipe" ? true : x === "ignore" ? false : null));
    if (stdio.includes(null)) return null;
  } else return null;
  if (o.detached && !stdio.some(Boolean)) return null; // a daemon outlives the server, and so must its parent
  return { stdio, cwd: o.cwd ?? undefined, env: o.env ?? undefined, detached: !!o.detached, timeout: o.timeout ?? 0, killSignal: o.killSignal ?? "SIGTERM" };
}

class ProxyChild extends EventEmitter {
  constructor(sock, plan, file, args) {
    super();
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this.pid = undefined;
    this.killed = false;
    this.exitCode = null;
    this.signalCode = null;
    this.connected = false;
    this._sock = sock;
    this._plan = plan;
    this._spawned = false;
    this._done = false;
    this._timer = null;
    this.stdin = plan.stdio[0]
      ? new Writable({
          write: (chunk, _enc, cb) => void writeFrame(sock, T.STDIN, chunk, cb),
          final: (cb) => void writeFrame(sock, T.STDIN_END, NONE, cb),
        })
      : null;
    this.stdout = plan.stdio[1] ? new Readable({ read() {} }) : null;
    this.stderr = plan.stdio[2] ? new Readable({ read() {} }) : null;
    this.stdio = [this.stdin, this.stdout, this.stderr];
    if (plan.timeout > 0) this._timer = setTimeout(() => this.kill(plan.killSignal), plan.timeout);
    this._feed = frameReader((type, payload) => this._onFrame(type, payload), () => sock.destroy());
    sock.on("data", this._feed);
    sock.on("error", (e) => (this._sockError = e));
    sock.on("close", () => this._onSocketClosed());
  }

  _onFrame(type, payload) {
    if (type === T.OUT) this.stdout?.push(payload);
    else if (type === T.ERR) this.stderr?.push(payload);
    else if (type === T.SPAWNED) {
      this.pid = JSON.parse(payload.toString()).pid;
      this._spawned = true;
      this.emit("spawn");
    } else if (type === T.FAIL) {
      const f = JSON.parse(payload.toString());
      const e = new Error(f.message);
      for (const k of ["code", "errno", "syscall", "path", "spawnargs"]) if (f[k] !== undefined) e[k] = f[k];
      this.emit("error", e);
    } else if (type === T.EXIT) {
      const { code, signal } = JSON.parse(payload.toString());
      this._finish(code, signal);
    }
  }

  _onSocketClosed() {
    if (this._done) return;
    // the helper (or the connection) is gone without telling us how the child ended
    if (this._spawned && this.pid) {
      try {
        process.kill(this._plan.detached ? -this.pid : this.pid, "SIGKILL"); // what a lost helper had started is not left running unwatched
      } catch {
        /* already gone */
      }
      this._finish(null, "SIGKILL");
    } else {
      const e = new Error(`spawn ${this.spawnfile}: the spawn helper was lost before the process started${this._sockError ? ` (${this._sockError.message})` : ""}`);
      e.code = "ESPAWNHELPER";
      this.emit("error", e);
      this._finish(-1, null);
    }
  }

  _finish(code, signal) {
    if (this._done) return;
    this._done = true;
    clearTimeout(this._timer);
    this.exitCode = code;
    this.signalCode = signal;
    if (this._spawned) this.emit("exit", code, signal);
    const streams = [this.stdout, this.stderr].filter(Boolean);
    let open = streams.length;
    const closed = () => {
      if (--open <= 0) this.emit("close", code, signal);
    };
    if (streams.length === 0) process.nextTick(() => this.emit("close", code, signal));
    for (const s of streams) {
      if (s.closed) {
        process.nextTick(closed); // already destroyed and closed by the caller (execFile does this on a timeout)
        continue;
      }
      s.once("close", closed);
      if (!s.destroyed) s.push(null);
      // nobody reads it: let it drain so 'close' can come (Node does the same on exit)
      if (s.listenerCount("data") === 0 && s.listenerCount("readable") === 0) s.resume();
    }
    this.stdin?.destroy();
    this._sock.end();
  }

  kill(signal = "SIGTERM") {
    if (this._done || !this._sock.writable) return false;
    this.killed = true;
    return writeJson(this._sock, T.KILL, { signal: typeof signal === "number" ? signal : String(signal) });
  }

  ref() {
    this._sock.ref();
    return this;
  }

  unref() {
    this._sock.unref();
    this._timer?.unref?.();
    return this;
  }
}

/**
 * Start the helper and put it under `cp.spawn` / `cp.execFile`. Returns `{ stop, status }`; `status()` →
 * `{ state: "starting"|"ready"|"down"|"stopped", proxied, direct, restarts }`.
 * `cp` is the child_process module object (a copy of it in tests); the real functions are read from it NOW, before they are replaced,
 * and are what starts the helper itself and what every call that cannot be proxied goes to.
 */
export function installSpawnHelper({
  cp,
  nodePath = process.execPath,
  helperPath = SELF,
  baseDir = tmpdir(),
  restartDelayMs = (n) => Math.min(60_000, 1000 * 2 ** n),
  readyTimeoutMs = 10_000,
  log = (m) => console.warn(m),
  cleanupOnExit = true,
} = {}) {
  const orig = { spawn: cp.spawn, execFile: cp.execFile };
  const stats = { proxied: 0, direct: 0, restarts: 0 };
  let state = "starting";
  let dir = null;
  let sockPath = null;
  let helper = null;
  let restartTimer = null;
  let readyTimer = null;
  let failures = 0;
  let readyAt = 0;

  sweepStaleDirs(baseDir);

  function start() {
    try {
      // a Unix socket path is limited to ~104 bytes: a long TMPDIR falls back to /tmp
      const base = join(baseDir, `manta-spawn-${process.pid}-XXXXXX`, "s").length > 100 ? "/tmp" : baseDir;
      dir = mkdtempSync(join(base, `manta-spawn-${process.pid}-`));
      sockPath = join(dir, "s");
      helper = orig.spawn(nodePath, [helperPath, "--helper", sockPath], { stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH ?? "" } });
    } catch (e) {
      return lost(`could not start: ${e?.message ?? e}`);
    }
    const mine = helper;
    let out = "";
    mine.stdout.on("data", (b) => {
      out += b.toString();
      if (state === "starting" && out.includes("ready\n") && helper === mine) {
        clearTimeout(readyTimer);
        state = "ready";
        readyAt = Date.now();
        log(`[spawn-helper] ready (pid ${mine.pid}); child processes are started from it`);
      }
    });
    mine.stdin.on("error", () => {});
    // the helper must not keep a finished server (or a script, or a test) alive: its pipes close when the server's loop empties, and it exits
    mine.unref();
    mine.stdin.unref?.();
    mine.stdout.unref?.();
    mine.on("error", (e) => helper === mine && lost(`error: ${e?.message ?? e}`));
    mine.on("exit", (code, signal) => helper === mine && lost(`exited (code ${code}, signal ${signal})`));
    readyTimer = setTimeout(() => {
      if (helper === mine && state === "starting") {
        try {
          mine.kill("SIGKILL");
        } catch {
          /* gone */
        }
        lost(`not ready after ${readyTimeoutMs} ms`);
      }
    }, readyTimeoutMs);
    readyTimer.unref?.();
  }

  function lost(why) {
    if (state === "stopped") return;
    clearTimeout(readyTimer);
    if (readyAt && Date.now() - readyAt > 60_000) failures = 0; // it ran stably: the next failure starts the delay over
    readyAt = 0;
    state = "down";
    helper = null;
    removeDir();
    const delay = restartDelayMs(failures++);
    stats.restarts += 1;
    log(`[spawn-helper] ${why}; child processes are started directly until it is back (restart in ${delay} ms)`);
    restartTimer = setTimeout(() => {
      state = "starting";
      start();
    }, delay);
    restartTimer.unref?.();
  }

  function removeDir() {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        log(`[spawn-helper] could not remove ${dir}: ${e?.message ?? e}`);
      }
      dir = null;
    }
  }

  /** A ChildProcess look-alike for this call, or null when it must go to the real spawn. */
  function proxySpawn(file, args, plan) {
    if (state !== "ready") return null;
    const sock = net.connect(sockPath);
    const child = new ProxyChild(sock, plan, file, args);
    writeJson(sock, T.SPAWN, {
      file,
      args,
      cwd: plan.cwd ?? process.cwd(),
      env: plan.env ?? process.env,
      detached: plan.detached,
      stdio: plan.stdio,
    });
    stats.proxied += 1;
    return child;
  }

  cp.spawn = function spawn(file, args, options) {
    let a = args;
    let o = options;
    if (a == null) a = [];
    else if (!Array.isArray(a) && typeof a === "object") (o = a), (a = []);
    const plan = state === "ready" ? planSpawn(file, a, o) : null;
    const child = plan ? proxySpawn(file, a, plan) : null;
    if (child) return child;
    stats.direct += 1;
    return orig.spawn.apply(this, arguments);
  };

  cp.execFile = definePromisifiedExec(function execFile(file, args, options, callback) {
    const given = arguments;
    // the same argument shapes Node accepts: (file[, args][, options][, callback])
    let a = args;
    let o = options;
    let cb = callback;
    if (Array.isArray(a)) a = [...a];
    else if (a != null && typeof a === "object") (cb = o), (o = a), (a = null);
    else if (typeof a === "function") (cb = a), (o = null), (a = null);
    a ??= [];
    if (typeof o === "function") (cb = o), (o = null);
    const plan = state === "ready" && (cb == null || typeof cb === "function") ? planSpawn(file, a, o, EXEC_KEYS) : null;
    const child = plan ? proxySpawn(file, a, plan) : null;
    if (!child) {
      stats.direct += 1;
      return orig.execFile.apply(this, given);
    }
    return collectOutput(child, { file, args: a, options: o ?? {}, callback: cb, killSignal: plan.killSignal });
  });

  const onExit = () => removeDir();
  if (cleanupOnExit) process.once("exit", onExit);
  start();

  return {
    status: () => ({ state, ...stats }),
    /** The helper process' pid (tests kill it to see the crash path), or null. */
    helperPid: () => helper?.pid ?? null,
    stop() {
      state = "stopped";
      clearTimeout(restartTimer);
      clearTimeout(readyTimer);
      if (helper) {
        try {
          helper.stdin.end(); // the helper kills what it started and exits
        } catch {
          /* gone */
        }
        helper = null;
      }
      removeDir();
      process.removeListener("exit", onExit);
      cp.spawn = orig.spawn;
      cp.execFile = orig.execFile;
    },
  };
}

/** `child_process.execFile`'s collection of output, timeout, maxBuffer and error shape, on top of a child. */
function collectOutput(child, { file, args, options, callback, killSignal }) {
  const encoding = options.encoding !== "buffer" && Buffer.isEncoding(options.encoding ?? "utf8") ? (options.encoding ?? "utf8") : null;
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const out = [];
  const err = [];
  let outLen = 0;
  let errLen = 0;
  let ex = null;
  let killed = false;
  let exited = false;
  let timer = null;

  function done(code, signal) {
    if (exited) return;
    exited = true;
    clearTimeout(timer);
    if (!callback) return;
    const stdout = encoding ? out.join("") : Buffer.concat(out);
    const stderr = encoding ? err.join("") : Buffer.concat(err);
    if (!ex && code === 0 && signal === null) return callback(null, stdout, stderr);
    const cmd = args.length ? `${file} ${args.join(" ")}` : file;
    ex ||= Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
      code: code < 0 ? getSystemErrorName(code) : code,
      killed: child.killed || killed,
      signal,
    });
    ex.cmd = cmd;
    callback(ex, stdout, stderr);
  }
  function kill() {
    child.stdout?.destroy();
    child.stderr?.destroy();
    killed = true;
    child.kill(killSignal);
  }
  function take(stream, chunks, which) {
    if (!stream) return;
    if (encoding) stream.setEncoding(encoding);
    stream.on("data", (chunk) => {
      const len = encoding ? Buffer.byteLength(chunk, encoding) : chunk.length;
      const total = (which === "stdout" ? (outLen += len) : (errLen += len));
      if (maxBuffer !== Infinity && total > maxBuffer) {
        const keep = maxBuffer - (total - len);
        chunks.push(encoding ? chunk.slice(0, keep) : chunk.subarray(0, keep));
        ex = Object.assign(new RangeError(`${which} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
        kill();
      } else chunks.push(chunk);
    });
  }
  if (options.timeout > 0) {
    timer = setTimeout(() => {
      kill();
      timer = null;
    }, options.timeout);
  }
  take(child.stdout, out, "stdout");
  take(child.stderr, err, "stderr");
  child.on("close", done);
  child.on("error", (e) => {
    ex = e;
    child.stdout?.destroy();
    child.stderr?.destroy();
    done();
  });
  return child;
}

/** Remove socket directories left by servers that died without cleaning up (their pid is gone). Never throws. */
function sweepStaleDirs(baseDir) {
  try {
    for (const name of readdirSync(baseDir)) {
      const m = /^manta-spawn-(\d+)-/.exec(name);
      if (!m || Number(m[1]) === process.pid) continue;
      try {
        process.kill(Number(m[1]), 0);
        continue; // that server is alive
      } catch (e) {
        if (e?.code === "EPERM") continue; // someone else's live process
      }
      rmSync(join(baseDir, name), { recursive: true, force: true });
    }
  } catch {
    /* an unreadable temp folder only means no sweep */
  }
}

if (process.argv[2] === "--helper" && process.argv[1] && resolve(process.argv[1]) === SELF) runHelper(process.argv[3]);
