// The plugin's side of the shell's write lock (fix design 2026-12-22 brief 4): the box writes the policy before a shell starts, the launcher
// takes the shell's place, a stopped command gets one line saying why, and nothing here can stop a command from running. Pure: a fake box.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManta, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5e4f".repeat(8));
const state = await mkdtemp(join(tmpdir(), "shell-lock-plugin-"));
after(async () => {
  await tree.cleanup();
  await rm(state, { recursive: true, force: true });
});
restoreFetchAfterEach(afterEach);
const { createShellLock, deniedPaths, installShellLockHooks, lockShell } = await imp("lib/shellLock.mjs");

const REFUSAL = "This chat works on own only, so nothing was written in other.";
const box = (answers, asked = []) => async (url, init) => {
  const path = new URL(String(url)).pathname;
  asked.push({ path, ...JSON.parse(init.body) });
  return new Response(JSON.stringify(answers[path]));
};
const result = (text, command, workdir) => ({ tool: "shell", sessionID: "ses_a", input: { command, ...(workdir ? { workdir } : {}) }, result: { content: [{ type: "text", text }] } });
const added = (event) => event.result.content.slice(1).map((p) => p.text);

describe("the launcher takes the shell's place", () => {
  test("only where the box installed one, under the shell's own name; the server's own session id is dropped", async () => {
    const dir = join(state, "a");
    const event = () => ({ shell: "/usr/bin/bash", env: { OPENCODE_SESSION_ID: "ses_inherited", PATH: "/bin" } });
    const none = event();
    assert.equal(lockShell(none, dir), false);
    assert.equal(none.shell, "/usr/bin/bash");
    await mkdir(join(dir, "bin"), { recursive: true });
    await writeFile(join(dir, "bin", "bash"), "");
    const e = event();
    assert.equal(lockShell(e, dir), true);
    assert.equal(e.shell, join(dir, "bin", "bash"));
    assert.deepEqual(e.env, { PATH: "/bin", MANTA_LOCK_DIR: dir, MANTA_LOCK_SHELL: "/usr/bin/bash" });
    assert.equal(lockShell({ shell: "/usr/bin/pwsh", env: {} }, dir), false);
  });
});

describe("before and after a command", () => {
  test("the box is asked before each shell call, for the session that runs it; an unreachable box doesn't stop the command", async () => {
    const asked = [];
    const lines = [];
    const lock = createShellLock({ fetch: box({ "/api/agent/shell-lock": { locked: true, beside: [] } }, asked), log: (l) => lines.push(l) });
    await lock.beforeExecute({ tool: "shell", sessionID: "ses_a", input: { command: "ls" } });
    await lock.beforeExecute({ tool: "read", sessionID: "ses_a", input: {} });
    assert.deepEqual(asked, [{ path: "/api/agent/shell-lock", sessionID: "ses_a" }]);
    const down = createShellLock({ fetch: async () => { throw new Error("ECONNREFUSED"); }, log: (l) => lines.push(l) });
    await down.beforeExecute({ tool: "shell", sessionID: "ses_a", input: { command: "ls" } });
    assert.match(lines[0], /not refreshed.*ECONNREFUSED/);
  });

  test("a command stopped in another project says why in one line", async () => {
    const asked = [];
    const lock = createShellLock({ fetch: box({ "/api/agent/shell-lock": { locked: true, beside: ["/w"] }, "/api/agent/write-check": { refuse: REFUSAL } }, asked) });
    await lock.beforeExecute({ tool: "shell", sessionID: "ses_a", input: {} });
    const event = result("bash: line 1: ../other/b: Permission denied", "echo x > ../other/b", "/w/own");
    await lock.afterExecute(event);
    assert.deepEqual(added(event), [`manta: ${REFUSAL}`]);
    assert.deepEqual(asked.at(-1).paths, ["/w/other/b"]);
  });

  test("the paths are read from what shells, git, python and node print", () => {
    for (const [line, command, workdir, expected] of [
      ["fatal: Unable to create '/w/other/.git/index.lock': Permission denied", "git -C /w/other commit", "/w/own", "/w/other/.git/index.lock"],
      ["PermissionError: [Errno 13] Permission denied: '/w/other/f'", "python3 s.py", "/w/own", "/w/other/f"],
      ["Error: EACCES: permission denied, open '/w/other/x'", "node s.js", "/w/own", "/w/other/x"],
      ["sh: 1: cannot create s: Permission denied", "cd /w/other && echo > s", "/w/own", "/w/other/s"],
      ["bash: line 1: ~/.manta/x: Permission denied", "echo > ~/.manta/x", "", "~/.manta/x"],
    ]) assert.ok(deniedPaths(line, command, workdir).includes(expected), `${line} → ${deniedPaths(line, command, workdir)}`);
    assert.deepEqual(deniedPaths("all good", "ls", "/w"), []);
  });

  test("a new folder above another project, and sudo, say so; a full-reach chat and an ordinary failure get nothing", async () => {
    const answers = { "/api/agent/shell-lock": { locked: true, beside: ["/w"] }, "/api/agent/write-check": { refuse: null } };
    const lock = createShellLock({ fetch: box(answers) });
    await lock.beforeExecute({ tool: "shell", sessionID: "ses_a", input: {} });
    const beside = result("mkdir: cannot create directory ‘/w/new’: Permission denied", "mkdir /w/new");
    await lock.afterExecute(beside);
    assert.match(added(beside)[0], /can't create anything new directly in \/w,/);
    const sudo = result('sudo: The "no new privileges" flag is set, which prevents sudo from running as root.', "sudo ls");
    await lock.afterExecute(sudo);
    assert.match(added(sudo)[0], /sudo doesn't work/);
    const other = result("cat: /etc/shadow: Permission denied", "cat /etc/shadow");
    await lock.afterExecute(other);
    assert.deepEqual(added(other), []);

    const free = createShellLock({ fetch: box({ "/api/agent/shell-lock": { locked: false } }) });
    await free.beforeExecute({ tool: "shell", sessionID: "ses_a", input: {} });
    const event = result("x: /w/other/b: Permission denied", "x");
    await free.afterExecute(event);
    assert.deepEqual(added(event), []);
  });

  test("an opencode without a shell hook says commands run as before, and nothing is registered", async () => {
    const lines = [];
    const registered = [];
    assert.equal(await installShellLockHooks({ tool: { hook: async (n) => registered.push(n) } }, { fetch: box({}), log: (l) => lines.push(l) }), false);
    assert.equal(registered.length, 0);
    assert.match(lines[0], /no write lock/);
  });
});
