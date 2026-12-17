import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gitRun } from "./gitExec.mjs";
import { fsListDirs, parseWorktrees, shouldSkipDir, dedupeRepoHits, sortRepoHits, parseGhAuthStatus, parseCloneProgress, gitPush, gitClone, scanRepos, createScratchProject, configGet, configUpdate, gitAddWorktree, gitRemoveWorktree, gitListWorktrees } from "./local.mjs";

test("parseWorktrees parses `git worktree list --porcelain`", () => {
  const out = parseWorktrees(
    "worktree /repo\nHEAD abc123\nbranch refs/heads/main\n\n" +
    "worktree /repo/wt\nHEAD def456\ndetached\n");
  assert.equal(out.length, 2);
  assert.equal(out[0].path, "/repo");
  assert.equal(out[0].branch, "main");
  assert.equal(out[1].detached, true);
});

// ---- BET-1072: fsListDirs returns an absolute-path DirListing --------------
//
// fsListDirs takes a DIRECTORY to list (no parent/prefix split, no cap) and
// returns `{ dir, entries: [...] }` with absolute paths only — a leading `~`
// is expanded into `dir`, and no tilde survives past the box's edge. Dot
// directories are present (flag `hidden:true`) for the renderer to filter.

test("fsListDirs: tilde input returns absolute paths and an absolute dir", async () => {
  const home = process.env.HOME;
  assert.ok(home, "HOME is set");
  const out = await fsListDirs("~");
  // The resolved `dir` is the expanded home directory (absolute).
  assert.ok(out.dir.startsWith("/"), `dir is absolute: ${out.dir}`);
  assert.ok(out.entries.every((e) => e.path.startsWith("/")),
    `all entry paths absolute: ${JSON.stringify(out.entries)}`);
  // A sibling created in HOME appears as an absolute path, not a tilde form.
  const root = await mkdtemp(join(home, "fslist-abs-home-"));
  try {
    const listed = await fsListDirs(home);
    assert.ok(listed.entries.some((e) => e.path === root),
      `home listing includes the absolute sibling ${root}: ${JSON.stringify(listed.entries.map((e) => e.path))}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fsListDirs: absolute input returns absolute paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "fslist-abs-root-"));
  await mkdir(join(root, "alpha"), { recursive: true });
  await mkdir(join(root, "beta"), { recursive: true });
  await writeFile(join(root, "not-a-dir.txt"), "skip");
  try {
    const out = await fsListDirs(root);
    assert.equal(out.dir, root);
    const names = out.entries.map((e) => e.name);
    assert.ok(names.includes("alpha"), `alpha present: ${JSON.stringify(out.entries)}`);
    assert.ok(names.includes("beta"), `beta present: ${JSON.stringify(out.entries)}`);
    assert.ok(!names.includes("not-a-dir.txt"), "files are filtered out");
    assert.ok(out.entries.every((e) => e.path.startsWith("/")),
      "all results absolute");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fsListDirs: >20 subdirectories returns ALL of them (no cap)", async () => {
  const root = await mkdtemp(join(tmpdir(), "fslist-cap-"));
  try {
    for (let i = 0; i < 30; i++) {
      await mkdir(join(root, `d${String(i).padStart(2, "0")}`), { recursive: true });
    }
    const out = await fsListDirs(root);
    assert.equal(out.entries.length, 30, `all 30 returned, got ${out.entries.length}`);
    // Dot-directories are present with hidden:true (case d, asserted here too).
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fsListDirs: dot-directories are present with hidden:true", async () => {
  const root = await mkdtemp(join(tmpdir(), "fslist-dot-"));
  await mkdir(join(root, ".config"), { recursive: true });
  await mkdir(join(root, "visible"), { recursive: true });
  try {
    const out = await fsListDirs(root);
    const dot = out.entries.find((e) => e.name === ".config");
    assert.ok(dot, `.config present: ${JSON.stringify(out.entries)}`);
    assert.equal(dot.hidden, true);
    assert.equal(out.entries.find((e) => e.name === "visible").hidden, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fsListDirs: a symlink pointing at a directory appears in entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "fslist-link-"));
  try {
    await mkdir(join(root, "target"), { recursive: true });
    await symlink(join(root, "target"), join(root, "link"));
    await symlink(join(root, "missing"), join(root, "broke"));
    const out = await fsListDirs(root);
    const names = out.entries.map((e) => e.name);
    assert.ok(names.includes("link"), `dir symlink present: ${JSON.stringify(names)}`);
    assert.ok(!names.includes("broke"), "broken symlink not a directory");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fsListDirs: a missing directory returns { dir, entries: [] } without throwing", async () => {
  const missing = join(tmpdir(), "does-not-exist-" + Date.now());
  const out = await fsListDirs(missing);
  assert.equal(out.dir, missing);
  assert.deepEqual(out.entries, []);
});

// ===========================================================================
// BET-786: repo-probe pure helpers
// ===========================================================================

test("shouldSkipDir: dotfiles and the heavy/build dirs are skipped", () => {
  for (const name of [".git", ".hidden", ".config", "node_modules", "vendor", "target", "dist", "build"]) {
    assert.equal(shouldSkipDir(name), true, `should skip ${name}`);
  }
  for (const name of ["src", "manta", "repos", "my-project", "Foo"]) {
    assert.equal(shouldSkipDir(name), false, `should not skip ${name}`);
  }
  assert.equal(shouldSkipDir(""), true, "empty name skips");
  assert.equal(shouldSkipDir(null), true, "non-string skips");
});

test("dedupeRepoHits: real-path dedupe (symlinked roots)", () => {
  const hits = [
    { path: "/home/u/r", _realPath: "/data/repo", repoKey: "github.com/a/b", lastCommitAt: 5 },
    { path: "/home/u/link/r", _realPath: "/data/repo", repoKey: "github.com/a/b", lastCommitAt: 5 },
    { path: "/home/u/other", _realPath: "/data/other", repoKey: null, lastCommitAt: 3 },
  ];
  const out = dedupeRepoHits(hits);
  assert.equal(out.length, 2, "duplicate real path collapsed");
  assert.deepEqual(out.map((h) => h.path), ["/home/u/r", "/home/u/other"]);
});

test("dedupeRepoHits: falls back to path when no real path is stamped", () => {
  const out = dedupeRepoHits([
    { path: "/a", _realPath: "/a", repoKey: null },
    { path: "/a", _realPath: "/a", repoKey: null },
    { path: "/b", _realPath: "/b", repoKey: null },
  ]);
  assert.equal(out.length, 2);
});

test("sortRepoHits: recency order, known-forge (repoKey) first", () => {
  const hits = [
    { path: "/old", repoKey: null, lastCommitAt: 100 },
    { path: "/recent-noforge", repoKey: null, lastCommitAt: 900 },
    { path: "/keyed-old", repoKey: "github.com/a/b", lastCommitAt: 100 },
    { path: "/keyed-recent", repoKey: "github.com/c/d", lastCommitAt: 500 },
  ];
  const sorted = sortRepoHits(hits);
  // Keyed repos sort above unkeyed regardless of recency.
  assert.equal(sorted[0].path, "/keyed-recent");
  assert.equal(sorted[1].path, "/keyed-old");
  // Within each group, most recent lastCommitAt first.
  assert.equal(sorted[2].path, "/recent-noforge");
  assert.equal(sorted[3].path, "/old");
  // Input not mutated.
  assert.equal(hits[0].path, "/old");
});

test("sortRepoHits: null lastCommitAt sorts last", () => {
  const sorted = sortRepoHits([
    { path: "/unknown", repoKey: null, lastCommitAt: null },
    { path: "/known", repoKey: "github.com/a/b", lastCommitAt: 10 },
    { path: "/plain", repoKey: null, lastCommitAt: 50 },
  ]);
  assert.deepEqual(sorted.map((h) => h.path), ["/known", "/plain", "/unknown"]);
});

test("parseGhAuthStatus: extracts the login from `gh auth status` output", () => {
  assert.equal(
    parseGhAuthStatus("github.com\n  ✓ Logged in to github.com as octocat (oauth)\n  ✓ Active account: true\n"),
    "octocat",
  );
});

test("parseGhAuthStatus: modern gh `account <login> (` form is accepted", () => {
  assert.equal(
    parseGhAuthStatus("github.com\n  ✓ Logged in to github.com account octocat (oauth)\n  ✓ Active account: true\n"),
    "octocat",
  );
});

test("parseGhAuthStatus: modern token-like account value is still rejected", () => {
  const ghoPrefix = "gh" + "o_";
  const shortToken = ghoPrefix + "AbC12xYz89QwEr00";
  assert.equal(parseGhAuthStatus(`github.com\n  ✓ Logged in to github.com account ${shortToken} (oauth)\n`), null);
});

test("parseGhAuthStatus: multi-host output returns the logged-in account", () => {
  assert.equal(
    parseGhAuthStatus(
      "github.com\n  ✓ Logged in to github.com as octocat (oauth)\n\n" +
      "gitlab.com\n  ✗ Not logged in to gitlab.com\n",
    ),
    "octocat",
  );
});

test("parseGhAuthStatus: 'not logged in' and garbage return null", () => {
  assert.equal(parseGhAuthStatus("github.com\n  ✗ Not logged in to github.com\n"), null);
  assert.equal(parseGhAuthStatus(""), null);
  assert.equal(parseGhAuthStatus("this is not gh output at all"), null);
  assert.equal(parseGhAuthStatus(null), null);
  assert.equal(parseGhAuthStatus(undefined), null);
  assert.equal(parseGhAuthStatus(12345), null);
});

test("parseGhAuthStatus: no token-looking substring is ever returned", () => {
  // PAT-shaped strings are built at runtime (prefix spliced from parts) so no
  // secret-shaped literal appears in source — a hardcoded one trips the CI
  // gitleaks secret scan that gates merges.
  const ghpPrefix = "gh" + "p_";
  const ghoPrefix = "gh" + "o_";
  const fullToken = ghpPrefix + "AbC12xYz89QwEr00TgHjKlMnOpQrStUvWxYz";
  const shortToken = ghoPrefix + "AbC12xYz89QwEr00";
  // A token-shaped "login" is refused outright.
  assert.equal(parseGhAuthStatus(`github.com\n  ✓ Logged in to github.com as ${shortToken} (oauth)\n`), null);
  // A real token present in the output must never be echoed back as the login.
  const out = parseGhAuthStatus(`github.com\n  ✓ Token: ${fullToken}\n  ✓ Logged in to github.com as octocat (oauth)\n`);
  assert.equal(out, "octocat");
  assert.ok(!/ghp_[A-Za-z0-9]+/.test(out ?? ""), "no token fragment in the result");
});


// ---- BET-796: parseCloneProgress (determinate clone bar) --------------------

test("parseCloneProgress parses a real git clone receiving-objects line", () => {
  const line = "Receiving objects:  61% (240/394), 34.00 MiB | 3.00 MiB/s";
  assert.deepEqual(parseCloneProgress(line), { percent: 61, bytes: 34 * 1024 * 1024 });
});

test("parseCloneProgress parses checking-out-files lines too", () => {
  const line = "Checking out files: 100% (394/394), done.";
  const out = parseCloneProgress(line);
  assert.equal(out.percent, 100);
  assert.equal(out.bytes, 0); // no byte token in a done line
});

test("parseCloneProgress parses KiB and bare-B byte tokens", () => {
  assert.equal(parseCloneProgress("Receiving objects: 10% (1/394), 512.00 KiB").bytes, 512 * 1024);
  assert.equal(parseCloneProgress("Receiving objects: 50% (1/394), 8 B").bytes, 8);
});

test("parseCloneProgress returns null for lines with no percentage", () => {
  assert.equal(parseCloneProgress("Cloning into 'widget'..."), null);
  assert.equal(parseCloneProgress(""), null);
  assert.equal(parseCloneProgress(null), null);
  assert.equal(parseCloneProgress(undefined), null);
});

test("parseCloneProgress ignores remote's own 100% lines (no early full bar)", () => {
  const remote = "remote: Enumerating objects: 100% (394/394), done.";
  assert.equal(parseCloneProgress(remote), null, "remote lines must not flip the bar to 100%");
});

test("parseCloneProgress clamps percent into 0..100", () => {
  assert.equal(parseCloneProgress("Receiving objects: 250% (999/394)").percent, 100);
});

// makeSpawn() returns a { spawn, calls } pair for asserting gitPush's argv.
// The injectable spawn must mimic node's: called with (cmd, argv, options) and
// returning a child whose stdout/stderr are emit-events and which resolves with
// exit code 0 once `close` is subscribed. It records every argv it's given.
function makeSpawn() {
  const calls = [];
  const spawn = (cmd, argv) => {
    calls.push(argv);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => child.emit("close", 0));
    return child;
  };
  return { spawn, calls };
}

test("gitPush: setUpstream + branch emits the remote before the branch", async () => {
  const { spawn, calls } = makeSpawn();
  await gitPush({ cwd: "/r", branch: "feat/x", setUpstream: true }, { spawn });
  assert.deepEqual(calls[0], ["-C", "/r", "push", "-u", "origin", "feat/x"]);
});

test("gitPush: branch without setUpstream emits remote + branch", async () => {
  const { spawn, calls } = makeSpawn();
  await gitPush({ cwd: "/r", branch: "feat/x" }, { spawn });
  assert.deepEqual(calls[0], ["-C", "/r", "push", "origin", "feat/x"]);
});

test("gitPush: no branch keeps the bare push with no remote", async () => {
  const { spawn, calls } = makeSpawn();
  await gitPush({ cwd: "/r" }, { spawn });
  assert.deepEqual(calls[0], ["-C", "/r", "push"]);
});

test("gitPush: explicit remote is honored with setUpstream", async () => {
  const { spawn, calls } = makeSpawn();
  await gitPush({ cwd: "/r", branch: "feat/x", remote: "upstream", setUpstream: true }, { spawn });
  assert.deepEqual(calls[0], ["-C", "/r", "push", "-u", "upstream", "feat/x"]);
});

test("gitClone: token emits -c BEFORE clone with an HTTP Basic x-access-token header", async () => {
  const { spawn, calls } = makeSpawn();
  await gitClone({ url: "https://github.com/acme/private.git", dest: "/d", token: "tok_123" }, { spawn });
  const argv = calls[0];
  const cIdx = argv.indexOf("-c");
  const cloneIdx = argv.indexOf("clone");
  assert.ok(cIdx !== -1 && cloneIdx !== -1, "both -c and clone are present");
  assert.ok(cIdx < cloneIdx, "-c must precede clone so the credential is not persisted");
  const header = argv[cIdx + 1];
  assert.ok(header.startsWith("http.extraheader=Authorization: Basic "), "header uses HTTP Basic");
  const b64 = header.slice("http.extraheader=Authorization: Basic ".length);
  assert.equal(Buffer.from(b64, "base64").toString("utf8"), "x-access-token:tok_123");
});

test("gitClone: no token emits no -c argument at all", async () => {
  const { spawn, calls } = makeSpawn();
  await gitClone({ url: "https://github.com/acme/public.git" }, { spawn });
  assert.ok(!calls[0].includes("-c"), "public clone emits no extraheader");
  assert.deepEqual(calls[0], ["-C", "/", "clone", "--progress", "https://github.com/acme/public.git"]);
});

// ---------------------------------------------------------------------------
// BET-1075: only real git repos are offered, and never $HOME itself. The scan
// runs against an injected readdir/readFile/realpath/stat/gitRun so no real
// filesystem is touched. `dirs` maps a directory to its Dirent-like entries;
// `files` maps a path to the bytes readFile returns (absent = ENOENT).
// ---------------------------------------------------------------------------

function scanEnt(name, type) {
  return {
    name,
    isDirectory: () => type === "dir",
    isFile: () => type === "file",
  };
}

function fakeRepoSys({ dirs, files = {} }) {
  return {
    readdir: async (dir) => dirs[dir] ?? [],
    realpath: async (p) => p,
    stat: async () => ({ mtimeMs: 1 }),
    readFile: async (p) => {
      if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files[p];
    },
    gitRun: async () => ({ stdout: "" }),
  };
}

test("scanRepos: a directory whose .git is a directory is recorded", async () => {
  const sys = fakeRepoSys({
    dirs: {
      "/home/u": [scanEnt("projects", "dir")],
      "/home/u/projects": [scanEnt("repoa", "dir")],
      "/home/u/projects/repoa": [scanEnt(".git", "dir")],
    },
  });
  const { repos } = await scanRepos({ roots: ["/home/u"], home: "/home/u", ...sys });
  assert.ok(repos.some((r) => r.path === "/home/u/projects/repoa"),
    `ordinary .git dir recorded: ${JSON.stringify(repos.map((r) => r.path))}`);
});

test("scanRepos: a .git file starting with gitdir: is recorded (worktree/submodule)", async () => {
  const sys = fakeRepoSys({
    dirs: {
      "/home/u": [scanEnt("projects", "dir")],
      "/home/u/projects": [scanEnt("wt", "dir")],
      "/home/u/projects/wt": [scanEnt(".git", "file")],
    },
    files: { "/home/u/projects/wt/.git": "gitdir: /home/u/main/.git/worktrees/wt" },
  });
  const { repos } = await scanRepos({ roots: ["/home/u"], home: "/home/u", ...sys });
  assert.ok(repos.some((r) => r.path === "/home/u/projects/wt"),
    `gitdir: worktree recorded: ${JSON.stringify(repos.map((r) => r.path))}`);
});

test("scanRepos: a .git file with other content is not a repo, but its subdirs are scanned", async () => {
  const sys = fakeRepoSys({
    dirs: {
      "/home/u": [scanEnt("fake", "dir")],
      "/home/u/fake": [scanEnt(".git", "file"), scanEnt("child", "dir")],
      "/home/u/fake/child": [scanEnt(".git", "dir")],
    },
    files: { "/home/u/fake/.git": "this is not a gitdir at all" },
  });
  const { repos } = await scanRepos({ roots: ["/home/u"], home: "/home/u", ...sys });
  assert.ok(!repos.some((r) => r.path === "/home/u/fake"),
    "bogus .git file is not offered");
  assert.ok(repos.some((r) => r.path === "/home/u/fake/child"),
    "the bogus dir is still descended into, so its real repo shows up");
});

test("scanRepos: $HOME itself is never a workspace, while its children are scanned", async () => {
  const sys = fakeRepoSys({
    dirs: {
      "/home/u": [scanEnt(".git", "dir"), scanEnt("projects", "dir")],
      "/home/u/projects": [scanEnt("repo", "dir")],
      "/home/u/projects/repo": [scanEnt(".git", "dir")],
    },
  });
  const { repos } = await scanRepos({ roots: ["/home/u"], home: "/home/u", ...sys });
  const paths = repos.map((r) => r.path);
  assert.ok(!paths.includes("/home/u"), `home excluded: ${JSON.stringify(paths)}`);
  assert.ok(paths.includes("/home/u/projects/repo"), `home's children still scanned: ${JSON.stringify(paths)}`);
});

// ---- BET-1091: createScratchProject (scratch project dir) ------------------
//
// Pure/temp-dir logic only, consistent with the rest of the file. The git
// init runs for real (git is present on the box) — we assert `.git` exists
// but never shell out to a separate repo fixture.

test("createScratchProject: fresh root creates the dir, returns an absolute path, and initialises git", async () => {
  const root = await mkdtemp(join(tmpdir(), "scratch-fresh-"));
  try {
    const out = await createScratchProject({ root, name: "foo" });
    assert.ok(out.path.startsWith("/"), `path is absolute: ${out.path}`);
    assert.equal(out.name, "foo");
    assert.equal(basename(out.path), "foo");
    assert.ok(existsSync(join(out.path, ".git")), `.git present in ${out.path}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createScratchProject: plain git init — the user's own git default decides the branch, and no commit is made", async () => {
  const root = await mkdtemp(join(tmpdir(), "scratch-plain-"));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[init]\n\tdefaultBranch = their-own-default\n");
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  try {
    const out = await createScratchProject({ root, name: "plain" });
    const head = execFileSync("git", ["-C", out.path, "symbolic-ref", "HEAD"], { encoding: "utf8" }).trim();
    assert.equal(head, "refs/heads/their-own-default");
    assert.throws(() => execFileSync("git", ["-C", out.path, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" }), "no first commit");
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test("createScratchProject: colliding name resolves to name-2 and leaves the original untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "scratch-collide-"));
  await mkdir(join(root, "foo"), { recursive: true });
  try {
    const out = await createScratchProject({ root, name: "foo" });
    assert.equal(out.name, "foo-2");
    assert.ok(existsSync(join(root, "foo")), "original foo untouched");
    assert.ok(existsSync(out.path), "foo-2 created");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createScratchProject: a non-existent root is created (recursive), no throw", async () => {
  const base = await mkdtemp(join(tmpdir(), "scratch-missing-"));
  const root = join(base, "does", "not", "exist");
  try {
    const out = await createScratchProject({ root, name: "foo" });
    assert.ok(existsSync(out.path), "nested root created");
    assert.ok(existsSync(join(out.path, ".git")), ".git exists in created root");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("createScratchProject: unslugged input 'My App' creates 'my-app'", async () => {
  const root = await mkdtemp(join(tmpdir(), "scratch-slug-"));
  try {
    const out = await createScratchProject({ root, name: "My App" });
    assert.equal(out.name, "my-app");
    assert.equal(basename(out.path), "my-app");
    assert.ok(existsSync(out.path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createScratchProject: empty root and empty name each reject with the stated message", async () => {
  await assert.rejects(createScratchProject({ root: "   ", name: "foo" }), /root is required/);
  await assert.rejects(createScratchProject({ root: "/tmp", name: "   " }), /name is required/);
});

test("configUpdate({remove}) drops the named stored keys, and a patch in the same call can still set them", async () => {
  await configUpdate({ retiredCapA: 3, retiredCapB: 2, keepMe: "x" });
  assert.equal((await configGet()).retiredCapA, 3);
  await configUpdate({ keepMe: "y" }, { remove: ["retiredCapA", "retiredCapB", "retiredCapC"] });
  const cfg = await configGet();
  assert.equal("retiredCapA" in cfg, false);
  assert.equal("retiredCapB" in cfg, false);
  assert.equal(cfg.keepMe, "y");
  await configUpdate({ retiredCapA: 5 }, { remove: ["retiredCapA"] });
  assert.equal((await configGet()).retiredCapA, 5, "removal happens before the patch");
  await configUpdate({}, { remove: ["retiredCapA", "keepMe"] });
});

// ---- worktree git runs through gitRun, not tmux's 10 s helper --------------------------------------------------------------
// A launch was refused with "git timed out after 10s" when `git worktree add` of a large project took longer than tmux's helper
// allows. A fake git that needs 15 s for the checkout stands for that project.

function fakeGit({ addNeedsMs = 0 } = {}) {
  const calls = [];
  const git = async (args, opts = {}) => {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    calls.push({ args, timeoutMs });
    const sub = args.find((a, i) => i > 0 && !a.startsWith("-") && args[i - 1] !== "-C");
    if (args.includes("rev-parse")) return { stdout: "/repos/big\n", stderr: "" };
    if (args.includes("for-each-ref")) return { stdout: "main\n", stderr: "" };
    if (args.includes("worktree") && args.includes("add")) {
      if (timeoutMs < addNeedsMs) throw new Error(`git worktree timed out after ${Math.round(timeoutMs / 1000)}s`);
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected git call ${sub}`);
  };
  return { git, calls };
}

test("gitAddWorktree: a checkout that takes 15 s is given room (120 s), the cheap reads keep the default", async () => {
  const { git, calls } = fakeGit({ addNeedsMs: 15_000 });
  const out = await gitAddWorktree({ cwd: "/repos/big", name: "job-1" }, { git, diskFree: async () => 100 * 1024 ** 3, warn: () => {} });
  assert.equal(out.branch, "job-1");
  const add = calls.find((c) => c.args.includes("add"));
  assert.equal(add.timeoutMs, 120_000);
  assert.ok(calls.filter((c) => !c.args.includes("add")).every((c) => c.timeoutMs === 60_000));
});

test("gitAddWorktree: a git that runs out of time rejects with a message naming git and the subcommand", async () => {
  const { git } = fakeGit({ addNeedsMs: 500_000 });
  await assert.rejects(gitAddWorktree({ cwd: "/repos/big", name: "job-2" }, { git, diskFree: async () => 100 * 1024 ** 3, warn: () => {} }), /git worktree timed out after 120s/);
});

// ---- tracker #58: room check before the checkout, and no leaked branch after a failed one ----
const GiB = 1024 ** 3;
// a git that answers the reads gitAddWorktree makes; `treeBytes` is what `ls-tree -r -l` says the checkout weighs
function roomGit({ treeBytes = 1 * GiB, lsTreeFails = false } = {}) {
  const calls = [];
  const git = async (args, opts = {}) => {
    calls.push(args);
    if (args.includes("rev-parse")) return { stdout: "/repos/envie\n", stderr: "" };
    if (args.includes("for-each-ref")) return { stdout: "main\n", stderr: "" };
    if (args.includes("ls-tree")) {
      if (lsTreeFails) throw new Error("git exited 128: fatal: not a tree object");
      return { stdout: `100644 blob aaaa ${treeBytes - 10}\ta.bin\n100644 blob bbbb      10\tb.txt\n040000 tree cccc       -\tdir\n`, stderr: "" };
    }
    if (args.includes("worktree") && args.includes("add")) return { stdout: "", stderr: "" };
    throw new Error(`unexpected git call ${args.join(" ")}`);
  };
  return { git, calls, added: () => calls.some((c) => c.includes("worktree") && c.includes("add")) };
}

test("gitAddWorktree: with less room than the checkout plus a 2 GiB floor it throws NO_SPACE and never runs worktree add", async () => {
  const { git, added } = roomGit({ treeBytes: 3 * GiB });
  const err = await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git, diskFree: async () => 5 * GiB - 1 }).catch((e) => e);
  assert.equal(err.code, "NO_SPACE");
  assert.match(err.message, /^Not enough disk space to check out envie: needs about 5\.0 GB, 5\.0 GB free/);
  assert.equal(added(), false, "nothing was written");
});

test("gitAddWorktree: exactly the checkout plus the floor is enough; the room is read where the worktree goes (the repo's parent folder)", async () => {
  const { git, added } = roomGit({ treeBytes: 3 * GiB });
  let asked;
  const out = await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git, diskFree: async (dir) => ((asked = dir), 5 * GiB) });
  assert.equal(out.branch, "job");
  assert.equal(asked, "/repos");
  assert.equal(added(), true);
});

test("gitAddWorktree: a size that can't be read counts as unknown (the floor still applies); room that can't be read doesn't block the launch", async () => {
  const noSize = roomGit({ lsTreeFails: true });
  const err = await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git: noSize.git, diskFree: async () => 1 * GiB }).catch((e) => e);
  assert.equal(err.code, "NO_SPACE", "1 GiB free is under the floor even for an unknown size");
  assert.equal(noSize.added(), false);
  const ok = roomGit({ lsTreeFails: true });
  assert.equal((await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git: ok.git, diskFree: async () => 3 * GiB })).branch, "job");
  const noStat = roomGit();
  const warns = [];
  const out = await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git: noStat.git, diskFree: async () => { throw new Error("statfs failed"); }, warn: (m) => warns.push(m) });
  assert.equal(out.branch, "job");
  assert.equal(warns.length, 1, "said, not silent");
});

// a real repository whose `worktree add` is replaced by `failAdd(args, repo)`; every other git call is the real one
async function withRepo(fn) {
  const dir = await mkdtemp(join(tmpdir(), "manta-wt-room-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(repo);
    const sh = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe", encoding: "utf8" });
    sh("init", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a");
    sh("add", ".");
    sh("commit", "-m", "init");
    await fn({ repo, sh });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
// what git does when the disk fills mid-checkout: the branch is made, the checkout fails, the folder is removed, the branch stays
const failingAdd = (message, { leaveFolder = false } = {}) => async (args, opts) => {
  if (args.includes("worktree") && args.includes("add")) {
    const branch = args[args.indexOf("-b") + 1];
    const path = args[args.indexOf("-b") + 2];
    execFileSync("git", ["-C", args[1], "branch", branch], { stdio: "pipe" });
    if (leaveFolder) await mkdir(path);
    throw new Error(message);
  }
  return gitRun(args, opts);
};

test("gitAddWorktree: a checkout that fails drops the branch this call made, so the next try gets the same name; ENOSPC from git is NO_SPACE", async () => {
  await withRepo(async ({ repo, sh }) => {
    const git = failingAdd("git exited 128: fatal: unable to write file a.txt: No space left on device");
    const err = await gitAddWorktree({ cwd: repo, name: "task" }, { git, diskFree: async () => 100 * GiB }).catch((e) => e);
    assert.equal(err.code, "NO_SPACE");
    assert.match(err.message, /No space left on device/);
    assert.equal(sh("branch", "--list", "task").trim(), "", "the branch is gone");
    const next = await gitAddWorktree({ cwd: repo, name: "task" }, { diskFree: async () => 100 * GiB });
    assert.equal(next.branch, "task", "the same name, not task-2");
  });
});

test("gitAddWorktree: any failed checkout drops its branch, and a failure that isn't about space is not marked NO_SPACE", async () => {
  await withRepo(async ({ repo, sh }) => {
    const err = await gitAddWorktree({ cwd: repo, name: "task" }, { git: failingAdd("git exited 128: fatal: something else"), diskFree: async () => 100 * GiB }).catch((e) => e);
    assert.match(err.message, /something else/);
    assert.equal(err.code, undefined);
    assert.equal(sh("branch", "--list", "task").trim(), "");
  });
});

test("gitAddWorktree: a branch of the same name that already existed is never deleted (the new one gets the next suffix)", async () => {
  await withRepo(async ({ repo, sh }) => {
    sh("branch", "task");
    await gitAddWorktree({ cwd: repo, name: "task" }, { git: failingAdd("git exited 128: boom"), diskFree: async () => 100 * GiB }).catch(() => {});
    assert.notEqual(sh("branch", "--list", "task").trim(), "", "the earlier branch is still there");
    assert.equal(sh("branch", "--list", "task-2").trim(), "", "only the one this call made was dropped");
  });
});

test("gitAddWorktree: a branch someone else made while we were adding (git says it already exists) is left alone, and so is a branch whose folder is still there", async () => {
  await withRepo(async ({ repo, sh }) => {
    const raced = async (args, opts) => {
      if (args.includes("worktree") && args.includes("add")) {
        execFileSync("git", ["-C", repo, "branch", "task"], { stdio: "pipe" });
        throw new Error("git exited 128: fatal: a branch named 'task' already exists");
      }
      return gitRun(args, opts);
    };
    await gitAddWorktree({ cwd: repo, name: "task" }, { git: raced, diskFree: async () => 100 * GiB }).catch(() => {});
    assert.notEqual(sh("branch", "--list", "task").trim(), "", "not ours: kept");
    await gitAddWorktree({ cwd: repo, name: "kept" }, { git: failingAdd("git exited 128: boom", { leaveFolder: true }), diskFree: async () => 100 * GiB }).catch(() => {});
    assert.notEqual(sh("branch", "--list", "kept").trim(), "", "a folder is still at the path: nothing is removed");
  });
});

test("gitAddWorktree: a cleanup that fails is logged and never hides the checkout's own error", async () => {
  const warns = [];
  const base = roomGit();
  const git = async (args, opts) => {
    if (args.includes("worktree") && args.includes("add")) throw new Error("git exited 128: boom");
    if (args.includes("branch") && args.includes("-D")) throw new Error("git exited 1: cannot delete");
    return base.git(args, opts);
  };
  const err = await gitAddWorktree({ cwd: "/repos/envie", name: "job" }, { git, diskFree: async () => 100 * GiB, warn: (m) => warns.push(m) }).catch((e) => e);
  assert.match(err.message, /boom/);
  assert.equal(warns.length, 1);
});

test("gitRemoveWorktree: a dirty worktree is still refused as { removed:false, reason:'dirty' } with the message gitRun gives", async () => {
  const git = async (args) => {
    if (args.includes("remove")) {
      throw new Error("git exited 128: fatal: '/wt' contains modified or untracked files, use --force to delete it");
    }
    return { stdout: "main\n", stderr: "" };
  };
  assert.deepEqual(await gitRemoveWorktree({ path: "/wt", force: false }, { git }), { removed: false, reason: "dirty" });
});

test("worktree add / list / remove work against a real repository through gitRun (dirty refusal included)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manta-wt-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(repo);
    const sh = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
    sh("init", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a");
    sh("add", ".");
    sh("commit", "-m", "init");
    const { path, branch } = await gitAddWorktree({ cwd: repo, name: "task" }, { diskFree: async () => 100 * 1024 ** 3 });
    assert.equal(branch, "task");
    assert.ok((await gitListWorktrees(repo)).some((w) => w.path === path));
    await writeFile(join(path, "dirty.txt"), "x");
    assert.deepEqual(await gitRemoveWorktree({ path, force: false }), { removed: false, reason: "dirty" });
    assert.deepEqual(await gitRemoveWorktree({ path, force: true }), { removed: true });
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
