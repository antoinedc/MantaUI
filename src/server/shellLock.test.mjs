// The shell's write lock on a REAL kernel: the launcher is compiled here, the policy is written by projectLock.mjs for real folders and git
// repositories, and every expectation is a real command's effect (fix design 2026-12-22 brief 4 and its probe,
// docs/reviews/evidence/2026-12-22-project-scope/). Skipped where there is no compiler or no usable Landlock; CI's Ubuntu runner has both.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProjectLock } from "./projectLock.mjs";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "shell-lock", "shell-lock.c");
const CHAT = "ses_own";

let build = null;
let launcher = null;
let unusable = null; // the launcher built on a kernel that can't apply the lock
let why = "";
before(async () => {
  build = await mkdtemp(join(tmpdir(), "shell-lock-build-"));
  if (process.platform !== "linux") return void (why = "Landlock is Linux only");
  const out = join(build, "shell-lock");
  const cc = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", out, SOURCE], { encoding: "utf8" });
  if (cc.error) why = "no C compiler";
  else if (cc.status !== 0) assert.fail(`shell-lock.c doesn't compile:\n${cc.stderr}`);
  else if (Number(execFileSync(out, ["--abi"], { encoding: "utf8" })) < 2) {
    why = "this kernel has no usable Landlock";
    unusable = out;
  }
  else launcher = out;
});
after(async () => rm(build, { recursive: true, force: true }));

const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", env: { ...process.env, ...gitEnv } }).toString();

async function repo(path) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  await writeFile(join(path, "f"), "1\n");
  git(path, "add", "f");
  git(path, "commit", "-qm", "first");
}

/** A home with two real projects, their checkouts side by side, one of them on "another disk" behind a link, and a stand-in for Manta's folder. */
async function world(t, fn) {
  if (!launcher) return t.skip(why);
  const base = await realpath(await mkdtemp(join(tmpdir(), "shell-lock-")));
  const w = { base, home: join(base, "home"), disk: join(base, "disk") };
  w.work = join(w.home, "projects");
  w.own = join(w.work, "own");
  w.other = join(w.work, "other");
  w.moved = join(w.disk, "moved"); // the second protected project, moved away with a link left behind
  await repo(w.own);
  await repo(w.other);
  await repo(w.moved);
  await symlink(w.moved, join(w.work, "moved"));
  w.manta = join(w.home, ".manta");
  for (const d of [join(w.manta, "shell-lock"), join(w.work, "shared"), join(w.work, "own-worktrees"), join(w.home, ".cache"), join(w.home, ".local", "bin"), join(base, "tmp")]) await mkdir(d, { recursive: true });
  w.records = [
    { slug: "own-1", canonicalId: "github.com/a/own", paths: [w.own] },
    { slug: "other-1", canonicalId: "github.com/a/other", paths: [w.other] },
    { slug: "moved-1", canonicalId: "github.com/a/moved", paths: [join(w.work, "moved")] },
  ];
  w.policyDir = join(w.manta, "shell-lock");
  w.clock = Date.now();
  w.lock = createProjectLock({
    scope: async () => ({ kind: "project", project: "own-1", name: "own" }),
    realProjects: async () => w.records.map((r) => ({ slug: r.slug, name: r.slug.replace("-1", ""), real: true })),
    projects: async () => w.records,
    sessionDirectory: async () => w.own,
    home: w.home,
    policyDir: w.policyDir,
    scratch: [], // the test world itself sits in the temp dir
    now: () => w.clock,
  });
  /** Remake the policy (as before a command, past the reuse) and run `command` in the own project through the launcher. */
  w.run = async (command, { session = CHAT, cwd = w.own, fresh = true } = {}) => {
    if (fresh) {
      w.clock += 6 * 60_000;
      await w.lock.shellLock(CHAT);
    }
    const env = { ...process.env, ...gitEnv, HOME: w.home, TMPDIR: join(base, "tmp"), MANTA_LOCK_DIR: w.policyDir, MANTA_LOCK_SHELL: "/bin/bash", OPENCODE_SESSION_ID: session };
    const r = spawnSync(launcher, ["-c", command], { cwd, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  try {
    await fn(w);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("another project and Manta's folder can't be written, deleted, moved or committed in: by a script, Python, a link or a background child", (t) =>
  world(t, async (w) => {
    await symlink(w.other, join(w.own, "link"));
    await writeFile(join(w.home, "s.sh"), `echo x > ${w.other}/s\n`);
    for (const command of [
      `echo x > ${w.other}/new`,
      `echo x >> ${w.other}/f`,
      `sh ${w.home}/s.sh`,
      `python3 -c "open('${w.other}/f','a').write('x')"`,
      `echo x >> ${w.own}/link/f`,
      `echo x >> ${w.work}/moved/f`,
      `echo x >> ${w.moved}/f`,
      `git -C ${w.other} commit --allow-empty -m x`,
      `git -C ${w.other} worktree add -q -b w ${w.work}/own-worktrees/wt`,
      `rm -f ${w.other}/f`,
      `truncate -s 0 ${w.other}/f`,
      `mv ${w.other} ${w.work}/shared/other`,
      `mv ${w.other}/f .`,
      `ln ${w.other}/f hard`,
      `(sleep 0.1; echo x > ${w.other}/bg) & wait $!`,
      `echo x > ${w.manta}/x`,
      `echo 'own ${w.other}' > ${w.policyDir}/${CHAT}`,
    ]) {
      const r = await w.run(command);
      assert.notEqual(r.code, 0, `${command}\n${r.err}`);
    }
    assert.equal(await readFile(join(w.other, "f"), "utf8"), "1\n");
    assert.equal(await readFile(join(w.moved, "f"), "utf8"), "1\n");
    assert.equal(git(w.other, "rev-list", "--count", "HEAD").trim(), "1");
    assert.ok(!existsSync(join(w.other, "new")) && !existsSync(join(w.other, "bg")) && !existsSync(join(w.manta, "x")));
  }));

test("ordinary work goes on: reading others, its own commits and worktrees, shared folders and caches, temp files, moves between them", (t) =>
  world(t, async (w) => {
    for (const command of [
      `cat ${w.other}/f && git -C ${w.other} log --oneline >/dev/null`,
      "echo 2 >> f && git commit -qam second",
      "mkdir -p new/deep && echo x > new/deep/a && mv new/deep/a a && rm -r new a",
      `git worktree add -q -b wt ${w.work}/own-worktrees/wt && cd ${w.work}/own-worktrees/wt && echo 3 >> f && git commit -qam wt`,
      "git merge -q wt && git worktree remove " + `${w.work}/own-worktrees/wt && git branch -q -d wt`,
      `echo x > ${w.work}/shared/note && echo x > ${w.home}/.cache/c && echo x > ${w.home}/.local/bin/tool && mv ${w.home}/.cache/c ${w.work}/shared/c`,
      'echo x > /dev/null; t=$(mktemp); echo x > "$t"; rm "$t"',
      `git clone -q ${w.own} ${w.work}/shared/clone`,
    ]) {
      const r = await w.run(command);
      assert.equal(r.code, 0, `${command}\n${r.err}`);
      assert.equal(r.err.includes("write lock couldn't be applied"), false, r.err);
    }
  }));

test("a worktree made beside the repository before the lock can be worked in and removed, and its branch deleted", (t) =>
  world(t, async (w) => {
    const tree = join(w.work, "own-fix");
    git(w.own, "worktree", "add", "-q", "-b", "fix", tree);
    const r = await w.run(`cd ${tree} && echo 2 >> f && git commit -qam fix && cd ${w.own} && git merge -q fix && git worktree remove ${tree} && git branch -q -d fix`);
    assert.equal(r.code, 0, r.err);
    assert.ok(!existsSync(tree));
  }));

test("the costs the user accepted: nothing new directly beside another project, and no sudo", (t) =>
  world(t, async (w) => {
    for (const command of [`mkdir ${w.work}/newfolder`, `git worktree add -q -b b ${w.work}/own-new`]) assert.notEqual((await w.run(command)).code, 0, command);
    assert.match((await w.run("grep NoNewPrivs /proc/self/status")).out, /NoNewPrivs:\s*1/);
  }));

test("a protected folder that appears or goes between two commands is handled", (t) =>
  world(t, async (w) => {
    const added = join(w.work, "shared", "added");
    await repo(added);
    assert.equal((await w.run(`echo x > ${added}/a`)).code, 0);
    w.records.push({ slug: "added-1", canonicalId: "github.com/a/added", paths: [added] });
    assert.notEqual((await w.run(`echo x > ${added}/b`)).code, 0);
    await rm(added, { recursive: true });
    assert.equal((await w.run("echo y >> f")).code, 0, "a policy naming a folder that is gone still applies");
    assert.equal((await w.run(`echo x > ${w.work}/shared/again`, { fresh: false })).code, 0);
    await rename(w.other, join(w.disk, "other"));
    await symlink(join(w.disk, "other"), w.other);
    assert.notEqual((await w.run(`echo x > ${w.disk}/other/x`)).code, 0, "moved to another disk, still protected");
  }));

test("a lock that can't be applied never stops a command: no session or no policy runs as before, an unreadable one says so", (t) =>
  world(t, async (w) => {
    await w.lock.shellLock(CHAT);
    for (const session of ["", "ses_unknown", "../x"]) {
      const r = await w.run(`echo x > ${w.other}/free && echo ran`, { session, fresh: false });
      assert.deepEqual([r.code, r.out.trim(), r.err], [0, "ran", ""], session);
    }
    await rm(join(w.policyDir, CHAT));
    await mkdir(join(w.policyDir, CHAT));
    const broken = await w.run("echo ran", { fresh: false });
    assert.deepEqual([broken.code, broken.out.trim()], [0, "ran"]);
    assert.match(broken.err, /the write lock couldn't be applied to this command .*; it runs without it/);
  }));

test("the command's own exit status, output and folder are what they were", (t) =>
  world(t, async (w) => {
    const r = await w.run('pwd; echo "$MANTA_LOCK_DIR$MANTA_LOCK_SHELL"; exit 7');
    assert.deepEqual([r.code, r.out], [7, `${w.own}\n\n`]);
  }));

test("on a kernel without a usable Landlock a command runs exactly as before, silently", async (t) => {
  if (!unusable) return t.skip(launcher ? "this kernel has Landlock" : why);
  const base = await mkdtemp(join(tmpdir(), "shell-lock-old-"));
  try {
    await mkdir(join(base, "other"));
    await writeFile(join(base, CHAT), `protect ${join(base, "other")}\n`);
    const r = spawnSync(unusable, ["-c", `echo x > ${join(base, "other", "a")} && echo ran`], { env: { ...process.env, MANTA_LOCK_DIR: base, MANTA_LOCK_SHELL: "/bin/bash", OPENCODE_SESSION_ID: CHAT }, encoding: "utf8" });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "ran\n", ""]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
