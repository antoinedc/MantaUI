import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { HEAD_HEADER } from "../shared/workerProtocol/index.mjs";
import { createGit } from "./git.mjs";
import { commit, git, makeRemote } from "./testServer.mjs";

// The machine's real git against the box's real `createBundles`, no double in between.
function world(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-rewrite-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const box = makeRemote(join(root, "box"));
  const branch = "task/one";
  box.commit("two.txt", "2\n");
  const base = box.head();
  const heads = new Map();
  const store = { tx: (fn) => fn(), getDelivered: (k) => heads.get(k) ?? null, putDelivered: (k, h) => void heads.set(k, h) };
  const bundles = createBundles({ store, repoDir: () => box.dir, tmpRoot: () => join(root, "box-tmp"), fetchForge: async () => ({ repo: box.dir, branch: "main" }) });
  let run = { key: "j:1", params: { workdir: { branch, baseSha: base } } };
  const api = async (path, init = {}) => {
    const url = new URL(path, "http://box");
    try {
      if (init.method === "PUT") return Response.json(await bundles.receive(run, init.body, init.headers[HEAD_HEADER], () => true));
      let body = null;
      const sent = await bundles.base(run, (url.searchParams.get("have") ?? "").split(",").filter(Boolean), async (stream) => {
        body = Buffer.concat(await stream.toArray());
      });
      return new Response(sent ? body : null, { status: sent ? 200 : 204 });
    } catch (e) {
      return Response.json({ error: e.message }, { status: e.status ?? 500 });
    }
  };
  const repo = join(root, "machine", "repo");
  const machine = createGit({ repo, api, tmp: join(root, "tmp") });
  const round = async (attempt, baseSha) => {
    run = { key: `j:${attempt}`, params: { workdir: { branch, baseSha } } };
    const { path } = await machine.checkout({ jobId: "j", attempt, workdir: { source: "bundle", branch, baseSha } });
    return { jobId: "j", attempt, path, branch, baseSha };
  };
  return { box, base, repo, machine, round, tip: () => git(box.dir, "rev-parse", `refs/heads/${branch}`) };
}

test("reset to the base after a delivery, then a new commit (a reviewer that took the reviewed branch in): it reaches the box", async (t) => {
  const w = world(t);
  const args = await w.round(1, w.base);
  commit(w.repo, "reviewed.txt", "r\n");
  await w.machine.deliver(args);
  git(w.repo, "reset", "-q", "--hard", w.base);
  const report = commit(w.repo, "report.md", "ok\n");
  assert.equal((await w.machine.deliver(args)).delivered, true);
  assert.equal(w.tip(), report);
});

test("rebased onto a default branch that squash-merged the base, after a delivery: it reaches the box, and a follow-up starts from it", async (t) => {
  const w = world(t);
  const args = await w.round(1, w.base);
  commit(w.repo, "work.txt", "w\n");
  await w.machine.deliver(args);
  // main went another way: the run's base is not in the new history
  git(w.repo, "checkout", "-q", "-b", "newmain", `${w.base}~1`);
  commit(w.repo, "squash.txt", "s\n");
  git(w.repo, "checkout", "-q", args.branch);
  git(w.repo, "rebase", "-q", "--onto", "newmain", w.base);
  const head = git(w.repo, "rev-parse", "HEAD");
  assert.equal((await w.machine.deliver(args)).delivered, true);
  assert.equal(w.tip(), head);
  await w.round(2, w.tip());
  assert.equal(git(w.repo, "rev-parse", "HEAD"), head);
});
