// Puts the shell's write-lock launcher (shell-lock/shell-lock.c) where the manta plugin looks for it: <state>/shell-lock/bin/<shell name>.
// A packaged box takes the binary the release carries (vendor/shell-lock, built by scripts/release/pack.mjs); a git checkout compiles it.
// Where there is no usable Landlock (macOS, an old kernel) or no binary, the folder is removed: the plugin then leaves every shell as it is.
// Run at each server start, so an update needs no step of its own.

import { execFile } from "node:child_process";
import { access, copyFile, chmod, mkdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
/** opencode reads a shell by its file name (how it parses a command, its flags), so the launcher stands under the same name. */
export const LOCKED_SHELLS = Object.freeze(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const MIN_ABI = 2; // as in shell-lock.c
const AS_BEFORE = "shell commands run as before, with no write lock";

const abiOf = async (binary) => Number((await run(binary, ["--abi"], { timeout: 10_000 })).stdout.trim());

/** The launcher to install, checked to run here: the release's, else compiled from its source. */
async function obtain({ mantaHome, staging, compiler }) {
  const built = join(staging, "shell-lock");
  const vendored = join(mantaHome, "vendor", "shell-lock", "shell-lock");
  try {
    await access(vendored);
    await copyFile(vendored, built);
    await chmod(built, 0o755);
    return { binary: built, abi: await abiOf(built) };
  } catch {
    /* no binary in this checkout, or not one for this machine: compile it */
  }
  const source = join(mantaHome, "src", "server", "shell-lock", "shell-lock.c");
  // static where the box can (the binary then depends on nothing), else linked as usual
  await run(compiler, ["-O2", "-static", "-o", built, source], { timeout: 120_000 }).catch(() => run(compiler, ["-O2", "-o", built, source], { timeout: 120_000 }));
  return { binary: built, abi: await abiOf(built) };
}

/** `{ active, message }`; `message` is the line for the server's log. */
export async function installShellLock({ mantaHome, dir, platform = process.platform, compiler = "cc" }) {
  const off = async (why) => {
    await rm(dir, { recursive: true, force: true });
    return { active: false, message: `off: ${why}; ${AS_BEFORE}` };
  };
  if (platform !== "linux") return off("this system has no Landlock");
  const staging = `${dir}.new-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    let got;
    try {
      got = await obtain({ mantaHome, staging, compiler });
    } catch (e) {
      return await off(`no launcher could be built (${String(e?.message ?? e).split("\n")[0]})`);
    }
    if (!(got.abi >= MIN_ABI)) return await off(`this kernel has no usable Landlock (version ${got.abi || 0}, ${MIN_ABI} needed)`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // each step is a rename over what is there, so a shell starting meanwhile finds a whole launcher
    await rename(got.binary, join(dir, "shell-lock"));
    for (const name of LOCKED_SHELLS) {
      await symlink("shell-lock", join(staging, name));
      await rename(join(staging, name), join(dir, name));
    }
    return { active: true, message: `on: Landlock version ${got.abi}; a project chat's commands can't write in other projects' folders or Manta's own` };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
