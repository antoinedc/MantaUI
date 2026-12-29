import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeService, usePasswordFile } from "./upgradeV2Service.mjs";
import { hiddenRoot } from "../shared/paths.mjs";

const HOME = "/home/u";
const UNIT = `${HOME}/.config/systemd/user/opencode-serve.service`;
const HIDDEN = hiddenRoot(HOME);
const ENV_FILE = `${HIDDEN}/opencode.env`;
const PLAIN = "[Unit]\n\n[Service]\nExecStart=/bin/opencode serve\nEnvironment=OPENCODE_PASSWORD=stand-in\n";
const NAMING = `[Unit]\n\n[Service]\nEnvironmentFile=${ENV_FILE}\nExecStart=/bin/opencode serve\n`;

function service({ unit = PLAIN, folder = true, envFile = false, saved = "stand-in" } = {}) {
  const files = new Map([[UNIT, unit], [`${UNIT}.bak`, PLAIN]]);
  if (envFile) files.set(ENV_FILE, "OPENCODE_PASSWORD=stand-in\n");
  const calls = [];
  let password = saved;
  const svc = createOpencodeService({
    platform: "linux",
    home: HOME,
    exists: (p) => files.has(p) || (folder && p === HIDDEN),
    read: async (p) => files.get(p),
    write: async (p, t) => void files.set(p, t),
    list: async () => ["opencode-serve.service", "opencode-serve.service.bak"].map((name) => ({ name, isFile: () => true })),
    remove: async (p) => void files.delete(p),
    exec: async (cmd, args) => (calls.push(args.join(" ")), { stdout: "" }),
    readPassword: async () => {
      if (!password) throw new Error("not readable");
      return password;
    },
    ensurePassword: async () => void (password ||= "new-one"),
  });
  return { svc, files, calls };
}

test("once the lock step succeeded, the password moves from the unit to a file in the hidden folder, and copies of the unit holding it go", async () => {
  const { svc, files } = service();
  assert.equal(await svc.protectPassword({ locked: true }), true);
  const unit = files.get(UNIT);
  assert.equal(/^EnvironmentFile=(.*)$/m.exec(unit)[1], ENV_FILE);
  assert.doesNotMatch(unit, /stand-in|OPENCODE_PASSWORD/);
  assert.equal(files.get(ENV_FILE), "OPENCODE_PASSWORD=stand-in\n");
  assert.equal(files.has(`${UNIT}.bak`), false);
  assert.equal(await svc.protectPassword({ locked: true }), false);
  assert.equal(files.get(UNIT), unit);
});

test("a lock step that refused the folder leaves the password in the unit", async () => {
  const { svc, files } = service();
  assert.equal(await svc.protectPassword({ locked: false }), false);
  assert.equal(files.get(UNIT), PLAIN);
  assert.equal(files.has(ENV_FILE), false);
});

test("the updater's configure step names the password file only when it is there", async () => {
  const without = service();
  await without.svc.configure("v2");
  assert.match(without.files.get(UNIT), /^Environment=OPENCODE_PASSWORD=stand-in$/m);
  assert.doesNotMatch(without.files.get(UNIT), /EnvironmentFile/);
  assert.equal(without.files.has(ENV_FILE), false);

  const withFile = service({ unit: NAMING, envFile: true });
  await withFile.svc.configure("v2");
  assert.match(withFile.files.get(UNIT), /^EnvironmentFile=/m);
  assert.doesNotMatch(withFile.files.get(UNIT), /Environment=OPENCODE_PASSWORD/);
});

test("a unit naming a file that isn't there is written again from the saved password, and OpenCode started", async () => {
  for (const locked of [false, true]) {
    const { svc, files, calls } = service({ unit: NAMING, folder: locked });
    assert.equal(await svc.protectPassword({ locked }), true);
    if (locked) assert.equal(files.get(ENV_FILE), "OPENCODE_PASSWORD=stand-in\n");
    else {
      assert.match(files.get(UNIT), /^Environment=OPENCODE_PASSWORD=stand-in$/m);
      assert.doesNotMatch(files.get(UNIT), /EnvironmentFile/);
    }
    assert.deepEqual(calls.filter((c) => !c.includes("reset-failed")), ["--user daemon-reload", "--user start opencode-serve"], String(locked));
  }
});

test("when the saved password went with the folder, a new one is made", async () => {
  const { svc, files } = service({ unit: NAMING, folder: false, saved: null });
  await svc.protectPassword({ locked: false });
  assert.match(files.get(UNIT), /^Environment=OPENCODE_PASSWORD=new-one$/m);
});

for (const [step, text] of [["the password step", PLAIN], ["the repair of a missing password file", NAMING]]) {
  test(`an override folder beside the unit is left alone, and ${step} still runs`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "unit-dropins-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, "u");
    const units = join(home, ".config", "systemd", "user");
    const unit = join(units, "opencode-serve.service");
    const dropIns = `${unit}.d`;
    const conf = { "a.conf": "[Service]\nEnvironment=A=1\n", "b.conf": "[Service]\nEnvironment=B=2\n", "c.conf": "[Service]\nEnvironment=C=3\n" };
    await mkdir(dropIns, { recursive: true });
    await mkdir(hiddenRoot(home));
    for (const [name, body] of Object.entries(conf)) await writeFile(join(dropIns, name), body);
    await writeFile(unit, text);
    await writeFile(`${unit}.bak`, PLAIN);
    const svc = createOpencodeService({ platform: "linux", home, exec: async () => ({ stdout: "" }), readPassword: async () => "stand-in" });

    assert.equal(await svc.protectPassword({ locked: true }), true);

    assert.doesNotMatch(await readFile(unit, "utf8"), /stand-in/);
    assert.deepEqual((await readdir(units)).sort(), ["opencode-serve.service", "opencode-serve.service.d"]);
    assert.deepEqual((await readdir(dropIns)).sort(), Object.keys(conf));
    for (const [name, body] of Object.entries(conf)) assert.equal(await readFile(join(dropIns, name), "utf8"), body);
  });
}

test("a V1 service names no password file", () => {
  assert.doesNotMatch(usePasswordFile("[Service]\nEnvironmentFile=/x/opencode.env\n", null), /EnvironmentFile/);
});
