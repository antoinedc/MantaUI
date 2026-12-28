// foreignResume.mjs — logs a takeover of a session by a process that is not this box's opencode-serve
// (unattended-work spec step 1 / 4.E: docs/superpowers/specs/2026-12-17-unattended-work-reliability.md, AC-E2).
//
// Every opencode process, whichever it is, "resumes" the sessions it finds mid-turn in its store when it starts, and tells each of them
// with a synthetic record (`type "synthetic"`, `metadata.notice "restart"`). That is right after a real restart of opencode-serve. It is a
// takeover when the serve had been up for a while: a throwaway `opencode run` that opened the live store (2026-12-17 03:24: four live
// sessions failed).
//
// THE SERVE'S EVENT STREAM NEVER SHOWS IT: the foreign process publishes on its own in-process bus and writes the store (proved on the pinned
// 2.0.30 by scripts/opencode-v2/shell-env.e2e.mjs: the record appears in the session's timeline, no event reaches the serve's /api/event).
// So the box reads: every 30 s it reads the newest few `synthetic` records of each session the serve is running, and a `restart` notice
// that was written more than the start-up grace after the serve started is logged ONCE as
//   [supervise] foreign-resume session=<id> pid-unchanged serve-up=<s>s source=<process|stream>
//
// "Serve started" comes from the serve's own process (supervisor MainPID, `ps -o etime=`). Where that can't be read (a nohup serve has no
// reliable pid), it is the last time this box's event stream (re)connected: a real restart drops the stream. Log only: waking or reporting
// the session is the supervision step of the spec (step 5), which reads this signal.
//
// The foreign process usually fails its victim within seconds of the notice (2026-12-17: 1.4 s), so by the next sweep the victim is no longer
// running. Each sweep therefore reads the sessions running NOW and the ones the PREVIOUS sweep saw running.
//
// Limits: only sessions seen running by this sweep or the one before are read (the ones a takeover hurts); a victim whose turn began after
// the previous sweep and was failed before this one is missed; a takeover whose notice was written less than the grace after the serve
// started is taken for the serve's own start.

import { execFile } from "node:child_process";
import { readOpencodeMainPid } from "./upgradeV2Service.mjs";
import { latency } from "./latencyStats.mjs";
import { runAsOcSource, DEFAULT_POLLER_CAP } from "./ocSource.mjs";

/** A serve younger than this is still starting: its own resume notices are its own, not a takeover. */
export const SERVE_START_GRACE_MS = 120_000;
export const SWEEP_EVERY_MS = 30_000;
/** A notice older than this when first seen (a box restart, a long outage) is history, not news. */
const MAX_NOTICE_AGE_MS = 10 * 60_000;
const NOTICES_READ = 20;
/** One sweep reads this many sessions at most; the rest are read first at the next one (box saturation 2026-12-19: a sweep is not a burst). */
export const SESSIONS_PER_SWEEP = 25;
const MAX_REMEMBERED = 1000;

/** True for a synthetic record opencode posts when a process resumes a session after a restart. */
export const isRestartNotice = (rec) => rec?.type === "synthetic" && rec?.metadata?.notice === "restart";

/** `ps -o etime=` (`[[dd-]hh:]mm:ss`) → milliseconds, or null when it isn't that shape. */
export function parseEtimeMs(text) {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(String(text ?? ""));
  if (!m) return null;
  const [, d, h, min, s] = m;
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

const psEtime = (pid) =>
  new Promise((resolve, reject) => execFile("ps", ["-o", "etime=", "-p", String(pid)], { timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));

/**
 * How long the running opencode-serve has been up, in ms, or null when it can't be read.
 * @param {object} deps  injectable for tests
 */
export async function readServeUptimeMs({ supervisor, readPid = readOpencodeMainPid, etime = psEtime } = {}) {
  try {
    const pid = await readPid({ supervisor });
    if (!pid) return null;
    return parseEtimeMs(await etime(pid));
  } catch {
    return null;
  }
}

const psStarted = (pid) =>
  new Promise((resolve, reject) =>
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }, (err, stdout) => (err ? reject(err) : resolve(stdout))));

/**
 * Which opencode-serve process is running: `{ id, startedAt }`, the same answer every time for the same process (unlike an uptime), or null
 * when it can't be read.
 * @param {object} deps  injectable for tests
 */
export async function readServeProcess({ supervisor, readPid = readOpencodeMainPid, lstart = psStarted } = {}) {
  try {
    const pid = await readPid({ supervisor });
    if (!pid) return null;
    const startedAt = Date.parse(`${String(await lstart(pid)).trim()} UTC`);
    return Number.isFinite(startedAt) ? { id: `${pid}:${startedAt}`, startedAt } : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {() => Promise<number|null>} deps.serveUptimeMs  wire to readServeUptimeMs({supervisor})
 * @param {() => Promise<string[]>} deps.listRunning       the sessions the serve is running now
 * @param {(sessionId: string) => Promise<any[]>} deps.readSynthetics  the session's newest synthetic records (raw)
 * @param {() => number} [deps.now]
 * @param {(line: string) => void} [deps.log]
 * @param {(...a: any[]) => void} [deps.warn]
 * @param {number} [deps.graceMs]
 * @param {(sessionId: string) => unknown} [deps.onForeignResume]  told of each takeover it logs (the chat supervisor: a wake event and an incident)
 * @param {() => boolean} [deps.skipTick]  asked before each periodic sweep; true skips that tick (opencode's main pool has a queue: ocBackoff.mjs)
 */
export function createForeignResumeWatch({ serveUptimeMs, listRunning, readSynthetics, now = Date.now, log = (l) => console.log(l), warn = (...a) => console.warn(...a), graceMs = SERVE_START_GRACE_MS, onForeignResume = null, skipTick = null }) {
  let connectedAt = null;
  const seen = new Set(); // record ids already judged (logged or taken for the serve's own start)
  let timer = null;
  let running = false;
  let previouslyRunning = new Set(); // what the last sweep saw running: its sessions may have failed since
  let owed = []; // sessions the last sweep had no room to read
  let lastWarnAt = -Infinity;
  /** A failing read repeats every sweep while opencode is down: say it at most every 10 minutes. */
  const warnThrottled = (...a) => {
    if (now() - lastWarnAt < 10 * 60_000) return;
    lastWarnAt = now();
    warn(...a);
  };

  /** When the serve started, in epoch ms, and where that came from; null when unknown. */
  async function serveStart() {
    const up = await serveUptimeMs();
    if (up !== null) return { at: now() - up, source: "process" };
    return connectedAt === null ? null : { at: connectedAt, source: "stream" };
  }

  async function sweep() {
    if (running) return 0;
    running = true;
    let logged = 0;
    try {
      const nowRunning = await listRunning();
      // what an earlier sweep had no room for goes first, so a long list is worked off over several sweeps and none is starved
      const due = [...new Set([...owed, ...nowRunning, ...previouslyRunning])];
      const sessions = due.slice(0, SESSIONS_PER_SWEEP);
      owed = due.slice(SESSIONS_PER_SWEEP);
      previouslyRunning = new Set(nowRunning);
      let start; // read lazily: most sweeps find no notice at all
      for (const sid of sessions) {
        let records;
        try {
          records = await readSynthetics(sid);
        } catch (e) {
          warnThrottled(`[supervise] foreign-resume: couldn't read ${sid}:`, e?.message ?? e);
          continue;
        }
        for (const rec of records ?? []) {
          if (!isRestartNotice(rec) || typeof rec.id !== "string" || seen.has(rec.id)) continue;
          const wrote = rec.time?.created;
          if (!Number.isFinite(wrote)) continue;
          seen.add(rec.id);
          if (seen.size > MAX_REMEMBERED) seen.delete(seen.values().next().value);
          if (now() - wrote > MAX_NOTICE_AGE_MS) continue;
          start ??= (await serveStart()) ?? "unknown";
          if (start === "unknown" || wrote - start.at <= graceMs) continue; // the serve's own start, or not knowable: never a guess
          log(`[supervise] foreign-resume session=${sid} pid-unchanged serve-up=${Math.round((wrote - start.at) / 1000)}s source=${start.source}`);
          logged += 1;
          try {
            Promise.resolve(onForeignResume?.(sid)).catch((e) => warn("[supervise] handling a foreign resume failed:", e?.message ?? e));
          } catch (e) {
            warn("[supervise] handling a foreign resume failed:", e?.message ?? e);
          }
        }
      }
    } catch (e) {
      warnThrottled("[supervise] foreign-resume sweep failed:", e?.message ?? e);
    } finally {
      running = false;
    }
    return logged;
  }

  return {
    sweep,
    start({ everyMs = SWEEP_EVERY_MS } = {}) {
      if (timer) return;
      timer = setInterval(() => {
        if (skipTick?.()) return;
        void latency.time("poller", "foreign-resume", () => runAsOcSource("foreign-resume", sweep, { cap: DEFAULT_POLLER_CAP }));
      }, everyMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    onConnect() {
      if (connectedAt === null) connectedAt = now();
    },
    /** The stream dropped: the serve may have restarted, so the stream clock starts again at the next connect. */
    onDisconnect() {
      connectedAt = null;
    },
  };
}
