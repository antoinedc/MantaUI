// The real-git repo the worktree lock tests start from: `<dir>/repo` on `main` with one commit.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function initRepo(dir) {
  const repo = join(dir, "repo");
  await mkdir(repo);
  const sh = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe", encoding: "utf8" });
  sh("init", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a");
  sh("add", ".");
  sh("commit", "-m", "init");
  return { repo, sh };
}
