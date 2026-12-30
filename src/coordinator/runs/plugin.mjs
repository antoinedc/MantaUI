// The coordinator process's plugin when the job engine runs tasks on machines (`config.plugin`): the machines' plugin, plus what the
// server's `remote` asks over the link (docs/proposals/v3-briefs/M1-F-split.md, seam 1). A key is `<jobId>:<attempt>`.
//
// Two facts about a run are kept on its row, so a restart of either side changes no answer: `fresh` (its machine was made for this
// attempt) and `abandoned` (the task runs on the box instead).
import { clearImmediate, setImmediate } from "node:timers";
import { canRun } from "../../shared/workerProtocol/knows.mjs";
import { BadInput } from "../../shared/workerProtocol/frames.mjs";
import { initialRun } from "../../shared/workerProtocol/runReducer.mjs";
import { createFreestyleClient } from "../machines/client.mjs";
import { freestyleFromConfig } from "../machines/freestyle.mjs";
import { isUp } from "../machines/machines.mjs";
import { createPlugin as createMachinesPlugin } from "../machines/plugin.mjs";
import { hourlyUsd, worstCase } from "../machines/spend.mjs";
import { openState } from "../machines/state.mjs";
import { createRemoteHost } from "../sessions/remoteHost.mjs";

/** `machines.mjs` refuses a second operation on a machine; its sweep or a probe may be at it for a moment. */
const BUSY = /its machine is being worked on/;
const BUSY_WAIT_MS = 60_000;
const BUSY_PAUSE_MS = 100;
const LIVE_LINK = ["online", "idle"];
/** A disk with nothing on it that is nowhere else (`workLeftOn`). */
const CLEAN = Object.freeze({ commits: 0, delivered: true, uncommitted: { count: 0, paths: [] } });
/** How long an abandoned run on a kept machine has to end before the machine is paused under it. */
const STOP_WAIT_MS = 15_000;

/** A task's usual time limit and margin: how long the next machine is counted for in `capacity`. */
const NEXT_RUN_SECONDS = 4 * 3600 + 900;

const jobOf = (key) => key.slice(0, key.lastIndexOf(":"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function whenFree(work) {
  for (const end = Date.now() + BUSY_WAIT_MS; ; await sleep(BUSY_PAUSE_MS)) {
    try {
      return await work();
    } catch (e) {
      if (!BUSY.test(e.message) || Date.now() > end) throw e;
    }
  }
}

/** `client`, telling `contact` after each call whether the provider answered it. A failure that says neither tells nothing. */
function watched(client, contact) {
  return Object.fromEntries(
    Object.entries(client).map(([name, call]) => [
      name,
      async (...args) => {
        try {
          const answer = await call(...args);
          contact(true);
          return answer;
        } catch (e) {
          if (e?.unanswered) contact(false);
          else if (e?.status) contact(true);
          throw e;
        }
      },
    ]),
  );
}

export function createPlugin({ core, store, gateway, events, config, client, clientFor, provider: given, skills, machine, now = Date.now, log = (level, msg) => process.stderr.write(`${level} ${msg}\n`) }) {
  const m = config.machines;
  /** `key` → the key to call with; without it `m.keyFile` is read at each call. */
  const clientOf = client ? () => client : (clientFor ?? ((key) => createFreestyleClient({ keyFile: () => m.keyFile, key })));
  // with Manta's own copy of the key, the calls go with the one in use, not with whatever the file says now
  // a server of the user's own comes with its provider (`ownPlugin.mjs`); everything else is a Freestyle account's
  const provider = given ?? freestyleFromConfig(m, { client: watched(clientOf(m.usedKeyFile ? () => base.account.key() : undefined), (answered) => base.contact(answered)), log });
  const listWith = (key) => freestyleFromConfig(m, { client: watched(clientOf(() => key), (answered) => base.contact(answered)), log }).list();
  /**
   * What is on the job's machine after this run, as a result's `git`. A run that never started added nothing: it is what the last round
   * that ran left. (The machines' own sweep must read it the same way, so they get this store.)
   */
  function gitAfter(key, row = store.getResult(key)) {
    if (row?.endCode !== "cancelled-before-start") return row?.git ?? null;
    for (let n = Number(key.slice(key.lastIndexOf(":") + 1)) - 1; n > 0; n--) {
      const earlier = store.getResult(`${jobOf(key)}:${n}`);
      if (earlier && earlier.endCode !== "cancelled-before-start") return earlier.git;
    }
    return CLEAN;
  }
  const machineStore = {
    ...store,
    getResult(key) {
      const row = store.getResult(key);
      return row && { ...row, git: gitAfter(key, row) };
    },
  };
  const onRefused = (why) => void events.emit("account", { why });
  const base = createMachinesPlugin({ core, store: machineStore, gateway, config, provider, listWith, onRefused, skills, machine, now, log });
  const { machines, account } = base;
  /** The machines' own file, as of now: it is written before anything it describes happens. */
  const state = () => openState(m.stateFile);
  const records = () => state().data.machines;

  /** One thing at a time per job: a login, a result and a round never meet on its machine. */
  const tails = new Map();
  function inTurn(job, work) {
    const run = (tails.get(job) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => {}).then(() => void (tails.get(job) === tail && tails.delete(job)));
    tails.set(job, tail);
    return run;
  }

  const mark = (key, fields) =>
    store.tx(() => {
      const row = store.getRun(key);
      if (row) store.putRun({ ...row, ...fields });
    });

  const isAbandoned = (key) => Boolean(key && store.runBrief(key)?.abandoned);
  /**
   * A follow-up's submission moved the task's conversation to its run. One given up before it ever started (no worker took it: it wrote
   * nothing) gives it back to the last run that started or wasn't given up. One that had started keeps it, hidden: its machine may
   * still be writing into it.
   */
  function giveBack(row) {
    if (row.startedAt || row.run.status === "terminal") return;
    const conv = store.getConv(row.convId);
    if (conv?.runKey !== row.key) return;
    for (let n = row.run.attempt - 1; n > 0; n--) {
      const earlier = store.getRun(`${row.run.jobId}:${n}`);
      if (earlier?.convId === row.convId && (earlier.startedAt || !earlier.abandoned)) return store.putConv({ ...conv, runKey: earlier.key });
    }
  }

  /** Kept on the run's row; a key nobody has submitted gets a finished row, so it can never be started. */
  function forsake(key) {
    store.tx(() => {
      const row = store.getRun(key);
      if (row) {
        giveBack(row);
        return store.putRun({ ...row, abandoned: true });
      }
      const at = key.lastIndexOf(":");
      if (at < 1) return;
      const run = { ...initialRun({ jobId: key.slice(0, at), attempt: Number(key.slice(at + 1)) }), status: "terminal" };
      store.putRun({ key, run, params: {}, convId: null, workerId: null, startedAt: null, abandoned: true });
    });
  }

  // the engine's answers, over a store that has no conversation of an abandoned run
  const sessions = createRemoteHost({
    store: {
      ...store,
      convs: () => store.convs().filter((c) => !isAbandoned(c.runKey)),
      getConv: (id) => {
        const row = store.getConv(id);
        return isAbandoned(row?.runKey) ? null : row;
      },
    },
    core,
    events,
    log,
  });
  sessions.close(); // the process's own instance watches the live ones

  /** A woken machine goes back to being the job's kept one: nothing earlier rounds left on it is given up. */
  async function putBack(key) {
    for (const end = Date.now() + STOP_WAIT_MS; store.getRun(key).run.status !== "terminal" && Date.now() < end; ) await sleep(BUSY_PAUSE_MS);
    const rec = records()[key];
    if (rec?.state !== "running") return rec ? whenFree(() => machines.pause(key)) : undefined; // paused already: unchanged
    const git = gitAfter(key);
    return whenFree(() => machines.pause(key, { git }));
  }

  /** The machine made for this very run is deleted, whatever is on it. */
  async function erase(key) {
    if (!records()[key]) return;
    if (!store.getRun(key).fresh) return void (await putBack(key));
    // also one kept for work that is in no commit: this task is done again, on the box
    await whenFree(() => machines.remove(key, { whateverIsOnIt: true }));
  }

  /** The job's machines are deleted; one holding work that is nowhere else stays. → its note (`machines.remove`) */
  async function drop(job) {
    let kept;
    for (const { runKey } of Object.values(records()).filter((r) => jobOf(r.runKey) === job)) kept = (await whenFree(() => machines.remove(runKey))) ?? kept;
    return kept;
  }

  /** The branch was merged or dropped, whichever attempt `key` names. A live run is stopped first: its result then does the rest. */
  async function remove(key) {
    const job = jobOf(key);
    const live = store.liveRuns().filter((r) => r.run.jobId === job);
    if (!live.length) return inTurn(job, () => drop(job));
    for (const run of live) {
      mark(run.key, { removeAsked: true });
      core.command(run.key, "stop");
    }
  }

  /** Done once the decision is stored. A machine that can't be deleted now is the sweep's: it never holds up the task's move to the box. */
  async function abandon(key) {
    forsake(key);
    core.command(key, "stop");
    inTurn(jobOf(key), () => erase(key)).catch((e) => log("error", `run ${key}: its abandoned machine is not dealt with yet; the sweep tries again: ${e.message}`));
    return { ok: true };
  }

  // what a restart cut off (after `core.restore()`, which runs as soon as this plugin is returned)
  const unfinished = setImmediate(() => {
    for (const { runKey } of Object.values(records())) {
      if (isAbandoned(runKey)) abandon(runKey).catch((e) => log("error", `run ${runKey}: not abandoned again: ${e.message}`));
    }
  });

  /** The kept machine of the job is woken; without one a new one is made. */
  async function giveMachine(key, { params }, login) {
    const limitMs = params.limits.ceilingMs;
    // (a revoked worker never speaks again: its machine is not woken, and is left to the sweep)
    const mine = Object.values(records()).filter((r) => jobOf(r.runKey) === jobOf(key) && (r.state === "running" || r.state === "paused") && core.linkState(r.workerId) !== "revoked");
    let kept = mine.find((r) => r.runKey === key) ?? mine[0];
    // this run's machine is up and its worker connected: the same submission again
    if (kept?.runKey === key && kept.state === "running" && LIVE_LINK.includes(core.linkState(kept.workerId))) return;
    if (kept && (await machines.isGone(kept.runKey))) {
      await machines.sweep().catch((e) => log("warn", `run ${key}: the record of its gone machine stays for now: ${e.message}`));
      kept = undefined;
    }
    if (kept) {
      if (kept.runKey !== key) mark(key, { fresh: false });
      // (before the machine is woken: its worker is offered the run as soon as it says hello)
      mark(key, { keptThere: Boolean(kept.holds && kept.holds === params.workdir?.kept?.sha) });
      // still marked running: its last result was slow to pause it, or a restart cut a wake off half way
      if (kept.state === "running") {
        const how = kept.runKey === key ? { keep: Boolean(kept.keep), git: null } : { git: gitAfter(kept.runKey) };
        await whenFree(() => machines.pause(kept.runKey, how));
      }
      await whenFree(() => machines.resume(kept.runKey, { runKey: key, login, limitMs }));
      return;
    }
    mark(key, { fresh: true, keptThere: false });
    await whenFree(() => machines.acquire({ runKey: key, projectId: params.projectId, login, limitMs }));
  }

  return {
    ...base,
    records,
    /** A machine of this set was made for the job and is still recorded. */
    holds: (job) => Object.values(records()).some((r) => jobOf(r.runKey) === job),
    /** `ownPlugin.mjs` answers for the servers too. */
    holder: (job) => (Object.values(records()).some((r) => jobOf(r.runKey) === job) ? "freestyle" : null),
    image: (projectId) => state().data.snapshots[projectId]?.current?.id,
    /** Project copies being made (or whose builder is not yet gone). */
    copies: () => Object.keys(state().data.builds).length,
    stop() {
      clearImmediate(unfinished);
      base.stop();
    },

    /** The result of an abandoned run goes nowhere, and its machine is `abandon`'s. */
    result: (row) =>
      inTurn(jobOf(row.key), async () => {
        if (isAbandoned(row.key)) return {};
        const out = await base.result({ ...row, git: gitAfter(row.key, row) });
        // a delete that fails must not hold the result back; the machine's own expiry is left to take it
        if (store.getRun(row.key)?.removeAsked) await drop(jobOf(row.key)).catch((e) => log("error", `run ${row.key}: its machine is not deleted: ${e.message}`));
        return out;
      }),
    remove,
    /** The run's machine may run as long as the task now may. No machine running for it: its next start has the new limit. */
    limits: (key, { ceilingMs }) => inTurn(jobOf(key), () => whenFree(() => base.machines.extend(key, ceilingMs))),
    /** Waits for what is being done with the job's machine; several in a row are applied in the order they came. */
    login: (next) => inTurn(jobOf(next.key), () => whenFree(() => base.login(next))),

    async prepare({ projectId, repoDir }) {
      await account.settle();
      return base.prepare(projectId, { repoDir });
    },
    abandon,
    abandoned: isAbandoned,
    engine: sessions.engine,

    /**
     * `spentUsd` counts as `assertAffordable` will, with one more machine of the project's size (no project, or none of its own yet: the
     * cheapest one): else launches it refuses are prepared again and again.
     */
    async capacity(projectId) {
      await account.settle();
      const blocked = account.blocked();
      const { data, openRuns } = state();
      const [cheapest] = Object.values(data.snapshots).flatMap((s) => s.current ?? []).sort((a, b) => hourlyUsd(a) - hourlyUsd(b));
      const size = data.snapshots[projectId]?.current ?? cheapest;
      const { cpu, memoryGiB, storageGiB } = size ?? {};
      const next = size ? [{ cpu, memoryGiB, storageGiB, since: now(), maxRunSeconds: NEXT_RUN_SECONDS }] : [];
      const until = account.pausedUntil();
      // a fetch of what an ended task left gives way to a task: neither its place nor its time to come is counted against one
      // (it is counted as resting again, which is what it goes back to)
      const fetches = new Map(Object.values(data.machines).filter((r) => r.fetching).map((r) => [r.billing, r]));
      const rested = ({ size: s, deleteAt }) => ({ cpu: 0, memoryGiB: 0, storageGiB: s.storageGiB + s.memoryGiB, since: now(), maxRunSeconds: Math.max(0, deleteAt - now()) / 1000, daily: true });
      const open = openRuns().map((b) => (fetches.has(b) ? rested(fetches.get(b)) : b));
      return { machines: Object.values(data.machines).filter((r) => isUp(r) && !r.fetching).length, spentUsd: worstCase(data.days, [...open, ...next], now()), ...(blocked ? { blocked, ...(until ? { until } : {}) } : {}) };
    },

    /** Before anything of a submission is stored. → why it is refused, or null. */
    admit({ jobId, attempt, params }) {
      const run = store.getRun(`${jobId}:${attempt}`);
      if (run?.abandoned) return { code: "abandoned", error: "that run was abandoned: its task runs on the box" };
      if (run || !params?.projectId) return null; // known already, or the core refuses it
      const { data } = state();
      const kept = attempt > 1 && Object.values(data.machines).some((r) => jobOf(r.runKey) === jobId && (r.state === "running" || r.state === "paused"));
      // a kept machine is still woken on a paused account (it exists already), not without a key or in the middle of a change of it
      const blocked = account.blocked();
      if (blocked && (!kept || blocked === "no-key" || blocked === "switching")) return { code: "blocked", error: `the account takes no task now (${blocked})` };
      return kept || data.snapshots[params.projectId]?.current ? null : { code: "no-snapshot", error: "no snapshot of the project is ready" };
    },

    /** The run is stored. A run already given to its worker, or finished, is not started again. → `{ fresh }` */
    submitted: (key, login) =>
      inTurn(jobOf(key), async () => {
        const row = store.getRun(key);
        if (!row.abandoned && row.run.status === "queued") {
          await giveMachine(key, row, login);
          // its worker has said hello: one that can't run this is never offered it, so the launch is turned down here
          const { workerId } = records()[key];
          if (!canRun(row.params, store.getWorker(workerId)?.knows, store.getRun(key).fresh === false)) throw new BadInput("unavailable", "its machine's version of Manta can't run this task");
        }
        return { fresh: store.getRun(key).fresh !== false };
      }),
  };
}
