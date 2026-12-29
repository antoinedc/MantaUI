// Run on a fresh task machine as its user, with the release the image holds: the machine's step alone, with nothing to fetch.
import { execFileSync } from "node:child_process";
import { installSkills } from "/opt/manta/src/worker/skills.mjs";
const home = process.env.HOME;
const commit = execFileSync("git", ["--git-dir", `${home}/.manta-skills`, "rev-parse", "refs/heads/skills"], { encoding: "utf8" }).trim();
for (const name of ["first on this machine", "again"]) {
  const from = Date.now();
  await installSkills({ commit, home, fetchBundle: async () => null });
  console.log(`the machine's own step, ${name}: ${Date.now() - from} ms`);
}
