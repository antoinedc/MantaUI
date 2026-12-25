// killedCommandNotices.mjs — after OpenCode's process restarted, an idle session that was waiting on a background command is told once that the
// command was killed (docs/reviews/2026-12-22-fix-design-failed-tasks-recover.md, brief 4). OpenCode starts no turn after a restart and may say
// nothing about the command, so whoever waits for its result waits for ever.
//
// Looked at, once per restart: the chats the supervisor has work for and the chats Manta leads, and the tasks that ended in the last 24 h with a
// command still running (or commands that couldn't be checked). A session that is working is left alone. A running task waits for its own commands
// (delegate.holdForCommands) and one cut mid-run is resumed (delegate.settleCutRound): neither is this file's.
//
// "A restart" is a new serve process, not a reconnect. The state file keeps the one last looked at, so a restart of the box sends nothing twice;
// the message id is made from the session and the process, so a pass that is made again is admitted once by OpenCode.
//
// Pure + dependency-injected. Tests: killedCommandNotices.test.mjs.

import { createHash } from "node:crypto";
import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { killedPrompt } from "./work/handedActions.mjs";
import { completionOwnerOf, onMachine } from "./delegate.mjs";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** With no record of an earlier process, only a restart this recent is taken for one (the box's first run of this code). */
const FIRST_LOOK_MS = 10 * MIN;
/** What couldn't be read or sent is tried again for this long after the restart. */
const GIVE_UP_MS = 30 * MIN;

/** An ended task whose commands may have been waiting for a result: never one the user stopped or paused. */
const waitingTask = (j, now) =>
  (j.status === "done" || j.status === "failed") && !!j.childSessionID && !j.supersededBy && j.origin !== "observed" && completionOwnerOf(j) === "manta" && !onMachine(j) &&
  !j.stopRequested && !j.stopTried && !j.pauseRequested && j.completionDelivery !== "deferred" && now - j.finishedAt <= DAY &&
  !!j.commandsAtEnd && !j.commandsAtEnd.stopped && (j.commandsAtEnd.checked === false || j.commandsAtEnd.running?.length > 0);

/** @param {{ path?: string }} [opts] */
export function createNoticesStore({ path = statePath("killed-command-notices.json") } = {}) {
  return {
    load: () => readJsonSync(path, null),
    save: (state) => writeJsonAtomic(path, JSON.stringify(state)),
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<{ id: string, startedAt: number }|null>} deps.opencodeProcess  the running serve process; null: can't be told
 * @param {{ load: () => object|null, save: (state: object) => Promise<any> }} deps.store
 * @param {() => Promise<string[]>} deps.chats  the chats to look at
 * @param {() => Promise<object[]>} deps.jobs  the job store (throws when it can't be read)
 * @param {(sessionId: string, ran: { from: number, before: number }) => Promise<string[]>} deps.readCut  `delegate.readCutCommands`
 * @param {() => Promise<string[]>} deps.listRunning  the sessions with a turn in flight
 * @param {(sessionId: string) => Promise<string|null>} deps.sessionDirectory  null: the session is gone; throws when it can't be read
 * @param {(path: string) => boolean} deps.folderExists
 * @param {(sessionId: string, send: () => Promise<boolean>) => Promise<string|undefined>} deps.chatTurn  `chatSupervisor.tell`
 * @param {(sessionId: string) => boolean} deps.userStopped
 * @param {(prompt: { sessionId: string, text: string, messageID: string, delivery: "steer" }) => Promise<any>} deps.send
 */
export function createKilledCommandNotices({ opencodeProcess, store, chats, jobs, readCut, listRunning, sessionDirectory, folderExists, chatTurn, userStopped, send, now = () => Date.now(), log = (l) => console.log(l), warn = (...a) => console.warn(...a) }) {
  let checking = null;

  /** Tell one session. False: ask again later. */
  async function tellOne(sid, task, serve, ran) {
    const cut = await readCut(sid, ran);
    if (cut.length === 0) return true;
    const deliver = async () => {
      const messageID = `msg_${createHash("sha256").update(`${sid}:${serve.id}`).digest("hex").slice(0, 32)}`;
      try {
        await send({ sessionId: sid, text: killedPrompt(cut), messageID, delivery: "steer" });
      } catch (e) {
        if (e?.status === 409) return false; // opencode already holds it
        throw e;
      }
      log(`[killed-commands] told session=${sid} commands=${cut.length}`);
      return true;
    };
    if (!task) {
      const told = await chatTurn(sid, deliver);
      return told === "sent" || told === "no";
    }
    if (userStopped(sid)) return true;
    const folder = await sessionDirectory(sid);
    if (folder && folderExists(folder)) await deliver(); // a task whose folder is gone is over
    return true;
  }

  async function pass(serve, ran) {
    let complete = true;
    const running = new Set(await listRunning());
    const sessions = new Map(); // session → whether it is an ended task's
    for (const j of (await jobs()) ?? []) if (waitingTask(j, now())) sessions.set(j.childSessionID, true);
    for (const sid of await chats()) if (!sessions.has(sid)) sessions.set(sid, false);
    for (const [sid, task] of sessions) {
      if (running.has(sid)) continue;
      try {
        if (!(await tellOne(sid, task, serve, ran))) complete = false;
      } catch (e) {
        complete = false;
        warn(`[killed-commands] couldn't tell ${sid}; trying again:`, e?.message ?? e);
      }
    }
    return complete;
  }

  async function look() {
    const serve = await opencodeProcess();
    if (!serve) return;
    let state = store.load();
    if (state?.process === serve.id && state.done) return;
    if (state?.process !== serve.id) {
      // (a restart before the last one was finished with keeps the earlier bound)
      const previousStartedAt = (state?.done ? state.startedAt : state?.previousStartedAt) ?? null;
      state = { process: serve.id, startedAt: serve.startedAt, previousStartedAt, done: !state && now() - serve.startedAt > FIRST_LOOK_MS };
      await store.save(state);
      if (state.done) return;
    }
    const complete = await pass(serve, { from: state.previousStartedAt ?? state.startedAt - DAY, before: state.startedAt });
    if (complete || now() - serve.startedAt >= GIVE_UP_MS) await store.save({ ...state, done: true });
  }

  return {
    /** Look, if OpenCode restarted since the last finished look. One at a time; never rejects. */
    check() {
      checking ??= look()
        .catch((e) => warn("[killed-commands] the look failed; trying again:", e?.message ?? e))
        .finally(() => (checking = null));
      return checking;
    },
  };
}
