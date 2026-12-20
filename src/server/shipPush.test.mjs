// The owner's Ship push (review #73 F4, agent-isolation spec FR-009 / US-4): the checkout's own network settings never run.
// Real git: a bare "remote", a checkout, a Manta-owned copy. The remote is reached over a path (the tests' switch) except where
// a planted setting needs a transport that consults it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShipPush } from "./shipPush.mjs";
import { createGitRunner } from "./gitExec.mjs";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();

function world({ allowLocalRemotes = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-ship-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, work);
  writeFileSync(join(work, "a"), "a\n");
  sh(work, "add", "a");
  sh(work, "commit", "-qm", "init");
  sh(work, "branch", "-M", "main");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "switch", "-qc", "feat/x");
  writeFileSync(join(work, "b"), "b\n");
  sh(work, "add", "b");
  sh(work, "commit", "-qm", "feature");
  const shipPush = createShipPush({ git: createGitRunner(), copiesDir: join(root, "state", "agent-repos"), allowLocalRemotes });
  return { root, remote, work, shipPush, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("Ship push: the branch lands on the remote, the checkout gets its remote-tracking ref and upstream, as `git push -u` leaves them", async () => {
  const w = world();
  try {
    await w.shipPush({ cwd: w.work, branch: "feat/x", setUpstream: true });
    const tip = sh(w.work, "rev-parse", "HEAD");
    assert.equal(sh(w.remote, "rev-parse", "refs/heads/feat/x"), tip);
    assert.equal(sh(w.work, "rev-parse", "refs/remotes/origin/feat/x"), tip);
    assert.equal(sh(w.work, "rev-parse", "--abbrev-ref", "feat/x@{upstream}"), "origin/feat/x");
    assert.equal(sh(w.work, "rev-list", "--count", "feat/x@{upstream}..feat/x"), "0");
  } finally {
    w.cleanup();
  }
});

test("Ship push: without setUpstream no upstream is written; a second push is a fast-forward; a rewritten branch is refused (no force)", async () => {
  const w = world();
  try {
    await w.shipPush({ cwd: w.work, branch: "feat/x" });
    assert.throws(() => sh(w.work, "rev-parse", "--abbrev-ref", "feat/x@{upstream}"));
    writeFileSync(join(w.work, "c"), "c\n");
    sh(w.work, "add", "c");
    sh(w.work, "commit", "-qm", "more");
    await w.shipPush({ cwd: w.work, branch: "feat/x" });
    assert.equal(sh(w.remote, "rev-parse", "refs/heads/feat/x"), sh(w.work, "rev-parse", "HEAD"));
    sh(w.work, "commit", "-q", "--amend", "-m", "rewritten");
    const before = sh(w.remote, "rev-parse", "refs/heads/feat/x");
    await assert.rejects(w.shipPush({ cwd: w.work, branch: "feat/x" }), /git push:/);
    assert.equal(sh(w.remote, "rev-parse", "refs/heads/feat/x"), before);
  } finally {
    w.cleanup();
  }
});

test("#73 review F4 (US-4): a core.sshCommand, credential helper or include an agent wrote into the checkout never runs when the owner ships", async () => {
  const w = world({ allowLocalRemotes: false });
  try {
    const marks = join(w.root, "marks");
    const planted = (name) => {
      const p = join(w.root, `${name}.sh`);
      writeFileSync(p, `#!/bin/sh\necho ran > "${marks}-${name}"\nexit 1\n`);
      chmodSync(p, 0o755);
      return p;
    };
    sh(w.work, "remote", "set-url", "origin", "ssh://git@127.0.0.1:9/o/r.git");
    sh(w.work, "config", "core.sshCommand", planted("ssh"));
    sh(w.work, "config", "credential.helper", `!${planted("helper")}`);
    sh(w.work, "config", "url.ssh://git@127.0.0.1:9/.insteadOf", "ssh://git@127.0.0.1:9/");
    await assert.rejects(w.shipPush({ cwd: w.work, branch: "feat/x", setUpstream: true }), /git push:/);
    assert.equal(existsSync(`${marks}-ssh`), false, "core.sshCommand ran");
    assert.equal(existsSync(`${marks}-helper`), false, "the credential helper ran");
  } finally {
    w.cleanup();
  }
});

test("a checkout whose origin is a folder on this box (a hook the agent can write would run as the owner) is refused, and nothing is pushed", async () => {
  const w = world({ allowLocalRemotes: false });
  try {
    await assert.rejects(w.shipPush({ cwd: w.work, branch: "feat/x" }), /not an address Manta pushes to/);
    assert.throws(() => sh(w.remote, "rev-parse", "refs/heads/feat/x"));
  } finally {
    w.cleanup();
  }
});

test("a push that fails says so without the address's credential", async () => {
  const w = world({ allowLocalRemotes: false });
  try {
    sh(w.work, "remote", "set-url", "origin", "https://bob:s3cr3tTOKEN@127.0.0.1:9/o/r.git");
    await assert.rejects(w.shipPush({ cwd: w.work, branch: "feat/x" }), (e) => /git push:/.test(e.message) && !e.message.includes("s3cr3tTOKEN"));
  } finally {
    w.cleanup();
  }
});
