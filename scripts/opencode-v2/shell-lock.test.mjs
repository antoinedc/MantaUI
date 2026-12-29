// The plugin's side of the secrets lock (docs/opencode-plugins-v2/manta/lib/shellLock.ts, fileGuard.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hiddenRoot } from "../../src/shared/paths.mjs";
import { PORT_LINE, addPortLine, lockPaths, lockShell } from "../../docs/opencode-plugins-v2/manta/lib/shellLock.ts";
import { SECRET_READ, checkRead } from "../../docs/opencode-plugins-v2/manta/lib/fileGuard.ts";

async function box(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shell-lock-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const paths = lockPaths(home, "u");
  await mkdir(home, { recursive: true });
  return { root, home, paths };
}

test("the plugin and the server name the same folder", () => {
  assert.equal(lockPaths("/home/u", "u").hidden, hiddenRoot("/home/u", "u"));
  assert.equal(lockPaths("/home/u").hidden, hiddenRoot("/home/u"));
});

test("the shell is swapped only with both the launcher and the folder there, on Linux", async (t) => {
  const { paths } = await box(t);
  const event = () => ({ shell: "/usr/bin/bash", env: {} });
  const swapped = (platform = "linux") => {
    const e = event();
    lockShell(e, paths, platform);
    return e;
  };
  assert.equal(paths.launcher, join(paths.hidden, "bin", "manta-lock"));
  assert.deepEqual(swapped(), event());
  await mkdir(join(paths.launcher, ".."), { recursive: true });
  await writeFile(paths.launcher, "x");
  assert.deepEqual(swapped("darwin"), event());
  assert.deepEqual(swapped(), { shell: paths.launcher, env: { MANTA_LOCK_SHELL: "/usr/bin/bash", MANTA_LOCK_HIDDEN: paths.hidden } });
  assert.throws(() => lockShell({ env: null }, paths, "linux"), /It did not run\./);
});

test("an empty port lookup gets one added line, only with the lock on", () => {
  const run = (command, output, on = true) => {
    const event = { tool: "shell", status: "completed", input: { command }, result: { output: { output }, content: [] } };
    addPortLine(event, () => on);
    return event.result.content.map((c) => c.text);
  };
  for (const command of ["lsof -ti:3000", "lsof -i :3000", "fuser 3000/tcp", "cd x && ss -ltnp | grep 3000"]) {
    assert.deepEqual(run(command, ""), [PORT_LINE], command);
  }
  assert.deepEqual(run("lsof -ti:3000", "123\n"), []);
  assert.deepEqual(run("ss -ltnp", 'LISTEN users:(("node",pid=1,fd=2))'), []);
  assert.deepEqual(run("ss -ltn", ""), []);
  assert.deepEqual(run("echo lsof -i", ""), []);
  assert.deepEqual(run("lsof -ti:3000", "", false), []);
});

test("a file tool can't open or search Manta's secret files, through a link either", async (t) => {
  const { root, home, paths } = await box(t);
  const secrets = join(paths.hidden, ".manta-secrets", "projects", "b");
  await mkdir(secrets, { recursive: true });
  await writeFile(join(secrets, "KEY"), "v");
  await mkdir(join(paths.hidden, ".manta"));
  await writeFile(join(paths.hidden, ".manta", "auth.json"), "v");
  await symlink(join(paths.hidden, ".manta-secrets"), join(home, ".manta-secrets"));
  await mkdir(join(home, ".manta"));
  await symlink(join(paths.hidden, ".manta", "auth.json"), join(home, ".manta", "auth.json"));
  await writeFile(join(home, ".manta", "secrets.json.bak"), "v");
  const project = join(home, "project");
  await mkdir(project);
  await writeFile(join(project, "notes"), "v");
  await symlink(join(secrets, "KEY"), join(project, "link"));
  const check = (tool, path) => checkRead(tool, { path }, project, home, paths.hidden);
  for (const [tool, path] of [["read", "link"], ["read", "~/.manta-secrets/projects/b/KEY"], ["read", join(home, ".manta", "auth.json")], ["read", "../.manta/secrets.json.bak"], ["grep", join(home, ".manta-secrets")], ["grep", root]]) {
    assert.throws(() => check(tool, path), { message: SECRET_READ }, `${tool} ${path}`);
  }
  for (const [tool, path] of [["read", "notes"], ["read", "missing"], ["grep", undefined], ["grep", home], ["edit", "link"]]) {
    assert.doesNotThrow(() => check(tool, path), `${tool} ${path}`);
  }
});

test("before the files have moved, a search of the whole home is refused too", async (t) => {
  const { home, paths } = await box(t);
  await mkdir(join(home, ".manta-secrets"));
  assert.throws(() => checkRead("grep", {}, home, home, paths.hidden), { message: SECRET_READ });
});
