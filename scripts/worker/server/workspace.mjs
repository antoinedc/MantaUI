// The task workspaces of one server of the user's own: a Linux user, a folder and a walled service each. Run as root, only through
// `manta-workspace` (same folder). Every word of a verb comes from outside: it is checked against a fixed shape, and no command goes
// through a shell that reads it.
//
// Everything may be cut anywhere and run again: the record is written before what it names exists, and deleted after it is gone.
// How long a workspace runs, rests and is kept is always the caller's: nothing here assumes what it is used for.
//
// Locks (flock, freed by the kernel however a verb ends): `place` covers only what two workspaces share (a place, a port, the list of
// users) and is never held over a copy, an install or a download; each workspace's verbs run under its own lock; readings take none.
//
// Root never writes or reads inside a workspace's folder once it belongs to its user (the task owns the links in it): those writes
// run as that user.
//
//   <state>/config.json            { proxyPort }, written by install.mjs
//   <state>/workspaces/<name>.json one record each, root's (0600)
//   <state>/homes/<name>/          the workspace's /home/manta-worker
//   <state>/tmp/<name>/            its /tmp and /var/tmp: they outlive a restart of the service, as the engine does
//   <state>/images/<name>/         a prepared home (with `project/` in it), copied by `make`; `prepare` makes one
//   <state>/images/<name>.json     its record: { setup (what a task runs), failed, bytes (its size), usedAt }; an image unused for 14 days goes
//   <run>/<name>.json              the login proxy's file of a workspace (its Claude login, or its model route with the key); memory only
//   <run>/walls-ok                 `probe` proved the walls since this boot (memory only): without it nothing starts
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { METADATA, OPEN } from "./probe.mjs";

export const PATHS = Object.freeze({
  state: "/var/lib/manta-server",
  releases: "/opt/manta-releases",
  units: "/etc/systemd/system",
  run: "/run/manta-login",
  runtime: "/run",
  rootHome: "/root",
});

/** The one group every task workspace runs in (units/mantaworkspaces.slice), and its folder in the kernel. */
const SLICE = "mantaworkspaces.slice";
const SLICE_CGROUP = `/sys/fs/cgroup/${SLICE}`;

const NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
const NUMBER = /^[1-9][0-9]{0,11}$/;
const FIRST_PORT = 8800;
const GB = 1e9;
const MAX_WORKSPACES = 10;
/** A limit this close to the one in place is not set again. */
const LIMIT_STEP = 0.256 * GB;
const LOGIN_USER = "manta-login";
const DAY = 86_400_000;
/** As the box keeps what a task left: stopped, its files stay. */
const KEEP_STOPPED_MS = 7 * DAY;
const IMAGE_UNUSED_MS = 14 * DAY;
/** The install is ended after this; the service and the wait for it get a little more. */
const INSTALL_SECONDS = 600;
/** In a workspace's home: its placeholder, for the engine to sign a model route's calls with. */
const MODEL_KEY = ".manta-model-key";
/** The preparing script's exit status for "the install failed": the project is prepared without it. */
const INSTALL_FAILED = 3;

/** What the service's user sees as its home: the same path as on a Freestyle machine. */
const HOME = "/home/manta-worker";

/** Every unit install.mjs installs. */
export const UNITS = Object.freeze(["manta-ws@.service", "manta-ws@.service.d/walls.conf", "manta-ws@.socket", SLICE, "manta-login.socket", "manta-login.service", "manta-expire.service", "manta-expire.timer", "manta-link.service"]);

const metadata = new BlockList();
metadata.addAddress(METADATA);
/** Also in its IPv4-in-IPv6 form. */
const isMetadata = (address) => metadata.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

export class Refused extends Error {}
export class Busy extends Error {}
const BUSY_STATUS = 75;

/**
 * `lock(name, fn)`: `fn` under the lock file `<dir>/.<name>.lock`. A shell holds it (`flock`) for as long as its standard input is
 * open, so it ends with this process too. A lock file may be deleted by the one holding it, as the last thing it does: who then gets
 * the deleted file's lock takes the new one instead.
 */
const HOLD = 'while :; do exec 9>>"$1" || exit; flock --wait "$2" --conflict-exit-code "$3" 9 || exit; [ "/proc/$$/fd/9" -ef "$1" ] && break; done; echo; exec cat';
export const fileLock = (dir, waitSeconds = 900) => async (name, fn) => {
  const child = spawn("sh", ["-c", HOLD, "sh", join(dir, `.${name}.lock`), String(waitSeconds), String(BUSY_STATUS)], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("close", resolve));
  await new Promise((resolve, reject) => {
    child.once("error", (e) => reject(new Error(`the lock ${name} can't be taken (${e.code})`)));
    child.stdout.once("data", resolve);
    exited.then((status) => reject(status === BUSY_STATUS ? new Busy("the server is busy with another verb; try again") : new Error(`the lock ${name} can't be taken (flock ended with ${status})`)));
  });
  try {
    return await fn();
  } finally {
    child.stdin.end();
    await exited;
  }
};

/** `--limit-ms`: how long it may run. `--keep-ms`: how long its files are kept once that limit stopped it. `--for-ms`: how long it rests. */
const FLAGS = { prepare: ["--image"], drop: [], make: ["--image", "--limit-ms", "--keep-ms"], start: [], rest: ["--for-ms"], wake: ["--limit-ms", "--keep-ms"], remove: [], get: [], list: [], room: [], login: [], expire: [], readings: [], probe: [], release: [], uninstall: [] };
const NAMELESS = ["list", "room", "expire", "readings", "probe", "release", "uninstall"];
/** A workspace name no caller can have (no `_` in NAME). */
const PROBE = "probe_";

/** argv → { verb, name, image, limitMs, keepMs, forMs }. Nothing but the exact shape passes; a refusal never quotes the input. */
export function parseArgs(argv) {
  const [verb, ...rest] = argv;
  if (!Object.hasOwn(FLAGS, verb ?? "")) throw new Refused(`unknown verb; one of ${Object.keys(FLAGS).join(", ")}`);
  const out = { verb };
  if (!NAMELESS.includes(verb)) {
    out.name = rest.shift();
    if (!NAME.test(out.name ?? "")) throw new Refused("a workspace name is 1 to 24 of a-z, 0-9 and -, not starting with -");
  }
  for (const flag of FLAGS[verb]) {
    if (rest[0] !== flag) throw new Refused(`${verb} needs ${flag}`);
    const value = rest[1] ?? "";
    if (flag === "--image") {
      if (!NAME.test(value)) throw new Refused("an image name is 1 to 24 of a-z, 0-9 and -");
      out.image = value;
    } else {
      if (!NUMBER.test(value)) throw new Refused(`${flag} is a number of milliseconds`);
      out[{ "--for-ms": "forMs", "--limit-ms": "limitMs", "--keep-ms": "keepMs" }[flag]] = Number(value);
    }
    rest.splice(0, 2);
  }
  if (rest.length) throw new Refused(`${verb} takes no further arguments`);
  return out;
}

/** The enrol file as the daemon reads it. */
export function parseEnrol(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Refused("the enrol file is not JSON"); // never the parser's message: it quotes the code
  }
  let url;
  try {
    url = new URL(j?.url);
  } catch {
    throw new Refused("the enrol file has no usable url");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || String(j.url).length > 512) throw new Refused("the enrol file has no usable url");
  if (typeof j.code !== "string" || !/^[\x21-\x7e]{1,512}$/.test(j.code)) throw new Refused("the enrol file has no usable code");
  if (j.kind !== "byo") throw new Refused('the enrol file\'s kind must be "byo"');
  if (j.workerId !== undefined && !/^[A-Za-z0-9_.-]{1,128}$/.test(j.workerId)) throw new Refused("the enrol file's workerId has a wrong shape");
  return { url: j.url, code: j.code, kind: j.kind, ...(j.workerId ? { workerId: j.workerId } : {}) };
}

export function parseToken(text) {
  const token = text.replace(/\r?\n$/, "");
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw new Refused("no usable login on standard input");
  return token;
}

/**
 * `login`'s standard input: the Claude token on a line of its own, or a model route as JSON, `{ domain, path, headers, provider,
 * base, transport?, encoding? }`. `headers` hold the key and go to the login proxy only; `provider` and `base` (the path of its base URL) are what the
 * engine is pointed at the proxy with, and `transport` and `encoding` how it must call from its first call on (the config file that
 * says so too is read a moment after the engine starts). A refusal never quotes the input.
 */
export function parseLogin(text) {
  if (!text.startsWith("{")) return { token: parseToken(text) };
  const refused = () => new Refused("the model route can't be used");
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw refused(); // never the parser's message: it quotes the key
  }
  const plainPath = (p) => typeof p === "string" && /^[A-Za-z0-9\/._~:@!$&'()*+,;=%-]{0,1024}$/.test(p) && !p.includes("..");
  const headers = Object.entries(typeof j?.headers === "object" && j.headers ? j.headers : {});
  const ok =
    /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(j?.domain ?? "") &&
    /[A-Za-z]/.test(j.domain.split(".").at(-1)) &&
    plainPath(j.path) && j.path.startsWith("/") &&
    plainPath(j.base) && (j.base === "" || j.base.startsWith("/")) &&
    /^[A-Za-z0-9._\/:@-]{1,128}$/.test(j.provider ?? "") &&
    [undefined, "http"].includes(j.transport) &&
    [undefined, "zstd"].includes(j.encoding) &&
    headers.length > 0 &&
    headers.every(([k, v]) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(k) && typeof v === "string" && /^[\x20-\x7e]+$/.test(v));
  if (!ok) throw refused();
  return { route: { upstream: `https://${j.domain}`, path: j.path, headers: Object.fromEntries(headers) }, engine: { provider: j.provider, base: j.base, ...(j.transport ? { transport: j.transport } : {}), ...(j.encoding ? { encoding: j.encoding } : {}) } };
}

/** `prepare`'s standard input: where the project's bundle is on the box, and how it is installed. */
export function parsePrepare(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Refused("the project's description is not JSON");
  }
  const branch = /^refs\/(?:heads|remotes\/[^/]+)\/([A-Za-z0-9][A-Za-z0-9._\/-]{0,200})$/.exec(j?.ref)?.[1];
  const ok = branch && /^[A-Za-z0-9._\/-]+$/.test(j.ref) && !j.ref.includes("..") && /^[A-Za-z0-9_-]{1,128}$/.test(j.download ?? "") && /^[0-9a-f]{64}$/.test(j.sha256 ?? "") && typeof j.install === "string" && j.install.length <= 2000;
  if (!ok) throw new Refused("the project's description can't be used");
  // the box's home and project folder, so a task finds them by the same name. A box that runs as root has no home we can give
  const home = /^\/home\/[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(j.home ?? "") && j.home !== HOME ? j.home : null;
  const inHome = home && String(j.project ?? "").startsWith(`${home}/`) ? j.project.slice(home.length + 1) : "";
  const project = /^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/.test(inHome) && !inHome.split("/").includes("..") ? inHome : "";
  return { ref: j.ref, branch, download: j.download, sha256: j.sha256, install: j.install, home, project, tar: j.tar === true };
}

/**
 * Run as the workspace's user inside its walls, never as root. $1 the release, $2 the ref, $3 the branch. The bundle and the install
 * command are in /tmp. pnpm and yarn come with the prepared home (Node ships neither).
 */
const PREPARE = [
  "set -e",
  'cd "$HOME"',
  "git init -q project",
  'git -C project fetch -q /tmp/project.bundle "+$2:refs/remotes/origin/$3"',
  'git -C project checkout -q -B "$3" "refs/remotes/origin/$3"',
  "git -C project remote add origin manta-no-remote:",
  'mkdir -p "$HOME/.local/bin"',
  // `$4`: the box's project folder under its home, leading to the checkout; a path that is there is left alone
  'if [ -n "$4" ] && [ ! -e "$HOME/$4" ]; then mkdir -p "$(dirname "$HOME/$4")" && ln -s "$HOME/project" "$HOME/$4"; fi',
  'if [ -s /tmp/commands.sh ]; then bash /tmp/commands.sh /tmp/commands; fi',
  '(npm install -g --no-audit --no-fund --prefix "$HOME/.local" corepack && "$HOME/.local/bin/corepack" enable --install-directory "$HOME/.local/bin") || echo "pnpm and yarn were not set up" >&2',
  "failed=0",
  `if [ -s /tmp/install.sh ]; then (cd project && ELECTRON_SKIP_BINARY_DOWNLOAD=1 timeout -k 10 ${INSTALL_SECONDS} bash -eo pipefail /tmp/install.sh) || failed=${INSTALL_FAILED}; fi`,
  // an install may rewrite files git tracks: left like that, they would stop a task's checkout
  "git -C project reset -q --hard",
  // so that a task doesn't install again
  'if [ $failed = 0 ]; then "$1/node/bin/node" "$1/app/scripts/worker/snapshot/record-setup.mjs" "$1/app" "$HOME/project" /tmp/setup.sh; fi',
  "exit $failed",
].join("\n");

/**
 * What a task runs after its checkout, in a login shell: a failed install is never fatal, and leaves the file the worker named
 * (`MANTA_SETUP_FAILED`), so that it tells the agent; a kept workspace's older worker names none.
 * Debian's /etc/profile replaces PATH: the worker's is put back first.
 */
const taskSetup = (install) => (install ? `export PATH="\${MANTA_WORKER_PATH:-$PATH}:$PATH"; { ${install}; } || { echo "the install failed" >&2; : > "\${MANTA_SETUP_FAILED:-/dev/null}"; }` : "true");

/** (memory − 1 GB) ÷ 3 GB, from 1 to 10: a test run or a typecheck takes up to about 3 GB. */
export const capacity = (totalBytes) => Math.min(MAX_WORKSPACES, Math.max(1, Math.floor((totalBytes - GB) / (3 * GB))));

function meminfo() {
  const text = readFileSync("/proc/meminfo", "utf8");
  const bytes = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text)[1]) * 1024;
  return { total: bytes("MemTotal"), available: bytes("MemAvailable") };
}

/** Run a program with arguments (no shell); rejects on a non-zero exit, unless that status is in `ok`. */
export function run(command, args, { input, ok = [0], env, timeout = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout, maxBuffer: 16 * 1048576, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      const status = error ? error.code : 0;
      if (ok.includes(status)) return resolve({ status, stdout });
      reject(Object.assign(new Error(`${command} ${args[0] ?? ""} failed (${status ?? error.signal}): ${String(stderr).trim().slice(-500)}`), { stdout }));
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {}); // a program that exits early is reported by its status
      child.stdin.end(input);
    }
  });
}

export async function writeAtomic(file, text, mode = 0o600) {
  await writeFile(`${file}.tmp`, text, { mode });
  await rename(`${file}.tmp`, file);
}

export function createWorkspaces({ paths = PATHS, run: exec = run, now = Date.now, memory = meminfo, freeDisk, lock = fileLock(paths.state), cores = availableParallelism, load = () => loadavg()[0], resolveHost = (h) => lookup(h, { all: true }), resolvConf = "/etc/resolv.conf", portFree = async () => true, update, download, fromLink = false, cgroup = SLICE_CGROUP } = {}) {
  const records = join(paths.state, "workspaces");
  const homes = join(paths.state, "homes");
  const images = join(paths.state, "images");
  const temps = join(paths.state, "tmp");
  const recordFile = (name) => join(records, `${name}.json`);
  const loginFile = (name) => join(paths.run, `${name}.json`);
  const wallsFile = join(paths.run, "walls-ok");
  const needWalls = () => {
    if (!existsSync(wallsFile)) throw new Refused("the network wall of this server is not proven since it started; run `manta-workspace probe`");
  };
  const unit = (name) => `manta-ws@${name}.service`;
  const dropIn = (name) => join(paths.units, `${unit(name)}.d`);
  const socket = (name) => `manta-ws@${name}.socket`;
  const socketDropIn = (name) => join(paths.units, `${socket(name)}.d`);
  const user = (name) => `mw-${name}`;
  const disk = freeDisk ?? (() => ((s) => s.bavail * s.bsize)(statfsSync(paths.state)));
  const systemctl = (...args) => exec("systemctl", args);
  const asUser = (name, script, args = [], options) => exec("runuser", ["-u", user(name), "--", "/bin/sh", "-c", `umask 077; ${script}`, "sh", ...args], options);

  async function read(name) {
    try {
      return JSON.parse(await readFile(recordFile(name), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw new Error(`the record of workspace ${name} can't be read (${e.code ?? "not JSON"})`);
    }
  }
  const save = (rec) => writeAtomic(recordFile(rec.name), JSON.stringify(rec));
  const names = () => (existsSync(records) ? readdirSync(records) : []).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => NAME.test(n)).sort();
  // (one may be removed between the listing and the read)
  const all = async () => (await Promise.all(names().map(read))).filter(Boolean);

  async function need(name) {
    const rec = await read(name);
    if (!rec || rec.state === "removing") throw new Refused(`there is no workspace ${name}`);
    if (rec.state === "making") throw new Refused(`workspace ${name} is half made; make it again or remove it`);
    return rec;
  }

  const userExists = async (name) => (await exec("getent", ["passwd", user(name)], { ok: [0, 2] })).status === 0;

  /** 10 GB stay free, also after a copy of `bytes`. */
  const diskFor = (bytes = 0) => disk() - bytes >= 10 * GB;

  async function room() {
    const mem = memory();
    const max = capacity(mem.total);
    const busy = (await all()).filter((r) => r.state !== "resting" && r.state !== "removing").length;
    const full = mem.available < GB || !diskFor();
    return { room: full ? 0 : Math.max(0, max - busy), max };
  }

  /** What the tasks hold that the kernel can't take back: all their group is charged with, less its file cache and freeable slab. */
  async function tasksHold() {
    let current, stat;
    try {
      current = Number(await readFile(join(cgroup, "memory.current"), "utf8"));
      stat = await readFile(join(cgroup, "memory.stat"), "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return 0; // no task has run since the boot
      throw e;
    }
    // not `file`: it counts shared memory, which can't be dropped
    const freeable = ["inactive_file", "active_file", "slab_reclaimable"].reduce((sum, key) => sum + Number(new RegExp(`^${key} (\\d+)$`, "m").exec(stat)?.[1]), 0);
    if (!Number.isFinite(current - freeable)) throw new Error(`the memory of ${SLICE} can't be read`);
    return Math.max(0, current - freeable);
  }

  /**
   * The memory all tasks may take together: what is free or already theirs, less the 1 GB the placement rule keeps, so that a task
   * that wants more loses a process and the server doesn't notice. Set for this boot, and followed with every reading.
   */
  async function limitTasks(available) {
    if (!existsSync(join(paths.units, SLICE))) return; // uninstalled meanwhile: a limit set now would be left behind
    const limit = Math.floor(Math.max(GB / 2, available + (await tasksHold()) - GB));
    const present = (await systemctl("show", "--property=MemoryMax", "--value", SLICE)).stdout.trim();
    if (present === "infinity" || Math.abs(Number(present) - limit) > LIMIT_STEP) await systemctl("set-property", "--runtime", SLICE, `MemoryMax=${limit}`);
  }

  /** What Manta chooses a server by. No lock is taken: it must answer during a long copy or install. */
  async function readings() {
    const mem = memory();
    const running = (await all()).filter((r) => r.state !== "resting" && r.state !== "removing").length;
    await limitTasks(mem.available);
    return { memoryTotal: mem.total, memoryAvailable: mem.available, load: load(), cores: cores(), diskFree: disk(), running, max: capacity(mem.total), walls: existsSync(wallsFile) };
  }

  function release() {
    const current = join(paths.releases, "current");
    if (!existsSync(current)) throw new Error(`no release is installed (${current})`);
    return realpathSync(current);
  }

  async function freePort(taken) {
    for (let port = FIRST_PORT; port < FIRST_PORT + 100; port++) if (!taken.has(port) && (await portFree(port))) return port;
    throw new Error("no free local port for the workspace");
  }

  const nameServers = () => [...readFileSync(resolvConf, "utf8").matchAll(/^nameserver\s+(\S+)/gm)].map((m) => m[1]).filter((a) => isIP(a));
  /** The name servers a task may reach. Never the cloud's metadata address: `probe` refuses a server that needs it for names. */
  const resolvers = () => nameServers().filter((a) => !isMetadata(a));

  /** Where the box and the name servers are: the only private addresses a task may reach, besides this server's loopback. */
  async function allowed(url) {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    const box = isIP(host) ? [host] : (await resolveHost(host)).map((a) => a.address);
    if (!box.length) throw new Error(`the box's address ${host} does not resolve`);
    if (box.some(isMetadata)) throw new Refused(`the box's address ${host} can't be used safely: it is the cloud's metadata address`);
    return [...new Set([...box, ...resolvers()])];
  }

  /** The part of the service that is this workspace's own. The walls every workspace has are in the template's walls.conf. */
  async function writeDropIn(rec, addresses, more = [], { needsLogin = true } = {}) {
    const config = JSON.parse(await readFile(join(paths.state, "config.json"), "utf8"));
    const rel = rec.release;
    const proxy = `http://127.0.0.1:${config.proxyPort}`;
    // over every other config of the engine, also the project's own: a task's repository can't point its model elsewhere. The unit is
    // readable by anyone on the server, so the placeholder is only named, never written here
    const { provider, base, ...how } = rec.engine ?? {};
    const modelAt = rec.engine && { providers: { [provider]: { settings: { baseURL: `${proxy}${base}`, apiKey: `{file:${HOME}/${MODEL_KEY}}`, ...how } } } };
    const lines = [
      "[Unit]",
      // never without its port held
      `Requires=${socket(rec.name)}`,
      `After=${socket(rec.name)}`,
      // not before this boot's walls are proven and the task's login is in place, whoever asks for it (the held port, a restart)
      `ConditionPathExists=${wallsFile}`,
      ...(needsLogin ? [`ConditionPathExists=${loginFile(rec.name)}`] : []),
      "[Service]",
      "ExecStart=",
      `ExecStart=${rel}/node/bin/node ${rel}/app/src/cli/manta.mjs worker run`,
      // the server's own tools come first; ours only where it has none
      `Environment=PATH=${HOME}/.local/bin:${HOME}/bin:/usr/local/bin:/usr/bin:/bin:${rel}/node/bin`,
      // the box's home path leads here too (under /home, which the walls leave empty, so nothing is replaced)
      ...(rec.boxHome ? [`BindPaths=${join(homes, rec.name)}:${rec.boxHome}`] : []),
      // and the memory folder of the service over `.manta-secrets` there too: it is mounted on the worker's home only
      ...(rec.boxHome ? [`BindPaths=/run/manta-secrets-%N:${rec.boxHome}/.manta-secrets`] : []),
      `Environment=MANTA_OPENCODE_BIN=${rel}/opencode/opencode`,
      `Environment=MANTA_WORKER_LOOPBACK_PORT=${rec.port}`,
      // (not with a route: the Claude add-on would take any provider's /v1/messages there for Claude's)
      ...(modelAt ? [] : [`Environment=MANTA_CLAUDE_LOGIN_PROXY=${proxy}`]),
      // (quoted as systemd reads it; `%` would be one of its specifiers)
      ...(modelAt ? [`Environment=${JSON.stringify(`OPENCODE_CONFIG_CONTENT=${JSON.stringify(modelAt)}`).replaceAll("%", "%%")}`] : []),
      // the last word on what is opened, whoever made the list
      ...(addresses ? [`IPAddressAllow=${addresses.filter((a) => !isMetadata(a)).join(" ")}`] : []),
      ...more,
    ];
    await mkdir(dropIn(rec.name), { recursive: true });
    await writeAtomic(join(dropIn(rec.name), "workspace.conf"), `${lines.join("\n")}\n`, 0o644);
    await systemctl("daemon-reload");
  }

  /** systemd listens on the workspace's port from here until `halt`, so no other task can take it while the daemon restarts. */
  async function holdSocket(rec) {
    await mkdir(socketDropIn(rec.name), { recursive: true });
    await writeAtomic(join(socketDropIn(rec.name), "port.conf"), `[Socket]\nListenStream=127.0.0.1:${rec.port}\n`, 0o644);
    await systemctl("daemon-reload");
    await systemctl("enable", "--quiet", socket(rec.name));
    await systemctl("start", socket(rec.name));
  }

  /** Holds `rec.port`, or another one if something took it while the workspace was not holding it (`rec.port` is then changed). */
  async function holdPort(rec) {
    const taken = new Set((await all()).filter((r) => r.name !== rec.name).map((r) => r.port));
    let failure;
    for (let tries = 0; tries < 3; tries++) {
      try {
        return await holdSocket(rec);
      } catch (e) {
        failure = e;
        await systemctl("disable", "--quiet", "--now", socket(rec.name));
        taken.add(rec.port);
        rec.port = await freePort(taken);
      }
    }
    throw failure;
  }

  /** No process of the workspace is left when this returns. */
  async function halt(name) {
    // first: a connection to a held port would start the service again
    if (existsSync(socketDropIn(name))) await systemctl("disable", "--quiet", "--now", socket(name));
    if (existsSync(dropIn(name))) {
      await systemctl("disable", "--quiet", unit(name));
      await systemctl("stop", unit(name));
    }
    if (!(await userExists(name))) return;
    // the engine and what it started outlive a stop of the service (KillMode=process), so they go by their user
    await exec("pkill", ["-TERM", "-u", user(name)], { ok: [0, 1] });
    for (let i = 0; i < 100; i++) {
      if ((await exec("pgrep", ["-u", user(name)], { ok: [0, 1] })).status === 1) return;
      if (i >= 20) await exec("pkill", ["-KILL", "-u", user(name)], { ok: [0, 1] });
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`processes of workspace ${name} are still running`);
  }

  /**
   * The task's secret files, in the memory folder of its service. A stop keeps that folder (manta-worker.service), so a worker
   * that goes on finds them; a workspace that rests or is removed is emptied here, once `halt` has left none of its processes.
   */
  async function emptySecrets(name) {
    const folder = join(paths.runtime, `manta-secrets-${unit(name).replace(/\.service$/, "")}`);
    for (const entry of existsSync(folder) ? readdirSync(folder) : []) await rm(join(folder, entry), { recursive: true, force: true });
  }

  async function destroy(rec) {
    try {
      await save({ ...rec, state: "removing" });
    } catch (e) {
      if (e.code !== "ENOSPC") throw e; // a full disk must not stop what frees it
    }
    await halt(rec.name);
    await emptySecrets(rec.name);
    await rm(dropIn(rec.name), { recursive: true, force: true });
    await rm(socketDropIn(rec.name), { recursive: true, force: true });
    await systemctl("daemon-reload");
    await rm(loginFile(rec.name), { force: true });
    await rm(join(homes, rec.name), { recursive: true, force: true });
    await rm(join(homes, `${rec.name}.new`), { recursive: true, force: true });
    await rm(join(temps, rec.name), { recursive: true, force: true });
    await lock("place", async () => {
      if (await userExists(rec.name)) await exec("userdel", [user(rec.name)]);
    });
    await rm(`${recordFile(rec.name)}.tmp`, { force: true });
    await rm(recordFile(rec.name), { force: true });
  }

  /** The place, the port and the user are taken in one step; the long work that follows holds no lock but this workspace's. */
  const reserve = (name, image, { limitMs, keepMs }, check = () => {}) =>
    lock("place", async () => {
      // looked up under the lock: a release that no record names is deleted under it
      const rel = release();
      if (await userExists(name)) throw new Refused(`a user ${user(name)} is already on this server, and Manta did not make it`);
      if ((await room()).room < 1) throw new Refused("this server has no room for another workspace");
      check();
      const port = await freePort(new Set((await all()).map((r) => r.port)));
      const made = { name, state: "making", image, release: rel, port, placeholder: `manta-placeholder-${randomBytes(32).toString("hex")}`, limitMs, keepMs, createdAt: now(), expiresAt: now() + limitMs };
      await save(made);
      await exec("useradd", ["--system", "--user-group", "--no-create-home", "--home-dir", HOME, "--shell", "/bin/bash", user(name)]);
      await holdPort(made);
      await save(made);
      return made;
    });

  const imageFile = (image) => join(images, `${image}.json`);
  async function imageRecord(image) {
    try {
      return JSON.parse(await readFile(imageFile(image), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw new Error(`the record of image ${image} can't be read (${e.code ?? "not JSON"})`);
    }
  }
  const saveImage = (image, rec) => writeAtomic(imageFile(image), JSON.stringify(rec));
  async function touchImage(image) {
    const rec = await imageRecord(image);
    if (rec) await saveImage(image, { ...rec, usedAt: now() });
  }
  const measure = async (image) => Number((await exec("du", ["-sb", join(images, image)])).stdout.split(/\s/)[0]);
  /** Measured once: an image never changes. One prepared by an older release is measured, and recorded, at its first `make`. */
  async function imageBytes(image) {
    const known = (await imageRecord(image))?.bytes;
    if (known !== undefined) return known;
    const bytes = await measure(image);
    await lock("place", async () => {
      const rec = await imageRecord(image); // (it may have been dropped or used meanwhile)
      if (rec) await saveImage(image, { ...rec, bytes });
    });
    return bytes;
  }
  const imageNames = () => (existsSync(images) ? readdirSync(images) : []).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => NAME.test(n)).sort();
  async function dropImage(image) {
    // the record first: what has none is never copied from again
    await rm(imageFile(image), { force: true });
    await rm(join(images, image), { recursive: true, force: true });
  }

  /** The images there is too little disk for another copy of, by their recorded sizes: this is asked at every launch. */
  async function noDiskFor() {
    const sizes = await Promise.all(imageNames().map(async (name) => [name, (await imageRecord(name))?.bytes]));
    return sizes.filter(([, bytes]) => !diskFor(bytes)).map(([name]) => name);
  }

  /**
   * A project made ready to be copied by `make`: its bundle fetched from the box and installed inside a normal walled workspace, as
   * that workspace's user. The home that leaves is the image. A failed install is noted and the project is prepared without it.
   */
  async function prepare({ name, image }, stdin) {
    const spec = parsePrepare(await stdin());
    const have = await imageRecord(image);
    if (have) return { image, setup: have.setup, failed: have.failed };
    needWalls();
    const old = await read(name);
    if (old) await destroy(old);
    const rec = await reserve(name, image, { limitMs: 2 * INSTALL_SECONDS * 1000, keepMs: DAY });
    try {
      const temp = join(temps, name);
      await rm(temp, { recursive: true, force: true });
      await mkdir(temp, { recursive: true, mode: 0o700 });
      await chmod(temp, 0o1777);
      // written while no process of the workspace's user exists yet: nothing in this folder can be a link of theirs
      const sent = join(temp, spec.tar ? "prepare.tar" : "project.bundle");
      await download(spec.download, sent, spec.sha256);
      if (spec.tar) await exec("tar", ["-xf", sent, "-C", temp, "--no-same-owner"]);
      await exec("chmod", ["-R", "a+rX", temp]);
      await chmod(temp, 0o1777);
      await chmod(join(temp, "project.bundle"), 0o644);
      const setup = taskSetup(spec.install);
      await writeFile(join(temp, "install.sh"), spec.install, { mode: 0o644 });
      await writeFile(join(temp, "setup.sh"), setup, { mode: 0o644 });
      await writeFile(join(temp, "prepare.sh"), PREPARE, { mode: 0o644 });
      const home = join(homes, name);
      await rm(home, { recursive: true, force: true });
      await mkdir(home, { recursive: true, mode: 0o700 });
      await exec("chown", [`${user(name)}:${user(name)}`, home]);
      await writeDropIn(rec, resolvers(), ["[Service]", "Type=oneshot", "Restart=no", `TimeoutStartSec=${INSTALL_SECONDS + 120}`, "ExecStart=", `ExecStart=/bin/bash /tmp/prepare.sh ${rec.release} ${spec.ref} ${spec.branch} ${spec.project}`], { needsLogin: false });
      let failed = false;
      try {
        await exec("systemctl", ["start", unit(name)], { timeout: (INSTALL_SECONDS + 180) * 1000 });
      } catch (e) {
        const status = Number((await exec("systemctl", ["show", "--property=ExecMainStatus", "--value", unit(name)])).stdout);
        await systemctl("reset-failed", unit(name));
        if (status !== INSTALL_FAILED) throw new Error(`the project could not be prepared (${e.message})`);
        failed = true;
      }
      // no process of the user is left before root touches the folder again
      await halt(name);
      const target = join(images, image);
      await dropImage(image);
      await rename(home, target);
      await exec("chown", ["-R", "-h", "root:root", target]);
      const made = { setup: failed ? "true" : setup, failed, bytes: await measure(image), usedAt: now(), ...(spec.home ? { home: spec.home } : {}) };
      await saveImage(image, made);
      return { image, setup: made.setup, failed };
    } finally {
      await destroy(rec);
    }
  }

  /** As the workspace's user, and only while none of its processes is alive. */
  async function writeModelKey(rec, home) {
    await asUser(rec.name, `cat >"$1/${MODEL_KEY}"`, [home], { input: rec.placeholder });
    rec.modelKey = true;
  }

  async function make({ name, image, limitMs, keepMs }) {
    const old = await read(name);
    if (old && !["making", "removing"].includes(old.state)) {
      if (old.image !== image) throw new Refused(`workspace ${name} exists, made from another image`);
      return view(old);
    }
    needWalls();
    const source = join(images, image);
    if (!existsSync(source)) throw new Refused(`there is no image ${image}`);
    if (old) await destroy(old);
    const bytes = await imageBytes(image);
    const rec = await reserve(name, image, { limitMs, keepMs }, () => {
      if (!diskFor(bytes)) throw new Refused("this server has not enough free disk for another copy of the project (10 GB stay free)");
    });
    await touchImage(image);
    const rel = rec.release;
    const boxHome = (await imageRecord(image))?.home;
    if (boxHome) rec.boxHome = boxHome;

    const home = join(homes, name);
    const half = `${home}.new`;
    await rm(half, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await exec("cp", ["-a", "--reflink=auto", `${source}/.`, half]);
    await exec("chown", ["-R", "-h", `${user(name)}:${user(name)}`, half]);
    await chmod(half, 0o700);
    // as provision.sh does for a Freestyle machine. NOT a login: the Claude add-on only sends requests when a file like this
    // exists; the login proxy replaces the placeholder
    const credentials = JSON.stringify({ claudeAiOauth: { accessToken: rec.placeholder, refreshToken: "placeholder", expiresAt: 4102444800000, scopes: ["user:inference"], subscriptionType: "max" } });
    await asUser(name, 'mkdir -p "$1/.config/opencode/plugins" "$1/.claude" && cp -r "$2/." "$1/.config/opencode/plugins/" && cat >"$1/.claude/.credentials.json"', [half, join(rel, "app/docs/opencode-plugins-v2")], { input: credentials });
    await writeModelKey(rec, half);
    await rename(half, home);
    // as a /tmp is (1777, root's); the folder above it lets no one else in
    const temp = join(temps, name);
    await rm(temp, { recursive: true, force: true });
    await mkdir(temp, { recursive: true, mode: 0o700 });
    await chmod(temp, 0o1777);
    await writeDropIn(rec);
    rec.state = "made";
    await save(rec);
    return view(rec);
  }

  async function begin(rec, url, { limitMs, keepMs }) {
    needWalls();
    const addresses = await allowed(url); // refused before anything is held or written
    // a workspace kept from an older release has no key file yet
    if (rec.engine && !rec.modelKey) {
      await halt(rec.name);
      await writeModelKey(rec, join(homes, rec.name));
    }
    await holdPort(rec);
    await writeDropIn(rec, addresses);
    // recorded before it runs: cut here, it is held to these times and not to the older ones
    Object.assign(rec, { state: "running", url, limitMs, keepMs, expiresAt: now() + limitMs });
    await save(rec);
    // never enabled: after a restart of the server `login` starts it
    await systemctl("start", unit(rec.name));
    return view(rec);
  }

  async function start({ name }, stdin) {
    const enrol = parseEnrol(await stdin());
    const rec = await need(name);
    if (rec.state === "resting") throw new Refused(`workspace ${name} is resting; wake it`);
    const code = createHash("sha256").update(enrol.code).digest("hex");
    // the same start again (its answer was lost): the file was given, and the task goes on
    if (!(rec.state === "running" && rec.code === code)) {
      // written as the workspace's user (the folder is theirs, links and all), and only once none of its processes is left: that
      // shell is outside the walls, and a process of the same user could take it over
      await halt(name);
      await asUser(name, 'd="$1/.manta-worker/default"; mkdir -p "$d" && cat >"$d/enroll.tmp" && mv "$d/enroll.tmp" "$d/enroll.json"', [join(homes, name)], { input: JSON.stringify(enrol) });
      rec.code = code;
    }
    return begin(rec, enrol.url, rec);
  }

  async function wake({ name, limitMs, keepMs }) {
    const rec = await need(name);
    if (!rec.url) {
      // never started: only its times change; `start` is what runs it
      return lock("place", async () => {
        if (rec.state === "resting" && (await room()).room < 1) throw new Refused("this server has no room to wake a workspace");
        Object.assign(rec, { state: "made", limitMs, keepMs, expiresAt: now() + limitMs });
        await save(rec);
        return view(rec);
      });
    }
    if (rec.state !== "resting") return begin(rec, rec.url, { limitMs, keepMs });
    // waking takes a place again
    return lock("place", async () => {
      if ((await room()).room < 1) throw new Refused("this server has no room to wake a workspace");
      return begin(rec, rec.url, { limitMs, keepMs });
    });
  }

  async function rest({ name, forMs }) {
    const rec = await need(name);
    await halt(name);
    await emptySecrets(name);
    await rm(loginFile(name), { force: true });
    Object.assign(rec, { state: "resting", expiresAt: now() + forMs });
    await save(rec);
    return view(rec);
  }

  async function login({ name }, stdin) {
    const { token, route, engine } = parseLogin(await stdin());
    const rec = await need(name);
    // where the login goes (`at` holds no secret). A running engine keeps the config it started with: a login for elsewhere isn't its
    const at = route && `${route.upstream}${route.path}`;
    if (rec.state === "running" && rec.at !== at) return { name, login: false };
    // what the service's next start points the engine with
    if (rec.at !== at || JSON.stringify(rec.engine) !== JSON.stringify(engine)) {
      Object.assign(rec, { at, engine }); // (undefined for Claude: not written)
      await save(rec);
    }
    // root's folder, which the proxy's group may only read
    await mkdir(paths.run, { recursive: true });
    await chmod(paths.run, 0o750);
    const file = loginFile(name);
    await writeFile(`${file}.tmp`, JSON.stringify({ placeholder: rec.placeholder, ...(route ?? { token }) }), { mode: 0o600 });
    await exec("chown", [`root:${LOGIN_USER}`, paths.run, `${file}.tmp`]);
    await chmod(`${file}.tmp`, 0o640);
    await rename(`${file}.tmp`, file);
    // after a restart of the server a running task's service waits for this: it starts with its login in place
    if (rec.state === "running") {
      needWalls();
      await systemctl("start", unit(name)); // nothing for one that runs
    }
    return { name, login: true };
  }

  const view = (r) => ({ name: r.name, state: r.state, image: r.image, createdAt: r.createdAt, expiresAt: r.expiresAt, login: existsSync(loginFile(r.name)) });

  async function get({ name }) {
    const rec = await read(name);
    if (!rec) return { workspace: null };
    // a record can say running while the service has failed or the engine's unit is gone: say what systemd says
    const active = rec.state === "running" ? (await exec("systemctl", ["is-active", unit(name)], { ok: [0, 1, 3, 4] })).status === 0 : false;
    return { workspace: { ...view(rec), active } };
  }

  /** What this server does without the box, once an hour: no workspace outlives its limit, and nothing half done stays. */
  async function expire() {
    const done = [];
    const failed = [];
    for (const name of names()) {
      try {
        await lock(`ws-${name}`, async () => {
          // read under its lock: one being made is waited for, not taken for one left half made
          const rec = await read(name);
          if (!rec) return;
          if (rec.state === "making" || rec.state === "removing") await destroy(rec);
          else if (rec.expiresAt > now()) return;
          // it may hold work saved nowhere else, which only the box knows: stopped, not deleted
          else if (rec.state === "running") await rest({ name, forMs: rec.keepMs });
          else await destroy(rec);
          done.push(name);
        });
      } catch (e) {
        failed.push(`${name}: ${e.message}`);
      }
    }
    for (const image of imageNames()) {
      if ((await imageRecord(image))?.usedAt < now() - IMAGE_UNUSED_MS) await dropImage(image);
    }
    // the lock file of a workspace that is gone: one for every task otherwise
    for (const file of existsSync(paths.state) ? readdirSync(paths.state) : []) {
      const name = /^\.ws-(.+)\.lock$/.exec(file)?.[1];
      if (!name || !NAME.test(name)) continue;
      await lock(`ws-${name}`, async () => {
        if (!(await read(name))) await rm(join(paths.state, file), { force: true });
      });
    }
    if (failed.length) throw new Error(`could not expire ${failed.join("; ")}`);
    return { expired: done };
  }

  const probeHome = join(homes, PROBE);
  const probeTemp = join(temps, PROBE);
  const probeMarkers = [join(paths.rootHome, ".manta-probe"), join(paths.run, ".probe")];
  /** What a wall proof made goes: after it, before the next one, and with an uninstall (one that was cut leaves it). */
  async function cleanProbe() {
    if (existsSync(dropIn(PROBE))) await systemctl("stop", unit(PROBE));
    await rm(dropIn(PROBE), { recursive: true, force: true });
    await systemctl("daemon-reload");
    for (const path of [...probeMarkers, probeHome, probeTemp]) await rm(path, { recursive: true, force: true });
    await lock("place", async () => {
      if (await userExists(PROBE)) await exec("userdel", [user(PROBE)]);
    });
  }

  /**
   * Starts the probe under the real walls (the template and walls.conf every workspace has) and keeps the answer until the next
   * boot. Nothing of it stays behind, whatever happens.
   */
  async function probe() {
    await rm(wallsFile, { force: true });
    const rel = release();
    await cleanProbe(); // what a cut run left
    try {
      await lock("place", () => exec("useradd", ["--system", "--user-group", "--no-create-home", "--home-dir", HOME, "--shell", "/usr/sbin/nologin", user(PROBE)]));
      await mkdir(probeHome, { recursive: true });
      await mkdir(probeTemp, { recursive: true });
      await mkdir(paths.run, { recursive: true });
      // readable by anyone: that the probe can't read them is then the walls' doing, as far as the folders allow
      for (const marker of probeMarkers) await writeFile(marker, "probe", { mode: 0o644 });
      await mkdir(dropIn(PROBE), { recursive: true });
      const script = `${rel}/app/scripts/worker/server/probe.mjs`;
      // the walls are tried with the exceptions a task gets for names
      const open = resolvers();
      const lines = ["[Service]", "Type=oneshot", "Restart=no", ...(open.length ? [`IPAddressAllow=${open.join(" ")}`] : []), "ExecStart=", `ExecStart=${rel}/node/bin/node ${script} ${[...probeMarkers, ...open].join(" ")}`];
      await writeAtomic(join(dropIn(PROBE), "workspace.conf"), `${lines.join("\n")}\n`, 0o644);
      await systemctl("daemon-reload");
      try {
        await systemctl("start", unit(PROBE));
      } catch (e) {
        const shown = await exec("systemctl", ["show", "--property=ExecMainStatus", "--value", unit(PROBE)]);
        const status = Number(shown.stdout);
        await systemctl("reset-failed", unit(PROBE));
        throw new Refused(Object.hasOwn(OPEN, status) ? `the walls don't work on this server: ${OPEN[status]}` : `the walls could not be checked on this server: ${e.message}`);
      }
      if (nameServers().some(isMetadata)) throw new Refused(`the walls don't work on this server: ${OPEN[10]}`);
      await writeFile(wallsFile, "ok", { mode: 0o600 });
      return { walls: true };
    } finally {
      await cleanProbe();
    }
  }

  /** No task goes on behind walls that can't be shown to work: stopped as a resting one is, so its files stay. */
  async function stopRunning() {
    for (const { name, state } of await all()) {
      if (state !== "running" && state !== "made") continue;
      await lock(`ws-${name}`, async () => {
        const rec = await read(name);
        if (rec?.state === "running" || rec?.state === "made") await rest({ name, forMs: KEEP_STOPPED_MS });
      });
    }
  }

  async function provenWalls() {
    try {
      return await probe();
    } catch (e) {
      try {
        await stopRunning();
      } catch (stopping) {
        e.message = `${e.message}; and the running tasks could not all be stopped: ${stopping.message}`;
      }
      throw e;
    }
  }

  /** `update` of release.mjs, with what the box described on standard input. */
  async function updateRelease(_, stdin) {
    let spec;
    try {
      spec = JSON.parse(await stdin());
    } catch {
      throw new Refused("the release's description is not JSON");
    }
    return update(spec);
  }

  /**
   * Nothing of Manta is left on this server: every workspace, unit, user, file and release. It waits for a running update or wall
   * proof, which write into what goes. The programs go last, so that one cut or failed can always be run again.
   */
  async function uninstall() {
    await mkdir(paths.state, { recursive: true }); // the locks' folder; gone after a cut run
    await lock("release", () => lock("probe", takeAway));
    return { uninstalled: true };
  }

  async function takeAway() {
    await cleanProbe();
    for (const name of names()) await lock(`ws-${name}`, () => verbs.remove({ name }));
    const installed = (unit) => existsSync(join(paths.units, unit));
    for (const unit of ["manta-expire.timer", "manta-login.socket"]) if (installed(unit)) await systemctl("disable", "--quiet", "--now", unit);
    if (installed("manta-login.service")) await systemctl("stop", "manta-login.service");
    // asked by the link itself, stopping it would cut this verb off: it ends once it has sent the answer
    if (installed("manta-link.service")) await systemctl("disable", "--quiet", ...(fromLink ? [] : ["--now"]), "manta-link.service");
    // the limit set at run time is a file of systemd's own, which outlives the unit's. The unit's goes at once: no reading sets it again
    if (installed(SLICE)) {
      await systemctl("revert", SLICE);
      await rm(join(paths.units, SLICE), { force: true });
    }
    for (const unit of [...UNITS, "manta-ws@.service.d"]) await rm(join(paths.units, unit), { recursive: true, force: true });
    await systemctl("daemon-reload");
    if ((await exec("getent", ["passwd", LOGIN_USER], { ok: [0, 2] })).status === 0) await exec("userdel", [LOGIN_USER]);
    for (const dir of [paths.run, paths.state, paths.releases]) await rm(dir, { recursive: true, force: true });
  }

  const verbs = {
    release: updateRelease,
    uninstall,
    // one at a time: the link's start and an update both ask, and they share the probe's user and unit
    probe: () => lock("probe", provenWalls),
    prepare,
    drop: async ({ name }) => (await dropImage(name), { image: name, dropped: true }),
    make,
    start,
    rest,
    wake,
    async remove({ name }) {
      const rec = await read(name);
      if (rec) await destroy(rec);
      return { name, removed: true };
    },
    get,
    list: async () => ({ knows: ["commands", "routes"], workspaces: (await all()).map(view), images: await Promise.all(imageNames().map(async (name) => {
      const record = await imageRecord(name);
      return { name, setup: record?.setup, failed: record?.failed };
    })) }),
    room: async () => ({ ...(await room()), noDiskFor: await noDiskFor() }),
    readings,
    login,
    expire,
  };
  /** These change one workspace: one at a time for each name. */
  const OWN = new Set(["prepare", "drop", "make", "start", "wake", "rest", "remove", "login"]);

  return {
    /** `stdin()` → the whole of standard input, asked for only by the verbs that take something secret. */
    call: async (argv, stdin) => {
      const args = parseArgs(argv);
      if (!OWN.has(args.verb)) return verbs[args.verb](args, stdin);
      // standard input is taken before the lock: a caller slow to send it holds up nobody
      const input = ["prepare", "start", "login"].includes(args.verb) ? await stdin() : undefined;
      return lock(`ws-${args.name}`, () => verbs[args.verb](args, async () => input));
    },
  };
}
