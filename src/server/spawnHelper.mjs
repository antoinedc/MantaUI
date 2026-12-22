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
// server died, by any means) the helper stops listening and LETS ITS CHILDREN FINISH, as direct children did (the service runs with
// KillMode=process so that a restart or self-update does not cut a `git add` in half and leave `.git/index.lock` behind). Their output
// is discarded and their stdin closed. A child that is still running after its own `timeout` (or a ceiling, 10 min when it has none)
// gets SIGTERM (git removes its locks on it) and, a few seconds later, SIGKILL; the helper exits when the last child has ended.
//
// WHAT IS NOT PROXIED (the call goes to the real child_process, unchanged): helper not ready or down, `shell`, `uid`/`gid`, `signal`,
// `argv0`, `stdio` other than pipe/ignore on the three standard streams, and a DAEMON (`detached` with nothing piped: the self-update
// script and opencode itself must outlive the server, and with it this helper).
//
// DIFFERENCES a caller can see: `child.pid` is set when the 'spawn' event fires, not synchronously (nothing in src/ reads it earlier,
// checked 2026-12-20); a helper that dies leaves what it had started running and the server sends those SIGTERM (the child ends with
// that signal) and restarts the helper with a growing delay while calls go direct.
//
// THE END OF A CALL IS NODE'S: the helper reports the command's own exit (frame EXITED) apart from "its output streams have closed"
// (frame EXIT), and the look-alike emits 'exit' at the first and 'close' when the command has exited AND every output stream is closed
// (one the caller destroyed counts as closed: execFile does that on a timeout or maxBuffer, so it ends at the exit, whatever a child of
// the command still holds open; a `spawn` caller still reading waits for the pipes, as with Node). A killed command is therefore
// reported ended when it has really exited, with its real code or signal, however long its cleanup takes: a call is never ended by a
// clock while the command is alive. A command that ignores its kill makes its call wait, as a direct call does.
//
// A HELPER THAT HANGS instead of dying is noticed: no confirmation of a start within `startDeadlineMs` (2 s) declares it down (it is
// SIGKILLed and restarted), and a kill (a `timeout`, `maxBuffer`) the helper does not ACKNOWLEDGE within `killGraceMs` (2 s) ends the
// call on the server side, with that signal. An acknowledged kill waits for the exit. Both clocks start when the request is WRITTEN to
// the helper, not when the call is made: a freeze of this process in between must not condemn a healthy helper. A helper that freezes
// after acknowledging a kill leaves that call waiting until another call's start deadline condemns it.
//
// A CONNECTION THAT IS REFUSED delivered nothing, so that call is started directly, from inside the look-alike child. Only a request
// that may have reached the helper and then lost it fails, with an 'error' event with code ESPAWNHELPER (a second start could run a
// non-idempotent command twice). A `spawn()` caller must have an 'error' listener, as with any spawn (all callers in src/ do).
// A start requested in the server's very last moment (before the connection is made) is lost if the server dies then: a direct spawn
// exists when the call returns, this request only when the event loop has sent it.
//
// FLOW CONTROL: the helper stops reading a child's output while the connection's write buffer is full and the client stops reading
// the socket while a stream's buffer is full, so a slow consumer holds back the child (as a pipe does) instead of growing memory in
// both processes. The stream buffers are 128 KB, above a pipe's 64 KB plus a socket stream's, so what a direct call can buffer so can
// this.

import cpModule from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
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
  SPAWN: 0x53, // S  client → helper: JSON {file, args, cwd, env, detached, timeout, stdio:[bool,bool,bool]}
  STDIN: 0x49, // I  client → helper: bytes for the child's stdin
  STDIN_END: 0x45, // E  client → helper: close the child's stdin
  KILL: 0x4b, // K  client → helper: JSON {signal}
  SPAWNED: 0x50, // P  helper → client: JSON {pid}
  OUT: 0x4f, // O  helper → client: stdout bytes
  ERR: 0x52, // R  helper → client: stderr bytes
  EXITED: 0x59, // Y  helper → client: JSON {code, signal}, when the child itself has exited (its streams may still be open)
  EXIT: 0x58, // X  helper → client: JSON {code, signal}, after the child's streams closed; the connection ends
  ACK: 0x41, // A  helper → client: a kill request was received (the exit follows when the child ends, however long that takes)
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

/** How long a child may run after the server is gone, when it has no `timeout` of its own, and how long after SIGTERM before SIGKILL. */
const HELPER_CEILING_MS = 10 * 60_000;
const HELPER_KILL_DELAY_MS = 5000;
/**
 * Node before 26.15.1 can deadlock in process.exit() while V8 compiles in the background (nodejs/node#66171). The helper's stops
 * for good there, and nothing else ends it (KillMode=process). It only moves bytes, so it goes without two
 * compilers that trigger it: 0 hangs in 12,000 exits, against 5 with them. Other background work could still trigger it.
 */
const HELPER_NODE_FLAGS = ["--no-maglev", "--no-concurrent-sparkplug"];

/** Run as the helper: listen on `socketPath`, start children for each connection, let them finish when the server is gone. Never returns. */
function runHelper(socketPath, ceilingMs, killDelayMs) {
  const live = new Set(); // { child, detached, timeout, done, exited, killed, abandoned, timers }
  let draining = false;

  const signalEntry = (entry, signal) => {
    if (entry.exited) return; // its pid may be someone else's by now
    try {
      if (entry.detached && entry.child.pid) process.kill(-entry.child.pid, signal);
      else entry.child.kill(signal);
    } catch {
      /* already gone */
    }
  };

  /**
   * Nobody will read this child's output or signal it any more (the server exited, or its connection closed). Let it finish: discard
   * its output, close its stdin (a direct child saw EOF there when the server died), and bound the wait: SIGTERM after its own
   * `timeout` or the ceiling, SIGKILL `killDelayMs` later.
   */
  function abandon(entry) {
    if (entry.abandoned || entry.done) return;
    entry.abandoned = true;
    entry.child.stdin?.end();
    if (entry.exited) return destroyOutputs(entry); // nothing left to wait for but a pipe some other process may hold
    entry.child.stdout?.resume();
    entry.child.stderr?.resume();
    if (entry.killed) {
      // the caller already asked it to stop and it is cleaning up: no second SIGTERM on a short clock, SIGKILL only after the ceiling
      entry.timers.push(setTimeout(() => signalEntry(entry, "SIGKILL"), ceilingMs));
      return;
    }
    const wait = entry.timeout > 0 ? Math.min(entry.timeout, ceilingMs) : ceilingMs;
    entry.timers.push(
      setTimeout(() => {
        signalEntry(entry, "SIGTERM");
        entry.timers.push(setTimeout(() => signalEntry(entry, "SIGKILL"), killDelayMs));
      }, wait),
    );
  }

  /** The child has exited and nobody reads its output: close the pipes so a process that inherited them cannot keep this entry alive. */
  function destroyOutputs(entry) {
    entry.child.stdout?.destroy();
    entry.child.stderr?.destroy();
  }

  function exitWhenIdle() {
    if (draining && live.size === 0) process.exit(0);
  }
  function drain() {
    if (draining) return;
    draining = true;
    server.close(); // no new connections; the ones open stay until their child ends
    for (const entry of live) abandon(entry);
    exitWhenIdle();
  }

  const server = net.createServer((sock) => {
    if (draining) return sock.destroy();
    let entry = null;
    const feed = frameReader(
      (type, payload) => {
        if (type === T.SPAWN && !entry) return startChild(sock, JSON.parse(payload.toString()), (e) => (entry = e));
        if (!entry) return;
        if (type === T.STDIN) entry.child.stdin?.write(payload);
        else if (type === T.STDIN_END) entry.child.stdin?.end();
        else if (type === T.KILL) {
          entry.killed = true;
          writeFrame(sock, T.ACK);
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
    // the connection going away while the child runs means the caller is gone (the server died: the stdin pipe says so too)
    sock.on("close", () => entry && abandon(entry));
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
    const entry = { child, detached: !!req.detached, timeout: Number(req.timeout) || 0, done: false, exited: false, killed: false, abandoned: false, timers: [] };
    setEntry(entry);
    live.add(entry);
    child.on("spawn", () => writeJson(sock, T.SPAWNED, { pid: child.pid }));
    child.on("error", (e) => writeJson(sock, T.FAIL, errorFields(e)));
    child.stdin?.on("error", () => {}); // EPIPE: the child stopped reading; the caller sees it exit
    const outputs = [child.stdout, child.stderr];
    for (const [stream, type] of [[child.stdout, T.OUT], [child.stderr, T.ERR]]) {
      stream?.on("data", (chunk) => {
        writeFrame(sock, type, chunk);
        // flow control: a slow reader on the other side holds the child back (as a full pipe does) instead of filling this process
        if (!entry.abandoned && sock.writableNeedDrain) for (const s of outputs) s?.pause();
      });
    }
    sock.on("drain", () => {
      if (!entry.abandoned) for (const s of outputs) s?.resume();
    });
    child.on("exit", (code, signal) => {
      entry.exited = true;
      for (const t of entry.timers.splice(0)) clearTimeout(t);
      writeJson(sock, T.EXITED, { code, signal });
      if (entry.abandoned) destroyOutputs(entry);
    });
    child.on("close", (code, signal) => {
      entry.done = true;
      for (const t of entry.timers) clearTimeout(t);
      live.delete(entry);
      writeJson(sock, T.EXIT, { code, signal });
      sock.end();
      exitWhenIdle();
    });
  }

  server.listen(socketPath, () => process.stdout.write("ready\n"));
  server.on("error", (e) => {
    console.error(`[spawn-helper] cannot listen on ${socketPath}: ${e?.message ?? e}`);
    process.exit(2);
  });
  // the server's end of this pipe closes when it dies for any reason
  process.stdin.on("end", drain);
  process.stdin.on("close", drain);
  process.stdin.on("error", drain);
  process.stdin.resume();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, drain);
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

/** Output buffer of a look-alike's stdout/stderr: above a pipe's 64 KB plus a socket stream's, so a direct call's buffering is never less. */
const STREAM_BUFFER = 128 * 1024;

const signalName = (s) => (typeof s === "string" ? s : (Object.entries(osConstants.signals).find(([, n]) => n === s)?.[0] ?? "SIGTERM"));

/**
 * A ChildProcess look-alike. `request` is the SPAWN payload; `hooks`: `startDeadlineMs`, `killGraceMs`, `ownTimeout` (this child runs the spawn `timeout` option), `startDirect()` (the real spawn
 * of this call, for a connection that was refused), `countDirect()`, `onUnresponsive(child)` (no confirmation of the start in time).
 */
class ProxyChild extends EventEmitter {
  constructor(sock, plan, file, args, request, hooks) {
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
    this._hooks = hooks;
    this._spawned = false;
    this._done = false;
    this._exitSeen = false; // the command itself has exited (EXITED): 'exit' is out, 'close' waits for the streams
    this._timer = null;
    this._graceTimer = null;
    this._connected = false; // until the connection is made nothing has reached the helper: what is sent waits in `_pre`
    this._pre = [];
    this._direct = null; // the real child, when the connection was refused and this call started directly
    this._killSignal = null;
    this._killAcked = false;
    this._unrefd = false;
    this.helper = null; // set by the installer: which helper this call went to
    this.stdin = plan.stdio[0]
      ? new Writable({
          write: (chunk, _enc, cb) => void this._send(T.STDIN, chunk, cb),
          final: (cb) => void this._send(T.STDIN_END, NONE, cb),
        })
      : null;
    const readable = () => new Readable({ highWaterMark: STREAM_BUFFER, read: () => this._resume() });
    this.stdout = plan.stdio[1] ? readable() : null;
    this.stderr = plan.stdio[2] ? readable() : null;
    this.stdio = [this.stdin, this.stdout, this.stderr];
    // a consumer that destroys a stream (execFile past maxBuffer, a timeout) will never read it again: the connection must not wait for it,
    // and a command that has exited has nothing left to wait for
    for (const s of [this.stdout, this.stderr]) {
      s?.once("close", () => {
        this._resume();
        this._closeIfDrained();
      });
    }
    // execFile runs its own timeout (collectOutput): a second timer here would send the command a second signal in the middle of its cleanup
    if (plan.timeout > 0 && hooks.ownTimeout) this._timer = setTimeout(() => this.kill(plan.killSignal), plan.timeout);
    this._feed = frameReader((type, payload) => this._onFrame(type, payload), () => sock.destroy());
    sock.on("connect", () => {
      this._connected = true;
      for (const [type, payload] of this._pre.splice(0)) writeFrame(sock, type, payload);
      // the clocks of a frozen helper start HERE, when the request has left: a freeze of this process before this point is not the helper's
      // (and each check runs after the poll phase, so an answer already in the socket buffer is read before it)
      this._startTimer = this._clock(() => !this._spawned && !this._done && !this._direct && hooks.onUnresponsive(this), hooks.startDeadlineMs);
      if (this._killSignal) this._armKillGrace();
    });
    sock.on("data", this._feed);
    sock.on("error", (e) => (this._sockError = e));
    sock.on("close", () => this._helperGone());
    this._send(T.SPAWN, JSON.stringify(request));
  }

  /** One frame to the helper (held until connected), or to the real child when this call went direct. */
  _send(type, payload, cb) {
    const d = this._direct;
    if (d) {
      if (type === T.STDIN) d.stdin?.write(payload, cb ? () => cb() : undefined);
      else if (type === T.STDIN_END) (d.stdin?.end(), cb?.());
      else if (type === T.KILL) d.kill(JSON.parse(payload.toString()).signal);
      return true;
    }
    if (!this._connected) {
      this._pre.push([type, typeof payload === "string" ? Buffer.from(payload) : payload]);
      cb?.();
      return true;
    }
    return writeFrame(this._sock, type, payload, cb);
  }

  _clock(check, ms) {
    const t = setTimeout(() => setImmediate(check), ms);
    if (this._unrefd) t.unref();
    return t;
  }

  _armKillGrace() {
    // the helper acknowledges a kill at once; an unanswered one means it is frozen, and a timeout or a kill must still end the call
    this._graceTimer = this._clock(() => this._killNotAnswered(), this._hooks.killGraceMs);
  }

  _pause() {
    if (this._direct) (this._direct.stdout?.pause(), this._direct.stderr?.pause());
    else this._sock.pause();
  }

  _resume() {
    if (this._direct) (this._direct.stdout?.resume(), this._direct.stderr?.resume());
    else this._sock.resume();
  }

  _push(stream, chunk) {
    // false = the consumer is behind: stop reading until it asks for more (a destroyed stream never asks, and drops what arrives)
    if (stream && !stream.push(chunk) && !stream.destroyed) this._pause();
  }

  _onFrame(type, payload) {
    if (type === T.OUT) this._push(this.stdout, payload);
    else if (type === T.ERR) this._push(this.stderr, payload);
    else if (type === T.SPAWNED) {
      clearTimeout(this._startTimer);
      this.pid = JSON.parse(payload.toString()).pid;
      this._spawned = true;
      this.emit("spawn");
    } else if (type === T.ACK) {
      this._killAcked = true;
      clearTimeout(this._graceTimer);
    } else if (type === T.EXITED) {
      const { code, signal } = JSON.parse(payload.toString());
      this._onExited(code, signal);
    } else if (type === T.FAIL) {
      clearTimeout(this._startTimer);
      const f = JSON.parse(payload.toString());
      const e = new Error(f.message);
      for (const k of ["code", "errno", "syscall", "path", "spawnargs"]) if (f[k] !== undefined) e[k] = f[k];
      this.emit("error", e);
    } else if (type === T.EXIT) {
      const { code, signal } = JSON.parse(payload.toString());
      this._finish(code, signal);
    }
  }

  /** The command itself has exited (not necessarily its streams): record how, say so once, end the call when nobody reads its output. */
  _onExited(code, signal) {
    if (this._done || this._exitSeen) return;
    this._exitSeen = true;
    this.exitCode = code;
    this.signalCode = signal;
    clearTimeout(this._timer);
    clearTimeout(this._startTimer);
    clearTimeout(this._graceTimer);
    if (this._spawned) this.emit("exit", code, signal);
    this._closeIfDrained();
  }

  /** After the exit, a call whose output streams are all destroyed (or that has none) ends now, as Node's 'close' does. */
  _closeIfDrained() {
    if (this._done || !this._exitSeen) return;
    if ([this.stdout, this.stderr].every((s) => !s || s.destroyed)) this._finish(this.exitCode, this.signalCode);
  }

  /** The connection is gone, or the helper was declared down: what became of the call depends on how far it got. */
  _helperGone() {
    if (this._done || this._direct) return;
    clearTimeout(this._startTimer);
    if (!this._connected) return this._startDirect(); // refused: the helper never saw the request, so a direct start cannot double it
    if (this._exitSeen) return this._finish(this.exitCode, this.signalCode); // it ended for real; its pid is not ours to signal
    if (this._spawned && this.pid) {
      try {
        process.kill(this._plan.detached ? -this.pid : this.pid, "SIGTERM"); // what a lost helper had started is not left running unwatched
      } catch {
        /* already gone */
      }
      this._finish(null, "SIGTERM");
    } else if (this._killSignal) {
      this._finish(null, this._killSignal); // it was being killed anyway
    } else {
      const e = new Error(`spawn ${this.spawnfile}: the spawn helper was lost before the process started${this._sockError ? ` (${this._sockError.message})` : ""}`);
      e.code = "ESPAWNHELPER";
      this.emit("error", e);
      this._finish(-1, null);
    }
  }

  /** Start this call with the real spawn and forward the real child's events and streams through this look-alike. */
  _startDirect() {
    let d;
    try {
      d = this._hooks.startDirect();
    } catch (e) {
      this.emit("error", e);
      return this._finish(-1, null);
    }
    this._hooks.countDirect();
    this._direct = d;
    d.on("spawn", () => {
      this.pid = d.pid;
      this._spawned = true;
      this.emit("spawn");
    });
    d.on("error", (e) => this.emit("error", e));
    d.stdin?.on("error", () => {}); // EPIPE: the child stopped reading; the caller sees it exit
    d.stdout?.on("data", (c) => this._push(this.stdout, c));
    d.stderr?.on("data", (c) => this._push(this.stderr, c));
    d.on("close", (code, signal) => this._finish(code, signal));
    const pre = this._pre.splice(0);
    for (const [type, payload] of pre) if (type !== T.SPAWN) this._send(type, payload);
  }

  _finish(code, signal) {
    if (this._done) return;
    this._done = true;
    clearTimeout(this._timer);
    clearTimeout(this._startTimer);
    clearTimeout(this._graceTimer);
    this.exitCode = code;
    this.signalCode = signal;
    if (this._spawned && !this._exitSeen) this.emit("exit", code, signal);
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
    if (this._done || this._exitSeen) return false; // an exited command is not signalled (Node's kill() returns false then too)
    if (this._direct) {
      const sent = this._direct.kill(signal);
      this.killed ||= sent;
      return sent;
    }
    if (!this._sock.writable) return false;
    this.killed = true;
    const sent = this._send(T.KILL, JSON.stringify({ signal: typeof signal === "number" ? signal : String(signal) }));
    if (!this._killSignal) {
      this._killSignal = signalName(signal);
      if (this._connected) this._armKillGrace(); // else the connection arms it when the kill is actually sent
    }
    return sent;
  }

  _killNotAnswered() {
    if (this._done || this._direct || this._killAcked || this._exitSeen) return;
    if (this._spawned && this.pid) {
      try {
        process.kill(this._plan.detached ? -this.pid : this.pid, this._killSignal); // what the helper was asked to do, done from here
      } catch {
        /* already gone */
      }
    }
    this._finish(null, this._killSignal);
    this._sock.destroy();
  }

  ref() {
    this._sock.ref();
    return this;
  }

  unref() {
    this._sock.unref();
    this._timer?.unref?.();
    this._startTimer?.unref?.();
    this._graceTimer?.unref?.();
    this._unrefd = true;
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
  startDeadlineMs = 2000,
  killGraceMs = 2000,
  helperCeilingMs = HELPER_CEILING_MS,
  helperKillDelayMs = HELPER_KILL_DELAY_MS,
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
      helper = orig.spawn(nodePath, [...HELPER_NODE_FLAGS, helperPath, "--helper", sockPath, String(helperCeilingMs), String(helperKillDelayMs)], { stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH ?? "" } });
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
  function proxySpawn(file, args, plan, ownTimeout = true) {
    if (state !== "ready") return null;
    const sock = net.connect(sockPath);
    const request = {
      file,
      args,
      cwd: plan.cwd ?? process.cwd(),
      env: plan.env ?? process.env,
      detached: plan.detached,
      timeout: plan.timeout,
      stdio: plan.stdio,
    };
    const hooks = {
      startDeadlineMs,
      killGraceMs,
      ownTimeout,
      startDirect: () => orig.spawn(file, args, { cwd: plan.cwd, env: plan.env, detached: plan.detached, stdio: plan.stdio.map((piped) => (piped ? "pipe" : "ignore")) }),
      countDirect: () => ((stats.proxied -= 1), (stats.direct += 1)),
      onUnresponsive: (c) => {
        // no confirmation of a start in time: this helper is frozen. Down, so later calls go direct; killed, so it cannot start the
        // request late; the call that noticed takes the lost path now, the others when their connection closes or their own deadline passes
        if (state === "ready" && helper === c.helper) {
          const stuck = helper;
          lost(`did not confirm a start within ${startDeadlineMs} ms; it is frozen`);
          try {
            stuck.kill("SIGKILL");
          } catch {
            /* gone */
          }
        }
        c._helperGone();
      },
    };
    const child = new ProxyChild(sock, plan, file, args, request, hooks);
    child.helper = helper;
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
    const child = plan ? proxySpawn(file, a, plan, false) : null;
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
          helper.stdin.end(); // the helper lets what it started finish (bounded) and exits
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

if (process.argv[2] === "--helper" && process.argv[1] && resolve(process.argv[1]) === SELF) {
  runHelper(process.argv[3], Number(process.argv[4]) || HELPER_CEILING_MS, Number(process.argv[5]) || HELPER_KILL_DELAY_MS);
}
