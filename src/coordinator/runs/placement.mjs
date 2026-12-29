// Where a handed-off task runs. Pure: the job record as it is about to be launched and the facts read for it. `why` is logged, never shown.
import { recipeOf } from "./settings.mjs";

const box = (why) => ({ on: "box", why });

export const UNSAFE_SERVER = "the server's safety check failed";

/** What the task is, whoever has room: → why it can only run on the box, or null. Never decided by what its text says. */
function unsuitable(job) {
  if (job.onBox) return "the lead kept it on the box";
  // what these read is often only on the box, and a run elsewhere can't yet send itself back: a false "all clear" is the risk
  if (job.routine && (job.isolation === "none" || !job.agent?.startsWith("agent-"))) return "a read-only routine, or one with no agent";
  if (job.launch?.model?.providerID !== "anthropic") return "not a Claude model";
  if (job.routine && !job.routine.mayLeave) return "a routine that was not cleared to leave the box";
  if (job.architect) return "the Architect";
  return null;
}

/**
 * A server of the user's own: it has no list of projects or agents and no limit of money. `facts`: { reachable, walls (its latest
 * safety check; only `false` keeps a task off), snapshotReady, room, baseExists }.
 */
export function placeOnServer(job, { reachable, walls, snapshotReady, room, baseExists }) {
  const why = unsuitable(job);
  if (why) return box(why);
  if (!reachable) return box("the server can't be reached");
  if (walls === false) return box(UNSAFE_SERVER);
  if (!snapshotReady) return box("the project is not prepared on the server");
  if (!(room > 0)) return box("the server is full");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}

/**
 * Freestyle's. `facts`: { settings (workers.json, or null), projectId, snapshotReady, machines (running now), spentUsd (today), baseExists,
 * blocked (why the account takes no task now, or nothing) }.
 * A fact that could not be read is missing, and a missing fact keeps the task on the box.
 */
export function placeRun(job, { settings, projectId, snapshotReady, machines, spentUsd, baseExists, blocked }) {
  if (settings?.enabled !== true) return box("workers are off");
  if (!recipeOf(settings, projectId)) return box("the project is not listed");
  const agent = job.agent?.startsWith("agent-") ? job.agent.slice("agent-".length) : null;
  if (settings.agents !== "all" && !(agent && settings.agents?.includes(agent))) return box("the agent is not listed"); // ("all": generic jobs too)
  const why = unsuitable(job);
  if (why) return box(why);
  if (blocked) return box(`the account takes no task now (${blocked})`);
  if (!snapshotReady) return box("no snapshot of the project is ready");
  if (!(machines < settings.maxMachines)) return box("the machine limit");
  if (!(spentUsd < settings.dailyUsd)) return box("the daily limit");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}
