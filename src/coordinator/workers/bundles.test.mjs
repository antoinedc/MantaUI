import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { BRANCH_DIFFERS_HEADER, REFS_HEADER } from "../../shared/workerProtocol/constants.mjs";
import { parseRefs } from "../../shared/workerProtocol/refs.mjs";
import { commit, createRig, git, until } from "./rig.mjs";

const path = (jobId, what) => `/worker/v1/runs/${jobId}/1/${what}`;

/** Everything on the box that a bundle must not change: the checkout's files and every ref but the run's branch. */
function snapshot(repo, except) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(`${relative(repo, p)} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
    }
  };
  walk(repo);
  return {
    files,
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)").split("\n").filter((l) => !l.startsWith(`refs/heads/${except} `)),
    head: readFileSync(join(repo, ".git", "HEAD"), "utf8"),
    config: readFileSync(join(repo, ".git", "config"), "utf8"),
    status: git(repo, "status", "--porcelain"),
  };
}

async function setup(t, options) {
  const rig = await createRig(t, options);
  git(rig.repo, "branch", "other");
  git(rig.repo, "tag", "v1");
  const a = await rig.task("w1", "j1");
  const before = snapshot(rig.repo, a.branch);
  const unchanged = () => assert.deepEqual(snapshot(rig.repo, a.branch), before);
  const branchHead = () => {
    try {
      return git(rig.repo, "rev-parse", "--verify", `refs/heads/${a.branch}`);
    } catch {
      return null;
    }
  };

  /** The machine's clone, made from the base bundle as the daemon would. */
  async function machine(name = "m") {
    const got = await rig.http("GET", path("j1", "base.bundle"), { credential: a.credential });
    assert.equal(got.status, 200, got.bytes.toString());
    const file = join(rig.dir, `${name}-base.bundle`);
    writeFileSync(file, got.bytes);
    const clone = join(rig.dir, name);
    execFileSync("git", ["clone", "--quiet", "--branch", a.branch, file, clone], { stdio: "pipe" });
    git(clone, "config", "user.name", "w");
    git(clone, "config", "user.email", "w@example.com");
    return clone;
  }
  const bundle = (clone, ...range) => {
    const file = join(rig.dir, `up-${Math.random().toString(36).slice(2)}.bundle`);
    git(clone, "bundle", "create", "--quiet", file, ...(range.length ? range : [`${rig.baseSha}..refs/heads/${a.branch}`]));
    return readFileSync(file);
  };
  const put = (body, head, extra = {}) => rig.http("PUT", path("j1", "work.bundle"), { credential: a.credential, body, headers: { "x-manta-head": head, ...extra.headers }, raw: extra.raw });
  return { rig, a, unchanged, branchHead, machine, bundle, put };
}

/** The server's copy of the forge (it borrows the project's objects); `push` moves one of its branches, unknown to the project. */
function forgeCopy(s) {
  const copy = join(s.rig.dir, "copy.git");
  execFileSync("git", ["clone", "--quiet", "--bare", "--shared", s.rig.repo, copy], { stdio: "pipe" });
  const work = join(s.rig.dir, "forge-work");
  execFileSync("git", ["clone", "--quiet", copy, work], { stdio: "pipe" });
  const push = (branch) => {
    const sha = commit(work, `${branch}.txt`);
    git(work, "push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`);
    return sha;
  };
  return { copy, push };
}

test("the base bundle brings a clone to the run's base; with nothing missing it is empty", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  assert.equal(git(clone, "rev-parse", "HEAD"), s.rig.baseSha);
  const have = (sha) => s.rig.http("GET", `${path("j1", "base.bundle")}?have=${sha}`, { credential: s.a.credential });
  assert.equal((await have(s.rig.baseSha)).status, 204);
  const parent = git(s.rig.repo, "rev-parse", `${s.rig.baseSha}~1`);
  const partial = await have(`${parent},${"0".repeat(40)},--upload-pack=x`);
  assert.equal(partial.status, 200);
  assert.ok(partial.bytes.toString("latin1").includes(`-${parent}`), "the known commit is not left out");
  s.unchanged();
  assert.equal(s.branchHead(), null, "a base bundle writes no ref in the project");
});

test("delivering creates the run's branch, then only moves it forward; nothing else changes", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  const first = commit(clone, "c.txt");
  const bytes = s.bundle(clone);
  assert.deepEqual((await s.put(bytes, first)).body, { headSha: first, commits: 1 });
  assert.equal(s.branchHead(), first);
  assert.deepEqual((await s.put(bytes, first)).body, { headSha: first, commits: 1 }, "the same upload again");
  const second = commit(clone, "d.txt");
  assert.deepEqual((await s.put(s.bundle(clone), second)).body, { headSha: second, commits: 2 });
  assert.equal(s.branchHead(), second);
  assert.equal(git(s.rig.repo, "show", `${s.a.branch}:d.txt`), "d.txt");
  s.unchanged();
  git(s.rig.repo, "fsck", "--full");
});

test("unrelated history is refused; a rewrite of delivered work replaces it", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  git(clone, "checkout", "--quiet", "--orphan", "island");
  const orphan = commit(clone, "o.txt");
  git(clone, "branch", "--force", s.a.branch, orphan);
  assert.equal((await s.put(s.bundle(clone, `refs/heads/${s.a.branch}`), orphan)).status, 409);
  git(clone, "checkout", "--quiet", "-B", s.a.branch, s.rig.baseSha);
  const good = commit(clone, "c.txt");
  assert.equal((await s.put(s.bundle(clone), good)).status, 200);
  git(clone, "reset", "--quiet", "--hard", s.rig.baseSha);
  const rewritten = commit(clone, "e.txt");
  assert.equal((await s.put(s.bundle(clone), rewritten)).status, 200);
  assert.equal(s.branchHead(), rewritten);
  assert.equal(git(s.rig.repo, "rev-parse", `${s.a.branch}@{1}`), good, "the replaced tip stays in the reflog");
  s.unchanged();
});

test("a branch somebody else moved on the box is not overwritten", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  git(s.rig.repo, "branch", s.a.branch, s.rig.baseSha);
  git(s.rig.repo, "checkout", "--quiet", s.a.branch);
  const theirs = commit(s.rig.repo, "theirs.txt");
  git(s.rig.repo, "checkout", "--quiet", "main");
  const mine = commit(clone, "mine.txt");
  assert.equal((await s.put(s.bundle(clone), mine)).status, 409);
  assert.equal(s.branchHead(), theirs);
});

test("another branch, a ref named main, several refs and a wrong head are refused", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  const head = commit(clone, "c.txt");
  for (const name of ["main", "other", "sneaky"]) git(clone, "branch", "--force", name, head);
  git(clone, "tag", "v1", head);
  for (const [what, refs, named] of [
    ["a ref named main", ["refs/heads/main"], head],
    ["another branch", ["refs/heads/other"], head],
    ["a tag", ["refs/tags/v1"], head],
    ["two refs", [`refs/heads/${s.a.branch}`, "refs/heads/sneaky"], head],
    ["another head than named", [`refs/heads/${s.a.branch}`], s.rig.baseSha],
  ]) {
    const r = await s.put(s.bundle(clone, `^${s.rig.baseSha}`, ...refs), named);
    assert.equal(r.status, 409, what);
  }
  assert.equal(s.branchHead(), null);
  s.unchanged();
});

test("HEAD as the bundle's ref moves only the run's branch", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  git(clone, "checkout", "--quiet", "-b", "main");
  const head = commit(clone, "c.txt");
  assert.equal((await s.put(s.bundle(clone, `${s.rig.baseSha}..HEAD`), head)).status, 200);
  assert.equal(s.branchHead(), head);
  s.unchanged();
});

test("a run whose branch is the default, checked out, or points elsewhere is never moved", async (t) => {
  for (const [what, prepare] of [
    ["checked out in a worktree", (s) => (git(s.rig.repo, "branch", s.a.branch), git(s.rig.repo, "worktree", "add", "--quiet", join(s.rig.dir, "wt"), s.a.branch))],
    ["a ref pointing at main", (s) => git(s.rig.repo, "symbolic-ref", `refs/heads/${s.a.branch}`, "refs/heads/other")],
    ["the remote's default branch", (s) => git(s.rig.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${s.a.branch}`)],
  ]) {
    await t.test(what, async (t) => {
      const s = await setup(t);
      const clone = await s.machine();
      prepare(s);
      const other = git(s.rig.repo, "rev-parse", "other");
      const head = commit(clone, "c.txt");
      assert.equal((await s.put(s.bundle(clone), head)).status, 409);
      assert.equal(git(s.rig.repo, "rev-parse", "other"), other);
      assert.notEqual(s.branchHead(), head);
    });
  }
  await t.test("main itself", async (t) => {
    const rig = await createRig(t);
    git(rig.repo, "checkout", "--quiet", "-b", "dev-work");
    const a = await rig.task("w1", "j1", { branch: "main" });
    commit(rig.repo, "c.txt");
    const head = git(rig.repo, "rev-parse", "HEAD");
    const file = join(rig.dir, "m.bundle");
    git(rig.repo, "bundle", "create", "--quiet", file, `${rig.baseSha}..HEAD`);
    const main = git(rig.repo, "rev-parse", "main");
    const r = await rig.http("PUT", path("j1", "work.bundle"), { credential: a.credential, body: readFileSync(file), headers: { "x-manta-head": head } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /default branch/);
    assert.equal(git(rig.repo, "rev-parse", "main"), main);
  });
});

test("a truncated, damaged or oversized upload changes nothing", async (t) => {
  const s = await setup(t, { limits: { bundleBytes: 20_000 } });
  const clone = await s.machine();
  const head = commit(clone, "c.txt", "content ".repeat(100));
  const bytes = s.bundle(clone);
  assert.equal((await s.put(bytes.subarray(0, bytes.length - 40), head)).status, 400, "cut inside the pack");
  assert.equal((await s.put(bytes.subarray(0, 12), head)).status, 400, "cut inside the header");
  assert.equal((await s.put(Buffer.from("not a bundle\n\n"), head)).status, 400);
  // the connection dies half way: the server must neither move anything nor keep the pieces
  await s.put(undefined, head, { headers: { "content-length": String(bytes.length) }, raw: (req) => (req.write(bytes.subarray(0, 100)), setTimeout(() => req.destroy(), 100)) }).catch(() => {});
  const big = commit(clone, "big.bin", createHash("sha256").update("x").digest("hex").repeat(1000) + [...Array(3000)].map((_, i) => createHash("sha256").update(String(i)).digest("hex")).join(""));
  assert.equal((await s.put(s.bundle(clone), big, { headers: { "transfer-encoding": "chunked" } })).status, 413);
  assert.equal(s.branchHead(), null);
  s.unchanged();
  await until(() => readdirSync(join(s.rig.dir, "tmp")).length === 0);
});

test("a commit with a tree git's checks reject never reaches the project", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  const blob = execFileSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: "#!/bin/sh\n" }).toString().trim();
  const tree = execFileSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${blob}\t.git\n` }).toString().trim();
  const head = git(clone, "commit-tree", tree, "-p", "HEAD", "-m", "bad");
  git(clone, "update-ref", `refs/heads/${s.a.branch}`, head);
  assert.equal((await s.put(s.bundle(clone), head)).status, 400);
  assert.equal(s.branchHead(), null);
  assert.throws(() => git(s.rig.repo, "cat-file", "-e", head));
  s.unchanged();
});

test("two uploads at once: they are applied in order, the branch is never mixed", async (t) => {
  const s = await setup(t);
  const one = await s.machine("m1");
  const two = await s.machine("m2");
  const a = commit(one, "one.txt");
  const b = commit(two, "two.txt");
  const [ra, rb] = await Promise.all([s.put(s.bundle(one), a), s.put(s.bundle(two), b)]);
  assert.deepEqual([ra.status, rb.status], [200, 200]);
  assert.ok([a, b].includes(s.branchHead()));
  s.unchanged();
});

test("a task stopped while its commits are on the way moves nothing", async (t) => {
  const s = await setup(t);
  const clone = await s.machine();
  const head = commit(clone, "c.txt");
  const bytes = s.bundle(clone);
  const r = await s.put(undefined, head, { headers: { "content-length": String(bytes.length) }, raw: (req) => {
    req.write(bytes.subarray(0, 50));
    setTimeout(() => {
      s.rig.core.worker("w1", "gone", { reason: "deleted" });
      req.end(bytes.subarray(50));
    }, 200);
  } });
  assert.equal(r.status, 403);
  assert.equal(s.branchHead(), null);
});

test("a run whose folder isn't a git repository is refused before any machine exists", async (t) => {
  const rig = await createRig(t);
  const { gateway, dir, repo } = rig;
  await assert.rejects(gateway.checkProject(dir), /isn't a git repository/);
  await assert.rejects(gateway.checkProject(join(dir, "nowhere")), /isn't a git repository/);
  await assert.rejects(gateway.checkProject("relative/path"), /isn't a git repository/);
  assert.equal((await gateway.checkProject(repo)).headSha, rig.baseSha);
});

test("uploaded bytes count towards what one task can send", async (t) => {
  const s = await setup(t, { limits: { attemptBytes: 4_000 } });
  const clone = await s.machine();
  const head = commit(clone, "c.txt", [...Array(200)].map((_, i) => createHash("sha256").update(String(i)).digest("hex")).join(""));
  await s.put(s.bundle(clone), head);
  assert.equal(s.rig.core.linkState("w1"), "revoked");
  assert.equal(s.branchHead(), null);
  s.unchanged();
});

test("latest: the default branch as the forge has it now and the run's branch, both refs always; one fetch a minute, shared", async (t) => {
  const forge = { fetches: 0, fail: false };
  const s = await setup(t, {
    fetchForge: async (dir) => {
      forge.fetches += 1;
      if (forge.fail) throw new Error("no network");
      return { repo: forge.copy, branch: "main", of: dir };
    },
  });
  // the forge's main moved on; the box's copy of it (which borrows the project's objects) has it, the project doesn't
  const { copy, push } = forgeCopy(s);
  forge.copy = copy;
  const newer = push("main");
  const clone = await s.machine();
  const head = commit(clone, "c.txt");
  assert.equal((await s.put(s.bundle(clone), head)).status, 200);
  const get = (have) => s.rig.http("GET", `${path("j1", "latest.bundle")}${have ? `?have=${have}` : ""}`, { credential: s.a.credential });
  const heads = (bytes, name) => {
    const file = join(s.rig.dir, `${name}.bundle`);
    writeFileSync(file, bytes);
    git(clone, "bundle", "verify", "--quiet", file);
    return git(clone, "bundle", "list-heads", file).split("\n").sort();
  };
  const both = [`${newer} refs/heads/main`, `${head} refs/heads/${s.a.branch}`].sort();
  const positions = (r) => parseRefs(r.headers[REFS_HEADER]).map((x) => `${x.sha} ${x.ref}`).sort();
  const sent = await get(`${s.rig.baseSha},${head}`);
  assert.deepEqual(heads(sent.bytes, "one"), both, "the run's branch the clone has is still named");
  assert.deepEqual(positions(sent), both);
  const none = await get(`${head},${newer}`);
  assert.equal(none.status, 204);
  assert.deepEqual(positions(none), both, "nothing missing: the branches' places are still said");
  assert.equal(forge.fetches, 1);
  assert.throws(() => git(s.rig.repo, "cat-file", "-e", newer), "nothing of the forge is written into the project");
  s.unchanged();
});

test("latest: a forge that can't be fetched is said, not hidden", async (t) => {
  const s = await setup(t, { fetchForge: async () => Promise.reject(new Error("secret-marker token refused")) });
  const r = await s.rig.http("GET", path("j1", "latest.bundle"), { credential: s.a.credential });
  assert.equal(r.status, 503);
  assert.ok(!JSON.stringify(r.body).includes("secret-marker"));
});

test("an upload small on the wire and huge once unpacked is refused", async (t) => {
  const s = await setup(t, { limits: { unpackedBytes: 1_000_000 } });
  const clone = await s.machine();
  const head = commit(clone, "zeros.txt", "0".repeat(5_000_000));
  const bytes = s.bundle(clone);
  assert.ok(bytes.length < 100_000);
  const r = await s.put(bytes, head);
  assert.equal(r.status, 413);
  assert.match(r.body.error, /unpacked/);
  assert.equal(s.branchHead(), null);
  assert.throws(() => git(s.rig.repo, "cat-file", "-e", head));
  s.unchanged();
});

test("latest: before the run has delivered anything, only the default branch is named", async (t) => {
  const s = await setup(t, { fetchForge: async () => ({ repo: s.rig.repo, branch: "main" }) });
  const r = await s.rig.http("GET", path("j1", "latest.bundle"), { credential: s.a.credential });
  assert.deepEqual(parseRefs(r.headers[REFS_HEADER]), [{ sha: s.rig.baseSha, ref: "refs/heads/main" }]);
});

/** A run whose forge copy exists, and a way to ask `latest` for a branch by name. */
async function branchSetup(t) {
  let forge;
  const s = await setup(t, { fetchForge: async () => ({ repo: forge.copy, branch: "main" }) });
  forge = forgeCopy(s);
  const ask = (branch) => s.rig.http("GET", `${path("j1", "latest.bundle")}?have=${s.rig.baseSha}${branch === undefined ? "" : `&branch=${encodeURIComponent(branch)}`}`, { credential: s.a.credential });
  return { s, forge, ask };
}

test("latest with a branch: the box's tip, else the forge's; where the two differ the box's, and it says so; the default branch is always the forge's", async (t) => {
  const { s, forge, ask } = await branchSetup(t);
  const onTheBox = (name) => {
    const sha = git(s.rig.repo, "commit-tree", "-p", s.rig.baseSha, "-m", name, `${s.rig.baseSha}^{tree}`);
    git(s.rig.repo, "update-ref", `refs/heads/${name}`, sha);
    return sha;
  };
  const pushed = forge.push("on-the-forge");
  const unpushed = onTheBox("task/box-only");
  forge.push("both");
  const mine = onTheBox("both");
  const moved = forge.push("main"); // the box's own copy of it is behind
  const clone = await s.machine();
  for (const [branch, sha, differs] of [["task/box-only", unpushed], ["on-the-forge", pushed], ["both", mine, "1"], ["main", moved]]) {
    const r = await ask(branch);
    assert.equal(r.status, 200, branch);
    const file = join(s.rig.dir, "branch.bundle");
    writeFileSync(file, r.bytes);
    git(clone, "bundle", "verify", "--quiet", file);
    assert.ok(git(clone, "bundle", "list-heads", file).split("\n").includes(`${sha} refs/heads/${branch}`), branch);
    assert.ok(parseRefs(r.headers[REFS_HEADER]).some((x) => x.ref === `refs/heads/${branch}` && x.sha === sha), branch);
    assert.equal(r.headers[BRANCH_DIFFERS_HEADER], differs, branch);
  }
  assert.throws(() => git(s.rig.repo, "cat-file", "-e", pushed), "nothing of the forge is written into the project");
});

test("latest with a branch: an unknown one or a bad name is refused by name, and the next plain fetch works", async (t) => {
  const { ask } = await branchSetup(t);
  for (const [branch, status] of [["nope", 404], ["-x", 400], ["a..b", 400], ["main^", 400], ["main@{1}", 400], ["@{-1}", 400], ["refs/tags/v1", 400], ["", 400]]) {
    const r = await ask(branch);
    assert.equal(r.status, status, branch);
    assert.ok(r.body.error.includes(`"${branch}"`), r.body.error);
  }
  const plain = await ask();
  assert.equal(plain.status, 204);
  assert.deepEqual(parseRefs(plain.headers[REFS_HEADER]).map((x) => x.ref), ["refs/heads/main"]);
});
