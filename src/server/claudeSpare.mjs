// A spare copy of the working `claude`, kept only while an upgrade is unsettled. An interrupted upgrade can
// leave none: on an npm install `claude update` runs `npm install`, which removes the old one before it has
// downloaded the new (the native installer switches at the end). Manta needs `claude` to renew sign-in.

import { constants, existsSync } from "node:fs";
import { access, copyFile, link, mkdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { spawn as nodeSpawn } from "node:child_process";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { readVersion, resolveBinary } from "./cliUpdates.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

/** A hard link costs no disk; across filesystems, or for a file another user owns, it has to be a copy. */
async function linkOrCopy(from, to) {
  try {
    await link(from, to);
  } catch (e) {
    if (e?.code !== "EXDEV" && e?.code !== "EPERM") throw e;
    await copyFile(from, to);
  }
}

/**
 * Callers hold the upgrade lock around every method.
 *
 * @param {string} [file] where the spare is kept
 */
export function createClaudeSpare(file = statePath("claude-previous")) {
  const meta = `${file}.json`;

  /** Put the old `claude` back if the upgrade left none that works, then drop the spare. */
  async function settle({ spawn = nodeSpawn } = {}) {
    const kept = readJsonSync(meta, null);
    if (!kept) return;
    if (!(await readVersion(kept.bin, { spawn }))) {
      // Remove first: writing into the file would change the spare too.
      await rm(kept.real, { force: true });
      await mkdir(dirname(kept.real), { recursive: true });
      await linkOrCopy(file, kept.real);
      if (kept.linkTarget) {
        await rm(kept.bin, { force: true });
        await symlink(kept.linkTarget, kept.bin);
      }
    }
    await rm(meta, { force: true });
    await rm(file, { force: true });
  }

  /** Keep `bin` as it is now. A `claude` that doesn't work is not worth keeping. */
  async function keep(bin, { spawn = nodeSpawn } = {}) {
    if (!bin || !(await readVersion(bin, { spawn }))) return;
    const real = await realpath(bin);
    const linkTarget = real === bin ? null : await readlink(bin);
    await mkdir(dirname(file), { recursive: true });
    await rm(file, { force: true });
    await linkOrCopy(real, file);
    await writeJsonAtomic(meta, JSON.stringify({ bin, linkTarget, real }));
  }

  /** Run an upgrade of the `claude` found through `env`, leaving a working one however it ends. */
  async function around(upgrade, { env = process.env, spawn = nodeSpawn, access: check = access } = {}) {
    await keep(await resolveBinary("claude", { access: (p) => check(p, constants.X_OK), env }), { spawn });
    try {
      await upgrade();
    } finally {
      await settle({ spawn });
    }
  }

  return { around, settle, unsettled: () => existsSync(meta) };
}
