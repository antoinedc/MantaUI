// The worker beside this server, as the server sees it (docs/proposals/v3-briefs/M3-N-local-worker.md): its setting, its service, and
// the one task at a time that is handed to it at the opening prompt. Off (`workers.json` without `local.enabled: true`, nothing left
// from before): no process, port, file or service.
//
// Taking back is always: stop the service, give its tasks to today's path, mark the worker gone. In that order, and repeatable.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { freshCaptured, render, WORKER_UNIT_NAME } from "../../scripts/install/render-worker-unit.mjs";
import { statePath, stateHome } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

const run = promisify(execFile);
const ASSIGN_MS = 5000;
const ASK_MS = 10_000;
const OFFLINE_MS = 2 * 60_000;
const CEILING_MS = 2 * 3600_000;
const STALL_MS = 15 * 60_000;
const UP = ["online", "idle"];
/**
 * The local worker's run of a task has a key of its own: a machine asked for the same task before it took `<jobId>:1` (or a later
 * round's number), and a run given up stays closed for good. No machine round reaches this number.
 */
const LOCAL_ATTEMPT = 1_000_000;

/** The user service of the worker. Linux with systemd only: elsewhere tasks stay on today's path. */
export function systemdService({ releaseRoot, unitDir = join(homedir(), ".config", "systemd", "user"), exec = run } = {}) {
  const systemctl = (...args) => exec("systemctl", ["--user", ...args]);
  const unit = join(unitDir, WORKER_UNIT_NAME);
  return {
    supported: () => process.platform === "linux" && existsSync("/run/systemd/system"),
    async install() {
      const text = render({ captured: freshCaptured({ path: process.env.PATH }), platform: "linux", mantaHome: releaseRoot, nodeBin: process.execPath });
      await mkdir(unitDir, { recursive: true });
      await writeFile(unit, text, { mode: 0o600 });
      await chmod(unit, 0o600);
      await systemctl("daemon-reload");
      await systemctl("enable", WORKER_UNIT_NAME);
    },
    start: () => systemctl("start", WORKER_UNIT_NAME),
    restart: () => systemctl("restart", WORKER_UNIT_NAME),
    stop: () => (existsSync(unit) ? systemctl("disable", "--now", WORKER_UNIT_NAME) : null),
  };
}

function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the coordinator did not answer in time")), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * deps: settings() → workers.json's `local`, link() → the link client, engine() → the job engine (`releaseLocal`), records(),
 * projectOf(directory) → slug, syncControls(job) (the session takes the task's model and agent, as a prompt sent from here would set
 * them), url (this server's loopback address), version.
 */
export function createLocalWorker({ settings, link, engine, records, projectOf, syncControls, url, version, releaseRoot, service = systemdService({ releaseRoot }), stateFile = statePath("local-worker.json"), profile = join(stateHome(), ".manta-worker", "default"), assignMs = ASSIGN_MS, now = Date.now, log = console.log }) {
  const on = () => settings()?.enabled === true;
  const saved = () => readJsonSync(stateFile, null); // { workerId, build }
  const assigned = new Map(); // key → told that a worker has it
  let downSince = null;
  let turn = Promise.resolve();
  /** Switching on and taking back never meet. */
  const serial = (work) => {
    const next = turn.then(work, work);
    turn = next.catch(() => {});
    return next;
  };
  let warned = false;
  function usable() {
    if (!on()) return false;
    if (service.supported()) return true;
    if (!warned) log("[workers] the local worker needs systemd; tasks stay on the server's own path");
    warned = true;
    return false;
  }

  const readJson = async (file) => JSON.parse(await readFile(file, "utf8").catch((e) => (e.code === "ENOENT" ? "null" : Promise.reject(e))));

  /** Registered and its service running. A new worker starts with an empty journal. */
  const up = () =>
    serial(async () => {
      const coordinator = link();
      if (!coordinator) throw new Error("the coordinator did not start");
      const state = saved();
      if (state) {
        if (state.build === version) return service.start();
        await service.install();
        await service.restart();
        return writeJsonAtomic(stateFile, JSON.stringify({ ...state, build: version }));
      }
      const cred = await readJson(join(profile, "credential.json"));
      if (cred && cred.kind !== "local") throw new Error("this server already runs a worker for another Manta; it is left as it is");
      await service.stop();
      await mkdir(profile, { recursive: true, mode: 0o700 });
      for (const name of await readdir(profile)) await rm(join(profile, name), { recursive: true, force: true });
      const { workerId, code } = await within(coordinator.addLocalWorker(), ASK_MS);
      // first, so a start that is cut off here is taken back
      await writeJsonAtomic(stateFile, JSON.stringify({ workerId, build: version }));
      await writeFile(join(profile, "enroll.json"), JSON.stringify({ url, code, kind: "local" }), { mode: 0o600 });
      await service.install();
      await service.restart();
    });

  const takeBack = (why) =>
    serial(async () => {
      const state = saved();
      if (!state) return;
      log(`[workers] the local worker is switched off (${why}); its tasks go on without it`);
      await service.stop();
      await engine().releaseLocal();
      await within(link().localWorkerGone(state.workerId), ASK_MS);
      await rm(stateFile, { force: true });
      downSince = null;
    });

  async function claim(job) {
    if (!usable()) return null;
    const s = settings();
    const agent = job.agent?.replace(/^agent-/, "");
    // the first round of a handed-off task with a worktree of its own; everything else is today's
    if (!job.launch || job.launch.continuation || job.launch.restore || job.origin !== "delegate" || !job.worktree || job.isolation !== "worktree") return null;
    if (job.tracker || job.routine || job.architect || !s.agents?.includes(agent)) return null;
    try {
      const project = await projectOf(job.parentDirectory);
      if (!project || !s.projects?.includes(project)) return null;
      const running = ((await records()) ?? []).filter((j) => j.status === "running" && j.place?.local);
      if (running.length >= (s.atOnce ?? 1)) return null;
      await up();
    } catch (e) {
      log(`[workers] ${job.id} is not given to the local worker: ${e?.message ?? e}`);
      return null;
    }
    return { on: "machine", local: true, key: `${job.id}:${LOCAL_ATTEMPT}`, session: job.childSessionID };
  }

  /** → does the worker have it? Not: the caller sends the prompt itself. */
  async function hand(job) {
    const { key } = job.place;
    const model = job.launch.model;
    try {
      const slug = await projectOf(job.parentDirectory);
      await syncControls(job);
      let tell;
      const taken = new Promise((resolve) => (tell = resolve));
      assigned.set(key, tell);
      const res = await within(
        link().submit({
          jobId: job.id,
          attempt: LOCAL_ATTEMPT,
          params: {
            kind: "job",
            // (not the machine's `job-<id>`: a late machine submission shares nothing with this run)
            convId: `local-${job.id}`,
            projectId: slug,
            workdir: { source: "local", localPath: job.executionDirectory, branch: job.branch, baseSha: job.baseSha },
            session: {
              id: job.childSessionID,
              agent: job.agent,
              model: model ? `${model.providerID}/${model.modelID}${model.variant ? `#${model.variant}` : ""}` : "session",
              ruleset: [],
              prompt: { messageId: job.launch.messageId, text: job.launch.text },
              ...(job.title ? { title: job.title } : {}),
            },
            limits: { ceilingMs: job.ceilingMs ?? CEILING_MS, stallMs: STALL_MS },
            credMode: "local",
          },
        }),
        ASK_MS,
      );
      if (!res.ok) throw new Error(`${res.code}: ${res.error}`);
      let timer;
      await Promise.race([taken, new Promise((resolve) => (timer = setTimeout(resolve, assignMs)))]).finally(() => clearTimeout(timer));
      return await settle(job);
    } catch (e) {
      log(`[workers] ${job.id} is taken back from the local worker: ${e?.message ?? e}`);
      await takeBack("a task could not be handed over");
      return false;
    } finally {
      assigned.delete(key);
    }
  }

  /**
   * → true: the worker has the run; false: the caller sends the prompt. A run no worker has yet is withdrawn and can't start any more,
   * also when the worker was switched off meanwhile: the next one would take it.
   */
  async function settle(job) {
    try {
      const { withdrawn } = await within(link().withdraw(job.place.key), ASK_MS);
      return !!saved() && !withdrawn;
    } catch (e) {
      await takeBack(`the coordinator does not answer: ${e?.message ?? e}`);
      return false;
    }
  }

  /** At boot and with every settle pass: switched on or off, and a worker gone quiet. */
  async function sweep() {
    const state = saved();
    if (!usable()) return void (state && (await takeBack("switched off")));
    if (!state) return void (await up());
    await up();
    const { state: link_ } = await within(link().localWorkerState(state.workerId), ASK_MS);
    if (UP.includes(link_)) return void (downSince = null);
    downSince ??= now();
    if (now() - downSince >= OFFLINE_MS) await takeBack("it has been offline for 2 minutes");
  }

  /** Stop or pause. A run no worker has yet is closed instead, also one still on its way. → { withdrawn } */
  const end = async (verb, job) => {
    const { withdrawn } = await within(link().withdraw(job.place.key), ASK_MS);
    if (!withdrawn) await within(link()[verb](job.place.key), ASK_MS);
    return { withdrawn };
  };

  return {
    /** Anything to do at all: switched on, or something left to take back. */
    wanted: () => on() || existsSync(stateFile),
    claim,
    hand,
    settle,
    sweep,
    ran(key, status) {
      if (status === "assigned" || status === "running") assigned.get(key)?.();
    },
    stop: (job) => end("stop", job),
    /** Throws unless the worker's run has the new limits. */
    async limits(job, limits) {
      const res = await within(link().limits(job.place.key, limits), ASK_MS);
      if (!res.ok) throw new Error(res.error);
    },
    pause: (job) => end("pause", job),
  };
}
