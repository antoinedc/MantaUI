// The server's link against the box's real routes, with a stand-in for `manta-workspace`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnServers } from "../../../src/server/ownServers.mjs";
import { createLink } from "./link.mjs";

async function world(t, { release = "r1", answers = {}, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-link-"));
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file: join(dir, "servers.json"), cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 50, log: () => {} });
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => {
    box.wakeAll();
    http.closeAllConnections();
    http.close(); // before the folder: were that to fail, an open server would keep this file running for ever
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); // the box may still be storing the last removal
  });
  const url = `http://127.0.0.1:${http.address().port}`;
  const { command } = await box.mintCommand("https://box.example");
  const joined = await (await fetch(`${url}/worker/v1/server/join`, { method: "POST", body: JSON.stringify({ code: command.split("'").at(-2), hostname: "h" }) })).json();
  const calls = [];
  let uninstalled = false; // link.json went with the server's state
  const ws = async (argv, stdin) => {
    calls.push([argv.join(" "), stdin]);
    if (argv[0] === "uninstall") uninstalled = true;
    return answers[argv[0]] ?? { ok: true };
  };
  const saved = { url, credential: joined.credential };
  const read = () => {
    if (uninstalled) throw Object.assign(new Error("no link.json"), { code: "ENOENT" });
    return { ...saved };
  };
  const link = createLink({ link: read, ws, release: () => release, log: () => {}, pause: () => new Promise((r) => setTimeout(r, 10)), ...(now ? { now } : {}) });
  const until = async (fn) => {
    for (let i = 0; i < 500 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(fn(), "timed out");
  };
  // as join.sh's repair does: a new credential, written to link.json
  const rejoin = async () => {
    const { command } = await box.mintCommand("https://box.example");
    const again = await (await fetch(`${url}/worker/v1/server/join`, { method: "POST", body: JSON.stringify({ code: command.split("'").at(-2), hostname: "h", credential: saved.credential }) })).json();
    saved.credential = again.credential;
    return { old: joined.credential };
  };
  // as systemd starts the link again
  const restart = () => createLink({ link: read, ws, release: () => release, log: () => {}, pause: () => new Promise((r) => setTimeout(r, 10)) });
  return { box, link, restart, calls, id: joined.serverId, until, rejoin, url };
}

const verbs = (calls) => calls.map(([argv]) => argv).filter((v) => v !== "readings");

test("a command of the box runs once and its answer arrives; removing uninstalls and ends the link", async (t) => {
  const { box, link, calls, id, until } = await world(t, { answers: { readings: { ok: true, running: 0 } } });
  const exit = link.run();
  await until(() => box.list()[0]?.readings);
  assert.deepEqual(await box.send(id, ["login", "a"], "TOKEN"), { ok: true });
  assert.deepEqual(await box.remove(id), { ok: true });
  assert.equal(await exit, 0);
  assert.deepEqual(verbs(calls), ["probe", "login a", "uninstall"]);
  assert.equal(calls.find(([v]) => v === "login a")[1], "TOKEN");
  assert.deepEqual(box.list(), []);
});

test("the answer to an uninstall is sent although link.json is gone by then", async (t) => {
  const { box, link, id, until } = await world(t);
  const exit = link.run();
  await until(() => box.list()[0]?.heardAt);
  assert.deepEqual(await box.send(id, ["uninstall"], undefined, { timeoutMs: 3000 }), { ok: true });
  assert.equal(await exit, 0);
});

test("a server on another release than the box is told to install the box's, then starts again on it", async (t) => {
  const { link, calls } = await world(t, { release: "r0" });
  assert.equal(await link.run(), 75);
  const [, spec] = calls.find(([v]) => v === "release");
  assert.deepEqual(JSON.parse(spec), { releaseId: "r1", releaseSha256: JSON.parse(spec).releaseSha256, nodeVersion: process.versions.node, nodeSha256: "sum" });
});

test("a server whose cleaning fails stays, to be removed again", async (t) => {
  const answers = { uninstall: { ok: false, error: "userdel failed" } };
  const { box, link, id, until } = await world(t, { answers });
  const exit = link.run();
  await until(() => box.list()[0]?.heardAt);
  assert.deepEqual(await box.remove(id), { ok: true });
  await until(() => box.list()[0]?.cleanFailed);
  answers.uninstall = { ok: true };
  assert.deepEqual(await box.remove(id), { ok: true });
  assert.equal(await exit, 0);
});

test("told it was removed, a server stops its tasks and deletes nothing", async (t) => {
  const { box, link, calls, id } = await world(t, { answers: { list: { ok: true, workspaces: [{ name: "a", state: "running" }, { name: "b", state: "resting" }] } } });
  // never heard from: removed at once, with the command that cleans it by hand
  assert.match((await box.remove(id)).cleanupCommand, /manta-workspace uninstall$/);
  assert.equal(await link.run(), 0);
  assert.deepEqual(verbs(calls), ["probe", "list", `rest a --for-ms ${7 * 86_400_000}`]);
});

test("a server whose walls fail stops its tasks", async (t) => {
  const { box, link, calls, until } = await world(t, { answers: { probe: { ok: false, error: "open" }, list: { ok: true, workspaces: [{ name: "a", state: "running" }] } } });
  const exit = link.run();
  await until(() => box.list()[0]?.heardAt);
  assert.deepEqual(verbs(calls).slice(0, 3), ["probe", "list", `rest a --for-ms ${7 * 86_400_000}`]);
  await box.remove(box.list()[0].id);
  assert.equal(await exit, 0);
});

test("the running link takes up a repair's new credential, so it isn't locked out when the old one ends", async (t) => {
  const { box, link, id, until, rejoin, url } = await world(t);
  const exit = link.run();
  await until(() => box.list()[0]?.heardAt);
  const { old } = await rejoin();
  // the link polls with the new one, so the old one is over
  const poll = () => fetch(`${url}/worker/v1/server/poll`, { method: "POST", headers: { authorization: `Server ${old}` }, body: JSON.stringify({ release: "r1", check: true }) });
  await until(() => !box.adding().length);
  assert.deepEqual(await box.send(id, ["readings"], undefined, { timeoutMs: 3000 }), { ok: true });
  assert.equal((await poll()).status, 401);
  await box.remove(id);
  assert.equal(await exit, 0);
});

test("a program that can't be run just after an update is not a failed command: the link starts again and the box sends it anew", async (t) => {
  const answers = { room: { ok: false, unrun: true, error: "manta-workspace could not be run (ENOENT)" } };
  const { box, link, restart, id, until } = await world(t, { answers });
  const exit = link.run();
  await until(() => box.list()[0]?.heardAt);
  let answered = false;
  box.send(id, ["room"]).then(() => (answered = true), () => {});
  assert.equal(await exit, 75);
  assert.equal(answered, false);
  delete answers.room;
  const again = box.send(id, ["room"]);
  const second = restart().run();
  assert.deepEqual(await again, { ok: true });
  await box.remove(id); // ends the second link
  assert.equal(await second, 0);
});

test("a failed wall check is run again every 10 minutes, and no sooner", async (t) => {
  const answers = { probe: { ok: false, error: "no network yet" }, readings: { ok: true, walls: false }, list: { ok: true, workspaces: [] } };
  let time = 1_000_000;
  const { box, link, calls, id, until } = await world(t, { answers, now: () => time });
  const exit = link.run();
  const probes = () => calls.filter(([c]) => c === "probe").length;
  const polls = () => calls.filter(([c]) => c === "readings").length;
  const after = async (ms) => {
    time += ms;
    const seen = polls();
    await until(() => polls() >= seen + 2);
  };
  await after(9 * 60_000);
  assert.equal(probes(), 1);
  answers.probe = { ok: true, walls: true };
  await after(60_000);
  assert.equal(probes(), 2);
  answers.readings = { ok: true, walls: true }; // proven now
  await after(20 * 60_000);
  assert.equal(probes(), 2);
  await box.remove(id);
  assert.equal(await exit, 0);
});
