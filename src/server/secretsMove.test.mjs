import { test } from "node:test";
import assert from "node:assert/strict";
import * as realFs from "node:fs/promises";
import { lstat, mkdtemp, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHiddenFolder, launcherPath, moveSecretFiles, setUpSecretsLock } from "./secretsMove.mjs";

const STATE = ".manta";
const SECRETS = ".manta-secrets";
const list = join(STATE, "secrets.json");
const token = join(STATE, "auth.json");
const STAND_INS = {
  [join(SECRETS, "SHARED")]: "shared",
  [join(SECRETS, "projects", "a", "KEY")]: "a",
  [join(".manta-server", "forge.json")]: "forge",
  [list]: "list",
  [token]: "token",
  [`${token}.bak-1`]: "old token",
  [join(STATE, "opencode-password")]: "pw",
};

async function box(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "move-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const hidden = join(root, ".manta-u");
  await mkdir(hidden, { mode: 0o700 });
  for (const [rel, value] of Object.entries(STAND_INS)) {
    await mkdir(join(home, rel, ".."), { recursive: true });
    await writeFile(join(home, rel), value, { mode: 0o600 });
  }
  return { root, home, hidden };
}

async function assertAllReadable(home) {
  for (const [rel, value] of Object.entries(STAND_INS)) assert.equal(await readFile(join(home, rel), "utf8"), value, rel);
}

test("every secret file ends up beside the home, readable at its old path", async (t) => {
  const { home, hidden } = await box(t);
  await moveSecretFiles({ home, hidden });
  await assertAllReadable(home);
  for (const rel of Object.keys(STAND_INS)) assert.ok((await realpath(join(home, rel))).startsWith(`${hidden}/`), rel);
  // the devices list didn't exist: its first write must land in the hidden folder too
  assert.equal(await readlink(join(home, STATE, "devices.json")), join(hidden, STATE, "devices.json"));
});

test("a second run changes nothing", async (t) => {
  const { home, hidden } = await box(t);
  await moveSecretFiles({ home, hidden });
  const snapshot = async () => {
    const out = [];
    for (const rel of [SECRETS, list, token]) out.push([(await lstat(join(home, rel))).ino, (await lstat(join(hidden, rel))).ino]);
    return out;
  };
  const before = await snapshot();
  await moveSecretFiles({ home, hidden });
  assert.deepEqual(await snapshot(), before);
  await assertAllReadable(home);
});

test("a failure at any step leaves every file readable at its old path, and the next run finishes", async (t) => {
  let steps = 0;
  const counting = (failAt) => {
    let n = 0;
    return Object.fromEntries(
      ["link", "rename", "symlink"].map((op) => [
        op,
        async (...args) => {
          if (++n === failAt) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
          steps = Math.max(steps, n);
          return realFs[op](...args);
        },
      ]),
    );
  };
  const first = await box(t);
  await moveSecretFiles({ ...first, fs: counting(0) });
  const total = steps;
  assert.ok(total > 8);
  for (let failAt = 1; failAt <= total; failAt += 1) {
    const { home, hidden } = await box(t);
    await assert.rejects(moveSecretFiles({ home, hidden, fs: counting(failAt) }), /ENOSPC/, `step ${failAt}`);
    await assertAllReadable(home);
    await moveSecretFiles({ home, hidden });
    await assertAllReadable(home);
    assert.ok((await realpath(join(home, token))).startsWith(`${hidden}/`), `step ${failAt}`);
  }
});

test("after a rollback wrote fresh files at the old paths, those win and nothing else is lost", async (t) => {
  const { home, hidden } = await box(t);
  await moveSecretFiles({ home, hidden });
  await rm(join(home, token));
  await writeFile(join(home, token), "newer token");
  await rm(join(home, SECRETS));
  await mkdir(join(home, SECRETS));
  await writeFile(join(home, SECRETS, "SHARED"), "newer shared");
  await moveSecretFiles({ home, hidden });
  assert.equal(await readFile(join(home, token), "utf8"), "newer token");
  assert.equal(await readFile(join(home, SECRETS, "SHARED"), "utf8"), "newer shared");
  assert.equal(await readFile(join(home, SECRETS, "projects", "a", "KEY"), "utf8"), "a");
  assert.deepEqual((await readdir(home)).sort(), [STATE, SECRETS, ".manta-server"].sort());
});

async function release(root, abi) {
  const payloadRoot = join(root, "release");
  await mkdir(join(payloadRoot, "vendor", "opencode"), { recursive: true });
  await writeFile(join(payloadRoot, "vendor", "opencode", "manta-lock"), "binary");
  return { payloadRoot, exec: async () => `${abi}\n` };
}

test("nothing moves without a launcher or on an old kernel, and the log says why", async (t) => {
  const { root, home, hidden } = await box(t);
  await rm(hidden, { recursive: true });
  for (const [deps, why] of [[{ payloadRoot: join(root, "none") }, /no launcher/], [await release(root, 1), /this kernel has version 1/]]) {
    const lines = [];
    assert.equal(await setUpSecretsLock({ ...deps, home, hidden, platform: "linux", log: (l) => lines.push(l) }), false);
    assert.match(lines.join(), why);
    assert.equal(existsSync(hidden), false);
    assert.equal((await lstat(join(home, SECRETS))).isDirectory(), true);
  }
});

test("with both, the files move, the launcher is installed in the hidden folder and the log says ready", async (t) => {
  const { root, home, hidden } = await box(t);
  const lines = [];
  assert.equal(await setUpSecretsLock({ ...(await release(root, 4)), home, hidden, platform: "linux", log: (l) => lines.push(l) }), true);
  // "on" is said only once a command has come through the lock (secretFilesRoute.mjs), never by the start itself
  assert.match(lines.join(), /\[secrets-lock\] ready:/);
  assert.doesNotMatch(lines.join(), /\] on:/);
  assert.equal(await readFile(launcherPath(hidden), "utf8"), "binary");
  assert.equal((await lstat(join(home, SECRETS))).isSymbolicLink(), true);
});

test("a move that stops half way leaves no lock: no launcher stays, every file reads, and the log says why", async (t) => {
  const { root, home, hidden } = await box(t);
  // the devices list is the last to move, and a filled folder where it would go stops it
  await writeFile(join(home, STATE, "devices.json"), "{}");
  await mkdir(join(hidden, STATE, "devices.json", "x"), { recursive: true });
  const lines = [];
  assert.equal(await setUpSecretsLock({ ...(await release(root, 4)), home, hidden, platform: "linux", log: (l) => lines.push(l) }), false);
  assert.match(lines.join(), /\[secrets-lock\] off: /);
  assert.equal(existsSync(launcherPath(hidden)), false);
  await assertAllReadable(home);
});

test("the folder is made with sudo only when it can't be made without, and only without a password", async (t) => {
  const { home, root } = await box(t);
  const hidden = join(root, "made");
  const calls = [];
  const denied = async () => {
    throw Object.assign(new Error("no"), { code: "EACCES" });
  };
  await assert.rejects(
    ensureHiddenFolder({ home, hidden, make: denied, exec: async (...a) => { calls.push(a); throw new Error("a password is required"); } }),
    /without a password/,
  );
  assert.deepEqual(calls[0][0], "sudo");
  assert.equal(calls[0][1][0], "-n");
});

test("what a file from an old path replaces is kept in the hidden folder, the latest one only and private", async (t) => {
  const { home, hidden } = await box(t);
  await moveSecretFiles({ home, hidden });
  // someone puts another list and another folder where the links were
  await rm(join(home, list));
  await writeFile(join(home, list), "another list");
  await rm(join(home, SECRETS));
  await mkdir(join(home, SECRETS, "projects", "a"), { recursive: true });
  await writeFile(join(home, SECRETS, "SHARED"), "another value");
  await writeFile(join(home, SECRETS, "projects", "a", "KEY"), "a");

  await moveSecretFiles({ home, hidden });

  assert.equal(await readFile(join(hidden, list), "utf8"), "another list");
  assert.equal(await readFile(join(hidden, SECRETS, "SHARED"), "utf8"), "another value");
  const kept = join(hidden, "replaced");
  assert.equal(await readFile(join(kept, list), "utf8"), "list");
  assert.equal(await readFile(join(kept, SECRETS, "SHARED"), "utf8"), "shared");
  assert.equal((await lstat(join(kept, list))).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(kept, SECRETS, "projects")), "a file replaced by the same one is not copied");

  await rm(join(home, list));
  await writeFile(join(home, list), "a third list");
  await moveSecretFiles({ home, hidden });
  assert.equal(await readFile(join(kept, list), "utf8"), "another list");
});

test("a leftover of any kind at the old temporary name does not stop the start-up move", async (t) => {
  const { root, home, hidden } = await box(t);
  const state = join(home, STATE);
  await mkdir(join(state, "secrets.json.manta-link", "filled"), { recursive: true });
  writeFileSync(join(state, "auth.json.manta-link"), "file");
  await mkdir(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere", "kept"), "kept");
  symlinkSync(join(root, "elsewhere"), join(state, "devices.json.manta-link"));
  const lines = [];
  assert.equal(await setUpSecretsLock({ ...(await release(root, 4)), home, hidden, platform: "linux", log: (l) => lines.push(l) }), true, lines.join());
  assert.equal(existsSync(launcherPath(hidden)), true);
  for (const name of ["secrets.json", "auth.json", "devices.json"]) assert.equal(readlinkSync(join(state, name)), join(hidden, STATE, name));
  assert.equal(readFileSync(join(root, "elsewhere", "kept"), "utf8"), "kept");
});
