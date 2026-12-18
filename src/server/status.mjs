// Per-window activity poller for the mobile server.
//
// Ports src/main/status.ts to local tmux execution (no SSH hop — this process
// IS the remote). Every ~2s we capture the last N lines of every TERMINAL
// tmux pane (chat-mode windows are skipped — see terminalTargets), detect
// claude's busy markers, and publish a WindowStatus[] batch on the event bus.
//
// Detection heuristic is identical to the desktop: BUSY_RE looks for claude's
// live status line (spinner glyph + verb + ellipsis + parenthesised duration),
// countSubagents looks for Task(…) followed by ⎿  Running… within 3 lines.

import { randomBytes } from "node:crypto";
import { run } from "./tmux.mjs";
import { startPoller } from "./startPoller.mjs";

const POLL_MS = 2000;
const CAPTURE_LINES = 40;
const CAPTURE_CONCURRENCY = 8;

// Sentinel that won't appear in captured terminal content (ANSI-stripped text).
export const MARK = "__MANTA_PANE__";

// Patterns — kept identical to src/main/status.ts.
//
// Live status line: spinner glyph at column 0, word+ellipsis, then (…·…).
// Anchored to ^ so indented copies inside chat messages don't trigger us.
const BUSY_RE = /^[✻✳✶✽✢·*]\s+\S+…[^\n]*\([^)\n]+·[^)\n]*\)/mu;

// Task subagent in-flight: header must be flush-left, Running… follows within 3 lines.
const TASK_HEADER_RE = /^●\s+Task\(/;
const TASK_RUNNING_RE = /⎿\s+Running…/;

// ---------------------------------------------------------------------------
// Pure helpers — exported for testing.
// ---------------------------------------------------------------------------

export function countSubagents(body) {
  const lines = body.split("\n");
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!TASK_HEADER_RE.test(lines[i])) continue;
    // Walk forward up to ~3 lines looking for ⎿  Running…. Stop at any other
    // ⎿ line — that means this Task already produced output and is no longer
    // in-flight.
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      if (TASK_RUNNING_RE.test(lines[j])) {
        count++;
        break;
      }
      if (lines[j].includes("⎿")) break;
    }
  }
  return count;
}

export function parseStatus(stdout) {
  const out = [];
  // Split on marker. Odd indices are headers "<session>:<windowIndex>",
  // even indices (following each header) are pane body text.
  const parts = stdout.split(MARK);
  for (let i = 1; i < parts.length; i += 2) {
    const header = parts[i];
    const body = parts[i + 1] ?? "";
    // session names cannot contain ':'; use lastIndexOf to be safe.
    const colon = header.lastIndexOf(":");
    if (colon < 0) continue;
    const session = header.slice(0, colon);
    const idxStr = header.slice(colon + 1).trim();
    const windowIndex = Number(idxStr);
    if (!Number.isFinite(windowIndex)) continue;

    const running = BUSY_RE.test(body);
    const subagents = countSubagents(body);

    out.push({ session, windowIndex, running, subagents });
  }
  return out;
}

// ---------------------------------------------------------------------------
// I/O — build the tmux command sequence and collect captured output.
// ---------------------------------------------------------------------------

// Enumerate all windows (session:index), then capture each pane's last N
// lines, bracketed by MARK sentinels so parseStatus can demux them.
//
// Desktop does this in one shell pipeline over SSH; here we can't do that
// in a single run() call (no shell). Instead:
//   1. list-windows -a  → "session\twindowIndex" lines
//   2. capture-pane -p -S -N for each window, bounded-concurrency parallel
//      (CAPTURE_CONCURRENCY workers), results reassembled in `targets` order
//      so parseStatus's MARK-delimited demux stays stable regardless of
//      which capture resolves first.

// Chat-mode windows (stamped with `@manta-session-id`) are skipped: their pane
// runs `sleep infinity`, so a capture is always blank, and their status comes
// from the opencode stream instead. Capturing them anyway cost one process spawn
// per chat window every 2 s on the server's main thread — with ~50 chat windows
// that was most of the server's CPU time.
export function terminalTargets(listStdout) {
  return listStdout
    .split("\n")
    .map((l) => {
      const tab = l.indexOf("\t");
      return tab < 0 ? { target: l.trim(), chat: false } : { target: l.slice(0, tab).trim(), chat: l.slice(tab + 1).trim() !== "" };
    })
    .filter((w) => w.target && !w.chat)
    .map((w) => w.target);
}

// `capture-pane ; display-message -p <sep> ; capture-pane ; …` in one process: tmux prints each capture followed by a
// line of ours, so the output splits back into one text per window, in `targets` order. The line is random per call, so
// text on a window's screen cannot be mistaken for it. Returns null when tmux fails (a window closed); throws when the
// output does not split into one text per window, which is not something a window closing can cause.
async function captureBatch(runFn, targets) {
  const sep = `__MANTA_CAPTURE_${randomBytes(8).toString("hex")}__`;
  const args = [];
  for (const target of targets) {
    if (args.length) args.push(";");
    args.push("capture-pane", "-t", target, "-p", "-S", String(-CAPTURE_LINES), ";", "display-message", "-p", sep);
  }
  let stdout;
  try {
    ({ stdout } = await runFn("tmux", args));
  } catch {
    return null;
  }
  const parts = stdout.split(`${sep}\n`);
  if (parts.length !== targets.length + 1 || parts[targets.length] !== "") {
    throw new Error("tmux capture batch: the output does not split into one capture per window");
  }
  return parts.slice(0, targets.length);
}

// One capture-pane process per window, bounded-concurrency parallel. Results are written into an index-aligned array,
// not pushed as promises resolve, so the final join is always in `targets` order.
async function captureOneByOne(runFn, targets) {
  const captured = new Array(targets.length).fill("");
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= targets.length) return;
      try {
        const r = await runFn("tmux", [
          "capture-pane",
          "-t", targets[i],
          "-p",
          "-S", String(-CAPTURE_LINES),
        ]);
        captured[i] = r.stdout;
      } catch {
        // Window may have been killed between list and capture — skip it.
        captured[i] = "";
      }
    }
  }
  const poolSize = Math.min(CAPTURE_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return captured;
}

export async function collectPanes(runFn = run) {
  // Step 1: list all windows, with each one's chat-session stamp.
  let winStdout;
  try {
    const r = await runFn("tmux", [
      "list-windows", "-a",
      "-F", "#{session_name}:#{window_index}\t#{@manta-session-id}",
    ]);
    winStdout = r.stdout;
  } catch {
    // No tmux server running or no sessions — return empty.
    return "";
  }

  const targets = terminalTargets(winStdout);

  if (targets.length === 0) return "";

  // Step 2: capture every pane in ONE tmux process (a spawn from the big server process costs ~12 ms of main-thread
  // time, so one per window every 2 s was the biggest part of the server's process spawning). Falls back to one process
  // per window when the batch fails (see captureBatch / captureOneByOne).
  const batch = await captureBatch(runFn, targets);
  // tmux stops a `a ; b ; c` chain at the first command that fails, so one window closing between the list and the
  // capture fails the whole batch. Capture them one at a time instead, as before: only that window comes back empty.
  const captured = batch ?? (await captureOneByOne(runFn, targets));

  const chunks = [];
  for (let i = 0; i < targets.length; i++) {
    chunks.push(`\n${MARK}${targets[i]}${MARK}\n`);
    chunks.push(captured[i]);
  }
  return chunks.join("");
}

// ---------------------------------------------------------------------------
// Poller lifecycle.
// ---------------------------------------------------------------------------

/**
 * Publishes a `status` batch only when it differs from the last one published. Consumers only act on changes, and
 * a quiet box used to send an identical batch every 2 s to every device. A new /events subscriber gets the last batch
 * through `snapshot()` (the bus's connect-time replay), so staying quiet never leaves a client without one.
 */
export function createStatusPublisher(bus) {
  let lastSig = null;
  let last = null;
  return {
    /** @returns {boolean} whether the batch was published */
    publish(batch) {
      const sig = JSON.stringify(batch);
      if (sig === lastSig) return false;
      lastSig = sig;
      last = batch;
      bus.publish({ kind: "status", payload: batch });
      return true;
    },
    snapshot: () => (last ? [{ kind: "status", payload: last }] : []),
  };
}

/**
 * Start the status poller. Returns `{ stop, snapshot }`; `snapshot()` is the last published batch as bus events.
 *
 * @param {object} bus       - event bus with .publish({ kind, payload })
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=2000]
 * @returns {{ stop: () => void, snapshot: () => object[] }}
 */
export function startStatusPoller(bus, { intervalMs = POLL_MS } = {}) {
  const publisher = createStatusPublisher(bus);
  async function tick() {
    const stdout = await collectPanes();
    publisher.publish(parseStatus(stdout));
  }
  return { ...startPoller(tick, { intervalMs, label: "status" }), snapshot: publisher.snapshot };
}
