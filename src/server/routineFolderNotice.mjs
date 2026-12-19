// Routines that point at a folder no project owns (spec 2026-12-17-unattended-work-reliability §4.R): before routine creation refused such a folder, a
// routine made from Manta's own conversation got Manta's home folder, and every run of it failed at the launch ("Box has no folder on this box").
// Those routines are listed ONCE, in the user's own Manta conversation, with their names, so Manta can move them. Nothing is moved or rewritten here,
// and the routines file is only read. What was already listed is remembered in a file of its own (never in the routines file), so a restart doesn't
// list the same routines again; a routine that turns up later is listed once, the same way.

import { randomBytes } from "node:crypto";

/** The sentence that goes into Manta's conversation. Names and folders are data the routines carry. */
export function folderNoticeText(rows) {
  const one = rows.length === 1;
  const lines = rows.map((r) => `- ${r.name} (id ${r.id}) runs in ${r.directory}`);
  return [
    `${one ? "One routine runs" : `${rows.length} routines run`} in a folder that belongs to no project, so ${one ? "its" : "every"} run fails at the start with "Box has no folder on this box":`,
    ...lines,
    `Move ${one ? "it" : "each"} to a project's folder (routine_update with a directory, for example /home/dev/projects/envie) or delete ${one ? "it" : "them"}. Nothing was changed.`,
  ].join("\n");
}

/**
 * @param {object} d
 * @param {() => Promise<Array<{id: string, name: string, directory: string}>>} d.find  the routines without a project folder (the routines engine's read)
 * @param {() => Promise<{listed?: string[]}|null>} d.load  what was listed before (null: nothing yet)
 * @param {(state: {listed: string[]}) => Promise<void>} d.save
 * @param {(a: {text: string, messageId: string}) => Promise<{posted: boolean}>} d.post  into the user's Manta conversation; `posted:false` = there is none yet
 * @param {() => number} [d.now]
 * @param {(...a: any[]) => void} [d.log]
 */
export function createFolderNotice({ find, load, save, post, log = (...a) => console.warn(...a) }) {
  /**
   * One pass. `{ done: true }` when there is nothing more to list (nothing found, everything listed already, or just listed); `{ done: false }` when
   * it could not be finished (no conversation yet, a lookup or a post failed: said in the log), so the caller asks again later.
   */
  async function run() {
    let rows;
    let state;
    try {
      rows = await find();
      state = (await load()) ?? {};
    } catch (e) {
      log(`[routines] couldn't check the routine folders: ${e?.message ?? e}`);
      return { done: false, listed: 0 };
    }
    const before = Array.isArray(state.listed) ? state.listed : [];
    const fresh = rows.filter((r) => !before.includes(r.id));
    if (fresh.length === 0) return { done: true, listed: 0 };
    try {
      const sent = await post({ text: folderNoticeText(fresh), messageId: `msg_${randomBytes(16).toString("hex")}` });
      if (!sent?.posted) return { done: false, listed: 0 };
    } catch (e) {
      log(`[routines] couldn't list the routines without a project folder to Manta: ${e?.message ?? e}`);
      return { done: false, listed: 0 };
    }
    log(`[supervise] routine-folders-listed count=${fresh.length}`);
    try {
      await save({ listed: [...new Set([...before, ...fresh.map((r) => r.id)])] });
    } catch (e) {
      // the message is out; a failed note means the same routines may be listed once more after a restart
      log(`[routines] listed the routines without a project folder but couldn't remember it: ${e?.message ?? e}`);
    }
    return { done: true, listed: fresh.length };
  }
  return { run };
}

/** Ask again every `everyMs` until one pass finishes (the Manta conversation or the project registry may not exist yet at boot). Returns `stop`. */
export function startFolderNotice(notice, { firstMs = 20_000, everyMs = 10 * 60_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  let stopped = false;
  const tick = async () => {
    timer = null;
    let r = { done: false };
    try {
      r = await notice.run();
    } catch (e) {
      console.warn("[routines] the routine folder check failed:", e?.message ?? e);
    }
    if (!r.done && !stopped) {
      timer = setTimer(tick, everyMs);
      timer.unref?.();
    }
  };
  timer = setTimer(tick, firstMs);
  timer.unref?.();
  return { stop: () => ((stopped = true), timer && clearTimer(timer)) };
}
