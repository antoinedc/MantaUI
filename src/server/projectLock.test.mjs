// Writing files stays in the project (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 4). Real folders,
// real git repositories and worktrees; which project a session works on is a stand-in for agents.projectScope (its own tests:
// agentsProjectScope.test.mjs). Expected values come from the brief: another real project's folder, its worktrees and Manta's own folders
// are refused; the chat's own project and every other place are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rename, rm, realpath, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createProjectLock, matchProjectLockPath, projectLockResponse } from "./projectLock.mjs";
import { scopeRefusal, SCOPE_UNREADABLE } from "./projectScope.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
const CHAT = "ses_own";

async function repo(path) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "commit", "-q", "--allow-empty", "-m", "first");
  return path;
}

async function withWorld(fn) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "project-lock-")));
  const w = { base, home: join(base, "home") };
  const work = join(w.home, "projects");
  w.own = await repo(join(work, "own"));
  w.other = await repo(join(work, "other"));
  w.otherTree = join(work, "other-fix");
  git(w.other, "worktree", "add", "-q", "-b", "fix", w.otherTree);
  w.ownTree = join(work, "own-fix");
  git(w.own, "worktree", "add", "-q", "-b", "fix", w.ownTree);
  w.quiet = await repo(join(work, "quiet")); // listed, but not a real project
  w.manta = join(w.home, ".manta");
  await mkdir(join(w.manta, "state"), { recursive: true });
  await mkdir(join(w.home, ".config", "opencode"), { recursive: true });
  w.records = [
    { slug: "own-1", canonicalId: "github.com/a/own", paths: [w.own] },
    { slug: "other-1", canonicalId: "github.com/a/other", paths: [w.other] },
    { slug: "quiet-1", canonicalId: "path:quiet", paths: [w.quiet] },
    { slug: "box-1", canonicalId: "box", paths: [w.home] },
  ];
  w.real = ["own-1", "other-1", "box-1"];
  w.reach = { kind: "project", project: "own-1", name: "own" };
  w.directory = w.own;
  w.policyDir = join(base, "policies");
  w.clock = Date.now();
  w.lock = createProjectLock({
    policyDir: w.policyDir,
    scratch: [], // the test world itself sits in the temp dir
    now: () => w.clock,
    scope: async () => w.reach,
    realProjects: async () => w.records.map((r) => ({ slug: r.slug, name: r.slug.replace("-1", ""), real: w.real.includes(r.slug) })),
    projects: async () => w.records,
    sessionDirectory: async () => w.directory,
    home: w.home,
  });
  w.check = (...paths) => w.lock.checkWrite(CHAT, paths);
  try {
    await fn(w);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
const refused = (name) => scopeRefusal("own", name, "written");

test("a write into another real project, its worktree or Manta's folders is refused, in words", () =>
  withWorld(async (w) => {
    assert.equal(await w.check(join(w.other, "a.txt")), refused("other"));
    assert.equal(await w.check(join(w.otherTree, "src", "new", "a.txt")), refused("other"));
    assert.equal(await w.check(join(w.manta, "state", "x.json")), refused("Manta"));
    assert.equal(await w.check(join(w.home, ".config", "opencode", "opencode.jsonc")), refused("Manta"));
    assert.equal(await w.check(join(w.own, "a.txt"), join(w.other, "a.txt")), refused("other"), "one bad file of several");
  }));

test("its own project, its worktree, shared places and a project that isn't real stay writable", () =>
  withWorld(async (w) => {
    for (const path of [join(w.own, "a.txt"), join(w.ownTree, "a.txt"), join(w.quiet, "a.txt"), join(w.base, "tmp.txt"), join(w.home, "notes.md"), join(w.home, ".local", "bin", "x"), "a.txt", "src/b.txt"]) {
      assert.equal(await w.check(path), null, path);
    }
  }));

test("relative paths, `~`, `..` and links are followed to where the write lands, also a link to a file not there yet", () =>
  withWorld(async (w) => {
    await symlink(w.other, join(w.own, "link"));
    await symlink(join(w.other, "not-there-yet"), join(w.own, "dangling"));
    for (const path of ["../other/a.txt", "~/projects/other/a.txt", "link/a.txt", "dangling", `${w.own}/link/deep/er.txt`]) {
      assert.equal(await w.check(path), refused("other"), path);
    }
    assert.equal(await w.check("~/.manta/state/x"), refused("Manta"));
  }));

test("a project moved to another disk with a link left behind is still one project", () =>
  withWorld(async (w) => {
    const disk = join(w.base, "disk2");
    await mkdir(disk);
    await rename(w.own, join(disk, "own"));
    await symlink(join(disk, "own"), w.own);
    assert.equal(await w.check("a.txt", join(disk, "own", "b.txt")), null);
    await rename(w.other, join(disk, "other"));
    await symlink(join(disk, "other"), w.other);
    assert.equal(await w.check(join(disk, "other", "a.txt")), refused("other"));
  }));

test("Manta's own conversation writes anywhere; a project that can't be told writes nothing", () =>
  withWorld(async (w) => {
    w.reach = { kind: "all" };
    assert.equal(await w.check(join(w.other, "a.txt"), join(w.manta, "x")), null);
    w.reach = { kind: "unreadable", error: SCOPE_UNREADABLE };
    assert.equal(await w.check(join(w.own, "a.txt")), SCOPE_UNREADABLE);
  }));

test("what can't be read is an error, never an allowed write", () =>
  withWorld(async (w) => {
    w.directory = "";
    await assert.rejects(() => w.check("a.txt"));
    const broken = createProjectLock({ scratch: [], policyDir: w.policyDir, scope: async () => w.reach, realProjects: async () => { throw new Error("store down"); }, projects: async () => w.records, sessionDirectory: async () => w.own, home: w.home });
    await assert.rejects(() => broken.checkWrite(CHAT, [join(w.own, "a")]), /store down/);
  }));

test("the route answers its own path only, and needs a session and paths", () =>
  withWorld(async (w) => {
    assert.deepEqual(matchProjectLockPath("/api/agent/write-check"), { action: "write-check" });
    assert.deepEqual(matchProjectLockPath("/api/agent/shell-lock"), { action: "shell-lock" });
    assert.equal(matchProjectLockPath("/api/agent/merge"), null);
    assert.deepEqual(await projectLockResponse("write-check", { sessionID: CHAT, paths: [join(w.other, "a")] }, w.lock), { status: 200, body: { refuse: refused("other") } });
    assert.equal((await projectLockResponse("write-check", { paths: ["a"] }, w.lock)).status, 400);
    assert.equal((await projectLockResponse("write-check", { sessionID: CHAT, paths: [] }, w.lock)).status, 400);
  }));

const policy = async (w) => (await readFile(join(w.policyDir, CHAT), "utf8")).trim().split("\n").sort();

test("the shell's policy: other real projects, their worktrees and Manta's folders protected; own folders and where a worktree can be removed named", () =>
  withWorld(async (w) => {
    const answer = await w.lock.shellLock(CHAT);
    assert.equal(answer.locked, true);
    const work = join(w.home, "projects");
    assert.deepEqual(await policy(w), [`own ${w.own}`, `own ${w.ownTree}`, `protect ${join(w.home, ".config", "opencode")}`, `protect ${w.manta}`, `protect ${w.other}`, `protect ${w.otherTree}`, `removable ${work}`].sort());
    for (const dir of [work, w.home, join(w.home, ".config")]) assert.ok(answer.beside.includes(dir), dir);
    assert.ok(!answer.protect.includes(w.own));
  }));

test("a protected folder created or removed between two commands is in the next policy", () =>
  withWorld(async (w) => {
    await w.lock.shellLock(CHAT);
    const added = await repo(join(w.home, "projects", "added"));
    w.records.push({ slug: "added-1", canonicalId: "github.com/a/added", paths: [added] });
    w.real.push("added-1");
    w.clock += 6 * 60_000; // past the reuse: the next command waits for a fresh plan
    await w.lock.shellLock(CHAT);
    assert.ok((await policy(w)).includes(`protect ${added}`));
    await rm(added, { recursive: true });
    w.clock += 6 * 60_000;
    await w.lock.shellLock(CHAT);
    assert.ok(!(await policy(w)).includes(`protect ${added}`));
  }));

test("Manta's own conversation gets no policy; a project that can't be told keeps the last one, else every real project is protected", () =>
  withWorld(async (w) => {
    w.reach = { kind: "unreadable", error: SCOPE_UNREADABLE };
    await w.lock.shellLock(CHAT);
    assert.ok((await policy(w)).includes(`protect ${w.own}`), "with nothing to go on, its own folder is protected too");
    w.reach = { kind: "project", project: "own-1", name: "own" };
    w.clock += 6 * 60_000;
    await w.lock.shellLock(CHAT);
    w.reach = { kind: "unreadable", error: SCOPE_UNREADABLE };
    w.clock += 6 * 60_000;
    await w.lock.shellLock(CHAT);
    assert.ok((await policy(w)).includes(`own ${w.own}`));
    w.reach = { kind: "all" };
    w.clock += 6 * 60_000;
    assert.deepEqual(await w.lock.shellLock(CHAT), { locked: false });
    assert.deepEqual(await readdir(w.policyDir), []);
  }));

test("the folder all the checkouts sit in, listed as a project, is not protected; neither is a task's folder in the temp dir", () =>
  withWorld(async (w) => {
    const work = join(w.home, "projects");
    w.records.push({ slug: "work-1", canonicalId: `path:${work}`, paths: [work] });
    w.real.push("work-1");
    assert.equal(await w.check(join(work, "shared-notes.md"), join(w.own, "a")), null);
    assert.equal(await w.check(join(w.other, "a")), refused("other"));
    const scratch = createProjectLock({ scope: async () => w.reach, realProjects: async () => [{ slug: "other-1", name: "other", real: true }], projects: async () => w.records, sessionDirectory: async () => w.own, home: w.home, policyDir: w.policyDir, scratch: [w.base] });
    assert.equal(await scratch.checkWrite(CHAT, [join(w.other, "a")]), null);
  }));

test("policies of sessions that ran nothing for a day are dropped", () =>
  withWorld(async (w) => {
    await w.lock.shellLock(CHAT);
    await w.lock.sweep();
    assert.deepEqual(await readdir(w.policyDir), [CHAT]);
    await utimes(join(w.policyDir, CHAT), new Date(w.clock - 25 * 3_600_000), new Date(w.clock - 25 * 3_600_000));
    await w.lock.sweep();
    assert.deepEqual(await readdir(w.policyDir), []);
  }));

test("a plan just made is reused as it is; an older one answers at once and is remade behind the command", () =>
  withWorld(async (w) => {
    let reads = 0;
    const lock = createProjectLock({ scope: async () => ((reads += 1), w.reach), realProjects: async () => [], projects: async () => w.records, sessionDirectory: async () => w.own, home: w.home, policyDir: w.policyDir, scratch: [], now: () => w.clock });
    for (let i = 0; i < 5; i++) await lock.shellLock(CHAT);
    assert.equal(reads, 1);
    w.clock += 31_000;
    await lock.shellLock(CHAT);
    assert.equal(reads, 2);
    await lock.settled();
  }));
