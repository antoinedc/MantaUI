// The model login of a server of the user's own, added outside the task: a task sends its model call here with its workspace's
// random placeholder, and the call leaves with the login in its place. Runs as a user of its own (manta-login) behind a systemd
// socket, so nothing else can take the port. It passes on one POST path for each workspace and nothing else. No header and no login
// is ever logged.
//
//   <run>/<workspace>.json   written by `manta-workspace login`, read on every call (a renewal is a new file):
//                            { placeholder, token }                       the Claude login: POST /v1/messages to Anthropic
//                            { placeholder, upstream, path, headers }     a model route from the box: POST <path> to <upstream>,
//                                                                         with <headers> (they hold the key) put on the call
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const UPSTREAM = "https://api.anthropic.com";
const HOP = ["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const digest = (s) => createHash("sha256").update(s).digest();
/**
 * All a task's call may bring to a route, beside the route's own headers. Never more by default: some gateways take their
 * destination from a header, and the key would go there with the call. One more is passed under its own rule below: OpenCode's
 * subscription models require it. The rest of what OpenCode 2.6.7 sends (traceparent, b3, x-session-*, the other x-opencode-*,
 * OpenRouter's http-referer and x-title) stays here.
 */
const PASSED = ["accept", "content-type", "content-length", "user-agent", "anthropic-version", "anthropic-beta"];
/**
 * OpenCode Go refuses a model call without it, and its pay-as-you-go models cache by it
 * (https://opencode.ai/docs/console/gateways/#sessions). Passed only as one plain id: nothing that could be read as an address.
 * (A repeated header arrives joined with a comma.)
 */
const SESSION = "x-opencode-session";
/** What OpenCode tells a ChatGPT plan besides: who calls, the conversation its prompt cache goes by, and that compaction is asked for. To that service only, and as plain ids. */
const CHATGPT = { host: "chatgpt.com", passed: ["originator", "session-id", "x-codex-beta-features"] };
const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** An answer's headers that say how to read it: left as they are, also when a route's header has the same value. */
const FRAMING = ["content-type", "content-length"];
/** An error answer larger than this is not passed on: it can't be searched for the key. */
const MAX_ERROR_BYTES = 1048576;

/** The same list as src/shared/publicAddress.mjs (a test compares them): this file is all the service loads. */
export const notPublic = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) notPublic.addSubnet(net, bits);
// (64:ff9b and 2002: carry an IPv4 address inside, which may be a private one)
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) notPublic.addSubnet(net, bits, "ipv6");

/**
 * A connection's `lookup`: the address it then connects to is the one checked here, so a name can't answer with a public address
 * to the check and a private one to the connection.
 */
const publicLookup = (resolve) => (hostname, options, done) =>
  resolve(hostname, { all: true }, (error, addresses) => {
    if (error) return done(error);
    if (!addresses.length || addresses.some((a) => notPublic.check(a.address, a.family === 6 ? "ipv6" : "ipv4"))) return done(Object.assign(new Error("not a public address"), { code: "NOT_PUBLIC" }));
    if (options.all) return done(null, addresses);
    done(null, addresses[0].address, addresses[0].family);
  });

/** A route's upstream: https to a public name, and nothing else in the address. (An address written as such is never looked up.) */
function routeTarget(value) {
  const u = new URL(value);
  const host = u.hostname.replace(/\.$/, "");
  const ok = u.protocol === "https:" && !u.port && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash && host.includes(".") && !host.startsWith("[") && !isIP(host) && !/\.(local|localhost|internal|ts\.net)$/.test(host);
  if (!ok) throw Object.assign(new Error("not a public https address"), { code: "NOT_PUBLIC" });
  return u;
}

/** Anthropic, or (for a test) a stand-in on this machine. The login never goes anywhere else. */
export function upstreamUrl(value = UPSTREAM) {
  const u = new URL(value);
  if (u.origin !== UPSTREAM && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) throw new Error("the login proxy only forwards to Anthropic");
  return u;
}

/** `resolve` (dns.lookup) and `send` (https.request) reach a route's upstream; tests give their own. */
export function createLoginProxy({ dir, upstream = UPSTREAM, log = console.log, resolve = dnsLookup, send = https.request }) {
  const target = upstreamUrl(upstream);
  const client = target.protocol === "https:" ? https : http;
  // apart from Claude's: a connection is only reused if it was made through this lookup
  const agent = new https.Agent({ keepAlive: true });
  const lookup = publicLookup(resolve);
  const usable = (e) => typeof e.token === "string" || (typeof e.upstream === "string" && typeof e.path === "string" && typeof e.headers === "object" && e.headers !== null);

  async function entryFor(placeholder) {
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
      if (typeof entry.placeholder === "string" && usable(entry) && timingSafeEqual(digest(entry.placeholder), wanted)) return entry;
    }
    return null;
  }

  function refuse(req, res, status, type, message) {
    req.resume();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type, message } }));
  }

  /** The workspace whose placeholder the call carries, in any of the places a model client puts its key. */
  async function caller(req) {
    const given = [/^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1], req.headers["x-api-key"], req.headers["x-goog-api-key"]];
    for (const placeholder of given) {
      const entry = placeholder ? await entryFor(placeholder) : null;
      // the Claude login is only ever asked for as Claude is
      if (entry && (typeof entry.token !== "string" || placeholder === given[0])) return entry;
    }
    return null;
  }

  const passedOn = (headers, dropped) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.includes(k) && !dropped.includes(k)));

  async function handle(req, res) {
    if (req.method !== "POST") return refuse(req, res, 404, "not_found_error", "only POST is passed on");
    const at = req.url.indexOf("?");
    // as written: nothing is normalised into another path
    const path = at < 0 ? req.url : req.url.slice(0, at);
    const query = at < 0 ? "" : req.url.slice(at);
    const entry = await caller(req);
    const allowed = !entry || typeof entry.token === "string" ? "/v1/messages" : entry.path;
    if (path !== allowed) return refuse(req, res, 404, "not_found_error", "that path is not passed on");
    if (!entry) return refuse(req, res, 401, "authentication_error", "Manta has no model login for this workspace");
    if (typeof entry.token === "string") {
      const headers = { ...passedOn(req.headers, ["x-api-key", "host"]), authorization: `Bearer ${entry.token}` };
      return forward(req, res, client, { protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: "POST", path: `${path}${query}`, headers });
    }
    const to = routeTarget(entry.upstream);
    // `accept-encoding`: an error answer is searched for the key, which a packed one would hide
    // (`zstd`: how a ChatGPT plan's requests are packed; the service must be told)
    const own = Object.entries(req.headers).filter(([k, v]) => PASSED.includes(k) || ((k === SESSION || (to.hostname === CHATGPT.host && CHATGPT.passed.includes(k))) && PLAIN_ID.test(v)) || (k === "content-encoding" && v === "zstd"));
    const headers = { ...Object.fromEntries(own), ...entry.headers, "accept-encoding": "identity" };
    forward(req, res, { request: send }, { protocol: "https:", hostname: to.hostname, port: 443, method: "POST", path: `${path}${query}`, headers, agent, lookup }, secretsOf(entry.headers));
  }

  /** The values a route's answer must not bring back into the workspace: each header's, and the key alone after its scheme. */
  const secretsOf = (headers) =>
    Object.values(headers)
      .flatMap((v) => [String(v), String(v).replace(/^\S+ /, "")])
      .filter((v) => v.length >= 8)
      .sort((a, b) => b.length - a.length);

  /** `secrets`: the call carries a route's key; it is absent for Claude's. */
  function forward(req, res, via, options, secrets) {
    const failed = (code) => {
      log(`login-proxy: upstream ${code}`);
      if (res.headersSent) return res.destroy();
      refuse(req, res, 502, "api_error", "the model service could not be reached");
    };
    const out = via.request(options, (answer) => {
      let headers = passedOn(answer.headers, secrets ? ["set-cookie"] : []);
      const scrub = (text) => secrets.reduce((t, secret) => t.replaceAll(secret, "[login]"), String(text));
      if (secrets) headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, FRAMING.includes(k) ? v : scrub(v)]));
      answer.on("error", () => res.destroy()); // a cut answer must not look whole
      if (secrets && answer.statusCode >= 300 && answer.statusCode < 400) {
        answer.resume();
        log(`login-proxy: upstream answered with a redirect (${answer.statusCode})`);
        return refuse(req, res, 502, "api_error", "the model service answered with a redirect, which is not followed");
      }
      if (!secrets || answer.statusCode < 400) {
        res.writeHead(answer.statusCode, headers);
        res.flushHeaders();
        return void answer.pipe(res);
      }
      // a service may quote what it was sent in its error
      const chunks = [];
      let size = 0;
      answer.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_ERROR_BYTES) return void chunks.push(chunk);
        answer.destroy();
        refuse(req, res, 502, "api_error", "the model service's error was too large to pass on");
      });
      answer.on("end", () => {
        const body = Buffer.from(scrub(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(answer.statusCode, { ...headers, "content-length": body.length });
        res.end(body);
      });
    });
    out.on("error", (e) => failed(e.code ?? e.name));
    // the task stopped waiting: so do we
    res.on("close", () => res.writableFinished || out.destroy());
    req.pipe(out);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`login-proxy: ${e.code ?? e.message}`); // (a coded error's message may quote what it was given)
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
