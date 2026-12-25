// Box side of joining, repairing and removing own servers at da2bbc0b: what points 6 to 8 of docs/screens/servers/contract.md describe,
// and the repair lockout. Reproduces, asserts nothing. Run from the repository: node docs/reviews/evidence/own-servers-2026-12-25/joins-and-restart.mjs
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnServers } from "../../../../src/server/ownServers.mjs";
const dir = mkdtempSync(join(tmpdir(), "own-"));
let slow = 0;
const make = () => createOwnServers({ releaseRoot: dir, boxId: () => "b", file: join(dir, "s.json"), cacheDir: join(dir, "c"), release: async () => "r1", pack: async (_r, o) => { await new Promise(r=>setTimeout(r,slow)); writeFileSync(o, "tar"); }, nodeSum: async () => "x", holdMs: 50, log: () => {} });
let box = make();
const http = createServer((q, s) => box.handle(q, s, q.url)); await new Promise((r) => http.listen(0, "127.0.0.1", r));
const port = http.address().port, u = `http://127.0.0.1:${port}/worker/v1/server/`;
const call = async (n, b, c, method = "POST") => { const r = await fetch(u + n, { method, headers: c ? { authorization: `Server ${c}` } : {}, body: b && JSON.stringify(b) }); const t = await r.text(); return [r.status, t]; };
const code = async () => (await box.mintCommand("https://b.example")).command.split("'").at(-2);
const j = async (credential) => JSON.parse((await call("join", { code: await code(), hostname: "h", credential }))[1]);
// 7: join cut while the box prepares its answer
slow = 500;
const body = JSON.stringify({ code: await code(), hostname: "cut" });
const s = connect(port, "127.0.0.1"); s.write(`POST /worker/v1/server/join HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
await new Promise(r=>setTimeout(r,150)); s.destroy(); await new Promise(r=>setTimeout(r,800));
console.log("7. rows after a join cut at 150 ms:", box.list().length);
slow = 0;
// 6: listed before any call
const a = await j(); console.log("6. rows after a join that never called:", box.list().filter(x=>x.hostname==="h").length);
await call("poll", { release: "r1" }, a.credential);
// repair that fails after downloading the release
const b2 = await j(a.credential);
console.log("repair: old credential before the download:", (await call("poll", { release: "r1" }, a.credential))[0]);
console.log("repair: download with the new one:", (await call("release", null, b2.credential, "GET"))[0]);
console.log("repair: old credential after it, setup then fails:", (await call("poll", { release: "r1" }, a.credential))[0]);
// the server never saved the new credential, so it is locked out from here
const again = await j(a.credential); console.log("repair: run again after the lockout → same row:", again.serverId === a.serverId, "rows named h:", box.list().filter(x=>x.hostname==="h").length);
// 8: box restarts, remove at once
box = make(); console.log("8. remove right after a box restart:", JSON.stringify(await box.remove(a.serverId)));
console.log("8. the healthy server's next call:", (await call("poll", { release: "r1" }, b2.credential))[0]);
http.closeAllConnections(); http.close();
