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
