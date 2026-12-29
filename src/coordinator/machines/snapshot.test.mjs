import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { createFreestyleProvider } from "./freestyle.mjs";
import { createImages } from "./images.mjs";
import { createOwnServerProvider } from "./ownServer.mjs";
import { parsePrepare } from "../../../scripts/worker/server/workspace.mjs";
import { openState } from "./state.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "d-s-"));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
function repo(files) {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "main");
  commit(dir, files);
  return dir;
}
function commit(dir, files) {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "c");
}
function release(sha = "a".repeat(40)) {
  const dir = tmp();
  for (const d of ["src", "bin", "scripts", "docs/opencode-plugins-v2", "docs/opencode-tools"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"version":"1.0.0"}');
  writeFileSync(join(dir, "RELEASE.json"), JSON.stringify({ git_sha: sha }));
  return dir;
}
function world(options = {}) {
  const w = { f: createFakeFreestyle(), file: join(tmp(), "m.json"), release: release(), time: Date.now(), settings: { dailyUsd: 30, projects: { proj: { setup: "npm ci", cpu: 8, memoryGiB: 16 } } }, logs: [] };
  w.repo = repo({ "package-lock.json": "{}" });
  w.boot = () => {
    w.state = openState(w.file);
    const log = (l, m) => w.logs.push(`${l} ${m}`);
    w.s = createImages({ provider: createFreestyleProvider({ client: w.f.client, box: "box-1", log, ...options }), state: w.state, releaseRoot: () => w.release, settings: () => w.settings, now: () => w.time, log });
    return w.s;
  };
  w.boot();
  w.ensure = () => w.s.ensure("proj", { repoDir: w.repo, ref: "main" });
  w.creates = () => w.f.calls.filter(([n]) => n === "createVm").map(([, spec]) => spec);
  return w;
}

test("a project's snapshot is built on a throwaway machine with no login, from a bundle and the recipe, and the machine is deleted", async () => {
  const w = world();
  let builder;
  w.f.hooks.exec = (id) => (builder = w.f.vms.get(id));
  const snap = await w.ensure();
  const [spec] = w.creates();
  assert.match(spec.slug, /^manta-build-/);
  assert.equal(spec.autoDeleteSeconds, 0);
  assert.equal(spec.ttlSeconds, 3600);
  assert.equal(spec.tls, undefined);
  assert.equal(spec.snapshotId, "freestyle/ubuntu-lg");
  assert.deepEqual(Object.keys(builder.files).map((p) => p.split("/").at(-1)).sort(), ["manta-worker.service", "project.bundle.00000", "provision.sh", "release.tgz", "setup.sh"]);
  assert.equal(builder.files["/root/manta-in/setup.sh"].toString(), "npm ci");
  assert.match(builder.execs.at(-1).command, /NODE_VERSION='\d+\.\d+\.\d+' BASE_REF='refs\/heads\/main' BRANCH='main' bash \/root\/manta-in\/provision\.sh/);
  assert.equal(w.f.vms.size, 0);
  assert.deepEqual([snap.cpu, snap.memoryGiB], [8, 16]);
  assert.match(w.f.snapshots.get(snap.id).slug, /^manta-snap-[0-9a-f]{8}-proj-/);
  assert.deepEqual(w.s.ready("proj"), snap);
});

for (const [title, asked, base, got] of [
  ["a recipe that names no size gets the smallest machine, with room on its disk", {}, "freestyle/ubuntu-sm", [2, 4, 32]],
  ["a recipe that asks for more gets the first machine that fits", { cpu: 4, memoryGiB: 4 }, "freestyle/ubuntu", [4, 8, 32]],
])
  test(title, async () => {
    const w = world();
    w.settings.projects.proj = { setup: "npm ci", ...asked };
    const snap = await w.ensure();
    assert.equal(w.creates()[0].snapshotId, base);
    assert.deepEqual([snap.cpu, snap.memoryGiB, snap.storageGiB], got);
    assert.deepEqual(w.f.calls.filter(([n]) => n === "resizeVm").map((c) => c.at(-1)), base === "freestyle/ubuntu-sm" ? [{ cpu: 2, memory: 4096, storage: 32768 }] : []);
  });

test("rebuilt when the lock file, the release or the recipe changes, and only then", async () => {
  const w = world();
  const first = await w.ensure();
  commit(w.repo, { "readme.md": "x" });
  assert.equal((await w.ensure()).id, first.id);
  const seen = [first.id];
  for (const change of [() => commit(w.repo, { "package-lock.json": '{"a":1}' }), () => (w.release = release("b".repeat(40))), () => (w.settings.projects.proj.setup = "npm ci --force")]) {
    change();
    const next = await w.ensure();
    assert.ok(!seen.includes(next.id));
    seen.push(next.id);
  }
});

test("another package manager's lock file counts too", async () => {
  const w = world();
  w.repo = repo({ "pnpm-lock.yaml": "a: 1" });
  w.settings.projects.proj.setup = "pnpm install --frozen-lockfile";
  const first = await w.ensure();
  commit(w.repo, { "pnpm-lock.yaml": "a: 2" });
  assert.notEqual((await w.ensure()).id, first.id);
});

test("the old snapshot is deleted by a sweep once the new one is 10 minutes old, with no machine started", async () => {
  const w = world();
  const first = await w.ensure();
  w.settings.projects.proj.setup = "make";
  const second = await w.ensure();
  const built = w.creates().length;
  w.time += 10 * 60_000 - 1;
  await w.s.sweep();
  assert.deepEqual([...w.f.snapshots.keys()], [first.id, second.id]);
  w.time += 1;
  await w.s.sweep();
  assert.deepEqual([...w.f.snapshots.keys()], [second.id]);
  assert.equal(w.creates().length, built);
});

test("a snapshot deleted at Freestyle is built again", async () => {
  const w = world();
  const first = await w.ensure();
  w.f.snapshots.clear();
  assert.notEqual((await w.ensure()).id, first.id);
});

test("a build that fails leaves no machine and no snapshot", async () => {
  const w = world();
  w.f.hooks.exec = () => { throw new Error("npm ci failed"); };
  await assert.rejects(w.ensure(), /npm ci failed/);
  assert.equal(w.f.vms.size, 0);
  assert.equal(w.f.snapshots.size, 0);
  assert.equal(w.s.ready("proj"), null);
});

test("two requests at once build once", async () => {
  const w = world();
  const [a, b] = await Promise.all([w.ensure(), w.ensure()]);
  assert.equal(a.id, b.id);
  assert.equal(w.creates().length, 1);
});

test("a build counts against the daily limit", async () => {
  const w = world();
  w.settings.dailyUsd = 0.1;
  await assert.rejects(w.ensure(), /daily limit/);
  assert.equal(w.creates().length, 0);
});

test("sweep: the builder and snapshot a dead server left behind are deleted; another box's and unprefixed ones are not", async () => {
  const w = world();
  w.f.client.snapshotVm = async (id, o) => {
    await w.f.api.snapshotVm(id, o);
    return new Promise(() => {}); // this process dies here
  };
  w.ensure().catch(() => {});
  while (!w.f.snapshots.size) await new Promise((r) => setTimeout(r, 10));
  w.f.snapshots.set("sh-other", { id: "sh-other", slug: "manta-snap-00000000-proj-x" });
  w.f.snapshots.set("sh-ronda", { id: "sh-ronda", slug: "ronda-base-1" });
  w.f.snapshots.set("sh-none", { id: "sh-none", slug: "" });
  await w.boot().sweep();
  assert.equal(w.f.vms.size, 0);
  assert.deepEqual([...w.f.snapshots.keys()], ["sh-other", "sh-ronda", "sh-none"]);
});

test("a recorded old snapshot whose name isn't this box's is left alone", async () => {
  const w = world();
  const first = await w.ensure();
  w.f.snapshots.get(first.id).slug = "ronda-base-1";
  first.slug = "ronda-base-1";
  w.settings.projects.proj.setup = "make";
  await w.ensure();
  w.time += 10 * 60_000;
  await w.s.sweep();
  assert.ok(w.f.snapshots.has(first.id));
});

test("the root step: adding or changing it rebuilds the image, the same one doesn't", async () => {
  const w = world();
  const plain = await w.ensure();
  w.settings.projects.proj.system = "apt-get install -y jq";
  const added = await w.ensure();
  assert.notEqual(added.id, plain.id);
  w.settings.projects.proj.system = "apt-get install -y jq";
  assert.equal((await w.ensure()).id, added.id);
  w.settings.projects.proj.system = "apt-get install -y jq ripgrep";
  assert.notEqual((await w.ensure()).id, added.id);
});

test("system.sh is uploaded exactly as written, and only when the recipe has one", async () => {
  const w = world();
  const uploads = [];
  w.f.hooks.exec = (id) => void (uploads[w.creates().length - 1] = w.f.vms.get(id).files);
  await w.ensure();
  assert.equal(uploads[0]["/root/manta-in/system.sh"], undefined);
  const system = "set -u\necho 'a & $b' >>/etc/manta-worker.env\n";
  w.settings.projects.proj.system = system;
  await w.ensure();
  assert.equal(uploads[1]["/root/manta-in/system.sh"].toString(), system);
});

/** What the machine's `cat` makes of the parts. */
const joined = (files) => Buffer.concat(Object.keys(files).filter((p) => p.includes("/project.bundle.")).sort().map((p) => files[p]));

test("a big project goes to the machine in parts that make the same bundle again", async () => {
  const w = world({ partBytes: 1000 });
  commit(w.repo, { big: randomBytes(300_000).toString("hex") });
  let builder;
  w.f.hooks.exec = (id) => (builder = w.f.vms.get(id));
  await w.ensure();
  assert.ok(Object.keys(builder.files).filter((p) => p.includes("/project.bundle.")).length > 1);
  assert.match(builder.execs.at(-2).command, /cat project\.bundle\.\*/);
  const file = join(tmp(), "b.bundle");
  writeFileSync(file, joined(builder.files));
  assert.match(git(w.repo, "bundle", "list-heads", file).toString(), /refs\/heads\/main/);
  git(w.repo, "bundle", "verify", "-q", file);
});

test("a part that can't be sent fails the build and leaves no machine", async () => {
  const w = world({ partBytes: 1000 });
  commit(w.repo, { big: randomBytes(300_000).toString("hex") });
  const writeFile = w.f.client.writeFile;
  w.f.client.writeFile = async (id, path, bytes) => {
    if (path.endsWith("project.bundle.00001")) throw new Error("upload refused");
    return writeFile(id, path, bytes);
  };
  await assert.rejects(w.ensure(), /upload refused/);
  assert.equal(w.f.vms.size, 0);
  assert.equal(w.s.ready("proj"), null);
});

/** The repo with a detached HEAD one commit (another lock file) past `main`, which is what `origin/<branch>` points at. */
function detach(dir, branch) {
  if (branch) git(dir, "update-ref", `refs/remotes/origin/${branch}`, "main");
  git(dir, "checkout", "-q", "--detach");
  commit(dir, { "package-lock.json": '{"detached":true}' });
}

for (const [title, branch, head] of [
  ["origin/HEAD", "trunk", true],
  ["only origin/main", "main", false],
  ["only origin/master", "master", false],
])
  test(`a detached HEAD builds from the remote's default branch (${title})`, async () => {
    const w = world();
    detach(w.repo, branch);
    if (head) git(w.repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
    let command;
    w.f.hooks.exec = (id, cmd) => (command = cmd);
    const snap = await w.s.ensure("proj", { repoDir: w.repo, ref: "HEAD" });
    assert.ok(command.includes(`BASE_REF='refs/remotes/origin/${branch}' BRANCH='${branch}' `), command);
    // its lock file is the default branch's, not the detached commit's: the same image as for that branch
    assert.equal((await w.ensure()).id, snap.id);
  });

test("a detached HEAD asks the remote for its default branch when origin/HEAD is unset", async () => {
  const w = world();
  const remote = tmp();
  git(w.repo, "init", "-q", "--bare", "-b", "trunk", remote);
  git(w.repo, "remote", "add", "origin", remote);
  git(w.repo, "push", "-q", "origin", "main:trunk", "main");
  detach(w.repo, null);
  let command;
  w.f.hooks.exec = (id, cmd) => (command = cmd);
  await w.s.ensure("proj", { repoDir: w.repo, ref: "HEAD" });
  assert.match(command, /BASE_REF='refs\/remotes\/origin\/trunk' BRANCH='trunk' /);
});

test("a detached HEAD on the user's own server is sent the remote's default branch, in a form it installs from", async () => {
  const w = world();
  detach(w.repo, "main");
  let sent;
  const call = async ([verb], stdin, { file } = {}) => {
    if (verb === "list") return { ok: true, images: [], workspaces: [] };
    if (verb === "prepare") {
      const { ref } = JSON.parse(stdin);
      const spec = parsePrepare(JSON.stringify({ ...JSON.parse(stdin), download: "d", sha256: "0".repeat(64) }));
      const clone = tmp();
      git(clone, "init", "-q");
      git(clone, "fetch", "-q", file, `+${ref}:refs/remotes/origin/${spec.branch}`);
      sent = { ref, branch: spec.branch, lock: String(git(clone, "show", `refs/remotes/origin/${spec.branch}:package-lock.json`)) };
    }
    return { ok: true };
  };
  const s = createImages({ provider: createOwnServerProvider({ call, box: "box-1" }), state: openState(w.file), releaseRoot: () => w.release, settings: () => w.settings });
  await s.ensure("proj", { repoDir: w.repo, ref: "HEAD" });
  assert.deepEqual(sent, { ref: "refs/remotes/origin/main", branch: "main", lock: "{}" });
});

test("a detached HEAD with no remote default branch is refused", async () => {
  const w = world();
  detach(w.repo, null);
  git(w.repo, "update-ref", "refs/remotes/origin/feature", "main");
  await assert.rejects(w.s.ensure("proj", { repoDir: w.repo, ref: "HEAD" }), { message: `HEAD is not a branch of ${w.repo}` });
  assert.equal(w.creates().length, 0);
});

test("a folder on a branch builds that branch, whatever the remote's default is", async () => {
  const w = world();
  git(w.repo, "update-ref", "refs/remotes/origin/main", "main");
  git(w.repo, "checkout", "-q", "-b", "feature");
  let command;
  w.f.hooks.exec = (id, cmd) => (command = cmd);
  await w.s.ensure("proj", { repoDir: w.repo, ref: "HEAD" });
  assert.match(command, /BASE_REF='refs\/heads\/feature' BRANCH='feature' /);
});
