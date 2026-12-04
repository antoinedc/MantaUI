import { copyFile, link, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { createJsonStore, patchStore } from "./storeKit.mjs";

// Ownership tombstones: the ids of every session the box created for its own background work
// (knowledge runs, trials, health probes…), so no list, index or scan mistakes them for human
// activity. Never swept: deleting a session is not permission to reinterpret a late event as
// human activity. Corrupt/unreadable = fail closed.
export const INTERNAL_SESSIONS_PATH = statePath("internal-sessions.json");
export const internalSessionsStore = createJsonStore("internal-sessions", INTERNAL_SESSIONS_PATH, { strict: true });

// The store used to live in the former CTO folder. One-time, idempotent copy: when the new file does
// not exist yet and the old one does, the old bytes are copied over untouched (a corrupt file stays
// corrupt, so the store keeps failing closed). Never overwrites an existing new file, never removes
// the old one. Returns "copied" | "exists" | "absent".
export const LEGACY_INTERNAL_SESSIONS_PATH = statePath("cto", "internal-sessions.json");
export async function migrateLegacyInternalSessions({ from = LEGACY_INTERNAL_SESSIONS_PATH, to = INTERNAL_SESSIONS_PATH } = {}) {
  const tmp = `${to}.migrate-${process.pid}.tmp`;
  try {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, tmp);
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    throw error;
  }
  try {
    // link() refuses to replace an existing file: the check and the publish are one atomic step.
    await link(tmp, to);
    return "copied";
  } catch (error) {
    if (error?.code === "EEXIST") return "exists";
    throw error;
  } finally {
    await rm(tmp, { force: true });
  }
}

// What a tombstoned session resolves to. The values are what the CTO ingest still keys on until it is removed.
const INTERNAL_OWNER = () => ({ owner: "cto", role: "cto_internal" });

const generations = new WeakMap();
export function createInternalSessions({ store = internalSessionsStore, now = Date.now, barrierMs = 250,
  readAttempts = 3 } = {}) {
  const creating = new Set();
  const internal = new Set();
  const owners = new Map();
  let snapshot, loading, projectsFlight;

  // ---- durable registration: group commit -------------------------------------------------------------------------
  // Every registration used to read and rewrite the WHOLE id list (287 KB at 7.5k ids). Registrations that arrive while
  // a write is running now share the next one: it takes the pending ids when it STARTS, so each caller's promise
  // resolves only after a write that contains its id (the read barrier below still waits on exactly that promise).
  let pendingAdds = new Set();
  let queuedWrite = null;
  let writeTail = Promise.resolve();
  function commitId(sid) {
    pendingAdds.add(sid);
    if (!queuedWrite) {
      const run = writeTail.then(async () => {
        queuedWrite = null;
        const batch = pendingAdds;
        pendingAdds = new Set();
        await patchStore(store, (fresh) => ({ ids: [...new Set([...ids(fresh), ...batch])] }));
      });
      queuedWrite = run;
      writeTail = run.catch(() => {});
    }
    return queuedWrite;
  }

  async function bounded(promise) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("provenance-timeout")), barrierMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  function ids(payload) {
    if (payload?.ids === undefined && payload?.v === 1) return [];
    if (!Array.isArray(payload?.ids) || payload.ids.some((id) => typeof id !== "string" || !id)) {
      throw new Error("invalid-internal-provenance");
    }
    return payload.ids;
  }

  function beginInternalSession() {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    creating.add(pending);
    let finishing;
    return (sid) => finishing ??= (async () => {
      try {
        if (typeof sid === "string" && sid) {
          internal.add(sid);
          snapshot?.ids.add(sid);
          await commitId(sid);
        }
      } finally {
        generations.set(store, (generations.get(store) ?? 0) + 1);
        snapshot = null;
        creating.delete(pending);
        release();
      }
    })();
  }

  // One read attempt: barrier on in-flight registrations (a read that precedes
  // a still-queued registration could fail OPEN — classify a cto-internal
  // session as a pipeline session — so the wait is load-bearing), then the
  // shared load flight, then the writer/read generation check.
  async function readInternalSessionIdsOnce() {
    await bounded(Promise.all([...creating]));
    if (!loading) {
      loading = (async () => {
        const generation = generations.get(store) ?? 0;
        const stamp = await store.stamp?.();
        if (!snapshot || snapshot.stamp !== stamp || snapshot.generation !== generation || snapshot.until <= now()) {
          snapshot = { ids: new Set([...ids(await store.load()), ...internal]), stamp, generation, until: now() + 5000 };
        }
        return snapshot.ids;
      })().finally(() => { loading = null; });
    }
    const loaded = await bounded(loading);
    if (snapshot?.generation !== (generations.get(store) ?? 0)) throw new Error("provenance-updating");
    return loaded;
  }

  // BET-1541: the 250ms barrier is a per-attempt bound, not a total one. Under
  // patchStore write-lock contention (concurrent ephemeral-session
  // registrations) the creating set drains slower than one barrier, which sent
  // 749 provenance-timeout rows to the ledger — every read of the scan, search
  // and backfill died on a transient stall. A read is now retried: each
  // attempt gets a fresh barrierMs window, `provenance-updating` (a pure
  // writer/read generation race) retries immediately. The fail-closed budget
  // is readAttempts × barrierMs (default 3 × 250ms = 750ms): a genuinely stuck
  // store still fails every consumer closed within that budget (transient blips
  // that recover on retry never surface). Non-transient failures (corrupt
  // payload, store.load rejections) break immediately.
  async function internalSessionIds() {
    const attempts = Math.max(1, readAttempts);
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await readInternalSessionIdsOnce();
      } catch (error) {
        lastError = error;
        snapshot = null;
        const transient = error?.message === "provenance-updating" || error?.message === "provenance-timeout";
        if (!transient || attempt === attempts) break;
      }
    }
    throw lastError;
  }

  async function isInternalSession(sid) {
    if (internal.has(sid)) return true;
    return (await internalSessionIds()).has(sid);
  }

  async function resolvePipelineSession(sessionID, listProjects) {
    if (!sessionID) return { owner: "unknown" };
    if (await isInternalSession(sessionID)) return INTERNAL_OWNER();
    const cached = owners.get(sessionID);
    if (cached && cached.until > now()) return cached.info;
    if (!projectsFlight) projectsFlight = Promise.resolve().then(listProjects).finally(() => { projectsFlight = null; });
    const projects = await bounded(projectsFlight);
    if (await isInternalSession(sessionID)) return INTERNAL_OWNER();
    let info = { owner: "unknown" };
    for (const p of projects ?? []) {
      const w = (p.windows ?? []).find((w) => w.opencodeSessionId === sessionID);
      if (w) {
        // A viewer window ("view") is the user's own: the CTO pipeline classifies it as user.
        info = { owner: !w.owner || w.owner === "view" ? "user" : w.owner, project: p.tmuxSession, cwd: w.paneCurrentPath ?? p.defaultCwd };
        break;
      }
    }
    owners.set(sessionID, { info, until: now() + (info.owner === "unknown" ? 1000 : 5000) });
    if (owners.size > 4096) owners.delete(owners.keys().next().value);
    return info;
  }

  // ---- bounding the id list ---------------------------------------------------------------------------------------
  // The ids are tombstones: "deleting a session is not permission to reinterpret a late event as human activity". A
  // tombstone only has a job while its session can still produce something a reader would classify, so an id is dropped
  // ONLY when opencode confirms the session is gone ("missing", never "unknown" or a failed read) on two checks at least
  // `graceMs` apart — the first starts the clock (`gone[id]`, persisted beside the ids so a restart keeps it), and
  // a session found again resets it. A session that still exists is never forgotten. Every reader was checked: they all
  // ask about sessions that exist in opencode's store (V2 deletes a session's messages with it, so a scan can no longer
  // meet one of its rows), and an event for a deleted session can only arrive moments after the deletion.
  const deletedHints = new Set(); // ids seen deleted by the event stream: checked first
  let cursor = 0;
  function noteDeleted(sid) {
    if (typeof sid !== "string" || !sid) return;
    deletedHints.add(sid);
    if (deletedHints.size > 1000) deletedHints.delete(deletedHints.values().next().value);
  }

  /**
   * One bounded pass: ask `exists(sid)` ("found" | "missing" | "unknown") about up to `batch` ids (those just seen deleted
   * first, then the rest in rotation) and apply the answers under the store lock, so a registration made meanwhile is
   * never lost. Returns how many ids were checked and dropped.
   * @param {{ exists: (sid: string) => Promise<"found"|"missing"|"unknown">, graceMs?: number, batch?: number }} a
   */
  async function pruneOnce({ exists, graceMs = 6 * 3_600_000, batch = 100 } = /** @type {any} */ ({})) {
    const current = ids(await store.load());
    if (current.length === 0) return { checked: 0, removed: 0 };
    const inStore = new Set(current);
    const pick = [];
    for (const sid of deletedHints) {
      if (pick.length >= batch) break;
      if (inStore.has(sid)) pick.push(sid);
    }
    deletedHints.clear();
    const chosen = new Set(pick);
    if (cursor >= current.length) cursor = 0;
    for (let n = 0; n < current.length && chosen.size < batch; n++) {
      const sid = current[(cursor + n) % current.length];
      chosen.add(sid);
    }
    cursor = (cursor + Math.max(0, chosen.size - pick.length)) % current.length;
    const answers = new Map();
    const queue = [...chosen];
    await Promise.all(Array.from({ length: Math.min(5, queue.length) }, async () => {
      for (let sid = queue.shift(); sid !== undefined; sid = queue.shift()) {
        let answer = "unknown";
        try { answer = await exists(sid); } catch { /* a failed read keeps the id */ }
        answers.set(sid, answer === "found" || answer === "missing" ? answer : "unknown");
      }
    }));
    const t = now();
    const dropped = new Set();
    await patchStore(store, (fresh) => {
      const before = fresh.gone && typeof fresh.gone === "object" ? fresh.gone : {};
      const gone = { ...before };
      for (const [sid, answer] of answers) {
        if (answer === "found") delete gone[sid];
        else if (answer === "missing") {
          if (gone[sid] === undefined) gone[sid] = t;
          else if (t - gone[sid] >= graceMs) dropped.add(sid);
        }
      }
      const kept = ids(fresh).filter((sid) => !dropped.has(sid));
      const keptSet = new Set(kept); // a Set: with thousands of ids and as many bookkeeping entries, includes() made this pass quadratic
      for (const sid of dropped) delete gone[sid];
      for (const sid of Object.keys(gone)) if (!keptSet.has(sid)) delete gone[sid];
      if (dropped.size === 0 && JSON.stringify(gone) === JSON.stringify(before)) return {};
      return { ids: kept, gone: Object.keys(gone).length > 0 ? gone : undefined };
    });
    if (dropped.size > 0) {
      for (const sid of dropped) internal.delete(sid);
      generations.set(store, (generations.get(store) ?? 0) + 1);
      snapshot = null;
    }
    return { checked: answers.size, removed: dropped.size };
  }

  return { beginInternalSession, isInternalSession, resolvePipelineSession, internalSessionIds, noteDeleted, pruneOnce };
}

export const { beginInternalSession, isInternalSession, resolvePipelineSession, internalSessionIds, noteDeleted: noteInternalSessionDeleted, pruneOnce: pruneInternalSessions } = createInternalSessions();
