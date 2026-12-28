// What a conversation is still doing between its turns, and whether it has completed a turn since some moment. Asked by the side-chat list
// (asks/read.mjs) and by failure recovery (work/recovery/boxFacts.mjs). Nothing here reads OpenCode on every call: the running commands of a
// folder are one short shared read, made again after a command starts or ends; a conversation's last turn is read again after one of its turns.
// Every answer is true, false, or null when it couldn't be read.

const SHELLS_KEPT_MS = 30_000;
const TURN_KEPT_MS = 5 * 60_000; // (a turn end missed by the event stream is seen after this)
const FOLDER_KEPT_MS = 5 * 60_000;

/**
 * @param {object} deps
 * @param {(a: {directory: string}) => Promise<{status: string|null, sessionID: string|null}[]>} deps.listRunningShells  throws on a failed read
 * @param {(sessionID: string) => Promise<{state: string, session?: {directory?: string}}>} deps.readSession
 * @param {(sessionID: string) => Promise<{succeededAt: number|null}|null>} deps.readLastTurnEnd  throws on a failed read
 * @param {(sessionID: string) => string[]} deps.chainOf  every part of the conversation's handoff chain
 * @param {(sessionIDs: string[], active?: string[]) => boolean} deps.subagentRunning
 */
export function createConversationWork({ listRunningShells, readSession, readLastTurnEnd, chainOf, subagentRunning, now = Date.now }) {
  const folders = new Map(); // session -> {value, at}
  const shells = new Map(); // folder -> {value: Promise, at}
  const turns = new Map(); // session -> {value, at}
  const commands = new Map(); // shell id -> session, as announced
  const inTurn = new Set(); // sessions running a turn, as announced
  const changedInTurn = new Map(); // session -> folder whose commands changed during its turn (null: not named)
  const forget = (directory) => (directory ? shells.delete(directory) : shells.clear());

  const kept = (map, key, ms) => {
    const hit = map.get(key);
    return hit && now() - hit.at < ms ? hit : null;
  };

  async function folderOf(sessionID) {
    const hit = kept(folders, sessionID, FOLDER_KEPT_MS);
    if (hit) return hit.value;
    const read = await readSession(sessionID);
    if (read.state === "missing") return null;
    const value = read.session?.directory;
    if (read.state !== "found" || !value) throw new Error("the conversation couldn't be read");
    folders.set(sessionID, { value, at: now() });
    return value;
  }

  function shellsIn(directory) {
    const hit = kept(shells, directory, SHELLS_KEPT_MS);
    if (hit) return hit.value;
    const entry = { value: listRunningShells({ directory }), at: now() };
    shells.set(directory, entry);
    entry.value.catch(() => shells.get(directory) === entry && shells.delete(directory));
    return entry.value;
  }

  return {
    /** Is a command it started, or a subagent of its, still running? `active`: the sessions running a turn, when the caller has read them. */
    async background(sessionID, active) {
      try {
        const ids = [...new Set([sessionID, ...chainOf(sessionID)])];
        if (subagentRunning(ids, active)) return true;
        const directory = await folderOf(sessionID);
        if (!directory) return false;
        return (await shellsIn(directory)).some((s) => s.status === "running" && ids.includes(s.sessionID));
      } catch (e) {
        console.warn(`[conversation-work] couldn't tell whether ${sessionID} still has work running:`, e?.message ?? e);
        return null;
      }
    },

    /** Has a turn of this conversation ended well after `at`? */
    async completedSince(sessionID, at) {
      try {
        const hit = turns.get(sessionID);
        if (hit && (hit.value > at || now() - hit.at < TURN_KEPT_MS)) return hit.value > at;
        const value = (await readLastTurnEnd(sessionID))?.succeededAt ?? 0;
        turns.set(sessionID, { value, at: now() });
        return value > at;
      } catch (e) {
        console.warn(`[conversation-work] couldn't read the last turn of ${sessionID}:`, e?.message ?? e);
        return null;
      }
    },

    /**
     * Reads the box's bus. Answers the conversation whose command just started or ended between its turns, else null. During a turn its
     * commands change nothing anyone reads (it is running): the folder is read afresh once the turn ends.
     */
    observe(evt) {
      if (evt?.kind !== "opencode") return null;
      const { type, data, location } = evt.payload ?? {};
      if (String(type).startsWith("session.execution.")) {
        const sid = data?.sessionID;
        turns.delete(sid);
        if (type === "session.execution.started") inTurn.add(sid);
        else {
          inTurn.delete(sid);
          if (changedInTurn.has(sid)) forget(changedInTurn.get(sid));
          changedInTurn.delete(sid);
        }
        return null;
      }
      if (!String(type).startsWith("shell.")) return null;
      let sessionID;
      if (type === "shell.created") {
        sessionID = data?.info?.metadata?.sessionID ?? null;
        if (sessionID) commands.set(data.info.id, sessionID);
      } else {
        sessionID = commands.get(data?.id) ?? null;
        commands.delete(data?.id);
      }
      if (inTurn.has(sessionID)) {
        changedInTurn.set(sessionID, location?.directory ?? null);
        return null;
      }
      forget(location?.directory);
      return sessionID;
    },

    /** The event stream (re)connected: what was read before may be out of date. */
    reset() {
      shells.clear();
      turns.clear();
      commands.clear();
      inTurn.clear();
      changedInTurn.clear();
    },
  };
}
