// HTTP.kept, end to end: the machine's real git (src/worker/git.mjs) against the real gateway and a real project folder. What a task left
// in no delivered commit ends up on `refs/manta/kept/<jobId>` of the box (spec 2026-12-29-save-leftovers-from-machines).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gitRun } from "../../server/gitExec.mjs";
import { createKeptWork } from "../../server/keptWork.mjs";
import { createBundles } from "./bundles.mjs";
import { HTTP, HEAD_HEADER } from "../../shared/workerProtocol/constants.mjs";
import { createSaveWork } from "../../shared/saveWork.mjs";
import { createGit } from "../../worker/git.mjs";
import { createApi } from "../../worker/link.mjs";
import { commit, createRig, git, until } from "./rig.mjs";

const REF = "refs/manta/kept/j1";
const keptPath = (jobId) => HTTP.kept.replace(":jobId", jobId).replace(":attempt", "1");

async function setup(t, options) {
  const rig = await createRig(t, options);
  const a = await rig.task("w1", "j1");
  const repo = join(rig.dir, "machine", "repo");
  const api = createApi({ url: () => `http://127.0.0.1:${rig.port}`, credential: () => a.credential });
  const logs = [];
  const machine = createGit({ repo, api, tmp: join(rig.dir, "machine", "tmp"), log: (level, msg) => logs.push(msg) });
  const ids = { jobId: "j1", attempt: 1 };
  await machine.checkout({ ...ids, workdir: a.params.workdir });
  git(repo, "config", "user.name", "w");
  git(repo, "config", "user.email", "w@example.com");
  const keep = () => machine.keep({ ...ids, path: repo, baseSha: rig.baseSha });
  const deliver = () => machine.deliver({ ...ids, path: repo, branch: a.branch, baseSha: rig.baseSha });
  const boxRefs = () => git(rig.repo, "for-each-ref", "--format=%(refname)", "refs/manta").split("\n").filter(Boolean);
  /** A bundle of the machine's own making, sent as the machine would. */
  const put = async (refs, head, { jobId = "j1", exclude = [`^${rig.baseSha}`], credential = a.credential } = {}) => {
    const file = join(rig.dir, `up-${Math.random().toString(36).slice(2)}.bundle`);
    git(repo, "bundle", "create", "--quiet", file, ...refs, ...exclude);
    return rig.http("PUT", keptPath(jobId), { credential, body: readFileSync(file), headers: { [HEAD_HEADER]: head } });
  };
  return { rig, a, repo, machine, ids, keep, deliver, boxRefs, put, logs };
}

/** The saved state on a fresh checkout of the box's project, as a follow-up finds it. */
async function restore(s) {
  const kept = createKeptWork({ git: gitRun });
  const found = await kept.find(s.rig.repo, "j1");
  const fresh = join(s.rig.dir, "follow-up");
  git(s.rig.repo, "worktree", "add", "--quiet", "--detach", fresh, found.head);
  await kept.apply(fresh, found);
  return { fresh, found };
}

test("uncommitted work reaches the box and comes back on a fresh checkout; the box writes the commit, with its own date", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "a.txt"), "changed\n");
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  const before = Math.floor(Date.now() / 1000);
  const { kept } = await s.keep();
  assert.deepEqual(s.boxRefs(), [REF]);
  assert.equal(git(s.rig.repo, "rev-parse", REF), kept.sha);
  assert.ok(Number(git(s.rig.repo, "log", "-1", "--format=%ct", REF)) >= before);
  assert.equal(s.rig.store.getDelivered("j1:1"), null, "the branch was not moved");
  const { fresh, found } = await restore(s);
  assert.equal(found.machine, true);
  assert.equal(found.branch, s.a.branch);
  assert.equal(found.head, s.rig.baseSha);
  assert.equal(readFileSync(join(fresh, "a.txt"), "utf8"), "changed\n");
  assert.equal(readFileSync(join(fresh, "new.txt"), "utf8"), "new\n");
});

test("a clean folder whose commits are on the box sends nothing", async (t) => {
  const s = await setup(t);
  commit(s.repo, "c.txt");
  await s.deliver();
  assert.deepEqual(await s.keep(), { kept: null });
  assert.deepEqual(s.boxRefs(), []);
});

test("a machine date in the past does not shorten the 30 days", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  git(s.repo, "add", "-A");
  const tree = git(s.repo, "write-tree");
  const old = (...args) => execFileSync("git", ["-C", s.repo, "commit-tree", tree, ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "@1000000 +0000", GIT_AUTHOR_DATE: "@1000000 +0000" } }).trim();
  const index = old("-p", s.rig.baseSha, "-m", "index");
  const head = old("-p", s.rig.baseSha, "-p", index, "-m", "unsaved work of task j1\n\nbranch: --evil");
  git(s.repo, "update-ref", REF, head);
  assert.equal((await s.put([REF], head)).status, 200);
  assert.ok(Number(git(s.rig.repo, "log", "-1", "--format=%ct", REF)) > 1700000000);
  assert.match(git(s.rig.repo, "log", "-1", "--format=%B", REF), /branch: HEAD\nfrom: machine$/, "not a branch name: not taken over");
});

test("a branch the box refused, commits of other branches and a detached HEAD are carried by the reference", async (t) => {
  const s = await setup(t);
  // somebody else's commits on the task's branch: the box refuses the upload of it
  git(s.rig.repo, "branch", s.a.branch, s.rig.baseSha);
  git(s.rig.repo, "checkout", "--quiet", s.a.branch);
  commit(s.rig.repo, "theirs.txt");
  git(s.rig.repo, "checkout", "--quiet", "main");
  const mine = commit(s.repo, "mine.txt");
  await assert.rejects(s.deliver(), (e) => e.code === "refused");
  git(s.repo, "checkout", "--quiet", "-b", "side", s.rig.baseSha);
  const side = commit(s.repo, "side.txt");
  git(s.repo, "checkout", "--quiet", "--detach", s.rig.baseSha);
  const loose = commit(s.repo, "loose.txt");
  const { kept } = await s.keep();
  for (const sha of [mine, side, loose]) git(s.rig.repo, "merge-base", "--is-ancestor", sha, kept.sha);
  git(s.rig.repo, "fsck", "--full");
});

test("a second state keeps the first under a name of its own; the same one sent again does not", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "one\n");
  const first = (await s.keep()).kept.sha;
  await s.keep();
  await s.keep();
  assert.equal(s.boxRefs().length, 1);
  writeFileSync(join(s.repo, "new.txt"), "two\n");
  const second = (await s.keep()).kept.sha;
  assert.equal(git(s.rig.repo, "rev-parse", REF), second);
  assert.equal(s.boxRefs().length, 2);
  assert.ok(git(s.rig.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/manta").includes(`${REF}.`));
  assert.equal(git(s.rig.repo, "show", `${first}:new.txt`), "one");
});

test("refused: a second ref, another ref's name, a wrong head, not a saved state, unrelated history, another task's run", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  await s.keep();
  const saved = git(s.repo, "rev-parse", REF);
  git(s.rig.repo, "update-ref", "-d", REF);
  git(s.repo, "update-ref", "refs/manta/kept/other", saved);
  assert.equal((await s.put([REF, "refs/manta/kept/other"], saved)).status, 409);
  assert.equal((await s.put(["refs/manta/kept/other"], saved)).status, 409);
  assert.equal((await s.put([REF], s.rig.baseSha)).status, 409);
  const plain = commit(s.repo, "c.txt");
  git(s.repo, "update-ref", REF, plain);
  assert.equal((await s.put([REF], plain)).status, 409);
  const tree = git(s.repo, "rev-parse", "HEAD^{tree}");
  const orphan = git(s.repo, "commit-tree", tree, "-m", "o");
  const index = git(s.repo, "commit-tree", tree, "-p", orphan, "-m", "i");
  const unrelated = git(s.repo, "commit-tree", tree, "-p", orphan, "-p", index, "-m", "u");
  git(s.repo, "update-ref", REF, unrelated);
  assert.equal((await s.put([REF], unrelated, { exclude: [] })).status, 409);
  assert.deepEqual(s.boxRefs(), []);

  const other = await s.rig.task("w2", "j2");
  git(s.repo, "update-ref", REF, saved);
  assert.equal((await s.put([REF], saved, { credential: other.credential })).status, 403);
  assert.deepEqual(s.boxRefs(), []);
});

test("an upload over the attempt's quota is refused without costing the credential", async (t) => {
  const s = await setup(t, { limits: { attemptBytes: 200_000, keptReserveBytes: 100_000 } });
  writeFileSync(join(s.repo, "big.bin"), randomBytes(150_000));
  assert.deepEqual(await s.keep(), { kept: null, failed: true, retry: false });
  assert.match(s.logs.join("\n"), /HTTP 429/);
  assert.deepEqual(s.boxRefs(), []);
  writeFileSync(join(s.repo, "big.bin"), "small\n");
  assert.ok((await s.keep()).kept, "the credential still works");
});

test("a server without the route (an older box) is not asked again; a cut upload is", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  const answering = (api) => createGit({ repo: s.repo, api, tmp: join(s.rig.dir, "machine", "tmp2"), log: () => {} }).keep({ ...s.ids, path: s.repo, baseSha: s.rig.baseSha });
  assert.deepEqual(await answering(async () => new Response("{}", { status: 404 })), { kept: null, failed: true, retry: false });
  assert.deepEqual(await answering(async () => Promise.reject(new TypeError("fetch failed"))), { kept: null, failed: true, retry: true });
  assert.deepEqual(await answering(async () => new Response("{}", { status: 500 })), { kept: null, failed: true, retry: true });
});

test("a folder the run never opened (its branch was rewritten) is saved all the same", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  const { kept } = await s.machine.keep({ ...s.ids, baseSha: "0".repeat(40) });
  assert.ok(kept.sha);
});

test("a result names a saved state only when it is the one the box wrote", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "new.txt"), "new\n");
  const { kept } = await s.keep();
  const result = (sha) => ({
    jobId: "j1", attempt: 1, epoch: 1, outcome: "done", endCode: "completed", resultText: "ok", at: 1,
    git: { branch: s.a.branch, baseSha: s.rig.baseSha, headSha: s.rig.baseSha, delivered: true, commits: 0, kept: { sha, notes: ["n"] } },
  });
  s.a.worker.durable("job.result", result(kept.sha));
  await until(() => s.rig.results.length === 1);
  assert.deepEqual(s.rig.results[0].git.kept, { sha: kept.sha, notes: ["n"] });

  const b = await s.rig.task("w2", "j2");
  b.worker.durable("job.result", { ...result(kept.sha), jobId: "j2" });
  await until(() => s.rig.results.length === 2);
  assert.equal(s.rig.results[1].git.kept, undefined);
});

test("the folder that made a save says it has that one, by the box's own commit of it, and no other", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, "draft.txt"), "v1\n");
  const { kept } = await s.keep();
  const next = (sha) => s.machine.checkout({ ...s.ids, workdir: { ...s.a.params.workdir, kept: { sha, head: s.rig.baseSha } } });
  assert.equal((await next(kept.sha)).restored, "there");
  const other = git(s.rig.repo, "commit-tree", `${kept.sha}^{tree}`, "-p", s.rig.baseSha, "-m", "another");
  assert.equal((await next(other)).restored, "failed");
  assert.equal(readFileSync(join(s.repo, "draft.txt"), "utf8"), "v1\n", "nothing was written over");
});

test("a folder the code never came to has nothing to save", async (t) => {
  const s = await setup(t);
  const empty = join(s.rig.dir, "empty");
  assert.deepEqual(await s.machine.keep({ ...s.ids, path: empty, baseSha: s.rig.baseSha }), { kept: null });
  git(s.rig.dir, "init", "--quiet", empty);
  assert.deepEqual(await s.machine.keep({ ...s.ids, path: empty, baseSha: s.rig.baseSha }), { kept: null });
});

for (const [when, answers, left] of [
  ["when its checks end", [false], "nothing"],
  ["while its objects were taken in", [true, false], "no reference"],
]) {
  test(`an upload whose task was taken away ${when} leaves ${left} in the project`, async (t) => {
    const s = await setup(t);
    writeFileSync(join(s.repo, "draft.txt"), "a draft that must not stay\n");
    const blob = git(s.repo, "hash-object", "draft.txt");
    const { saveAnyway } = createSaveWork({ git: gitRun, addTimeoutMs: 60_000 });
    const state = await saveAnyway({ worktree: s.repo, taskId: "j1", savedAt: Date.now(), base: s.rig.baseSha, have: [s.rig.baseSha] });
    const file = join(s.rig.dir, "refused.bundle");
    git(s.repo, "bundle", "create", "--quiet", file, REF, `^${s.rig.baseSha}`);
    const bundles = createBundles({ store: s.rig.store, repoDir: () => s.rig.repo, tmpRoot: () => join(s.rig.dir, "keep-tmp") });
    const run = { key: "j1:1", params: { workdir: s.a.params.workdir } };
    const holds = () => answers.shift() ?? false;
    await assert.rejects(bundles.keep("j1", run, createReadStream(file), state.sha, holds), (e) => e.status === 403);
    assert.deepEqual(s.boxRefs(), []);
    assert.equal(s.rig.store.getDelivered("kept:j1:1"), null);
    if (left === "nothing") assert.throws(() => git(s.rig.repo, "cat-file", "-e", blob), "the draft is not in the project's store");
  });
}

test("a submodule commit is named although the parent's commit reached the box", async (t) => {
  const s = await setup(t);
  const lib = join(s.rig.dir, "lib");
  git(s.rig.dir, "init", "--quiet", lib);
  commit(lib, "lib.txt");
  git(s.repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib, "sub");
  git(s.repo, "commit", "--quiet", "-m", "sub");
  await s.deliver();
  const { kept } = await s.keep();
  assert.deepEqual(kept?.left, { count: 1, files: [{ path: "sub", bytes: 0 }] });
  // (a task that starts from that commit left the pointer as it found it)
  assert.deepEqual(await s.machine.keep({ ...s.ids, path: s.repo, baseSha: git(s.repo, "rev-parse", "HEAD") }), { kept: null });
});
