// `git_publish` from a task on a machine, over real git on every side: the machine's clone and its bundle upload, the coordinator's
// check of it on the box's project folder, the machine's loopback address, the publisher, and a bare folder standing for the forge.
// Another branch is checked out in the project folder throughout: none of it may ever reach the forge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { HEAD_HEADER } from "../shared/workerProtocol/index.mjs";
import { createGit } from "../worker/git.mjs";
import { createLoopback } from "../worker/loopback.mjs";
import { commit, git, makeRemote } from "../worker/testServer.mjs";
import { createAgentPublisher } from "./agentPublish.mjs";
import { createGitRunner } from "./gitExec.mjs";

const BRANCH = "manta/fix-1";

async function world(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-machine-publish-"));
  const forge = join(root, "forge.git");
  const project = makeRemote(join(root, "project"));
  const base = project.head();
  git(root, "clone", "-q", "--bare", project.dir, forge);
  git(project.dir, "remote", "add", "origin", forge);
  git(project.dir, "checkout", "-q", "-b", "someone-elses-work");
  commit(project.dir, "unfinished.txt", "not the task's\n");

  let uploads = null; // the status every upload is answered with, when set
  const delivered = new Map();
  const bundles = createBundles({
    store: { getDelivered: (k) => delivered.get(k), putDelivered: (k, v) => delivered.set(k, v), tx: (fn) => fn() },
    repoDir: () => project.dir,
    tmpRoot: () => join(root, "coordinator-tmp"),
  });
  let run; // the attempt that is running
  const api = async (path, init = {}) => {
    if (init.method !== "PUT") {
      const chunks = [];
      const sent = await bundles.base(run, [], async (stream) => {
        for await (const c of stream) chunks.push(c);
      });
      return sent ? new Response(Buffer.concat(chunks)) : new Response(null, { status: 204 });
    }
    if (uploads) return new Response("no", { status: uploads });
    return new Response(JSON.stringify(await bundles.receive(run, Readable.fromWeb(init.body), init.headers[HEAD_HEADER], () => true)));
  };

  let state = null;
  const publisher = createAgentPublisher({
    git: createGitRunner(),
    copiesDir: join(root, "agent-repos"),
    store: { read: async () => structuredClone(state), write: async (s) => void (state = structuredClone(s)) },
    sessionDirectory: async () => project.dir,
    projectDirectory: async () => project.dir,
    machineBranch: async () => BRANCH,
    allowLocalRemotes: true,
    forge: {
      findOpenPullRequest: async () => ({ ok: true, pr: null }),
      createPullRequest: async () => ({ ok: true, pr: { url: "https://forge.test/pr/1", number: 1, draft: true } }),
    },
    log: () => {},
  });

  /** An attempt of the task on a fresh machine, and its `git_publish`. */
  async function machine(attempt, from) {
    run = { key: `j:${attempt}`, params: { workdir: { branch: BRANCH, baseSha: from } } };
    const repo = join(root, `machine-${attempt}`, "repo");
    const worker = createGit({ repo, api, tmp: join(root, "machine-tmp") });
    const ids = { jobId: "j", attempt };
    await worker.checkout({ ...ids, workdir: { source: "bundle", branch: BRANCH, baseSha: from, author: { name: "t", email: "t@t" } } });
    const loopback = createLoopback({
      core: { toolCall: async () => ({ status: 200, body: await publisher.publish({ sessionID: "ses-1" }) }) },
      ready: Promise.resolve(),
      ulid: () => "call-1",
      conversationOf: async () => "conv-1",
      flush: async () => {},
      async deliver() {
        const r = await worker.deliver({ ...ids, path: repo, branch: BRANCH, baseSha: from });
        if (!r.delivered) throw new Error("the upload to the box failed");
      },
    });
    const url = await loopback.listen(0);
    t.after(() => loopback.close());
    const publish = async () => (await fetch(`${url}/api/agent/publish`, { method: "POST", body: JSON.stringify({ sessionID: "ses-1" }) })).json();
    return { repo, publish };
  }

  t.after(() => rmSync(root, { recursive: true, force: true }));
  const onForge = () => Object.fromEntries(git(forge, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").split("\n").map((l) => l.split(" ")));
  return { base, project, machine, onForge, failUploads: (status) => (uploads = status) };
}

test("a commit made just before publishing is published, and only the task's branch", async (t) => {
  const w = await world(t);
  const m = await w.machine(1, w.base);
  const head = commit(m.repo, "fix.txt", "fixed\n");
  const r = await m.publish();
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(w.onForge(), { main: w.base, [BRANCH]: head });
});

test("a follow-up round on a new machine publishes its own newest commit", async (t) => {
  const w = await world(t);
  const first = await w.machine(1, w.base);
  const one = commit(first.repo, "fix.txt", "fixed\n");
  assert.equal((await first.publish()).ok, true);
  const second = await w.machine(2, one);
  const two = commit(second.repo, "more.txt", "more\n");
  const r = await second.publish();
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(w.onForge(), { main: w.base, [BRANCH]: two });
});

test("a delivery that fails pushes nothing, not even what was delivered before", async (t) => {
  const w = await world(t);
  const m = await w.machine(1, w.base);
  const one = commit(m.repo, "fix.txt", "fixed\n");
  assert.equal((await m.publish()).ok, true);
  commit(m.repo, "more.txt", "more\n");
  w.failUploads(500);
  const r = await m.publish();
  assert.equal(r.ok, false);
  assert.equal(r.error, "delivery_failed");
  assert.deepEqual(w.onForge(), { main: w.base, [BRANCH]: one });
});

test("a task with no commits of its own has nothing to publish", async (t) => {
  const w = await world(t);
  const r = await (await w.machine(1, w.base)).publish();
  assert.equal(r.error, "nothing_to_publish");
  assert.deepEqual(w.onForge(), { main: w.base });
});

test("#113: a task on a machine that changes a workflow is refused, and nothing reaches the forge", async (t) => {
  const w = await world(t);
  const m = await w.machine(1, w.base);
  mkdirSync(join(m.repo, ".github", "workflows"), { recursive: true });
  commit(m.repo, ".github/workflows/x.yml", "on: push\n");
  const r = await m.publish();
  assert.equal(r.error, "ci_config_changed", r.message);
  assert.deepEqual(r.paths, [".github/workflows/x.yml"]);
  assert.deepEqual(w.onForge(), { main: w.base });
});
