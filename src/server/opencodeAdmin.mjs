// opencodeAdmin.mjs — administrative actions against the box's own opencode
// service (BET-123 Part 3, replacing the "opencode:restart" no-op stub).
//
// opencode runs as a systemd --user service (`opencode-serve`), NOT inside a
// tmux session — restarting it is a straight `systemctl --user restart`. This
// is SEPARATE from manta-server itself: restarting opencode does not restart
// manta-server, but it DOES drop every in-flight opencode turn across every
// chat-mode window (config changes like subagent blocks are only re-read at
// opencode startup, so this is the only way to apply them without a manual
// SSH/terminal command).
//
// Security note (documented, not hidden): this hands manta-server the ability
// to bounce a systemd user service on the box it runs on. Acceptable on a
// single-user localhost box — there is no argument interpolation (execFile
// with a fixed argv array, no shell), so there is no injection surface. The
// call is deliberately NOT exposed as an auto-run side effect of any other
// action; it is only ever triggered by an explicit user click behind a
// destructive-action confirm dialog (src/renderer/SubagentsCard.tsx) or the
// existing Providers "restart to apply" flow.

import { execFile as execFileCb, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { statePath } from "../shared/paths.mjs";
import { apiUrl, invalidateProvidersCache, opencodeAuthHeader } from "./opencode.mjs";

const execFileAsync = promisify(execFileCb);

// ---------------------------------------------------------------------------
// Config reload (OpenCode V2)
// ---------------------------------------------------------------------------
//
// V2 hot-applies config edits: the writer edits ~/.config/opencode/opencode.jsonc
// and calls `POST /api/location/reload`, which re-reads the config files for the
// running server WITHOUT touching an in-flight turn (proven on the pinned
// binary: a turn running during the reload completes, zero session errors).
// That is what removed every "restart opencode to apply this" path; restartOpencode
// above remains only for an explicit user action and the upgrade flow.
//
// The endpoint and the Basic-auth header are opencode.mjs's (`apiUrl`,
// `opencodeAuthHeader`) — the single K1 implementation; nothing here re-derives
// them.

/**
 * The models V2 currently lists (`GET /api/model` → `data[]`, each
 * `{providerID, modelID, package, …}`). `directory`: as that folder's config makes it; OpenCode answers an empty list the first
 * time it is asked about a folder, so an empty one is asked for again. Throws on a transport/HTTP error — callers
 * decide whether a missing list is fatal. `fetchFn` is injectable for tests.
 */
export async function listOpencodeModels({ fetchFn = fetch, timeoutMs = 15_000, directory, emptyWaits = [200, 500, 1000, 2000] } = {}) {
  const auth = await opencodeAuthHeader();
  const query = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : "";
  const ask = async () => {
    const res = await fetchFn(apiUrl(`/api/model${query}`), {
      headers: auth ? { authorization: auth } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`opencode model list failed (${res.status})`);
    const body = await res.json();
    return Array.isArray(body?.data) ? body.data : [];
  };
  let models = await ask();
  for (const wait of directory ? emptyWaits : []) {
    if (models.length) break;
    await new Promise((r) => setTimeout(r, wait));
    models = await ask();
  }
  return models;
}

/** How many times one reload may be retried after dropping stale locations. */
const MAX_STALE_ROUNDS = 5;

/** The folder a "Directory not found" reload error names, or null. Best effort: the location list is the main source. */
function missingDirectoryOf(detail) {
  let text = String(detail ?? "");
  try {
    const message = JSON.parse(text)?.message;
    if (typeof message === "string") text = message;
  } catch {
    /* not JSON: use the raw text */
  }
  if (!/DirectoryNotFound/i.test(text)) return { missing: false, dir: null };
  const m = /Directory not found: (\/[^\s"\u2026]+)/.exec(text);
  return { missing: true, dir: m ? m[1] : null };
}

const dirExistsOnDisk = async (dir) => {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Ask the running opencode to re-read its config files (`POST /api/location/reload`,
 * 204 on success). Never throws.
 *
 *   { ok:true,  reloaded:true, evicted? }      — applied live
 *   { ok:true,  reloaded:false, reason }       — opencode is not running (connection
 *        refused/timeout): the edit is already on disk and applies at its next
 *        start, so there is nothing stale to report
 *   { ok:false, error }                        — opencode answered with an error:
 *        the live server may still hold the old config, so this is NOT success
 *
 * The reload covers EVERY location opencode knows (it takes no directory), so one
 * location whose folder was deleted since (an old worktree) makes it answer 503
 * "DirectoryNotFoundError" for a change that has nothing to do with that folder.
 * On exactly that error the stale locations are forgotten (`DELETE
 * /api/debug/location`, only folders that no longer exist on disk) and the reload is
 * repeated. The result is `ok:true` only when a reload really succeeded; any other
 * failure stays `ok:false` with the original error.
 *
 * `fetchFn` and `dirExists` are injectable for tests.
 */
export async function reloadOpencodeConfig({ fetchFn = fetch, timeoutMs = 15_000, dirExists = dirExistsOnDisk } = {}) {
  const evicted = [];
  let firstError = null;
  for (let round = 0; round <= MAX_STALE_ROUNDS; round++) {
    let res;
    try {
      const auth = await opencodeAuthHeader();
      res = await fetchFn(apiUrl("/api/location/reload"), {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
        body: "{}",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[opencodeAdmin] config reload: opencode unreachable:", msg);
      if (firstError) return { ok: false, error: firstError };
      return { ok: true, reloaded: false, reason: `opencode unreachable: ${msg}` };
    }
    if (res.ok) {
      invalidateProvidersCache({ restarted: true });
      return evicted.length > 0 ? { ok: true, reloaded: true, evicted } : { ok: true, reloaded: true };
    }
    let detail = "";
    try {
      detail = await res.text();
    } catch {
      /* ignore read error on the error body */
    }
    console.warn(`[opencodeAdmin] config reload failed: ${res.status}`, detail);
    const error = `opencode config reload failed (${res.status}): ${String(detail ?? "").slice(0, 200)}`;
    firstError ??= error;
    const named = missingDirectoryOf(detail);
    if (!named.missing || round === MAX_STALE_ROUNDS) return { ok: false, error: firstError };
    const dropped = await evictStaleLocations({ fetchFn, timeoutMs, dirExists, named: named.dir });
    if (dropped.length === 0) return { ok: false, error: firstError };
    evicted.push(...dropped);
  }
  return { ok: false, error: firstError ?? "opencode config reload failed" };
}

/**
 * The folders OpenCode has loaded right now (`GET /api/debug/location`; asking loads none). Throws when the answer
 * can't be read whole: a caller that deletes things must not take that for "nothing is loaded".
 */
export async function listLoadedLocationDirs({ fetchFn = fetch, timeoutMs = 15_000 } = {}) {
  const auth = await opencodeAuthHeader();
  const res = await fetchFn(apiUrl("/api/debug/location"), { headers: auth ? { authorization: auth } : {}, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`opencode location list answered ${res.status}`);
  const body = await res.json();
  const rows = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(rows) || rows.some((r) => typeof r?.directory !== "string" || !r.directory)) {
    throw new Error("opencode location list has an unknown shape");
  }
  return rows.map((r) => r.directory);
}

/**
 * Forget the locations whose folder no longer exists (`GET`/`DELETE /api/debug/location`). `named`: the folder the
 * failed reload named, tried even when the list can't be read. Returns the folders that were evicted; a folder that exists
 * is never touched, and a failed eviction is just left out (the caller's retry then fails the same way and reports it).
 */
async function evictStaleLocations({ fetchFn, timeoutMs, dirExists, named }) {
  const auth = await opencodeAuthHeader();
  const headers = auth ? { authorization: auth } : {};
  const candidates = new Set();
  try {
    for (const dir of await listLoadedLocationDirs({ fetchFn, timeoutMs })) candidates.add(dir);
  } catch (e) {
    console.warn("[opencodeAdmin] couldn't list opencode locations:", e instanceof Error ? e.message : String(e));
  }
  if (named) candidates.add(named);
  const evicted = [];
  for (const dir of candidates) {
    if (await dirExists(dir)) continue;
    try {
      const url = new URL(apiUrl("/api/debug/location"));
      url.searchParams.set("location[directory]", dir);
      const res = await fetchFn(url.toString(), { method: "DELETE", headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) evicted.push(dir);
      else console.warn(`[opencodeAdmin] couldn't forget stale location ${dir}: ${res.status}`);
    } catch (e) {
      console.warn(`[opencodeAdmin] couldn't forget stale location ${dir}:`, e instanceof Error ? e.message : String(e));
    }
  }
  if (evicted.length > 0) console.warn("[opencodeAdmin] forgot stale opencode locations:", evicted.join(", "));
  return evicted;
}

// While set, restartOpencode() refuses with this sentence (the history-file rebuild keeps opencode stopped on purpose).
let restartHold = null;
export function holdOpencodeRestarts(message) {
  restartHold = typeof message === "string" && message ? message : null;
}

/**
 * Restart the box's opencode service via `systemctl --user restart
 * opencode-serve`. Fixed argv array passed to execFile — never a shell
 * string — so there is no command-injection surface regardless of caller
 * input (there is none: this takes no arguments).
 *
 * `exec` is injectable for tests; defaults to the real execFile (promisified).
 *
 * @param {(cmd: string, args: string[]) => Promise<unknown>} [exec]
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function restartOpencode(exec = execFileAsync) {
  // A restart while the history file is being rebuilt would put opencode back on the file being copied (historyShrink.mjs).
  if (restartHold) return { ok: false, error: restartHold };
  try {
    await exec("systemctl", ["--user", "restart", "opencode-serve"]);
    // Open the grace window now: a catalogue read can land before the event-stream reconnect does.
    invalidateProvidersCache({ restarted: true });
    return { ok: true };
  } catch (e) {
    console.warn("[opencodeAdmin] restart failed:", e);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Trigger the box's self-update script (`scripts/self-update.sh` in the
 * repo root). Fixed argv passed to spawn — never a shell string — so
 * there is no command-injection surface regardless of caller input (this
 * takes no caller input). The script updates the box (git fetch + reset on a
 * checkout, or download+verify+replace on a packaged install), runs
 * `npm ci --omit=dev`, refreshes the opencode tools + agent guidance, then
 * `systemctl --user restart manta-server`; the restart will kill this
 * manta-server process mid-run, so the child is spawned DETACHED (its own
 * process group: launchd kills what is left in the server's) and unref()'d,
 * never awaited on exit. (`execFile` silently drops `detached`.) The caller
 * (RPC handler in src/server/rpc.mjs) gets the outcome back; the renderer
 * UpdateBar fires this on click.
 *
 * BET-640: early failures (anything before the restart) are knowable — the
 * script writes its output to the state-dir log (`self-update.log`, truncated
 * each run) and exits non-zero before the restart. We watch the child for up
 * to `timeoutMs` (20s default): if it exits non-zero inside that window we
 * resolve `{ ok:false, error: <last line of the log> }`; if it is still
 * running at the timeout we resolve `{ ok:true }`. The promise always settles
 * within `timeoutMs` regardless of the child's eventual fate. If the script then
 * fails while this process is still alive (slow download, disk full, a new Node
 * that can't start), `publish` gets one `serverUpdateFailed` with the log's last
 * line, since the caller has already had its answer.
 *
 * With `publish`, progress reporting outlives that answer: the log is read until
 * the child exits (or the restart kills this process).
 *
 * `spawnFile` is injectable for tests; defaults to the real spawn. Tests
 * inject a stub whose returned child mimics the relevant surface.
 *
 * @param {string} scriptPath - absolute path to scripts/self-update.sh
 *   (resolved by the RPC handler from `import.meta.url`).
 * @param {(cmd: string, args: string[], opts: { detached?: boolean, stdio?: string }) => { pid?: number, unref: () => void, once?: (ev: string, cb: Function) => void, on?: (ev: string, cb: Function) => void }} [spawnFile]
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function runServerSelfUpdate(
  scriptPath,
  spawnFile = spawn,
  { timeoutMs = SELF_UPDATE_WATCH_MS, publish } = {},
) {
  const logPath = statePath("self-update.log");
  // NOTE: progress polling below assumes scripts/self-update.sh truncates this
  // log (`: > "$LOG_FILE"`) as one of its first acts, so anything the poller
  // reads belongs to the CURRENT run. If a tick ever landed before that
  // truncation it would latch `highestStep` on the previous run's final step
  // and publish nothing for this one — the bar would stay empty. The script
  // truncates within milliseconds of starting and the first tick is 500ms in,
  // so this is not reachable in practice; it is also benign (no progress bar,
  // i.e. today's behaviour) and self-corrects on the next update. Do NOT
  // "fix" it by truncating here — that destroys the log `lastLogLine` reads
  // to report an early failure.
  try {
    const child = spawnFile(scriptPath, [], { detached: true, stdio: "ignore" });
    child.unref();
    return await new Promise((resolve) => {
      let settled = false;
      // BET progress: while the child runs, tail the log for `MANTA_PROGRESS
      // <step>/<total> <label>` markers and republish each NEW (strictly
      // increasing) step to the bus so the renderer's UpdateBar can render a
      // determinate progress bar. Optional — no `publish`, no polling. Every
      // read is defensive: a missing/unreadable log must never throw.
      let highestStep = 0;
      let stillRunningAtTimeout = false;
      const publishNewSteps = () => {
        try {
          const text = readFileSync(logPath, "utf8");
          for (const line of text.split(/\r?\n/)) {
            const p = parseProgressLine(line);
            if (p && p.step > highestStep) {
              highestStep = p.step;
              publish({
                kind: "serverUpdateProgress",
                payload: { step: p.step, total: p.total, label: p.label },
              });
            }
          }
        } catch {
          // Log not yet written / unreadable — try again next tick.
        }
      };
      let pollTimer = null;
      if (typeof publish === "function") {
        pollTimer = setInterval(publishNewSteps, 500);
        if (typeof pollTimer.unref === "function") pollTimer.unref();
      }
      // One last read, for steps written since the previous tick.
      const stopPoll = () => {
        if (!pollTimer) return;
        clearInterval(pollTimer);
        pollTimer = null;
        publishNewSteps();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stillRunningAtTimeout = true;
        // Still running at the watch window: a normal slow update. Answer now,
        // but keep reading progress until the child exits.
        resolve({ ok: true });
      }, timeoutMs);
      const finish = (ok, err, signal) => {
        stopPoll();
        if (settled) {
          // SIGTERM is the server restart stopping the script along with us, not a failed update.
          if (stillRunningAtTimeout && !ok && signal !== "SIGTERM") {
            stillRunningAtTimeout = false;
            publish?.({ kind: "serverUpdateFailed", payload: { error: lastLogLine(logPath, err) } });
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(ok ? { ok: true } : { ok: false, error: lastLogLine(logPath, err) });
      };
      if (typeof child.once === "function") {
        child.once("error", (e) => finish(false, e));
        child.once("exit", (code, signal) => finish(code === 0, code, signal));
      }
    });
  } catch (e) {
    console.warn("[opencodeAdmin] self-update failed:", e);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const SELF_UPDATE_WATCH_MS = 20_000;

/**
 * Parse a single `MANTA_PROGRESS <step>/<total> <label>` line emitted by
 * scripts/self-update.sh into `{ step, total, label }`, or `null` when the
 * line does not match / is malformed (step out of the 1..total range, total
 * non-positive, non-finite numbers). Pure + tolerant of surrounding
 * whitespace and null/undefined input.
 *
 * @param {unknown} line
 * @returns {{ step: number, total: number, label: string } | null}
 */
export function parseProgressLine(line) {
  const m = /^MANTA_PROGRESS (\d+)\/(\d+) (.+)$/.exec(String(line ?? "").trim());
  if (!m) return null;
  const step = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(step) || !Number.isFinite(total) || total <= 0) return null;
  if (step < 1 || step > total) return null;
  return { step, total, label: m[3].trim() };
}

// Strip SGR colour codes and a leading status glyph from a self-update log
// line. The shell helpers in scripts/self-update.sh colour their output and
// prefix a glyph; both are noise once the text is interpolated into the UI
// banner, where "Update failed: ✗ …" reads as a doubled error.
function cleanLogLine(line) {
  return line
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/^[✗✓!▸]\s*/, "")
    .trim();
}

// Last non-empty line of the self-update log, or a fallback derived from the
// error/exit that triggered the failure report. Never throws.
function lastLogLine(logPath, err) {
  const fallback = err instanceof Error ? err.message : err == null ? "server update failed" : String(err);
  try {
    const lines = readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .map(cleanLogLine)
      .filter((l) => l.length > 0);
    return lines.length > 0 ? lines[lines.length - 1] : fallback;
  } catch {
    return fallback;
  }
}
