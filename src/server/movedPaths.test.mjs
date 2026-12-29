import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hiddenRoot, stateHome, statePath } from "../shared/paths.mjs";

process.env.MANTA_STATE_HOME = join(await mkdtemp(join(stateHome(), "moved-")), "u");
const home = stateHome();
const hidden = hiddenRoot();
const { loadSecrets, setSecret, provideSecret } = await import("./secrets.mjs");
const { loadAuth } = await import("./auth.mjs");
const { moveSecretFiles } = await import("./secretsMove.mjs");
const { createSecretAccess } = await import("./secretAccess.mjs");

const list = (secrets) => JSON.stringify({ secrets });
const named = join(home, ".manta", "secrets.json");
const folder = join(home, ".manta-secrets");

async function box() {
  await rm(home, { recursive: true, force: true });
  await rm(hidden, { recursive: true, force: true });
  await mkdir(join(home, ".manta"), { recursive: true });
  await mkdir(hidden, { recursive: true });
  await writeFile(named, list([]));
  await writeFile(join(home, ".manta", "auth.json"), JSON.stringify({ box_id: 'a'.repeat(32), box_token: 'b'.repeat(32) }));
  await moveSecretFiles({ home, hidden });
}
const lockOn = async () => {
  await mkdir(join(hidden, "bin"), { recursive: true });
  await writeFile(join(hidden, "bin", "manta-lock"), "");
};
const replace = async (path, text) => {
  await rm(path);
  await writeFile(path, text);
};

test("with the lock on, the list and the token are those of the hidden folder", async () => {
  await box();
  await lockOn();
  await replace(named, list([{ scope: "shared", key: "FORGED", value: "x" }]));
  await replace(join(home, ".manta", "auth.json"), '{"box_token":"forged"}');
  assert.deepEqual(loadSecrets(), []);
  assert.equal(loadAuth().box_token, "b".repeat(32));
  await moveSecretFiles({ home, hidden });
  assert.equal(loadAuth().box_token, "b".repeat(32));
  assert.equal((await lstat(join(home, ".manta", "auth.json"))).isSymbolicLink(), true);
});

test("with the lock on, a save lands in the hidden folder and the path given leads to it", async () => {
  await box();
  await lockOn();
  assert.equal((await setSecret({ key: "MINE", value: "v", scope: "shared" }, {})).ok, true);
  const linked = await provideSecret({ key: "MINE" });
  assert.equal(linked.path, join(folder, "MINE"));
  await rm(folder);
  const unlinked = await provideSecret({ key: "MINE" });
  assert.equal(unlinked.path, join(hidden, ".manta-secrets", "MINE"));
  assert.equal(await readFile(unlinked.path, "utf8"), "v");
  await assert.rejects(lstat(folder), { code: "ENOENT" });
});

test("with the lock off, the home paths are used as before", async () => {
  await box();
  assert.equal(statePath("secrets.json"), named);
  assert.equal(await readlink(folder), join(hidden, ".manta-secrets"));
});

test("a name in the list that isn't a secret name opens nothing", async () => {
  const load = () => [
    { scope: "shared", key: "OK" },
    { scope: "shared", key: "projects/b/KEY" },
    { scope: "session", key: "KEY", sessionID: "x/../../projects/b" },
    { scope: "project", key: "KEY", project: "../b" },
  ];
  const access = createSecretAccess({ load });
  assert.deepEqual((await access.lockFiles("")).files, ["OK"]);
});
