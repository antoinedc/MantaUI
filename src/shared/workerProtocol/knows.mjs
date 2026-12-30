// What a worker can be sent beyond the first protocol. An older worker refuses unknown file paths, so it says in `hello` which
// of `commands`, `paths`, `secrets`, `skills`, `path`, `architect` and `kept` it knows, and is sent only those.
export const KNOWS = Object.freeze(["commands", "paths", "secrets", "skills", "path", "architect", "kept"]);

/** (the name is written out: this package imports nothing outside its folder) */
export const isArchitectRun = (params) => params?.session?.agent === "agent-architect";
/**
 * An older worker takes the Architect's own tools out of its session, and starts without saved files it can't put back: it isn't offered
 * such a run. A launch on a task machine is refused once that worker has said hello (coordinator/runs/plugin.mjs) and the box takes the
 * task. `ownFolder`: the machine still has the task's folder, which is the truth, so the saved files are not needed there.
 */
export const canRun = (params, knows = [], ownFolder = false) =>
  (!isArchitectRun(params) || knows.includes("architect")) && (!params?.workdir?.kept || ownFolder || knows.includes("kept"));

/** The home folders of the box's skills: they travel as one git snapshot (`params.skills`, its commit). */
export const SKILL_FOLDERS = Object.freeze([".config/opencode/skills", ".agents/skills", ".claude/skills"]);

/** Home folders a pack file may only lie under for a worker that knows the word. */
export const PACK_NEEDS = Object.freeze({ ".local/bin/": "commands", "bin/": "commands", ".claude/skills/": "paths", ".manta-uploads/": "paths" });

/** The run's params without what a worker that knows `knows` would refuse. */
export function sentTo(params, knows = []) {
  let sent = params;
  if (sent.skills && !knows.includes("skills")) {
    const { skills: _, ...rest } = sent;
    sent = rest;
  }
  if (sent.pathFirst && !knows.includes("path")) {
    const { pathFirst: _, ...rest } = sent;
    sent = rest;
  }
  if (sent.workdir?.kept && !knows.includes("kept")) {
    const { kept: _, ...workdir } = sent.workdir;
    sent = { ...sent, workdir };
  }
  if (!sent.pack) return sent;
  const takes = ({ path }) => Object.entries(PACK_NEEDS).every(([folder, word]) => !path.startsWith(folder) || knows.includes(word));
  return { ...sent, pack: sent.pack.filter(takes) };
}

/** What of `params` that `sent` (what `sentTo` made of them) leaves out and the lead is told of: attached files and the skills, by their path in the home folder. */
export const notTakenOf = (params, sent) => [
  ...(params.pack ?? []).filter((f) => f.path.startsWith(".manta-uploads/") && !sent.pack.includes(f)).map((f) => f.path),
  ...(params.skills && !sent.skills ? SKILL_FOLDERS : []),
];
