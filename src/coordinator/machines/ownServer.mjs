// Task workspaces on a server of the user's own: the provider of `provider.mjs` over that server's `manta-workspace`
// (scripts/worker/server/). The server calls the box, so a command goes through `call`, which rejects when the server is silent:
// then `get` and `list` throw, and never answer "none". Ours = made from an image with this box's prefix.
//
//   call(argv, stdin?, { file }?) → the verb's answer `{ ok, … }`
//
// A `login` is Claude's `{ token }`, or a model route `{ domain, path, headers, config }` (src/server/modelRoute.mjs), which a server
// takes only once its release says it knows routes.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, statfs as fsStatfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseLogin } from "../../../scripts/worker/server/workspace.mjs";
import { MIN_FREE_BYTES } from "../../server/dataVolume.mjs";
import { hardenGitArgs } from "../../server/gitHardening.mjs";

const run = promisify(execFile);
/** A task's usual size on a server: what one place there is counted as. The disk is the server's own. */
const STORAGE_GIB = 10;
const KIND = "byo";
/** How long a workspace's files are kept once its limit stopped it. */
const KEEP_MS = 7 * 86_400_000;

/** How long the server may take for a verb: an install and a copy are long, a question about room is asked at every launch. */
const TIMEOUT_MS = { prepare: 15 * 60_000, make: 10 * 60_000, wake: 5 * 60_000, rest: 5 * 60_000, remove: 5 * 60_000, start: 60_000, login: 60_000, room: 5000, readings: 5000 };

/** The temporary folders a preparation writes in: this prefix, then its process's id. */
const PREPARING = "manta-prepare-";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
};

/** A process killed while it prepared a copy left its folder in the temp folder: removed, unless its process still runs. */
export async function removeLeftovers(log) {
  // (a temp folder on a disk that isn't mounted: there is nothing to remove, and the coordinator starts without it)
  const names = await readdir(tmpdir()).catch((e) => (log("warn", `the temp folder can't be read for leftovers: ${e.message}`), []));
  for (const name of names) {
    const pid = Number(/^manta-prepare-(\d+)-/.exec(name)?.[1]);
    if (!name.startsWith(PREPARING) || (pid && isRunning(pid))) continue;
    // one that can't be removed (another user's, in a shared temp folder) must not keep the coordinator from starting
    await rm(join(tmpdir(), name), { recursive: true, force: true }).catch((e) => log("warn", `leftover ${name} is not removed: ${e.message}`));
  }
}

/** The size of a repository's Git objects, loose and packed: a bundle of one of its branches takes no more, near enough. */
async function objectBytes(repoDir) {
  const { stdout } = await run("git", hardenGitArgs(["-C", repoDir, "count-objects", "-v"]), { timeout: 600_000 });
  const kib = (name) => Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(stdout)?.[1]);
  const bytes = (kib("size") + kib("size-pack")) * 1024;
  if (!Number.isFinite(bytes)) throw new Error("the size of the project's Git data can't be read");
  return bytes;
}
/** What `manta-workspace` takes on its standard input. */
const MAX_LOGIN_BYTES = 16384;

/**
 * → what `manta-workspace login` reads on its standard input. A route passes the server's own check here, before a workspace is
 * made for it. Its error names no value.
 */
function loginInput(login) {
  if (/^[\x21-\x7e]{1,4096}$/.test(login?.token ?? "")) return `${login.token}\n`;
  const unusable = () => new Error("no usable model login for this task");
  if (login?.token || !login?.config) throw unusable();
  // a route the server would refuse says nothing against the server: it is not a start that failed there
  const refused = () => Object.assign(unusable(), { routeRefused: true });
  let input;
  try {
    const [provider, block] = Object.entries(login.config.providers)[0];
    const base = new URL(block.settings.baseURL).pathname.replace(/\/+$/, "");
    input = JSON.stringify({ domain: login.domain, path: login.path, headers: login.headers, provider, base, transport: block.settings.transport, encoding: block.settings.encoding });
    parseLogin(input);
  } catch {
    throw refused();
  }
  if (Buffer.byteLength(input) > MAX_LOGIN_BYTES) throw refused();
  return input;
}

/** `dir/project.bundle` with the commands beside it → one tar. */
async function packCommands(dir, script, programs) {
  await mkdir(join(dir, "commands"));
  await writeFile(join(dir, "commands.sh"), script);
  for (const [i, { real, sha256, name }] of programs.entries()) {
    const data = await readFile(real);
    if (hash(data) !== sha256) throw new Error(`${name} changed while it was sent`);
    await writeFile(join(dir, "commands", String(i)), data, { mode: 0o755 });
  }
  const tar = join(dir, "prepare.tar");
  await run("tar", ["-cf", tar, "-C", dir, "project.bundle", "commands.sh", "commands"], { timeout: 600_000 });
  return tar;
}

export function createOwnServerProvider({ call, box, log = () => {}, statfs = fsStatfs }) {
  if (!box) throw new Error("machines need this box's id");
  const prefix = `m${hash(box).slice(0, 6)}-`;

  async function verb(argv, stdin, options) {
    const answer = await call(argv, stdin, { timeoutMs: TIMEOUT_MS[argv[0]] ?? 30_000, ...options });
    if (!answer?.ok) throw new Error(answer?.error ?? "the server gave no answer");
    return answer;
  }
  /** Throws, before anything is written, when the temp folder's disk can't take what a preparation writes there. */
  async function checkRoom(repoDir, programs, tar) {
    const git = await objectBytes(repoDir);
    // a tar holds a second copy of the bundle and of the programs, beside the first
    const programBytes = tar ? programs.reduce((sum, p) => sum + (p.bytes ?? 0), 0) : 0;
    const needed = (git + programBytes) * (tar ? 2 : 1) + MIN_FREE_BYTES;
    const { bavail, bsize } = await statfs(tmpdir());
    const free = Number(bavail) * Number(bsize);
    if (free >= needed) return;
    const mb = (bytes) => `${Math.ceil(bytes / 1024 ** 2)} MB`;
    const what = `${mb(git)} of Git data${programBytes ? ` and ${mb(programBytes)} of programs` : ""}${tar ? ", written twice" : ""}`;
    throw new Error(`not enough room to prepare the project's copy: the temporary folder's disk has ${gb(free)} free and ${gb(needed)} is needed (${what}, and ${gb(MIN_FREE_BYTES)} kept free)`);
  }
  const moved = new Set(); // workspaces whose login's address changed during a run: said once
  const checkLogin = (login) => void loginInput(login);
  const knowsRoutes = async () => (await verb(["list"])).knows?.includes("routes") === true;
  /** An older release could read a route as a Claude token, and send its key to Anthropic: it is never given one. */
  const checkTaken = async (login) => {
    checkLogin(login);
    if (!login.token && !(await knowsRoutes())) throw new Error("the server's release takes Claude only until it updates itself");
  };
  const view = (w) => ({ id: w.name, name: w.name, state: w.state === "resting" ? "paused" : "running", cpu: 2, memoryGiB: 4, storageGiB: STORAGE_GIB });
  const workspace = async (ref) => (await verb(["get", ref])).workspace;
  const loginTo = async (id, login) => {
    await checkTaken(login);
    return (await verb(["login", id], loginInput(login))).login !== false;
  };
  const loginToStart = async (id, login) => {
    if (!(await loginTo(id, login))) throw new Error("the workspace still runs with another model's login");
  };
  const lifetime = (limitMs) => ["--limit-ms", String(Math.ceil(limitMs)), "--keep-ms", String(KEEP_MS)];
  const images = async () => (await verb(["list"])).images;
  const get = async (ref) => {
    const w = await workspace(ref);
    // `active`: its task's service runs
    return w && { ...view(w), active: w.active };
  };

  return {
    setupOnly: true,
    machineName: (kind, id) => `${kind[0]}-${id.slice(-12).toLowerCase()}`,
    imageName: (_projectId, key, id) => `${prefix}${key.slice(0, 8)}-${id}`,
    refusal(error) {
      if (/there is no such server|the server was removed/.test(error?.message)) return "refused";
      // a server's room comes back by itself: not the full account `machines.mjs` frees a resting machine for and pauses over
      // ("busy" turns the run down without counting against the server, as a full one does)
      return error?.routeRefused || /has no room|has not enough free disk/.test(error?.message) ? "busy" : null;
    },
    checkLogin,
    knowsRoutes,
    /** → the server's own readings, `walls` (its safety check since it started) among them. */
    readings: () => verb(["readings"]),
    sizes: ({ cpu, memoryGiB }) => ({ cpu, memoryGiB, storageGiB: STORAGE_GIB }),
    async room({ id, image } = {}) {
      // (an older release names no image: only its `make` says then that the disk is too small for the copy)
      const { room, noDiskFor } = await verb(["room"]);
      return { more: noDiskFor?.includes(image) ? 0 : room, why: "the server has no room for another workspace", machine: id ? await get(id) : null };
    },

    /** `prepare`: the project's bundle goes to the server, which installs it inside a walled workspace of its own, `name`. */
    async buildImage({ name, image, project, files, programs = [], made }) {
      const commands = files["commands.sh"];
      // the server takes one file: with commands to install it is a tar of the bundle, their script and the programs
      const tar = Boolean(commands) && (await verb(["list"])).knows?.includes("commands");
      await checkRoom(project.repoDir, programs, tar);
      made(name);
      const dir = await mkdtemp(join(tmpdir(), `${PREPARING}${process.pid}-`));
      try {
        const file = join(dir, "project.bundle");
        await run("git", hardenGitArgs(["-C", project.repoDir, "bundle", "create", file, project.ref]), { timeout: 600_000 });
        const box = files["box.json"] ? JSON.parse(files["box.json"]) : null;
        const sent = tar ? await packCommands(dir, commands, programs) : file;
        const spec = { ref: project.ref, install: String(files["setup.sh"] ?? ""), ...(box ? { home: box.home, project: box.project } : {}), ...(tar ? { tar: true } : {}) };
        await verb(["prepare", name, "--image", image], JSON.stringify(spec), { file: sent });
        return image;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    images: async () => (await images()).map(({ name, failed }) => ({ id: name, name, ours: name.startsWith(prefix), failed: failed === true })),
    async dropImage({ id }) {
      if (!id.startsWith(prefix)) return void log("error", `image ${id} is not this box's: not deleted`);
      await verb(["drop", id]);
    },
    /** What a task runs after its checkout on the image, and whether the install failed: the server recorded both when it prepared it. */
    async prepared(image) {
      const found = (await images()).find((i) => i.name === image);
      // (an older server says nothing of a failure)
      return { setup: found?.setup, failed: found?.failed === true };
    },

    async make({ name, image, limitMs, login, made }) {
      await checkTaken(login);
      await verb(["make", name, "--image", image, ...lifetime(limitMs)]);
      made(name);
      await loginToStart(name, login);
      return { id: name, kind: KIND };
    },
    async start(id, { url, code, workerId }) {
      await verb(["start", id], JSON.stringify({ url, code, kind: KIND, workerId }));
    },
    async rest(id, { forMs, expiring }) {
      await verb(["rest", id, "--for-ms", String(Math.ceil(forMs))]);
      expiring();
    },
    async wake(id, { limitMs, login, ready }) {
      await loginToStart(id, login);
      ready();
      await verb(["wake", id, ...lifetime(limitMs)]);
    },
    // (nothing is fetched from a user's own server: its workspace stays, and a follow-up goes back to it)
    canFetch: () => false,
    fetchWork: async () => {
      throw new Error("work can't be fetched from a user's own server");
    },
    extend: async (id, { limitMs }) => void (await verb(["wake", id, ...lifetime(limitMs)])),
    async login(id, login) {
      if (await loginTo(id, login)) return void moved.delete(id);
      if (!moved.has(id)) log("warn", `workspace ${id}: its new login goes to another address, so it keeps the one it has`);
      moved.add(id);
    },
    async remove(ref) {
      const w = await workspace(ref);
      if (!w) return;
      if (!w.image?.startsWith(prefix)) return void log("error", `workspace ${ref} is not this box's: not deleted`);
      await verb(["remove", w.name]);
    },
    get,
    list: async () => (await verb(["list"])).workspaces.filter((w) => w.image?.startsWith(prefix)).map(view),
  };
}
