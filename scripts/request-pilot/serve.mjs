// Fixed loopback-only target. State is outside every task worktree. Only these
// two resources exist: this is not a generic filesystem/URL proxy.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { sha256 } from "./fixture.mjs";
const root = process.argv[2];
const descriptor = JSON.parse(await readFile(`${root}/descriptor.json`, "utf8"));
const url = new URL(descriptor.baseUrl);
if (descriptor.environment !== "test" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/") throw new Error("Only the registered loopback test target may run");
createServer(async (req, res) => {
  if (req.method !== "GET" || !["/", "/version"].includes(req.url)) { res.writeHead(404).end(); return; }
  try {
    const active = JSON.parse(await readFile(`${root}/serving.json`, "utf8"));
    const bytes = Buffer.from(active.html, "base64");
    if (active.manifest.targetId !== descriptor.targetId || sha256(bytes) !== active.manifest.artifactSha256) throw new Error("The serving manifest changed");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.url === "/version") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(active.manifest)); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'");
    res.end(bytes);
  } catch (e) {
    console.warn("[fixture] cannot serve the registered build:", e.message);
    res.writeHead(503, { "Content-Type": "text/plain" }).end("Fixture build is unavailable");
  }
}).listen(Number(url.port), "127.0.0.1");
