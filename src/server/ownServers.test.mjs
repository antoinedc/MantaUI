import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnServers, serverAddressOk } from "./ownServers.mjs";

test("a server reaches the box over https, or over http only inside a tailnet", () => {
  for (const ok of ["https://box.example", "http://100.64.0.1:8787", "http://box.tail1.ts.net:8787"]) assert.equal(serverAddressOk(ok), true, ok);
  for (const bad of ["http://box.example", "http://192.168.1.2", "http://100.128.0.1", "ftp://box", "https://u:p@box", "https://box/x'y", "https://b'x"]) assert.equal(serverAddressOk(bad), false, bad);
});

test("join once, take a command, answer it, be removed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-own-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "servers.json");
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file, cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 50, log: () => {} });
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (http.closeAllConnections(), http.close()));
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
  assert.equal(box.list().length, 1);
  for (const secret of [code, joined.credential]) assert.ok(!readFileSync(file, "utf8").includes(secret));

  const answer = box.send(joined.serverId, ["readings"]);
  const [, { commands }] = await post("poll", { release: "r1" }, joined.credential);
  assert.deepEqual(commands.map((c) => c.argv), [["readings"]]);
  assert.deepEqual((await post("poll", { release: "r1", running: [commands[0].id] }, joined.credential))[1].commands, []);
  await post("result", { id: commands[0].id, body: { ok: true, running: 0 } }, joined.credential);
  assert.deepEqual(await answer, { ok: true, running: 0 });

  const removing = box.remove(joined.serverId);
  const [, next] = await post("poll", { release: "r1" }, joined.credential);
  assert.deepEqual(next.commands[0].argv, ["uninstall"]);
  await post("result", { id: next.commands[0].id, body: { ok: true } }, joined.credential);
  assert.deepEqual(await removing, { ok: true });
  assert.equal((await post("poll", { release: "r1" }, joined.credential))[0], 410);
});

async function boxWith(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-own-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = createOwnServers({ releaseRoot: dir, boxId: () => "box-1", file: join(dir, "servers.json"), cacheDir: join(dir, "cache"), release: async () => "r1", pack: async (_root, out) => writeFileSync(out, "tar"), nodeSum: async () => "sum", holdMs: 50, log: () => {}, ...options });
  const http = createServer((req, res) => box.handle(req, res, req.url));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => (box.wakeAll(), http.closeAllConnections(), http.close()));
  const post = async (name, body, credential) => {
    const res = await fetch(`http://127.0.0.1:${http.address().port}/worker/v1/server/${name}`, { method: "POST", headers: credential ? { authorization: `Server ${credential}` } : {}, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const code = async () => (await box.mintCommand("https://box.example")).command.split("'").at(-2);
  const join_ = async (credential) => (await post("join", { code: await code(), hostname: "h1", credential }))[1];
  return { box, post, code, join: join_, url: `http://127.0.0.1:${http.address().port}` };
}

test("a code stops working after 15 minutes", async (t) => {
  let time = 1_000_000;
  const w = await boxWith(t, { now: () => time });
  const [early, late] = [await w.code(), await w.code()];
  time += 15 * 60_000 - 1;
  assert.equal((await w.post("join", { code: early }))[0], 200);
  time += 1;
  assert.equal((await w.post("join", { code: late }))[0], 403);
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
  const removing = w.box.remove(serverId);
  const [status, { commands }] = await w.post("poll", { release: "r1" }, credential);
  assert.equal(status, 200);
  assert.deepEqual(commands.map((c) => c.argv), [["uninstall"]]);
  await w.post("result", { id: commands[0].id, body: { ok: true } }, credential);
  assert.deepEqual(await removing, { ok: true });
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
