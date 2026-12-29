// A copy on the user's own server whose install failed is made again after 6 hours: `images.mjs` over `ownServer.mjs`, with a
// stand-in for the server and its own clock.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createImages } from "./images.mjs";
import { createOwnServerProvider } from "./ownServer.mjs";
import { openState } from "./state.mjs";
import { createPlugin } from "./plugin.mjs";

const HOUR = 3_600_000;
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tmp = () => made[made.push(mkdtempSync(join(tmpdir(), "manta-retry-"))) - 1];
const until = async (what) => {
  for (const end = Date.now() + 10_000; !what(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error("it never happened");
};
/** A launch that is held up fails here instead of hanging the file. */
const soon = (launch) => {
  let timer;
  return Promise.race([launch, new Promise((_, no) => (timer = setTimeout(no, 5000, new Error("the launch was held up"))))]).finally(() => clearTimeout(timer));
};

function world() {
  const repo = tmp();
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "package-lock.json"), "{}");
  git("add", "-A");
  git("commit", "-qm", "c");
  const release = tmp();
  writeFileSync(join(release, "RELEASE.json"), JSON.stringify({ git_sha: "a".repeat(40) }));

  // the server: `installFails` and `broken` say how the next `prepare` ends, `hold()` keeps it running until released
  const w = { time: 1_000_000, installFails: true, broken: false, images: [], prepares: 0, logs: [], settings: { dailyUsd: Infinity, projects: { proj: { setup: "npm ci" } } } };
  let gate = null;
  w.hold = () => {
    let open;
    gate = new Promise((r) => (open = r));
    return () => ((gate = null), open());
  };
  const call = async ([verb, name, , image]) => {
    if (verb === "list") return { ok: true, images: w.images.map((i) => ({ ...i })), workspaces: [] };
    if (verb === "prepare") {
      w.prepares++;
      await gate;
      if (w.full) return { ok: false, error: "this server has no room for another workspace" };
      if (w.broken) return { ok: false, error: "the project could not be prepared" };
      w.images.push({ name: image, setup: w.installFails ? "true" : "npm ci", failed: w.installFails });
    }
    if (verb === "drop" && w.dropFails) {
      w.dropFails = false;
      return { ok: false, error: "the copy could not be deleted" };
    }
    if (verb === "drop") w.images = w.images.filter((i) => i.name !== name);
    return { ok: true };
  };
  const file = join(tmp(), "m.json");
  w.boot = () => {
    w.provider = createOwnServerProvider({ call, box: "box-1" });
    w.s = createImages({ provider: w.provider, state: openState(file), releaseRoot: () => release, settings: () => w.settings, now: () => w.time, log: (l, m) => w.logs.push(`${l} ${m}`) });
  };
  w.file = file;
  w.boot();
  w.ensure = () => w.s.ensure("proj", { repoDir: repo, ref: "main" });
  return w;
}

/**
 * A server nobody can start a task on: two projects with copies their rebuilds replaced, and another box's copy. The second
 * project's newest is recorded without `at`, as older records are.
 */
function stuck() {
  const w = world();
  const copy = (key, at) => {
    const name = w.provider.imageName("proj", key.repeat(8), "aaaaaa");
    w.images.push({ name, setup: "npm ci", failed: false });
    return { id: name, slug: name, key, ...(at === undefined ? {} : { at }) };
  };
  const snapshots = {
    proj: { old: [copy("a", 0), copy("b", 1), copy("c", 2)], current: copy("d", w.time - 10 * 60_000) },
    two: { old: [copy("e", 0)], current: copy("f") },
  };
  w.images.push({ name: "m000000-00000000-aaaaaa", setup: "npm ci", failed: false });
  w.left = [snapshots.proj.current.id, snapshots.two.current.id, "m000000-00000000-aaaaaa"];
  writeFileSync(w.file, JSON.stringify({ machines: {}, builds: {}, snapshots, days: {} }));
  w.boot();
  w.names = () => w.images.map((i) => i.name);
  return w;
}

test("a sweep deletes each project's old copies on a server no task was ever started on", async () => {
  const w = stuck();
  await w.s.sweep();
  assert.deepEqual(w.names(), w.left);
  assert.equal(w.prepares, 0);
});

for (const [title, restart] of [
  ["at the next sweep", false],
  ["at the next sweep after a restart of the box", true],
])
  test(`an old copy whose delete failed is deleted ${title}`, async () => {
    const w = stuck();
    w.dropFails = true;
    await assert.rejects(w.s.sweep(), /could not be deleted/);
    assert.ok(w.names().length > w.left.length);
    if (restart) w.boot();
    await w.s.sweep();
    assert.deepEqual(w.names(), w.left);
  });

test("a failed install is tried again once 6 hours have passed, and no launch waits for it", async () => {
  const w = world();
  const failed = await w.ensure();
  w.installFails = false;
  w.time += 6 * HOUR - 1;
  assert.equal((await w.ensure()).id, failed.id);
  await until(() => w.s.idle());
  assert.equal(w.prepares, 1, "not before 6 hours");

  w.time += 1;
  const release = w.hold();
  const both = await soon(Promise.all([w.ensure(), w.ensure()]));
  assert.deepEqual(both.map((c) => c.id), [failed.id, failed.id]);
  await until(() => w.prepares === 2);
  assert.equal((await soon(w.ensure())).id, failed.id, "a launch during the try uses the failed copy");
  assert.equal(w.s.ready("proj").id, failed.id);
  assert.equal(w.s.idle(), false);
  release();
  await until(() => w.s.idle());
  assert.equal(w.prepares, 2, "one try");

  const next = await w.ensure();
  assert.notEqual(next.id, failed.id);
  assert.equal(w.s.ready("proj").id, next.id);
  assert.deepEqual(await w.provider.prepared(next.id), { setup: "npm ci", failed: false });
  w.time += 24 * HOUR;
  await w.ensure();
  await until(() => w.s.idle());
  assert.equal(w.prepares, 2, "a good copy stays");
});

test("an install that fails again waits another 6 hours, also after a restart of the box", async () => {
  const w = world();
  await w.ensure();
  w.time += 6 * HOUR;
  w.boot();
  await w.ensure();
  await until(() => w.prepares === 2 && w.s.idle());
  const second = w.s.ready("proj").id;
  w.boot();
  w.time += 6 * HOUR - 1;
  await w.ensure();
  await until(() => w.s.idle());
  assert.equal(w.prepares, 2);
  w.time += 1;
  assert.equal((await w.ensure()).id, second);
  await until(() => w.prepares === 3 && w.s.idle());
});

test("a try that can't prepare the copy at all keeps the failed one, is logged, and waits another 6 hours", async () => {
  const w = world();
  const failed = await w.ensure();
  w.broken = true;
  w.time += 6 * HOUR;
  await w.ensure();
  await until(() => w.prepares === 2 && w.s.idle());
  assert.match(w.logs.join("\n"), /error project proj: .*could not be prepared/);
  w.boot();
  w.time += 6 * HOUR - 1;
  assert.equal((await w.ensure()).id, failed.id);
  await until(() => w.s.idle());
  assert.equal(w.prepares, 2);
  w.time += 1;
  await w.ensure();
  await until(() => w.prepares === 3 && w.s.idle());
});

test("during a try: the sweep leaves its builder alone, and a copy with another key is made after it", async () => {
  const w = world();
  await w.ensure();
  w.time += 6 * HOUR;
  const release = w.hold();
  await w.ensure();
  await until(() => w.prepares === 2);
  await w.s.sweep();
  w.settings.projects.proj.setup = "npm ci --force";
  let other;
  const asked = w.ensure().then((c) => (other = c));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([w.prepares, other], [2, undefined], "one builder for a project at a time");
  release();
  await asked;
  assert.equal(w.prepares, 3);
  assert.equal(w.s.ready("proj").id, other.id);
  assert.equal(w.logs.filter((l) => l.startsWith("error")).length, 0);
});

test("a try that found no room on the server is made again 10 minutes later, not after 6 hours", async () => {
  const w = world();
  await w.ensure();
  w.installFails = false;
  w.full = true;
  w.time += 6 * HOUR;
  await w.ensure();
  await until(() => w.s.idle());
  w.full = false;
  w.time += 10 * 60_000 - 1;
  await w.ensure();
  await until(() => w.s.idle());
  assert.equal(w.prepares, 2, "not before 10 minutes");
  w.time += 1;
  await w.ensure();
  await until(() => w.s.idle());
  assert.equal(w.prepares, 3);
});

test("no room on a user's server pauses nothing and deletes no resting workspace", async () => {
  const d = tmp();
  writeFileSync(join(d, "package-lock.json"), "{}");
  writeFileSync(join(d, "RELEASE.json"), JSON.stringify({ git_sha: "a".repeat(40) }));
  const git = (...args) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "c");
  const stateFile = join(d, "s.json");
  const resting = { runKey: "old:1", workerId: "w0", vmId: "t-old", projectId: "p", state: "paused", keep: false, createdAt: 0, size: { memoryGiB: 4, storageGiB: 10 }, billing: { since: 0 }, deleteAt: 2e12 };
  writeFileSync(stateFile, JSON.stringify({ machines: { "old:1": resting }, builds: {}, snapshots: {}, days: {} }));
  const asked = [];
  const removed = [];
  const images = [];
  const call = async ([verb, name, , image]) => {
    asked.push(verb);
    if (verb === "list") return { ok: true, images, workspaces: [{ name: "t-old", image: images[0]?.name, state: "resting" }] };
    if (verb === "get") return { ok: true, workspace: name === "t-old" ? { name, image: images[0]?.name, state: "resting" } : null };
    if (verb === "remove") removed.push(name);
    if (verb === "prepare") images.push({ name: image, setup: "true", failed: false });
    if (verb === "make") return { ok: false, error: "this server has no room for another workspace" };
    return { ok: true, room: 1 };
  };
  const provider = createOwnServerProvider({ call, box: "box-1" });
  const row = { params: { projectId: "p", workdir: { localPath: d }, limits: { ceilingMs: 3_600_000 } } };
  const plugin = createPlugin({ core: { worker() {}, addWorker() {}, linkState: () => "online" }, store: { getRun: () => row, getResult: () => null, liveRuns: () => [] }, gateway: { mintEnrol: () => ({ code: "c" }) }, provider, log: () => {}, config: { machines: { url: "https://box.example", box: "box-1", releaseRoot: d, stateFile, settings: { projects: { p: { setup: "true" } }, maxMachines: Infinity, dailyUsd: Infinity } } } });
  try {
    await assert.rejects(plugin.submitted("new:1", { token: "t" }), /has no room/);
    assert.equal(plugin.account.blocked(), null);
    assert.deepEqual(removed, [], "the resting workspace stays");
    assert.equal(asked.filter((v) => v === "make").length, 1);
  } finally {
    plugin.stop();
  }
});

// ---- a rebuild that found no room is made once the workspace is free ----

/**
 * One server with room for one workspace, and the whole plugin over it: `prepare` is refused while a task's workspace is up, as
 * `reserve` in scripts/worker/server/workspace.mjs refuses it. `copy` is an old copy that is ready, `commit()` puts it out of date.
 */
async function oneRoom(t, { failed = false } = {}) {
  const repo = tmp();
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "package-lock.json"), "{}");
  git("add", "-A");
  git("commit", "-qm", "c");
  writeFileSync(join(repo, "RELEASE.json"), JSON.stringify({ git_sha: "a".repeat(40) }));

  const w = { time: 1_000_000, broken: false, prepares: 0, logs: [], images: [] };
  const workspaces = new Map(); // name → { name, image, state }
  let gate = null;
  let making = null;
  /** The next `make` stays under way until released. */
  w.holdMake = () => {
    let open;
    making = new Promise((r) => (open = r));
    return () => ((making = null), open());
  };
  w.makes = 0;
  /** The next `prepare` reaches the server only when released. */
  w.hold = () => {
    let open;
    gate = new Promise((r) => (open = r));
    return () => ((gate = null), open());
  };
  let plugin;
  const call = async ([verb, name, , image], stdin) => {
    const up = () => [...workspaces.values()].filter((x) => x.state !== "resting").length;
    if (verb === "list") return { ok: true, images: w.images.map((i) => ({ ...i })), workspaces: [...workspaces.values()] };
    if (verb === "get") return { ok: true, workspace: workspaces.get(name) ?? null };
    if (verb === "room") return { ok: true, room: 1 - up() };
    if (verb === "prepare") {
      w.prepares++;
      const refused = up() >= 1 && w.refusesAtOnce;
      await gate;
      if (refused || up() >= 1) return { ok: false, error: "this server has no room for another workspace" };
      if (w.broken) return { ok: false, error: "the project could not be prepared" };
      w.images.push({ name: image, setup: "true", failed });
    }
    if (verb === "make") {
      w.makes++;
      await making;
      workspaces.set(name, { name, image, state: "made" });
    }
    if (verb === "start") plugin.worker("online", JSON.parse(stdin).workerId);
    if (verb === "rest") workspaces.get(name).state = "resting";
    if (verb === "remove") workspaces.delete(name);
    if (verb === "drop") w.images = w.images.filter((i) => i.name !== name);
    return { ok: true };
  };
  plugin = createPlugin({
    core: { worker() {}, addWorker() {}, linkState: () => "online" },
    store: { getRun: () => null, getResult: () => null, liveRuns: () => [] },
    gateway: { mintEnrol: () => ({ code: "c" }) },
    provider: createOwnServerProvider({ call, box: "box-1" }),
    now: () => w.time,
    log: (level, msg) => w.logs.push(`${level} ${msg}`),
    config: { machines: { url: "https://box.example", box: "box-1", releaseRoot: repo, stateFile: join(tmp(), "s.json"), settings: { projects: { p: { setup: "true" } }, maxMachines: Infinity, dailyUsd: Infinity } } },
  });
  t.after(() => plugin.stop());
  w.plugin = plugin;
  w.launch = () => plugin.prepare("p", { repoDir: repo });
  w.task = (key) => plugin.machines.acquire({ runKey: key, projectId: "p", login: { token: "t" }, limitMs: HOUR });
  w.ends = (key) => plugin.result({ key, git: { commits: 0, delivered: true, uncommitted: { count: 0, paths: [] } } });
  w.refusals = () => w.logs.filter((l) => /has no room/.test(l) && l.startsWith("error")).length;
  w.launch();
  await until(() => w.images.length === 1);
  await settled();
  w.copy = w.images[0].name;
  w.commit = () => {
    writeFileSync(join(repo, "package-lock.json"), `{"v":${w.prepares}}`);
    git("commit", "-qam", "d");
  };
  return w;
}
/** Enough for a build that is about to start, or to record its end, to have done so. */
const settled = () => new Promise((r) => setTimeout(r, 500));

/** The race: the launch asks for a rebuild and is given the old copy, and its task takes the only place before the rebuild does. */
async function loses(w, key = "j:1") {
  const release = w.hold();
  assert.equal(w.launch().ready, true);
  await until(() => w.prepares === 2);
  await w.task(key);
  release();
  await until(() => w.refusals() === 1);
  await settled();
}

test("a rebuild that found no room is made once the task's workspace rests, with no further launch", async (t) => {
  const w = await oneRoom(t);
  w.commit();
  await loses(w);
  assert.equal(w.prepares, 2, "not tried again while the task has the place");
  await w.ends("j:1");
  await until(() => w.images.some((i) => i.name !== w.copy));
  await settled();
  assert.equal(w.prepares, 3);
});

test("a rebuild that found no room is made once the task's workspace is removed", async (t) => {
  const w = await oneRoom(t);
  w.commit();
  await loses(w);
  await w.plugin.machines.remove("j:1", { whateverIsOnIt: true });
  await until(() => w.images.some((i) => i.name !== w.copy));
});

test("a workspace freed before the refusal arrived is not missed", async (t) => {
  const w = await oneRoom(t);
  w.commit();
  w.refusesAtOnce = true;
  await w.task("j:1");
  const release = w.hold();
  w.launch();
  await until(() => w.prepares === 2);
  await w.ends("j:1");
  release();
  await until(() => w.images.some((i) => i.name !== w.copy));
  assert.equal(w.prepares, 3);
});

test("a refusal for room does not hold up the next launch", async (t) => {
  const w = await oneRoom(t);
  w.commit();
  await loses(w);
  w.launch();
  await until(() => w.prepares === 3);
});

test("a rebuild refused for another reason is not made when a workspace is freed, and waits 10 minutes as before", async (t) => {
  const w = await oneRoom(t);
  w.commit();
  w.broken = true;
  w.launch();
  await until(() => w.logs.some((l) => /could not be prepared/.test(l)));
  await settled();
  await w.task("j:1");
  await w.ends("j:1");
  w.time += 10 * 60_000 - 1;
  w.launch();
  await settled();
  assert.equal(w.prepares, 2);
  w.time += 1;
  w.launch();
  await until(() => w.prepares === 3);
});

test("a failed install whose new try found no room is made once the workspace is free", async (t) => {
  const w = await oneRoom(t, { failed: true });
  w.time += 6 * HOUR;
  const release = w.hold();
  w.launch();
  await until(() => w.prepares === 2);
  await w.task("j:1");
  release();
  await until(() => w.refusals() === 1);
  await settled();
  assert.equal(w.prepares, 2);
  await w.ends("j:1");
  await until(() => w.prepares === 3 && w.images.length === 2);
});

test("a launch under way keeps its copy through a rebuild and a sweep", async (t) => {
  const w = await oneRoom(t);
  const release = w.holdMake();
  const task = w.task("j:1");
  await until(() => w.makes === 1);
  w.commit();
  w.launch();
  await until(() => w.images.length === 2);
  await settled();
  await w.plugin.machines.sweep();
  assert.ok(w.images.some((i) => i.name === w.copy), "the copy the launch is making its workspace from");
  release();
  await soon(task);
});
