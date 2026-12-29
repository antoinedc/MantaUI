// Writing files stays in the project (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 4). Real folders,
// real git repositories and worktrees; which project a session works on is a stand-in for agents.projectScope (its own tests:
// agentsProjectScope.test.mjs). Expected values come from the brief: another real project's folder, its worktrees and Manta's own folders
// are refused; the chat's own project and every other place are not.
import { hiddenRoot } from "../shared/paths.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rename, rm, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createProjectLock, matchProjectLockPath, projectLockResponse } from "./projectLock.mjs";
import { scopeRefusal, SCOPE_UNREADABLE } from "./projectScope.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
const CHAT = "ses_own";
const firstCommit = (path) => String(git(path, "rev-list", "--max-parents=0", "HEAD")).trim();

async function repo(path) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "commit", "-q", "--allow-empty", "-m", `first of ${path}`); // two repositories never share a first commit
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
  const resolver = createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home: w.home });
  const registry = createProjectRegistry({ resolver, load: async () => emptyRegistry(), save: async () => {} });
  w.lock = createProjectLock({
    rootCommitOf: (folder) => registry.rootCommitOf(folder),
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

test("a moved secret file and the saved answer, in the folder beside the home, are Manta's (#997)", () =>
  withWorld(async (w) => {
    const hidden = hiddenRoot(w.home);
    await mkdir(join(hidden, ".manta"), { recursive: true });
    await writeFile(join(hidden, ".manta", "auth.json"), "{}");
    await symlink(join(hidden, ".manta", "auth.json"), join(w.manta, "auth.json"));
    assert.equal(await w.check(join(w.manta, "auth.json")), refused("Manta"));
    assert.equal(await w.check(join(hidden, "secret-access.json")), refused("Manta"));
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

test("a second clone swapped for a link to another project is not the chat's own: its first commit differs", () =>
  withWorld(async (w) => {
    const clone = join(w.base, "own-again");
    git(w.base, "clone", "-q", w.own, clone);
    w.records[0].paths.push(clone);
    w.records[0].rootCommit = firstCommit(w.own);
    assert.equal(await w.check(join(clone, "a.txt")), null);
    await rm(clone, { recursive: true });
    await symlink(w.other, clone);
    for (const path of [join(clone, "a.txt"), join(w.other, "a.txt"), join(w.otherTree, "a.txt")]) assert.equal(await w.check(path), refused("other"), path);
    assert.equal(await w.check(join(w.own, "a.txt")), null);
  }));

test("the chat's own folder wins when it sits inside another project", () =>
  withWorld(async (w) => {
    const nested = await repo(join(w.other, "nested"));
    w.records[0].paths = [nested];
    w.records[0].rootCommit = firstCommit(nested);
    assert.equal(await w.check(join(nested, "a.txt")), null);
    assert.equal(await w.check(join(w.other, "a.txt")), refused("other"));
  }));

test("the home folder is never locked, even when another project is recorded there", () =>
  withWorld(async (w) => {
    w.records[1].paths = [w.home];
    assert.equal(await w.check(join(w.home, "notes.md")), null);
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
    const broken = createProjectLock({ scope: async () => w.reach, realProjects: async () => { throw new Error("store down"); }, projects: async () => w.records, sessionDirectory: async () => w.own, home: w.home });
    await assert.rejects(() => broken.checkWrite(CHAT, [join(w.own, "a")]), /store down/);
  }));

test("the route answers its own path only, and needs a session and paths", () =>
  withWorld(async (w) => {
    assert.deepEqual(matchProjectLockPath("/api/agent/write-check"), { action: "write-check" });
    assert.equal(matchProjectLockPath("/api/agent/merge"), null);
    assert.deepEqual(await projectLockResponse("write-check", { sessionID: CHAT, paths: [join(w.other, "a")] }, w.lock), { status: 200, body: { refuse: refused("other") } });
    assert.equal((await projectLockResponse("write-check", { paths: ["a"] }, w.lock)).status, 400);
    assert.equal((await projectLockResponse("write-check", { sessionID: CHAT, paths: [] }, w.lock)).status, 400);
  }));
