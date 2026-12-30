// The end of a task, whole: the runner with the machine's real git against the box's real `createBundles`, so that what the result names
// is what the box holds (spec 2026-12-29-save-leftovers-from-machines). The engine and the link are doubles.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { HEAD_HEADER, workLeftOn } from "../shared/workerProtocol/index.mjs";
import { uncommittedFiles } from "../shared/workerProtocol/runReducer.mjs";
import { createGit } from "./git.mjs";
import { createRunner } from "./runner.mjs";
import { commit, git, makeRemote } from "./testServer.mjs";

const BRANCH = "task/one";
const REF = "refs/manta/kept/j";

/**
 * One task from its preparation to its result. `work(repo, box)` is what the agent does; `box(repo)` sets the server's project up first;
 * `refuseKept`: the status the box answers a saved state with. → { result, box, repo, keeps }
 */
async function task(t, { work = () => {}, before = () => {}, refuseKept, saverBreaks, noCode, setUp = () => {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "manta-keep-end-"));
  const box = makeRemote(join(root, "box"));
  box.commit("two.txt", "2\n");
  setUp({ box });
  const repo = join(root, "machine", "repo");
  const heads = new Map();
  const store = { tx: (fn) => fn(), getDelivered: (k) => heads.get(k) ?? null, putDelivered: (k, h) => void heads.set(k, h) };
  const bundles = createBundles({ store, repoDir: () => box.dir, tmpRoot: () => join(root, "box-tmp") });
  const workdir = { source: "bundle", branch: BRANCH, baseSha: box.head() };
  const run = { key: "j:1", params: { workdir } };
  let keeps = 0;
  const api = async (path, init = {}) => {
    const url = new URL(path, "http://box");
    try {
      if (url.pathname.endsWith("/kept.bundle")) {
        keeps++;
        if (refuseKept) return Response.json({ error: "no" }, { status: refuseKept });
        return Response.json(await bundles.keep("j", run, init.body, init.headers[HEAD_HEADER], () => true));
      }
      if (init.method === "PUT") return Response.json(await bundles.receive(run, init.body, init.headers[HEAD_HEADER], () => true));
      if (noCode) return Response.json({ error: "no" }, { status: 500 });
      let body = null;
      const sent = await bundles.base(run, (url.searchParams.get("have") ?? "").split(",").filter(Boolean), async (stream) => {
        body = Buffer.concat(await stream.toArray());
      });
      return new Response(sent ? body : null, { status: sent ? 200 : 204 });
    } catch (e) {
      return Response.json({ error: e.message }, { status: e.status ?? 500 });
    }
  };
  const machine = createGit({ repo, api, tmp: join(root, "tmp") });
  if (saverBreaks) machine.keep = async () => Promise.reject(new Error("the folder can't be read"));
  before({ box, repo });

  let status = "preparing";
  let result;
  let prepared;
  const core = {
    jobs: () => ({ "j:1": { status } }),
    connection: () => 1,
    answered: async () => 1,
    job: async (_key, name, args) => {
      if (name === "prepared") prepared = true;
      if (name === "outcome") prepared = false;
      if (name === "finished") result = args;
    },
  };
  const engine = {};
  const runner = createRunner({ core, engine, git: machine, dir: join(root, "runner"), log: () => {} });
  t.after(async () => {
    runner.close();
    await rm(root, { recursive: true, force: true });
  });
  const step = (name) => runner.perform({ step: name, jobId: "j", attempt: 1, epoch: 1, params: { convId: "c", session: { id: "s" }, workdir, limits: { ceilingMs: 3_600_000 } } });
  await step("prepare");
  if (prepared) {
    git(repo, "config", "user.name", "w");
    git(repo, "config", "user.email", "w@example.com");
    work(repo, box);
  }
  status = "finishing";
  await step("finish");
  return { result, box, repo, keeps: () => keeps };
}

const saved = ({ box, result }, file) => {
  assert.equal(git(box.dir, "rev-parse", REF), result.git.kept.sha);
  return git(box.dir, "show", `${result.git.kept.sha}:${file}`);
};

test("an edited and an untracked file are on the box, and the result names that state", async (t) => {
  const done = await task(t, {
    work: (repo) => {
      writeFileSync(join(repo, "README.md"), "edited\n");
      writeFileSync(join(repo, "new.txt"), "untracked\n");
    },
  });
  assert.equal(saved(done, "README.md"), "edited");
  assert.equal(saved(done, "new.txt"), "untracked");
  assert.equal(done.result.git.uncommitted.count, 2, "the machine is still kept: this step changes nothing a user sees");
});

test("work put in git stash is on the box, and the machine is not taken for empty", async (t) => {
  const done = await task(t, {
    work: (repo) => {
      writeFileSync(join(repo, "README.md"), "stashed\n");
      git(repo, "stash", "-q");
    },
  });
  const { uncommitted, kept } = done.result.git;
  assert.deepEqual(uncommitted, { count: 1, paths: ["1 stash entry"] });
  assert.deepEqual(uncommittedFiles(done.result.git), { count: 0, files: [], stranded: ["1 stash entry"] });
  assert.equal(workLeftOn(done.result.git), true);
  git(done.box.dir, "merge-base", "--is-ancestor", git(done.repo, "rev-parse", "refs/stash"), kept.sha);
});

test("a branch the box refused is saved all the same", async (t) => {
  let mine;
  const done = await task(t, {
    work: (repo, box) => {
      git(box.dir, "checkout", "-q", "-b", BRANCH);
      commit(box.dir, "theirs.txt", "theirs\n");
      git(box.dir, "checkout", "-q", "main");
      mine = commit(repo, "mine.txt", "mine\n");
    },
  });
  assert.equal(done.result.git.delivered, false);
  git(done.box.dir, "merge-base", "--is-ancestor", mine, done.result.git.kept.sha);
});

test("a folder whose branch was rewritten is never opened, and is saved without a path", async (t) => {
  const done = await task(t, {
    before: ({ box, repo }) => {
      // an earlier round left the task's branch beside the run's base: they share history and have gone different ways
      git(box.dir, "clone", "-q", box.dir, repo);
      git(repo, "checkout", "-q", "-b", BRANCH, "HEAD~1");
      commit(repo, "elsewhere.txt", "elsewhere\n");
      writeFileSync(join(repo, "left.txt"), "left\n");
    },
  });
  assert.equal(done.result.git.branch, null, "it was not opened");
  assert.equal(saved(done, "left.txt"), "left");
});

test("a clean folder names no saved state and sends none", async (t) => {
  const done = await task(t);
  assert.equal("kept" in done.result.git, false);
  assert.equal(done.keeps(), 0);
  assert.equal(workLeftOn(done.result.git), false);
});

test("the task's branch deleted and nothing else to see: what was on it is not known, so the machine is kept", async (t) => {
  const done = await task(t, {
    work: (repo) => {
      git(repo, "checkout", "-q", "--detach");
      git(repo, "branch", "-D", BRANCH);
    },
  });
  assert.equal(done.result.git.uncommitted.count, 0);
  assert.equal(workLeftOn(done.result.git), true);
});

test("a reused folder that can't be opened, and whose save fails: not known to be empty, so the machine is kept", async (t) => {
  const done = await task(t, {
    refuseKept: 409,
    before: ({ box, repo }) => {
      // an earlier round left the branch behind the run's base and, in the way of bringing it up, a file of its own
      git(box.dir, "clone", "-q", box.dir, repo);
      git(repo, "checkout", "-q", "-b", BRANCH, "HEAD~1");
      writeFileSync(join(repo, "two.txt"), "the only copy\n");
    },
  });
  assert.equal(done.result.git.branch, null, "it was not opened");
  assert.equal("uncommitted" in done.result.git, false);
  assert.equal(workLeftOn(done.result.git), true);
});

test("a new folder whose code never came: nothing was left, and the short time applies as before", async (t) => {
  const done = await task(t, { noCode: true });
  assert.deepEqual(done.result.git.uncommitted, { count: 0, paths: [] });
  assert.equal(workLeftOn(done.result.git), false);
});

/** The project gets a submodule that no checkout here fills: git's status says nothing of what is put in its folder. */
function withSubmodule({ box }) {
  writeFileSync(join(box.dir, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n');
  git(box.dir, "update-index", "--add", "--cacheinfo", `160000,${box.head()},sub`);
  git(box.dir, "add", ".gitmodules");
  git(box.dir, "commit", "-qm", "a submodule");
}
const draftInSubmodule = (repo) => {
  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "sub", "draft.txt"), "draft\n");
};
const SUB = { count: 1, files: [{ path: "sub", bytes: 0 }] };

for (const status of [undefined, 409, 500]) {
  test(`a draft that a clean status hides is reported as left out, ${status ? `also when the box takes no save (${status})` : "with the save"}`, async (t) => {
    const done = await task(t, { setUp: withSubmodule, work: draftInSubmodule, refuseKept: status });
    assert.equal(done.result.git.uncommitted.count, 0);
    assert.deepEqual(done.result.git.left, SUB);
    assert.equal("kept" in done.result.git, !status);
    assert.equal(workLeftOn(done.result.git), true);
  });
}

test("the folder can't be looked through for a save: a clean status is not taken for nothing left", async (t) => {
  const done = await task(t, { saverBreaks: true });
  assert.equal("uncommitted" in done.result.git, false);
  assert.equal(workLeftOn(done.result.git), true);
});

test("a path the status lists twice is one file", async (t) => {
  const done = await task(t, { work: (repo) => git(repo, "rm", "-q", "--cached", "two.txt") });
  assert.deepEqual(done.result.git.uncommitted, { count: 1, paths: ["two.txt"] });
});

for (const status of [404, 409, 413, 429]) {
  test(`a box that answers ${status} is asked once, and the result goes out without a saved state`, async (t) => {
    const done = await task(t, { refuseKept: status, work: (repo) => writeFileSync(join(repo, "new.txt"), "new\n") });
    assert.equal(done.keeps(), 1);
    assert.equal("kept" in done.result.git, false);
    assert.equal(done.result.git.delivered, true);
  });
}
