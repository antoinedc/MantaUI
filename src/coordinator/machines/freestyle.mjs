// Task machines on Freestyle: the provider of `provider.mjs`. Ids and slugs, ownership, the machines' own timers, the firewall,
// the login rule at Freestyle's edge and the check that a call from the machine gets it, the enrol command, pause and wake, and how a project's image is built on a throwaway machine.
// Every machine carries its own expiry (ttl, max run, auto delete), so nothing stays when this server is down.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { hardenGitArgs } from "../../server/gitHardening.mjs";
import { createFreestyleClient } from "./client.mjs";
import { checkRules, edgeRules, loginCheck, repairNames, rotate } from "./edge.mjs";

const HOUR = 3600;
const TTL_SECONDS = 30 * HOUR;
const FREE_FOR_OTHERS = 10; // the account is shared
const INTERNET = Object.freeze({ rules: [{ action: "allow", source: {}, destination: { public: true } }] });
const KIND = "freestyle-task";
const WORKER_HOME = "/home/manta-worker"; // made by scripts/worker/snapshot/provision.sh
const PROFILE = `${WORKER_HOME}/.manta-worker/default`;
const IN = "/root/manta-in";
const SECRET_FILES = "/run/manta-secrets-manta-worker"; // manta-worker.service's RuntimeDirectory
const PART_BYTES = 32 * 1048576;
const MIN_STORAGE_GIB = 32;
const LOGIN_TRIES = 3;
/** Where the box's saving script and its bundle lie while it fetches what a task left (`rescue.mjs`). */
const RESCUE_DIR = "/var/tmp/manta-rescue";
/** What the machine's calls carry while it is up for that: a login that is none. */
const NO_LOGIN = Object.freeze({ token: "none" });
/** How long a machine is asked to switch off, and how long each request is given to show: a shutdown takes up to 40 s, and a command sent to a machine that is off starts it again. */
const OFF_MS = 150_000;
const OFF_SEEN_MS = 60_000;
/** Smallest first: a machine can grow, never shrink. */
const BASES = [
  { snapshotId: "freestyle/ubuntu-sm", cpu: 2, memoryGiB: 4, storageGiB: 16 },
  { snapshotId: "freestyle/ubuntu", cpu: 4, memoryGiB: 8, storageGiB: 32 },
  { snapshotId: "freestyle/ubuntu-lg", cpu: 8, memoryGiB: 16, storageGiB: 64 },
];

/** An operation that failed, by its name and status only: what a command printed goes to no log. */
const safe = (what, e) => new Error(`${what} failed (${e.exit !== undefined ? `status ${e.exit}` : (e.status ?? e.name)})`);
const sh = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const hash = (s) => createHash("sha256").update(s).digest("hex");
const slugPart = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 16).replace(/-$/, "") || "project";
const baseFor = ({ cpu, memoryGiB }) => BASES.find((b) => cpu <= b.cpu && memoryGiB <= b.memoryGiB) ?? BASES.at(-1);
const viewOf = ({ id, slug, state, cpu, memoryGiB, storageGiB }) => ({ id, name: slug, state, cpu, memoryGiB, storageGiB });

/** The enrol code arrives on standard input, never in an argument; the worker starts once it is there. */
const ENROL = [
  "umask 077",
  `install -d -m 700 -o manta-worker -g manta-worker ${WORKER_HOME}/.manta-worker ${PROFILE}`,
  `cat > ${PROFILE}/enroll.tmp`,
  `chown manta-worker:manta-worker ${PROFILE}/enroll.tmp`,
  `mv ${PROFILE}/enroll.tmp ${PROFILE}/enroll.json`,
  // machines cloned from one snapshot must not share an identity
  "rm -f /etc/machine-id",
  "systemd-machine-id-setup >/dev/null 2>&1",
  "systemctl enable -q --now manta-worker",
].join(" && ");
/** Ours = our slug AND this box's id. A delete that isn't sure does nothing. */
const ownsVm = (vm, { prefix, box }) => (vm.slug.startsWith(`${prefix}task-`) || vm.slug.startsWith(`${prefix}build-`)) && vm.metadata.owner === "manta" && vm.metadata.box === box;

/** What a machine of a project that asks for `cpu` and `memoryGiB` is made with. */
export function sizesOf({ cpu, memoryGiB }) {
  const base = baseFor({ cpu, memoryGiB });
  return { cpu: Math.max(base.cpu, cpu), memoryGiB: Math.max(base.memoryGiB, memoryGiB), storageGiB: Math.max(base.storageGiB, MIN_STORAGE_GIB) };
}

export function createFreestyleProvider({ client, box, prefix = "manta-", runningLimit = 400, imageTtlSeconds, partBytes = PART_BYTES, loginRetryMs = 2000, offSeenMs = OFF_SEEN_MS, log = () => {} }) {
  if (!box || box.length > 63) throw new Error("machines need this box's id (1 to 63 characters)");
  const scope = { prefix, box };
  const moved = new Set(); // machines whose login's address changed during a run: said once
  const owned = `${prefix}snap-${hash(box).slice(0, 8)}-`;

  /** The project goes straight from git to the machine in parts: a big one (1 GB) fits neither one request nor this box's memory and disk. */
  async function sendProject(vmId, { repoDir, ref }, limitMs) {
    const child = spawn("git", hardenGitArgs(["-C", repoDir, "bundle", "create", "-q", "-", ref]), { stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(limitMs) });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-1500)));
    const ended = new Promise((resolve, reject) => child.on("error", reject).on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git bundle failed with status ${code}: ${err}`)))));
    ended.catch(() => {}); // awaited below; a failed upload must not leave it unhandled
    try {
      await sendParts(vmId, child.stdout, `${IN}/project.bundle`);
      await ended;
    } finally {
      child.kill();
    }
  }

  async function sendParts(vmId, source, target) {
    let parts = 0;
    const send = (chunks) => client.writeFile(vmId, `${target}.${String(parts++).padStart(5, "0")}`, Buffer.concat(chunks));
    let chunks = [];
    let size = 0;
    for await (const chunk of source) {
      chunks.push(chunk);
      size += chunk.length;
      if (size < partBytes) continue;
      await send(chunks);
      chunks = [];
      size = 0;
    }
    if (size) await send(chunks);
    const at = target.lastIndexOf("/");
    const file = target.slice(at + 1);
    await client.exec(vmId, `cd ${target.slice(0, at)} && cat ${file}.* >joined && rm ${file}.* && mv joined ${file}`, { timeoutMs: 300000 });
  }

  /** The very bytes that were searched for secrets, or the build fails. */
  async function sendProgram(vmId, { real, sha256, name }, target) {
    const sent = createHash("sha256");
    async function* read() {
      for await (const chunk of createReadStream(real)) {
        sent.update(chunk);
        yield chunk;
      }
    }
    await sendParts(vmId, read(), target);
    if (sent.digest("hex") !== sha256) throw new Error(`${name} changed while it was sent`);
  }

  /** Before a machine's worker may make a call: the rule read back from Freestyle doesn't say that the edge applies it. */
  async function checkLoginAdded(vmId, login) {
    const command = loginCheck(login);
    let repaired = false;
    for (let tries = 1; ; tries++) {
      const failed = await client.exec(vmId, command, { timeoutMs: 15000 });
      if (!failed) return;
      // no answer and no address: the machine reaches nothing by name, and stays so
      if (tries > 1 && /^HTTP status 000, address\s*$/.test(failed)) {
        if (repaired) throw Object.assign(new Error(`the machine can't reach the model's address (${failed.trim()})`), { faultyMachine: true });
        await client.exec(vmId, repairNames(login, { faulty: true }), { timeoutMs: 40000 });
        repaired = true;
        log("info", `machine ${vmId}: it reached nothing by name, its name lookup is repaired`);
        continue;
      }
      if (tries >= LOGIN_TRIES) throw new Error(`the model login is not added to this machine's calls (${failed})`);
      await sleep(loginRetryMs);
    }
  }

  /**
   * Boot the machine afresh: the memory it was paused with is thrown away, and with it all the task started (the engine outlives the
   * worker's unit, and with sudo or Docker a command can leave it too). The worker does not come up with the boot.
   */
  async function bootAfresh(id, signal) {
    const off = async () => (await client.getVm(id))?.state === "stopped";
    // A machine paused for long answers slowly at first: with a reload of its service manager (25 s) the command was cut off before it
    // came to the power-off. So no reload, and it is asked again while the machine stays up.
    for (const end = Date.now() + OFF_MS; ; signal.throwIfAborted()) {
      // (the command may not answer once the machine is going down: its state says whether it did)
      await client.exec(id, "systemctl disable --no-reload -q manta-worker && systemctl poweroff", { timeoutMs: 60000 }).catch((e) => log("info", safe(`machine ${id}: switching it off`, e).message));
      for (const seen = Date.now() + offSeenMs; !(await off()) && Date.now() < seen; ) await sleep(500);
      if (await off()) break;
      if (Date.now() > end) throw Object.assign(new Error("the machine did not switch off"), { code: "it did not switch off" });
    }
    await client.startVm(id);
  }

  return {
    machineName: (kind, id) => `${prefix}${kind}-${id.slice(-12).toLowerCase()}`,
    imageName: (projectId, key, id) => `${owned}${slugPart(projectId)}-${key.slice(0, 8)}-${id}`,
    refusal,
    checkLogin: (login) => void edgeRules(login),
    /** The key of its usage ledger (`usage.mjs`). */
    usageId: "freestyle",
    sizes: sizesOf,
    async room({ id } = {}) {
      const account = await client.listVms();
      const vm = account.vms.find((v) => v.id === id);
      return { more: runningLimit - FREE_FOR_OTHERS - account.busy, why: `the Freestyle account has ${account.busy} machines running, ${FREE_FOR_OTHERS} of ${runningLimit} are left free`, machine: vm ? viewOf(vm) : null };
    },

    async buildImage({ name, image, size, limitMs, project, files, programs = [], made }) {
      const base = baseFor(size);
      const vm = await client.createVm({ slug: name, snapshotId: base.snapshotId, ttlSeconds: limitMs / 1000, autoDeleteSeconds: 0, metadata: { owner: "manta", box, run: `snapshot:${project.id}`.slice(0, 63) }, firewall: INTERNET });
      made(vm.id);
      if (["cpu", "memoryGiB", "storageGiB"].some((k) => size[k] > base[k])) await client.resizeVm(vm.id, { cpu: size.cpu, memory: size.memoryGiB * 1024, storage: size.storageGiB * 1024 });
      await client.exec(vm.id, `mkdir -p ${IN}`);
      for (const [file, bytes] of Object.entries(files)) await client.writeFile(vm.id, `${IN}/${file}`, bytes);
      await sendProject(vm.id, project, limitMs);
      if (programs.length) await client.exec(vm.id, `mkdir -p ${IN}/commands`);
      for (const [i, program] of programs.entries()) await sendProgram(vm.id, program, `${IN}/commands/${i}`);
      await client.exec(vm.id, `NODE_VERSION=${sh(process.versions.node)} BASE_REF=${sh(project.ref)} BRANCH=${sh(project.ref.replace(/^refs\/(heads|remotes\/[^/]+)\//, ""))} bash ${IN}/provision.sh 2>&1`, { timeoutMs: 1800000 });
      const snap = await client.snapshotVm(vm.id, { slug: image, ...(imageTtlSeconds ? { ttlSeconds: imageTtlSeconds } : {}) });
      return snap.id;
    },
    images: async () => (await client.listSnapshots()).map((s) => ({ id: s.id, name: s.slug, ours: s.slug.startsWith(owned) })),
    async dropImage(snap) {
      if (!snap.slug.startsWith(owned)) return void log("error", `snapshot ${snap.id} is not this box's: not deleted`);
      await client.deleteSnapshot(snap.id);
    },

    async make({ name, image, limitMs, tag, login, made }) {
      const rules = edgeRules(login);
      const vm = await client.createVm({ slug: name, snapshotId: image, ttlSeconds: TTL_SECONDS, maxRunSeconds: limitMs / 1000, metadata: { owner: "manta", box, run: tag }, firewall: INTERNET, tls: { rules } });
      made(vm.id);
      await checkRules(client, vm.id, login);
      return { id: vm.id, kind: KIND };
    },
    async start(id, { url, code, workerId, login }, { timeoutMs }) {
      await checkLoginAdded(id, login);
      await client.exec(id, ENROL, { stdin: JSON.stringify({ url, code, kind: KIND, vmId: id, workerId }), timeoutMs });
    },
    async rest(id, { forMs, ageMs, expiring, unsure }) {
      const seconds = Math.ceil(forMs / 1000);
      await client.updateVm(id, { autoDeleteSeconds: seconds, ttlSeconds: Math.ceil(ageMs / 1000) + seconds + 6 * HOUR });
      expiring();
      // Freestyle starts a paused machine again on traffic of any connection it holds open: the worker and its connections end first.
      // No secret file stays in the saved memory (the folder itself does, for the engine that is left running).
      const forgetSecrets = `if [ -d ${SECRET_FILES} ]; then find ${SECRET_FILES} -mindepth 1 -delete; fi`;
      if ((await client.getVm(id))?.state === "running") await client.exec(id, `systemctl stop manta-worker && ${forgetSecrets} && ss -K -tn state established >/dev/null`).catch((e) => unsure(safe("stopping its worker", e)));
      try {
        await client.pauseVm(id);
      } catch (e) {
        // its own time cap may have paused it first; a fetch cut off while it was booted afresh leaves it stopped, which is at rest too
        if (!["paused", "stopped"].includes((await client.getVm(id))?.state)) throw e;
      }
    },
    async wake(id, { limitMs, ageMs, tag, login, ready }) {
      await client.updateVm(id, { autoDeleteSeconds: -1, maxRunSeconds: limitMs / 1000, ttlSeconds: Math.ceil(ageMs / 1000) + TTL_SECONDS, metadata: { run: tag } });
      await rotate(client, id, login);
      ready();
      await client.startVm(id);
      await client.exec(id, repairNames(login), { timeoutMs: 40000 });
      await checkLoginAdded(id, login);
      await client.exec(id, "systemctl start manta-worker");
    },
    canFetch: () => true,
    async fetchWork(id, { files, input, limitMs, forMs, ageMs, signal, receive, during = () => {} }) {
      /** `work`, given up (not ended) when the try is. */
      const step = (name, work) => {
        during(name);
        signal.throwIfAborted();
        let stop;
        const stopped = new Promise((_, reject) => signal.addEventListener("abort", (stop = () => reject(signal.reason)), { once: true }));
        return Promise.race([work(), stopped]).finally(() => signal.removeEventListener("abort", stop));
      };
      during("setting its limits");
      signal.throwIfAborted();
      // its expiry stays the keep time: whatever happens to this server, it goes then
      await client.updateVm(id, { autoDeleteSeconds: Math.ceil(forMs / 1000), maxRunSeconds: Math.ceil(limitMs / 1000), ttlSeconds: Math.ceil((ageMs + forMs) / 1000) + 6 * HOUR });
      signal.throwIfAborted();
      during("taking its login away");
      // no model call while anything of the task can still run; `wake` puts the task's login back
      await rotate(client, id, NO_LOGIN);
      during("starting it");
      // (never given up half way: a start that lands after the pause would leave it running)
      await client.startVm(id);
      try {
        during("booting it afresh");
        await bootAfresh(id, signal);
        // what came up with the boot: the user's own timed commands, and containers set to start again. With a container service,
        // nothing is saved unless it says that no container is left running.
        const list = "ids=$(docker ps -q) || exit 1";
        const containers = `if command -v dockerd >/dev/null; then ${list}; [ -z "$ids" ] || docker kill $ids >/dev/null; ${list}; [ -z "$ids" ] || exit 1; fi`;
        const quiet = `systemctl stop manta-worker; pkill -KILL -u manta-worker; ${containers}`;
        await step("stopping what runs on it", () => client.exec(id, `${quiet}; rm -rf ${RESCUE_DIR} && install -d -o manta-worker -g manta-worker ${RESCUE_DIR}`, { timeoutMs: 60000 }));
        for (const [name, bytes] of Object.entries(files)) await step("sending the saving script", () => client.writeFile(id, `${RESCUE_DIR}/${name}`, bytes));
        const stdin = JSON.stringify({ ...input, saver: `${RESCUE_DIR}/saveWork.mjs`, repo: `${WORKER_HOME}/project`, copy: `${WORKER_HOME}/remote.git`, out: `${RESCUE_DIR}/kept.bundle` });
        const said = await step("running the saving script", () => client.exec(id, `timeout -k 5 540 runuser -u manta-worker -- env HOME=${WORKER_HOME} PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 /usr/local/bin/node ${RESCUE_DIR}/rescueSave.mjs`, { stdin, timeoutMs: 550000 }));
        during("reading what the saving script said");
        const report = JSON.parse(said.split("\n").at(-1));
        const stream = report.sha ? await step("fetching the saved files", () => client.readFile(id, `${RESCUE_DIR}/kept.bundle`)) : null;
        const stop = () => stream?.destroy(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
        try {
          during("storing them on the box");
          return await receive(report, stream);
        } finally {
          signal.removeEventListener("abort", stop);
          stream?.destroy();
        }
      } finally {
        // the machine keeps its memory: nothing of this may go on when it is woken (`[e]`: not this command itself)
        await client.exec(id, `pkill -KILL -u manta-worker; rm -rf ${RESCUE_DIR}`, { timeoutMs: 15000 }).catch((e) => log("warn", `machine ${id}: the fetch's files are not removed (${e.status ?? e.name})`));
      }
    },
    // counted from the start of this run, and honoured on a running machine
    extend: async (id, { limitMs }) => void (await client.updateVm(id, { maxRunSeconds: limitMs / 1000 })),
    async login(id, login) {
      if (await rotate(client, id, login, { sameAddress: true })) return void moved.delete(id);
      if (!moved.has(id)) log("warn", `machine ${id}: its new login goes to another address, so its rule keeps the one it has`);
      moved.add(id);
    },
    async remove(ref) {
      const vm = await client.getVm(ref);
      if (!vm) return;
      if (!ownsVm(vm, scope)) return void log("error", `machine ${ref} is not this box's: not deleted`);
      await client.deleteVm(vm.id);
    },
    async get(ref) {
      const vm = await client.getVm(ref);
      return vm && viewOf(vm);
    },
    list: async () => (await client.listVms()).vms.filter((vm) => ownsVm(vm, scope)).map(viewOf),
  };
}

/** Why the account said no, from a client's error. What it answers when the month's allowance is spent isn't documented: null. */
function refusal(error) {
  if (error?.status === 401) return "refused";
  return error?.status === 429 && error.code === "LIMIT_EXCEEDED" ? "full" : null;
}

/** One read call with `key` → "ok", "refused" or "unknown". */
export async function checkKey(key, { client = createFreestyleClient({ key: () => key }) } = {}) {
  try {
    await client.check();
    return "ok";
  } catch (e) {
    return refusal(e) === "refused" ? "refused" : "unknown";
  }
}

/** The provider of the plugin's `config.machines`. `client`: the fake, in tests, or one that asks for another key. */
export function freestyleFromConfig(m, { client, log }) {
  return createFreestyleProvider({ client: client ?? createFreestyleClient({ keyFile: () => m.keyFile }), box: m.box, prefix: m.prefix, imageTtlSeconds: m.snapshotTtlSeconds, log });
}
