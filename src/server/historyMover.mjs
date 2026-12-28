// historyMover.mjs — moves idle conversations into the compressed archive (#93 PR 2). Design:
// docs/reviews/2026-12-24-fix-design-history-archive.md; brief docs/reviews/2026-12-24-dev-brief-history-archive.md.
//
// WHAT. A whole tree (a conversation, its subagents, every part of its handoff chain) whose newest activity is more than 14 days old and
// in which nothing is protected (historyProtection.mjs). Nothing is ever deleted for age or size: OpenCode deletes a conversation only
// after its copy is on disk, was read back and compared byte for byte, and everything was checked again.
//
// WHEN UNSURE NOTHING MOVES: a fact that can't be read, too little disk, an upgrade. Interrupted anywhere, a conversation is in the
// history file, the archive or both, and "both" is read once (live wins); the next pass finishes the move or drops the copy.
//
// PACE (tech check 2026-12-24): OpenCode answers nobody while it deletes, so deletes are paced, and large trees wait for a quiet moment.

import { dirname } from "node:path";
import { startPoller } from "./startPoller.mjs";
import { humanBytes } from "./tempFolderGc.mjs";

export const IDLE_MS = 14 * 24 * 3_600_000;
export const PASS_INTERVAL_MS = 5 * 60_000;
export const PAUSE_MS = 2000;
export const MAX_DELETES_PER_PASS = 100;
export const SLOW_DELETE_MS = 1000;
export const LARGE_MESSAGES = 1000;
export const LARGE_PER_NIGHT = 5;
export const WINDOW_START_HOUR = 2; // box local time, [2, 5)
export const WINDOW_END_HOUR = 5;
export const MIN_FREE_BYTES = 2_000_000_000;
/** The read of the whole history file for what may move: 26 s when nothing of it is cached, past a short read's limit. */
export const CANDIDATES_TIMEOUT_MS = 120_000;

/**
 * Which trees may move. `conversations`: `moverCandidates` (dbTasks) rows; `chainOf`: a conversation's handoff chain; `protectedIds`: ids
 * that must stay. A tree's `ids` are its conversations in the history file, parents before children.
 * @returns {{ units: { ids: string[], lastAt: number, large: boolean }[], kept: { undo: number, otherData: number, differs: number } }}
 */
export function selectMovable({ conversations, chainOf = (id) => [id], protectedIds, now, idleMs = IDLE_MS }) {
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const linked = new Map(conversations.map((c) => [c.id, new Set()]));
  const outside = new Map(conversations.map((c) => [c.id, []])); // of the same tree, not in the history file (protection still counts)
  for (const c of conversations) {
    for (const other of [c.parentID, ...chainOf(c.id)]) {
      if (!other || other === c.id) continue;
      if (!byId.has(other)) outside.get(c.id).push(other);
      else {
        linked.get(c.id).add(other);
        linked.get(other).add(c.id);
      }
    }
  }
  const depth = (c, seen = new Set()) => (byId.has(c.parentID) && !seen.has(c.id) ? 1 + depth(byId.get(c.parentID), seen.add(c.id)) : 0);
  const done = new Set();
  const units = [];
  const kept = { undo: 0, otherData: 0, differs: 0 };
  for (const start of conversations) {
    if (done.has(start.id)) continue;
    const tree = new Set([start.id]);
    for (const id of tree) for (const other of linked.get(id)) tree.add(other);
    for (const id of tree) done.add(id);
    const members = [...tree].map((id) => byId.get(id));
    // counted whatever its age: a differing copy is left alone and the daily line says so
    if (members.some((c) => c.differs)) {
      kept.differs++;
      continue;
    }
    const lastAt = Math.max(...members.map((c) => c.lastAt));
    if (now - lastAt <= idleMs) continue;
    if (members.some((c) => protectedIds.has(c.id) || outside.get(c.id).some((id) => protectedIds.has(id)))) continue;
    if (members.some((c) => c.undo)) kept.undo++;
    else if (members.some((c) => c.otherData)) kept.otherData++;
    else units.push({ ids: members.sort((a, b) => depth(a) - depth(b)).map((c) => c.id), lastAt, large: members.some((c) => c.messages > LARGE_MESSAGES) });
  }
  return { units: units.sort((a, b) => a.lastAt - b.lastAt), kept };
}

/**
 * @param {object} deps
 * @param {() => string|null} deps.dbPath
 * @param {(task: string, args: object, opts?: { timeoutMs: number }) => Promise<any>} deps.read     a dbTask
 * @param {(op: string, args: object) => Promise<any>} deps.write      historyArchiveWorker.runArchiveWrite
 * @param {{ refresh: () => Promise<void>, hold: (ids: string[]) => null | { release: () => void, waited: () => boolean }, busy: (id: string) => boolean }} deps.archive
 * @param {() => Promise<Set<string>>} deps.readProtected              throws when a fact can't be read
 * @param {(id: string) => string[]} deps.chainOf
 * @param {{ info: (id: string) => Promise<object>, remove: (id: string) => Promise<void> }} deps.engine  OpenCode; `remove` has no time limit
 * @param {() => Promise<boolean>} deps.running                        a turn is running somewhere
 * @param {() => string|null} deps.blocked                             why nothing may move now (an upgrade), or null
 * @param {(dir: string) => Promise<number>} deps.freeDiskBytes
 */
export function createHistoryMover({ dbPath, read, write, archive, readProtected, chainOf, engine, running, blocked = () => null, freeDiskBytes, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), intervalMs = PASS_INTERVAL_MS, log = (l) => console.log(l) }) {
  const said = new Set();
  let night = { day: "", count: 0 };
  let paused = false;
  let current = null;
  let poller = null;

  const say = (line) => log(`[history-archive] ${line}`);
  /** A line that repeats every pass is written once a day. */
  function sayDaily(line) {
    const key = `${new Date(now()).toDateString()} ${line}`;
    if (said.has(key)) return;
    said.add(key);
    if (said.size > 100) said.delete(said.values().next().value);
    say(line);
  }
  const skipped = (why) => sayDaily(`pass skipped: ${why}`);

  async function decide(ids) {
    // the re-check of one tree keeps the short limit: requests are held while it runs
    const candidates = ids ? read("moverCandidates", { ids }) : read("moverCandidates", {}, { timeoutMs: CANDIDATES_TIMEOUT_MS });
    const [found, protectedIds] = await Promise.all([candidates, readProtected()]);
    const differs = found.conversations.filter((c) => c.differs).map((c) => c.id);
    return { ...selectMovable({ conversations: found.conversations, chainOf, protectedIds, now: now() }), both: found.both, differs };
  }

  async function drop(ids) {
    await write("remove", { livePath: dbPath(), ids });
    await archive.refresh();
  }

  /** A large tree goes when nothing runs, else in the night window, a few a night. Returns false when it must wait. */
  async function mayMoveLarge() {
    if (!(await running())) return true;
    const t = new Date(now());
    const hour = t.getHours();
    if (hour < WINDOW_START_HOUR || hour >= WINDOW_END_HOUR) return false;
    if (night.day !== t.toDateString()) night = { day: t.toDateString(), count: 0 };
    if (night.count >= LARGE_PER_NIGHT) return false;
    night.count++;
    return true;
  }

  /** Move one tree. `{ deletes, stop }`: `stop` ends the pass. */
  async function move(unit) {
    const { ids } = unit;
    const name = `${ids[0]}${ids.length > 1 ? ` (+${ids.length - 1})` : ""}`;
    const startedAt = now();
    let copied = false;
    let deleting = false;
    let deletes = 0;
    let slowest = 0;
    let hold = null;
    try {
      const need = await read("moverSize", { ids });
      const free = await freeDiskBytes(dirname(dbPath()));
      if (free - need < MIN_FREE_BYTES) {
        skipped(`less than ${humanBytes(MIN_FREE_BYTES)} of disk would be left`);
        return { deletes, stop: true };
      }
      const sessions = [];
      for (const id of ids) sessions.push({ id, info: await engine.info(id) });
      const size = await write("copy", { livePath: dbPath(), sessions });
      copied = true;
      // the archive now holds them: what OpenCode announces as deleted below is not a deletion
      await archive.refresh();
      hold = archive.hold(ids);
      // checked again with every request held back: still unprotected, the same tree, and not a byte changed
      const again = hold && (await decide([...new Set(ids.flatMap((id) => [id, ...chainOf(id)]))])).units.find((u) => u.ids.length === ids.length && u.ids.every((id) => ids.includes(id)));
      if (!again || blocked() || (await write("verify", { livePath: dbPath(), ids })).length) {
        await drop(ids);
        return { deletes, stop: false };
      }
      // deepest first: whatever interrupts this, the parent is still there for the next pass
      const order = [...ids].reverse();
      let changed = false;
      for (const [i, id] of order.entries()) {
        // OpenCode can be written to directly, which nothing here holds back: each one is compared again right before its own delete
        if ((await write("verify", { livePath: dbPath(), ids: [id], alone: true })).length) {
          say(`stopped ${name}: ${id} changed while its tree was being moved`);
          await drop(order.slice(i)); // still in the history file, which is what is read
          changed = true;
          break;
        }
        deleting = true;
        const from = now();
        await engine.remove(id);
        deletes++;
        slowest = Math.max(slowest, now() - from);
        if (i < order.length - 1 && !hold.waited() && !paused) await sleep(PAUSE_MS);
      }
      if (!changed) say(`moved ${name}: ${ids.length} conversation(s), ${size.messages} messages, ${humanBytes(size.liveBytes)} → ${humanBytes(size.archivedBytes)}, ${now() - startedAt} ms (slowest delete ${slowest} ms)`);
    } catch (e) {
      say(`couldn't move ${name}: ${e?.message ?? e}`);
      // before any delete the copy is not needed; once one was asked for (even a failed one may have happened) it may be the only one
      if (copied && !deleting) await drop(ids).catch((err) => say(`couldn't drop its copy, the next pass does: ${err?.message ?? err}`));
      // a failed delete ends the pass; anything else concerns this tree only
      return { deletes, stop: deleting };
    } finally {
      hold?.release();
    }
    if (slowest > SLOW_DELETE_MS) say(`pass ended: a delete took ${slowest} ms`);
    return { deletes, stop: slowest > SLOW_DELETE_MS };
  }

  async function pass() {
    const why = blocked();
    if (why) return skipped(why);
    if (!dbPath()) return;
    let found;
    try {
      found = await decide();
    } catch (e) {
      return skipped(`couldn't read what may move: ${e?.message ?? e}`);
    }
    const { units, kept, both } = found;
    if (kept.undo || kept.otherData || kept.differs) sayDaily(`kept where they are: ${kept.undo} with an undo in progress, ${kept.otherData} with other OpenCode data, ${kept.differs} whose archived copy differs`);
    // left by an interrupted move or return: a tree that may move is copied again and finished below; any other copy goes (the live one is
    // read), unless it holds something the live one doesn't
    const selected = new Set(units.flatMap((u) => u.ids));
    const differs = new Set(found.differs);
    const stale = both.filter((id) => !selected.has(id) && !differs.has(id) && !archive.busy(id));
    if (stale.length) await drop(stale);
    let deletes = 0;
    for (const unit of units) {
      if (paused || deletes >= MAX_DELETES_PER_PASS || blocked()) return;
      if (unit.large) {
        let may;
        try {
          may = await mayMoveLarge();
        } catch (e) {
          return skipped(`couldn't read whether anything is running: ${e?.message ?? e}`);
        }
        if (!may) continue;
      }
      const r = await move(unit);
      deletes += r.deletes;
      if (r.stop) return;
      if (r.deletes) await sleep(PAUSE_MS);
    }
  }

  /** One pass, unless one is running or the mover is paused. Never throws. */
  function runNow() {
    if (paused) return Promise.resolve();
    current ??= pass()
      .catch((e) => say(`pass failed: ${e?.message ?? e}`))
      .finally(() => (current = null));
    return current;
  }

  return {
    runNow,
    /** For the history-file rebuild and the upgrade: no new move starts; resolves once the one in progress is done. */
    async pause() {
      paused = true;
      await current;
    },
    resume() {
      paused = false;
    },
    start() {
      poller ??= startPoller(runNow, { intervalMs, label: "history-mover", immediate: false });
    },
    stop() {
      poller?.stop();
      poller = null;
    },
  };
}
