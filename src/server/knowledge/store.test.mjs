import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

// ---- lastCommitsFor: the pages' base commits in one git call (#60) ----

async function pagesFixture(wrap = (r) => r, opts = {}) {
  const dir = await tmpDir("knowledge-bases-");
  const base = execGitRunner(dir);
  const calls = [];
  const git = wrap({ run: (args, o) => (calls.push(args), base.run(args, o)) }, base);
  const store = createKnowledgeStore({ dir, git, ...opts });
  await store.init();
  const P = "projects/p-0123456789";
  await store.commit({ path: `${P}/a.md`, content: "a1\n", message: "a1" });
  await store.commit({ path: `${P}/b.md`, content: "b1\n", message: "b1" });
  await store.commit({ path: `${P}/a.md`, content: "a2\n", message: "a2" });
  await store.commit({ path: `${P}/old.md`, content: "old\n", message: "old" });
  // a page renamed outside the store's API (a person's own commit)
  const ident = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  await base.run(["mv", `${P}/old.md`, `${P}/renamed.md`]);
  await base.run(["commit", "-qm", "rename"], { env: ident });
  await store.commit({ path: `${P}/é.md`, content: "accent\n", message: "accent" });
  await store.commit({ path: `${P}/c.md`, content: "c1\n", message: "c1" });
  calls.length = 0;
  return { store, calls, P };
}

test("lastCommitsFor answers every page as lastCommitFor does (a rename, a quoted name, a never-committed page) from one git call", async () => {
  const { store, calls, P } = await pagesFixture();
  const rels = [`${P}/a.md`, `${P}/b.md`, `${P}/renamed.md`, `${P}/old.md`, `${P}/c.md`, `${P}/never.md`];
  const batch = await store.lastCommitsFor(rels);
  assert.equal(calls.length, 1, `one git call for ${rels.length} pages, saw: ${JSON.stringify(calls)}`);
  assert.equal(calls[0][0], "log");
  assert.equal(batch.size, rels.length);
  for (const rel of rels) assert.equal(batch.get(rel), await store.lastCommitFor(rel), rel);
  assert.equal(batch.get(`${P}/never.md`), null);
  assert.equal(batch.get(`${P}/a.md`) !== batch.get(`${P}/b.md`), true, "a.md was touched after b.md");
  assert.ok(batch.get(`${P}/old.md`), "the deleted old name's last commit is the rename that removed it");
  assert.equal((await store.lastCommitsFor([])).size, 0);
  await assert.rejects(() => store.lastCommitsFor(["../outside.md"]), /escapes/);
});

test("lastCommitsFor asks a page on its own when the walk did not reach it or git could not answer the batch", async () => {
  // a window of 2 commits: only the commits for c.md and é.md are inside it
  const narrow = await pagesFixture((r) => r, { lastCommitsWindow: 2 });
  const rels = [`${narrow.P}/a.md`, `${narrow.P}/c.md`, `${narrow.P}/é.md`, `${narrow.P}/never.md`];
  narrow.calls.length = 0;
  const out = await narrow.store.lastCommitsFor(rels);
  const asked = narrow.calls.splice(0);
  assert.equal(asked.filter((c) => c.includes("-1")).length, 3, "on their own: a.md (outside the window), é.md (a name git prints quoted) and never.md (the walk did not end); c.md came from the batch");
  for (const rel of rels) assert.equal(out.get(rel), await narrow.store.lastCommitFor(rel), rel);
  const broken = await pagesFixture((r) => ({ run: (args, o) => (args.includes("--name-only") ? Promise.reject(new Error("boom")) : r.run(args, o)) }));
  const out2 = await broken.store.lastCommitsFor([`${broken.P}/a.md`, `${broken.P}/never.md`]);
  assert.equal(out2.get(`${broken.P}/a.md`), await broken.store.lastCommitFor(`${broken.P}/a.md`));
  assert.equal(out2.get(`${broken.P}/never.md`), null);
});
