// The box's skill folders on this machine (`params.skills`: a commit of their snapshot). The machine's copy says what it has, one
// request brings the difference, and git writes new, changed and deleted files. Only plain files under those folders are accepted.
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { SKILL_FOLDERS } from "../shared/workerProtocol/knows.mjs";

const run = promisify(execFile);
const REF = "refs/heads/skills";
const COMMIT = /^[0-9a-f]{40}$/;

/** `fetchBundle(have)` → the bundle's bytes (a web stream), or null when nothing is lacking. Throws with its reason. */
export async function installSkills({ commit, home, fetchBundle, signal }) {
  if (!COMMIT.test(commit)) throw new Error("the skills are not named by a commit");
  // nothing is written through a link
  for (const folder of SKILL_FOLDERS) {
    let at = home;
    for (const part of folder.split("/")) {
      at = join(at, part);
      const found = await lstat(at).catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
      if (found?.isSymbolicLink()) throw new Error(`the skills folder ~/${folder} goes through a link`);
    }
  }
  const repo = join(home, ".manta-skills");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  // a file is unchanged when its size and modification time are: preparing or copying a machine's home changes its owner, change
  // time or inode, and git would then write every skill again
  const config = ["core.hooksPath=/dev/null", "core.autocrlf=false", "core.checkStat=minimal", "core.trustctime=false", "core.fsmonitor=false"].flatMap((c) => ["-c", c]);
  const git = async (...args) => (await run("git", ["--git-dir", repo, ...config, ...args], { env, signal, maxBuffer: 1 << 26 })).stdout;
  await run("git", ["init", "-q", "--bare", repo], { env, signal });
  await mkdir(join(repo, "info"), { recursive: true });
  // no text conversion and no filter, whatever an attributes file says
  await writeFile(join(repo, "info", "attributes"), "* -text -filter -ident -working-tree-encoding\n");
  const have = await git("rev-parse", "-q", "--verify", `${REF}^{commit}`).then((s) => s.trim(), (e) => (e.code === 1 ? null : Promise.reject(e)));

  const body = await fetchBundle(have, { signal });
  if (body) {
    const file = join(repo, "incoming.bundle");
    try {
      await pipeline(Readable.fromWeb(body), createWriteStream(file, { mode: 0o600 }), { signal });
      await git("bundle", "unbundle", file);
    } finally {
      await rm(file, { force: true });
    }
  }
  for (const entry of (await git("ls-tree", "-r", "-z", "--full-tree", commit)).split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const mode = entry.slice(0, entry.indexOf(" "));
    const path = entry.slice(tab + 1);
    const folder = SKILL_FOLDERS.find((f) => path.startsWith(`${f}/`));
    // below the folder no hidden name, so no `.`, `..` or `.git`
    const plain = folder && path.slice(folder.length + 1).split("/").every((p) => p !== "" && !p.startsWith("."));
    if ((mode !== "100644" && mode !== "100755") || !plain) throw new Error(`skills file ${JSON.stringify(path)} is not allowed: not a plain file under a skills folder`);
  }
  await git("-c", "core.bare=false", "--work-tree", home, "read-tree", "--reset", "-u", commit);
  await git("update-ref", REF, commit);
  // the box started its history again (a content sent before is now a secret): nothing of the old one stays on the machine
  if (body && have && !(await git("merge-base", "--is-ancestor", have, commit).then(() => true, (e) => (e.code === 1 ? false : Promise.reject(e))))) {
    await git("repack", "-a", "-d", "-q");
    await git("prune", "--expire=now");
  }
}
