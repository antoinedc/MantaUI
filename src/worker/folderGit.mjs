// The code of a task on this box is already where it belongs: the worktree the server made for it. This reads it and changes
// nothing (`createGit`'s interface).
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export function createFolderGit() {
  const git = async (path, ...args) => (await run("git", ["-C", path, ...args])).stdout.trim();

  return {
    async checkout({ workdir }) {
      const { localPath: path, branch, baseSha } = workdir;
      if (!path) throw new Error("this worker takes only a folder of this box");
      const on = await git(path, "rev-parse", "--abbrev-ref", "HEAD");
      if (branch && on !== branch) throw new Error(`${path} is on ${on}, not on the task's branch ${branch}`);
      return { path, baseSha };
    },
    /** The commits are in the project's own repository already: nothing is sent. */
    async deliver({ path, branch, baseSha }) {
      const headSha = await git(path, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
      return { headSha, commits: Number(await git(path, "rev-list", "--count", `${baseSha}..${headSha}`)), delivered: true };
    },
    stranded: async () => [],
  };
}
