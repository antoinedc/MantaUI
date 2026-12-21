// Shared set-up for the #73 PR A review probes (the three 2026-12-19-73-pr-a-*probe-*.mjs scripts next to this file).
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

/** git run in `cwd` with a fixed identity; `quiet` hides git's stderr. */
export const gitIn = (quiet = false) => (cwd, ...a) =>
  execFileSync("git", a, { cwd, env: ENV, encoding: "utf8", ...(quiet ? { stdio: ["ignore", "pipe", "ignore"] } : {}) }).trim();

/** The repo under review (argv[2]): its publisher and git runner. */
export async function loadUnderReview() {
  const repo = process.argv[2];
  const { createAgentPublisher } = await import(join(repo, "src/server/agentPublish.mjs"));
  const { createGitRunner } = await import(join(repo, "src/server/gitExec.mjs"));
  return { createAgentPublisher, createGitRunner };
}

/** A bare repo `<name>.git` under `root` with one commit on main, seeded from a throwaway clone. */
export function makeBareWithCommit(sh, root, name) {
  const b = join(root, name + ".git");
  sh(root, "init", "-q", "--bare", "-b", "main", b);
  const w = join(root, name + "-seed");
  sh(root, "clone", "-q", b, w);
  writeFileSync(join(w, "a"), name);
  sh(w, "add", "a");
  sh(w, "commit", "-qm", "i");
  sh(w, "push", "-q", "origin", "main");
  return b;
}

/** An in-memory publish store. */
export function memoryStore() {
  let s = null;
  return { read: async () => s && structuredClone(s), write: async (x) => { s = structuredClone(x); } };
}
