// Unload opencode's idle folders (docs/reviews/2026-12-22-tech-review-opencode-performance.md §5, brief 1).
//
// opencode 2.0.30 keeps every folder ("location") it touched loaded for 60 minutes, and every event visits every loaded folder, so finished
// work slows running work. `DELETE /api/debug/location` unloads one now. That kills what only lives in the folder, proven on the pinned binary
// (scripts/opencode-v2/location-unload.e2e.mjs): a background command of an idle session dies and its result never arrives, an open opencode
// terminal dies, a pending question or approval is cancelled. So the rule is: a folder is unloaded only when EVERY one of these holds, and a
// read that fails means "keep":
//   - no session in it has a turn in flight (read again right before each unload);
//   - no command and no terminal is running in it, and no question or approval is pending in it;
//   - no event from it (opencode's own model-list announcements apart) and no request of ours naming it for 10 minutes;
//   - it is not the server's default folder.
// A folder that comes back within 10 minutes of our unload is left to opencode's own timer for an hour: we don't fight whoever reads it.
//
// What a session's unload-proof needs no rule for (same e2e): a queued inbox message and a scheduled wake-up live in opencode's database and
// in Manta's scheduler, and a background subagent's result reaches its parent with the parent's folder unloaded.

export const IDLE_MS = 10 * 60_000;
export const PASS_MS = 60_000;
export const RELOAD_WINDOW_MS = 10 * 60_000;
export const HOLD_MS = 60 * 60_000;
export const MAX_PER_PASS = 10;
/** The unloader's poller label (ocSource.mjs): its own reads name folders and must not count as use. */
export const UNLOAD_SOURCE = "location-unload";

// The status codes that mean "this route is not there, or not for us": retrying would fail the same way.
const REFUSED = new Set([400, 401, 403, 404, 405, 501]);

// Events that say nothing about the folder. opencode refreshes its model list every 5 minutes and, when it changed, announces it in EVERY
// loaded folder: counted as use, no folder is ever quiet for 10 minutes and nothing is ever unloaded (seen on manta-server with 2.0.30).
// `location.shutdown` is our own unload, or opencode's timer.
const NOT_USE = new Set(["provider.updated", "model.updated", "location.shutdown"]);

const keyOf = (ref) => `${ref.directory}\0${ref.workspaceID ?? ""}`;
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/**
 * The folder one of our requests to opencode names, or null. A folder is named by the location/directory of the query or body. A session route
 * names its session's folder only when it uses the folder: anything that writes, and the session's form and permission reads, which load the
 * folder (verified on 2.0.30). The session record, its messages and its inbox are read from the database and load nothing.
 * @param {{ url: string, method?: string, body?: unknown }} request
 * @param {(sessionId: string) => string | null} [sessionDirectory]
 * @returns {string | null}
 */
export function folderNamedBy({ url, method = "GET", body }, sessionDirectory = () => null) {
  const u = new URL(url, "http://opencode.invalid");
  const fromQuery = u.searchParams.get("location[directory]") ?? u.searchParams.get("directory");
  if (fromQuery) return fromQuery;
  const write = method !== "GET" && method !== "HEAD";
  if (write && typeof body === "string" && /"(location|directory)"/.test(body)) {
    try {
      const b = JSON.parse(body);
      const dir = b?.location?.directory ?? b?.directory;
      if (typeof dir === "string" && dir) return dir;
    } catch {
      /* not JSON: the path still says which session */
    }
  }
  const m = /^\/api\/(?:experimental\/)?session\/([^/]+)\/([^/]+)/.exec(u.pathname);
  if (m && (write || m[2] === "form" || m[2] === "permission")) return sessionDirectory(decodeURIComponent(m[1]));
  return null;
}

/**
 * @param {object} deps
 * @param {() => Promise<{directory: string, workspaceID?: string}[]>} deps.listLocations  opencode's loaded folders
 * @param {(ref: object) => Promise<void>} deps.unload  unload one folder, by opencode's own reference
 * @param {() => Promise<string>} deps.defaultDirectory  the server's default folder
 * @param {() => Promise<string[]>} deps.listActiveSessionIds  sessions with a turn in flight
 * @param {(sessionId: string) => Promise<string|null>} deps.sessionFolder  the folder a session is in NOW; null when the session is gone; throws when it can't be read
 * @param {(ref: object) => Promise<boolean>} deps.hasRunning  a command or a terminal runs in the folder
 * @param {(ref: object) => Promise<boolean>} deps.hasPendingAsk  a question or approval waits in the folder
 * @param {(sessionId: string) => string|null} [deps.sessionDirectory]  cached, never fetches
 * @param {{ set: (name: string, value: number) => void, add: (name: string, n: number) => void }} [deps.counts]  the `[latency] gauge` line
 */
export function createLocationUnloader({
  listLocations,
  unload,
  defaultDirectory,
  listActiveSessionIds,
  sessionFolder,
  hasRunning,
  hasPendingAsk,
  sessionDirectory = () => null,
  counts = { set() {}, add() {} },
  now = () => Date.now(),
  idleMs = IDLE_MS,
  reloadWindowMs = RELOAD_WINDOW_MS,
  passMs = PASS_MS,
  holdMs = HOLD_MS,
  maxPerPass = MAX_PER_PASS,
  log = (line) => console.log(line),
}) {
  const usedAt = new Map(); // directory → last event, request or found-in-use
  const seenAt = new Map(); // folder key → first pass that saw it loaded (a server restart knows nothing about earlier use)
  const unloadedAt = new Map(); // folder key → when we unloaded it
  const heldUntil = new Map(); // folder key → left to opencode's own timer until
  let stopped = false;
  let failing = false;

  const used = (directory) => {
    if (typeof directory === "string" && directory) usedAt.set(directory, now());
  };
  const lastUse = (ref) => Math.max(seenAt.get(keyOf(ref)) ?? now(), usedAt.get(ref.directory) ?? 0);
  const idle = (ref) => now() - lastUse(ref) >= idleMs;

  /** A read or unload failed. A refusal of the unload routes themselves ends the poller; anything else keeps every folder until the next pass. */
  function failed(e, { route = false } = {}) {
    if (route && REFUSED.has(e?.status)) {
      stopped = true;
      log(`[location-unload] opencode refused the unload route (${messageOf(e).slice(0, 200)}): no folder is unloaded until manta-server restarts`);
      return;
    }
    if (!failing) log(`[location-unload] couldn't check the loaded folders, unloading nothing: ${messageOf(e).slice(0, 200)}`);
    failing = true;
  }

  /** The folders sessions with a turn in flight are in. `known` keeps one pass from reading a session twice. */
  async function busyFolders(known) {
    const busy = new Set();
    for (const sid of await listActiveSessionIds()) {
      if (!known.has(sid)) known.set(sid, await sessionFolder(sid));
      const dir = known.get(sid);
      if (dir) busy.add(dir);
    }
    return busy;
  }

  async function pass() {
    if (stopped) return;
    let loaded;
    try {
      loaded = await listLocations();
    } catch (e) {
      return failed(e, { route: true });
    }
    const t = now();
    const keys = new Set(loaded.map(keyOf));
    for (const [k, until] of heldUntil) if (t >= until) heldUntil.delete(k);
    for (const k of seenAt.keys()) if (!keys.has(k)) seenAt.delete(k);
    for (const [dir, at] of usedAt) if (t - at >= idleMs && !loaded.some((r) => r.directory === dir)) usedAt.delete(dir);
    let reloaded = 0;
    for (const ref of loaded) {
      const k = keyOf(ref);
      if (!seenAt.has(k)) seenAt.set(k, t);
      // one pass of slack: a reload is only seen at the pass after it
      if (unloadedAt.has(k) && t - unloadedAt.get(k) <= reloadWindowMs + passMs) {
        unloadedAt.delete(k);
        heldUntil.set(k, t + holdMs);
        reloaded++;
        log(`[location-unload] ${ref.directory} was loaded again soon after its unload: left to opencode's own timer for ${Math.round(holdMs / 60_000)} minutes`);
      }
    }
    for (const [k, at] of unloadedAt) if (t - at > reloadWindowMs + passMs) unloadedAt.delete(k);
    counts.set("loaded", loaded.length);
    counts.add("reloaded", reloaded);
    counts.add("unloaded", 0);

    const candidates = loaded.filter((ref) => !heldUntil.has(keyOf(ref)) && idle(ref)).sort((a, b) => lastUse(a) - lastUse(b));
    if (candidates.length === 0) return;

    // Every check before the first unload: one failed read and this pass unloads nothing.
    const known = new Map();
    const free = [];
    try {
      const home = await defaultDirectory();
      const busy = await busyFolders(known);
      for (const ref of candidates) {
        if (free.length >= maxPerPass) break;
        if (ref.directory === home) continue;
        // found in use: looked at again after another idle period, not every pass
        if (busy.has(ref.directory) || (await hasRunning(ref)) || (await hasPendingAsk(ref))) used(ref.directory);
        else free.push(ref);
      }
    } catch (e) {
      return failed(e);
    }

    let unloaded = 0;
    for (const ref of free) {
      // Again, right before the unload: a turn that started, or a command it left running, since the checks above.
      try {
        const busy = await busyFolders(known);
        if (busy.has(ref.directory) || (await hasRunning(ref))) {
          used(ref.directory);
          continue;
        }
      } catch (e) {
        failed(e);
        break;
      }
      if (!idle(ref)) continue; // an event or a request arrived meanwhile
      try {
        await unload(ref);
      } catch (e) {
        failed(e, { route: true });
        break;
      }
      unloadedAt.set(keyOf(ref), now());
      seenAt.delete(keyOf(ref));
      unloaded++;
    }
    counts.add("unloaded", unloaded);
    failing = false;
  }

  return {
    pass,
    /** A raw event of opencode's stream. */
    noteEvent(raw) {
      if (NOT_USE.has(raw?.type)) return;
      const directory = raw?.location?.directory ?? raw?.data?.location?.directory;
      if (directory) return used(directory);
      // some session events (execution start and end) carry no location
      const sid = raw?.data?.sessionID ?? raw?.data?.form?.sessionID;
      if (sid) used(sessionDirectory(sid));
    },
    /** A request of ours about to go to opencode. */
    noteRequest(request) {
      used(folderNamedBy(request, sessionDirectory));
    },
    stopped: () => stopped,
  };
}
