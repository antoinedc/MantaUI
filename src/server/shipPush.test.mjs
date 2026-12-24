// The owner's Ship push (review #73 F4, agent-isolation spec FR-009 / US-4): the checkout's own network settings never run.
// Real git: a bare "remote", a checkout, a Manta-owned copy. The remote is reached over a path (the tests' switch) except where
// a planted setting needs a transport that consults it.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShipPush } from "./shipPush.mjs";
import { shipPullRequest } from "./forge/index.mjs";
import { createGitRunner } from "./gitExec.mjs";
import { sh } from "./fixtures/gitShell.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";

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

// The Create PR button's secret check. The fake token is put together at run time so the repository's own scan doesn't read it as one.
const FAKE_TOKEN = ["ghp", "a1B2c3D4e".repeat(4)].join("_");

function commit(dir, file, content, message = file) {
  writeFileSync(join(dir, file), content);
  sh(dir, "add", file);
  sh(dir, "commit", "-qm", message);
  return sh(dir, "rev-parse", "HEAD");
}

/** The whole button: forge `shipPullRequest` with this world's push; `created` records the pull requests opened. */
function button(w, shipPush = w.shipPush) {
  const created = [];
  const adapter = { createPullRequest: async (_repo, input) => (created.push(input), { data: { number: 1, url: "https://example.test/pr/1" } }) };
  const press = (extra = {}) =>
    shipPullRequest(w.work, { title: "t", ...extra }, {
      gitRemoteOrigin: async () => "https://github.com/o/r.git",
      detectForge: async () => ({ kind: "github", host: "github.com", owner: "o", repo: "r" }),
      resolveToken: async () => ({ token: "x" }),
      getAdapter: () => adapter,
      currentBranch: async () => "feat/x",
      getDefaultBranch: async () => "main",
      gitPush: shipPush,
    });
  return { press, created };
}

const onRemote = (w) => sh(w.remote, "for-each-ref", "--format=%(objectname)", "refs/heads/feat/x");

test("Create PR: a secret committed and later deleted stops the push, naming kind, file and commit but never the value", async () => {
  const w = world();
  try {
    const bad = commit(w.work, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    sh(w.work, "rm", "-q", "config.env");
    sh(w.work, "commit", "-qm", "remove it again");
    const b = button(w);
    const r = await b.press();
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, "secret_found");
    assert.equal(r.secretCheck.sha, sh(w.work, "rev-parse", "HEAD"));
    assert.equal(r.secretCheck.title, "Possible secret in this push");
    assert.ok(r.secretCheck.detail.includes(`• github: config.env, commit ${bad.slice(0, 10)}`), r.secretCheck.detail);
    assert.match(r.message, /update the Manta app/);
    assert.ok(!JSON.stringify(r).includes(FAKE_TOKEN), "the value is never repeated");
    assert.equal(onRemote(w), "");
    assert.equal(b.created.length, 0);
  } finally {
    w.cleanup();
  }
});

test("Create PR: a file named after a saved secret is warned about without repeating the value", async () => {
  const w = world();
  try {
    const saved = "correct-horse-battery";
    const shipPush = createShipPush({
      git: createGitRunner(),
      copiesDir: join(w.root, "state", "agent-repos"),
      allowLocalRemotes: true,
      scanner: createSecretScanner({ secretValues: () => [saved] }),
    });
    const bad = commit(w.work, `${saved}.txt`, `${saved}\n`, "add a file");
    const r = await button(w, shipPush).press();
    assert.equal(r.error, "secret_found", JSON.stringify(r));
    assert.ok(r.secretCheck.detail.includes(`[REDACTED].txt, commit ${bad.slice(0, 10)}`), r.secretCheck.detail);
    assert.ok(!JSON.stringify(r).includes(saved));
  } finally {
    w.cleanup();
  }
});

test("Create PR: push anyway, for the commits warned about, pushes and opens the pull request", async () => {
  const w = world();
  try {
    const bad = commit(w.work, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    const b = button(w);
    const warned = await b.press();
    const r = await b.press({ pushAnywaySha: warned.secretCheck.sha });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(onRemote(w), bad);
    assert.equal(b.created.length, 1);
  } finally {
    w.cleanup();
  }
});

test("Create PR: a commit added after the warning is checked again, and the old approval doesn't cover it", async () => {
  const w = world();
  try {
    commit(w.work, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    const b = button(w);
    const warned = await b.press();
    const newer = commit(w.work, "other.env", `OTHER=${FAKE_TOKEN}\n`);
    const r = await b.press({ pushAnywaySha: warned.secretCheck.sha });
    assert.equal(r.error, "secret_found", JSON.stringify(r));
    assert.equal(r.secretCheck.sha, newer);
    assert.ok(r.secretCheck.detail.includes(`other.env, commit ${newer.slice(0, 10)}`), r.secretCheck.detail);
    assert.equal(onRemote(w), "");
    assert.equal(b.created.length, 0);
  } finally {
    w.cleanup();
  }
});

test("Create PR: a check that can't run doesn't push, says so, and can be pushed anyway", async () => {
  const w = world();
  try {
    const tip = sh(w.work, "rev-parse", "HEAD");
    const broken = createShipPush({
      git: createGitRunner(),
      copiesDir: join(w.root, "state", "agent-repos"),
      allowLocalRemotes: true,
      scanner: { snapshot: () => ({ scan: async () => ({ unavailable: true, hits: [] }) }) },
    });
    const b = button(w, broken);
    const r = await b.press();
    assert.equal(r.error, "secret_check_failed", JSON.stringify(r));
    assert.equal(r.secretCheck.sha, tip);
    assert.equal(r.secretCheck.title, "Couldn't check for secrets");
    assert.match(r.secretCheck.detail, /the secret scanner is unavailable/);
    assert.equal(onRemote(w), "");
    assert.equal(b.created.length, 0);
    assert.equal((await b.press({ pushAnywaySha: tip })).ok, true);
    assert.equal(onRemote(w), tip);
  } finally {
    w.cleanup();
  }
});

test("Create PR: what the remote already has isn't flagged, even when its default branch moved on since the last fetch", async () => {
  const w = world();
  try {
    const owner = join(w.root, "owner");
    sh(w.root, "clone", "-q", w.remote, owner);
    commit(owner, "fixture.txt", `${FAKE_TOKEN}\n`);
    sh(owner, "push", "-q", "origin", "main");
    sh(w.work, "fetch", "-q", "origin");
    sh(w.work, "merge", "-q", "--no-edit", "origin/main");
    commit(owner, "later.txt", "later\n"); // the checkout never fetches this one
    sh(owner, "push", "-q", "origin", "main");
    const r = await button(w).press();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(onRemote(w), sh(w.work, "rev-parse", "HEAD"));
  } finally {
    w.cleanup();
  }
});
