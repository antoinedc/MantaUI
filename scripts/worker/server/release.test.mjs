// Installing and updating a release on a server, against a stand-in for the programs and the box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentRelease, linkFile, setup, update } from "./release.mjs";
import { run } from "./workspace.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const SPEC = { releaseId: "r2", releaseSha256: sha("tar-r2"), nodeVersion: "24.1.0", nodeSha256: sha("node") };

function world(t, { installed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = Object.fromEntries(["state", "releases", "units", "run"].map((n) => [n, join(root, n)]));
  mkdirSync(paths.releases);
  const w = { paths, calls: [], fetched: [], fail: null, tar: "tar-r2" };
  if (installed) {
    mkdirSync(join(paths.releases, "r1/node/bin"), { recursive: true });
    symlinkSync("r1", join(paths.releases, "current"));
    mkdirSync(paths.state);
    writeFileSync(linkFile(paths), JSON.stringify({ url: "https://box.example", credential: "cred" }));
  }
  w.exec = async (command, args) => {
    const line = [command, ...args].join(" ").replaceAll(root, "");
    w.calls.push(line);
    if (w.fail?.test(line)) {
      w.fail = w.failAlways ? w.fail : null;
      throw new Error("it failed");
    }
    if (command === "cp") mkdirSync(args.at(-1), { recursive: true });
    return { status: 0, stdout: line.endsWith("--version") ? "v24.1.0\n" : "/cache/opencode\n" };
  };
  w.fetch = async (url, init) => {
    w.fetched.push([String(url), init?.headers?.authorization]);
    return new Response(w.tar);
  };
  w.update = () => update(SPEC, { paths, exec: w.exec, fetchImpl: w.fetch, lock: (_, fn) => fn() });
  return w;
}

const releases = (w) => readdirSync(w.paths.releases).sort();

/** At each `sync`: the release then current, the program run just before, and the releases there. */
function syncs(w) {
  const seen = [];
  const exec = w.exec;
  w.exec = async (command, args) => {
    if (command === "sync") seen.push({ args, current: currentRelease(w.paths), after: w.calls.at(-1), releases: releases(w) });
    return exec(command, args);
  };
  return seen;
}
/** `w.exec` fails at the `n`th `sync`. */
function failSync(w, n) {
  let count = 0;
  const exec = w.exec;
  w.exec = async (command, args) => {
    if (command === "sync" && ++count === n) throw new Error("sync failed");
    return exec(command, args);
  };
}

test("an update puts the new release on the disk before it becomes current, and the rest before old releases go", async (t) => {
  const w = world(t);
  const seen = syncs(w);
  await w.update();
  assert.equal(seen.length, 2);
  const [first, second] = seen;
  assert.deepEqual(first.args, []); // the whole system, not one folder
  assert.equal(first.current, "r1");
  assert.match(first.after, /link\.mjs --check$/);
  assert.ok(w.calls.some((c) => c.startsWith("chmod ")) && first.releases.includes("r2.new"));
  assert.deepEqual(second.args, []);
  assert.equal(second.current, "r2");
  assert.match(second.after, /manta-workspace probe$/);
  assert.ok(second.releases.includes("r1"));
});

for (const [when, n] of [["before the new release is current", 1], ["after it was applied", 2]]) {
  test(`an update whose sync fails ${when} leaves the earlier release current`, async (t) => {
    const w = world(t);
    failSync(w, n);
    await assert.rejects(w.update(), /sync failed/);
    assert.equal(currentRelease(w.paths), "r1");
    assert.deepEqual(releases(w), ["current", "r1"]);
  });
}

test("an update is installed beside the old release, checks itself, connects once, then becomes current", async (t) => {
  const w = world(t);
  assert.deepEqual(await w.update(), { release: "r2" });
  assert.equal(currentRelease(w.paths), "r2");
  assert.deepEqual(releases(w), ["current", "r2"]);
  assert.deepEqual(w.fetched, [["https://box.example/worker/v1/server/release", "Server cred"]]);
  // unpacked as root: the files are root's, not those of whoever packed them
  const unpacked = w.calls.filter((c) => c.startsWith("tar "));
  assert.equal(unpacked.length, 1);
  for (const call of unpacked) assert.match(call, /--no-same-owner/);
  const at = (re) => w.calls.findIndex((c) => re.test(c));
  assert.ok(at(/link\.mjs --check$/) > at(/npm-cli\.js ci /));
  assert.ok(at(/current\/app\/.*install\.mjs$/) > at(/link\.mjs --check$/));
  assert.ok(at(/manta-workspace probe$/) > at(/install\.mjs$/));
});

test("a release a workspace still uses stays", async (t) => {
  const w = world(t);
  mkdirSync(join(w.paths.state, "workspaces"));
  writeFileSync(join(w.paths.state, "workspaces/a.json"), JSON.stringify({ release: join(w.paths.releases, "r1") }));
  await w.update();
  assert.deepEqual(releases(w), ["current", "r1", "r2"]);
});

for (const [what, spoil] of [
  ["the download is damaged", (w) => (w.tar = "other")],
  ["the dependencies don't install", (w) => (w.fail = / ci /)],
  ["the new release can't reach the box", (w) => (w.fail = /link\.mjs --check/)],
  ["the walls don't hold under the new release", (w) => (w.fail = /manta-workspace probe/)],
]) {
  test(`the old release stays when ${what}`, async (t) => {
    const w = world(t);
    spoil(w);
    await assert.rejects(w.update());
    assert.equal(currentRelease(w.paths), "r1");
    assert.deepEqual(releases(w), ["current", "r1"]);
  });
}

const staged = (w) => mkdirSync(join(w.paths.releases, "r2.new/app"), { recursive: true });
const JOINED = { ...SPEC, url: "https://box.example", serverId: "srv-1", credential: "cred", boxId: "box-1" };

test("the first install ends with the link enabled", async (t) => {
  const w = world(t, { installed: false });
  staged(w);
  await setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch });
  assert.equal(currentRelease(w.paths), "r2");
  assert.ok(existsSync(linkFile(w.paths)));
  assert.deepEqual(w.calls.slice(-2), ["systemctl restart manta-link.service", "sync"]);
});

test("the first install puts the release on the disk before it is current, and everything before it ends well", async (t) => {
  const w = world(t, { installed: false });
  staged(w);
  const seen = syncs(w);
  await setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch });
  assert.equal(seen.length, 2);
  const [first, last] = seen;
  assert.deepEqual(first.args, []);
  assert.equal(first.current, "");
  assert.match(first.after, /^chmod /);
  assert.deepEqual(last.args, []);
  assert.equal(last.after, "systemctl restart manta-link.service");
  assert.ok(w.calls.includes("systemctl enable --quiet manta-link.service"));
  assert.equal(w.calls.at(-1), "sync");
});

test("a repair of the current release is put on the disk too", async (t) => {
  const w = world(t);
  writeFileSync(linkFile(w.paths), JSON.stringify({ url: "https://box.example", serverId: "srv-1", credential: "old" }));
  const seen = syncs(w);
  await setup({ ...JOINED, releaseId: "r1" }, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch });
  assert.equal(seen.length, 1);
  assert.equal(w.calls.at(-1), "sync");
});

for (const [when, n] of [["before the release is current", 1], ["at its end", 2]]) {
  test(`a first join whose sync fails ${when} leaves nothing`, async (t) => {
    const w = world(t, { installed: false });
    staged(w);
    failSync(w, n);
    await assert.rejects(setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch }), /sync failed/);
    assert.equal(existsSync(w.paths.releases), false);
    assert.deepEqual(w.fetched.at(-1), ["https://box.example/worker/v1/server/leave", "Server cred"]);
  });
}

test("a repair whose sync fails before the release is current leaves the earlier one", async (t) => {
  const w = world(t);
  writeFileSync(linkFile(w.paths), JSON.stringify({ url: "https://box.example", serverId: "srv-1", credential: "old" }));
  staged(w);
  failSync(w, 1);
  await assert.rejects(setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch }), /sync failed/);
  assert.equal(currentRelease(w.paths), "r1");
});

/** The box's answers to the setup's one call, in order; an Error is a lost packet. */
function reaching(w, ...answers) {
  staged(w);
  let time = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([String(url), init?.headers?.authorization, init?.body]);
    if (!String(url).endsWith("/poll")) return new Response("");
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return new Response("{}", { status: next });
  };
  const run = () => setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl, now: () => time, pause: async (ms) => void (time += ms) });
  return { calls, run, waited: () => time };
}

test("the setup calls the box after the walls are proven and before the link is enabled; one lost packet is not the end", async (t) => {
  const w = world(t, { installed: false });
  const r = reaching(w, new Error("socket hang up"), 200);
  const exec = w.exec;
  let probedFirst;
  w.exec = async (command, args) => {
    if (args.includes("enable")) assert.equal(r.calls.length, 2);
    if (args.at(-1) === "probe") probedFirst = r.calls.length === 0;
    return exec(command, args);
  };
  await r.run();
  assert.equal(probedFirst, true);
  assert.deepEqual(r.calls.at(-1), ["https://box.example/worker/v1/server/poll", "Server cred", JSON.stringify({ release: "r2", check: true })]);
  assert.deepEqual(w.calls.slice(-2), ["systemctl restart manta-link.service", "sync"]);
});

test("a setup the box no longer waits for is refused with the sentence, and nothing is left", async (t) => {
  const w = world(t, { installed: false });
  const r = reaching(w, 410);
  await assert.rejects(r.run(), { message: "This took too long, so Manta stopped waiting. Copy a new command from Manta and run it again." });
  assert.equal(r.waited(), 0);
  assert.ok(w.calls.some((c) => c.endsWith("manta-workspace uninstall")));
  assert.equal(existsSync(w.paths.releases), false);
  assert.ok(!w.calls.some((c) => c.includes("manta-link")));
});

test("a box that can't be reached is tried for 30 s, then the setup fails", async (t) => {
  const w = world(t, { installed: false });
  const r = reaching(w, new Error("socket hang up"));
  await assert.rejects(r.run(), /could not be reached: socket hang up/);
  assert.equal(r.waited(), 30_000);
  assert.equal(existsSync(w.paths.releases), false);
});

test("a server whose walls don't work is refused: the box is told, and nothing remains", async (t) => {
  const w = world(t, { installed: false });
  staged(w);
  w.fail = /manta-workspace probe/;
  await assert.rejects(setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch }), /it failed/);
  assert.deepEqual(w.fetched, [["https://box.example/worker/v1/server/leave", "Server cred"]]);
  assert.ok(w.calls.some((c) => c.endsWith("manta-workspace uninstall")));
  assert.equal(existsSync(w.paths.releases), false);
  assert.ok(!w.calls.includes("systemctl restart manta-link.service"));
});

for (const [what, serverId, told] of [
  ["a re-add of a server the box had removed drops the new row", "srv-old", [["https://box.example/worker/v1/server/leave", "Server cred"]]],
  ["a repair keeps the row", "srv-1", []],
]) {
  test(`refused for its walls, ${what} and uninstalls nothing`, async (t) => {
    const w = world(t);
    writeFileSync(linkFile(w.paths), JSON.stringify({ url: "https://box.example", serverId, credential: "old" }));
    staged(w);
    w.fail = /manta-workspace probe/;
    await assert.rejects(setup(JOINED, { paths: w.paths, exec: w.exec, fetchImpl: w.fetch }), /it failed/);
    assert.deepEqual(w.fetched, told);
    assert.ok(!w.calls.some((c) => c.endsWith("manta-workspace uninstall")));
    assert.ok(existsSync(join(w.paths.releases, "r2")));
  });
}

test("another Node is unpacked as root's too", async (t) => {
  const w = world(t);
  await update({ ...SPEC, nodeVersion: "24.2.0" }, { paths: w.paths, exec: w.exec, fetchImpl: async (url) => new Response(String(url).includes("nodejs.org") ? "node" : w.tar), lock: (_, fn) => fn() });
  const unpacked = w.calls.filter((c) => c.startsWith("tar "));
  assert.equal(unpacked.length, 2);
  for (const call of unpacked) assert.match(call, /--no-same-owner/);
});

test("a server refused for its walls says why", async (t) => {
  const w = world(t, { installed: false });
  staged(w);
  // as `manta-workspace` refuses: the reason on standard output, status 1
  const exec = (command, args) => (args.at(-1) === "probe" ? run("/bin/sh", ["-c", `echo '{"ok":false,"error":"the walls do not work here"}'; exit 1`]) : w.exec(command, args));
  await assert.rejects(setup(JOINED, { paths: w.paths, exec, fetchImpl: w.fetch }), { message: "the walls do not work here" });
});

test("a program is run with the environment it is given", async () => {
  const r = await run("/bin/sh", ["-c", 'printf %s "$HOME"'], { env: { HOME: "/x" } });
  assert.equal(r.stdout, "/x");
});
