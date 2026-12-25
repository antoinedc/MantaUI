// Where a handed-off task runs. Pure: the job record as it is about to be launched and the facts read for it. `why` is logged, never shown.
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { PACK_ROOTS } from "../workers/packs.mjs";
import { recipeOf } from "./settings.mjs";

const box = (why) => ({ on: "box", why });

/** `~/…`, `$HOME/…` or `/…` where a path can begin (also in bold or a quote): not inside a URL or a relative path. */
const PATH = /(?<=(?:^|[\s"'`(\[{<>=:,;|“‘«])\**)(?:~|\$HOME)?\/(?!\/)[^\s"'`<>()\[\]{},;|:”’»]*/g;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()\[\]]*/gi;
/** A machine has these of its own. */
const SYSTEM = /^\/(usr|etc|bin|sbin|lib[^/]*|dev|proc|sys|run|var|opt)(\/|$)/;
const under = (path, root) => path === root || path.startsWith(root + sep);

/** Where `path` really is, or null when there is nothing. A place that can't be looked into counts as there. */
function onDisk(path) {
  try {
    return realpathSync(path);
  } catch (e) {
    return ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(e.code) ? null : path;
  }
}

/**
 * The first path `text` names that only this box has, as an absolute path, or null. `project`: the task's project folder, which a
 * machine gets a clone of. A machine also gets the agent's files (`PACK_ROOTS`) and has `~/.local/bin` and the system folders.
 */
export function boxOnlyPath(text, { home, project, realpath = onDisk }) {
  const real = (path) => realpath(path) ?? path;
  const packed = [...PACK_ROOTS, ".local/bin"].map((r) => join(home, r));
  const shared = new Set([real(home), real("/tmp")]);
  const projectDir = real(project);
  for (const [found] of String(text ?? "").replace(URL_TEXT, " ").matchAll(PATH)) {
    const path = resolve(found.replace(/[.!?*]+$/, "").replace(/^(~|\$HOME)(?=\/|$)/, () => home));
    if (path === "/" || SYSTEM.test(path) || packed.some((r) => under(path, r))) continue;
    const there = realpath(path);
    if (there && !shared.has(there) && !under(there, projectDir)) return path;
  }
  return null;
}

/**
 * `facts`: { settings (workers.json, or null), projectId, snapshotReady, machines (running now), spentUsd (today), baseExists,
 * blocked (why the account takes no task now, or nothing), boxOnly (what `boxOnlyPath` found in the brief) }.
 * A fact that could not be read is missing, and a missing fact keeps the task on the box.
 */
export function placeRun(job, { settings, projectId, snapshotReady, machines, spentUsd, baseExists, blocked, boxOnly }) {
  if (settings?.enabled !== true) return box("workers are off");
  if (!recipeOf(settings, projectId)) return box("the project is not listed");
  const agent = job.agent?.startsWith("agent-") ? job.agent.slice("agent-".length) : null;
  if (!agent || (settings.agents !== "all" && !settings.agents?.includes(agent))) return box("the agent is not listed");
  if (job.isolation !== "worktree") return box("the task has no worktree of its own");
  if (job.launch?.model?.providerID !== "anthropic") return box("not a Claude model");
  if (job.routine) return box("a routine");
  if (job.architect) return box("the Architect");
  if (job.continues && job.place?.on !== "machine") return box("a round of a task that ran on the box");
  if (boxOnly !== null) return box("the brief names a file that is only on the box"); // (without the path: it may name a secret)
  if (blocked) return box(`the account takes no task now (${blocked})`);
  if (!snapshotReady) return box("no snapshot of the project is ready");
  if (!(machines < settings.maxMachines)) return box("the machine limit");
  if (!(spentUsd < settings.dailyUsd)) return box("the daily limit");
  if (!baseExists) return box("the base commit is not in the project's folder");
  return { on: "machine", why: "every condition holds" };
}
