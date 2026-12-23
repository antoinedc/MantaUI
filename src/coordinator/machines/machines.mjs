// Task machines: acquired from the project's snapshot, paused after their result, deleted, and swept.
// Every machine carries its own expiry (ttl, max run, auto delete), so nothing stays when this server is down. A machine that
// may hold work saved nowhere else (`workLeftOn`) is kept paused 7 days, whatever happens to its task.
import { ulid as newUlid } from "../../shared/workerProtocol/ids.mjs";
import { workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { checkRules, edgeRules, HOSTS, rotate } from "./edge.mjs";
import { book, worstCase } from "./spend.mjs";

const HOUR = 3600;
const TTL_SECONDS = 30 * HOUR;
const KEEP_SECONDS = { saved: 24 * HOUR, unsaved: 7 * 24 * HOUR };
const RUN_MARGIN_SECONDS = 900;
const UNKNOWN_RUN_GRACE_MS = 300000; // between acquire and the run's submission
const FREE_FOR_OTHERS = 10; // the account is shared
export const SWEEP_MS = 600000;
const PROBE_MS = 30000; // how often Freestyle is asked about a machine whose link is silent
const NAMED_FILES = 3;
export const INTERNET = Object.freeze({ rules: [{ action: "allow", source: {}, destination: { public: true } }] });
const WORKER_HOME = "/home/manta-worker"; // made by scripts/worker/snapshot/provision.sh
const PROFILE = `${WORKER_HOME}/.manta-worker/default`;
/** The enrol code arrives on standard input, never in an argument; the worker starts once it is there. */
const enrolCommand = (hosts) => [
  ...modelEnv(hosts),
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
/** A provider's variables for the engine, as a drop-in of the worker's service. Never a credential. */
function modelEnv(hosts) {
  const vars = hosts.flatMap((h) => Object.entries(h.env ?? {}));
  if (!vars.length) return [];
  const dir = "/etc/systemd/system/manta-worker.service.d";
  return [`mkdir -p ${dir}`, `printf '%s\\n' '[Service]' ${vars.map(([k, v]) => `'Environment=${k}=${v}'`).join(" ")} > ${dir}/model.conf`, "systemctl daemon-reload"];
}

/** Ours = our slug AND this box's id. A delete that isn't sure does nothing. */
export const ownsVm = (vm, { prefix, box }) => (vm.slug.startsWith(`${prefix}task-`) || vm.slug.startsWith(`${prefix}build-`)) && vm.metadata.owner === "manta" && vm.metadata.box === box;

export async function destroyOwned(client, ref, scope, log) {
  const vm = await client.getVm(ref);
  if (!vm) return;
  if (!ownsVm(vm, scope)) return void log("error", `machine ${ref} is not this box's: not deleted`);
  await client.deleteVm(vm.id);
}

/** `runKey` is `<jobId>:<attempt>`; a task machine is made for one job. */
const jobOf = (runKey) => {
  const at = runKey.lastIndexOf(":");
  if (at < 1) throw new Error(`run ${runKey} names no job`);
  return runKey.slice(0, at);
};

/** Why a machine is kept, in words, from the result's `git`. */
function whyKept(git) {
  if (!git) return "what is left on its machine could not be checked";
  const why = [];
  if (git.commits > 0 && !git.delivered) why.push("its commits could not be sent back");
  const left = git.uncommitted;
  if (!left) why.push("its uncommitted files could not be checked");
  else if (left.count > 0) {
    const named = left.paths.slice(0, NAMED_FILES);
    const more = left.count - named.length;
    why.push(`${left.count} files are in no commit (${named.join(", ")}${more > 0 ? ` and ${more} more` : ""})`);
  }
  return why.join(" and ") || "its work may not be saved anywhere else";
}

/** Refuse what could take today's bill over the limit, were every open machine to run to its cap. */
export function assertAffordable(state, run, dailyUsd) {
  if (worstCase(state.data.days, [...state.openRuns(), run], run.since) > dailyUsd) throw new Error(`refused: the daily limit of $${dailyUsd} for machines would be passed`);
}

export function createMachines({
  client, core, state, box, settings, enrol, lookup, snapshots,
  prefix = "manta-", hosts = HOSTS, runningLimit = 400, acquireMs = 20000, probeMs = PROBE_MS, now = Date.now, ulid = newUlid, log = () => {},
}) {
  if (!box || box.length > 63) throw new Error("machines need this box's id (1 to 63 characters)");
  const scope = { prefix, box };
  const records = state.data.machines;
  const busy = new Map(); // runKey an operation of this process is working on → resolves when it is done; the sweep leaves those alone
  const logins = new Map(); // runKey → the login waiting its turn: { next, done }
  const hellos = new Map(); // workerId → resolve
  const probes = new Map(); // workerId → the next question to Freestyle about a silent machine (null while one is out)
  let timer = null;

  async function exclusive(runKey, fn) {
    if (busy.has(runKey)) throw new Error(`run ${runKey}: its machine is being worked on`);
    let done;
    busy.set(runKey, new Promise((resolve) => (done = resolve)));
    try {
      return await fn();
    } finally {
      busy.delete(runKey);
      done();
    }
  }
  const need = (runKey) => {
    if (!records[runKey]) throw new Error(`run ${runKey} has no machine`);
    return records[runKey];
  };
  function stopBilling(rec) {
    if (rec.billing) book(state.data.days, rec.billing, now());
    rec.billing = null;
  }

  async function discard(rec) {
    rec.state = "doomed";
    state.save();
    core.worker(rec.workerId, "revoke"); // nothing on a machine being deleted may speak again
    await destroyOwned(client, rec.vmId ?? rec.slug, scope, log);
    forget(rec);
  }
  function forget(rec) {
    if (records[rec.runKey] !== rec) return; // already forgotten by a slower delete
    stopBilling(rec);
    delete records[rec.runKey];
    state.save();
    core.worker(rec.workerId, "gone");
  }

  /** `promise`, or an error once `ms` have passed. */
  async function timebox(promise, ms, message) {
    let timeout;
    try {
      return await Promise.race([promise, new Promise((_, reject) => (timeout = setTimeout(() => reject(new Error(message)), Math.max(0, ms))))]);
    } finally {
      clearTimeout(timeout);
    }
  }
  const tooLate = () => `no machine within ${acquireMs / 1000} s`;

  /** `work(signal, hello)` before `until`, or an error; `hello` resolves when the worker says hello. */
  async function withinDeadline(workerId, until, work) {
    const abort = new AbortController();
    const hello = new Promise((resolve) => hellos.set(workerId, resolve));
    try {
      return await timebox(work(abort.signal, hello), until - Date.now(), tooLate());
    } finally {
      abort.abort();
      hellos.delete(workerId);
    }
  }

  function assertRoom(account, size, maxRunSeconds) {
    const { maxMachines, dailyUsd } = settings();
    if (Object.values(records).filter((r) => r.state !== "paused").length >= maxMachines) throw new Error(`refused: the limit of ${maxMachines} task machines is reached`);
    if (account.busy + 1 > runningLimit - FREE_FOR_OTHERS) throw new Error(`refused: the Freestyle account has ${account.busy} machines running, ${FREE_FOR_OTHERS} of ${runningLimit} are left free`);
    const run = { cpu: size.cpu, memoryGiB: size.memoryGiB, storageGiB: size.storageGiB, since: now(), maxRunSeconds };
    assertAffordable(state, run, dailyUsd);
    return run;
  }

  async function acquire({ runKey, projectId, login, limitMs }) {
    return exclusive(runKey, async () => {
      const jobId = jobOf(runKey);
      if (!(limitMs > 0)) throw new Error("acquire needs the task's time limit");
      if (records[runKey]?.state === "creating" || records[runKey]?.state === "doomed") await discard(records[runKey]); // left by a crash
      if (records[runKey]) throw new Error(`run ${runKey} already has a machine`);
      const snapshot = snapshots.ready(projectId);
      if (!snapshot) throw new Error(`no snapshot of project ${projectId} is ready`);
      const rules = edgeRules(login, {}, hosts);
      const until = Date.now() + acquireMs;
      const account = await timebox(client.listVms(), acquireMs, tooLate());
      // no await from here to the record: two acquires can't both take the last place
      const maxRunSeconds = Math.ceil(limitMs / 1000) + RUN_MARGIN_SECONDS;
      const billing = assertRoom(account, snapshot, maxRunSeconds);
      const workerId = ulid();
      const size = { memoryGiB: snapshot.memoryGiB, storageGiB: snapshot.storageGiB };
      const rec = { runKey, workerId, vmId: null, slug: `${prefix}task-${workerId.slice(-12).toLowerCase()}`, projectId, state: "creating", createdAt: now(), limitMs, size, billing };
      records[runKey] = rec;
      state.save();
      try {
        await withinDeadline(workerId, until, async (signal, hello) => {
          const creating = client.createVm({ slug: rec.slug, snapshotId: snapshot.id, ttlSeconds: TTL_SECONDS, maxRunSeconds, metadata: { owner: "manta", box, run: runKey }, firewall: INTERNET, tls: { rules } });
          // a machine that arrives after we gave up is deleted the moment it does
          creating.then((vm) => signal.aborted && records[runKey]?.vmId !== vm.id && destroyOwned(client, vm.id, scope, log)).catch(() => {});
          const vm = await creating;
          signal.throwIfAborted();
          rec.vmId = vm.id;
          state.save();
          await checkRules(client, vm.id, hosts);
          signal.throwIfAborted();
          core.addWorker({ id: workerId, kind: "freestyle-task", jobId, lostAfterMs: limitMs + 1800000 });
          const { url, code } = await enrol({ workerId, vmId: vm.id });
          signal.throwIfAborted();
          await client.exec(vm.id, enrolCommand(hosts), { stdin: JSON.stringify({ url, code, kind: "freestyle-task", vmId: vm.id, workerId }), timeoutMs: acquireMs });
          await hello;
        });
      } catch (e) {
        // the caller falls back to the box: it doesn't wait for a delete that hangs
        await timebox(discard(rec), 5000, "the delete takes too long").catch((x) => log("error", `run ${runKey}: its machine is not deleted yet (${x.message}); the sweep tries again`));
        throw e;
      }
      rec.state = "running";
      state.save();
      snapshots.started(projectId, snapshot.id).catch((e) => log("warn", `old snapshot of ${projectId} not deleted: ${e.message}`));
      return { workerId, vmId: rec.vmId };
    });
  }

  /**
   * `keep`: the machine holds work saved nowhere else. The expiry goes on the machine first: whatever happens to this server after
   * that, Freestyle deletes it. From then on its disk and saved memory are what is billed.
   */
  async function pauseRecord(rec, keep, git, until) {
    const seconds = until ? Math.max(60, Math.ceil((until - now()) / 1000)) : keep ? KEEP_SECONDS.unsaved : KEEP_SECONDS.saved;
    const age = Math.ceil((now() - rec.createdAt) / 1000);
    await client.updateVm(rec.vmId, { autoDeleteSeconds: seconds, ttlSeconds: age + seconds + 6 * HOUR });
    core.worker(rec.workerId, "pause");
    // Freestyle starts a paused machine again on traffic of any connection it holds open: the worker and its connections end first
    if ((await client.getVm(rec.vmId))?.state === "running") await client.exec(rec.vmId, "systemctl stop manta-worker && ss -K -tn state established >/dev/null").catch((e) => log("warn", `run ${rec.runKey}: its machine may not stay paused: ${e.message}`));
    try {
      await client.pauseVm(rec.vmId);
    } catch (e) {
      if ((await client.getVm(rec.vmId))?.state !== "paused") throw e; // its own time cap may have paused it first
    }
    core.worker(rec.workerId, "paused");
    stopBilling(rec);
    const billing = { cpu: 0, memoryGiB: 0, storageGiB: rec.size.storageGiB + rec.size.memoryGiB, since: now(), maxRunSeconds: seconds, daily: true };
    Object.assign(rec, { state: "paused", keep, why: keep ? (until ? rec.why : whyKept(git)) : null, deleteAt: until ?? now() + seconds * 1000, billing });
    state.save();
    return kept(rec);
  }
  const kept = (rec) => ({
    deleteAt: rec.deleteAt,
    note: rec.keep ? `Not everything this task made is saved: ${rec.why}. Its machine is kept paused until ${new Date(rec.deleteAt).toISOString().slice(0, 10)}, then deleted.` : null,
  });

  /** After a result: `{ keep: workLeftOn(result.git), git: result.git }`. Without `git` the machine is kept. */
  async function pause(runKey, { git = null, keep = workLeftOn(git) } = {}) {
    return exclusive(runKey, async () => {
      const rec = need(runKey);
      return rec.state === "paused" ? kept(rec) : pauseRecord(rec, keep, git);
    });
  }

  /** A follow-up round goes back to its paused machine, under the new run's key if it has one. */
  async function resume(previousKey, { runKey = previousKey, login, limitMs }) {
    return exclusive(previousKey, () => (runKey === previousKey ? wake() : exclusive(runKey, wake)));
    async function wake() {
      const rec = need(previousKey);
      if (rec.state !== "paused") throw new Error(`run ${previousKey}: its machine is not paused`);
      if (!(limitMs > 0)) throw new Error("resume needs the task's time limit");
      if (jobOf(runKey) !== jobOf(previousKey)) throw new Error(`run ${runKey}: that machine was made for ${jobOf(previousKey)}`);
      const account = await client.listVms();
      const vm = account.vms.find((v) => v.id === rec.vmId);
      if (!vm) throw new Error(`run ${previousKey}: its machine is gone`);
      const maxRunSeconds = Math.ceil(limitMs / 1000) + RUN_MARGIN_SECONDS;
      const billing = assertRoom(account, vm, maxRunSeconds);
      const { deleteAt } = rec;
      stopBilling(rec); // the storage of its time paused
      delete records[previousKey];
      // (`keep` stays until the next result says what is on the disk)
      Object.assign(rec, { runKey, state: "running", billing, limitMs });
      records[runKey] = rec;
      state.save();
      try {
        await withinDeadline(rec.workerId, Date.now() + acquireMs, async (signal, hello) => {
          const age = Math.ceil((now() - rec.createdAt) / 1000);
          await client.updateVm(rec.vmId, { autoDeleteSeconds: -1, maxRunSeconds, ttlSeconds: age + TTL_SECONDS, metadata: { run: runKey } });
          await rotate(client, rec.vmId, login, hosts);
          signal.throwIfAborted();
          core.worker(rec.workerId, "wake");
          await client.startVm(rec.vmId);
          await client.exec(rec.vmId, "systemctl start manta-worker");
          await hello;
        });
      } catch (e) {
        await pauseRecord(rec, rec.keep, null, rec.keep ? deleteAt : undefined).catch((x) => log("error", `run ${runKey}: its machine is not paused again: ${x.message}`));
        throw e;
      }
      return { workerId: rec.workerId, vmId: rec.vmId };
    }
  }

  /**
   * The task's model login was refreshed: its rule is replaced. → false when no machine is running that task. It waits for whatever is
   * being done with the machine; of several that wait, the newest is applied and answers them all.
   */
  function login(runKey, next) {
    const waiting = logins.get(runKey);
    if (waiting) {
      waiting.next = next;
      return waiting.done;
    }
    const mine = { next };
    logins.set(runKey, mine);
    mine.done = (async () => {
      do await busy.get(runKey);
      while (busy.has(runKey)); // another operation may have started meanwhile
      logins.delete(runKey);
      return exclusive(runKey, async () => {
        const rec = records[runKey];
        if (rec?.state !== "running") return false;
        await rotate(client, rec.vmId, mine.next, hosts);
        return true;
      });
    })();
    return mine.done;
  }

  /**
   * The branch was merged or dropped. A machine that still holds work is kept all the same: its note is returned. `whateverIsOnIt`: its
   * run was given up, so it is deleted; a delete that fails is the sweep's.
   */
  async function remove(runKey, { whateverIsOnIt = false } = {}) {
    return exclusive(runKey, async () => {
      const rec = records[runKey];
      if (!rec) return;
      if (whateverIsOnIt) return discard(rec);
      if (rec.state === "paused" && rec.keep && now() < rec.deleteAt) return kept(rec);
      if (rec.state === "running") {
        const run = await lookup(runKey);
        const git = run && !run.live ? run.git : null;
        if (run && !run.live && workLeftOn(git)) return pauseRecord(rec, true, git);
        if (!run && rec.keep) return pauseRecord(rec, true, null, now() + KEEP_SECONDS.unsaved * 1000);
      }
      await discard(rec);
    });
  }

  async function isGone(runKey) {
    const rec = records[runKey];
    return !rec || !(await client.getVm(rec.vmId ?? rec.slug));
  }

  async function sweepRecord(rec, listed) {
    if (rec.state === "creating" || rec.state === "doomed") return discard(rec);
    const vm = listed.get(rec.vmId) ?? (await client.getVm(rec.vmId));
    if (!vm) return forget(rec);
    const run = await lookup(rec.runKey);
    if (run?.live) return;
    if (rec.state === "paused") {
      if (now() >= rec.deleteAt) return discard(rec);
      // Freestyle may start a paused machine again, and nobody is billed for that here: it is paused again, its terms unchanged
      return vm.state === "running" ? pauseRecord(rec, rec.keep, null, rec.deleteAt) : undefined;
    }
    if (run) return pauseRecord(rec, workLeftOn(run.git), run.git);
    if (now() - rec.billing.since < UNKNOWN_RUN_GRACE_MS) return;
    // no result to read, but an earlier round left work on the disk
    return rec.keep ? pauseRecord(rec, true, null, now() + KEEP_SECONDS.unsaved * 1000) : discard(rec);
  }

  /** No live run and not kept → deleted; a run whose machine is gone is told. */
  async function sweep() {
    const listed = new Map((await client.listVms()).vms.map((v) => [v.id, v]));
    const failed = [];
    for (const runKey of Object.keys(records)) {
      if (busy.has(runKey) || !records[runKey]) continue;
      await exclusive(runKey, () => sweepRecord(records[runKey], listed)).catch((e) => failed.push(e));
    }
    // machines nobody recorded (the server died between create and record)
    const known = new Set([...Object.values(records), ...Object.values(state.data.builds)].flatMap((r) => [r.vmId, r.slug]));
    for (const vm of listed.values()) {
      if (!ownsVm(vm, scope) || known.has(vm.id) || known.has(vm.slug)) continue;
      await destroyOwned(client, vm.id, scope, log).catch((e) => failed.push(e));
    }
    await snapshots.sweep().catch((e) => failed.push(e));
    if (failed.length) throw new AggregateError(failed, `sweep: ${failed.map((e) => e.message).join("; ")}`);
  }

  const recordOf = (workerId) => Object.values(records).find((r) => r.workerId === workerId);
  function stopAsking(workerId) {
    clearTimeout(probes.get(workerId));
    probes.delete(workerId);
  }
  /** A silent link: ask Freestyle now, then every 30 s while it stays silent. A machine that isn't there is gone. */
  async function ask(workerId) {
    probes.set(workerId, null);
    const rec = recordOf(workerId);
    if (!rec) return stopAsking(workerId);
    try {
      if (rec.vmId && !busy.has(rec.runKey)) {
        await exclusive(rec.runKey, async () => {
          if (!(await client.getVm(rec.vmId))) forget(rec);
        });
      }
    } catch (e) {
      log("warn", `run ${rec.runKey}: Freestyle can't say whether its machine is there: ${e.message}`);
    }
    if (!probes.has(workerId)) return; // heard again meanwhile
    if (!recordOf(workerId)) return stopAsking(workerId);
    probes.set(workerId, setTimeout(() => ask(workerId), probeMs).unref());
  }

  const sweepAndLog = () => sweep().catch((e) => log("error", e.message));

  return {
    acquire,
    pause,
    resume,
    login,
    remove,
    isGone,
    sweep,
    /** Wire the coordinator core's `host.onWorker` here. */
    onWorker(name, workerId) {
      if (name === "online") hellos.get(workerId)?.();
      if (name === "unreachable") {
        if (!probes.has(workerId)) ask(workerId).catch((e) => log("error", e.message));
      } else if (name !== "idle") stopAsking(workerId);
    },
    /** Now, then every 10 minutes. */
    start() {
      if (timer) return;
      timer = setInterval(sweepAndLog, SWEEP_MS);
      timer.unref();
      return sweepAndLog();
    },
    stop() {
      clearInterval(timer);
      timer = null;
      for (const workerId of [...probes.keys()]) stopAsking(workerId);
    },
  };
}
