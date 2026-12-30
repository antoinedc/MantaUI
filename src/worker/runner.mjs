// Running one task: the steps the worker core asks for, the conversation sent as it grows, and the decision that a task is over.
//
// The core owns the ORDER (reduce → store → send → act); this file does the work and says what came of it. Every step may run twice and
// stops soon after its `signal` aborts. What the engine's API looks like is `engine.mjs`'s business alone, and whether a task is over is
// `jobEnd.mjs`'s. The daemon subscribes `onEvent` to `engine.events`.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { TOOL_SILENCE_MS, TOOL_TIMEOUT_GRACE_MS } from "../server/jobLiveness.mjs";
import { checkInText, decideEnd, stoppedLine, WAIT_MS, wakeText, wakeUnanswered } from "../shared/jobEnd.mjs";
import { COULDNT_CHECK_COMMANDS, firstLine, redactCommandSecrets } from "../shared/jobEndFacts.mjs";
import { UNREACHABLE_GRACE_MS } from "../shared/workerProtocol/constants.mjs";
import { BadInput } from "../shared/workerProtocol/frames.mjs";
import { chunkPart, splitRecord } from "../shared/workerProtocol/records.mjs";
import { addReading } from "./health.mjs";
import { jobKey } from "../shared/workerProtocol/workerJobReducer.mjs";

const run = promisify(execFile);
/** How long an engine whose process is there may go without one answer before it is given up. */
const SILENT_MS = 10 * 60_000;
/** Saving what a task left holds its result back for this long at most, and never longer than this past the task's time limit: the machine
 *  itself is only up for 15 minutes past it, counted from before the task started (`RUN_MARGIN_SECONDS`). */
const SAVE_MS = 15 * 60_000;
const SAVE_PAST_LIMIT_MS = 10 * 60_000;
/** Sending the task's commits ends this long past the limit, which leaves the save and the result their time. A task that only ends after
 *  that still gets one short try. */
const DELIVER_PAST_LIMIT_MS = 5 * 60_000;
const DELIVER_LEAST_MS = 60_000;
const sleep = (ms, signal) =>
  new Promise((done) => {
    if (signal?.aborted) return done();
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      done();
    };
    const timer = setTimeout(end, ms);
    signal?.addEventListener("abort", end);
  });
/** The promise, or a rejection as soon as `signal` aborts: a step never waits for work nobody wants any more. */
const orAbort = (promise, signal) =>
  !signal
    ? promise
    : new Promise((done, fail) => {
        const stop = () => fail(new Error("aborted"));
        if (signal.aborted) stop();
        signal.addEventListener("abort", stop, { once: true });
        promise.then(done, fail).finally(() => signal.removeEventListener("abort", stop));
      });
/** Error text that goes into a result or a log: one line, credential forms replaced. */
const clean = (e) => firstLine(redactCommandSecrets(e?.stderr || e?.message || String(e)), 300);
const sha = (text) => createHash("sha256").update(text).digest("hex");

const LOCK_FILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "poetry.lock", "uv.lock", "requirements.txt", "go.sum", "Gemfile.lock", "composer.lock"];

async function setupState(path, setup) {
  const hash = createHash("sha256").update(setup);
  for (const name of LOCK_FILES) {
    try {
      hash.update(`\0${name}\0`).update(readFileSync(join(path, name)));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  const gitDir = (await run("git", ["-C", path, "rev-parse", "--git-dir"])).stdout.trim();
  return { hash: hash.digest("hex"), marker: join(resolve(path, gitDir), "manta-setup") };
}

/** Says that `setup` has been run for the lock files now in `path`. The snapshot calls it after installing, so a task doesn't install again. */
export async function recordSetup(path, setup) {
  const { hash, marker } = await setupState(path, setup);
  writeFileSync(marker, hash);
}

const INSTALL_FAILED_NOTE = "Note from Manta: this project's packages did not install when this task started, so they may be missing.";
// by what `checkout` did with `workdir.kept` ("there" needs no word: the folder is its own truth)
const NOT_RESTORED_NOTE = "Note from Manta: the files left uncommitted by the earlier round could not be restored here.";
const RESTORE_NOTES = {
  applied: "Note from Manta: the files left uncommitted by the earlier round are back in this folder, still uncommitted.",
  moved: NOT_RESTORED_NOTE,
  failed: NOT_RESTORED_NOTE,
};
const commandList = (commands) => commands.map((c) => ({ id: c.id ?? "", command: c.command, startedAt: c.startedAt ?? 0 }));
const addCommands = (into, more) => [...into, ...commandList(more).filter((c) => !into.some((x) => x.id === c.id))];
const nudgeText = (commands) =>
  `The commands you started in the background are no longer running, and you were not told how they ended:\n${commands.map((c) => `- ${c.command}`).join("\n")}\n\nCheck for partial output (files, logs, git state) and whether anything they send, publish or deploy already took effect. Don't redo what is already done. Then finish: your last message is your result.`;

const notGiven = (name) => async () => {
  throw new Error(`the daemon gave the runner no ${name}`);
};

export function createRunner({
  core,
  engine,
  git,
  dir,
  fetchAttachment = notGiven("fetchAttachment"), // ({ jobId, attempt, sha256 }) → a local path
  sendLog = notGiven("sendLog"), // ({ jobId, attempt, file })
  startEngine = () => engine.start(), // the daemon's: it also saves how to find the engine and subscribes its events again
  secrets = null, // the task's secret files (secrets.mjs); none for a folder of the box itself, whose files are there
  readMachine = null, // health.mjs; null beside the box, whose use isn't measured per task
  now = Date.now,
  log = (message) => console.log(`[runner] ${message}`),
  tickMs = 5000,
  settleMs = 500,
  quietMs = 500,
  progressMs = 5000,
  finishFlushMs = 60_000,
  stopGiveUpMs = 60_000,
}) {
  const taskDir = join(dir, "tasks");
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const writeJson = (file, value) => {
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  const readJson = (file, otherwise) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return otherwise;
      throw e;
    }
  };

  // ---- what survives a restart ----
  const taskFile = (key) => join(taskDir, `${key.replaceAll(":", ".")}.json`);
  const tasks = new Map(readdirSync(taskDir).filter((f) => f.endsWith(".json")).map((f) => readJson(join(taskDir, f))).map((t) => [t.key, t]));
  const save = (t) => writeJson(taskFile(t.key), t);
  const convsFile = join(dir, "convs.json");
  /** conversation → { sessionId, key, child? } (key: the task it belongs to, else null; child: a subagent's) */
  const convs = new Map(Object.entries(readJson(convsFile, {})));
  const keepConv = (convId, value) => {
    convs.set(convId, value);
    writeJson(convsFile, Object.fromEntries(convs));
  };

  // ---- the usage that went out, per session ----
  // Every round of a conversation is a new task record and reads the session's whole history again. `sent`: the steps any round has
  // reported. `before`: what ran earlier than this was reported by rounds that kept no such list (a kept workspace of an older worker).
  const usageDir = join(dir, "usage");
  mkdirSync(usageDir, { recursive: true, mode: 0o700 });
  const usageFile = (sessionId) => join(usageDir, `${sessionId}.json`);
  const usages = new Map();
  /** Made at a round's launch, before it says anything; a later round finds it. */
  function usageOf(t) {
    let usage = usages.get(t.sessionId) ?? readJson(usageFile(t.sessionId), null);
    if (!usage) writeJson(usageFile(t.sessionId), (usage = { before: t.attempt > 1 ? t.startedAt : 0, sent: [] }));
    usages.set(t.sessionId, usage);
    return usage;
  }

  // ---- what this process knows ----
  const live = new Map(); // task key → { lastProgressAt, progressAt, tools, label, waitingShown, boundary }
  const liveOf = (key) => {
    if (!live.has(key)) live.set(key, { lastProgressAt: now(), progressAt: 0, tools: new Map(), label: null, shown: "", boundary: null });
    return live.get(key);
  };
  const sent = new Map(); // conversation and part id → { convId, seq, hash }
  const floors = new Map(); // conversation → { seq, id }: every record up to this one is final and sent
  const registering = new Map(); // subagent session → its registration
  const sending = new Map(); // conversation → messages on their way into the engine
  const inbound = new Map(); // conversation → those sends, to make a stop wait for the ones said before it
  const stopping = new Map(); // conversation → the stop on its way: what is said after it waits
  const asked = new Set();
  const steps = new Map(); // message id → since when the model was waited for (until its first output)
  const waitingSince = new Map(); // conversation → when the engine last began waiting for the model
  const timers = new Set();
  const busy = new Set(); // background work, for `idle()`
  let ticker = null;
  let closed = false;
  let misses = 0; // checks in a row that found no process
  let silentSince = null; // since when its process is there and it has not answered

  const track = (promise, what) => {
    const p = Promise.resolve(promise).catch((e) => log(`${what}: ${clean(e)}`));
    busy.add(p);
    void p.finally(() => busy.delete(p));
    return p;
  };
  const later = (ms, fn) => {
    if (closed) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  /** One at a time per name; a call while one is waiting to start joins it. */
  const queues = new Map();
  function queued(name, fn) {
    const q = queues.get(name) ?? { tail: Promise.resolve(), next: null };
    queues.set(name, q);
    if (!q.next) {
      q.next = q.tail.then(() => {
        q.next = null;
        return fn();
      });
      q.tail = q.next.catch(() => {});
    }
    return q.next;
  }

  /** A frame the core refuses (BadInput) is skipped, not said again (D15). */
  const skipBad = (promise, what) =>
    promise.catch((e) => {
      if (!(e instanceof BadInput)) throw e;
      log(`${what} can't be sent and is skipped: ${clean(e)}`);
    });
  const emit = (type, body) => skipBad(core.emit(type, body), type);
  /** false only when the core refused the outcome because a message came in. */
  const report = (key, name, args) => skipBad(core.job(key, name, args), `task ${key}: ${name}`);

  /** The promise, or a rejection after `ms`. */
  const within = (promise, ms) => {
    let timer;
    return Promise.race([promise, new Promise((_, fail) => (timer = setTimeout(() => fail(new Error(`no answer in ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
  };

  // ---- which conversation is whose ----
  const bySession = (sessionId) => [...convs].find(([, c]) => c.sessionId === sessionId)?.[0];
  /** The conversations of a task: its own first, then its subagents'. */
  const convsOfTask = (t) => [t.convId, ...[...convs].filter(([, c]) => c.child && c.key === t.key).map(([id]) => id)].filter((id) => convs.has(id));

  async function register(sessionId) {
    const { parentId, title, agent } = await engine.session(sessionId);
    if (!parentId) throw new Error(`session ${sessionId} belongs to no conversation here`);
    const parent = await conversationOf(parentId);
    const convId = await core.child(parent, { sessionId, ...(title ? { title } : {}), ...(agent ? { agent } : {}) });
    keepConv(convId, { sessionId, key: convs.get(parent).key, child: true });
    return convId;
  }
  /** The conversation of an engine session. A subagent's is announced to the core first: nothing of it is said before that. */
  async function conversationOf(sessionId) {
    const known = bySession(sessionId);
    if (known) return known;
    if (!registering.has(sessionId)) {
      const registration = register(sessionId);
      registering.set(sessionId, registration);
      // (one the core refuses stays refused: asking again would say the same)
      registration.then(() => registering.delete(sessionId), (e) => e instanceof BadInput || registering.delete(sessionId));
    }
    return registering.get(sessionId);
  }
  /** Every subagent session of the tree has its conversation; one that can't be registered is logged and left out. */
  async function registerAll(sessions) {
    for (const sessionId of sessions.slice(1)) {
      try {
        await conversationOf(sessionId);
      } catch (e) {
        log(`subagent ${sessionId}: ${clean(e)}`);
      }
    }
  }

  const jobOf = (key) => core.jobs()[key];
  const ids = (t) => ({ jobId: t.jobId, attempt: t.attempt, epoch: t.epoch });
  const limitsOf = (t) => ({ ...t.params.limits, ...t.limits });
  const ceilingAt = (t) => t.startedAt + limitsOf(t).ceilingMs;

  const touched = new Set(); // tasks the core has spoken of in this process: only their files are removed once it forgets them
  function taskFor(action) {
    const key = jobKey(action);
    touched.add(key);
    let t = tasks.get(key);
    if (!t) {
      t = {
        key,
        jobId: action.jobId,
        attempt: action.attempt,
        epoch: action.epoch,
        convId: action.params.convId,
        sessionId: action.params.session.id,
        params: action.params,
        limits: {},
        startedAt: now(),
        path: null,
        baseSha: null,
        deliveredHead: null,
        engineLost: false,
        incomplete: false,
        usage: { next: 0, total: 0, steps: {} },
        lastText: "",
        waiting: null,
        stopOwed: false,
        stopped: [],
        leftUntil: null,
      };
      tasks.set(key, t);
      save(t);
    }
    return t;
  }

  // ---------------------------------------------------------------- the conversation

  async function reportStep(t, messageId, step) {
    let entry = t.usage.steps[messageId];
    if (entry?.sent) return;
    const usage = usageOf(t);
    if (!entry && (step.at < usage.before || usage.sent.includes(messageId))) return; // an earlier round's
    const { input, output, reasoning, cacheWrite } = step.tokens;
    if (!entry) {
      entry = t.usage.steps[messageId] = { seq: ++t.usage.next, sent: false };
      t.usage.total += input + output + reasoning + cacheWrite; // the limit leaves out what was read from the cache
      save(t);
    }
    await emit("job.usage", { ...ids(t), usageSeq: entry.seq, model: step.model, tokens: step.tokens, ...(step.usd === null ? {} : { usd: step.usd }) });
    usage.sent.push(messageId);
    writeJson(usageFile(t.sessionId), usage);
    entry.sent = true;
    save(t);
    const max = limitsOf(t).maxTokens;
    if (max && t.usage.total > max) await report(t.key, "limit", { which: "tokens" });
  }

  async function pass(convId) {
    const c = convs.get(convId);
    if (!c) return;
    const task = c.key ? tasks.get(c.key) : null;
    const from = floors.get(convId);
    let floor = from;
    let settled = true;
    for (const { seq, record } of await engine.records(c.sessionId, { after: from?.seq ?? -1, afterId: from?.id })) {
      const facts = engine.facts(record);
      const [head, ...blocks] = splitRecord(record, seq);
      for (const p of [...blocks, head]) {
        const final = p.ordinal === 0 ? facts.final : facts.blockFinal(p.ordinal);
        const hash = sha(`${final}${JSON.stringify(p.part)}`);
        const sentKey = `${convId} ${p.partId}`;
        if (sent.get(sentKey)?.hash === hash) continue;
        const body = { convId, sessionId: c.sessionId, messageId: p.messageId, messageSeq: p.messageSeq, partId: p.partId, ordinal: p.ordinal, rev: core.nextRev(), final, part: p.part };
        for (const piece of chunkPart(body)) {
          if ((await emit("conv.part", piece)) || !task) continue;
          task.incomplete = true; // a skipped part: the result says the conversation is not all there
          save(task);
        }
        sent.set(sentKey, { convId, seq, hash });
      }
      if (task) {
        if (facts.text && !c.child) task.lastText = facts.text;
        if (facts.step) await reportStep(task, record.id, facts.step);
      }
      if (settled && facts.final) floor = { seq, id: record.id };
      else settled = false;
    }
    if (floor && floors.get(convId) === from) floors.set(convId, floor); // (a resync may have moved it back meanwhile)
    if (task) save(task);
  }

  /** Every part that is new or changed is in the journal when this returns. */
  const flush = (convId) => queued(`flush ${convId}`, () => pass(convId));

  const status = (convId, state, more = {}) => emit("conv.status", { convId, state, at: now(), ...more });

  async function flushTask(t) {
    for (const convId of convsOfTask(t)) await flush(convId);
  }

  async function turnEnded(convId, e) {
    await flush(convId);
    const c = convs.get(convId);
    let running;
    try {
      running = commandList(await engine.commands(c.sessionId));
    } catch (err) {
      log(`commands of ${convId} can't be read: ${clean(err)}`);
    }
    await status(convId, e.state, { outcome: e.outcome, ...(running ? { running } : {}) });
  }

  async function surfaceAsks(convId) {
    for (const ask of await engine.asks(convs.get(convId).sessionId)) {
      if (asked.has(ask.askId)) continue;
      asked.add(ask.askId); // before the wait: a second event for the same question is already on its way
      await emit("conv.ask", { convId, askId: ask.askId, kind: ask.kind, body: ask.body });
    }
  }

  // ---------------------------------------------------------------- commits

  const gitOut = async (path, ...args) => (await run("git", ["-C", path, ...args])).stdout.trim();
  const deliveryOf = (t) => ({ jobId: t.jobId, attempt: t.attempt, path: t.path, branch: t.params.workdir.branch, baseSha: t.baseSha });
  /** What calls off every delivery of a task that is under way or waiting. */
  const cutters = new Map();
  /** One delivery at a time per task. */
  function deliver(t) {
    const q = `deliver ${t.key}`;
    const before = queues.get(q)?.tail ?? Promise.resolve();
    if (!cutters.has(t.key)) cutters.set(t.key, new AbortController());
    const { signal } = cutters.get(t.key);
    const result = before.then(() => git.deliver({ ...deliveryOf(t), signal }));
    queues.set(q, { tail: result.catch(() => {}), next: null });
    return result;
  }

  /** Before a publish: the task's current commit is on the box, or this throws. A subagent works for its root conversation's task. */
  async function publishDelivery(convId) {
    const t = tasks.get(convs.get(convId.split("/")[0])?.key);
    if (!t?.path || !t.params.workdir.branch) throw new Error("this conversation has no task branch");
    const r = await deliver(t);
    if (!r.delivered) throw new Error("the upload to the box failed");
    t.deliveredHead = r.headSha;
    save(t);
  }

  /** After a finished tool step: what the agent committed leaves the machine now, so losing it costs at most uncommitted edits. */
  async function checkpoint(t) {
    if (!t.path || !t.params.workdir.branch) return;
    // empty when the branch is gone: `deliver` says so
    const head = await gitOut(t.path, "for-each-ref", "--format=%(objectname)", `refs/heads/${t.params.workdir.branch}`);
    if (head === t.baseSha || head === t.deliveredHead) return;
    const r = await deliver(t);
    if (r.delivered) {
      t.deliveredHead = r.headSha;
      save(t);
    } else log(`task ${t.key}: the commits up to ${head} were not delivered; tried again at the next step`);
  }

  /** What `fn(signal)` gives; its signal aborts with `signal`, or once the clock reaches `until`. */
  async function withDeadline(signal, until, fn) {
    const over = new AbortController();
    const check = () => now() >= until && over.abort();
    const timer = setInterval(check, tickMs);
    timer.unref?.();
    try {
      return await fn(AbortSignal.any([over.signal, ...(signal ? [signal] : [])]));
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * → the link's connection once the server is heard on it; null when the step is called off, or at `until`.
   */
  const linkBack = (signal, until) => withDeadline(signal, until, (either) => core.answered(either));

  /**
   * Up to three tries of something that sends to the box. A try made while the link was down, or cut during it, doesn't count: it is made
   * again once the server is heard. That wait ends when the coordinator stops waiting for this machine (the task's time limit and
   * its grace for an unreachable one). `once` → undefined or a rejection: failed, worth another try. → what it gave, or null.
   */
  async function connectedTries(t, signal, what, once) {
    for (let attempt = 1; attempt <= 3 && !signal?.aborted; ) {
      const on = core.connection();
      try {
        const r = await orAbort(once(), signal);
        if (r !== undefined) return r;
        log(`task ${t.key}: ${what} ${attempt}/3 was not accepted`);
      } catch (e) {
        log(`task ${t.key}: ${what} ${attempt}/3 failed: ${clean(e)}`);
      }
      const still = await linkBack(signal, ceilingAt(t) + UNREACHABLE_GRACE_MS);
      if (still === null) break;
      if (still !== on) log(`task ${t.key}: the link was down during that attempt, which doesn't count`);
      else if (attempt++ < 3) await sleep(1000 * (attempt - 1), signal);
    }
    return null;
  }

  /** The task's last commits leave the machine. All of it, tries and waits, ends at one deadline, an earlier step's upload included. */
  async function finalDelivery(t, signal) {
    const none = { branch: null, baseSha: null, headSha: null, delivered: false, commits: 0 };
    if (!t.path || !t.params.workdir.branch) return none;
    const branch = t.params.workdir.branch;
    const until = Math.max(ceilingAt(t) + DELIVER_PAST_LIMIT_MS, now() + DELIVER_LEAST_MS);
    const sent = await withDeadline(signal, until, (limited) => {
      const cut = () => {
        cutters.get(t.key)?.abort();
        cutters.delete(t.key);
      };
      limited.addEventListener("abort", cut, { once: true });
      return connectedTries(t, limited, "delivery", async () => {
        const r = await deliver(t);
        return r.delivered ? r : undefined;
      }).finally(() => limited.removeEventListener("abort", cut));
    });
    if (sent) return { branch, baseSha: t.baseSha, headSha: sent.headSha, delivered: true, commits: sent.commits };
    let headSha = null;
    let commits = 0;
    try {
      headSha = await gitOut(t.path, "rev-parse", `refs/heads/${branch}`);
      commits = Number(await gitOut(t.path, "rev-list", "--count", `${t.baseSha}..${headSha}`));
    } catch (e) {
      log(`task ${t.key}: the folder can't be read: ${clean(e)}`);
    }
    return { branch, baseSha: t.baseSha, headSha, delivered: false, commits };
  }

  /**
   * What the task left in no delivered commit is sent to the box. All of it, tries and waits, ends at one deadline: the result matters
   * more than the save. → `{ kept, left }`: `kept` only once the box has confirmed it, `left` what the saver can't save, known also
   * when the box took nothing. null: the folder was not looked through.
   */
  async function keepLeftovers(t, signal) {
    const until = Math.min(now() + SAVE_MS, ceilingAt(t) + SAVE_PAST_LIMIT_MS);
    if (now() >= until) return null;
    let seen = null;
    const saved = await withDeadline(signal, until, (limited) =>
      connectedTries(t, limited, "saving what it left", async () => {
        // no path where the folder was never opened (git.mjs takes its own), and the base offered to the run: `t.baseSha` is unset there
        const r = await git.keep({ jobId: t.jobId, attempt: t.attempt, baseSha: t.params.workdir.baseSha, ...(t.path ? { path: t.path } : {}), signal: limited });
        seen = r;
        return r.failed && r.retry ? undefined : r;
      }),
    );
    return seen && { kept: saved?.kept ?? null, left: saved?.kept?.left ?? seen.left };
  }

  /**
   * What would be lost with the machine: commits on no branch that is delivered, and files in no commit (never committed, stashed
   * or cleaned here). null: nobody could look.
   */
  async function uncommittedOf(t) {
    if (t.unopened) return null;
    try {
      // never opened this round: an empty folder holds nothing, one with an earlier round's code was not looked at
      if (!t.path) return (await git.hasCode()) ? null : { count: 0, paths: [] };
      const { stdout } = await run("git", ["-C", t.path, "status", "--porcelain", "-z", "--untracked-files=all"], { maxBuffer: 1 << 26 });
      const entries = stdout.split("\0").filter(Boolean);
      const paths = t.params.workdir.branch ? await git.stranded(deliveryOf(t)) : []; // first: only the first few are named
      for (let i = 0; i < entries.length; i++) {
        paths.push(entries[i].slice(3));
        if (/^[RC]|^.[RC]/.test(entries[i])) i++; // a rename or copy is followed by the name it came from
      }
      const once = [...new Set(paths)]; // (`git rm --cached` lists a path twice)
      return { count: once.length, paths: once.slice(0, 100) };
    } catch (e) {
      log(`task ${t.key}: the folder's status can't be read: ${clean(e)}`);
      return null;
    }
  }

  // ---------------------------------------------------------------- stopping

  /**
   * The task's commands are ended, then every turn of it is interrupted, until both stay quiet. Commands first: ending one wakes the
   * session that started it. Returns the commands that were ended. `onGiveUp`: they could not be seen to stay quiet.
   */
  async function stopEverything(t, signal, onGiveUp) {
    if (!convs.has(t.convId)) return []; // stopped before its session was made: nothing of it runs
    let ended = [];
    let quiet = 0;
    for (const end = Date.now() + stopGiveUpMs; quiet < 2 && !signal?.aborted; ) {
      try {
        const commands = await engine.commands(t.sessionId, { signal });
        for (const c of commands) await engine.stopCommand(c.id, { signal });
        ended = addCommands(ended, commands);
        const state = await engine.state(t.sessionId, { signal });
        if (state.active) for (const sessionId of state.sessions) await engine.abort(sessionId, { signal });
        quiet = !commands.length && !state.active ? quiet + 1 : 0;
      } catch (e) {
        quiet = 0;
        log(`task ${t.key}: stopping it failed: ${clean(e)}`);
      }
      if (quiet < 2) {
        if (Date.now() > end) {
          log(`task ${t.key}: gave up stopping it after ${stopGiveUpMs} ms; something of it may still run`);
          onGiveUp?.();
          break;
        }
        await sleep(quietMs, signal);
      }
    }
    return ended;
  }

  // ---------------------------------------------------------------- is it over?

  function stalled(t) {
    const l = liveOf(t.key);
    if (now() - l.lastProgressAt <= limitsOf(t).stallMs) return false;
    // a running tool is progress for as long as jobLiveness gives it: its own timeout, else an hour of silence
    return ![...l.tools.values()].some((tool) => now() <= (tool.timeoutMs ? tool.startedAt + tool.timeoutMs + TOOL_TIMEOUT_GRACE_MS : (tool.lastOutputAt ?? tool.startedAt) + TOOL_SILENCE_MS));
  }

  async function readEnd(t) {
    const state = await engine.state(t.sessionId);
    await registerAll(state.sessions);
    let commands = [];
    let readable = true;
    try {
      commands = await engine.commands(t.sessionId);
    } catch (e) {
      readable = false;
      log(`task ${t.key}: its commands can't be read: ${clean(e)}`);
    }
    const { turnEnd, active, inbox, idleSince } = state;
    const mayWake = jobOf(t.key)?.status === "running"; // (a pause on its way ends the task as it did)
    const end = decideEnd({ turnEnd, active, commands, inbox, idleSince, now: now(), ceilingAt: ceilingAt(t), readable, waiting: t.waiting, waitMs: limitsOf(t).waitMs ?? WAIT_MS, mayWake });
    if (JSON.stringify(end.waiting) !== JSON.stringify(t.waiting)) {
      t.waiting = end.waiting;
      save(t);
    }
    return { state, commands, end };
  }

  const nudge = (t, commands) =>
    engine.prompt(t.sessionId, { id: `msg_nudge${sha(`${t.key} ${t.waiting.idleSince}`).slice(0, 24)}`, parts: [{ type: "text", text: nudgeText(commands) }] });

  const checkIn = (t, commands) => {
    liveOf(t.key).lastProgressAt = now(); // its time without progress starts now
    return engine.prompt(t.sessionId, { id: `msg_checkin${sha(`${t.key} ${t.waiting.idleSince}`).slice(0, 24)}`, parts: [{ type: "text", text: checkInText(commands, now()) }] });
  };

  /**
   * The hour is over: the commands are stopped, then the task is told once, so it can commit. Every step is kept, so a daemon started again
   * goes on where this one was: stopped once (`from`), sent under one id (the engine takes it once).
   */
  async function wake(t) {
    const w = t.waiting.wake;
    if (w.from === null) {
      // not told it was stopped unless it was: looked at again, until the grace ends it as an unanswered wake (`decideEnd`)
      let stopped = true;
      await stopEverything(t, undefined, () => (stopped = false));
      if (!stopped) return;
      w.from = (await engine.state(t.sessionId)).idleSince;
      save(t);
    }
    liveOf(t.key).lastProgressAt = now(); // its time without progress starts now
    await engine.prompt(t.sessionId, { id: `msg_wake${sha(t.key).slice(0, 24)}`, parts: [{ type: "text", text: wakeText(w.commands) }] });
    w.sent = true;
    save(t);
  }

  /** The task is over: say how it ended. false: a message came in while we looked, so it isn't. */
  async function conclude(t, { state, commands, end }, version) {
    await flushTask(t); // the last steps: their spend counts against the limit, and their text is the result
    if (!["running", "pausing"].includes(jobOf(t.key)?.status)) return true;
    const ok = state.turnEnd === "succeeded" || wakeUnanswered(t.waiting, state.idleSince); // (that end is the stop's own)
    let resultText = t.lastText;
    // the last turn of a task woken at its hour failed: still a failure, and it says what the hour stopped
    const failedAfterWake = !ok && t.waiting?.wake ? addCommands(t.waiting.wake.commands, commands) : null;
    if (end.action === "stop" || failedAfterWake) {
      const lines = [end.checked === false ? COULDNT_CHECK_COMMANDS : null, stoppedLine(failedAfterWake ?? end.commands, { afterWait: true, endedAt: now() })].filter(Boolean);
      resultText = [resultText, lines.join("\n")].filter(Boolean).join("\n\n");
      t.stopOwed = true; // the outcome is written first, so a turn the removal wakes can never become the result
    } else if (!ok && commands.length) t.leftUntil = state.idleSince + WAIT_MS; // rule 5: they may finish, for an hour
    save(t);
    let endReason;
    if (!ok) {
      const errors = (await engine.records(t.sessionId)).map(({ record }) => engine.facts(record).error).filter(Boolean);
      endReason = state.turnEnd === "failed" ? clean({ message: errors.at(-1) ?? "the turn failed" }) : `the turn was ${state.turnEnd}`;
    }
    // (`stoppedCommands` on a failure tells the server to deliver the report with it)
    const taken = await report(t.key, "outcome", { outcome: ok ? "done" : "failed", endCode: ok ? "completed" : "agent-failed", ...(endReason ? { endReason } : {}), resultText, ...(failedAfterWake ? { stoppedCommands: failedAfterWake } : {}), version });
    if (taken !== false) return true;
    t.stopOwed = false;
    t.leftUntil = null;
    save(t);
    return false;
  }

  async function judgeNow(key) {
    const t = tasks.get(key);
    if (!t || jobOf(key)?.status !== "running" || sending.get(t.convId)) return;
    // read BEFORE looking: a message that comes in while we look makes the core refuse the outcome, and we look again
    const version = core.messageVersion(t.convId);
    let read;
    try {
      read = await readEnd(t);
    } catch (e) {
      log(`task ${key}: the engine can't be read: ${clean(e)}`);
      if (now() >= ceilingAt(t)) await report(key, "limit", { which: "ceiling" });
      return;
    }
    const { end } = read;
    if (end.action === "hold") {
      if (end.reason === "working" || end.reason === "no-turn") {
        if (now() >= ceilingAt(t)) await report(key, "limit", { which: "ceiling" });
        else if (stalled(t)) await report(key, "limit", { which: "stall" });
      }
      return;
    }
    if (end.action === "nudge") return void (await nudge(t, end.commands));
    if (end.action === "checkin") return void (await checkIn(t, end.commands));
    if (end.action === "wake") return void (await wake(t));
    if (!(await conclude(t, read, version))) later(settleMs, () => judge(key));
  }
  const judge = (key) => track(queued(`judge ${key}`, () => judgeNow(key)), `judging ${key}`);

  function judgeSoon(key) {
    const l = liveOf(key);
    if (l.soon) return;
    l.soon = true;
    later(settleMs, () => {
      l.soon = false;
      void judge(key);
    });
  }

  // ---------------------------------------------------------------- the steps

  async function setup(t, signal) {
    const command = t.params.workdir.setup;
    if (!command) return;
    const { hash, marker } = await setupState(t.path, command);
    let done = null;
    try {
      done = readFileSync(marker, "utf8");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (done === hash || signal?.aborted) return;
    const logFile = join(dir, `setup-${t.jobId}.${t.attempt}.log`);
    const out = openSync(logFile, "w", 0o600);
    // a setup that goes on after a failed install says so by making this file (a user's own server's does)
    const failedFile = join(dir, `setup-${t.jobId}.${t.attempt}.failed`);
    rmSync(failedFile, { force: true });
    // the project's setup is a shell of the task's, so it has the task's PATH (`ownPath`, index.mjs)
    const env = { ...process.env, PATH: process.env.MANTA_WORKER_TASK_PATH ?? process.env.PATH, ...t.params.env };
    // its own process group: a stop ends the install and everything it started
    const child = spawn("bash", ["-lc", command], { cwd: t.path, env: { ...env, MANTA_WORKER_PATH: env.PATH, MANTA_SETUP_FAILED: failedFile }, stdio: ["ignore", out, out], detached: true });
    closeSync(out);
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
    };
    signal?.addEventListener("abort", kill, { once: true });
    const code = await new Promise((done2, fail) => {
      child.on("error", fail);
      child.on("close", (status2, sig) => done2(sig ?? status2));
    });
    signal?.removeEventListener("abort", kill);
    if (signal?.aborted) return;
    if (code !== 0) throw new Error(`the setup command failed (${code}); its output is on the machine`);
    if (existsSync(failedFile)) {
      t.installFailed = true;
      save(t); // before the marker: a daemon restarted here must not lose it
    }
    writeFileSync(marker, hash);
  }

  /** The answer to a stop or a pause: what the turn said, and what was ended with it. */
  async function answerStopped(t, name, ended, signal) {
    if (signal?.aborted) return;
    t.stopped = addCommands(t.stopped, ended);
    save(t);
    try {
      await orAbort(flushTask(t), signal);
    } catch (e) {
      log(`task ${t.key}: reading the stopped turn failed: ${clean(e)}`);
    }
    if (!signal?.aborted) await report(t.key, name, { resultText: t.lastText, ...(t.stopped.length ? { stoppedCommands: t.stopped } : {}) });
  }

  const failStep = (t, endCode, e, signal) => {
    if (signal?.aborted) return;
    log(`task ${t.key}: ${endCode}: ${clean(e)}`);
    return report(t.key, "outcome", { outcome: "failed", endCode, endReason: clean(e) });
  };

  /**
   * A message as the engine takes it: its large files are fetched and stand where the parts name them (`manta-attachment:<sha256>`).
   * `t`: the task whose files they are.
   */
  async function localParts(t, parts, attachments) {
    if (!attachments?.length) return parts;
    if (!t) throw new Error("attachments need a task to be fetched for");
    const files = [];
    for (const a of attachments) files.push({ ...a, ref: `manta-attachment:${a.sha256}`, path: await fetchAttachment({ jobId: t.jobId, attempt: t.attempt, sha256: a.sha256 }) });
    return parts.map((p) => {
      if (p.type === "text") return { ...p, text: files.reduce((text, f) => text.replaceAll(f.ref, f.path), p.text) };
      const file = files.find((f) => f.ref === (p.uri ?? p.url));
      return file ? { type: "file", uri: pathToFileURL(file.path).href, name: p.name ?? p.filename ?? file.name } : p;
    });
  }

  function engineWasLost(t) {
    t.engineLost = true;
    save(t);
  }

  const STEPS = {
    async prepare(t, signal) {
      try {
        const { jobId, attempt } = t;
        await secrets?.clear(); // none of an earlier round's while the project is prepared
        const { path, baseSha, restored } = await orAbort(git.checkout({ jobId, attempt, workdir: t.params.workdir }), signal);
        // a daemon restarted during the setup checks out again and finds its own branch: what was done the first time stands
        Object.assign(t, { path, baseSha, restored: t.restored ?? restored });
        save(t);
        await health(t); // the kill counter starts before the setup
        if (t.params.workdir.source !== "local") await setup(t, signal); // a folder of this box is taken as it is
        if (!signal?.aborted) await report(t.key, "prepared");
      } catch (e) {
        if (e.code === "rewritten" || e.code === "half_restored") {
          t.unopened = true; // the folder holds an earlier round's commits or files: what is in it is not known to be saved
          if (e.code === "half_restored") t.halfRestored = true;
          save(t);
        }
        await failStep(t, "prepare-failed", e, signal);
      }
    },
    async launch(t, signal) {
      const s = t.params.session;
      try {
        await secrets?.bring({ jobId: t.jobId, attempt: t.attempt }, { signal });
        await engine.createSession({ id: s.id, directory: t.path, model: s.model, agent: s.agent, ruleset: s.ruleset, title: s.title }, { signal });
        keepConv(t.convId, { sessionId: s.id, key: t.key });
        usageOf(t);
        // the first message has no parts of its own: every file it brings is one
        const files = (s.prompt.attachments ?? []).map((a) => ({ type: "file", url: `manta-attachment:${a.sha256}`, name: a.name }));
        const text = [s.prompt.text, RESTORE_NOTES[t.restored], t.installFailed && INSTALL_FAILED_NOTE].filter(Boolean).join("\n\n");
        const parts = await orAbort(localParts(t, [{ type: "text", text }, ...files], s.prompt.attachments), signal);
        await engine.prompt(s.id, { id: s.prompt.messageId, parts }, { signal });
        liveOf(t.key).lastProgressAt = now();
        if (!signal?.aborted) await report(t.key, "launched");
      } catch (e) {
        if (signal?.aborted) return;
        // an engine that died under the launch is a task cut off, not a session it refused
        if (await engine.alive()) await failStep(t, "launch-failed", e, signal);
        else {
          engineWasLost(t);
          await report(t.key, "opencodeLost");
        }
      }
    },
    /** After a restart of the daemon: read what was missed, then judge. */
    async observe(t) {
      await flushTask(t);
      for (const convId of convsOfTask(t)) await surfaceAsks(convId);
      await judge(t.key);
    },
    async abort(t, signal) {
      const ended = await stopEverything(t, signal);
      if (signal?.aborted) return;
      await answerStopped(t, "aborted", ended, signal);
    },
    /** Pause takes effect when a tool step ends, or when the task has nothing left to wait for. */
    async pauseAtBoundary(t, signal) {
      let reached = false;
      const woken = new AbortController();
      liveOf(t.key).boundary = () => {
        reached = true;
        woken.abort();
      };
      // A turn that ends first ends the task as it did, and the time limit is a limit: only a tool boundary is a `boundary`.
      while (!reached && !signal?.aborted) {
        if (now() >= ceilingAt(t)) return void (await report(t.key, "limit", { which: "ceiling" }));
        const version = core.messageVersion(t.convId);
        try {
          const read = await readEnd(t);
          const { end } = read;
          if (end.reason === "no-turn") break;
          if (end.action === "nudge") await nudge(t, end.commands);
          else if (end.action === "wake") await wake(t);
          else if (end.action !== "hold" && (await conclude(t, read, version))) return;
        } catch (e) {
          log(`task ${t.key}: waiting for a tool boundary: ${clean(e)}`);
        }
        if (!reached) await sleep(quietMs, signal ? AbortSignal.any([signal, woken.signal]) : woken.signal);
      }
      liveOf(t.key).boundary = null;
      if (signal?.aborted) return;
      // At a boundary the turn is interrupted FIRST (unlike a stop): ending a command first lets the turn go on to one more model request.
      try {
        for (const sessionId of (await engine.state(t.sessionId, { signal })).sessions) await engine.abort(sessionId, { signal });
      } catch (e) {
        log(`task ${t.key}: interrupting at the boundary failed, trying again: ${clean(e)}`); // stopEverything does
      }
      await answerStopped(t, "boundary", await stopEverything(t, signal), signal);
    },
    async finish(t, signal) {
      if (t.stopOwed) {
        t.stopped = addCommands(t.stopped, await stopEverything(t, signal));
        if (signal?.aborted) return;
        t.stopOwed = false;
        save(t);
      }
      // every round that ran ends here: no secret file stays on the machine, and they are gone before its result is sent
      let cleared = true;
      try {
        await secrets?.clear();
      } catch (e) {
        cleared = false;
        log(`task ${t.key}: its secret files could not be removed: ${clean(e)}`);
      }
      if (t.engineLost || jobOf(t.key)?.pending?.endCode === "engine-lost") {
        try {
          const groups = await engine.reapOrphans([t.sessionId, ...convsOfTask(t).map((id) => convs.get(id).sessionId)]);
          if (groups) log(`task ${t.key}: ended ${groups} process group(s) the dead engine had left running`);
        } catch (e) {
          log(`task ${t.key}: what the dead engine left running can't be ended: ${clean(e)}`);
        }
        // it is being started again: the conversation is read once it answers, or the result says it is not all there
        for (const end = Date.now() + finishFlushMs; Date.now() < end && !signal?.aborted && !(await engine.alive()); ) await sleep(quietMs, signal);
        if (signal?.aborted) return;
      }
      let complete = !t.incomplete;
      if (convs.has(t.convId)) {
        try {
          // a subagent nobody has spoken of yet still gets its conversation
          await registerAll((await engine.state(t.sessionId, { signal })).sessions);
        } catch (e) {
          complete = false;
          log(`task ${t.key}: its subagents can't be listed: ${clean(e)}`);
        }
        try {
          for (const convId of convsOfTask(t)) floors.delete(convId); // one last look at the whole history: only what changed is sent
          await orAbort(within(flushTask(t), finishFlushMs), signal);
        } catch (e) {
          complete = false;
          log(`task ${t.key}: the conversation was not sent completely: ${clean(e)}`);
        }
      }
      const delivery = await finalDelivery(t, signal);
      const uncommitted = await uncommittedOf(t);
      if (signal?.aborted) return;
      try {
        // (an engine that is not this daemon's has no log of its own)
        if (engine.logFile) await orAbort(within(sendLog({ jobId: t.jobId, attempt: t.attempt, file: engine.logFile }), finishFlushMs), signal);
      } catch (e) {
        log(`task ${t.key}: the engine's log was not sent: ${clean(e)}`);
      }
      if (signal?.aborted) return;
      // after the log (up to 20 MB, the upload quota holds back less), and never with a secret file still in reach
      const looked = cleared ? await keepLeftovers(t, signal) : null;
      if (signal?.aborted) return;
      const decided = jobOf(t.key)?.pending?.resultText;
      const machine = await health(t);
      // only the save's own look finds what a clean status hides (a draft in a submodule): without it, "nothing seen" is not "nothing there"
      const status = looked || uncommitted?.count !== 0 ? uncommitted : null;
      await report(t.key, "finished", { ...(machine ? { machine } : {}), git: { ...delivery, ...(status ? { uncommitted: status } : {}), ...(looked?.kept ? { kept: looked.kept } : {}), ...(looked?.left ? { left: looked.left } : {}), ...(t.restored ? { restored: t.restored } : {}), ...(t.halfRestored ? { halfRestored: true } : {}) }, complete, ...(decided ? {} : { resultText: t.lastText }) });
    },
  };

  // ---------------------------------------------------------------- messages

  function sendIn(action) {
    const sent = send(action, stopping.get(action.convId));
    const open = inbound.get(action.convId) ?? new Set();
    inbound.set(action.convId, open.add(sent));
    return sent.finally(() => open.delete(sent));
  }

  /** The engine takes what was said in the order it was said: a stop waits for the messages before it, later ones wait for the stop. */
  function stopTurn(convId) {
    const before = Promise.allSettled([...(inbound.get(convId) ?? []), stopping.get(convId)]);
    const stop = before.then(() => interrupt(convId));
    const settled = stop.catch(() => {}).then(() => stopping.get(convId) === settled && stopping.delete(convId));
    stopping.set(convId, settled);
    return stop;
  }

  async function interrupt(convId) {
    const c = convs.get(convId);
    if (!c) return;
    let running = true;
    try {
      running = (await engine.state(c.sessionId)).active;
    } catch (e) {
      log(`conversation ${convId}: its state can't be read before the stop: ${clean(e)}`);
    }
    await engine.abort(c.sessionId);
    if (!running) await status(convId, "idle"); // no turn ends to say the stop is over
  }

  async function send(action, stopFirst) {
    const { convId, signal } = action;
    sending.set(convId, (sending.get(convId) ?? 0) + 1);
    try {
      await stopFirst;
      while (!signal?.aborted && !closed) {
        const c = convs.get(convId);
        try {
          if (!c) throw new Error("its session is not open yet");
          if (action.op === "prompt") {
            const parts = await orAbort(localParts(tasks.get(c.key), action.parts, action.attachments), signal);
            await engine.prompt(c.sessionId, { id: action.messageId, parts }, { signal });
          }
          else await engine.answer(c.sessionId, action.askId, action.answer, { signal });
          await core.delivered(convId, action.op === "prompt" ? { messageId: action.messageId } : { askId: action.askId });
          break;
        } catch (e) {
          log(`${action.op} into ${convId} failed: ${clean(e)}`);
          if (e.status >= 400 && e.status < 500) break; // the engine will never take it: it stays unreported and goes to the next round
          await sleep(1000, signal);
        }
      }
    } finally {
      sending.set(convId, sending.get(convId) - 1);
    }
    const key = convs.get(convId)?.key;
    if (key) {
      liveOf(key).lastProgressAt = now();
      judgeSoon(key);
    }
  }

  const OPS = {
    async open({ convId, sessionId, workdir, agent, model, ruleset }) {
      if (workdir.source !== "local" || !workdir.localPath) throw new Error(`conversation ${convId}: only a folder on this machine can be opened`);
      await engine.createSession({ id: sessionId, directory: workdir.localPath, model, agent, ruleset });
      keepConv(convId, { sessionId, key: null });
    },
    prompt: sendIn,
    answer: sendIn,
    abort: ({ convId }) => stopTurn(convId),
    async resync({ convId, after }) {
      floors.set(convId, { seq: after });
      for (const [key, p] of sent) if (p.convId === convId && p.seq > after) sent.delete(key);
      await flush(convId);
    },
  };

  function perform(action) {
    startTicking();
    if (!action.step) return track(OPS[action.op](action), `${action.op} ${action.convId}`);
    const t = taskFor(action);
    if (action.step === "setLimits") {
      t.limits = { ...t.limits, ...action.limits };
      save(t);
      return undefined;
    }
    return track(STEPS[action.step](t, action.signal), `task ${t.key}: ${action.step}`);
  }

  // ---------------------------------------------------------------- events

  /** A task that is over is no longer watched: its session may go on without this daemon. */
  const over = (convId) => {
    // a subagent's by its task's own conversation: a later round goes on with it under that one, and its own record names an earlier round
    const key = convs.get(convId?.split("/")[0])?.key;
    return Boolean(key) && !tasks.has(key);
  };

  function onEvent(e) {
    if (e.kind === "reconnected") {
      for (const [convId] of convs) if (!over(convId)) void track(flush(convId), `reading ${convId}`);
      return;
    }
    const convId = bySession(e.sessionId);
    if (!convId) {
      // a subagent's session: its events are taken again once it has its conversation. A session of no task here is never read.
      const ours = e.kind === "child" && (registering.has(e.parentId) || (bySession(e.parentId) && !over(bySession(e.parentId))));
      if (ours || registering.has(e.sessionId)) void track(conversationOf(e.sessionId).then(() => onEvent(e)), `subagent ${e.sessionId}`);
      // a command whose session is not known: it may be ours
      else if (e.kind === "shell" && !e.sessionId) for (const t of tasks.values()) if (jobOf(t.key)?.status === "running") judgeSoon(t.key);
      return;
    }
    if (over(convId)) return;
    const t = convs.get(convId)?.key ? tasks.get(convs.get(convId).key) : null;
    if (t) {
      const l = liveOf(t.key);
      l.lastProgressAt = now();
      if (e.kind === "toolStarted") {
        const timeoutMs = typeof e.input?.timeout === "number" && e.input.timeout > 0 ? e.input.timeout : null;
        l.tools.set(e.callId, { startedAt: now(), timeoutMs, lastOutputAt: null, shell: typeof e.input?.command === "string" });
        l.label = firstLine(redactCommandSecrets(e.input?.command ?? e.input?.filePath ?? ""), 80) || l.label;
      } else if (e.kind === "toolOutput") {
        const tool = l.tools.get(e.callId);
        if (tool) tool.lastOutputAt = now();
      } else if (e.kind === "toolEnded") {
        const ran = l.tools.get(e.callId)?.shell;
        if (ran) (l.ran ??= []).push(e.callId); // a kill is seen at the next reading, after the command ended
        l.tools.delete(e.callId);
        // read now, before the next command starts: a kill is then pinned on this one
        if (ran) void track(health(t), `task ${t.key}: reading the machine`);
        l.boundary?.();
        void track(checkpoint(t), `task ${t.key}: delivering`);
      }
      if (e.kind === "status" || e.kind === "shell" || e.kind === "other") judgeSoon(t.key);
    }
    if (e.raw) core.event(convId, e.raw);
    if (e.waits) waitingSince.set(convId, e.at);
    if (e.kind === "step") steps.set(e.messageId, waitingSince.get(convId) ?? e.at);
    else if (e.kind === "output" && steps.has(e.messageId)) {
      // how long the model took to say anything, per step
      const ms = e.at - steps.get(e.messageId);
      steps.delete(e.messageId);
      void track(status(convId, "busy", { detail: { firstOutput: { messageId: e.messageId, ms } } }), "status");
    }
    if (e.kind === "status") void track(e.state === "busy" ? status(convId, "busy") : turnEnded(convId, e), "status");
    // a retried step is rewritten in place by the engine: this is the only trace of the failed attempt
    if (e.kind === "retry") void track(status(convId, "retry", { detail: { messageId: e.messageId, attempt: e.attempt, error: e.error } }), "status");
    if (e.kind === "ask") void track(surfaceAsks(convId), `asks of ${convId}`);
    if (e.kind !== "output" && e.kind !== "shell") void track(flush(convId), `reading ${convId}`);
  }

  // ---------------------------------------------------------------- the clock

  async function progress(t) {
    const l = liveOf(t.key);
    const waiting = t.waiting?.commands ?? [];
    const shown = JSON.stringify([l.lastProgressAt, l.label, waiting]);
    if (shown === l.shown || now() - l.progressAt < progressMs) return;
    l.shown = shown;
    l.progressAt = now();
    await emit("job.progress", { ...ids(t), at: now(), lastActivityAt: l.lastProgressAt, ...(l.label ? { label: l.label } : {}), ...(waiting.length ? { waiting: commandList(waiting) } : {}) });
  }

  const HEALTH_EVERY_MS = 60_000;
  /** Reads the machine for a task; sends at the first reading, every minute, and at once after a memory kill. → the health, or null. */
  function health(t) {
    if (!readMachine) return Promise.resolve(null);
    const l = liveOf(t.key);
    // one at a time, in order: an older kill counter taken in late would read as one that started over
    return (l.reading = (l.reading ?? Promise.resolve()).then(() => readHealth(t, l)));
  }

  async function readHealth(t, l) {
    // a reading is never worth the task's result: what fails is logged, and the server says the machine's last known figures
    try {
      // (the commands of this moment, not of when the reading comes back)
      const callIds = [...new Set([...(l.ran ?? []), ...[...l.tools].filter(([, tool]) => tool.shell).map(([id]) => id)])];
      const reading = await readMachine();
      l.ran = (l.ran ?? []).filter((id) => !callIds.includes(id));
      const r = addReading(t.health ?? null, reading, callIds, now());
      t.health = r.kept;
      save(t);
      if (r.killed || l.healthAt === undefined || now() - l.healthAt >= HEALTH_EVERY_MS) {
        l.healthAt = now();
        core.health({ ...ids(t), health: r.health });
      }
      return r.health;
    } catch (e) {
      log(`task ${t.key}: the machine can't be read: ${clean(e)}`);
      return null;
    }
  }

  async function engineCheck() {
    if (await engine.alive()) {
      if (silentSince !== null) log("the engine answers again");
      silentSince = null;
      misses = 0;
      return;
    }
    // a process that is there may only be starved (a machine short of memory): it is given time, not taken for dead
    if (engine.running()) {
      misses = 0;
      if (silentSince === null) {
        silentSince = now();
        log("the engine does not answer, but its process is there: its tasks are kept");
      }
      if (now() - silentSince < SILENT_MS) return;
      await engine.kill(); // before another is started: two must never run together
      log(`the engine gave no answer for ${SILENT_MS / 60_000} minutes and was ended: its running tasks are cut off, and it is started again`);
    } else {
      if (++misses < 3) return;
      log("the engine is gone: its running tasks are cut off, and it is started again");
    }
    misses = 0;
    silentSince = null;
    for (const key of Object.keys(core.jobs())) {
      if (tasks.has(key)) engineWasLost(tasks.get(key));
      await report(key, "opencodeLost");
    }
    await startEngine();
  }

  async function tickNow() {
    await engineCheck();
    const jobs = core.jobs();
    for (const t of [...tasks.values()]) {
      const state = jobs[t.key]?.status;
      if (["preparing", "launching", "running", "pausing", "stopping"].includes(state)) await health(t);
      if ((state === "preparing" || state === "launching") && now() >= ceilingAt(t)) await report(t.key, "limit", { which: "ceiling" });
      else if (state === "running") {
        await judge(t.key);
        if (jobOf(t.key)?.status === "running") await progress(t);
      }
      if (t.leftUntil && now() >= t.leftUntil) {
        await stopEverything(t);
        t.leftUntil = null;
        save(t);
      }
      if (!state && !t.leftUntil && touched.has(t.key)) {
        tasks.delete(t.key);
        live.delete(t.key);
        rmSync(taskFile(t.key), { force: true });
      }
    }
  }
  /** Looks at everything once: limits, waits, the engine. Runs by itself every `tickMs` once there is something to do. */
  const tick = () => track(queued("tick", tickNow), "tick");

  function startTicking() {
    if (ticker || closed) return;
    ticker = setInterval(() => void tick(), tickMs);
    ticker.unref?.();
  }
  function close() {
    closed = true;
    clearInterval(ticker);
    for (const timer of timers) clearTimeout(timer);
  }

  // commands a failed task left running are ended on time also when nothing else is asked of this daemon
  if ([...tasks.values()].some((t) => t.leftUntil)) startTicking();

  return { perform, onEvent, flush, conversationOf, publishDelivery, tick, close };
}
