// Task machines: acquired from the project's image, paused after their result, deleted, and swept.
// Every machine carries its own expiry (`provider.mjs`), so nothing stays when this server is down. A machine that
// may hold work saved nowhere else (`workLeftOn`) is kept paused 7 days, whatever happens to its task.
import { ulid as newUlid } from "../../shared/workerProtocol/ids.mjs";
import { due, TRIES, TRY_MS } from "./rescue.mjs";
import { branchUnread, leftOut, uncommittedFiles, workLeftOn } from "../../shared/workerProtocol/runReducer.mjs";
import { book, worstCase } from "./spend.mjs";
import { addCost, addHours, ledgerOf, workEnd } from "./usage.mjs";

const HOUR = 3600;
const KEEP_SECONDS = { saved: 4 * HOUR, unsaved: 7 * 24 * HOUR }; // every paused machine's disk is billed; a later follow-up gets a new one
const RUN_MARGIN_SECONDS = 900;
const UNKNOWN_RUN_GRACE_MS = 300000; // between acquire and the run's submission
export const SWEEP_MS = 600000;
/** How long making or waking a machine may take. Most are ready in under 10 s; the slow ones on a loaded account pass 30 s (Dec 2026). */
export const ACQUIRE_MS = 90000;
const MAKE_TRIES = 8;
const PROBE_MS = 30000; // how often the provider is asked about a machine whose link is silent
const NAMED_FILES = 3;
/** The steps of making and of waking a machine, in order: each one's name once done, and what a time-out says while it runs. */
const MAKE_STEPS = [["account", "asking the account"], ["made", "making it"], ["checked", "checking it"], ["started", "starting its worker"], ["enrolled", "waiting for its worker"], ["engine", "waiting for its engine"]];
const WAKE_STEPS = [["prepared", "preparing it"], ["started", "starting it"], ["engine", "waiting for its worker"]];
const tenths = (ms) => (ms / 1000).toFixed(1);

/** The time one launch spends on its `steps`. */
function stopwatch(steps) {
  const from = Date.now();
  const ended = new Map(); // step → when
  return {
    done: (name) => void ended.set(name, Date.now()),
    /** What it is at: the first step not ended. */
    step: () => steps.find(([name]) => !ended.has(name))?.[1],
    /** `what` and the whole time, then each ended step's own. Durations only. */
    line(what) {
      let at = from;
      const took = [];
      for (const [name] of steps) {
        if (!ended.has(name)) continue;
        const end = Math.max(at, ended.get(name)); // a worker may enrol before its start command returns
        took.push(`${name} ${tenths(end - at)}`);
        at = end;
      }
      return `${what} ${tenths(Date.now() - from)} s${took.length ? ` (${took.join(", ")})` : ""}`;
    },
  };
}
/** Is this record's machine up: running, being made, or started again to fetch what its task left. */
export const isUp = (rec) => rec.state !== "paused" || Boolean(rec.fetching);
/** `runKey` is `<jobId>:<attempt>`; a task machine is made for one job. */
const jobOf = (runKey) => {
  const at = runKey.lastIndexOf(":");
  if (at < 1) throw new Error(`run ${runKey} names no job`);
  return runKey.slice(0, at);
};

/** An error in a word: never its text, which can hold what the machine printed. A command's `exit` is null when its time was up. */
const reason = (e) => (e.exit === null ? "cut off at its time limit" : e.exit !== undefined ? `exit status ${e.exit}` : (e.status ?? e.code ?? (e.unanswered ? "no answer" : e.name)));

/** Why a machine is kept, in words, from the result's `git`. */
function whyKept(git) {
  if (!git) return "what is left in its workspace could not be checked";
  const why = [];
  if (git.commits > 0 && !git.delivered) why.push("its commits could not be sent back");
  if (branchUnread(git)) why.push("its task branch could not be read");
  const { count, files, stranded } = uncommittedFiles(git);
  const left = leftOut(git);
  // (files the box holds a whole save of are no reason)
  const saved = git.kept && !left && !stranded.length;
  if (!git.uncommitted) why.push("its uncommitted files could not be checked");
  else if (count > 0 && !saved) {
    const named = files.slice(0, NAMED_FILES);
    const more = count - named.length;
    why.push(`${count} ${count === 1 ? "file is" : "files are"} in no commit (${named.join(", ")}${more > 0 ? ` and ${more} more` : ""})`);
  }
  if (stranded.length) why.push(`it has ${stranded.join(", ")}, not on the task's branch`);
  if (left) why.push(`these could not be saved: ${left.files.slice(0, NAMED_FILES).map((f) => f.path).join(", ")}`);
  return why.join(" and ") || "its work may not be saved anywhere else";
}

/** Refuse what could take today's bill over the limit, were every open machine to run to its cap. */
export function assertAffordable(state, run, dailyUsd, { at = run.since, open = state.openRuns() } = {}) {
  if (worstCase(state.data.days, [...open, run], at) > dailyUsd) throw new Error(`refused: the daily limit of $${dailyUsd} for machines would be passed`);
}

export function createMachines({
  provider, core, state, settings, enrol, lookup, images,
  acquireMs = ACQUIRE_MS, probeMs = PROBE_MS, now = Date.now, ulid = newUlid, log = () => {},
  // the account's part (`account.mjs`), and whether any run of a job is live
  refused = () => {}, stamp = () => null, settle = () => {}, jobLive = () => false,
  // a machine is at rest or gone: its place is free
  freed = () => {},
  // one try to fetch what an ended task left (`rescue.mjs`), or null: nothing is fetched; and why the account takes no start now
  fetchLeft = null,
  blocked = () => null,
}) {
  const records = state.data.machines;
  const busy = new Map(); // runKey an operation of this process is working on → resolves when it is done; the sweep leaves those alone
  const logins = new Map(); // runKey → the login waiting its turn: { next, done }
  const hellos = new Map(); // workerId → resolve
  const enrolments = new Map(); // workerId → notes when a new machine's worker enrolled
  const probes = new Map(); // workerId → the next question to the provider about a silent machine (null while one is out)
  let timer = null;
  let sweeping = 0;
  let fetching = null; // the one try under way: { runKey, abort }
  let placing = 0; // new work between asking for a place and holding it: no try starts meanwhile
  let passing = null;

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
  const ledger = () => ledgerOf(state.data, provider.usageId);
  /** The task's agent hours are booked, once: at its result, or else as its machine stops. */
  function endWork(rec) {
    if (rec.agentSince === undefined) return false;
    addHours(ledger(), rec.agentSince, workEnd(rec, now()), now());
    delete rec.agentSince;
    return true;
  }
  function stopBilling(rec) {
    endWork(rec);
    if (rec.billing) {
      book(state.data.days, rec.billing, now());
      addCost(ledger(), rec.billing, now());
    }
    rec.billing = null;
  }

  async function discard(rec) {
    endWork(rec);
    rec.state = "doomed";
    state.save();
    core.worker(rec.workerId, "revoke"); // nothing on a machine being deleted may speak again
    await provider.remove(rec.vmId ?? rec.slug);
    forget(rec);
  }
  /** After a failed start or wake. The caller falls back to the box: it doesn't wait for a delete that hangs. */
  async function discardWithin(rec) {
    await timebox(discard(rec), 5000, "the delete takes too long").catch((x) => log("error", `run ${rec.runKey}: its machine is not deleted yet (${x.message}); the sweep tries again`));
  }
  function forget(rec) {
    if (records[rec.runKey] !== rec) return; // already forgotten by a slower delete
    stopBilling(rec);
    delete records[rec.runKey];
    state.save();
    core.worker(rec.workerId, "gone");
    freed();
  }

  /** `promise`, or an error once `ms` have passed. A `message` that is a function is asked then. */
  async function timebox(promise, ms, message) {
    let timeout;
    try {
      return await Promise.race([promise, new Promise((_, reject) => (timeout = setTimeout(() => reject(new Error(typeof message === "function" ? message() : message)), Math.max(0, ms))))]);
    } finally {
      clearTimeout(timeout);
    }
  }
  const tooLate = (clock) => () => `no machine within ${acquireMs / 1000} s (${clock.step()})`;

  /** `work(signal, hello)` before `until`, or an error; `hello` resolves when the worker says hello. */
  async function withinDeadline(workerId, until, work, late) {
    const abort = new AbortController();
    const hello = new Promise((resolve) => hellos.set(workerId, resolve));
    try {
      return await timebox(work(abort.signal, hello), until - Date.now(), late);
    } finally {
      abort.abort();
      hellos.delete(workerId);
    }
  }

  /** Deletes the machine that has rested longest and holds nothing unsaved. → false: there is none. */
  async function freeOne() {
    const resting = Object.values(records).filter((r) => r.state === "paused" && !r.keep).sort((a, b) => a.billing.since - b.billing.since);
    for (const rec of resting) {
      if (jobLive(jobOf(rec.runKey)) || (await lookup(rec.runKey))?.live) continue;
      if (busy.has(rec.runKey) || records[rec.runKey] !== rec || rec.state !== "paused") continue;
      await exclusive(rec.runKey, () => discard(rec));
      return true;
    }
    return false;
  }
  /** `work`, and the account is told why it was refused, if it was. */
  const told = (work) => work.catch((e) => {
    refused(e);
    throw e;
  });
  /** Recorded under a key that isn't the one in use: that it isn't found says nothing, it may be another account's. */
  const elsewhere = (rec) => {
    const key = stamp();
    return Boolean(key && rec.account && rec.account !== key && !(rec.state === "paused" && now() >= rec.deleteAt));
  };

  function assertRoom(room, size, maxRunSeconds, { maxMachines } = settings()) {
    const { dailyUsd } = settings();
    if (Object.values(records).filter(isUp).length >= maxMachines) throw new Error(`refused: the limit of ${maxMachines} task machines is reached`);
    if (room.more < 1) throw new Error(`refused: ${room.why}`);
    const run = { cpu: size.cpu, memoryGiB: size.memoryGiB, storageGiB: size.storageGiB, since: now(), maxRunSeconds };
    assertAffordable(state, run, dailyUsd);
    return run;
  }
  const fits = (...asked) => {
    try {
      assertRoom(...asked);
      return true;
    } catch {
      return false;
    }
  };
  /** New work takes a fetch's place before it is refused: the try under way ends, uncounted, and a pause not yet through is asked again. */
  async function giveWay() {
    await interrupt(null, { full: true });
    for (const rec of Object.values(records)) {
      if (!rec.fetching || busy.has(rec.runKey)) continue;
      await exclusive(rec.runKey, () => pauseRecord(rec, rec.keep, null, rec.deleteAt)).catch((e) => log("warn", `run ${rec.runKey}: its machine is not paused (${e.status ?? e.name})`));
    }
  }
  /** `work(held)`, with no try starting until it calls `held()` (its place is recorded) or ends. */
  async function ahead(work) {
    let waiting = true;
    placing++;
    const held = () => {
      if (waiting) placing--;
      waiting = false;
    };
    try {
      return await work(held);
    } finally {
      held();
    }
  }

  /** A new machine that is faulty (`faultyMachine` on the error) is deleted and another one is made, within the one deadline. */
  async function acquire(asked) {
    const until = Date.now() + acquireMs;
    for (let tries = 1; ; tries++) {
      try {
        return await acquireOne(asked, until);
      } catch (e) {
        if (!e.faultyMachine || tries === MAKE_TRIES || until - Date.now() < acquireMs / 3) throw e;
        log("warn", `run ${asked.runKey}: its new machine was faulty, another one is made (${e.message})`);
      }
    }
  }
  async function acquireOne({ runKey, projectId, login, limitMs }, until) {
    return ahead((held) => told(exclusive(runKey, async () => {
      const jobId = jobOf(runKey);
      if (!(limitMs > 0)) throw new Error("acquire needs the task's time limit");
      if (records[runKey]?.state === "creating" || records[runKey]?.state === "doomed") await discard(records[runKey]); // left by a crash
      if (records[runKey]) throw new Error(`run ${runKey} already has a machine`);
      const image = images.ready(projectId);
      if (!image) throw new Error(`no snapshot of project ${projectId} is ready`);
      provider.checkLogin(login);
      const clock = stopwatch(MAKE_STEPS);
      const failed = (e) => {
        log("warn", `run ${runKey}: ${clock.line("no machine after")}`);
        throw e;
      };
      const asked = () => timebox(provider.room(), acquireMs, tooLate(clock)).catch(failed);
      const maxRunSeconds = Math.ceil(limitMs / 1000) + RUN_MARGIN_SECONDS;
      // (`maxNewMachines`: a limit on new machines only; a kept one is woken above it)
      const limits = () => {
        const { maxMachines, maxNewMachines = Infinity } = settings();
        return { maxMachines: Math.min(maxMachines, maxNewMachines) };
      };
      let room = await asked();
      if (!fits(room, image, maxRunSeconds, limits())) {
        await giveWay();
        room = await asked();
      }
      clock.done("account");
      // no await from here to the record: two acquires can't both take the last place
      let billing;
      try {
        billing = assertRoom(room, image, maxRunSeconds, limits());
      } catch (e) {
        failed(e);
      }
      const workerId = ulid();
      const size = { memoryGiB: image.memoryGiB, storageGiB: image.storageGiB };
      const rec = { runKey, workerId, vmId: null, slug: provider.machineName("task", workerId), projectId, state: "creating", createdAt: now(), limitMs, size, billing };
      if (stamp()) rec.account = stamp();
      records[runKey] = rec;
      state.save();
      held();
      enrolments.set(workerId, () => clock.done("enrolled"));
      try {
        await withinDeadline(workerId, until, async (signal, hello) => {
          const made = (id) => {
            // a machine that arrives after we gave up is deleted the moment it does
            if (signal.aborted && records[runKey]?.vmId !== id) provider.remove(id).catch(() => {});
            signal.throwIfAborted();
            clock.done("made");
            rec.vmId = id;
            state.save();
          };
          const make = () => provider.make({ name: rec.slug, image: image.id, size, limitMs: maxRunSeconds * 1000, tag: runKey, login, made });
          // a full account may only be full of resting machines: one with nothing unsaved goes, and this one is made once more
          const { id, kind } = await make().catch(async (e) => {
            if (rec.vmId || provider.refusal(e) !== "full") throw e;
            signal.throwIfAborted();
            if (fetching) await giveWay();
            else if (!(await freeOne())) throw e;
            signal.throwIfAborted();
            return make();
          });
          signal.throwIfAborted();
          clock.done("checked");
          core.addWorker({ id: workerId, kind, jobId, lostAfterMs: limitMs + 1800000 });
          const { url, code } = await enrol({ workerId, vmId: id });
          signal.throwIfAborted();
          await provider.start(id, { url, code, workerId, login }, { timeoutMs: acquireMs });
          clock.done("started");
          await hello;
          clock.done("engine");
        }, tooLate(clock));
      } catch (e) {
        log("warn", `run ${runKey}: ${clock.line("no machine after")}`);
        await discardWithin(rec);
        throw e;
      } finally {
        enrolments.delete(workerId);
      }
      log("info", `run ${runKey}: ${clock.line("machine ready in")}`);
      rec.state = "running";
      rec.agentSince = now(); // its worker is ready
      state.save();
      return { workerId, vmId: rec.vmId };
    })));
  }

  /**
   * `keep`: the machine holds work saved nowhere else. The expiry goes on the machine first: whatever happens to this server after
   * that, the provider deletes it. From then on its disk and saved memory are what is billed.
   */
  async function pauseRecord(rec, keep, git, until) {
    // since when the task's end has left this here (a re-pause doesn't move it)
    rec.endedAt ??= rec.state === "paused" ? rec.billing.since : now();
    // before the provider is asked: a slow pause is no work of the task's
    if (endWork(rec)) state.save();
    const seconds = until ? Math.max(60, Math.ceil((until - now()) / 1000)) : keep ? KEEP_SECONDS.unsaved : KEEP_SECONDS.saved;
    await provider.rest(rec.vmId, {
      forMs: seconds * 1000,
      ageMs: now() - rec.createdAt,
      expiring: () => core.worker(rec.workerId, "pause"),
      unsure: (e) => log("warn", `run ${rec.runKey}: its machine may not stay paused: ${e.message}`),
    });
    core.worker(rec.workerId, "paused");
    stopBilling(rec);
    const billing = { cpu: 0, memoryGiB: 0, storageGiB: rec.size.storageGiB + rec.size.memoryGiB, since: now(), maxRunSeconds: seconds, daily: true };
    Object.assign(rec, { state: "paused", keep, why: keep ? (until ? rec.why : whyKept(git)) : null, deleteAt: until ?? now() + seconds * 1000, billing });
    delete rec.fetching;
    state.save();
    freed();
    return kept(rec);
  }
  const kept = (rec) => ({
    deleteAt: rec.deleteAt,
    // is a try to fetch what it holds still to come?
    retry: Boolean(fetchLeft && rec.keep && !rec.rescue?.done && provider.canFetch()),
    note: rec.keep ? `Not everything this task made is saved: ${rec.why}. Its workspace is kept paused until ${new Date(rec.deleteAt).toISOString().slice(0, 10)}, then deleted.` : null,
  });

  /** After a result: `{ keep: workLeftOn(result.git), git: result.git }`. Without `git` the machine is kept. */
  async function pause(runKey, { git = null, keep = workLeftOn(git) } = {}) {
    await interrupt(runKey);
    return exclusive(runKey, async () => {
      const rec = need(runKey);
      // its delete failed: it is tried again, the machine never comes back
      if (rec.state === "doomed") return discard(rec).then(() => ({ note: null }));
      return rec.state === "paused" ? kept(rec) : pauseRecord(rec, keep, git);
    });
  }

  /** A follow-up round goes back to its paused machine, under the new run's key if it has one. */
  async function resume(previousKey, { runKey = previousKey, login, limitMs }) {
    // a follow-up goes first: over a fetch of its own machine here, over another's when that holds what it needs (`wake`)
    return ahead(async (held) => {
      await interrupt(previousKey);
      return told(exclusive(previousKey, () => (runKey === previousKey ? wake(held) : exclusive(runKey, () => wake(held)))));
    });
    async function wake(held) {
      const rec = need(previousKey);
      if (rec.state !== "paused") throw new Error(`run ${previousKey}: its machine is not paused`);
      if (!(limitMs > 0)) throw new Error("resume needs the task's time limit");
      if (jobOf(runKey) !== jobOf(previousKey)) throw new Error(`run ${runKey}: that machine was made for ${jobOf(previousKey)}`);
      // a fetch's pause that did not get through is finished first
      if (rec.fetching) await pauseRecord(rec, rec.keep, null, rec.deleteAt);
      let room = await provider.room({ id: rec.vmId });
      if (!room.machine) throw new Error(`run ${previousKey}: its machine is gone`);
      const maxRunSeconds = Math.ceil(limitMs / 1000) + RUN_MARGIN_SECONDS;
      if (!fits(room, room.machine, maxRunSeconds)) {
        await giveWay();
        room = await provider.room({ id: rec.vmId });
      }
      const billing = assertRoom(room, room.machine, maxRunSeconds);
      const { deleteAt } = rec;
      stopBilling(rec); // the storage of its time paused
      delete records[previousKey];
      // (`keep` stays until the next result says what is on the disk)
      Object.assign(rec, { runKey, state: "running", billing, limitMs });
      // a new round: what was fetched, or tried, is of the one before
      delete rec.rescue;
      delete rec.endedAt;
      delete rec.fetching;
      if (stamp()) rec.account = stamp();
      records[runKey] = rec;
      state.save();
      held();
      const clock = stopwatch(WAKE_STEPS);
      try {
        await withinDeadline(rec.workerId, Date.now() + acquireMs, async (signal, hello) => {
          const ready = () => {
            signal.throwIfAborted();
            core.worker(rec.workerId, "wake");
            clock.done("prepared");
          };
          await provider.wake(rec.vmId, { limitMs: maxRunSeconds * 1000, ageMs: now() - rec.createdAt, tag: runKey, login, ready });
          clock.done("started");
          await hello;
          clock.done("engine");
        }, tooLate(clock));
      } catch (e) {
        log("warn", `run ${runKey}: ${clock.line("no machine after")}`);
        // one that holds nothing unsaved is not tried again: the next round gets a new one
        if (rec.keep) await pauseRecord(rec, true, null, deleteAt).catch((x) => log("error", `run ${runKey}: its machine is not paused again: ${x.message}`));
        else await discardWithin(rec);
        throw e;
      }
      log("info", `run ${runKey}: ${clock.line("machine ready in")}`);
      rec.agentSince = now();
      state.save();
      return { workerId: rec.workerId, vmId: rec.vmId };
    }
  }

  /**
   * The running task may now take `limitMs`: its machine's own time cap and what that can cost follow. Refused like a new machine when
   * the daily limit would be passed. No machine running for it: nothing to do, its next start is given the limit.
   */
  async function extend(runKey, limitMs) {
    return told(exclusive(runKey, async () => {
      const rec = records[runKey];
      if (rec?.state !== "running") return;
      const billing = { ...rec.billing, maxRunSeconds: Math.ceil(limitMs / 1000) + RUN_MARGIN_SECONDS };
      assertAffordable(state, billing, settings().dailyUsd, { at: now(), open: state.openRuns().filter((r) => r !== rec.billing) });
      // recorded before the call, with no await since the check: two at once can't both take the last of the day
      const before = rec.billing;
      rec.billing = billing;
      state.save();
      try {
        await provider.extend(rec.vmId, { limitMs: billing.maxRunSeconds * 1000 });
      } catch (e) {
        // a clear no: the old limit still holds. Anything else may have gone through, so the higher cost stays counted.
        if (provider.refusal(e) && rec.billing === billing) {
          rec.billing = before;
          state.save();
        }
        throw e;
      }
      rec.limitMs = limitMs;
      state.save();
    }));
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
        await provider.login(rec.vmId, mine.next);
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
    await interrupt(runKey);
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

  /** Ends the try under way on that run's machine (`full`: whichever's) and waits until its machine is paused again. */
  async function interrupt(runKey, { full = false } = {}) {
    if (!fetching || (fetching.runKey !== runKey && !full)) return;
    const under = fetching.runKey;
    fetching.abort.abort();
    await busy.get(under);
  }

  /** What the server is still to be told of a fetch; `news` of the plugin. */
  function tell(rec, news) {
    state.data.news ??= {};
    state.data.news[rec.runKey] = { key: rec.runKey, deleteAt: rec.deleteAt, ...news };
    state.save();
  }
  function givenUp(rec, left) {
    rec.rescue.done = "failed";
    tell(rec, { outcome: "failed", ...(left ? { left } : {}) });
  }

  /** One try, if this record is due one and a machine may be started for it: else it waits, and no try is spent. */
  async function tryFetch(runKey) {
    const rec = records[runKey];
    // (a machine whose pause is not through yet may still be running: nothing else is started until the sweep has paused it)
    if (!rec || busy.has(runKey) || !due(rec, now()) || blocked() || Object.values(records).some((r) => r.fetching)) return;
    await exclusive(runKey, async () => {
      // from here a follow-up can give the try up, also before the machine is started
      const abort = new AbortController();
      fetching = { runKey, abort };
      try {
        await oneTry(rec, abort.signal);
      } finally {
        fetching = null;
      }
    });
  }

  async function oneTry(rec, given) {
    const { runKey } = rec;
    const run = await lookup(runKey);
    // (the server has the result first: what is found here is told after it)
    if (!run || run.live || run.delivered === false || jobLive(jobOf(runKey))) return;
    const room = await provider.room({ id: rec.vmId });
    if (!room.machine || given.aborted || placing) return;
    let billing;
    try {
      // (no await from here to the record)
      billing = assertRoom(room, room.machine, TRY_MS / 1000);
    } catch (e) {
      return void log("info", `run ${runKey}: what it left is fetched later: ${e.message}`);
    }
    const until = rec.deleteAt;
    rec.endedAt ??= rec.billing.since;
    // stored before the start, so that a restart never adds a try
    rec.rescue = { tries: (rec.rescue?.tries ?? 0) + 1, at: now() };
    stopBilling(rec);
    Object.assign(rec, { billing, fetching: true });
    state.save();
    let got = null;
    let full = false;
    let step = "preparing it";
    let since = now();
    const during = (name) => ([step, since] = [name, now()]);
    try {
      got = await fetchLeft(rec, { during, signal: AbortSignal.any([given, AbortSignal.timeout(TRY_MS)]), limitMs: TRY_MS, forMs: until - now(), ageMs: now() - rec.createdAt, stillMine: () => records[runKey] === rec && !given.aborted });
    } catch (e) {
      full = Boolean(provider.refusal(e));
      refused(e);
      // (never an error's text: it can hold what the machine printed)
      if (!given.aborted) rec.rescue.why = `${step} failed after ${Math.round((now() - since) / 1000)} s (${reason(e)})`;
    }
    let keep = true;
    // given up for a follow-up, or the account had no room after all: that was no try
    if (!got?.done && (given.aborted || full)) {
      if (--rec.rescue.tries === 0) delete rec.rescue;
    } else if (got?.done) {
      rec.rescue.done = "saved";
      keep = got.commitsElsewhere;
      log("info", `run ${runKey}: what it left is ${got.sha ? "saved" : "nothing"}`);
    } else {
      if (got) rec.rescue.why = got.why;
      log("warn", `run ${runKey}: what it left is not wholly saved (try ${rec.rescue.tries} of ${TRIES}): ${rec.rescue.why}`);
      if (rec.rescue.tries >= TRIES) givenUp(rec, got?.left);
    }
    // this folder's files are that saved state: a follow-up here is given nothing to apply (`runs/plugin.mjs`)
    if (got?.sha) rec.holds = got.sha;
    // the outcome is stored before the pause is asked for: one that fails is finished by the sweep, on these terms
    const next = keep ? until : Math.min(until, now() + KEEP_SECONDS.saved * 1000);
    Object.assign(rec, { keep, deleteAt: next });
    if (got?.done) tell(rec, { outcome: "saved", commitsElsewhere: keep, ...(got.sha ? { sha: got.sha } : {}) });
    state.save();
    await pauseRecord(rec, keep, null, next);
  }

  /** Every due fetch, one machine at a time. A sweep doesn't wait for it. */
  function fetchDue() {
    if (!fetchLeft || passing || !provider.canFetch()) return;
    passing = (async () => {
      for (const runKey of Object.keys(records)) await tryFetch(runKey).catch((e) => log("error", `run ${runKey}: what it left was not fetched: ${e.status ?? e.code ?? e.name}`));
    })().finally(() => (passing = null));
  }

  async function isGone(runKey) {
    const rec = records[runKey];
    return !rec || !(await provider.get(rec.vmId ?? rec.slug));
  }

  async function sweepRecord(rec, listed) {
    if (rec.state === "creating" || rec.state === "doomed") return discard(rec);
    const vm = listed.get(rec.vmId) ?? (await provider.get(rec.vmId));
    if (!vm) return elsewhere(rec) ? "elsewhere" : forget(rec);
    const run = await lookup(rec.runKey);
    if (run?.live) return;
    // cut off by a restart in the middle of a fetch: it is paused again, its terms unchanged
    if (rec.fetching) return pauseRecord(rec, rec.keep, null, rec.deleteAt);
    if (rec.state === "paused") {
      if (rec.keep && rec.rescue && !rec.rescue.done && rec.rescue.tries >= TRIES) givenUp(rec);
      const due = rec.keep ? rec.deleteAt : Math.min(rec.deleteAt, rec.billing.since + KEEP_SECONDS.saved * 1000); // one paused under a longer keep time too
      if (now() >= due) return discard(rec);
      // the provider may start a paused machine again, and nobody is billed for that here: it is paused again, its terms unchanged
      return vm.state === "running" ? pauseRecord(rec, rec.keep, null, rec.deleteAt) : undefined;
    }
    if (run) return pauseRecord(rec, workLeftOn(run.git), run.git);
    if (now() - rec.billing.since < UNKNOWN_RUN_GRACE_MS) return;
    // no result to read, but an earlier round left work on the disk
    return rec.keep ? pauseRecord(rec, true, null, now() + KEEP_SECONDS.unsaved * 1000) : discard(rec);
  }

  /** No live run and not kept → deleted; a run whose machine is gone is told. */
  async function sweep() {
    await settle();
    sweeping++;
    try {
      await sweepNow();
    } finally {
      sweeping--;
    }
  }
  /** One of an earlier key's machines is found: it is the same account, so all that key recorded are its own. */
  function restamp(listed) {
    const key = stamp();
    if (!key) return;
    const all = Object.values(records);
    for (const rec of all) rec.account ??= state.data.keyHash ?? key;
    const same = new Set(all.filter((r) => r.account !== key && listed.has(r.vmId)).map((r) => r.account));
    for (const rec of all) if (same.has(rec.account)) rec.account = key;
    state.save();
  }
  async function sweepNow() {
    const listed = new Map((await provider.list()).map((v) => [v.id, v]));
    restamp(listed);
    const failed = [];
    let kept = 0;
    for (const runKey of Object.keys(records)) {
      if (busy.has(runKey) || !records[runKey]) continue;
      await exclusive(runKey, () => sweepRecord(records[runKey], listed)).then((r) => void (r === "elsewhere" && kept++), (e) => failed.push(e));
    }
    if (kept) log("error", `${kept} recorded machines are not on the account of the key now in use: their records are kept`);
    // machines nobody recorded (the server died between create and record)
    const known = new Set([...Object.values(records), ...Object.values(state.data.builds)].flatMap((r) => [r.vmId, r.slug]));
    for (const vm of listed.values()) {
      if (known.has(vm.id) || known.has(vm.name)) continue;
      await provider.remove(vm.id).catch((e) => failed.push(e));
    }
    await images.sweep().catch((e) => failed.push(e));
    fetchDue();
    if (failed.length) throw new AggregateError(failed, `sweep: ${failed.map((e) => e.message).join("; ")}`);
  }

  const recordOf = (workerId) => Object.values(records).find((r) => r.workerId === workerId);
  function stopAsking(workerId) {
    clearTimeout(probes.get(workerId));
    probes.delete(workerId);
  }
  /** A silent link: ask the provider now, then every 30 s while it stays silent. A machine that isn't there is gone. */
  async function ask(workerId) {
    probes.set(workerId, null);
    const rec = recordOf(workerId);
    if (!rec) return stopAsking(workerId);
    try {
      if (rec.vmId && !busy.has(rec.runKey)) {
        await exclusive(rec.runKey, async () => {
          if (!(await provider.get(rec.vmId)) && !elsewhere(rec)) forget(rec);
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
    /** The task's result is in: its agent hours end here, however long the pause takes. */
    worked(runKey) {
      if (records[runKey] && endWork(records[runKey])) state.save();
    },
    pause,
    resume,
    extend,
    login,
    remove,
    isGone,
    sweep,
    /** No machine of ours is running or being worked on. */
    idle: () => !sweeping && busy.size === 0 && Object.values(records).every((r) => r.state === "paused"),
    /** Wire the coordinator core's `host.onWorker` here. */
    onWorker(name, workerId) {
      if (name === "enrolled") return void enrolments.get(workerId)?.();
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
      fetching?.abort.abort();
      clearInterval(timer);
      timer = null;
      for (const workerId of [...probes.keys()]) stopAsking(workerId);
    },
  };
}
