// historyProtection.mjs — the conversations the mover (historyMover.mjs) must leave in the history file (spec FR-002 plus active
// schedules, webhook targets and each project's chat). Each fact is one source; one that can't be read THROWS, and then nothing moves.

import { readFile } from "node:fs/promises";
import { statePath } from "../shared/paths.mjs";

const FINISHED_JOB = new Set(["done", "failed", "stopped"]);
const LIVE_RUN = new Set(["running", "needs_input"]);

/** `doc[key]` of a JSON store. A missing file holds nothing; anything else unreadable throws (the stores' own loaders answer "empty"). */
async function listOf(path, key) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const list = JSON.parse(text)?.[key];
  if (!Array.isArray(list)) throw new Error(`no ${key} list in ${path}`);
  return list;
}

/**
 * @param {object} deps
 * @param {() => Promise<string[]>} deps.windows            chats open in the sidebar (throws when tmux can't be listed)
 * @param {() => Promise<string[]>} deps.runningSessions    conversations with a turn running
 * @param {() => Promise<string[]>} deps.queuedSessions     conversations a prompt is waiting to reach
 * @param {() => Promise<string[]>} deps.waitingSessions    conversations with a question for the user, or an answer still owed
 * @param {() => Promise<object[]|null>} deps.jobs          the task records; null: unreadable
 * @param {() => Promise<string[]>} deps.projectChats       each project's current chat
 * @param {() => Promise<Iterable<string>>} deps.internalSessions  Manta's own (they keep their own handling)
 */
export function protectionSources({ windows, runningSessions, queuedSessions, waitingSessions, jobs, projectChats, internalSessions, routinesPath = statePath("routines.json"), schedulePath = statePath("schedule.json"), webhooksPath = statePath("webhooks.json") }) {
  return {
    windows,
    running: runningSessions,
    queued: queuedSessions,
    waiting: waitingSessions,
    tasks: async () => {
      const records = await jobs();
      if (!records) throw new Error("the task records can't be read");
      return records.filter((j) => !FINISHED_JOB.has(j.status)).flatMap((j) => [j.childSessionID, j.parentSessionID]);
    },
    routines: async () => (await listOf(routinesPath, "runs")).filter((r) => LIVE_RUN.has(r.status)).map((r) => r.sessionID),
    schedules: async () => (await listOf(schedulePath, "jobs")).map((j) => j.sessionID),
    webhooks: async () => (await listOf(webhooksPath, "hooks")).map((h) => h.sessionID),
    projectChats,
    internal: async () => [...(await internalSessions())],
  };
}

/** Every protected id. Rejects, naming the fact, when one can't be read. */
export async function readProtected(sources) {
  const lists = await Promise.all(
    Object.entries(sources).map(async ([name, source]) => {
      try {
        return await source();
      } catch (e) {
        throw new Error(`${name}: ${e?.message ?? e}`);
      }
    }),
  );
  return new Set(lists.flat().filter(Boolean));
}
