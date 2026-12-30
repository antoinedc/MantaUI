import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGit } from "./git.mjs";
import { commit, git, makeRemote, serveGit } from "./testServer.mjs";

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "manta-worker-git-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** A server-side repository, its bundle endpoints, and a machine's git on an empty clone (or one seeded at `seed`). */
function setup(t, { seedAt } = {}) {
  const root = tmp(t);
  const remote = makeRemote(join(root, "remote"));
  const served = serveGit(remote);
  const repo = join(root, "machine", "repo");
  if (seedAt) execFileSync("git", ["clone", "-q", "--no-local", remote.dir, repo]);
  const machine = createGit({ repo, api: served.api, tmp: join(root, "tmp") });
  return { root, remote, served, repo, machine };
}
const workdir = (baseSha, branch = "manta/job-1") => ({ source: "bundle", branch, baseSha });
const run = { jobId: "job-1", attempt: 1 };

/** A machine whose task is checked out: what `deliver` is called with. */
async function checkedOut(t) {
  const world = setup(t);
  const base = world.remote.head();
  const { path } = await world.machine.checkout({ ...run, workdir: workdir(base) });
  return { ...world, base, args: { ...run, path, branch: "manta/job-1", baseSha: base } };
}

test("checkout: the base commit missing is fetched as a bundle and checked out on the run's branch", async (t) => {
  const { remote, served, repo, machine } = setup(t);
  const out = await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  assert.deepEqual(out, { path: repo, baseSha: remote.head() });
  assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "manta/job-1");
  assert.equal(git(repo, "rev-parse", "HEAD"), remote.head());
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "one\n");
  assert.equal(served.baseRequests.length, 1);
});

test("checkout: a base commit the clone already has asks for nothing", async (t) => {
  const { remote, served, machine, repo } = setup(t, { seedAt: true });
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  assert.equal(git(repo, "rev-parse", "HEAD"), remote.head());
  assert.equal(served.baseRequests.length, 0);
});

test("checkout: a clone 200 commits behind asks with what it has and is brought up", async (t) => {
  const { remote, served, machine, repo } = setup(t, { seedAt: true });
  const old = remote.head();
  for (let i = 0; i < 200; i++) remote.commit(`n${i}.txt`, `${i}\n`);
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  assert.equal(git(repo, "rev-parse", "HEAD"), remote.head());
  assert.ok(served.baseRequests[0].have.includes(old), "the machine says what it has");
});

test("checkout: no remote of the clone has an address that works", async (t) => {
  const { remote, machine, repo } = setup(t, { seedAt: true });
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  assert.throws(() => execFileSync("git", ["-C", repo, "ls-remote", "origin"], { stdio: "pipe" }));
  assert.doesNotMatch(git(repo, "remote", "-v"), new RegExp(remote.dir));
});

test("checkout: run twice keeps the commits made since, and uncommitted edits", async (t) => {
  const { remote, machine, repo } = setup(t);
  const base = remote.head();
  await machine.checkout({ ...run, workdir: workdir(base) });
  const made = commit(repo, "work.txt", "w\n");
  writeFileSync(join(repo, "scratch.txt"), "not committed\n");
  await machine.checkout({ ...run, workdir: workdir(base) });
  assert.equal(git(repo, "rev-parse", "HEAD"), made);
  assert.equal(readFileSync(join(repo, "scratch.txt"), "utf8"), "not committed\n");
});

test("checkout: a branch that no longer contains the base is reported, not forced", async (t) => {
  const { remote, machine, repo } = setup(t);
  const base = remote.head();
  await machine.checkout({ ...run, workdir: workdir(base) });
  const mine = commit(repo, "work.txt", "w\n");
  const newBase = remote.commit("other.txt", "o\n");
  await assert.rejects(machine.checkout({ ...run, workdir: workdir(newBase) }), (e) => e.code === "rewritten");
  assert.equal(git(repo, "rev-parse", "manta/job-1"), mine);
});

test("checkout: commits in the clone are made as the run's author", async (t) => {
  const { remote, machine, repo } = setup(t);
  await machine.checkout({ ...run, workdir: { ...workdir(remote.head()), author: { name: "-Ada Box", email: "ada@example.invalid" } } });
  writeFileSync(join(repo, "a.txt"), "a\n");
  const bare = { PATH: process.env.PATH, HOME: join(repo, "..") }; // no identity but the clone's own
  execFileSync("git", ["-C", repo, "add", "a.txt"], { env: bare });
  execFileSync("git", ["-C", repo, "commit", "-qm", "a"], { env: bare });
  assert.equal(git(repo, "log", "-1", "--format=%an <%ae> / %cn <%ce>"), "-Ada Box <ada@example.invalid> / -Ada Box <ada@example.invalid>");
});

test("checkout: only the bundle source; anything else fails loudly", async (t) => {
  const { machine } = setup(t);
  await assert.rejects(machine.checkout({ ...run, workdir: { source: "remote", repoUrl: "https://x/y.git" } }), /bundle/);
  await assert.rejects(machine.checkout({ ...run, workdir: workdir("a".repeat(40), "-evil") }), /branch/);
  await assert.rejects(machine.checkout({ ...run, workdir: workdir("HEAD") }), /commit/);
});

test("checkout: submodules and LFS pointers check out with no network login", async (t) => {
  const { root, remote, machine, repo } = setup(t);
  const sub = makeRemote(join(root, "sub"));
  // a submodule whose address needs a login, and a pointer file whose filter would download
  writeFileSync(join(remote.dir, ".gitmodules"), '[submodule "lib"]\n\tpath = lib\n\turl = https://login.invalid/private.git\n');
  git(remote.dir, "update-index", "--add", "--cacheinfo", `160000,${sub.head()},lib`);
  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "0".repeat(64) + "\nsize 12\n";
  writeFileSync(join(remote.dir, ".gitattributes"), "*.bin filter=lfs -text\n");
  writeFileSync(join(remote.dir, "asset.bin"), pointer);
  git(remote.dir, "add", ".gitmodules", ".gitattributes", "asset.bin");
  git(remote.dir, "commit", "-qm", "sub and lfs");
  // the machine has LFS installed: a required filter whose download fails
  const global = join(root, "gitconfig");
  writeFileSync(global, '[filter "lfs"]\n\tsmudge = false\n\tprocess = false\n\trequired = true\n[submodule]\n\trecurse = true\n');
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = global;
  t.after(() => (before === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = before)));

  await machine.checkout({ ...run, workdir: workdir(remote.head()) });

  assert.equal(readFileSync(join(repo, "asset.bin"), "utf8"), pointer);
  assert.equal(existsSync(join(repo, "lib", "README.md")), false);
});

test("deliver: nothing new uploads nothing; new commits go up once, twice is once", async (t) => {
  const { remote, served, machine, repo, base, args } = await checkedOut(t);
  assert.deepEqual(await machine.deliver(args), { headSha: base, commits: 0, delivered: true });
  assert.equal(served.uploads.length, 0);

  commit(repo, "a.txt", "a\n");
  const head = commit(repo, "b.txt", "b\n");
  writeFileSync(join(repo, "dirty.txt"), "never committed by the daemon\n");
  assert.deepEqual(await machine.deliver(args), { headSha: head, commits: 2, delivered: true });
  assert.deepEqual(await machine.deliver(args), { headSha: head, commits: 2, delivered: true });
  assert.equal(served.uploads.length, 1);
  assert.equal(git(remote.dir, "rev-parse", "refs/heads/manta/job-1"), head);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
});

test("deliver: a rewritten branch is sent, and the box's branch follows it", async (t) => {
  const { remote, served, machine, repo, args } = await checkedOut(t);
  const first = commit(repo, "a.txt", "a\n");
  await machine.deliver(args);
  git(repo, "commit", "--amend", "-qm", "rewritten");
  const amended = git(repo, "rev-parse", "HEAD");
  assert.notEqual(amended, first);
  assert.deepEqual(await machine.deliver(args), { headSha: amended, commits: 1, delivered: true });
  assert.equal(served.uploads.length, 2);
  assert.equal(git(remote.dir, "rev-parse", "refs/heads/manta/job-1"), amended);
});

test("deliver: a reset to the base after a delivery is sent; the box's branch moves to the base", async (t) => {
  const { remote, served, machine, repo, base, args } = await checkedOut(t);
  commit(repo, "a.txt", "a\n");
  await machine.deliver(args);
  git(repo, "reset", "-q", "--hard", base);
  assert.deepEqual(await machine.deliver(args), { headSha: base, commits: 0, delivered: true });
  assert.equal(served.uploadAttempts, 2);
  assert.equal(git(remote.dir, "rev-parse", "refs/heads/manta/job-1"), base);
});

test("deliver: a refusal from the box carries the server's sentence", async (t) => {
  const { machine, repo, args } = await checkedOut(t);
  git(repo, "checkout", "-q", "--orphan", "elsewhere");
  git(repo, "commit", "-qm", "unrelated");
  git(repo, "branch", "-f", "manta/job-1", "elsewhere");
  await assert.rejects(machine.deliver(args), { message: "These commits share no history with the commit the task started from." });
});

test("deliver: an upload that fails says so and is tried again by the next call", async (t) => {
  const { remote, served, machine, repo, base, args } = await checkedOut(t);
  const head = commit(repo, "a.txt", "a\n");
  served.failUploads = 503;
  assert.deepEqual(await machine.deliver(args), { headSha: head, commits: 1, delivered: false });
  served.failUploads = 0;
  assert.equal((await machine.deliver(args)).delivered, true);
});

test("deliver: an upload that is called off ends at once, and the next git operation runs", async (t) => {
  const { served, root, repo, args } = await checkedOut(t);
  commit(repo, "a.txt", "a\n");
  let started;
  const begun = new Promise((r) => (started = r));
  // a box that takes the upload and never answers
  const api = (path, init) =>
    init?.method === "PUT"
      ? new Promise((_, fail) => (started(), init.signal?.addEventListener("abort", () => fail(new Error("aborted")))))
      : served.api(path, init);
  const stuck = createGit({ repo, api, tmp: join(root, "tmp") });
  const off = new AbortController();
  const delivery = stuck.deliver({ ...args, signal: off.signal });
  await begun;
  off.abort();
  assert.equal((await delivery).delivered, false);
  assert.deepEqual(await stuck.stranded(args), []);
});

test("deliver: only the task's own branch leaves the machine, whatever is checked out", async (t) => {
  const { remote, served, machine, repo, base, args } = await checkedOut(t);
  const nothing = { headSha: base, commits: 0, delivered: true };
  git(repo, "checkout", "-q", "--orphan", "without-the-base");
  git(repo, "commit", "-qm", "unrelated");
  assert.deepEqual(await machine.deliver(args), nothing);
  git(repo, "checkout", "-q", "-b", "review", base);
  commit(repo, "theirs.txt", "t\n");
  assert.deepEqual(await machine.deliver(args), nothing);
  git(repo, "checkout", "-q", "--detach");
  commit(repo, "loose.txt", "l\n");
  assert.deepEqual(await machine.deliver(args), nothing);
  assert.equal(served.uploadAttempts, 0);
  git(repo, "checkout", "-q", "manta/job-1");
  const report = commit(repo, "report.txt", "r\n");
  git(repo, "checkout", "-q", "review"); // what is checked out when it is sent doesn't matter
  assert.deepEqual(await machine.deliver(args), { headSha: report, commits: 1, delivered: true });
  assert.equal(git(remote.dir, "rev-parse", "refs/heads/manta/job-1"), report);
});

test("deliver: a task branch that is gone is said, nothing else is sent in its place", async (t) => {
  const { served, machine, repo, args } = await checkedOut(t);
  git(repo, "branch", "-m", "renamed");
  commit(repo, "a.txt", "a\n");
  await assert.rejects(machine.deliver(args), { message: "the task's branch manta/job-1 no longer exists; nothing was sent" });
  assert.equal(served.uploadAttempts, 0);
});

test("stranded: commits on another branch or a detached HEAD are named; what was fetched or delivered is not; a next round keeps them", async (t) => {
  const { remote, machine, repo, base, args } = await checkedOut(t);
  commit(repo, "report.txt", "r\n");
  await machine.deliver(args);
  git(remote.dir, "checkout", "-q", "-b", "task/other");
  remote.commit("other.txt", "o\n");
  git(remote.dir, "checkout", "-q", "main");
  const { copyPath } = await machine.fetchCopy({ ...run, branch: "task/other" });
  git(repo, "fetch", "-q", copyPath, "task/other");
  git(repo, "checkout", "-q", "-b", "scratch", "FETCH_HEAD"); // a local name for what was fetched
  assert.deepEqual(await machine.stranded(args), []);
  commit(repo, "mine.txt", "m\n");
  git(repo, "checkout", "-q", "--detach");
  assert.deepEqual(await machine.stranded(args), ["1 commit on branch scratch"]);
  commit(repo, "loose.txt", "l\n");
  const loose = git(repo, "rev-parse", "HEAD");
  assert.deepEqual(await machine.stranded(args), ["1 commit on branch scratch", "1 commit on a detached HEAD"]);
  await machine.checkout({ ...run, workdir: workdir(base) });
  assert.equal(git(repo, "rev-parse", `manta-left-${loose.slice(0, 10)}`), loose);
  assert.equal((await machine.stranded(args)).length, 2);
});

test("stranded: stash entries are work that is on no branch", async (t) => {
  const { machine, repo, args } = await checkedOut(t);
  assert.deepEqual(await machine.stranded(args), []);
  writeFileSync(join(repo, "README.md"), "edited\n");
  git(repo, "-c", "user.name=w", "-c", "user.email=w@example.com", "stash", "-q");
  assert.deepEqual(await machine.stranded(args), ["1 stash entry"]);
  writeFileSync(join(repo, "new.txt"), "new\n");
  git(repo, "-c", "user.name=w", "-c", "user.email=w@example.com", "stash", "-q", "-u");
  assert.deepEqual(await machine.stranded(args), ["2 stash entries"]);
});

/** The agent's own repository, brought up to the copy. */
function agentFetch(root, repo, copyPath) {
  const agent = join(root, "agent");
  if (!existsSync(agent)) execFileSync("git", ["clone", "-q", "--no-local", repo, agent]);
  git(agent, "fetch", "-q", copyPath, "+refs/heads/*:refs/remotes/origin/*");
  return (branch) => git(agent, "rev-parse", `origin/${branch}`);
}

test("fetchCopy: the agent gets the remote's branches from a local bare copy, no login", async (t) => {
  const { root, remote, served, machine, repo } = setup(t, { seedAt: true });
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  const moved = remote.commit("later.txt", "l\n");
  const r = await machine.fetchCopy(run);
  assert.deepEqual(r.updated, ["refs/heads/main"]);
  assert.equal(agentFetch(root, repo, r.copyPath)("main"), moved);
  assert.equal(served.latestRequests.length, 1, "asked on the route that has the forge's present heads");
  assert.equal(served.baseRequests.length, 0);
  assert.deepEqual((await machine.fetchCopy(run)).updated, []);
});

test("fetchCopy: main moved to a commit the machine already has: nothing to send, and the branch still moves", async (t) => {
  const { root, remote, machine, repo } = setup(t);
  const base = remote.head();
  const { path } = await machine.checkout({ ...run, workdir: workdir(base) });
  await machine.fetchCopy(run);
  const mine = commit(repo, "work.txt", "w\n");
  await machine.deliver({ ...run, path, branch: "manta/job-1", baseSha: base });
  git(remote.dir, "reset", "-q", "--hard", mine); // the run's branch is merged
  const r = await machine.fetchCopy(run);
  assert.deepEqual(r.updated, ["refs/heads/main", "refs/heads/manta/job-1"]);
  assert.equal(agentFetch(root, repo, r.copyPath)("main"), mine);
});

test("fetchCopy with a branch: the copy holds it, says when the box's won; an unknown one is refused and the next fetch works", async (t) => {
  const { root, remote, served, machine, repo } = setup(t, { seedAt: true });
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  git(remote.dir, "checkout", "-q", "-b", "task/other");
  const tip = remote.commit("other.txt", "o\n");
  git(remote.dir, "checkout", "-q", "main");
  const r = await machine.fetchCopy({ ...run, branch: "task/other" });
  assert.equal(served.latestRequests.at(-1).asked, "task/other");
  assert.equal(agentFetch(root, repo, r.copyPath)("task/other"), tip);
  assert.equal(r.note, undefined);
  served.branchDiffers = true;
  assert.equal((await machine.fetchCopy({ ...run, branch: "task/other" })).note, "task/other differs between Manta's box and the forge: this is the box's.");
  await assert.rejects(machine.fetchCopy({ ...run, branch: "nope" }), { message: 'There is no branch "nope".' });
  assert.deepEqual((await machine.fetchCopy(run)).updated, []);
  assert.equal("asked" in served.latestRequests.at(-1), false);
  // a server from before `branch` answers without it
  served.refsHeader = `${remote.head()}=refs%2Fheads%2Fmain`;
  await assert.rejects(machine.fetchCopy({ ...run, branch: "task/other" }), /did not send branch task\/other/);
});

test("fetchCopy: no usable positions, or a commit that never came, is an error, not an old copy", async (t) => {
  const { remote, served, machine } = setup(t, { seedAt: true });
  await machine.checkout({ ...run, workdir: workdir(remote.head()) });
  for (const [header, why] of [["", /positions/], ["nonsense", /positions/], [`${"a".repeat(40)}=refs%2Fheads%2Fmain`, /commit/]]) {
    served.refsHeader = header;
    await assert.rejects(machine.fetchCopy(run), why, header);
  }
});
