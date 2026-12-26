// Releases on a server of the user's own, under <releases>/<id>/{app,node,opencode}, with `current` naming the one in use.
//
//   release.mjs setup   the first install, run by join.sh from the unpacked release (the join's answer on standard input). A failure
//                       leaves nothing behind (unless the server was already one of this box's, which is then only repaired; the box
//                       drops a row it made for this join). join.sh does the same when this is cut.
//   update()            `manta-workspace release`: the new one is installed beside the old, checks itself, connects to the box once,
//                       then becomes current; on any failure the old one stays.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { fileLock, PATHS, run, writeAtomic } from "./workspace.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA = /^[0-9a-f]{64}$/;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const SERVER = "app/scripts/worker/server";
/** How long the first setup tries to reach the box: one lost packet must not undo an install. */
const REACH_MS = 30_000;

/** `{ releaseId, releaseSha256, nodeVersion, nodeSha256 }`, checked: these name folders and addresses. */
export function parseSpec(value) {
  const ok = ID.test(value?.releaseId ?? "") && !/\.new$|^current$/.test(value.releaseId) && SHA.test(value.releaseSha256 ?? "") && VERSION.test(value.nodeVersion ?? "") && SHA.test(value.nodeSha256 ?? "");
  if (!ok) throw new Error("the box described the release in a way that can't be used");
  return value;
}

export const currentRelease = (paths = PATHS) => (existsSync(join(paths.releases, "current")) ? basename(realpathSync(join(paths.releases, "current"))) : "");

export const linkFile = (paths = PATHS) => join(paths.state, "link.json");
export const readLink = (paths = PATHS) => JSON.parse(readFileSync(linkFile(paths), "utf8"));
const base = (url) => `${url.replace(/\/+$/, "")}/worker/v1/server`;

/** `prepare`'s download: a file the box offers this server under `name`, with the server's own credential. */
export function projectDownload({ paths = PATHS, fetchImpl = fetch } = {}) {
  return (name, file, sha256) => {
    const { url, credential } = readLink(paths);
    return download(`${base(url)}/project/${name}`, file, sha256, { fetchImpl, headers: { authorization: `Server ${credential}` } });
  };
}

/** The file at `url` → `file`, only if its SHA-256 is `sha256`. */
async function download(url, file, sha256, { fetchImpl, headers }) {
  const res = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(600_000) });
  if (!res.ok) throw new Error(`a download answered HTTP ${res.status}`);
  const hash = createHash("sha256");
  const source = Readable.fromWeb(res.body);
  source.on("data", (chunk) => hash.update(chunk));
  await pipeline(source, createWriteStream(file));
  if (hash.digest("hex") !== sha256) throw new Error("a download's checksum is wrong");
}

/** Dependencies and the pinned OpenCode into an unpacked release at `dir`, then proof that both programs start. */
async function build(dir, { exec }) {
  const node = join(dir, "node/bin/node");
  const app = join(dir, "app");
  const home = join(dir, "home"); // caches, deleted with it
  const env = { HOME: home, PATH: `${join(dir, "node/bin")}:/usr/sbin:/usr/bin:/sbin:/bin` };
  await exec(node, [join(dir, "node/lib/node_modules/npm/bin/npm-cli.js"), "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", app], { env });
  const fetched = await exec(node, [join(app, "scripts/opencode-v2/fetch-binary.mjs")], { env });
  const opencode = join(dir, "opencode/opencode");
  await exec("install", ["-D", "-m", "755", fetched.stdout.trim().split("\n").at(-1), opencode]);
  await exec(node, ["--version"], { env });
  await exec(opencode, ["--version"], { env });
  await rm(home, { recursive: true, force: true });
  // a task's user reads it
  await exec("chmod", ["-R", "a+rX,go-w", dir]);
}

/** What was just written is on the disk: a power cut would otherwise leave files that exist but are empty. All disks: the release,
    the link file and the service files can be on different ones. */
const flush = (exec) => exec("sync", []);

async function makeCurrent(paths, id) {
  const next = join(paths.releases, "current.new");
  await rm(next, { force: true });
  await symlink(id, next);
  await rename(next, join(paths.releases, "current"));
}

/** `manta-workspace <verb>` of `release`; a refusal is thrown with its own words, which it writes to standard output. */
async function workspaceVerb(exec, release, verb) {
  try {
    await exec(join(release, "node/bin/node"), [join(release, SERVER, "manta-workspace"), verb]);
  } catch (e) {
    let said;
    try {
      said = JSON.parse(e.stdout).error;
    } catch {
      throw e; // it ended without an answer
    }
    throw new Error(said);
  }
}

/** The units of the release that is current, then the wall proof under them. */
async function apply(paths, exec) {
  const current = join(paths.releases, "current");
  const node = join(current, "node/bin/node");
  await exec(node, [join(current, SERVER, "install.mjs")]);
  await workspaceVerb(exec, current, "probe");
}

/** Releases that neither `current` nor a workspace names go. */
async function prune(paths, lock) {
  await lock("place", async () => {
    const records = join(paths.state, "workspaces");
    const used = new Set([currentRelease(paths)]);
    for (const file of existsSync(records) ? readdirSync(records) : []) {
      if (file.endsWith(".json")) used.add(basename(JSON.parse(readFileSync(join(records, file), "utf8")).release));
    }
    for (const name of readdirSync(paths.releases)) {
      if (name !== "current" && !used.has(name)) await rm(join(paths.releases, name), { recursive: true, force: true });
    }
  });
}

export async function update(spec, { paths = PATHS, exec = run, fetchImpl = fetch, lock = fileLock(paths.state) } = {}) {
  const want = parseSpec(spec);
  return lock("release", async () => {
    const before = currentRelease(paths);
    if (before === want.releaseId) return { release: before };
    const link = readLink(paths);
    const staging = join(paths.releases, `${want.releaseId}.new`);
    const target = join(paths.releases, want.releaseId);
    await rm(staging, { recursive: true, force: true });
    try {
      await mkdir(join(staging, "app"), { recursive: true });
      await download(`${base(link.url)}/release`, join(staging, "release.tgz"), want.releaseSha256, { fetchImpl, headers: { authorization: `Server ${link.credential}` } });
      // --no-same-owner: as root, tar would keep the archive's owners, and an ordinary user with that number could rewrite what root runs
      await exec("tar", ["-xzf", join(staging, "release.tgz"), "--no-same-owner", "-C", join(staging, "app")]);
      await rm(join(staging, "release.tgz"));
      const old = join(paths.releases, "current/node");
      const same = existsSync(old) && (await exec(join(old, "bin/node"), ["--version"])).stdout.trim() === `v${want.nodeVersion}`;
      if (same) await exec("cp", ["-a", "--reflink=auto", realpathSync(old), join(staging, "node")]);
      else {
        const name = `node-v${want.nodeVersion}-linux-x64.tar.xz`;
        await download(`https://nodejs.org/dist/v${want.nodeVersion}/${name}`, join(staging, name), want.nodeSha256, { fetchImpl });
        await mkdir(join(staging, "node"));
        await exec("tar", ["-xJf", join(staging, name), "--no-same-owner", "-C", join(staging, "node"), "--strip-components=1"]);
        await rm(join(staging, name));
      }
      await build(staging, { exec });
      await exec(join(staging, "node/bin/node"), [join(staging, SERVER, "link.mjs"), "--check"]);
      await flush(exec);
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } catch (e) {
      await rm(staging, { recursive: true, force: true });
      throw e;
    }
    await makeCurrent(paths, want.releaseId);
    try {
      await apply(paths, exec);
      await flush(exec);
    } catch (e) {
      await makeCurrent(paths, before);
      await apply(paths, exec);
      await rm(target, { recursive: true, force: true });
      throw e;
    }
    await prune(paths, lock);
    return { release: want.releaseId };
  });
}

/** One call to the box before the setup says "added": it drops a join it has waited too long for. */
async function reachBox(joined, releaseId, { fetchImpl, now, pause }) {
  const end = now() + REACH_MS;
  for (;;) {
    let failed, status;
    try {
      const res = await fetchImpl(`${base(joined.url)}/poll`, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Server ${joined.credential}`, "content-type": "application/json" },
        body: JSON.stringify({ release: releaseId, check: true }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      status = res.status;
      failed = `it answered HTTP ${status}`;
    } catch (e) {
      failed = e.cause?.code ?? e.message;
    }
    if (status === 410) throw new Error("This took too long, so Manta stopped waiting. Copy a new command from Manta and run it again.");
    if (now() >= end) throw new Error(`your Manta box could not be reached: ${failed}`);
    await pause(2000);
  }
}

/** `staging`: where join.sh unpacked `app/` and `node/`. */
export async function setup(joined, { paths = PATHS, exec = run, staging = join(paths.releases, `${joined.releaseId}.new`), fetchImpl = fetch, now = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const want = parseSpec(joined);
  const repair = existsSync(linkFile(paths));
  // the box made a row for this join: a first one, or a server it had removed
  const newRow = !repair || readLink(paths).serverId !== joined.serverId;
  try {
    const target = join(paths.releases, want.releaseId);
    if (currentRelease(paths) !== want.releaseId) {
      await build(staging, { exec });
      await flush(exec);
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
      await makeCurrent(paths, want.releaseId);
    } else await rm(staging, { recursive: true, force: true });
    await mkdir(paths.state, { recursive: true });
    await writeAtomic(linkFile(paths), JSON.stringify({ url: joined.url, serverId: joined.serverId, credential: joined.credential, boxId: joined.boxId }));
    await apply(paths, exec);
    await reachBox(joined, want.releaseId, { fetchImpl, now, pause });
    await exec("systemctl", ["enable", "--quiet", "manta-link.service"]);
    await exec("systemctl", ["restart", "manta-link.service"]);
    await flush(exec);
  } catch (e) {
    const left = [];
    // the box drops the row it made
    if (newRow) await fetchImpl(`${base(joined.url)}/leave`, { method: "POST", headers: { authorization: `Server ${joined.credential}` } }).catch((x) => left.push(`the box was not told (${x.message})`));
    // and a server that was not added before is as it was
    if (!repair) {
      const current = join(paths.releases, "current");
      if (existsSync(current)) await workspaceVerb(exec, current, "uninstall").catch((x) => left.push(x.message));
      await rm(paths.releases, { recursive: true, force: true });
    }
    if (left.length) e.message = `${e.message}\nNot everything could be cleaned up: ${left.join("; ")}`;
    throw e;
  }
}

if (process.argv[1] && process.argv[2] === "setup" && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  await setup(JSON.parse(Buffer.concat(chunks).toString("utf8"))).then(
    () => console.log("This server is added. Manta prepares it now."),
    (e) => {
      console.error(`The server was not added: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
