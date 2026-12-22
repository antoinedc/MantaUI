// The launcher of the shell's write lock is put in place at each server start, and where it can't work the folder is removed, so the plugin
// leaves every shell as it was (brief 4: "No Landlock: commands run as today, said in the log"). Stand-in compilers: nothing is built.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile, chmod, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installShellLock, LOCKED_SHELLS } from "./shellLockInstall.mjs";

/** A launcher that answers `--abi` with `abi`. */
const fake = (abi) => `#!/bin/sh\necho ${abi}\n`;
async function script(path, text) {
  await writeFile(path, text);
  await chmod(path, 0o755);
}
/** A compiler that "compiles" such a launcher. */
async function compilerFor(base, abi) {
  const path = join(base, `cc-${abi}`);
  await script(path, `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nprintf '#!/bin/sh\\necho ${abi}\\n' > "$2"\nchmod 755 "$2"\n`);
  return path;
}
async function withBox(fn) {
  const base = await mkdtemp(join(tmpdir(), "shell-lock-install-"));
  const box = { base, mantaHome: join(base, "manta"), dir: join(base, "state", "bin") };
  await mkdir(box.mantaHome, { recursive: true });
  try {
    await fn(box);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a kernel with Landlock gets the launcher under each shell's name, and no staging folder is left", { skip: process.platform === "win32" }, () =>
  withBox(async ({ base, mantaHome, dir }) => {
    const out = await installShellLock({ mantaHome, dir, platform: "linux", compiler: await compilerFor(base, 4) });
    assert.equal(out.active, true);
    assert.match(out.message, /^on: Landlock version 4/);
    assert.deepEqual((await readdir(dir)).sort(), ["shell-lock", ...LOCKED_SHELLS].sort());
    assert.equal(await readlink(join(dir, "bash")), "shell-lock");
    assert.deepEqual(await readdir(join(base, "state")), ["bin"]);
    // again, over what is there
    assert.equal((await installShellLock({ mantaHome, dir, platform: "linux", compiler: await compilerFor(base, 4) })).active, true);
  }));

test("the release's own binary is used when it carries one", () =>
  withBox(async ({ base, mantaHome, dir }) => {
    await mkdir(join(mantaHome, "vendor", "shell-lock"), { recursive: true });
    await script(join(mantaHome, "vendor", "shell-lock", "shell-lock"), fake(6));
    const out = await installShellLock({ mantaHome, dir, platform: "linux", compiler: join(base, "no-such-compiler") });
    assert.match(out.message, /Landlock version 6/);
  }));

test("no Landlock, too old a one, no compiler, or macOS: the launcher is removed and the log says commands run as before", () =>
  withBox(async ({ base, mantaHome, dir }) => {
    for (const [what, args] of [
      ["no Landlock", { platform: "linux", compiler: await compilerFor(base, 0) }],
      ["version 1", { platform: "linux", compiler: await compilerFor(base, 1) }],
      ["no compiler", { platform: "linux", compiler: join(base, "no-such-compiler") }],
      ["macOS", { platform: "darwin" }],
    ]) {
      await installShellLock({ mantaHome, dir, platform: "linux", compiler: await compilerFor(base, 4) });
      const out = await installShellLock({ mantaHome, dir, ...args });
      assert.equal(out.active, false, what);
      assert.match(out.message, /shell commands run as before, with no write lock/, what);
      await assert.rejects(readdir(dir), { code: "ENOENT" }, what);
    }
  }));
