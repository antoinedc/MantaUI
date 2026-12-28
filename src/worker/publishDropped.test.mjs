import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { createAgentPublisher } from "../server/agentPublish.mjs";
import { createGitRunner } from "../server/gitExec.mjs";
import { HEAD_HEADER } from "../shared/workerProtocol/index.mjs";
import { createGit } from "./git.mjs";
import { createLoopback } from "./loopback.mjs";
import { commit, git, makeRemote } from "./testServer.mjs";

// The machine's real git and publish address, the box's real receive and real publish, a bare repository as the public remote.
async function world(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-leak-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const box = makeRemote(join(root, "box"));
  const branch = "task/one";
  box.commit("two.txt", "2\n");
  const base = box.head();
  const pub = join(root, "public.git");
  git(root, "init", "-q", "--bare", "-b", "main", pub);
  git(box.dir, "remote", "add", "origin", pub);
  git(box.dir, "push", "-q", "origin", "main");
  const heads = new Map();
  const store = { tx: (fn) => fn(), getDelivered: (k) => heads.get(k) ?? null, putDelivered: (k, h) => void heads.set(k, h) };
  const bundles = createBundles({ store, repoDir: () => box.dir, tmpRoot: () => join(root, "box-tmp"), fetchForge: async () => ({ repo: box.dir, branch: "main" }) });
  let state = null;
  const publisher = createAgentPublisher({
    git: createGitRunner(), copiesDir: join(root, "copies"),
    store: { read: async () => structuredClone(state), write: async (s) => void (state = structuredClone(s)) },
    sessionDirectory: async () => box.dir, projectDirectory: async () => box.dir, machineBranch: async () => branch,
    allowLocalRemotes: true, log: () => {},
    forge: { findOpenPullRequest: async () => ({ ok: true, pr: null }), createPullRequest: async () => ({ ok: true, pr: { url: "u", number: 1, draft: true } }) },
  });
  let run, args;
  const api = async (path, init = {}) => {
    const url = new URL(path, "http://box");
    try {
      if (init.method === "PUT") return Response.json(await bundles.receive(run, init.body, init.headers[HEAD_HEADER], () => true));
      let body = null;
      const sent = await bundles.base(run, (url.searchParams.get("have") ?? "").split(",").filter(Boolean), async (s) => { body = Buffer.concat(await s.toArray()); });
      return new Response(sent ? body : null, { status: sent ? 200 : 204 });
    } catch (e) { return Response.json({ error: e.message }, { status: e.status ?? 500 }); }
  };
  const repo = join(root, "machine", "repo");
  const machine = createGit({ repo, api, tmp: join(root, "tmp") });
  const round = async (attempt, baseSha) => {
    run = { key: `j:${attempt}`, params: { workdir: { branch, baseSha } } };
    const { path } = await machine.checkout({ jobId: "j", attempt, workdir: { source: "bundle", branch, baseSha } });
    return (args = { jobId: "j", attempt, path, branch, baseSha });
  };
  const loopback = createLoopback({
    core: { toolCall: async () => ({ status: 200, body: await publisher.publish({ sessionID: "s" }) }) },
    ready: Promise.resolve(), ulid: () => "c", conversationOf: async () => "conv", rootConversation: () => "conv", flush: async () => {},
    deliver: async () => { const r = await machine.deliver(args); if (!r.delivered) throw new Error("the upload to the box failed"); },
  });
  const url = await loopback.listen(0);
  t.after(() => loopback.close());
  const publish = async () => (await fetch(`${url}/api/agent/publish`, { method: "POST", body: JSON.stringify({ sessionID: "s" }) })).json();
  const isPublic = (sha) => { try { git(pub, "cat-file", "-e", sha); return true; } catch { return false; } };
  return { box, base, repo, machine, round, publish, isPublic, pub, branch, deliver: () => machine.deliver(args), tip: () => git(box.dir, "rev-parse", `refs/heads/${branch}`) };
}
const PRIVATE = "customer list: Ada, Grace\n"; // private, and nothing a pattern scan knows

/** Somebody commits on the task's branch on the box. */
function commitOnBox(w, onto) {
  const wt = join(w.box.dir, "..", "wt");
  git(w.box.dir, "worktree", "add", "-q", "--detach", wt, onto);
  const sha = commit(wt, "person.txt", "p\n");
  git(w.box.dir, "worktree", "remove", "--force", wt);
  git(w.box.dir, "update-ref", `refs/heads/${w.branch}`, sha);
  return sha;
}

test("reset to the base, nothing new, publish: the dropped commit is not published", async (t) => {
  const w = await world(t);
  await w.round(1, w.base);
  const secret = commit(w.repo, "private.txt", PRIVATE);
  await w.deliver();
  git(w.repo, "reset", "-q", "--hard", w.base);
  const r = await w.publish();
  assert.equal(w.isPublic(secret), false, "LEAK");
  assert.equal(r.error, "nothing_to_publish"); // not a check that could not run
});
test("a follow-up that resets to before its base, then publishes: the dropped commit is not published", async (t) => {
  const w = await world(t);
  await w.round(1, w.base);
  const secret = commit(w.repo, "private.txt", PRIVATE);
  await w.deliver();
  await w.round(2, w.tip());
  git(w.repo, "reset", "-q", "--hard", w.base);
  const r = await w.publish();
  assert.equal(w.isPublic(secret), false, "LEAK");
  assert.equal(r.error, "nothing_to_publish"); // not a check that could not run
});
test("a follow-up after a reset does not bring the dropped commit back", async (t) => {
  const w = await world(t);
  await w.round(1, w.base);
  const secret = commit(w.repo, "private.txt", PRIVATE);
  await w.deliver();
  git(w.repo, "reset", "-q", "--hard", w.base);
  await w.deliver().catch(() => {});
  await w.round(2, w.tip());
  assert.notEqual(git(w.repo, "rev-parse", "HEAD"), secret);
});
test("a rewrite that drops a commit and adds a commit: published without the old one", async (t) => {
  const w = await world(t);
  await w.round(1, w.base);
  const secret = commit(w.repo, "private.txt", PRIVATE);
  await w.deliver();
  git(w.repo, "reset", "-q", "--hard", w.base);
  const good = commit(w.repo, "good.txt", "g\n");
  const r = await w.publish();
  assert.equal(r.ok, true);
  assert.equal(git(w.pub, "rev-parse", w.branch), good);
  assert.equal(w.isPublic(secret), false);
});
test("somebody's commit on the branch, then the machine resets to its base with nothing new: theirs stays, nothing published", async (t) => {
  const w = await world(t);
  await w.round(1, w.base);
  const first = commit(w.repo, "a.txt", "a\n"); await w.deliver();
  const theirs = commitOnBox(w, first);
  git(w.repo, "reset", "-q", "--hard", w.base);
  const r = await w.publish();
  assert.equal(w.tip(), theirs);
  assert.equal(r.error, "delivery_failed");
});
