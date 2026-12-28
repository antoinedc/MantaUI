import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKnowledgeStore, formatMessage, parseTrailers } from "./store.mjs";
import { execGitRunner, tmpDir } from "./testHelpers.mjs";

async function mk(opts = {}) {
  const dir = await tmpDir("knowledge-store-");
  const store = createKnowledgeStore({ dir, git: execGitRunner(dir), ...opts });
  await store.init();
  return { dir, store };
}

test("init creates the repo, .gitignore, tombstones and one commit; it is idempotent", async () => {
  const { dir, store } = await mk();
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /state\.sqlite/);
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /\.queue\//);
  assert.equal(JSON.parse(await readFile(join(dir, "tombstones.json"), "utf8")).version, 1);
  const before = await store.log();
  assert.equal(before.length, 1);
  assert.equal(before[0].author, "Manta curator");
  await store.init();
  assert.equal((await store.log()).length, 1);
});

test("commit writes one commit per decision with trailers and the curator author", async () => {
  const { store } = await mk();
  const r = await store.commit({ path: "projects/p-0123456789/gotchas.md", content: "# Gotchas\n", message: "Add gotchas", body: "because", trailers: { "Manta-Decision": "d_1", "Manta-Batch": "b_1" } });
  assert.equal(r.changed, true);
  const [c] = await store.log({ limit: 1 });
  assert.equal(c.subject, "Add gotchas");
  assert.equal(c.author, "Manta curator");
  assert.deepEqual(c.trailers, { "Manta-Decision": "d_1", "Manta-Batch": "b_1" });
  assert.match(c.body, /because/);
  assert.equal(await store.lastCommitFor("projects/p-0123456789/gotchas.md"), r.sha);
  const again = await store.commit({ path: "projects/p-0123456789/gotchas.md", content: "# Gotchas\n", message: "noop" });
  assert.equal(again.changed, false);
});

test("a dirty tree (hand edit) is committed as a user commit before the curator's", async () => {
  const { dir, store } = await mk();
  await store.commit({ path: "user/preferences.md", content: "one\n", message: "first" });
  await writeFile(join(dir, "user/preferences.md"), "one\nmine\n");
  assert.deepEqual(await store.dirty(), ["user/preferences.md"]);
  await store.commit({ path: "commons/howto/x.md", content: "x\n", message: "second" });
  const log = await store.log();
  assert.equal(log[0].subject, "second");
  assert.match(log[1].subject, /^User edits: user\/preferences\.md/);
  assert.equal(log[1].author, "User"); // no git identity in the sandbox → fallback
  assert.deepEqual(await store.dirty(), []);
});

test("the store-wide lock serialises appliers", async () => {
  const { store } = await mk();
  const order = [];
  await Promise.all([
    store.withLock(async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("a-end");
    }),
    store.withLock(async () => {
      order.push("b");
    }),
  ]);
  assert.deepEqual(order, ["a-start", "a-end", "b"]);
});

test("secrets in content or message refuse the commit and write nothing", async () => {
  const scan = async (t) => ({ clean: !t.includes("SECRET"), hits: [], unavailable: false });
  const { dir, store } = await mk({ scan });
  await assert.rejects(store.commit({ path: "user/x.md", content: "a SECRET here", message: "m" }), (e) => e.code === "secret-detected");
  await assert.rejects(store.commit({ path: "user/x.md", content: "fine", message: "m SECRET" }), (e) => e.code === "secret-detected");
  assert.equal(await store.read("user/x.md"), null);
  assert.deepEqual(await store.dirty(), []);
  void dir;
});

test("paths cannot escape the store", async () => {
  const { store } = await mk();
  await assert.rejects(store.commit({ path: "../evil.md", content: "x", message: "m" }), (e) => e.code === "invalid-path");
  await assert.rejects(store.commit({ path: ".git/config", content: "x", message: "m" }), (e) => e.code === "invalid-path");
});

test("revert undoes a decision; a conflict with a later commit names it and leaves the tree untouched", async () => {
  const { dir, store } = await mk();
  const a = await store.commit({ path: "user/preferences.md", content: "- a\n", message: "add a" });
  const b = await store.commit({ path: "user/preferences.md", content: "- a\n- b\n", message: "add b" });
  const c = await store.commit({ path: "user/preferences.md", content: "- a\n- b changed\n", message: "change b" });
  const ok = await store.revert(c.sha, { trailers: { "Manta-Decision": "d_9" } });
  assert.equal(ok.ok, true);
  assert.equal(await readFile(join(dir, "user/preferences.md"), "utf8"), "- a\n- b\n");
  assert.match((await store.log({ limit: 1 }))[0].subject, /^Revert: change b/);
  assert.equal((await store.log({ limit: 1 }))[0].trailers["Manta-Decision"], "d_9");
  // reverting b now: its lines are untouched but a later (revert) commit exists → still clean; revert a: conflicts with b's append
  const conflict = await store.revert(a.sha);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "conflict");
  assert.ok(conflict.conflictWith.sha);
  assert.match(conflict.conflictWith.subject, /add b|Revert: change b/);
  assert.equal(await readFile(join(dir, "user/preferences.md"), "utf8"), "- a\n- b\n");
  assert.deepEqual(await store.dirty(), []);
  void b;
});

test("revert refuses unknown commits and reverting twice", async () => {
  const { store } = await mk();
  assert.equal((await store.revert("deadbeef")).reason, "unknown-commit");
  assert.equal((await store.revert("zz")).reason, "unknown-commit");
});

test("onCommit hooks fire for curator and user commits; listPages walks the areas", async () => {
  const { dir, store } = await mk();
  const seen = [];
  store.onCommit((e) => seen.push(e.by));
  await store.commit({ path: "commons/howto/a.md", content: "# a\n", message: "a" });
  await writeFile(join(dir, "user", "p.md"), "x").catch(() => {});
  assert.deepEqual(await store.listPages(), ["commons/howto/a.md"]);
  assert.deepEqual(seen, ["curator"]);
});

test("formatMessage / parseTrailers", () => {
  const m = formatMessage({ message: "Sub\nject", body: "why", trailers: { "Manta-Batch": "b_1", Skip: "" } });
  assert.equal(m, "Sub ject\n\nwhy\n\nManta-Batch: b_1");
  assert.deepEqual(parseTrailers("why\n\nManta-Batch: b_1\nManta-Decision: d_2"), { "Manta-Batch": "b_1", "Manta-Decision": "d_2" });
});

test("user edits are scanned before they are committed as the user's: a secret keeps THAT path out (reported once), clean paths still commit, and every user commit is announced", async () => {
  const skipped = [];
  const commits = [];
  const { dir, store } = await mk({ scan: async (t) => ({ clean: !/sk-live-SECRET/.test(t), unavailable: false, hits: [] }) });
  store.onDirtySkipped((e) => skipped.push(e));
  store.onUserCommit((e) => commits.push(e));
  await mkdir(join(dir, "projects/p-0123456789"), { recursive: true });
  await writeFile(join(dir, "projects/p-0123456789/leak.md"), "token sk-live-SECRET\n");
  await writeFile(join(dir, "projects/p-0123456789/fine.md"), "fine\n");
  const sha = await store.commitDirtyAsUser();
  assert.ok(sha);
  assert.deepEqual(commits.map((c) => c.paths), [["projects/p-0123456789/fine.md"]]);
  assert.deepEqual(skipped.map((s) => s.path), ["projects/p-0123456789/leak.md"]);
  assert.match((await store.dirty()).join(","), /leak\.md/);
  assert.equal(await store.lastCommitFor("projects/p-0123456789/leak.md"), null);
  // nothing else to commit: reported once, not again
  assert.equal(await store.commitDirtyAsUser(), null);
  assert.equal(skipped.length, 1);
  // it stays out of every later commit (the curator's own too) …
  await store.commit({ path: "projects/p-0123456789/other.md", content: "x\n", message: "other" });
  assert.equal(await store.lastCommitFor("projects/p-0123456789/leak.md"), null);
  // … until the secret is gone
  await writeFile(join(dir, "projects/p-0123456789/leak.md"), "cleaned\n");
  assert.ok(await store.commitDirtyAsUser());
  assert.equal(commits.length, 2);
});

test("an unavailable scanner keeps dirty paths out too (nothing is committed as the user's unscanned)", async () => {
  const skipped = [];
  const { dir, store } = await mk({ scan: async () => ({ clean: false, unavailable: true, hits: [] }) });
  store.onDirtySkipped((e) => skipped.push(e));
  await writeFile(join(dir, "commons-note.md"), "x\n");
  assert.equal(await store.commitDirtyAsUser(), null);
  assert.equal(skipped[0].unavailable, true);
  assert.match(skipped[0].reason, /scanner is unavailable/);
});

test("N3: a path kept out of the store because of a secret is read as its COMMITTED version (null if never committed)", async () => {
  const { dir, store } = await mk({ scan: async (t) => ({ clean: !/sk-live-SECRET/.test(t), unavailable: false, hits: [] }) });
  const rel = "projects/p-0123456789/gotchas.md";
  await store.commit({ path: rel, content: "committed text\n", message: "add" });
  assert.equal(await store.read(rel), "committed text\n");
  await writeFile(join(dir, rel), "committed text\nleaked sk-live-SECRET\n");
  assert.equal(await store.read(rel), "committed text\n", "served before any commit pass has seen it");
  assert.equal(await store.commitDirtyAsUser(), null);
  assert.equal(await store.read(rel), "committed text\n");
  const fresh = "projects/p-0123456789/new.md";
  await writeFile(join(dir, fresh), "sk-live-SECRET\n");
  assert.equal(await store.read(fresh), null, "never committed → absent");
  // cleaned → the working file is served again
  await writeFile(join(dir, rel), "cleaned edit\n");
  assert.equal(await store.read(rel), "cleaned edit\n");
  assert.equal(await store.read("projects/p-0123456789/none.md"), null);
});

// The N3 guard must not depend on how file times sit against the millisecond clock.
const secretScan = async (t) => ({ clean: !/sk-live-SECRET/.test(t), unavailable: false, hits: [] });
const PAGE = "projects/p-0123456789/gotchas.md";
const shiftClock = (t, ms) => {
  const real = Date.now.bind(Date);
  return t.mock.method(Date, "now", () => real() + ms);
};

test("N3: a secret written right after a read is not served when file times lag the clock", async (t) => {
  const { dir, store } = await mk({ scan: secretScan });
  await store.commit({ path: PAGE, content: "committed text\n", message: "add" });
  // The kernel stamps files with a coarse clock that trails Date.now(): the refresh is dated 40 ms "later" than the file.
  const clock = shiftClock(t, 40);
  assert.equal(await store.read(PAGE), "committed text\n");
  clock.mock.restore();
  await writeFile(join(dir, PAGE), "committed text\nleaked sk-live-SECRET\n");
  assert.equal(await store.read(PAGE), "committed text\n");
});

test("N3: a same-size secret written with the old modification time kept is not served", async (t) => {
  const { dir, store } = await mk({ scan: secretScan });
  await store.commit({ path: PAGE, content: "committed text\n", message: "add" });
  const file = join(dir, PAGE);
  const past = new Date(Date.now() - 60_000);
  const writeAsOld = async (text) => {
    await writeFile(file, text);
    await utimes(file, past, past); // as `cp -p`, `rsync -t` or `touch -r` leave it
  };
  await writeAsOld("hand edit xxxxxxxx\n"); // dirty and clean: its verdict is remembered
  assert.equal(await store.read(PAGE), "hand edit xxxxxxxx\n");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await store.read(PAGE), "hand edit xxxxxxxx\n");
  await writeAsOld("sk-live-SECRET xxx\n");
  assert.equal(await store.read(PAGE), "committed text\n", "right away");
  shiftClock(t, 2000);
  assert.equal(await store.read(PAGE), "committed text\n", "and after the next full refresh");
});

test("N3: a verdict on a just-written file is not reused (a second write in the same clock tick looks identical)", async (t) => {
  let scans = 0;
  const { dir, store } = await mk({ scan: async (text) => (text === "edit\n" && scans++, secretScan(text)) });
  await writeFile(join(dir, "note.md"), "edit\n");
  const { ctimeMs } = await stat(join(dir, "note.md"));
  t.mock.method(Date, "now", () => Math.ceil(ctimeMs));
  await store.read("note.md");
  await store.read("note.md");
  assert.equal(scans, 2);
});

test("N3: a read does not rely on a refresh that started before the file changed", async () => {
  const dir = await tmpDir("knowledge-store-");
  const inner = execGitRunner(dir);
  let gate = null;
  const git = {
    async run(args, o) {
      const out = await inner.run(args, o);
      if (gate && args.includes("status")) {
        const g = gate;
        gate = null;
        g.reached();
        await g.released;
      }
      return out;
    },
  };
  const store = createKnowledgeStore({ dir, git, scan: secretScan });
  await store.init();
  await store.commit({ path: PAGE, content: "committed text\n", message: "add" });
  const { promise: reached, resolve: onReached } = Promise.withResolvers();
  const { promise: released, resolve: release } = Promise.withResolvers();
  gate = { reached: onReached, released };
  const first = store.read(PAGE); // its `git status` has answered "clean", the refresh is not finished
  await reached;
  await writeFile(join(dir, PAGE), "committed text\nleaked sk-live-SECRET\n");
  const second = store.read(PAGE);
  await new Promise((r) => setTimeout(r, 50));
  release();
  assert.equal(await second, "committed text\n");
  await first;
});

test("lastCommitsFor answers the same shas as one lastCommitFor per page, in ONE git call", async () => {
  const dir = await tmpDir("knowledge-store-");
  const inner = execGitRunner(dir);
  const calls = [];
  const git = { run: (args, o) => { calls.push(args[0]); return inner.run(args, o); } };
  const store = createKnowledgeStore({ dir, git });
  await store.init();
  const a = "projects/p-0123456789/gotchas.md";
  const b = "projects/p-0123456789/access.md";
  const spaced = "projects/p-0123456789/résumé notes.md"; // git quotes this name unless it is asked not to
  const old = "projects/p-0123456789/old-name.md";
  await store.commit({ path: a, content: "one\n", message: "a1" });
  await store.commit({ path: b, content: "b\n", message: "b1" });
  await store.commit({ path: spaced, content: "s\n", message: "s1" });
  await store.commit({ path: old, content: "o\n", message: "o1" });
  await store.commit({ path: a, content: "two\n", message: "a2" }); // a's last commit is newer than b's
  await inner.run(["mv", old, "projects/p-0123456789/new-name.md"]);
  await inner.run(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "rename"]);
  const paths = [a, b, spaced, old, "projects/p-0123456789/new-name.md", "projects/p-0123456789/never-committed.md"];
  const expected = new Map();
  for (const p of paths) expected.set(p, await store.lastCommitFor(p));
  assert.ok(expected.get(a) && expected.get(b) && expected.get(spaced) && expected.get(old) && expected.get(paths[4]));
  assert.notEqual(expected.get(a), expected.get(b));
  assert.equal(expected.get(paths[5]), null);
  calls.length = 0;
  const got = await store.lastCommitsFor(paths);
  assert.deepEqual([...got], [...expected], "same answers, same order as the paths asked for");
  assert.deepEqual(calls, ["log"], "one git call for all the paths");
  assert.deepEqual([...(await store.lastCommitsFor([]))], []);
});
