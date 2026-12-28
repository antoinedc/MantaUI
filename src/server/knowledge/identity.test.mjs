import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rename, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { BOX_ID, SLUG_RE, createIdentityResolver, createProjectRegistry, emptyRegistry, normalizeRemote, parseMainWorktree, parseRemotes, pickRemoteName, slugFor, slugName } from "./identity.mjs";
import { execGitRunner, makeRepo, tmpDir } from "./testHelpers.mjs";

const git = execGitRunner();
const resolver = () => createIdentityResolver({ git, cacheMs: 0 });

test("normalizeRemote: ssh and https forms of a forge repo agree; credentials and .git are stripped", () => {
  const a = normalizeRemote("git@github.com:Acme/Widget.git");
  const b = normalizeRemote("https://user:tok@github.com/acme/widget");
  assert.equal(a.id, "github.com/acme/widget");
  assert.equal(b.id, a.id);
  assert.equal(a.name, "widget");
});

test("normalizeRemote: another host → host/path, host lowercased, scheme/credentials/.git stripped, path case kept", () => {
  assert.equal(normalizeRemote("ssh://git@Git.Example.COM:2222/Team/Repo.git").id, "git.example.com/Team/Repo");
  assert.equal(normalizeRemote("https://tok@git.example.com/Team/Repo/").id, "git.example.com/Team/Repo");
  assert.equal(normalizeRemote("git@git.example.com:team/repo.git").id, "git.example.com/team/repo");
  assert.equal(normalizeRemote("/srv/git/repo.git"), null);
  assert.equal(normalizeRemote("file:///srv/git/repo.git"), null);
  assert.equal(normalizeRemote(""), null);
  assert.equal(normalizeRemote(undefined), null);
});

test("parseRemotes: names and each remote's FIRST fetch URL from `git remote -v`; push lines and junk add no URL", () => {
  const out = ["origin\thttps://github.com/acme/w.git (fetch)", "origin\thttps://github.com/acme/w.git (push)", "origin\thttps://mirror.example/w.git (push)", "up stream\tx (fetch)", "upstream\tgit@github.com:o/w.git (fetch)", "pushonly\tp (push)", "junk"].join("\n");
  const { names, fetchUrls } = parseRemotes(out);
  assert.deepEqual([...new Set(names)], ["origin", "upstream", "pushonly"]);
  assert.equal(fetchUrls.get("origin"), "https://github.com/acme/w.git");
  assert.equal(fetchUrls.get("upstream"), "git@github.com:o/w.git");
  assert.equal(fetchUrls.has("pushonly"), false);
  assert.deepEqual(parseRemotes("").names, []);
  assert.deepEqual(parseRemotes(undefined).names, []);
});

test("resolve: the remote's URL is read with insteadOf rewriting applied, as `remote get-url` gave it (one `remote -v` run, real git)", async () => {
  const root = await makeRepo({ remote: "gh:acme/rewritten.git" });
  await git.run(["config", "url.https://github.com/.insteadOf", "gh:"], { cwd: root });
  const a = await resolver().resolve(root);
  assert.equal(a.canonicalId, "github.com/acme/rewritten");
  assert.equal(a.kind, "remote");
});

test("pickRemoteName: origin, else the alphabetically first", () => {
  assert.equal(pickRemoteName(["upstream", "origin"]), "origin");
  assert.equal(pickRemoteName(["zeta", "alpha"]), "alpha");
  assert.equal(pickRemoteName([]), null);
});

test("parseMainWorktree takes the first worktree entry", () => {
  assert.equal(parseMainWorktree("worktree /a/main\nHEAD x\n\nworktree /a/wt\nHEAD y\n"), "/a/main");
});

test("slug shape: <name>-<10 hex>, name cut to 40, no dots, matches the pinned regex", () => {
  const s = slugFor("github.com/acme/widget", "Widget.Core_v2");
  assert.match(s, SLUG_RE);
  assert.match(s, /^widget-core-v2-[0-9a-f]{10}$/);
  const long = slugFor("x", "a".repeat(100));
  assert.equal(long.length, 40 + 1 + 10);
  assert.match(long, SLUG_RE);
  assert.match(slugFor("x", "!!!"), /^project-[0-9a-f]{10}$/);
  assert.equal(slugName("  -Hello World- "), "hello-world");
});

test("slug collisions: same repo name under different owners get different slugs", () => {
  assert.notEqual(slugFor("github.com/a/tool", "tool"), slugFor("github.com/b/tool", "tool"));
});

test("resolve: remote repo → remote id; worktrees share the id; the main worktree is the root", async () => {
  const root = await makeRepo({ remote: "git@github.com:acme/widget.git" });
  const wt = join(await tmpDir("knowledge-wt-"), "wt");
  await git.run(["worktree", "add", "-q", wt, "-b", "feature"], { cwd: root });
  const r = resolver();
  const a = await r.resolve(root);
  const b = await r.resolve(wt);
  assert.equal(a.canonicalId, "github.com/acme/widget");
  assert.equal(b.canonicalId, a.canonicalId);
  assert.equal(b.repoRoot, await realpath(root));
  assert.equal(a.kind, "remote");
});

test("resolve: no remote → path:<realpath of the main worktree>; origin beats other remotes; first alpha otherwise", async () => {
  const noRemote = await makeRepo();
  const r = resolver();
  const x = await r.resolve(noRemote);
  assert.equal(x.canonicalId, `path:${await realpath(noRemote)}`);
  assert.equal(x.kind, "path");
  const two = await makeRepo({ remotes: { upstream: "https://github.com/o/up.git", origin: "https://github.com/o/mine.git" } });
  assert.equal((await r.resolve(two)).canonicalId, "github.com/o/mine");
  const alpha = await makeRepo({ remotes: { zeta: "https://github.com/o/z.git", beta: "https://github.com/o/b.git" } });
  assert.equal((await r.resolve(alpha)).canonicalId, "github.com/o/b");
});

test("resolve: a folder outside any repository is a project of its own, keyed by its real path and named after the folder; a missing directory is null", async () => {
  const plain = await tmpDir("knowledge-plain-");
  const r = resolver();
  const x = await r.resolve(plain);
  assert.equal(x.canonicalId, `path:${await realpath(plain)}`);
  assert.equal(x.kind, "path");
  assert.equal(x.name, basename(plain));
  assert.equal(x.repoRoot, await realpath(plain));
  assert.equal(await r.resolve(join(plain, "nope")), null);
  assert.equal(await r.resolve(""), null);
});

test("resolve: the box user's home folder and Manta's own folders stay the `box` pseudo-project, whatever is in them", async () => {
  const home = await tmpDir("knowledge-home-");
  const manta = join(home, ".manta");
  await mkdir(manta, { recursive: true });
  const r = createIdentityResolver({ git, cacheMs: 0, home, isBoxFolder: (dir) => dir === manta });
  for (const dir of [home, manta]) {
    const x = await r.resolve(dir);
    assert.equal(x.canonicalId, BOX_ID, dir);
    assert.equal(x.kind, "box");
  }
  const handbook = join(home, "handbook");
  await mkdir(handbook);
  assert.equal((await r.resolve(handbook)).kind, "path", "a folder inside the home folder is its own project");
});

test("resolve: home, / and Manta's own folders are `box` also when git is set up in them (a dotfiles home); a folder inside is still its own project", async () => {
  const home = await tmpDir("knowledge-home-git-");
  const manta = join(home, ".manta");
  await mkdir(manta, { recursive: true });
  for (const dir of [home, manta]) {
    await git.run(["init", "-q"], { cwd: dir });
    await writeFile(join(dir, "f"), "x");
    await git.run(["add", "-A"], { cwd: dir });
    await git.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"], { cwd: dir });
  }
  const asked = [];
  const spy = { run: (args, o) => (asked.push(o.cwd), git.run(args, o)) };
  const r = createIdentityResolver({ git: spy, cacheMs: 0, home, isBoxFolder: (dir) => dir === manta });
  for (const dir of [home, manta]) {
    const x = await r.resolve(dir);
    assert.equal(x.canonicalId, BOX_ID, dir);
    assert.equal(x.kind, "box");
  }
  assert.deepEqual(asked, [], "git isn't asked about them at all");
  // the filesystem root, even if git there answered as a repository
  const everythingIsARepo = { run: async (args) => (args[0] === "rev-parse" ? "/\n" : args[0] === "worktree" ? "worktree /\n" : "") };
  const root = await createIdentityResolver({ git: everythingIsARepo, cacheMs: 0, home }).resolve("/");
  assert.equal(root.canonicalId, BOX_ID);
  assert.equal(root.kind, "box");
  // a folder inside the home folder that is a repository is its own project
  const inner = join(home, "work");
  await mkdir(inner);
  await git.run(["init", "-q"], { cwd: inner });
  assert.equal((await r.resolve(inner)).kind, "path");
});

test("registry: two plain folders are two projects; running git init in one later keeps it the same project", async () => {
  const reg = registry();
  const base = await tmpDir("knowledge-plains-");
  const handbook = join(base, "handbook");
  const recipes = join(base, "recipes");
  await mkdir(handbook);
  await mkdir(recipes);
  const a = await reg.identify(handbook);
  const b = await reg.identify(recipes);
  assert.notEqual(a.slug, b.slug);
  assert.equal(a.displayName, "handbook");
  assert.deepEqual((await reg.get(a.slug)).paths, [await realpath(handbook)]);

  // later, git init (and a first commit) in the handbook: the same project, not a new one
  await git.run(["init", "-q"], { cwd: handbook });
  assert.equal((await reg.identify(handbook)).slug, a.slug);
  await writeFile(join(handbook, "page.md"), "x");
  await git.run(["add", "-A"], { cwd: handbook });
  await git.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"], { cwd: handbook });
  const after = await reg.identify(handbook);
  assert.equal(after.slug, a.slug);
  assert.equal(after.created, false);
  assert.equal((await reg.list()).length, 2);
});

function registry(saved = []) {
  let doc = emptyRegistry();
  return createProjectRegistry({
    resolver: resolver(),
    load: async () => doc,
    save: async (d, message) => {
      doc = JSON.parse(JSON.stringify(d));
      saved.push(message);
    },
  });
}

test("registry: registers once, shares the slug across worktrees, persists with a message", async () => {
  const saved = [];
  const reg = registry(saved);
  const root = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const wt = join(await tmpDir("knowledge-wt2-"), "wt");
  await git.run(["worktree", "add", "-q", wt, "-b", "f"], { cwd: root });
  const a = await reg.identify(root);
  assert.equal(a.created, true);
  assert.match(a.slug, SLUG_RE);
  assert.equal(a.displayName, "widget");
  const b = await reg.identify(wt);
  assert.equal(b.slug, a.slug);
  assert.equal(b.created, false);
  assert.match(saved[0], /Register project/);
  assert.equal((await reg.list()).length, 1);
});

test("registry: a remote added later keeps the slug and records the path id as an alias", async () => {
  const reg = registry();
  const root = await makeRepo();
  const first = await reg.identify(root);
  assert.match((await reg.get(first.slug)).canonicalId, /^path:/);
  const oldId = (await reg.get(first.slug)).canonicalId;
  await git.run(["remote", "add", "origin", "git@github.com:acme/later.git"], { cwd: root });
  const second = await reg.identify(root);
  assert.equal(second.slug, first.slug);
  assert.equal(second.canonicalId, "github.com/acme/later");
  const p = await reg.get(first.slug);
  assert.deepEqual(p.aliases, [oldId]);
  assert.equal((await reg.findById(oldId)).slug, first.slug);
  assert.equal((await reg.list()).length, 1);
});

test("registry: a renamed remote at the same path finds the existing project; the old id becomes an alias", async () => {
  const reg = registry();
  const root = await makeRepo({ remote: "https://github.com/acme/old-name.git" });
  const first = await reg.identify(root);
  await git.run(["remote", "set-url", "origin", "https://github.com/acme/new-name.git"], { cwd: root });
  const second = await reg.identify(root);
  assert.equal(second.slug, first.slug);
  assert.deepEqual((await reg.get(first.slug)).aliases, ["github.com/acme/old-name"]);
});

test("registry: a moved directory (with a remote) is the same project; a path-only project follows `movedFrom`", async () => {
  const reg = registry();
  const base = await tmpDir("knowledge-move-");
  const a = join(base, "a");
  const withRemote = await makeRepo({ remote: "https://github.com/acme/moved.git", dir: a });
  const first = await reg.identify(withRemote);
  const b = join(base, "b");
  await rename(withRemote, b);
  assert.equal((await reg.identify(b)).slug, first.slug);

  const pathOnly = await makeRepo({ dir: join(base, "p1") });
  const p1 = await reg.identify(pathOnly);
  const moved = join(base, "p2");
  await rename(pathOnly, moved);
  const rid = await reg.identify(moved, { movedFrom: pathOnly });
  assert.equal(rid.slug, p1.slug);
  assert.match((await reg.get(p1.slug)).canonicalId, new RegExp(`p2$`));
  void mkdir;
});

test("registry: an unresolvable directory identifies as null and registers nothing", async () => {
  const reg = registry();
  assert.equal(await reg.identify("/definitely/not/here"), null);
  assert.equal((await reg.list()).length, 0);
});

// ---- R3-B2: only git's own "not a git repository" means `box` ----
function scriptedGit(fail) {
  const calls = [];
  return {
    calls,
    run: async (args, o) => {
      calls.push(args.join(" "));
      const f = fail(args);
      if (f) throw f;
      return execGitRunner().run(args, o);
    },
  };
}
const gitErr = (message, code) => Object.assign(new Error(message), { stderr: message, code });

test("resolve: a git timeout or a dubious-ownership refusal is unresolved (null) and never cached; only 'not a git repository' is a plain folder", async () => {
  const root = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  for (const failure of [gitErr("spawn git ETIMEDOUT", "ETIMEDOUT"), gitErr("fatal: detected dubious ownership in repository at '/x'")]) {
    let broken = true;
    const g = scriptedGit((args) => (broken && args[0] === "rev-parse" ? failure : null));
    const r = createIdentityResolver({ git: g, cacheMs: 60_000 });
    assert.equal(await r.resolve(root), null);
    broken = false; // the same directory is retried, not served from a cache
    assert.equal((await r.resolve(root)).canonicalId, "github.com/acme/widget");
  }
  // a later command failing is just as unresolved (never a wrong path:/box identity)
  const g2 = scriptedGit((args) => (args[0] === "remote" && args[1] === "-v" ? gitErr("spawn git ETIMEDOUT", "ETIMEDOUT") : null));
  assert.equal(await createIdentityResolver({ git: g2, cacheMs: 0 }).resolve(root), null);
  const plain = await tmpDir("knowledge-plain-");
  const plainFolder = await createIdentityResolver({ git: scriptedGit(() => null), cacheMs: 0 }).resolve(plain);
  assert.equal(plainFolder.kind, "path");
  const reg = createProjectRegistry({ resolver: createIdentityResolver({ git: scriptedGit((a) => (a[0] === "rev-parse" ? gitErr("ETIMEDOUT", "ETIMEDOUT") : null)), cacheMs: 0 }), load: async () => emptyRegistry(), save: async () => {} });
  assert.equal(await reg.identify(root), null);
});

// ---- R3-S6 ----
test("the registry records the repository's root commit", async () => {
  const reg = registry();
  const root = await makeRepo({ remote: "https://github.com/acme/first.git" });
  const first = await reg.identify(root);
  assert.match((await reg.get(first.slug)).rootCommit, /^[0-9a-f]{40}$/);
});

test("registry: a reused folder with a different root commit is not carried over (controlled root commits)", async () => {
  let doc = emptyRegistry();
  const resolve = (canonicalId, rootCommit) => ({ canonicalId, name: canonicalId.split("/").pop(), repoRoot: "/reused", kind: "remote", pathId: "path:/reused", rootCommit });
  let current = resolve("github.com/acme/first", "a".repeat(40));
  const reg = createProjectRegistry({ resolver: { resolve: async () => current }, load: async () => doc, save: async (d) => (doc = JSON.parse(JSON.stringify(d))) });
  const first = await reg.identify("/reused");
  current = resolve("github.com/acme/second", "b".repeat(40));
  const second = await reg.identify("/reused");
  assert.notEqual(second.slug, first.slug);
  // same root commit → carried
  current = resolve("github.com/acme/second-renamed", "b".repeat(40));
  assert.equal((await reg.identify("/reused")).slug, second.slug);
  // a legacy project with no stored root commit and a non-path id is not carried either
  doc.projects[first.slug].rootCommit = undefined;
  current = resolve("github.com/acme/third", "c".repeat(40));
  const third = await reg.identify("/reused");
  assert.notEqual(third.slug, first.slug);
  assert.notEqual(third.slug, second.slug);
  // a path: project follows (nothing else to compare)
  let cur2 = { canonicalId: "path:/old", name: "old", repoRoot: "/old", kind: "path", pathId: "path:/old", rootCommit: "d".repeat(40) };
  const reg2 = createProjectRegistry({ resolver: { resolve: async () => cur2 }, load: async () => emptyRegistry(), save: async () => {} });
  const p = await reg2.identify("/old");
  cur2 = { canonicalId: "github.com/acme/now-remote", name: "now-remote", repoRoot: "/old", kind: "remote", pathId: "path:/old", rootCommit: "e".repeat(40) };
  assert.equal((await reg2.identify("/old")).slug, p.slug);
});

test("registry loader drops hand-edited entries with malformed slugs", async () => {
  const good = "alpha-0123456789";
  const reg = createProjectRegistry({
    resolver: resolver(),
    load: async () => ({ version: 1, projects: { [good]: { slug: good, canonicalId: "github.com/o/a", aliases: ["x", 5], paths: [], displayName: "a" }, "../evil": { slug: "../evil", canonicalId: "x", aliases: [], paths: [] }, "bad-0123456789": { slug: "other-0123456789", canonicalId: "y", aliases: [], paths: [] } } }),
    save: async () => {},
  });
  const list = await reg.list();
  assert.deepEqual(list.map((p) => p.slug), [good]);
  assert.deepEqual(list[0].aliases, ["x"]);
});

test("registry.remove: takes one project out of the list and saves; the folder is untouched and identifying it registers the same project again; a failed save changes nothing", async () => {
  const saved = [];
  const reg = registry(saved);
  const [one, two] = [await makeRepo({ remote: "https://github.com/acme/widget.git" }), await makeRepo({ remote: "https://github.com/acme/other.git" })];
  const [a, b] = [await reg.identify(one), await reg.identify(two)];
  assert.equal(await reg.remove("nope-0123456789"), null, "an unknown slug removes nothing");
  const removed = await reg.remove(a.slug);
  assert.equal(removed.slug, a.slug);
  assert.deepEqual((await reg.removed()).map((p) => [p.slug, p.paths]), [[a.slug, removed.paths]]);
  assert.ok(removed.paths.length > 0);
  assert.deepEqual((await reg.list()).map((p) => p.slug), [b.slug]);
  assert.equal(await reg.get(a.slug), null);
  assert.equal(saved.at(-1), `Remove project ${a.slug}`);
  assert.equal(await reg.lookup(one), null, "the folder no longer answers with the project");
  assert.deepEqual(await reg.removedSlugs(), [a.slug]);
  assert.equal(await reg.identify(one), null, "a background read of the folder doesn't list it again");
  assert.deepEqual((await reg.list()).map((p) => p.slug), [b.slug]);
  assert.equal((await reg.identify(one, { userOpened: true })).slug, a.slug, "a conversation the user opens in the folder lists the same project");
  assert.deepEqual(await reg.removedSlugs(), []);
  // a save that fails puts the project back and says so
  let failing = false;
  const flaky = createProjectRegistry({ resolver: resolver(), load: async () => emptyRegistry(), save: async () => { if (failing) throw new Error("disk full"); } });
  const c = await flaky.identify(one);
  failing = true;
  await assert.rejects(flaky.remove(c.slug), /disk full/);
  assert.equal((await flaky.get(c.slug))?.slug, c.slug);
  assert.deepEqual(await flaky.removedSlugs(), [], "and it isn't listed as removed");
});

test("N7: a plain resolve (and a repeat identify of a known project) never runs rev-list; registration does, once", async () => {
  const root = await makeRepo({ remote: "https://github.com/acme/lazyroot.git" });
  const calls = [];
  const git = { run: (args, o) => (calls.push(args[0]), execGitRunner(root).run(args, o)) };
  const resolver = createIdentityResolver({ git, cacheMs: 0 });
  const r = await resolver.resolve(root);
  assert.equal(r.kind, "remote");
  assert.equal(calls.includes("rev-list"), false, "resolving costs no rev-list");
  assert.equal(Object.keys(r).includes("rootCommitOf"), false);
  let doc = emptyRegistry();
  const reg = createProjectRegistry({ resolver, load: async () => doc, save: async (d) => { doc = d; } });
  const first = await reg.identify(root);
  assert.equal(calls.filter((c) => c === "rev-list").length, 1, "registering a new project computes it");
  assert.match(doc.projects[first.slug].rootCommit, /^[0-9a-f]{40}$/);
  calls.length = 0;
  await reg.identify(root);
  await reg.identify(root);
  assert.equal(calls.includes("rev-list"), false, "a known project with a recorded root commit never recomputes it");
});

test("registry.lookup: a READ-ONLY identify — a registered folder answers with its project, an unknown one with null, and nothing is ever registered or saved", async () => {
  const saved = [];
  const reg = registry(saved);
  const known = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const stranger = await makeRepo({ remote: "https://github.com/acme/other.git" });
  const first = await reg.identify(known);
  const savesBefore = saved.length;
  assert.equal((await reg.lookup(known)).slug, first.slug);
  const wt = join(await tmpDir("knowledge-lookup-wt-"), "wt");
  await git.run(["worktree", "add", "-q", wt, "-b", "g"], { cwd: known });
  assert.equal((await reg.lookup(wt)).slug, first.slug, "a worktree is the same project");
  assert.equal(await reg.lookup(stranger), null, "an unregistered repository is not registered by looking at it");
  assert.equal(await reg.lookup("/does/not/exist"), null);
  assert.equal(await reg.lookup(""), null);
  assert.equal((await reg.list()).length, 1);
  assert.equal(saved.length, savesBefore, "no save, no commit");
});

test("resolve: a cold lookup asks git's three questions at once, and many askers about one folder share ONE lookup (the Fleet page asks about the same folders at the same time)", async () => {
  const root = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const real = execGitRunner();
  let running = 0;
  let peak = 0;
  let calls = 0;
  const slow = {
    run: async (args, opts) => {
      calls += 1;
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 20));
      try {
        return await real.run(args, opts);
      } finally {
        running -= 1;
      }
    },
  };
  const r = createIdentityResolver({ git: slow, cacheMs: 60_000 });
  const answers = await Promise.all([r.resolve(root), r.resolve(root), r.resolve(root)]);
  assert.ok(answers.every((a) => a.canonicalId === "github.com/acme/widget"));
  assert.equal(calls, 3, "rev-parse, worktree list, remote -v: once, not once per asker");
  assert.equal(peak, 3, `all three git questions ran together (peak ${peak})`);
});

test("resolve (staleMs): an answer that expired a moment ago is returned at once while one lookup renews it; beyond the stale window the caller waits; with staleMs 0 nothing changes", async () => {
  const root = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const real = execGitRunner();
  let calls = 0;
  let gate = null;
  const g = { run: async (args, opts) => (calls++, gate && (await gate), real.run(args, opts)) };
  let t = 1_000;
  const r = createIdentityResolver({ git: g, now: () => t, cacheMs: 100, staleMs: 1_000 });
  const first = await r.resolve(root);
  const callsAfterFirst = calls;
  t += 500; // expired, inside the stale window
  let release;
  gate = new Promise((res) => (release = res));
  const answered = await Promise.race([r.resolve(root), new Promise((res) => setTimeout(() => res("waited"), 50))]);
  assert.equal(answered.canonicalId, first.canonicalId, "served without waiting for git");
  await new Promise((res) => setTimeout(res, 20));
  assert.ok(calls > callsAfterFirst, "and a renewal was started");
  release();
  // the renewal runs real git, so it has no fixed duration: wait until its answer is the one served
  for (let i = 0; (await r.resolve(root)) === answered; i++) {
    assert.ok(i < 1_000, "the renewal never finished");
    await new Promise((res) => setTimeout(res, 10));
  }
  const renewed = calls;
  t += 5_000; // far beyond the stale window: the caller waits for a real lookup
  gate = null;
  assert.equal((await r.resolve(root)).canonicalId, first.canonicalId);
  assert.ok(calls > renewed);
  // staleMs 0: expired means a lookup, awaited
  const plain = createIdentityResolver({ git: g, now: () => t, cacheMs: 100 });
  await plain.resolve(root);
  t += 500;
  const before = calls;
  await plain.resolve(root);
  assert.ok(calls > before);
});

test("registry: two first reads at once share one load, so a slower one never drops a project registered in between", async () => {
  const loads = [];
  let saved = emptyRegistry();
  const reg = createProjectRegistry({
    resolver: { resolve: async (dir) => ({ canonicalId: `path:${dir}`, name: dir.slice(1), repoRoot: dir, kind: "path", pathId: `path:${dir}`, rootCommit: null }) },
    load: () => new Promise((done) => loads.push(() => done(emptyRegistry()))),
    save: async (d) => void (saved = JSON.parse(JSON.stringify(d))),
  });
  const registered = reg.identify("/one");
  await new Promise(setImmediate); // the registering reader asked for the file first
  const listed = reg.list();
  await new Promise(setImmediate); // and both are now waiting for it
  loads[0]();
  const one = await registered;
  for (const answer of loads.slice(1)) answer(); // a second load, if any, answers after the registration
  await listed;
  const two = await reg.identify("/two"); // the next save must still hold the first project
  assert.deepEqual(Object.keys(saved.projects).sort(), [one.slug, two.slug].sort());
  assert.equal(loads.length, 1);
});

test("registry: a first read that fails is not kept; the next caller reads again", async () => {
  let failing = true;
  const reg = createProjectRegistry({
    resolver: resolver(),
    load: async () => {
      if (failing) throw new Error("read failed");
      return emptyRegistry();
    },
    save: async () => {},
  });
  await assert.rejects(reg.list(), /read failed/);
  failing = false;
  assert.deepEqual(await reg.list(), []);
});

test("a strict lookup says it couldn't check instead of answering 'no project'", async () => {
  const registry = createProjectRegistry({ resolver: { resolve: async () => null }, load: async () => null, save: async () => {} });
  assert.equal(await registry.lookup("/x"), null);
  await assert.rejects(registry.lookup("/x", { strict: true }), /couldn't tell/);
});
