// Keep this file's name and place: updaters already installed look for it.
//
// secretsMove.mjs — at server start: install the per-command launcher (launcher/) and move the files that hold secrets into the
// folder beside the home (`hiddenRoot`), leaving a link at each old path. Commands can then be refused that folder.
//
// Nothing happens unless the release carries the launcher and the kernel has Landlock 2 or later. Every step keeps each file
// readable at its old path, a second run changes nothing, and an old release that replaced a link with a fresh file (rollback) is
// moved again: what is at the old path wins, and the latest file it replaced is kept in the hidden folder.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { SECRETS_DIRNAME, SERVER_ONLY_DIRNAME, STATE_DIRNAME, hiddenRoot, stateHome } from "../shared/paths.mjs";

export const LAUNCHER_NAME = "manta-lock";
/** Inside the hidden folder, where a command can't delete or change it. */
export const launcherPath = (hidden = hiddenRoot()) => join(hidden, "bin", LAUNCHER_NAME);
const releaseLauncher = (payloadRoot) => join(payloadRoot, "vendor", "opencode", LAUNCHER_NAME);

const FOLDERS = [SECRETS_DIRNAME, SERVER_ONLY_DIRNAME];
// the full list, the box token, the OpenCode password, the devices list: each with whatever was saved beside it (backups)
export const STATE_SECRET_FILES = ["secrets.json", "auth.json", "opencode-password", "devices.json"];

const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 20_000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout)));
  });

const statOrNull = (path) =>
  lstat(path).catch((e) => {
    if (e?.code === "ENOENT") return null;
    throw e;
  });

/** Copy the release's launcher to where the plugin runs it from. */
async function installLauncher({ payloadRoot, hidden }) {
  const src = releaseLauncher(payloadRoot);
  const dest = launcherPath(hidden);
  const bytes = await readFile(src);
  if (existsSync(dest) && bytes.equals(await readFile(dest))) return;
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await copyFile(src, `${dest}.new`);
  await chmod(`${dest}.new`, 0o755);
  await rename(`${dest}.new`, dest);
}

/** The hidden folder, made if missing: ours, private, a real folder and on the home's disk. Throws saying why not. */
export async function ensureHiddenFolder({ home, hidden, uid = process.getuid(), gid = process.getgid(), exec = run, make = mkdir }) {
  if (!(await statOrNull(hidden))) {
    try {
      await make(hidden, { mode: 0o700 });
    } catch (e) {
      if (e?.code !== "EACCES" && e?.code !== "EPERM") throw e;
      // only when sudo asks for no password
      await exec("sudo", ["-n", "install", "-d", "-m", "700", "-o", String(uid), "-g", String(gid), hidden]).catch((why) => {
        throw new Error(`making ${hidden} needs admin rights this box doesn't give without a password (${why.message})`);
      });
    }
  }
  const at = await lstat(hidden);
  if (!at.isDirectory() || at.uid !== uid) throw new Error(`${hidden} isn't a folder of this user's`);
  if ((at.mode & 0o077) !== 0) await chmod(hidden, 0o700);
  if (at.dev !== (await stat(home)).dev) throw new Error(`${hidden} is not on the same disk as the home folder`);
}

/** A link at `old` to `target`, made under another name first so that it takes `old`'s place in one rename. */
async function placeLink(target, old, fs) {
  const tmp = `${old}.manta-link-${randomBytes(6).toString("hex")}`;
  await fs.symlink(target, tmp);
  return { put: () => fs.rename(tmp, old), drop: () => rm(tmp, { force: true }) };
}

/** Before `target`, in the hidden folder, gives way to a different `from`: keep it, the latest one only, where no command reads. */
async function keepReplaced(from, target, hidden) {
  if (!(await statOrNull(target))?.isFile()) return;
  if ((await lstat(from)).isFile() && (await readFile(from)).equals(await readFile(target))) return;
  const copy = join(hidden, "replaced", relative(hidden, target));
  await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
  await rm(copy, { force: true });
  await copyFile(target, copy);
  await chmod(copy, 0o600);
}

async function moveFile(old, target, hidden, fs, keepHidden = false) {
  const at = await statOrNull(old);
  if (at?.isSymbolicLink()) return; // moved already, or the user's own link: left as it is
  if (at && !at.isFile()) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  if (at && !(keepHidden && (await statOrNull(target)))) {
    // a second name first, then the link over the old one: there is no moment without the file
    await keepReplaced(old, target, hidden);
    await rm(target, { force: true });
    await fs.link(old, target);
  }
  // (a file that doesn't exist yet gets its link too, so the first write lands in the hidden folder)
  await (await placeLink(target, old, fs)).put();
}

/** Put every file of `from` under `to` as well, without touching `from`; `from` wins. */
async function mirror(from, to, hidden, fs) {
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const a = join(from, entry.name);
    const b = join(to, entry.name);
    if (entry.isDirectory()) await mirror(a, b, hidden, fs);
    else {
      await keepReplaced(a, b, hidden);
      await rm(b, { force: true });
      if (entry.isSymbolicLink()) await fs.symlink(await readlink(a), b);
      else await fs.link(a, b);
    }
  }
}

async function moveFolder(old, target, hidden, fs) {
  const at = await statOrNull(old);
  if (at?.isSymbolicLink()) {
    if ((await readlink(old)) === target) await mkdir(target, { recursive: true, mode: 0o700 });
    return;
  }
  if (at && !at.isDirectory()) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  if (!at) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    await (await placeLink(target, old, fs)).put();
    return;
  }
  const filled = (await statOrNull(target)) && (await readdir(target)).length > 0;
  if (filled) {
    // both hold something (an interrupted or undone move): everything at the old path goes in too
    await mirror(old, target, hidden, fs);
    const aside = join(hidden, `removing-${randomBytes(6).toString("hex")}`);
    const linked = await placeLink(target, old, fs);
    await fs.rename(old, aside);
    try {
      await linked.put();
    } catch (e) {
      await fs.rename(aside, old);
      await linked.drop();
      throw e;
    }
    await rm(aside, { recursive: true, force: true });
    return;
  }
  if (await statOrNull(target)) await rmdir(target);
  const linked = await placeLink(target, old, fs);
  try {
    await fs.rename(old, target);
    try {
      await linked.put();
    } catch (e) {
      await fs.rename(target, old);
      throw e;
    }
  } catch (e) {
    await linked.drop();
    throw e;
  }
}

/** Move everything, one by one; the first failure stops it, with that file still in place. */
export async function moveSecretFiles({ home, hidden, fs = { link, rename, symlink } }) {
  for (const name of FOLDERS) await moveFolder(join(home, name), join(hidden, name), hidden, fs);
  const state = join(home, STATE_DIRNAME);
  await mkdir(state, { recursive: true });
  const beside = await readdir(state);
  // With the lock already on, what signs in to the box is kept from the hidden folder, not from the old path.
  const locked = existsSync(launcherPath(hidden));
  for (const name of STATE_SECRET_FILES) {
    const backups = beside.filter((n) => n.startsWith(`${name}.`) && !/\.(tmp|manta-link)/.test(n));
    for (const file of [name, ...backups]) await moveFile(join(state, file), join(hidden, STATE_DIRNAME, file), hidden, fs, locked && name !== "secrets.json");
  }
}

/**
 * The whole start-up step. Returns whether commands can be locked; says why in the log when they can't. They are once the
 * plugin starts them through the launcher, and secretFilesRoute.mjs says so then.
 */
export async function setUpSecretsLock({ payloadRoot, home = stateHome(), hidden = hiddenRoot(), platform = process.platform, exec = run, log = console.log }) {
  // never locked with secret files still in the home, or with a folder that failed its checks: with no launcher installed the
  // plugin leaves commands alone. What has already moved stays reachable through its link, and the next start tries again.
  const off = async (why) => {
    await rm(launcherPath(hidden), { force: true }).catch((e) => log(`[secrets-lock] couldn't remove the installed launcher: ${e?.message ?? e}`));
    log(`[secrets-lock] off: ${why}. Commands run as before.`);
    return false;
  };
  if (platform !== "linux") return off("this is not Linux");
  try {
    const release = releaseLauncher(payloadRoot);
    if (!existsSync(release)) return off("this release carries no launcher");
    const abi = Number(String(await exec(release, ["--abi"])).trim());
    if (!(abi >= 2)) return off(`the lock needs Landlock 2 (Linux 5.19 or later); this kernel has ${abi > 0 ? `version ${abi}` : "none"}`);
    await ensureHiddenFolder({ home, hidden, exec });
    await moveSecretFiles({ home, hidden });
    await installLauncher({ payloadRoot, hidden });
  } catch (e) {
    return off(String(e?.message ?? e));
  }
  log(`[secrets-lock] ready: secret files are in ${hidden}.`);
  return true;
}
