// Where a handed-off task runs. Pure: the job record as it is about to be launched and the facts read for it. `why` is logged, never shown.
const box = (why) => ({ on: "box", why });

/**
 * `facts`: { settings (workers.json, or null), projectId, snapshotReady, machines (running now), spentUsd (today), baseExists }.
 * A fact that could not be read is missing, and a missing fact keeps the task on the box.
 */
export function placeRun(job, { settings, projectId, snapshotReady, machines, spentUsd, baseExists }) {
  if (settings?.enabled !== true) return box("workers are off");
  if (!projectId || !Object.hasOwn(settings.projects ?? {}, projectId)) return box("the project is not listed");
  const agent = job.agent?.startsWith("agent-") ? job.agent.slice("agent-".length) : null;
  if (!agent || !settings.agents?.includes(agent)) return box("the agent is not listed");
  if (job.isolation !== "worktree") return box("the task has no worktree of its own");
  if (job.launch?.model?.providerID !== "anthropic") return box("not a Claude model");
  if (job.routine) return box("a routine");
  if (job.tracker) return box("a tracker handler");
  if (job.architect) return box("the Architect");
  if (job.continues && job.place?.on !== "machine") return box("a round of a task that ran on the box");
  if (!snapshotReady) return box("no snapshot of the project is ready");
  if (!(machines < settings.maxMachines)) return box("the machine limit");
  if (!(spentUsd < settings.dailyUsd)) return box("the daily limit");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}
