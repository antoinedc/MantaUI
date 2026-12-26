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
      if (w.broken) return { ok: false, error: "the project could not be prepared" };
      w.images.push({ name: image, setup: w.installFails ? "true" : "npm ci", failed: w.installFails });
    }
    if (verb === "drop") w.images = w.images.filter((i) => i.name !== name);
    return { ok: true };
  };
  const file = join(tmp(), "m.json");
  w.boot = () => {
    w.provider = createOwnServerProvider({ call, box: "box-1" });
    w.s = createImages({ provider: w.provider, state: openState(file), releaseRoot: () => release, settings: () => w.settings, now: () => w.time, log: (l, m) => w.logs.push(`${l} ${m}`) });
  };
  w.boot();
  w.ensure = () => w.s.ensure("proj", { repoDir: repo, ref: "main" });
  return w;
}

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
