// The machine's own step when its copy is one edit behind, or not behind at all: how long, and how many files it rewrites.
//   node measure-machine.mjs <empty scratch dir>
import { execFileSync } from "node:child_process";
import { createReadStream, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { installSkills } from "../../../../src/worker/skills.mjs";
import { createSkills } from "../../../../src/coordinator/workers/skills.mjs";
import { makeHome } from "./makehome.mjs";

const scratch = resolve(process.argv[2]);
const [home, machine] = [join(scratch, "home"), join(scratch, "machine")];
makeHome(home, join(scratch, "outside"));
mkdirSync(machine);
const skills = createSkills({ home, dir: join(scratch, "snapshot"), secretValues: () => [] });
const fetchBundle = (commit) => async (have) => {
  const file = join(scratch, "send.bundle");
  return (await skills.bundle(commit, have, file)) ? Readable.toWeb(createReadStream(file)) : null;
};
const written = () => new Map(readdirSync(machine, { recursive: true }).filter((p) => !p.startsWith(".manta-skills")).map((p) => [p, statSync(join(machine, p))]).filter(([, s]) => s.isFile()).map(([p, s]) => [p, `${s.ino}:${s.mtimeMs}`]));
async function install(name) {
  const { commit } = await skills.current();
  const before = written();
  const from = Date.now();
  await installSkills({ commit, home: machine, fetchBundle: fetchBundle(commit) });
  const ms = Date.now() - from;
  const after = written();
  console.log(`${name}: ${ms} ms, files written ${[...after].filter(([p, v]) => before.get(p) !== v).length} of ${after.size}`);
}
await install("first copy");
execFileSync("sync");
await install("nothing changed");
writeFileSync(join(home, ".agents/skills/mk-own-1/SKILL.md"), "---\nname: mk-own-1\ndescription: Edited.\n---\nEdited.\n");
await install("one file edited");
// what preparing a machine's home does to every file: a new owner changes its change time, not its contents
execFileSync("chmod", ["-R", "u+r", machine]);
await install("after the owner was set again");
