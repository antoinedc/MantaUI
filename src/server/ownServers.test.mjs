import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import { createOwnServers, serverAddressOk } from "./ownServers.mjs";

// Called last: a failed hook skips the ones after it, and a server left open keeps the run from ending. The box may still be saving here.
const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });

test("a server reaches the box over https, or over http only inside a tailnet", () => {
  for (const ok of ["https://box.example", "http://100.64.0.1:8787", "http://box.tail1.ts.net:8787"]) assert.equal(serverAddressOk(ok), true, ok);
  for (const bad of ["http://box.example", "http://192.168.1.2", "http://100.128.0.1", "ftp://box", "https://u:p@box", "https://box/x'y", "https://b'x"]) assert.equal(serverAddressOk(bad), false, bad);
});

test("join once, take a command, answer it, be removed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-own-"));
  const file = join(dir, "servers.json");
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file, cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 50, log: () => {} });
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (http.closeAllConnections(), http.close(), removeDir(dir)));
  const post = async (name, body, credential) => {
    const res = await fetch(`http://127.0.0.1:${http.address().port}/worker/v1/server/${name}`, { method: "POST", headers: credential ? { authorization: `Server ${credential}` } : {}, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  assert.equal(existsSync(file), false, "no server: no file");
  const { command } = await box.mintCommand("https://box.example");
  const code = command.split("'").at(-2);
  const [status, joined] = await post("join", { code, hostname: "h1" });
  assert.equal(status, 200);
  assert.equal(joined.releaseId, "r1");
  assert.equal((await post("join", { code }))[0], 403, "a code works once");
  // run again on the same server, also after a repair that failed there: still one row
  for (let i = 0; i < 2; i++) {
    const again = await post("join", { code: (await box.mintCommand("https://box.example")).command.split("'").at(-2), hostname: "h1", credential: joined.credential });
    assert.equal(again[1].serverId, joined.serverId);
    if (i === 1) joined.credential = again[1].credential;
  }
  // one row, not listed: the server has not called yet
  assert.equal(box.adding().length, 1);
  assert.equal(box.list().length, 0);
  for (const secret of [code, joined.credential]) assert.ok(!readFileSync(file, "utf8").includes(secret));

  const answer = box.send(joined.serverId, ["readings"]);
  const [, { commands }] = await post("poll", { release: "r1" }, joined.credential);
  assert.deepEqual(commands.map((c) => c.argv), [["readings"]]);
  assert.equal(box.list().length, 1);
  assert.deepEqual((await post("poll", { release: "r1", running: [commands[0].id] }, joined.credential))[1].commands, []);
  await post("result", { id: commands[0].id, body: { ok: true, running: 0 } }, joined.credential);
  assert.deepEqual(await answer, { ok: true, running: 0 });

  assert.deepEqual(await box.remove(joined.serverId), { ok: true });
  const [, next] = await post("poll", { release: "r1" }, joined.credential);
  assert.deepEqual(next.commands[0].argv, ["uninstall"]);
  await post("result", { id: next.commands[0].id, body: { ok: true } }, joined.credential);
  await until(() => box.list().length === 0);
  assert.equal((await post("poll", { release: "r1" }, joined.credential))[0], 410);
});

const until = async (done) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), "did not happen in time");
};

/** The box's time and its timers, moved by the test. */
function clock() {
  let time = 1_000_000;
  const timers = new Set();
  return {
    timers,
    now: () => time,
    after(ms, fn) {
      const timer = { at: time + ms, fn };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    pass(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        time = next.at;
        next.fn();
      }
      time = end;
    },
  };
}

async function boxWith(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-own-"));
  const file = join(dir, "servers.json");
  const create = () => createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file, cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 50, log: () => {}, ...options });
  let box = create();
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (box.wakeAll(), http.closeAllConnections(), http.close(), removeDir(dir)));
  const url = `http://127.0.0.1:${http.address().port}/worker/v1/server/`;
  const post = async (name, body, credential) => {
    const res = await fetch(url + name, { method: "POST", headers: credential ? { authorization: `Server ${credential}` } : {}, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const download = async (credential) => {
    const res = await fetch(`${url}release`, { headers: { authorization: `Server ${credential}` } });
    await res.arrayBuffer();
    return res.status;
  };
  const code = async () => (await box.mintCommand("https://box.example")).command.split("'").at(-2);
  const join_ = async (credential) => (await post("join", { code: await code(), hostname: "h1", credential }))[1];
  const poll = async (credential) => (await post("poll", { release: "r1" }, credential))[0];
  /** The box process ends and starts again: only the file is left, and the old timers are gone. */
  const restart = () => {
    box.wakeAll();
    options.after && options.timers.clear();
    box = create();
    box.start();
    return box;
  };
  return { get box() { return box; }, url: `http://127.0.0.1:${http.address().port}`, post, code, join: join_, poll, download, restart, file, port: () => http.address().port, cacheDir: join(dir, "cache") };
}

test("a server's number of tasks is kept with its record, across a restart, and goes with the server", async (t) => {
  const w = await boxWith(t);
  const { serverId, credential } = await w.join();
  await w.poll(credential);
  assert.equal(w.box.list()[0].maxTasks, null);
  assert.deepEqual(await w.box.setMaxTasks(serverId, 2), { ok: true });
  assert.equal(w.restart().list()[0].maxTasks, 2);
  assert.equal((await w.box.setMaxTasks(serverId, 0)).code, "invalid");
  assert.equal((await w.box.setMaxTasks(serverId, 1.5)).code, "invalid");
  assert.equal(w.box.list()[0].maxTasks, 2);
  assert.equal((await w.box.setMaxTasks("srv-none", 2)).code, "not_found");
});

test("removing a silent server removes its number", async (t) => {
  let time = 1_000_000;
  const w = await boxWith(t, { now: () => time });
  const { serverId, credential } = await w.join();
  await w.poll(credential);
  await w.box.setMaxTasks(serverId, 2);
  time += 10 * 60_000;
  await w.box.remove(serverId);
  assert.ok(!readFileSync(w.file, "utf8").includes("maxTasks"));
  assert.equal((await w.box.setMaxTasks(serverId, 3)).code, "not_found");
});

const stored = async (file, text) => {
  for (let i = 0; i < 500 && !readFileSync(file, "utf8").includes(text); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(readFileSync(file, "utf8").includes(text), `${text} was not stored`);
};

test("a code stops working after 15 minutes", async (t) => {
  let time = 1_000_000;
  const w = await boxWith(t, { now: () => time });
  const [early, late] = [await w.code(), await w.code()];
  time += 15 * 60_000 - 1;
  assert.equal((await w.post("join", { code: early }))[0], 200);
  time += 1;
  assert.equal((await w.post("join", { code: late }))[0], 403);
});

test("a save that failed at a server's first call is tried again at its next: a restart keeps the server", async (t) => {
  let time = 1_000_000;
  const w = await boxWith(t, { now: () => time });
  const { credential, serverId } = await w.join();
  // a folder in the store's place: writing fails, and the earlier file is kept aside
  renameSync(w.file, `${w.file}.kept`);
  mkdirSync(w.file);
  assert.equal(await w.poll(credential), 500);
  rmdirSync(w.file);
  renameSync(`${w.file}.kept`, w.file);
  assert.equal(await w.poll(credential), 200);
  time += 31 * 60_000;
  w.restart();
  assert.deepEqual(w.box.list().map((s) => s.id), [serverId]);
  assert.equal(await w.poll(credential), 200);
});

test("a repair that failed on the server does not lock it out; the old credential ends once the new one is used", async (t) => {
  const w = await boxWith(t);
  const first = await w.join();
  const second = await w.join(first.credential);
  // the server never got to keep the new one: it still calls with the old one
  assert.equal((await w.post("poll", { release: "r1" }, first.credential))[0], 200);
  assert.equal((await w.post("poll", { release: "r1" }, second.credential))[0], 200);
  assert.equal((await w.post("poll", { release: "r1" }, first.credential))[0], 401);
});

test("removed after a failed repair, the server is told so", async (t) => {
  const w = await boxWith(t);
  const first = await w.join();
  await w.join(first.credential);
  await w.box.remove(first.serverId);
  assert.equal((await w.post("poll", { release: "r1" }, first.credential))[0], 410);
});

test("an out-of-date server still gets its commands, Remove included, when the update can't be prepared", async (t) => {
  const logged = [];
  let boxRelease = "r1";
  const pack = async (_root, out) => {
    if (boxRelease !== "r1") throw new Error("the disk is full");
    writeFileSync(out, "tar");
  };
  const w = await boxWith(t, { release: async () => boxRelease, pack, log: (line) => logged.push(line) });
  const { credential, serverId } = await w.join();
  boxRelease = "r2";
  assert.equal((await w.post("poll", { release: "r1" }, credential))[0], 200);
  assert.deepEqual(await w.box.remove(serverId), { ok: true });
  const [status, { commands }] = await w.post("poll", { release: "r1" }, credential);
  assert.equal(status, 200);
  assert.deepEqual(commands.map((c) => c.argv), [["uninstall"]]);
  await w.post("result", { id: commands[0].id, body: { ok: true } }, credential);
  await until(() => w.box.list().length === 0);
  assert.match(logged.join("\n"), /update to r2 failed: the disk is full/);
});

test("a command's file is served to that server only, and only while the command waits", async (t) => {
  const w = await boxWith(t);
  const first = await w.join();
  const other = await w.join();
  const dir = mkdtempSync(join(tmpdir(), "manta-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "f"), "bundle-bytes");
  const answer = w.box.send(first.serverId, ["prepare", "p"], '{"ref":"r"}', { file: join(dir, "f") });
  let polled = { commands: [] };
  while (!polled.commands.length) [, polled] = await w.post("poll", { release: "r1", running: [] }, first.credential);
  const spec = JSON.parse(polled.commands[0].stdin);
  assert.equal(spec.ref, "r");
  assert.equal(spec.sha256, createHash("sha256").update("bundle-bytes").digest("hex"));
  const fetchAs = (credential) => fetch(`${w.url}/worker/v1/server/project/${spec.download}`, { headers: { authorization: `Server ${credential}` } });
  assert.equal(await (await fetchAs(first.credential)).text(), "bundle-bytes");
  assert.equal((await fetchAs(other.credential)).status, 404);
  assert.equal((await fetchAs("nobody")).status, 401);
  await w.post("result", { id: polled.commands[0].id, body: { ok: true } }, first.credential);
  assert.deepEqual(await answer, { ok: true });
  assert.equal((await fetchAs(first.credential)).status, 404);
  assert.equal(w.box.list()[0].address, "https://box.example");
  assert.equal(w.box.reachable(first.serverId), true);
});

const MINUTE = 60_000;

test("a join that never called is not listed but under way, across a restart; only its first real poll lists it", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const { command, addId } = await w.box.mintCommand("https://box.example");
  const [, joined] = await w.post("join", { code: command.split("'").at(-2), hostname: "h1" });
  const underWay = () => {
    assert.deepEqual(w.box.list(), []);
    assert.deepEqual(w.box.adding(), [{ addId, name: "h1", again: false }]);
  };
  underWay();
  assert.equal(await w.download(joined.credential), 200);
  assert.equal((await w.post("poll", { release: "r1", check: true }, joined.credential))[0], 200);
  underWay();
  w.restart();
  underWay();
  assert.equal(await w.poll(joined.credential), 200);
  assert.deepEqual(w.box.adding(), []);
  assert.deepEqual(w.box.list().map((s) => [s.id, s.addId, s.contact]), [[joined.serverId, addId, "heard"]]);
  assert.ok(!addId.includes(command.split("'").at(-2)));
});

test("after 30 minutes a first join is gone, with its access and the packed release", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const joined = await w.join();
  time.pass(30 * MINUTE - 1);
  assert.equal(w.box.adding().length, 1);
  assert.equal(existsSync(w.cacheDir), true);
  time.pass(1);
  assert.equal(await w.poll(joined.credential), 410);
  assert.deepEqual([w.box.adding(), w.box.list()], [[], []]);
  assert.equal(existsSync(w.cacheDir), false);
});

test("after 30 minutes a repair ends, and the row and the old credential stay", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const first = await w.join();
  await w.poll(first.credential);
  const finished = w.box.list()[0].addId;
  await w.join(first.credential);
  assert.deepEqual(w.box.adding().map((a) => a.again), [true]);
  time.pass(30 * MINUTE);
  assert.deepEqual(w.box.adding(), []);
  assert.deepEqual(w.box.list().map((s) => [s.id, s.addId]), [[first.serverId, finished]]);
  assert.equal(await w.poll(first.credential), 200);
});

test("a second try on a server that never called is still not listed, and still dropped at the limit", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const first = await w.join();
  time.pass(20 * MINUTE);
  const second = await w.join(first.credential);
  assert.equal(second.serverId, first.serverId);
  assert.deepEqual(w.box.list(), []);
  assert.deepEqual(w.box.adding().map((a) => a.again), [false]);
  time.pass(30 * MINUTE);
  assert.deepEqual([w.box.adding(), w.box.list()], [[], []]);
  assert.deepEqual([await w.poll(first.credential), await w.poll(second.credential)], [410, 410]);
});

test("a server that calls with the earlier credential during a second try has called: listed, and kept at the limit", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const first = await w.join();
  await w.join(first.credential);
  assert.equal(await w.poll(first.credential), 200);
  assert.equal(w.box.list().length, 1);
  assert.deepEqual(w.box.adding().map((a) => a.again), [true]);
  time.pass(30 * MINUTE);
  assert.equal(await w.poll(first.credential), 200);
});

test("a repair that fails after downloading the release leaves the old credential working, and the next run finds the same row", async (t) => {
  const w = await boxWith(t);
  const first = await w.join();
  await w.poll(first.credential);
  const repair = await w.join(first.credential);
  assert.equal(await w.download(repair.credential), 200);
  // the install fails: the server keeps the old one
  assert.equal(await w.poll(first.credential), 200);
  const again = await w.join(first.credential);
  assert.equal(again.serverId, first.serverId);
  assert.equal(w.box.list().length, 1);
});

test("a join cut while the box prepares its answer leaves no row, and the same command then works", async (t) => {
  let release;
  let asked;
  const packing = new Promise((r) => (asked = r));
  const w = await boxWith(t, {
    pack: async (_root, out) => {
      asked();
      await new Promise((r) => (release = r));
      writeFileSync(out, "tar");
    },
  });
  const body = JSON.stringify({ code: await w.code(), hostname: "cut" });
  const socket = connect(w.port(), "127.0.0.1");
  socket.write(`POST /worker/v1/server/join HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
  await packing;
  const gone = new Promise((r) => socket.once("close", r));
  socket.end(); // the box's side closes too once it has seen this
  socket.resume();
  await gone;
  release();
  const [status] = await w.post("join", JSON.parse(body));
  assert.equal(status, 200);
  assert.equal(w.box.adding().length, 1);
});

test("just after a box restart, Remove is refused and a healthy server keeps its access; once it has called, it is cleaned", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const { credential, serverId } = await w.join();
  await w.poll(credential);
  w.restart();
  time.pass(90_000 - 1);
  assert.equal(w.box.list()[0].contact, "reconnecting");
  assert.deepEqual(await w.box.remove(serverId), { ok: false, code: "reconnecting", message: "Your box just restarted and is waiting for this server. Try again in a minute." });
  assert.equal(await w.poll(credential), 200);
  assert.deepEqual(await w.box.remove(serverId), { ok: true });
  const [, { commands }] = await w.post("poll", { release: "r1" }, credential);
  assert.deepEqual(commands.map((c) => c.argv), [["uninstall"]]);
  await w.post("result", { id: commands[0].id, body: { ok: true } }, credential);
  await until(() => w.box.list().length === 0);
});

test("a silence is stored even when the timer fires a moment early by the clock", async (t) => {
  const time = clock();
  let early = 0;
  const w = await boxWith(t, { ...time, now: () => time.now() - early });
  const { credential } = await w.join();
  await w.poll(credential);
  early = 2;
  time.pass(40_001);
  await stored(w.file, "silentSince");
});

test("a server silent before a box restart is silent at once, since its old time, and removable", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const { credential, serverId } = await w.join();
  await w.poll(credential);
  const last = time.now();
  time.pass(5 * MINUTE);
  await stored(w.file, "silentSince");
  w.restart();
  assert.deepEqual(w.box.list().map((s) => [s.contact, s.silentSince]), [["silent", last]]);
  assert.match((await w.box.remove(serverId)).cleanupCommand, /uninstall$/);
});

test("a server never heard in the 90 s after a box restart is silent since the box's start", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const { credential } = await w.join();
  await w.poll(credential);
  time.pass(1000);
  w.restart();
  const start = time.now();
  time.pass(90_000);
  await stored(w.file, `"silentSince":${start}`);
  assert.deepEqual(w.box.list().map((s) => [s.contact, s.silentSince]), [["silent", start]]);
  // and the next real call ends it
  await w.poll(credential);
  assert.deepEqual(w.box.list().map((s) => [s.contact, s.silentSince]), [["heard", null]]);
  assert.ok(!readFileSync(w.file, "utf8").includes("silentSince"));
});

test("starting with no server makes no file and no timer; an unreadable list is logged and does not stop the start", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  w.box.start();
  assert.equal(existsSync(w.file), false);
  assert.equal(time.timers.size, 0);
  writeFileSync(w.file, "not json");
  const logged = [];
  const broken = createOwnServers({ releaseRoot: ".", boxId: () => "b", file: w.file, log: (line) => logged.push(line) });
  broken.start();
  assert.match(logged.join(), /can't be read/);
});

test("after a box restart, a joined server that has not called yet is still listed with its address: its tasks stay with it", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const { credential, serverId } = await w.join();
  await w.poll(credential);
  w.restart();
  assert.deepEqual(w.box.list().map((s) => [s.id, s.address, s.contact]), [[serverId, "https://box.example", "reconnecting"]]);
  assert.equal(w.box.reachable(serverId), false);
});

const joinFrom = async (w, address, credential) => {
  const code = (await w.box.mintCommand(address)).command.split("'").at(-2);
  return (await w.post("join", { code, hostname: "h1", credential }))[1];
};

test("a repair changes the server's address only at its first call with the new credential: a failed one keeps the old", async (t) => {
  const time = clock();
  const w = await boxWith(t, time);
  const first = await joinFrom(w, "https://box.example");
  await w.poll(first.credential);
  const address = () => w.box.list()[0].address;
  await joinFrom(w, "https://moved.example", first.credential);
  assert.equal(address(), "https://box.example");
  await w.poll(first.credential); // the repair failed on the server: it goes on as before
  time.pass(30 * MINUTE);
  w.restart();
  assert.equal(address(), "https://box.example");
  const repair = await joinFrom(w, "https://moved.example", first.credential);
  assert.equal(address(), "https://box.example");
  await w.poll(repair.credential);
  assert.equal(address(), "https://moved.example");
});

test("a server under repair stays listed and still takes the box's commands", async (t) => {
  const w = await boxWith(t);
  const first = await w.join();
  await w.poll(first.credential);
  await w.join(first.credential);
  assert.deepEqual(w.box.list().map((s) => [s.id, s.address]), [[first.serverId, "https://box.example"]]);
  assert.equal(w.box.reachable(first.serverId), true);
  const answer = w.box.send(first.serverId, ["room"]);
  const [, { commands }] = await w.post("poll", { release: "r1" }, first.credential);
  assert.deepEqual(commands.map((c) => c.argv), [["room"]]);
  await w.post("result", { id: commands[0].id, body: { ok: true } }, first.credential);
  assert.deepEqual(await answer, { ok: true });
});

test("a removal is stored: nothing is sent while a task runs there, a restart of the box keeps it, and the row goes once it is clean", async (t) => {
  let running = true;
  const seen = [];
  const w = await boxWith(t, { busy: async () => running, removed: () => seen.push("removed") });
  const { credential, serverId } = await w.join();
  await w.poll(credential);
  assert.deepEqual(await w.box.remove(serverId), { ok: true });
  assert.equal(w.box.list()[0].removing, true);
  assert.deepEqual((await w.post("poll", { release: "r1" }, credential))[1].commands, [], "a task runs: not cleaned yet");
  w.restart();
  await w.poll(credential);
  assert.equal(w.box.list()[0].removing, true, "stored");
  running = false;
  const [, { commands }] = await w.post("poll", { release: "r1" }, credential);
  assert.deepEqual(commands.map((c) => c.argv), [["uninstall"]]);
  await w.post("result", { id: commands[0].id, body: { ok: true } }, credential);
  await until(() => w.box.list().length === 0 && seen.length > 0);
  assert.equal(await w.poll(credential), 410);
});

test("a clean-up that fails is kept as such, and Remove again cleans", async (t) => {
  const w = await boxWith(t);
  const { credential, serverId } = await w.join();
  await w.poll(credential);
  const clean = async (body) => {
    const [, { commands }] = await w.post("poll", { release: "r1" }, credential);
    assert.deepEqual(commands.map((c) => c.argv), [["uninstall"]]);
    await w.post("result", { id: commands[0].id, body }, credential);
  };
  await w.box.remove(serverId);
  await clean({ ok: false, error: "a user is still logged in" });
  await stored(w.file, "cleanFailed");
  assert.equal(w.box.list()[0].removing, false);
  w.restart();
  await w.poll(credential);
  assert.equal(w.box.list()[0].cleanFailed, true, "stored");
  await w.box.remove(serverId);
  assert.equal(w.box.list()[0].cleanFailed, false);
  await clean({ ok: true });
  await until(() => w.box.list().length === 0);
});

test("a server that says its safety check has not passed carries since when, and an update and its failure are told", async (t) => {
  let time = 1_000_000;
  let release = "r1";
  const w = await boxWith(t, { now: () => time, release: async () => release, pack: async (_root, out) => writeFileSync(out, "tar"), log: () => {} });
  const { credential } = await w.join();
  const poll = (readings, at = "r1") => w.post("poll", { release: at, readings }, credential);
  await poll({ walls: false });
  time += 5000;
  await poll({ walls: false });
  assert.equal(w.box.list()[0].wallsFailedSince, 1_000_000);
  await poll({ walls: true });
  assert.equal(w.box.list()[0].wallsFailedSince, undefined);
  release = "r2";
  const [, { commands }] = await poll({ walls: true });
  assert.equal(w.box.list()[0].updating, true);
  const sent = commands.length ? commands : (await poll({ walls: true }))[1].commands;
  await w.post("result", { id: sent[0].id, body: { ok: false, error: "no disk" } }, credential);
  await until(() => !w.box.list()[0].updating);
  assert.equal(w.box.list()[0].updateFailed, true);
  await poll({ walls: true }, "r2");
  assert.equal(w.box.list()[0].updateFailed, false);
});

test("servers joined before the update are listed after it, with nothing to redo", async (t) => {
  // the store as main wrote it (59c3b0900d): a proven server, one that has been silent, and one being repaired
  const hash = (s) => createHash("sha256").update(s).digest("hex");
  const credential = "c".repeat(43);
  const row = (id, over = {}) => ({ id, addedAt: 1000, address: "https://box.example", hostname: id, credentialHash: hash(id), addId: "a1", ...over });
  const w = await boxWith(t);
  writeFileSync(w.file, JSON.stringify({ codes: [], servers: [row("srv-one", { credentialHash: hash(credential) }), row("srv-silent", { silentSince: 2000 }), row("srv-repair", { join: { addId: "a2", address: "https://box.example", at: Date.now(), first: false }, earlierHash: hash("old") })], removed: [] }));
  w.restart();
  assert.deepEqual(w.box.list().map((s) => [s.id, s.hostname, s.removing, s.cleanFailed]), ["srv-one", "srv-silent", "srv-repair"].map((id) => [id, id, false, false]));
  assert.equal(await w.poll(credential), 200, "its credential still works");
});
