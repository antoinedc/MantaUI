// The stand-in box of lib.sh: the real routes (ownServers.mjs) and a small admin door on loopback. Only on a throwaway machine.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
// OWN: another version of the routes, to compare. /root/clock: how many minutes the box's clock runs ahead.
const { createOwnServers } = await import(process.env.OWN || "/work/src/server/ownServers.mjs");
const now = () => Date.now() + (existsSync("/root/clock") ? Number(readFileSync("/root/clock", "utf8")) * 60_000 : 0);

const own = createOwnServers({ releaseRoot: "/work", boxId: () => "box-1", file: "/root/boxstate/own.json", cacheDir: "/root/boxstate/rel", now, log: (l) => console.log("[own]", l) });
const at = () => new Date().toISOString().slice(11, 19);
createServer((q, s) => {
  const p = q.url.split("?")[0];
  s.on("finish", () => p.endsWith("/result") || console.log(at(), q.method, p, s.statusCode));
  if (p.endsWith("/release") && existsSync("/root/bad-release")) return s.writeHead(500), s.end("no"); // a download that fails
  own.handle(q, s, p) || (s.writeHead(404), s.end());
}).listen(8787, "0.0.0.0", () => own.start?.());
createServer(async (q, s) => {
  const u = new URL(q.url, "http://x");
  const id = u.searchParams.get("id");
  let b = "";
  for await (const c of q) b += c;
  try {
    const r = u.pathname === "/mint" ? await own.mintCommand("http://100.64.0.1:8787") : u.pathname === "/list" ? own.list() : u.pathname === "/adding" ? own.adding() : u.pathname === "/remove" ? await own.remove(id) : await own.send(id, u.searchParams.get("w").split(" "), b || undefined);
    s.end(r.command ? r.command : JSON.stringify(r));
  } catch (e) {
    s.end(JSON.stringify({ thrown: e.message }));
  }
}).listen(8788, "127.0.0.1");
