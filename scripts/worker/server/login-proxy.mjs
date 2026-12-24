// The model login of a server of the user's own, added outside the task: a task sends its model call here with its workspace's
// random placeholder, and the call leaves with the login in its place. Runs as a user of its own (manta-login) behind a systemd
// socket, so nothing else can take the port. It passes on POST /v1/messages and nothing else. No header and no login is ever logged.
//
//   <run>/<workspace>.json   { placeholder, token }, written by `manta-workspace login`, read on every call (a renewal is a new file)
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const UPSTREAM = "https://api.anthropic.com";
const HOP = ["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const digest = (s) => createHash("sha256").update(s).digest();

/** Anthropic, or (for a test) a stand-in on this machine. The login never goes anywhere else. */
export function upstreamUrl(value = UPSTREAM) {
  const u = new URL(value);
  if (u.origin !== UPSTREAM && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) throw new Error("the login proxy only forwards to Anthropic");
  return u;
}

export function createLoginProxy({ dir, upstream = UPSTREAM, log = console.log }) {
  const target = upstreamUrl(upstream);
  const client = target.protocol === "https:" ? https : http;

  async function tokenFor(placeholder) {
    const wanted = digest(placeholder);
    let files;
    try {
      files = await readdir(dir);
    } catch (e) {
      if (e.code === "ENOENT") return null; // no login was given since the server started
      throw e;
    }
    for (const file of files.filter((f) => f.endsWith(".json"))) {
      let entry;
      try {
        entry = JSON.parse(await readFile(join(dir, file), "utf8"));
      } catch (e) {
        if (e.code === "ENOENT") continue; // removed since the listing
        throw new Error(`${file} can't be read (${e.code ?? "not JSON"})`); // never the parser's message: it quotes the file
      }
      if (typeof entry.placeholder === "string" && typeof entry.token === "string" && timingSafeEqual(digest(entry.placeholder), wanted)) return entry.token;
    }
    return null;
  }

  function refuse(req, res, status, type, message) {
    req.resume();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type, message } }));
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://proxy");
    if (req.method !== "POST" || url.pathname !== "/v1/messages") return refuse(req, res, 404, "not_found_error", "only POST /v1/messages is passed on");
    const placeholder = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = placeholder ? await tokenFor(placeholder) : null;
    if (!token) return refuse(req, res, 401, "authentication_error", "Manta has no model login for this workspace");

    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.includes(k) && k !== "x-api-key" && k !== "host"));
    headers.authorization = `Bearer ${token}`;
    const out = client.request({ protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: "POST", path: `/v1/messages${url.search}`, headers }, (answer) => {
      res.writeHead(answer.statusCode, Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !HOP.includes(k))));
      res.flushHeaders();
      answer.pipe(res);
      answer.on("error", () => res.destroy()); // a cut answer must not look whole
    });
    out.on("error", (e) => {
      log(`login-proxy: upstream ${e.code ?? e.name}`);
      if (res.headersSent) return res.destroy();
      refuse(req, res, 502, "api_error", "the model service could not be reached");
    });
    // the task stopped waiting: so do we
    res.on("close", () => res.writableFinished || out.destroy());
    req.pipe(out);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`login-proxy: ${e.message}`);
      if (res.headersSent) return res.destroy();
      refuse(req, res, 500, "api_error", "the login proxy failed");
    });
  });
}

// (the service names it through the `current` link, and a module knows itself by its real path)
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const server = createLoginProxy({ dir: "/run/manta-login", upstream: process.env.MANTA_LOGIN_UPSTREAM || UPSTREAM });
  // the socket systemd opened for us
  if (process.env.LISTEN_FDS !== "1") throw new Error("login-proxy is started by manta-login.socket");
  server.listen({ fd: 3 });
}
