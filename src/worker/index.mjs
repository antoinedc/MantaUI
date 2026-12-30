// `manta worker run | status`: the worker daemon (protocol: src/shared/workerProtocol/README.md).
//
// Start order: enrol → journal → engine → `core.recover({ engine })` → connect. The rules of what happens and in which order are the
// worker core's; this file does the I/O around it. The engine and the runner are unit B's and are injected:
//   createEngine({ binary, env, cwd, logFile }) → { info: { version, records }, start() → info, attach(info) → bool, alive(), events(fn), … }
//     `info` is what `attach` needs to find a surviving engine again; it is kept in the profile.
//   createRunner({ core, engine, git, dir, now, fetchAttachment, sendLog, startEngine })
//     → { perform(action), onEvent(event), flush(convId), conversationOf(sessionId), publishDelivery(convId) }
//   The runner owns a dead engine: it notices and decides, and calls `startEngine()` where it would call `engine.start()`.
//   `conversationOf` announces a subagent's session (`core.child`) if it isn't yet, and answers its conversation id, or null.
//
// Two facts about where a worker runs, each with its own consequences; a worker of kind `local` has both:
//   attached   its engine already runs and is somebody else's (`createAttached`): never started or stopped, no pack written into its home.
//   colocated  it is on the same server as Manta: the task's code is the folder already there (folderGit.mjs), no loopback listener (the
//              port is Manta's and the add-ons talk to it), and once refused it exits, for Manta to start again.
//
// A worker of kind `byo` shares its server's loopback interface with other tasks: its listener asks for a token, kept across
// restarts because the engine outlives the daemon, and takes the socket systemd holds for it when there is one.
//
// Profile folder `~/.manta-worker/<profile>/` (0700): enroll.json (dropped by the provider), credential.json (0600, the only place
// the credential is), loopback-token (0600, `byo` only), attachments/, journal-<workerId>/, engine.json, engine.log, state.json (what `status` prints).
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { describeBuild } from "../cli/manta.mjs";
import { createJournal, createUlid, createWorkerCore, FRAME_TYPES, HTTP, jobKey, nodeFs, PROTOCOL } from "../shared/workerProtocol/index.mjs";
import { isArchitectRun, KNOWS } from "../shared/workerProtocol/knows.mjs";
import { createAttachments } from "./attachments.mjs";
import { createToolFiles } from "./files.mjs";
import { createGit, runPath } from "./git.mjs";
import { createApi, createLink } from "./link.mjs";
import { createLoopback } from "./loopback.mjs";
import { createFolderGit } from "./folderGit.mjs";
import { createHealthReader } from "./health.mjs";
import { installPack } from "./pack.mjs";
import { createSecretFiles } from "./secrets.mjs";
import { installSkills } from "./skills.mjs";

const LOOPBACK_PORT = 8787; // the add-ons' default; fixed, because an engine that outlives the daemon keeps its address
const ENROL_POLL_MS = 200;
const TASKS_POLL_MS = 2000;
/** Statuses of the enrol call that say the code is no good. Anything else is tried again. */
const CODE_REFUSED = [400, 401, 403, 404, 409, 410];
const KINDS = ["freestyle-home", "freestyle-task", "byo", "local"];

export function profileDir(env = process.env) {
  const name = env.MANTA_WORKER_PROFILE || "default";
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("MANTA_WORKER_PROFILE may hold only letters, digits, - and _");
  return join(env.MANTA_WORKER_HOME || join(homedir(), ".manta-worker"), name);
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    // never the parser's message: it quotes the file, and the file may be the credential's
    throw new Error(`${path} can't be read (${e.code ?? "not JSON"})`);
  }
}

/**
 * The task's shell finds the user's own commands before the system's, as on the box. The daemon's own programs (git, tar) must not:
 * a personal script named `git` would take their place. So the folders leave `env.PATH`, which every call of the daemon's reads.
 * → the PATH the task's shell gets.
 */
export function ownPath(env, home) {
  const task = env.PATH ?? "";
  const personal = [".local/bin", "bin"].map((folder) => join(home, folder));
  env.PATH = task.split(":").filter((dir) => !personal.includes(dir)).join(":");
  return task;
}

/**
 * A personal folder stays in front only when the box's own PATH has it (`first`); else it goes to the very end, so a system program of
 * the same name wins and a command that is only there is still found. A box that didn't say: as it is.
 */
export function orderPath(path, home, first) {
  if (!first) return path;
  const last = [".local/bin", "bin"].filter((folder) => !first.includes(folder)).map((folder) => join(home, folder));
  const parts = path.split(":");
  return [...parts.filter((dir) => !last.includes(dir)), ...parts.filter((dir) => last.includes(dir))].join(":");
}

/** The loopback listener's token: made once, then the same for as long as the profile folder lives. */
async function loopbackToken(path) {
  try {
    const kept = await readFile(path, "utf8");
    if (/^[0-9a-f]{64}$/.test(kept)) return kept;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const token = randomBytes(32).toString("hex");
  await writeFile(`${path}.tmp`, token, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  return token;
}

async function writeJson(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

/**
 * @returns {{ done: Promise<number>, stop(): Promise<number> }} `done`: the daemon's exit code.
 */
export function startWorker({ dir, createEngine, createAttached, createRunner, env = process.env, home = homedir(), now = Date.now, log = console.log, loopbackPort = LOOPBACK_PORT, pollMs = TASKS_POLL_MS, random, tickMs }) {
  const say = (level, msg) => log(`${new Date(now()).toISOString()} ${level} ${msg}`);
  const file = (name) => join(dir, name);
  const stopping = new AbortController();
  const timers = new Map();
  let exit;
  const done = new Promise((resolve) => (exit = resolve));
  let link = null;
  let loopback = null;
  let supervisor = null;
  let core = null;
  let journal = null;

  // ---- what `status` prints: states and since when, never a secret ----
  const state = { pid: process.pid, startedAt: now() };
  let writing = Promise.resolve();
  function note(part, value, extra = {}) {
    if (state[part]?.state === value && !Object.keys(extra).length) return;
    state[part] = { state: value, since: now(), ...extra };
    writing = writing.then(() => writeJson(file("state.json"), state)).catch((e) => say("warn", `state.json: ${e.code ?? e.message}`));
  }

  const pause = (ms) =>
    new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stopping.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      stopping.signal.addEventListener("abort", finish);
    });

  /** Wait for `enroll.json` and turn its single-use code into this worker's own credential. null when told to stop. */
  async function enrol() {
    note("link", "waiting-for-enrolment");
    let wait = 1000;
    while (!stopping.signal.aborted) {
      let ask;
      try {
        ask = await readJson(file("enroll.json"));
      } catch (e) {
        say("warn", e.message); // possibly still being written
      }
      if (!ask?.url || !ask.code) {
        await pause(ENROL_POLL_MS);
        continue;
      }
      let res;
      try {
        res = await fetch(`${ask.url.replace(/\/+$/, "")}${HTTP.enroll}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: ask.code }), redirect: "error", signal: stopping.signal });
      } catch (e) {
        say("warn", `enrolment: the server could not be reached (${e.cause?.code ?? e.name})`);
      }
      if (res?.ok) {
        const got = (await res.json().catch(() => null)) ?? {}; // the parser's message would quote the answer
        const kind = ask.kind ?? "freestyle-task";
        if (!/^[A-Za-z0-9_.-]+$/.test(got.workerId ?? "") || typeof got.credential !== "string" || !KINDS.includes(kind)) throw new Error("enrolment: the server's answer can't be used");
        const cred = { url: ask.url, kind, workerId: got.workerId, credential: got.credential, ...(ask.vmId ? { vmId: ask.vmId } : {}) };
        await writeJson(file("credential.json"), cred);
        await unlink(file("enroll.json"));
        say("info", `enrolled as ${cred.workerId}`);
        return cred;
      }
      if (res && CODE_REFUSED.includes(res.status)) {
        say("warn", `enrolment: the code was refused (HTTP ${res.status}), waiting for another`);
        const current = await readJson(file("enroll.json"));
        if (current?.code === ask.code) await unlink(file("enroll.json"));
        continue;
      }
      if (res) say("warn", `enrolment: HTTP ${res.status}, trying again`);
      await pause(wait);
      wait = Math.min(wait * 2, 30000);
    }
    return null;
  }

  async function stop(code = 0) {
    if (stopping.signal.aborted) return done;
    stopping.abort();
    clearInterval(supervisor);
    for (const t of timers.values()) clearTimeout(t);
    link?.stop();
    await loopback?.close();
    await core?.settled().catch(() => {});
    await journal?.close().catch((e) => say("warn", `journal: ${e?.message}`));
    note("link", "stopped");
    await writing;
    exit(code); // the engine keeps running; the next daemon takes it over
    return done;
  }

  async function run() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    let cred = (await readJson(file("credential.json"))) ?? (await enrol());
    if (!cred) return;
    const workerId = cred.workerId;
    let ids = saltedUlid(cred);
    function saltedUlid(of) {
      return createUlid({ now, salt: createHash("sha256").update(of.credential).digest() });
    }
    const ulid = () => ids();
    state.worker = { id: workerId, kind: cred.kind };
    const attached = cred.kind === "local"; // its engine already runs
    const colocated = cred.kind === "local"; // on the same server as Manta
    // (beside Manta there is one PATH, the box's own)
    const ownTaskPath = colocated ? env.PATH : ownPath(env, home);
    // (kept, so a restarted daemon has the order its run came with)
    const taskPath = colocated ? ownTaskPath : orderPath(ownTaskPath, home, (await readJson(file("path.json")))?.first);
    if (!colocated) env.MANTA_WORKER_TASK_PATH = taskPath;
    let engineEnv = null;

    journal = createJournal({ fs: nodeFs(), dir: file(`journal-${workerId}`) });
    await journal.load();

    let runner = null;
    let engine = null;
    let ready;
    const isReady = new Promise((resolve) => (ready = resolve));
    const checkpoints = (kind) => Object.entries(journal.state()).filter(([k]) => k.startsWith(`${kind}:`)).map(([k, v]) => [k.slice(kind.length + 1), v]);
    const api = createApi({ url: () => cred.url, credential: () => cred.credential });
    const repo = env.MANTA_WORKER_CLONE ?? join(home, "manta-work", "repo");
    const git = colocated ? createFolderGit() : createGit({ repo, api, tmp: file("tmp"), log: say });
    const { fetchAttachment, sendLog } = createAttachments({ api, dir: file("attachments") });

    const toolFiles = createToolFiles({ api, folder: repo });
    // (beside the server the files are the server's own)
    const secrets = colocated ? null : createSecretFiles({ api, home });
    /** The run that works in a conversation now (a subagent's: its root's), or null: the box refuses an ended round. */
    const runOf = (convId) => {
      const root = convId.split("/")[0];
      const key = checkpoints("params").findLast(([, p]) => p.convId === root)?.[0];
      return key ? { jobId: key.split(":").slice(0, -2).join(":"), attempt: Number(key.split(":").at(-2)) } : null;
    };

    const token = cred.kind === "byo" ? await loopbackToken(file("loopback-token")) : undefined;
    const toolServer = () => createLoopback({
      token,
      prepareFile: (convId, pathname, payload) => toolFiles.prepare(runOf(convId), pathname, payload),
      ...(secrets ? { secretFile: (convId, name) => secrets.bring(runOf(convId), { name }) } : {}),
      core: { toolCall: (call) => core.toolCall(call) },
      ready: isReady,
      ulid,
      log: say,
      // a subagent's session is a conversation of its own; one the core doesn't know yet, the runner announces
      async conversationOf(sessionId) {
        const own = checkpoints("conv").find(([, c]) => c.state.open?.sessionId === sessionId);
        // the runner throws for a session that is no conversation's: that is "none", which the add-on is told as such
        return own?.[0] ?? (await runner.conversationOf(sessionId).catch((e) => (say("warn", e.message), null)));
      },
      architect: () => isArchitectRun(checkpoints("params").at(-1)?.[1]),
      rootConversation: () => checkpoints("params").at(-1)?.[1].convId ?? null, // a machine has one task
      flush: (convId) => runner.flush(convId),
      deliver: (convId) => runner.publishDelivery(convId),
      fetchCopy(convId, branch) {
        const run = runOf(convId);
        if (!run) return Promise.reject(new Error("no task runs in this conversation"));
        return git.fetchCopy({ ...run, branch });
      },
    });
    let address = null;
    if (!colocated) {
      loopback = toolServer();
      // systemd's socket activation: the socket is file 3 of the process it names
      const held = Number(env.LISTEN_PID) === process.pid && env.LISTEN_FDS === "1";
      address = await loopback.listen(held ? { fd: 3 } : loopbackPort);
      if (stopping.signal.aborted) return loopback.close();
    }
    // (an engine that already runs has its own environment)
    if (attached) engine = createAttached({ env: { ...env, HOME: home }, log: (m) => say("warn", m) });
    else {
      engineEnv = { ...env, PATH: taskPath, HOME: home, ...(address ? { MANTA_SERVER_URL: address } : {}) };
      delete engineEnv.MANTA_BOX_TOKEN;
      for (const name of ["LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"]) delete engineEnv[name];
      if (token) engineEnv.MANTA_BOX_TOKEN = token;
      // the daemon's own settings: a task that starts a daemon (this repository's tests do) must not get this machine's clone
      for (const name of Object.keys(engineEnv)) if (name.startsWith("MANTA_WORKER_")) delete engineEnv[name];
      engine = createEngine({ binary: env.MANTA_OPENCODE_BIN || "opencode", env: engineEnv, cwd: home, logFile: file("engine.log") });
    }

    async function launchEngine() {
      note("engine", "starting");
      await writeJson(file("engine.json"), (await engine.start()) ?? {});
      note("engine", "up");
    }
    let subscription;
    function subscribe() {
      subscription?.stop?.(); // a stream that reconnects by itself must not be doubled
      subscription = engine.events((e) => runner.onEvent(e));
      subscription?.catch?.((e) => say("error", `engine events: ${e?.message}`));
    }
    /** For the runner, which owns a dead engine. */
    async function startEngine() {
      await launchEngine();
      subscribe();
    }
    note("engine", "starting");
    const saved = await readJson(file("engine.json"));
    const survived = !!saved && !!(await engine.attach(saved));
    if (survived) note("engine", "up");
    else await launchEngine();
    if (stopping.signal.aborted) return;

    /** Before the task opens: the engine and the setup commands get the order this run came with. */
    async function takeOrder(first) {
      const PATH = orderPath(ownTaskPath, home, first);
      await writeJson(file("path.json"), { first });
      env.MANTA_WORKER_TASK_PATH = PATH;
      if (engineEnv.PATH === PATH) return;
      engineEnv.PATH = PATH;
      await engine.stop();
      await startEngine();
    }

    async function perform(action) {
      if (!attached && !colocated && action.step === "prepare" && action.params?.pathFirst) {
        try {
          await takeOrder(action.params.pathFirst);
        } catch (e) {
          say("error", `prepare: ${e.message}`);
          return void (await core.job(jobKey(action), "outcome", { outcome: "failed", endCode: "prepare-failed", endReason: e.message }));
        }
      }
      // (never into the home of an engine that isn't this daemon's)
      if (!attached && action.step === "prepare" && (action.params?.pack?.length || action.params?.skills)) {
        try {
          // the box's skills: all there before the engine opens the task
          if (action.params.skills) {
            const from = now();
            await installSkills({
              commit: action.params.skills,
              home,
              signal: action.signal,
              async fetchBundle(have, { signal }) {
                const res = await api(`${runPath(HTTP.skills, action)}${have ? `?have=${have}` : ""}`, { signal });
                if (res.status === 204) return null;
                if (res.status === 409) throw new Error((await res.json()).error);
                if (!res.ok) throw new Error(`the skills could not be fetched (HTTP ${res.status})`);
                return res.body;
              },
            });
            say("info", `prepare: skills in place in ${now() - from} ms`);
          }
          await installPack({
            files: action.params.pack ?? [],
            home,
            signal: action.signal,
            async fetchFile(sha, { signal }) {
              const res = await api(`${runPath(HTTP.pack, action).replace(":sha256", sha)}`, { signal });
              if (!res.ok) throw new Error(`a file of the pack could not be fetched (HTTP ${res.status})`);
              return Buffer.from(await res.arrayBuffer());
            },
          });
        } catch (e) {
          if (action.signal.aborted) return;
          say("error", `prepare: ${e.message}`);
          return void (await core.job(jobKey(action), "outcome", { outcome: "failed", endCode: "prepare-failed", endReason: e.message }));
        }
      }
      return runner.perform(action);
    }

    core = createWorkerCore({
      journal,
      slots: 1,
      now,
      ulid,
      identity: {
        protocol: PROTOCOL,
        build: (await describeBuild()).version,
        workerId,
        kind: cred.kind,
        knows: KNOWS,
        credMode: cred.kind === "local" ? "local" : "edge",
        os: process.platform,
        arch: process.arch,
        ...(cred.vmId ? { vmId: cred.vmId } : {}),
        capacity: { ptys: 0 },
        opencode: { version: "2.0.30", records: "opencode-2.0", ...engine.info },
      },
      transmit: (frame) => link?.transmit(frame),
      perform: (action) => perform(action).catch((e) => say("error", `${action.step ?? action.op}: ${e?.stack ?? e}`)),
      // commands and terminals come with M3; a request never stays unanswered
      request(frame) {
        if (FRAME_TYPES[frame.type]?.rpc) core.reply(frame.id, frame.type, { error: "unsupported" });
        else say("warn", `${frame.type} ignored`);
      },
      fatal(e) {
        say("error", `the journal can't be written: ${e?.message}`);
        void stop(1);
      },
      setTimer(key, ms, fn) {
        clearTimeout(timers.get(key));
        timers.set(key, setTimeout(fn, ms));
      },
      clearTimer: (key) => clearTimeout(timers.get(key)),
      log: say,
    });
    runner = createRunner({ core, engine, git, dir, now, fetchAttachment, sendLog, startEngine, secrets, ...(colocated ? {} : { readMachine: createHealthReader({ shared: cred.kind === "byo", home, now }) }) });
    await core.recover({ engine: survived ? "alive" : "lost" });
    subscribe();
    ready();
    if (stopping.signal.aborted) return;

    function dial() {
      link = createLink({
        url: cred.url,
        credential: cred.credential,
        core,
        ulid,
        now,
        random,
        tickMs,
        log: say,
        onState: (s) => note("link", s),
        onRefused: (reason) => void rejoin(reason).catch((e) => (say("error", e.message), stop(1))),
      });
      link.start();
    }
    /** Refused: dial no more until there is a new enrolment. */
    async function rejoin(reason) {
      say("warn", `the server refused this worker (${reason})`);
      link = null;
      if (reason !== "version") await unlink(file("credential.json")).catch((e) => e.code === "ENOENT" || Promise.reject(e));
      // Manta, on this server, starts it again when it wants one
      if (colocated) return void stop(1);
      const next = await enrol();
      if (!next) return;
      // another worker's journal is its own: start over, as that worker (the service manager restarts the daemon)
      if (next.workerId !== workerId) return void stop(1);
      cred = next;
      ids = saltedUlid(cred);
      dial();
    }
    dial();

    let tasks = "";
    supervisor = setInterval(() => {
      const held = Object.entries(core.jobs()).map(([key, j]) => ({ key, state: j.status }));
      if (JSON.stringify(held) === tasks) return;
      tasks = JSON.stringify(held);
      note("tasks", `${held.length}`, { list: held });
    }, pollMs);
  }

  run().catch((e) => {
    say("error", e?.stack ?? String(e));
    void stop(1);
  });
  return { done, stop: () => stop(0) };
}

const age = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} s` : ms < 5400000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 3600000)} h`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** The lines `manta worker status` prints. */
export async function statusLines(dir, now = Date.now()) {
  const s = await readJson(join(dir, "state.json"));
  if (!s) return ["daemon: never started"];
  const part = (name, p) => (p ? [`${name}: ${p.state} (${age(now - p.since)})`] : []);
  return [
    alive(s.pid) && s.link?.state !== "stopped" ? `daemon: running (${age(now - s.startedAt)})` : "daemon: not running",
    ...(s.worker ? [`worker: ${s.worker.id} (${s.worker.kind})`] : []),
    ...part("link", s.link),
    ...part("engine", s.engine),
    ...(s.tasks?.list ?? []).map((t) => `task ${t.key}: ${t.state}`),
  ];
}

export async function main(argv) {
  if (argv[0] === "status") {
    console.log((await statusLines(profileDir())).join("\n"));
    return 0;
  }
  if (argv[0] !== "run") {
    console.error("usage: manta worker <run|status>");
    return 2;
  }
  const [{ createEngine }, { createAttachedEngine }, { createRunner }] = await Promise.all([import("./engine.mjs"), import("./attached.mjs"), import("./runner.mjs")]);
  const port = Number(process.env.MANTA_WORKER_LOOPBACK_PORT) || LOOPBACK_PORT;
  const worker = startWorker({ dir: profileDir(), createEngine, createAttached: createAttachedEngine, createRunner, loopbackPort: port });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void worker.stop());
  const code = await worker.done;
  setTimeout(() => process.exit(code), 2000).unref(); // whatever still holds the loop must not hold the service
  return code;
}
