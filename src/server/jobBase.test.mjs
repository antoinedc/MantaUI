// Where a new job's branch starts (jobBase.mjs + gitAddWorktree): real git repositories in a temp dir, a local bare repository as the remote.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAddWorktree } from "./local.mjs";
import { describeBase, resolveJobBase, serialised } from "./jobBase.mjs";
import { createGitRunner, gitRun } from "./gitExec.mjs";

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe", encoding: "utf8", env: ENV }).trim();

async function commit(dir, file, text, message) {
  await writeFile(join(dir, file), text);
  git(dir, "add", ".");
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

/**
 * A remote whose default branch is `main` (or `defaultBranch`), a clone of it (`repo`, the project's primary checkout) and a second clone
 * (`other`) that moves the remote on. Returns the paths.
 */
async function world({ defaultBranch = "main" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "manta-jobbase-"));
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "--bare", "-b", defaultBranch, remote], { stdio: "pipe", env: ENV });
  const other = join(root, "other");
  execFileSync("git", ["clone", remote, other], { stdio: "pipe", env: ENV });
  git(other, "checkout", "-b", defaultBranch);
  const first = await commit(other, "a.txt", "a", "first");
  git(other, "push", "origin", defaultBranch);
  const repo = join(root, "repo");
  execFileSync("git", ["clone", remote, repo], { stdio: "pipe", env: ENV });
  return { root, remote, other, repo, first, defaultBranch, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const mergeBase = (repo, a, b) => git(repo, "merge-base", a, b);

test("a new job branches from the freshly fetched remote default branch, not from the primary checkout's old feature branch", async () => {
  const w = await world();
  try {
    // the primary checkout sits on an old feature branch with a commit of its own
    git(w.repo, "checkout", "-b", "old-feature");
    const featureCommit = await commit(w.repo, "feature.txt", "f", "feature work");
    // meanwhile the remote's default branch moved on, and this clone has not fetched it
    const tip = await commit(w.other, "b.txt", "b", "second");
    git(w.other, "push", "origin", "main");
    assert.notEqual(git(w.repo, "rev-parse", "origin/main"), tip, "precondition: the cached remote ref is stale");

    const out = await gitAddWorktree({ cwd: w.repo, name: "job-1", fromRemote: true });

    assert.equal(mergeBase(w.repo, out.branch, tip), tip, "the branch contains the remote tip");
    assert.equal(git(w.repo, "rev-parse", out.branch), tip, "and starts exactly at it");
    assert.throws(() => git(w.repo, "merge-base", "--is-ancestor", featureCommit, out.branch), "none of the feature branch's commits is in the job branch");
    assert.deepEqual({ ref: out.base.ref, sha: out.base.sha, source: out.base.source, note: out.base.note }, { ref: "origin/main", sha: tip, source: "remote-default", note: undefined });
    assert.equal(describeBase(out.base), `Based on origin/main @ ${tip.slice(0, 8)}`);
    // the primary checkout is untouched
    assert.equal(git(w.repo, "rev-parse", "--abbrev-ref", "HEAD"), "old-feature");
    assert.equal(git(w.repo, "rev-parse", "main"), w.first, "the local main branch was not moved");
  } finally {
    await w.cleanup();
  }
});

test("a repository whose default branch is develop: the job branches from origin/develop (never a hard-coded main)", async () => {
  const w = await world({ defaultBranch: "develop" });
  try {
    // a `main` exists too, with different content, but it is not the default
    git(w.other, "checkout", "-b", "main");
    await commit(w.other, "m.txt", "m", "main only");
    git(w.other, "push", "origin", "main");
    git(w.other, "checkout", "develop");
    const tip = await commit(w.other, "d.txt", "d", "develop moved");
    git(w.other, "push", "origin", "develop");

    const out = await gitAddWorktree({ cwd: w.repo, name: "job-dev", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), tip);
    assert.equal(out.base.ref, "origin/develop");
  } finally {
    await w.cleanup();
  }
});

test("local default branch ahead of the remote (unpushed commits): the job starts at the local branch and the note counts the commits", async () => {
  const w = await world();
  try {
    await commit(w.repo, "l1.txt", "1", "local one");
    const localTip = await commit(w.repo, "l2.txt", "2", "local two");
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-ahead", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), localTip, "starts at the local main, so the unpushed commits are in the job");
    assert.equal(out.base.source, "local-ahead");
    assert.equal(out.base.ref, "local main");
    assert.equal(out.base.sha, localTip);
    assert.equal(out.base.note, "local main is 2 commits ahead of origin/main (not pushed); starting there");
    assert.equal(describeBase(out.base), `Based on local main @ ${localTip.slice(0, 8)}. Note: local main is 2 commits ahead of origin/main (not pushed); starting there.`);
    assert.equal(git(w.repo, "rev-parse", "main"), localTip, "the local main branch was not moved");
  } finally {
    await w.cleanup();
  }
});

test("local default branch ahead, even when the checkout sits on another branch: the local default branch is what counts, never HEAD", async () => {
  const w = await world();
  try {
    await commit(w.repo, "l1.txt", "1", "local one");
    const localTip = git(w.repo, "rev-parse", "main");
    git(w.repo, "checkout", "-b", "old-feature");
    await commit(w.repo, "feature.txt", "f", "feature work");
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-ahead2", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), localTip);
    assert.equal(out.base.note, "local main is 1 commit ahead of origin/main (not pushed); starting there");
  } finally {
    await w.cleanup();
  }
});

test("a develop-default repository whose local develop is ahead starts at local develop", async () => {
  const w = await world({ defaultBranch: "develop" });
  try {
    const localTip = await commit(w.repo, "l1.txt", "1", "local one");
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-dev-ahead", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), localTip);
    assert.equal(out.base.ref, "local develop");
    assert.match(out.base.note, /^local develop is 1 commit ahead of origin\/develop/);
  } finally {
    await w.cleanup();
  }
});

test("local and remote default branches diverged: the job starts at the remote and the note says which local commits are left out", async () => {
  const w = await world();
  try {
    await commit(w.repo, "l1.txt", "1", "local one");
    await commit(w.repo, "l2.txt", "2", "local two");
    const tip = await commit(w.other, "b.txt", "b", "remote moved");
    git(w.other, "push", "origin", "main");
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-diverged", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), tip);
    assert.equal(out.base.source, "remote-default");
    assert.equal(out.base.ref, "origin/main");
    assert.equal(out.base.note, "local main has 2 commits not on origin/main; they are not in this job's branch");
    assert.equal(describeBase(out.base), `Based on origin/main @ ${tip.slice(0, 8)}. Note: local main has 2 commits not on origin/main; they are not in this job's branch.`);
  } finally {
    await w.cleanup();
  }
});

test("local default branch behind or equal to the remote, or absent: no note, the remote start", async () => {
  const w = await world();
  try {
    const tip = await commit(w.other, "b.txt", "b", "remote moved");
    git(w.other, "push", "origin", "main");
    const behind = await gitAddWorktree({ cwd: w.repo, name: "job-behind", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", behind.branch), tip);
    assert.equal(behind.base.note, undefined);
    git(w.repo, "checkout", "-b", "elsewhere");
    git(w.repo, "branch", "-D", "main");
    const absent = await gitAddWorktree({ cwd: w.repo, name: "job-nolocal", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", absent.branch), tip);
    assert.deepEqual({ source: absent.base.source, note: absent.base.note }, { source: "remote-default", note: undefined });
  } finally {
    await w.cleanup();
  }
});

test("without a local record of the remote's HEAD the default branch is asked of the remote (ls-remote --symref)", async () => {
  const w = await world({ defaultBranch: "develop" });
  try {
    git(w.repo, "remote", "set-head", "origin", "--delete");
    assert.throws(() => git(w.repo, "symbolic-ref", "refs/remotes/origin/HEAD"), "precondition: no local origin/HEAD");
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-ls", fromRemote: true });
    assert.equal(out.base.ref, "origin/develop");
    assert.equal(out.base.source, "remote-default");
  } finally {
    await w.cleanup();
  }
});

test("a failed fetch starts from the last fetched remote ref and says so in the first-message line", async () => {
  const w = await world();
  try {
    await commit(w.other, "b.txt", "b", "second");
    git(w.other, "push", "origin", "main");
    git(w.repo, "remote", "set-url", "origin", join(w.root, "gone.git")); // offline / lost access
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-offline", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", out.branch), w.first, "the cached origin/main, which is all there is");
    assert.equal(out.base.source, "cached-remote");
    assert.match(out.base.note, /fetching origin\/main failed/);
    const line = describeBase(out.base);
    assert.match(line, new RegExp(`^Based on origin/main @ ${w.first.slice(0, 8)}\\. Note: fetching origin/main failed`));
    assert.match(line, /may be behind/);
  } finally {
    await w.cleanup();
  }
});

test("a repository with no remote starts from the checkout's current commit and says so", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-jobbase-"));
  try {
    const repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-b", "main");
    const head = await commit(repo, "a.txt", "a", "init");
    const out = await gitAddWorktree({ cwd: repo, name: "job-local", fromRemote: true });
    assert.equal(git(repo, "rev-parse", out.branch), head);
    assert.equal(out.base.source, "local-head");
    assert.match(describeBase(out.base), /^Based on local main @ [0-9a-f]{8}\. Note: this repository has no remote/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a remote whose default branch can't be read and was never fetched falls back to the current commit, stated", async () => {
  const w = await world();
  try {
    git(w.repo, "remote", "set-head", "origin", "--delete");
    git(w.repo, "remote", "set-url", "origin", join(w.root, "gone.git"));
    const out = await gitAddWorktree({ cwd: w.repo, name: "job-blind", fromRemote: true });
    assert.equal(out.base.source, "local-head");
    assert.match(out.base.note, /couldn't read origin's default branch/);
  } finally {
    await w.cleanup();
  }
});

test("two launches at once on one repository both succeed, even with the same name", async () => {
  const w = await world();
  try {
    const tip = await commit(w.other, "b.txt", "b", "second");
    git(w.other, "push", "origin", "main");
    const [a, b, c] = await Promise.all([
      gitAddWorktree({ cwd: w.repo, name: "same", fromRemote: true }),
      gitAddWorktree({ cwd: w.repo, name: "same", fromRemote: true }),
      gitAddWorktree({ cwd: w.repo, name: "other", fromRemote: true }),
    ]);
    assert.equal(new Set([a.branch, b.branch, c.branch]).size, 3, "three distinct branches");
    for (const r of [a, b, c]) assert.equal(git(w.repo, "rev-parse", r.branch), tip);
  } finally {
    await w.cleanup();
  }
});

test("a fetch that hits a ref lock is retried once; a second failure is reported, not retried again", async () => {
  const calls = [];
  const make = (failures) => async (args) => {
    calls.push(args);
    const sub = args.find((a, i) => i > 1 && !a.startsWith("-"));
    if (sub === "remote") return { stdout: "origin\n" };
    if (sub === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n" };
    if (sub === "fetch") {
      if (failures-- > 0) throw new Error("git exited 1: error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def");
      return { stdout: "" };
    }
    if (sub === "rev-parse") return { stdout: "1111111111111111111111111111111111111111\n" };
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const ok = await resolveJobBase({ repoRoot: "/r", git: make(1), singleFlightMs: 0 });
  assert.equal(ok.source, "remote-default");
  assert.equal(calls.filter((a) => a.includes("fetch")).length, 2);

  calls.length = 0;
  const bad = await resolveJobBase({ repoRoot: "/r", git: make(5), singleFlightMs: 0 });
  assert.equal(bad.source, "cached-remote");
  assert.match(bad.note, /cannot lock ref/);
  assert.equal(calls.filter((a) => a.includes("fetch")).length, 2, "one retry only");
});

// A remote that can't be reached: every fetch / ls-remote takes a while and then fails. Records every call (args and options).
function deadRemoteGit({ symref }) {
  const calls = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const git = async (args, opts) => {
    calls.push({ args, opts });
    const sub = args.find((a, i) => i > 1 && !a.startsWith("-"));
    if (sub === "remote") return { stdout: "origin\n" };
    if (sub === "symbolic-ref") {
      if (symref) return { stdout: "refs/remotes/origin/main\n" };
      throw new Error("git exited 1: ");
    }
    if (sub === "fetch" || sub === "ls-remote") {
      await sleep(25);
      throw new Error(`git ${sub} timed out after 30s`);
    }
    if (sub === "rev-parse") return { stdout: "3333333333333333333333333333333333333333\n" };
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const count = (sub) => calls.filter((c) => c.args.includes(sub)).length;
  return { git, calls, count };
}

test("a burst of launches on a repository whose remote is dead makes one fetch attempt; all get the cached-remote result", async () => {
  const f = deadRemoteGit({ symref: true });
  const out = await Promise.all(Array.from({ length: 10 }, () => resolveJobBase({ repoRoot: "/dead1", git: f.git })));
  assert.equal(f.count("fetch"), 1, "one fetch for ten launches");
  for (const o of out) {
    assert.equal(o.source, "cached-remote");
    assert.match(o.note, /fetching origin\/main failed \(git fetch timed out after 30s\)/);
  }
});

test("with no local origin/HEAD the ls-remote probe is shared too: one probe for a burst", async () => {
  const f = deadRemoteGit({ symref: false });
  const out = await Promise.all(Array.from({ length: 10 }, () => resolveJobBase({ repoRoot: "/dead2", git: f.git })));
  assert.equal(f.count("ls-remote"), 1, "one ls-remote for ten launches");
  for (const o of out) assert.match(o.note, /couldn't read origin's default branch \(git ls-remote timed out after 30s\)/);
});

test("a launch that arrives just after a fetch finished reuses it; one that arrives after the window fetches again", async () => {
  const f = deadRemoteGit({ symref: true });
  await resolveJobBase({ repoRoot: "/dead3", git: f.git, singleFlightMs: 60 });
  await resolveJobBase({ repoRoot: "/dead3", git: f.git, singleFlightMs: 60 });
  assert.equal(f.count("fetch"), 1, "inside the window: shared");
  await new Promise((r) => setTimeout(r, 90));
  await resolveJobBase({ repoRoot: "/dead3", git: f.git, singleFlightMs: 60 });
  assert.equal(f.count("fetch"), 2, "after the window: a fresh fetch");
  await resolveJobBase({ repoRoot: "/dead4", git: f.git, singleFlightMs: 60 });
  assert.equal(f.count("fetch"), 3, "another repository is never shared");
});

test("fetch and ls-remote never wait for a credential prompt (GIT_TERMINAL_PROMPT=0)", async () => {
  const f = deadRemoteGit({ symref: false });
  await resolveJobBase({ repoRoot: "/dead5", git: f.git });
  const g = deadRemoteGit({ symref: true });
  await resolveJobBase({ repoRoot: "/dead6", git: g.git });
  const probes = [...f.calls, ...g.calls].filter((c) => c.args.includes("fetch") || c.args.includes("ls-remote"));
  assert.equal(probes.length, 2);
  for (const c of probes) assert.equal(c.opts?.env?.GIT_TERMINAL_PROMPT, "0", `git ${c.args.join(" ")}`);
});

test("the box's git runner passes a per-call env to git on top of its own", async () => {
  let seen;
  const run = createGitRunner({ execFileImpl: (cmd, args, opts, cb) => { seen = opts; cb(null, "", ""); } });
  await run(["status"], { env: { GIT_TERMINAL_PROMPT: "0" } });
  assert.equal(seen.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(seen.env.PATH, process.env.PATH, "the inherited environment is kept");
  await run(["status"]);
  assert.equal(seen.env.GIT_TERMINAL_PROMPT, process.env.GIT_TERMINAL_PROMPT, "without the option the env is unchanged");
});

// A fake git whose reads and writes take time, so two launches that are not serialised interleave: both read the branch list before either adds.
function slowGit() {
  const branches = new Set(["main"]);
  const state = { fetching: 0, maxFetching: 0, adds: [] };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const git = async (args) => {
    const sub = args.find((a, i) => i > 1 && !a.startsWith("-"));
    if (args.includes("--show-toplevel")) return { stdout: "/repos/p\n" };
    if (sub === "remote") return { stdout: "origin\n" };
    if (sub === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n" };
    if (sub === "fetch") {
      state.maxFetching = Math.max(state.maxFetching, ++state.fetching);
      await sleep(20);
      state.fetching--;
      return { stdout: "" };
    }
    if (sub === "rev-parse") return { stdout: "2222222222222222222222222222222222222222\n" };
    if (sub === "for-each-ref") { const now = [...branches].join("\n"); await sleep(10); return { stdout: now }; }
    if (sub === "worktree") {
      const branch = args[args.indexOf("-b") + 1];
      await sleep(10);
      if (branches.has(branch)) throw new Error(`git exited 128: fatal: a branch named '${branch}' already exists`);
      branches.add(branch);
      state.adds.push(branch);
      return { stdout: "" };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  return { git, state };
}

test("concurrent launches on one repository: the branch names are chosen one at a time, and the fetches never overlap", async () => {
  const { git, state } = slowGit();
  const out = await Promise.all([1, 2, 3].map(() => gitAddWorktree({ cwd: "/repos/p", name: "same", fromRemote: true }, { git })));
  assert.equal(new Set(out.map((o) => o.branch)).size, 3, "three distinct branches, no 'already exists'");
  assert.equal(state.maxFetching, 1, "never two fetches of one repository at once");
});

test("an explicit base is honoured: a local branch (another job's), a remote branch, a commit", async () => {
  const w = await world();
  try {
    // another job's branch: local only, ahead of main
    git(w.repo, "checkout", "-b", "stack-me");
    const stacked = await commit(w.repo, "s.txt", "s", "stacked work");
    git(w.repo, "checkout", "main");
    const local = await gitAddWorktree({ cwd: w.repo, name: "job-stack", base: "stack-me", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", local.branch), stacked);
    assert.equal(local.base.source, "explicit");
    assert.equal(describeBase(local.base), `Based on stack-me @ ${stacked.slice(0, 8)}`);

    // a branch that exists only on the remote, and moved since the last fetch
    git(w.other, "checkout", "-b", "release");
    const rel = await commit(w.other, "r.txt", "r", "release work");
    git(w.other, "push", "origin", "release");
    const remote = await gitAddWorktree({ cwd: w.repo, name: "job-rel", base: "origin/release", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", remote.branch), rel);
    const bare = await gitAddWorktree({ cwd: w.repo, name: "job-rel2", base: "release", fromRemote: true });
    assert.equal(git(w.repo, "rev-parse", bare.branch), rel);

    // a commit
    const sha = await gitAddWorktree({ cwd: w.repo, name: "job-sha", base: w.first });
    assert.equal(git(w.repo, "rev-parse", sha.branch), w.first);
  } finally {
    await w.cleanup();
  }
});

test("an explicit base that names nothing (or looks like an option) is refused, and no worktree is made", async () => {
  const w = await world();
  try {
    for (const base of ["no-such-branch", "--orphan", "a..b", "x y"]) {
      await assert.rejects(gitAddWorktree({ cwd: w.repo, name: "job-bad", base, fromRemote: true }), (e) => e.code === "BASE_NOT_FOUND" && /base ".*"/.test(e.message));
    }
    assert.equal(git(w.repo, "worktree", "list").split("\n").length, 1);
    assert.equal(git(w.repo, "branch", "--list", "job-bad"), "");
  } finally {
    await w.cleanup();
  }
});

test("without fromRemote or base a worktree still branches from the checkout's HEAD (the renderer's own new-session worktrees)", async () => {
  const w = await world();
  try {
    git(w.repo, "checkout", "-b", "old-feature");
    const featureCommit = await commit(w.repo, "feature.txt", "f", "feature work");
    const out = await gitAddWorktree({ cwd: w.repo, name: "plain" });
    assert.equal(out.base, undefined);
    assert.equal(git(w.repo, "rev-parse", out.branch), featureCommit);
  } finally {
    await w.cleanup();
  }
});

test("serialised: work under one key runs one at a time in order; a failure does not block the next", async () => {
  const order = [];
  const slow = serialised("k", async () => { order.push("a-start"); await new Promise((r) => setTimeout(r, 30)); order.push("a-end"); throw new Error("boom"); });
  const next = serialised("k", async () => { order.push("b"); return 7; });
  const other = serialised("other", async () => { order.push("o"); });
  await assert.rejects(slow, /boom/);
  assert.equal(await next, 7);
  await other;
  assert.deepEqual(order.filter((x) => x !== "o"), ["a-start", "a-end", "b"]);
  assert.ok(order.indexOf("o") < order.indexOf("a-end"), "another key is not held up");
});

test("describeBase is empty without a base, so a job with no worktree opens with nothing extra", () => {
  assert.equal(describeBase(null), "");
  assert.equal(describeBase({}), "");
});

// (the shared runner is the one the box uses: a smoke check that the module works through it, not through the test's own git)
test("resolveJobBase works through the box's own git runner", async () => {
  const w = await world();
  try {
    const out = await resolveJobBase({ repoRoot: w.repo, git: gitRun });
    assert.equal(out.sha, w.first);
  } finally {
    await w.cleanup();
  }
});
