// The runner's branches the real engine can't easily be made to take (runner.e2e.mjs covers it on the real one): the real worker and
// coordinator cores and real git, with a fake engine and a moved clock.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { joinRecords } from "../shared/workerProtocol/index.mjs";
import { createEngine } from "./engine.mjs";
import { startWorker } from "./index.mjs";
import { createRunner, recordSetup } from "./runner.mjs";
import { createSecretFiles } from "./secrets.mjs";
import { commit, git as gitIn, makeRemote, startTestServer, writeEnroll } from "./testServer.mjs";
import { createStack, makeGit, makeRepos } from "./testStack.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const MARKER = "MARKER-SECRET";

/** The few matchers these tests use, on node:assert. `toMatchObject`: the named keys, and arrays of the same length. */
function match(actual, expected) {
  if (!expected || typeof expected !== "object" || expected instanceof RegExp) return assert.deepEqual(actual, expected);
  if (Array.isArray(expected)) assert.equal(actual?.length, expected.length);
  else assert.ok(actual && typeof actual === "object", `${actual} is not an object`);
  for (const key of Object.keys(expected)) match(actual[key], expected[key]);
}
function expect(actual) {
  return {
    toBe: (v) => assert.equal(actual, v),
    toEqual: (v) => assert.deepEqual(actual, v),
    toMatchObject: (v) => match(actual, v),
    toContain: (v) => assert.ok(actual.includes(v), `${JSON.stringify(actual)} does not contain ${v}`),
    toHaveLength: (n) => assert.equal(actual.length, n),
    toMatch: (re) => assert.match(actual, re),
    toThrow: () => assert.throws(actual),
    not: {
      toContain: (v) => assert.ok(!actual.includes(v), `${JSON.stringify(actual)} contains ${v}`),
      toThrow: () => assert.doesNotThrow(actual),
    },
    rejects: { toThrow: (part) => assert.rejects(actual, (e) => e.message.includes(part)) },
  };
}

/** Sessions with a turn the test ends by hand. */
function fakeEngine(now) {
  const { facts } = createEngine({ binary: "none", env: { HOME: "/nonexistent" }, cwd: "/nonexistent", logFile: "/nonexistent/log" });
  const sessions = new Map();
  const e = {
    info: { version: "2.0.30", records: "opencode-2.0" },
    facts,
    sessions,
    unreadable: false,
    stoppedIds: [],
    answered: 0,
    prompts: [],
    answers: [],
    pending: [],
    listeners: new Set(),
    emit: (event) => e.listeners.forEach((fn) => fn(event)),
    subscribe: (fn) => {
      e.listeners.add(fn);
      return { stop: () => e.listeners.delete(fn) };
    },
    async alive() {
      return true;
    },
    running: () => false, // is its process there, asked when it does not answer
    async kill() {},
    async start() {},
    logFile: "/var/log/engine.log",
    parents: new Map(), // subagent session → its parent
    reaped: [],
    async reapOrphans(ids) {
      e.reaped.push(ids);
      return 0;
    },
    async session(sid) {
      return { parentId: e.parents.get(sid) ?? null, title: "review", agent: "general" };
    },
    async createSession({ id }) {
      if (!sessions.has(id)) sessions.set(id, { records: [], active: false, outcome: null, idle: null, commands: [] });
      return id;
    },
    async prompt(sid, { id, parts }) {
      const s = sessions.get(sid);
      e.prompts.push({ sid, id, text: parts[0].text, parts });
      if (s.records.some((r) => r.id === id)) return;
      s.records.push({ id, type: "user", text: parts[0].text });
      s.active = true;
    },
    /** The turn of `sid` ends with a message. */
    reply(sid, text, outcome = "succeeded", extra = {}) {
      const s = sessions.get(sid);
      const id = `msg_a${++e.answered}`; // unique across sessions, as the engine's are
      s.records.push({ id, type: "assistant", time: { created: now(), completed: now() }, model: { providerID: "p", id: "m" }, tokens: { input: 10, output: 5, reasoning: 7, cache: { read: 1, write: 2 } }, content: [{ type: "text", text }], ...extra });
      Object.assign(s, { active: false, outcome, idle: now() });
      e.emit({ kind: "status", state: outcome === "failed" ? "error" : "idle", outcome, sessionId: sid, raw: { type: `session.execution.${outcome}` } });
    },
    async records(sid, { after = -1 } = {}) {
      return sessions.get(sid).records.map((record, seq) => ({ seq, record: structuredClone(record) })).slice(after + 1);
    },
    async state(sid) {
      const s = sessions.get(sid);
      const below = [...e.parents].filter(([, p]) => p === sid).map(([child]) => child);
      return { sessions: [sid, ...below], active: [sid, ...below].some((id) => sessions.get(id).active), turnEnd: s.outcome, idleSince: s.idle, inbox: 0, directory: "/w" };
    },
    async commands(sid) {
      if (e.unreadable) throw new Error("list failed");
      return sessions.get(sid).commands.map((c) => ({ ...c }));
    },
    async stopCommand(id) {
      e.stoppedIds.push(id);
      for (const s of sessions.values()) s.commands = s.commands.filter((c) => c.id !== id);
    },
    async abort(sid) {
      const s = sessions.get(sid);
      if (s.active) Object.assign(s, { active: false, outcome: "interrupted", idle: now() });
    },
    async answer(sid, askId, value) {
      e.answers.push({ askId, value });
    },
    async asks(sid) {
      return e.pending.filter((a) => (a.sid ?? sid) === sid);
    },
  };
  return e;
}

let root, repos, git, stack, engine, logs, fetched, restarts, said, secretCalls, secretsDown, secretsStuck, secretsReal, machine;
const SID = (id) => `ses_${id.padEnd(26, "0")}`;
const command = (id, text = "npm test") => ({ id, command: text, startedAt: stack.now() });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "manta-runner-"));
  repos = makeRepos(root);
  git = makeGit(root, repos);
  engine = fakeEngine(() => stack.now());
  logs = [];
  fetched = [];
  restarts = 0;
  said = [];
  secretCalls = [];
  secretsDown = false;
  secretsStuck = false;
  secretsReal = null;
  // when each was asked, against what the run had done by then
  const note = (what) => secretCalls.push([what, engine.sessions.size, stack.results.size]);
  const secrets = { bring: async (run, options) => { note("bring"); if (secretsReal) return secretsReal.bring(run, options); if (secretsDown) throw new Error("this task's secrets could not be fetched (HTTP 502)"); }, clear: async () => { note("clear"); if (secretsStuck) throw new Error("permission denied"); } };
  machine = { kills: 0, memoryBytes: 10 };
  const readMachine = async () => ({ size: { cpus: 2, memoryBytes: 100, diskBytes: 100 }, shared: false, now: { memoryBytes: machine.memoryBytes, cpuPercent: 5, diskBytes: 1 }, kills: machine.kills });
  const startEngine = async () => {
    restarts++;
    engine.started?.();
  };
  const sendLog = async (a) => logs.push({ ...a, finished: stack.results.has(a.jobId) });
  const fetchAttachment = async (a) => {
    fetched.push(a);
    return join(root, `attached ${a.sha256}`);
  };
  stack = createStack({ engine, git, repos, root, subscribe: engine.subscribe, runnerOptions: { tickMs: 100, stopGiveUpMs: 500, settleMs: 20, quietMs: 20, progressMs: 0, sendLog, fetchAttachment, startEngine, secrets, readMachine, log: (m) => said.push(m) } });
  await stack.startDaemon();
});
afterEach(async () => {
  stack.close();
  await rm(root, { recursive: true, force: true });
});

/** A task whose turn is running. */
async function running(id, opts) {
  stack.submit(id, `do ${id}`, opts);
  await stack.until(() => stack.jobState(id) === "running" && engine.sessions.get(SID(id))?.active, 10_000, `${id} to run`);
  return engine.sessions.get(SID(id));
}
const settleTime = () => new Promise((r) => setTimeout(r, 400));

describe("secret files", () => {
  it("are cleared first, brought before the engine starts on the task, and gone before the result is sent", async () => {
    await running("keys");
    expect(secretCalls).toEqual([["clear", 0, 0], ["bring", 0, 0]]);
    engine.reply(SID("keys"), "all done");
    await stack.result("keys", 10_000);
    expect(secretCalls.at(-1)).toEqual(["clear", 1, 0]);
  });

  it("that can't be fetched fail the round: the engine never starts on it without them", async () => {
    secretsDown = true;
    stack.submit("nokeys", "do it");
    const r = await stack.result("nokeys", 10_000);
    assert.equal(r.outcome, "failed");
    assert.match(r.endReason, /secrets could not be fetched/);
    assert.equal(engine.prompts.length, 0);
  });

  it("whose fetch stalls fail the round at the limit: the engine gets no prompt", async () => {
    const api = (_path, { signal } = {}) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    secretsReal = createSecretFiles({ api, home: root, retryForMs: 200 });
    stack.submit("slowkeys", "do it");
    const r = await stack.result("slowkeys", 5_000);
    assert.equal(r.outcome, "failed");
    assert.match(r.endReason, /secrets could not be fetched \(no answer in time\)/);
    assert.equal(engine.prompts.length, 0);
  });

  it("are gone when the task is stopped", async () => {
    await running("stopped");
    stack.coordinator.command("stopped:1", "stop");
    await stack.result("stopped", 10_000);
    expect(secretCalls.at(-1)[0]).toBe("clear");
  });
});

describe("the machine's health", () => {
  const sleepShort = () => new Promise((r) => setTimeout(r, 1300));
  const shell = (kind, callId) => engine.emit({ kind, callId, sessionId: SID("health"), input: { command: "npm test" } });

  it("goes at the first reading, then at once after a memory kill, with the command that was running; the result carries the last", async () => {
    await running("health");
    await stack.until(() => stack.healths.length === 1, 10_000, "the first reading");
    machine.memoryBytes = 90;
    await sleepShort();
    expect(stack.healths).toHaveLength(1); // a high reading is not news: the next one is due in a minute
    shell("toolStarted", "call_1");
    machine.kills = 1;
    shell("toolEnded", "call_1");
    await stack.until(() => stack.healths.length === 2, 10_000, "the kill");
    expect(stack.healths[1].kills.count).toBe(1);
    expect(stack.healths[1].kills.calls.map((c) => c.callIds)).toEqual([["call_1"]]);
    stack.advance(61_000);
    await stack.until(() => stack.healths.length === 3, 10_000, "the minute");
    machine.memoryBytes = 20;
    engine.reply(SID("health"), "done");
    const r = await stack.result("health", 10_000);
    expect(r.machine).toMatchObject({ v: 1, now: { memoryBytes: 20 }, peak: { memoryBytes: 90 }, kills: { count: 1 } });
  });

  it("pins a kill on the command that ended with it, not on the next one started before the 5 s reading", async () => {
    await running("health");
    await stack.until(() => stack.healths.length === 1, 10_000, "the first reading");
    shell("toolStarted", "call_1");
    machine.kills = 1;
    shell("toolEnded", "call_1");
    await new Promise((r) => setImmediate(r));
    shell("toolStarted", "call_2");
    await stack.until(() => stack.healths.length === 2, 10_000, "the kill");
    expect(stack.healths[1].kills.calls.map((c) => c.callIds)).toEqual([["call_1"]]);
  });

  it("keeps its peaks and the kill counter's start over a daemon restart, and a follow-up starts new ones", async () => {
    machine.kills = 4;
    machine.memoryBytes = 70;
    await running("health");
    await stack.until(() => stack.healths.length === 1, 10_000, "the first reading");
    stack.killDaemon();
    machine.memoryBytes = 30;
    machine.kills = 5;
    await stack.startDaemon();
    engine.reply(SID("health"), "done");
    const first = await stack.result("health", 10_000);
    expect(first.machine).toMatchObject({ peak: { memoryBytes: 70 }, kills: { count: 1 } });
    stack.submit("health", "again", { attempt: 2 });
    await stack.until(() => engine.prompts.length === 2, 10_000, "the second round");
    engine.reply(SID("health"), "done again");
    const second = await stack.until(() => stack.results.get("health")?.attempt === 2 && stack.results.get("health"), 10_000, "the second result");
    expect(second.machine).toMatchObject({ peak: { memoryBytes: 30 }, kills: { count: 0 } });
  });
});

describe("the end of a turn", () => {
  it("ends the task with the last message, and reports reasoning tokens on their own", async () => {
    await running("plain");
    engine.reply(SID("plain"), "all done");
    const r = await stack.result("plain", 10_000);
    expect(r).toMatchObject({ outcome: "done", endCode: "completed", resultText: "all done", git: { delivered: true, commits: 0 } });
    expect(stack.store.usage()).toMatchObject([{ usageSeq: 1, model: "p/m", tokens: { input: 10, output: 5, reasoning: 7, cacheRead: 1, cacheWrite: 2 } }]);
  });

  it("nudges once, 30 s after the commands vanished without a wake, then ends with the next message", async () => {
    const s = await running("nudge");
    s.commands = [command("sh_1")];
    engine.reply(SID("nudge"), "waiting for tests");
    await settleTime();
    s.commands = [];
    await settleTime();
    expect(engine.prompts).toHaveLength(1);
    stack.advance(31_000);
    await stack.until(() => engine.prompts.length === 2, 10_000, "the nudge");
    expect(engine.prompts[1].text).toContain("- npm test");
    await settleTime();
    expect(engine.prompts).toHaveLength(2);
    engine.reply(SID("nudge"), "they had passed");
    expect((await stack.result("nudge", 10_000)).resultText).toBe("they had passed");
  });

  it("asks a task to look at a command that still runs after 15 minutes, once, and stops nothing", async () => {
    const s = await running("look");
    s.commands = [command("sh_1")];
    engine.reply(SID("look"), "waiting for tests");
    await settleTime();
    stack.advance(15 * 60_000 + 1000);
    await stack.until(() => engine.prompts.length === 2, 10_000, "the question");
    expect(engine.prompts[1].text).toContain("- npm test");
    await settleTime();
    expect(engine.prompts).toHaveLength(2);
    expect(s.commands).toHaveLength(1);
    s.commands = [];
    engine.reply(SID("look"), "it was stuck: stopped it");
    expect((await stack.result("look", 10_000)).resultText).toBe("it was stuck: stopped it");
  });

  it("holds while the command list can't be read, and says so when it still can't at the hour", async () => {
    await running("blind");
    engine.unreadable = true;
    engine.reply(SID("blind"), "maybe done");
    await settleTime();
    expect(stack.results.size).toBe(0);
    stack.advance(HOUR + MIN);
    await stack.until(() => stack.jobState("blind") === "finishing", 10_000, "the end");
    engine.unreadable = false; // stopping what may still run needs the list again
    expect((await stack.result("blind", 10_000)).resultText).toBe("maybe done\n\nCouldn't check for commands still running");
  });

  it("ends a failed turn at once and stops what it left running an hour later", async () => {
    const s = await running("failed");
    s.commands = [command("sh_1", `TOKEN=${MARKER} serve`)];
    engine.reply(SID("failed"), "", "failed", { error: { type: "provider.invalid-request", message: `no: Authorization: Bearer ${MARKER}` } });
    const r = await stack.result("failed", 10_000);
    expect(r).toMatchObject({ outcome: "failed", endCode: "agent-failed" });
    expect(r.endReason).toContain("provider.invalid-request");
    expect(r.endReason).not.toContain(MARKER);
    expect(engine.stoppedIds).toEqual([]);
    stack.advance(HOUR + MIN);
    await stack.until(() => engine.stoppedIds.includes("sh_1"), 10_000, "the late stop");
  });

  it("is not taken when a message came in while it was being looked at", async () => {
    await running("late");
    const read = engine.state;
    let sent = false;
    engine.state = async (sid) => {
      const seen = await read(sid); // the turn has ended, nothing is waiting: by this look the task is over
      if (!sent && seen.turnEnd) {
        sent = true;
        stack.coordinator.conv("conv-late", "prompt", { messageId: "msg_more", parts: [{ type: "text", text: "one more" }] });
        await stack.until(() => engine.prompts.length === 2, 5000, "the message");
      }
      return seen;
    };
    engine.reply(SID("late"), "first answer");
    await stack.until(() => sent && engine.prompts.length === 2, 10_000, "the message");
    await settleTime();
    expect(stack.results.size).toBe(0);
    engine.reply(SID("late"), "second answer");
    expect((await stack.result("late", 10_000)).resultText).toBe("second answer");
  });
});

describe("the wake at the hour", () => {
  const LINE = /\n\nStopped after waiting for it: `npm test`/;
  /** A task whose turn ended with a command running, its hour just over, and the wake taken by the engine. */
  async function woken(id) {
    const s = await running(id);
    s.commands = [command("sh_1")];
    engine.reply(SID(id), "waiting for tests");
    await settleTime();
    stack.advance(HOUR + MIN);
    await stack.until(() => engine.prompts.length === 2 && s.active, 10_000, "the wake");
    return s;
  }

  it("stops the commands, tells the task once, and delivers what it commits then, with the line", async () => {
    await woken("wake");
    expect(engine.stoppedIds).toEqual(["sh_1"]);
    expect(engine.prompts[1].text).toContain("- npm test");
    expect(engine.prompts[1].text).toContain("Commit your work now");
    await settleTime();
    expect(engine.prompts).toHaveLength(2);
    const head = commit(join(root, "work", "wake.1"), "fix.txt", "fixed\n");
    engine.reply(SID("wake"), "committed; the tests are unverified");
    const r = await stack.result("wake", 10_000);
    expect(r).toMatchObject({ outcome: "done", endCode: "completed", git: { delivered: true, headSha: head, commits: 1 } });
    expect(r.resultText).toMatch(/^committed; the tests are unverified\n\nStopped after waiting for it: `npm test`/);
  });

  it("gives no second hour to a command the last turn starts: it ends at once, and that one is stopped and named", async () => {
    const s = await woken("again");
    s.commands = [command("sh_2", "sleep 9000")];
    engine.reply(SID("again"), "committed");
    const r = await stack.result("again", 10_000);
    expect(r.resultText).toMatch(/Stopped after waiting for it: `npm test`[^\n]*`sleep 9000`/);
    expect(engine.stoppedIds).toEqual(["sh_1", "sh_2"]);
    expect(engine.prompts).toHaveLength(2);
  });

  it("that no turn answers ends the task done with its last message, after the grace", async () => {
    const s = await running("mute");
    s.commands = [command("sh_1")];
    engine.reply(SID("mute"), "waiting for tests");
    // as the real engine: removing a command wakes its session, and that turn is then interrupted
    const stopCommand = engine.stopCommand;
    engine.stopCommand = async (id) => {
      s.active = true;
      return stopCommand(id);
    };
    const prompt = engine.prompt;
    engine.prompt = async (sid, message) => void engine.prompts.push({ sid, id: message.id }); // taken, but no turn starts
    await settleTime();
    stack.advance(HOUR + MIN);
    await stack.until(() => engine.prompts.length === 2, 10_000, "the wake");
    await settleTime();
    expect(stack.results.size).toBe(0);
    stack.advance(6 * MIN);
    const r = await stack.result("mute", 10_000);
    expect(r).toMatchObject({ outcome: "done", endCode: "completed" });
    expect(r.resultText).toMatch(LINE);
    expect(r.resultText.startsWith("waiting for tests")).toBe(true);
    engine.prompt = prompt;
  });

  it("is not sent while the commands can't be stopped: tried again, and sent once they are", async () => {
    const s = await running("stuck");
    s.commands = [command("sh_1")];
    const { stopCommand } = engine;
    engine.stopCommand = async () => {
      throw new Error("removal failed");
    };
    engine.reply(SID("stuck"), "waiting for tests");
    await settleTime();
    stack.advance(HOUR + MIN);
    await stack.until(() => said.some((m) => m.includes("gave up stopping")), 10_000, "the stop to be given up");
    expect(engine.prompts).toHaveLength(1);
    engine.stopCommand = stopCommand;
    await stack.until(() => engine.prompts.length === 2, 10_000, "the wake");
    expect(s.commands).toEqual([]);
  });

  it("is never sent for commands that can't be stopped: after the grace the task ends done with its last message", async () => {
    const s = await running("held");
    s.commands = [command("sh_1")];
    engine.stopCommand = async () => {
      throw new Error("removal failed");
    };
    engine.reply(SID("held"), "waiting for tests");
    await settleTime();
    stack.advance(HOUR + MIN);
    await stack.until(() => said.some((m) => m.includes("gave up stopping")), 10_000, "the stop to be given up");
    stack.advance(6 * MIN);
    const r = await stack.result("held", 10_000);
    expect(r).toMatchObject({ outcome: "done", endCode: "completed" });
    expect(r.resultText.startsWith("waiting for tests")).toBe(true);
    expect(engine.prompts).toHaveLength(1);
  });

  it("keeps the earlier report and the line when the last turn fails, as a failure", async () => {
    await woken("broke");
    engine.reply(SID("broke"), "", "failed", { error: { type: "provider.unknown", message: "overloaded" } });
    const r = await stack.result("broke", 10_000);
    expect(r).toMatchObject({ outcome: "failed", endCode: "agent-failed", stoppedCommands: [{ command: "npm test" }] });
    expect(r.resultText).toMatch(/^waiting for tests\n\nStopped after waiting for it: `npm test`/);
  });

  it("is not sent again by a daemon started again during the last turn, which waits no other hour", async () => {
    const s = await woken("restart");
    stack.killDaemon();
    await stack.startDaemon();
    await settleTime();
    expect(engine.prompts).toHaveLength(2);
    s.commands = [command("sh_2", "sleep 9000")];
    engine.reply(SID("restart"), "committed");
    expect((await stack.result("restart", 10_000)).resultText).toMatch(/^committed\n\nStopped after waiting for it/);
    expect(engine.prompts).toHaveLength(2);
  });
});

describe("publishing", () => {
  const work = (file) => {
    const path = join(root, "work", "pub.1");
    writeFileSync(join(path, file), "x\n");
    for (const args of [["add", file], ["commit", "-qm", file]]) execFileSync("git", ["-C", path, ...args]);
    return execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  };

  it("has a commit made just before on the box when it returns", async () => {
    await running("pub");
    const head = work("last.txt");
    await stack.daemon().runner.publishDelivery("conv-pub");
    expect(git.head("task/pub")).toBe(head);
  });

  it("fails when the commits can't be delivered", async () => {
    await running("pub");
    work("last.txt");
    git.failures = 1;
    await expect(stack.daemon().runner.publishDelivery("conv-pub")).rejects.toThrow("upload failed");
  });
});

describe("limits on the machine", () => {
  it("stops a silent turn after 15 minutes", async () => {
    await running("silent");
    stack.advance(16 * MIN);
    expect((await stack.result("silent", 10_000)).endCode).toBe("stalled");
  });

  it("counts a running command as progress for as long as its own timeout", async () => {
    await running("long");
    engine.emit({ kind: "toolStarted", sessionId: SID("long"), callId: "c1", input: { command: "npm test", timeout: 30 * MIN }, raw: null });
    stack.advance(16 * MIN);
    await settleTime();
    expect(stack.results.size).toBe(0);
    stack.advance(20 * MIN);
    expect((await stack.result("long", 10_000)).endCode).toBe("stalled");
  });

  it("given more time while it runs, is not ended at its first limit", async () => {
    await running("longer", { limits: { ceilingMs: HOUR, stallMs: 8 * HOUR } });
    expect(stack.coordinator.limits("longer:1", { ceilingMs: 2 * HOUR })).toBe(true);
    await settleTime();
    stack.advance(HOUR + MIN);
    await settleTime();
    expect(stack.jobState("longer")).toBe("running");
    stack.advance(HOUR);
    expect((await stack.result("longer", 10_000)).endCode).toBe("time-limit");
  });

  it("ends a working task at its time limit, with its commands, named", async () => {
    const s = await running("slow", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    s.commands = [command("sh_1", "sleep 9999")];
    stack.advance(HOUR + MIN);
    const r = await stack.result("slow", 10_000);
    expect(r).toMatchObject({ outcome: "timed_out", endCode: "time-limit", stoppedCommands: [{ id: "sh_1", command: "sleep 9999" }] });
    expect(engine.stoppedIds).toEqual(["sh_1"]);
  });
});

describe("the token limit", () => {
  // the reply's step: input 10, output 5, reasoning 7, cache writes 2 = 24; what is read from the cache does not count
  const step = { tokens: { input: 10, output: 5, reasoning: 7, cache: { read: 5_000_000, write: 2 } } };

  it("does not count what was read from the cache", async () => {
    await running("cached", { limits: { maxTokens: 24 } });
    engine.reply(SID("cached"), "done", "succeeded", step);
    expect((await stack.result("cached", 10_000)).endCode).toBe("completed");
  });

  it("ends a task that used more than it may", async () => {
    await running("over", { limits: { maxTokens: 23 } });
    engine.reply(SID("over"), "done", "succeeded", step);
    expect((await stack.result("over", 10_000)).endCode).toBe("token-limit");
  });
});

describe("a dead engine", () => {
  it("is started again through the daemon, which also listens to it anew, and its task is cut off", async () => {
    await running("dead");
    let ownStarts = 0;
    engine.start = async () => void ownStarts++;
    engine.alive = async () => restarts > 0;
    expect((await stack.result("dead", 10_000)).endCode).toBe("engine-lost");
    await stack.until(() => restarts === 1, 10_000, "the restart");
    expect(ownStarts).toBe(0);
  });

  it("is waited for before the cut-off task's conversation is read, which is then complete", async () => {
    await running("cut");
    let backAt = null;
    const up = () => backAt !== null && Date.now() >= backAt;
    engine.alive = async () => {
      if (restarts > 0) backAt ??= Date.now() + 500; // it takes a moment to answer
      return up();
    };
    for (const name of ["state", "records"]) {
      const real = engine[name];
      engine[name] = async (...args) => {
        if (!up()) throw new Error("the engine is dead");
        return real(...args);
      };
    }
    const r = await stack.result("cut", 10_000);
    expect(r).toMatchObject({ endCode: "engine-lost", complete: true });
  });
});

describe("an engine that is there but does not answer", () => {
  let answers, checks;
  beforeEach(async () => {
    await running("slow");
    answers = false;
    checks = 0;
    engine.alive = async () => (checks++, answers);
    engine.running = () => true;
  });
  /** `n` more looks at the engine have been made. */
  const looks = async (n = 5) => {
    const from = checks;
    await stack.until(() => checks >= from + n, 10_000, "the checks");
  };
  const about = () => said.filter((m) => m.includes("answer"));

  it("keeps its task through many checks, says so once, and says once that it answers again", async () => {
    await looks();
    expect(stack.jobState("slow")).toBe("running");
    expect(restarts).toBe(0);
    expect(about()).toHaveLength(1);
    answers = true;
    await looks();
    expect(about()).toHaveLength(2);
    engine.reply(SID("slow"), "all done");
    expect(await stack.result("slow", 10_000)).toMatchObject({ outcome: "done", resultText: "all done" });
    expect(restarts).toBe(0);
  });

  it("counts the 10 minutes anew after one answer", async () => {
    await looks();
    stack.advance(9 * MIN);
    await looks();
    answers = true;
    await looks();
    answers = false;
    await looks();
    stack.advance(2 * MIN);
    await looks();
    expect(stack.jobState("slow")).toBe("running");
    expect(restarts).toBe(0);
  });

  it("is lost after 10 minutes: the old one is ended first, then one is started", async () => {
    const order = [];
    engine.kill = async () => {
      await new Promise((r) => setTimeout(r, 100)); // ending it takes a moment
      order.push("ended");
      answers = true; // what comes next is the new one
    };
    engine.started = () => order.push("started");
    await looks();
    stack.advance(9 * MIN);
    await looks();
    expect(order).toEqual([]);
    stack.advance(2 * MIN);
    expect((await stack.result("slow", 10_000)).endCode).toBe("engine-lost");
    expect(order).toEqual(["ended", "started"]);
  });
});

describe("while it runs", () => {
  it("says what it waits for", async () => {
    const s = await running("waits");
    s.commands = [command("sh_1")];
    engine.reply(SID("waits"), "waiting");
    await stack.until(() => stack.progress.some((p) => p.waiting?.[0]?.command === "npm test"), 10_000, "the waiting command");
    expect(stack.results.size).toBe(0);
  });

  it("passes a question on once and its answer back", async () => {
    await running("ask");
    engine.pending = [{ askId: "frm_1", kind: "question", body: { title: "Fruit?" } }];
    engine.emit({ kind: "ask", sessionId: SID("ask"), raw: null });
    engine.emit({ kind: "ask", sessionId: SID("ask"), raw: null });
    await stack.until(() => stack.asks.length, 10_000, "the question");
    await settleTime();
    expect(stack.asks).toHaveLength(1);
    stack.coordinator.conv("conv-ask", "answer", { askId: "frm_1", answer: { q0: "Apple" } });
    await stack.until(() => engine.answers.length, 10_000, "the answer");
    expect(engine.answers).toEqual([{ askId: "frm_1", value: { q0: "Apple" } }]);
  });

  it("gives the engine a stop after the messages said before it, and before those said after it", async () => {
    await running("order");
    const order = [];
    const { prompt, abort } = engine;
    engine.prompt = async (sid, message) => {
      if (message.id === "msg_before") await new Promise((r) => setTimeout(r, 300)); // still on its way when the stop arrives
      order.push(message.id);
      return prompt(sid, message);
    };
    engine.abort = async (sid) => (order.push("stop"), abort(sid));
    const say = (messageId) => stack.coordinator.conv("conv-order", "prompt", { messageId, parts: [{ type: "text", text: messageId }] });
    say("msg_before");
    stack.coordinator.conv("conv-order", "abort");
    say("msg_after");
    await stack.until(() => order.length === 3, 10_000, "all three");
    expect(order).toEqual(["msg_before", "stop", "msg_after"]);
  });

  it("reports a stop of a conversation with no running turn as over, so it can't stop a later message", async () => {
    const s = await running("quiet");
    s.commands = [command("sh_1")]; // the turn is over, the task waits for this
    engine.reply(SID("quiet"), "waiting");
    await stack.until(() => stack.statuses.some((x) => x.convId === "conv-quiet" && x.state === "idle"), 10_000, "the turn's end");
    stack.coordinator.conv("conv-quiet", "abort");
    expect(stack.store.getConv("conv-quiet").conv.stop).toBe(true);
    await stack.until(() => !stack.store.getConv("conv-quiet").conv.stop, 10_000, "the stop to be settled");
  });

  it("measures a step's first output from when the engine began waiting for the model", async () => {
    await running("first");
    const { normalise } = createEngine({ binary: "none", env: { HOME: "/nonexistent" }, cwd: "/nonexistent", logFile: "/nonexistent/log" });
    const emit = (type, at, data = {}) => engine.emit(normalise({ type, created: at, data: { sessionID: SID("first"), ...data } }));
    // the order the pinned engine says it in, with a model that takes 3 s each time (evidence: owner-review/first-output.mjs)
    emit("session.execution.started", 1000);
    emit("session.inbox.delivered", 1030);
    emit("session.step.started", 4090, { assistantMessageID: "msg_1" });
    emit("session.tool.input.started", 4100, { assistantMessageID: "msg_1" });
    emit("session.step.ended", 4300, { assistantMessageID: "msg_1" });
    emit("session.step.started", 7350, { assistantMessageID: "msg_2" });
    emit("session.text.delta", 7360, { assistantMessageID: "msg_2" });
    const waits = () => stack.statuses.filter((x) => x.detail?.firstOutput).map((x) => x.detail.firstOutput.ms);
    await stack.until(() => waits().length === 2, 10_000, "both waits");
    expect(waits()).toEqual([3070, 3060]);
  });

  it("keeps a retried model step visible", async () => {
    await running("retry");
    engine.emit({ kind: "retry", sessionId: SID("retry"), messageId: "msg_x", attempt: 2, error: { type: "provider.internal", status: 529 }, raw: null });
    await stack.until(() => stack.statuses.some((x) => x.state === "retry"), 10_000, "the retry");
    expect(stack.statuses.find((x) => x.state === "retry").detail).toEqual({ messageId: "msg_x", attempt: 2, error: { type: "provider.internal", status: 529 } });
  });
});

describe("delivery and preparation", () => {
  it("tries three times with the link up, then reports the commits as not delivered", async () => {
    await running("keep");
    const path = join(root, "work", "keep.1");
    writeFileSync(join(path, "a.txt"), "a");
    execFileSync("git", ["-C", path, "add", "-A"]);
    execFileSync("git", ["-C", path, "commit", "-qm", "a"]);
    git.failures = 5;
    engine.reply(SID("keep"), "done");
    const r = await stack.result("keep", 15_000);
    expect(r.git).toMatchObject({ delivered: false, commits: 1 });
    expect(r.git.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git.failures).toBe(2);
  });

  /** A task whose finished turn left one commit, with a link that says nothing any more without having noticed. */
  async function cutSilently(id) {
    await running(id);
    const path = join(root, "work", `${id}.1`);
    writeFileSync(join(path, "a.txt"), "a");
    execFileSync("git", ["-C", path, "add", "-A"]);
    execFileSync("git", ["-C", path, "commit", "-qm", "a"]);
    git.failures = Infinity;
    stack.silence(true);
    engine.reply(SID(id), "done");
  }

  it("does not count attempts the server can't be heard after, also before the link has noticed", async () => {
    await cutSilently("silent");
    await new Promise((r) => setTimeout(r, 4000)); // three counted tries are over in 3 s
    git.failures = 0;
    stack.silence(false);
    stack.redial();
    const r = await stack.result("silent", 15_000);
    expect(r.git).toMatchObject({ delivered: true, commits: 1 });
    expect(git.head("task/silent")).toBe(r.git.headSha);
    expect(stack.deliveries.length).toBe(1);
  });

  it("stops waiting for the link when the coordinator gives up on the machine, and reports the commits as not delivered", async () => {
    await cutSilently("gone");
    await settleTime();
    stack.advance(4 * HOUR + 31 * MIN); // the time limit and the coordinator's 30 minutes
    await new Promise((r) => setTimeout(r, 1000));
    git.failures = 0; // a wait still going would send them now
    stack.silence(false);
    stack.redial();
    const r = await stack.result("gone", 15_000);
    expect(r.git).toMatchObject({ delivered: false, commits: 1 });
  });

  it("runs the setup command only when the lock file differs from what was set up", async () => {
    const setup = "echo ran >> ../setup-runs";
    const path = join(root, "work", "warm.1");
    await git.checkout({ jobId: "warm", attempt: 1, workdir: { branch: "task/warm", baseSha: repos.baseSha } });
    await recordSetup(path, setup); // what the snapshot does after installing
    await running("warm", { setup });
    expect(() => execFileSync("cat", [join(root, "work", "setup-runs")], { stdio: "ignore" })).toThrow();
    await running("cold", { setup });
    expect(execFileSync("cat", [join(root, "work", "setup-runs")], { encoding: "utf8" })).toBe("ran\n");
  });
});

describe("the setup command's environment", () => {
  it("has the worker's own variables, the ones its service read from the recipe's file included", async () => {
    process.env.RECIPE_URL = "postgres://a:p&$x=1@localhost/db";
    try {
      await running("envy", { setup: 'printf %s "$RECIPE_URL" > ../recipe-url' });
      expect(readFileSync(join(root, "work", "recipe-url"), "utf8")).toBe("postgres://a:p&$x=1@localhost/db");
    } finally {
      delete process.env.RECIPE_URL;
    }
  });
});

describe("an install that fails at a task's start", () => {
  // as a server's setup says it (`scripts/worker/server/workspace.mjs`): the command goes on, and leaves the file the worker named
  const failing = 'echo ran >> ../failed-runs; false || : > "$MANTA_SETUP_FAILED"';

  it("is told to the agent in its first message, and the task still runs", async () => {
    await running("nopkg", { setup: failing });
    expect(engine.prompts[0].text).toMatch(/packages did not install when this task started/);
    expect(engine.prompts[0].text.match(/Note from Manta/g)).toHaveLength(1);
  });

  it("is not said when the install worked", async () => {
    await running("pkg", { setup: "true" });
    expect(engine.prompts[0].text.includes("Note from Manta")).toBe(false);
  });
});

describe("saved work of an earlier round", () => {
  for (const [restored, said] of [["applied", /are back in this folder, still uncommitted/], ["moved", /could not be restored here\./], ["failed", /could not be restored here\./], ["there", null], [undefined, null]]) {
    it(`is said in the first message: ${restored ?? "none offered"}`, async () => {
      const real = git.checkout.bind(git);
      git.checkout = async (args) => ({ ...(await real(args)), ...(restored ? { restored } : {}) });
      await running(`kept-${restored}`);
      const { text } = engine.prompts[0];
      if (said) expect(text).toMatch(said);
      expect(text.match(/Note from Manta/g) ?? []).toHaveLength(said ? 1 : 0);
      engine.reply(SID(`kept-${restored}`), "done");
      const { git: sent } = await stack.result(`kept-${restored}`, 10_000);
      expect(sent.restored).toBe(restored);
      expect("restored" in sent).toBe(restored !== undefined);
    });
  }

  it("does not launch the agent on a folder it could only partly restore, and does not say nothing was left there", async () => {
    git.checkout = async () => {
      throw Object.assign(new Error("the saved files were only partly put back"), { code: "half_restored" });
    };
    stack.submit("half", "x");
    const r = await stack.result("half", 10_000);
    expect(r).toMatchObject({ outcome: "failed", endCode: "prepare-failed" });
    expect(r.git.uncommitted ?? null).toBe(null);
    expect(r.git.halfRestored).toBe(true); // the box gives the machine up
    expect(engine.prompts).toHaveLength(0);
  });
});

describe("usage over the rounds of one conversation", () => {
  const nextRound = async (id) => {
    stack.results.clear();
    stack.submit(id, "go on", { attempt: 2 });
    await stack.until(() => engine.sessions.get(SID(id)).active, 10_000, "round two");
  };
  const booked = () => stack.store.usage().map((u) => [u.attempt, u.model]);

  it("books each step once, on its own round, also over a daemon restart", async () => {
    await running("again");
    engine.reply(SID("again"), "round one");
    await stack.result("again", 10_000);
    await nextRound("again");
    stack.killDaemon();
    await stack.startDaemon();
    engine.reply(SID("again"), "round two", "succeeded", { model: { providerID: "p", id: "other" } });
    await stack.result("again", 10_000);
    expect(booked()).toEqual([[1, "p/m"], [2, "p/other"]]);
  });

  it("counts once, in the later round, a step the earlier one could not send", async () => {
    await running("unsent");
    const { records } = engine;
    engine.records = async () => {
      throw new Error("the history can't be read");
    };
    engine.reply(SID("unsent"), "round one");
    stack.coordinator.command("unsent:1", "stop");
    await stack.result("unsent", 10_000);
    expect(booked()).toEqual([]);
    engine.records = records;
    await nextRound("unsent");
    engine.reply(SID("unsent"), "round two", "succeeded", { model: { providerID: "p", id: "other" } });
    await stack.result("unsent", 10_000);
    expect(booked()).toEqual([[2, "p/m"], [2, "p/other"]]);
  });

  it("does not book again what a round of an older worker ran, which kept no list of what it sent", async () => {
    await running("old");
    engine.reply(SID("old"), "round one");
    await stack.result("old", 10_000);
    stack.killDaemon();
    rmSync(join(root, "runner", "usage"), { recursive: true, force: true });
    await stack.startDaemon();
    stack.advance(1000); // the next round begins later than the step ran
    await nextRound("old");
    engine.reply(SID("old"), "round two", "succeeded", { model: { providerID: "p", id: "other" } });
    await stack.result("old", 10_000);
    expect(booked()).toEqual([[1, "p/m"], [2, "p/other"]]);
  });
});

describe("subagents", () => {
  const CHILD = "ses_child000000000000000000000";
  async function withChild(id) {
    const s = await running(id);
    engine.parents.set(CHILD, SID(id));
    await engine.createSession({ id: CHILD });
    await engine.prompt(CHILD, { id: "msg_child_in", parts: [{ type: "text", text: "review it" }] });
    engine.emit({ kind: "child", sessionId: CHILD, parentId: SID(id), raw: { type: "session.created" } });
    return s;
  }

  it("has a subagent's live events sent while its root conversation is watched, from the first", async () => {
    await running("seen");
    stack.coordinator.watch("w1", ["conv-seen"]);
    await settleTime();
    engine.parents.set(CHILD, SID("seen"));
    await engine.createSession({ id: CHILD });
    engine.emit({ kind: "child", sessionId: CHILD, parentId: SID("seen"), raw: { type: "session.created" } });
    engine.emit({ kind: "other", sessionId: CHILD, raw: { type: "session.first.event" } });
    await stack.until(() => stack.events.filter((e) => e.convId === `conv-seen/${CHILD}`).length === 2, 10_000, "the subagent's events");
    stack.coordinator.watch("w1", ["conv-seen"], false);
    await settleTime();
    const sent = stack.events.length;
    engine.emit({ kind: "other", sessionId: CHILD, raw: { type: "session.later.event" } });
    await settleTime();
    expect(stack.events).toHaveLength(sent);
  });

  it("are conversations of their own: parts, status and questions, and their spend is the task's", async () => {
    await withChild("sub");
    const convId = `conv-sub/${CHILD}`;
    engine.pending = [{ sid: CHILD, askId: "frm_c", kind: "question", body: {} }];
    engine.emit({ kind: "ask", sessionId: CHILD, raw: null });
    await stack.until(() => stack.asks.length, 10_000, "the question");
    expect(stack.asks[0]).toMatchObject({ convId, askId: "frm_c" });
    stack.coordinator.conv(convId, "answer", { askId: "frm_c", answer: "yes" });
    await stack.until(() => engine.answers.length, 10_000, "the answer");
    engine.pending = [];
    engine.reply(CHILD, "looks good");
    engine.reply(SID("sub"), "reviewed");
    const r = await stack.result("sub", 10_000);
    expect(r.resultText).toBe("reviewed");
    expect(stack.store.parts(convId).every((p) => p.sessionId === CHILD)).toBe(true);
    expect(joinRecords(stack.store.parts(convId))).toEqual(engine.sessions.get(CHILD).records);
    expect(joinRecords(stack.store.parts("conv-sub"))).toEqual(engine.sessions.get(SID("sub")).records);
    expect(stack.statuses.some((x) => x.convId === convId && x.outcome === "succeeded")).toBe(true);
    expect(stack.store.usage()).toHaveLength(2);
  });

  it("are still read when a later round goes on with them, after the round that made them is forgotten", async () => {
    await withChild("again");
    const convId = `conv-again/${CHILD}`;
    engine.reply(CHILD, "first look");
    engine.reply(SID("again"), "round one");
    await stack.result("again", 10_000);
    await stack.until(() => stack.forget("again"), 10_000, "the record to be kept");
    await stack.until(() => !readdirSync(join(root, "runner", "tasks")).length, 10_000, "the record to go");
    stack.results.clear();
    stack.submit("again", "go on", { attempt: 2 });
    await stack.until(() => engine.sessions.get(SID("again")).active, 10_000, "round two");
    await engine.prompt(CHILD, { id: "msg_child_two", parts: [{ type: "text", text: "look again" }] });
    engine.reply(CHILD, "second look");
    await stack.until(() => joinRecords(stack.store.parts(convId)).length === 4, 5000, "the subagent's new messages");
    expect(joinRecords(stack.store.parts(convId))).toEqual(engine.sessions.get(CHILD).records);
  });

  it("are announced once when the daemon asks for one", async () => {
    await running("asked");
    engine.parents.set(CHILD, SID("asked"));
    await engine.createSession({ id: CHILD });
    const runner = stack.daemon().runner;
    expect(await Promise.all([runner.conversationOf(CHILD), runner.conversationOf(CHILD)])).toEqual([`conv-asked/${CHILD}`, `conv-asked/${CHILD}`]);
    await expect(runner.conversationOf("ses_stranger")).rejects.toThrow("belongs to no conversation");
  });
});

describe("finishing", () => {
  it("names what is in no commit, leaves it there, and sends the log before the result", async () => {
    await running("dirty");
    const path = join(root, "work", "dirty.1");
    writeFileSync(join(path, "package-lock.json"), "changed");
    execFileSync("git", ["-C", path, "mv", "package-lock.json", "moved.json"]);
    writeFileSync(join(path, "new file.txt"), MARKER);
    engine.reply(SID("dirty"), "done");
    const r = await stack.result("dirty", 10_000);
    expect(r.git.uncommitted).toEqual({ count: 2, paths: ["moved.json", "new file.txt"] });
    expect(readFileSync(join(path, "new file.txt"), "utf8")).toBe(MARKER);
    expect(logs).toEqual([{ jobId: "dirty", attempt: 1, file: "/var/log/engine.log", finished: false }]);
    expect(engine.reaped).toEqual([]);
  });

  it("names the commits left on another branch, and delivers the task's own", async () => {
    await running("left");
    const path = join(root, "work", "left.1");
    const step = (...args) => execFileSync("git", ["-C", path, ...args]);
    step("commit", "-q", "--allow-empty", "-m", "report");
    step("checkout", "-q", "-b", "scratch", "HEAD~1"); // at the base: nothing of HEAD's is left to send
    engine.emit({ kind: "toolEnded", sessionId: SID("left"), callId: "c1", raw: null }); // own commit, then away, in one step
    await stack.until(() => git.deliveries.length === 1, 10_000, "the step's delivery");
    step("commit", "-q", "--allow-empty", "-m", "elsewhere");
    engine.reply(SID("left"), "done");
    const r = await stack.result("left", 10_000);
    expect(r.git).toMatchObject({ delivered: true, commits: 1, uncommitted: { count: 1, paths: ["1 commit on branch scratch"] } });
  });

  it("says nothing was left where no folder was made", async () => {
    git.checkout = async () => {
      throw new Error("no such commit");
    };
    stack.submit("nofolder", "x");
    const r = await stack.result("nofolder", 10_000);
    expect(r).toMatchObject({ endCode: "prepare-failed", git: { uncommitted: { count: 0, paths: [] } } });
  });

  it("does not say nothing was left when a follow-up cannot open a folder that holds commits", async () => {
    git.checkout = async () => {
      throw Object.assign(new Error("branch task/diverged and the run's base have gone different ways; it is left as it is"), { code: "rewritten" });
    };
    stack.submit("diverged", "x");
    const r = await stack.result("diverged", 10_000);
    expect(r.endCode).toBe("prepare-failed");
    expect(r.git.uncommitted ?? null).toBe(null); // unknown: the machine is kept for 7 days
  });

  it("skips a frame the core refuses and goes on", async () => {
    const s = await running("bad");
    s.records.push({ id: 5, type: "user", text: "an id that can't travel" });
    engine.reply(SID("bad"), "done all the same");
    const r = await stack.result("bad", 10_000);
    expect(r).toMatchObject({ outcome: "done", resultText: "done all the same", complete: false });
    expect(joinRecords(stack.store.parts("conv-bad")).map((x) => x.id)).not.toContain(5);
  });
});

describe("saving what was left", () => {
  const SAVED = { sha: "b".repeat(40), left: { count: 1, files: [{ path: "dump.bin", bytes: 9 }] }, notes: ["a merge was half done"] };
  const failed = (retry) => ({ kept: null, failed: true, retry });
  /** The box's answers to the tries, in order; the last one goes on. → the arguments of every try */
  function answers(...list) {
    const tries = [];
    git.keep = async (args) => {
      tries.push(args);
      const next = list.length > 1 ? list.shift() : list[0];
      return typeof next === "function" ? next(args) : next;
    };
    return tries;
  }
  const hang = ({ signal }) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("cut off"))));
  async function ended(id) {
    await running(id);
    engine.reply(SID(id), "done");
    const r = await stack.result(id, 15_000);
    expect(r).toMatchObject({ outcome: "done", resultText: "done" });
    return r;
  }

  it("names what the box confirmed, as it came, after a cut upload is tried again", async () => {
    let logged;
    const tries = answers(() => ((logged = logs.length), failed(true)), { kept: SAVED });
    const r = await ended("cut");
    expect(r.git.kept).toEqual(SAVED);
    expect(tries).toHaveLength(2);
    expect(logged).toBe(1); // the engine's log had left
    expect(tries[0]).toMatchObject({ jobId: "cut", attempt: 1, path: join(root, "work", "cut.1"), baseSha: repos.baseSha });
  });

  it("says nothing where nothing was left", async () => {
    answers({ kept: null });
    expect("kept" in (await ended("clean")).git).toBe(false);
  });

  for (const [what, answer] of [["was not taken", failed(true)], ["throws", () => Promise.reject(new Error("no space left"))]]) {
    it(`gives up after three tries of a save that ${what}, and the result is what it was`, async () => {
      const tries = answers(answer);
      const r = await ended("three");
      expect("kept" in r.git).toBe(false);
      expect(r.git.delivered).toBe(true);
      expect(tries).toHaveLength(3);
    });
  }

  it("does not try again what the box will not take", async () => {
    const tries = answers(failed(false), { kept: SAVED });
    expect("kept" in (await ended("final")).git).toBe(false);
    expect(tries).toHaveLength(1);
  });

  it("is not done while the task's secret files are still there", async () => {
    const tries = answers({ kept: SAVED });
    await running("stuck");
    secretsStuck = true;
    engine.reply(SID("stuck"), "done");
    const r = await stack.result("stuck", 10_000);
    expect(r.outcome).toBe("done");
    expect("kept" in r.git).toBe(false);
    expect(tries).toHaveLength(0);
  });

  it("does not count the tries made while the link was down", async () => {
    let up = false;
    const tries = answers(() => (up ? { kept: SAVED } : failed(true)));
    await running("down");
    stack.silence(true);
    engine.reply(SID("down"), "done");
    await new Promise((r) => setTimeout(r, 4000)); // three counted tries are over in 3 s
    up = true;
    stack.silence(false);
    stack.redial();
    expect((await stack.result("down", 15_000)).git.kept).toEqual(SAVED);
    expect(tries.length).toBe(2);
  });

  /** The task's turn has ended and its save is on its first try. */
  async function saving(id, tries, opts) {
    await running(id, opts);
    engine.reply(SID(id), "done");
    await stack.until(() => tries.length === 1, 10_000, "the first try");
  }
  const pause = () => new Promise((r) => setTimeout(r, 1500));
  /** The result of `id`, sent as the task ended it and naming no saved state. */
  async function unsaved(id) {
    const r = await stack.result(id, 10_000);
    expect(r).toMatchObject({ outcome: "done", resultText: "done", git: { delivered: true } });
    expect("kept" in r.git).toBe(false);
  }

  it("sends the result 15 minutes after it began, whatever the try under way is doing", async () => {
    const tries = answers(() => new Promise(() => {})); // not even a cut-off is heard
    await saving("hung", tries);
    stack.advance(14 * MIN);
    await pause();
    expect(stack.results.has("hung")).toBe(false);
    stack.advance(2 * MIN);
    await unsaved("hung");
    expect(tries).toHaveLength(1);
    expect(tries[0].signal.aborted).toBe(true);
  });

  it("gives a second try only the time left", async () => {
    let cut;
    const tries = answers(() => new Promise((r) => (cut = () => r(failed(true)))), hang);
    await saving("slow", tries);
    stack.advance(10 * MIN);
    cut();
    await stack.until(() => tries.length === 2, 10_000, "the second try");
    stack.advance(4 * MIN);
    await pause();
    expect(stack.results.has("slow")).toBe(false);
    stack.advance(2 * MIN);
    await unsaved("slow");
  });

  it("ends 10 minutes past the task's time limit when that is sooner", async () => {
    const tries = answers(hang);
    await running("near", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.advance(58 * MIN);
    engine.reply(SID("near"), "done");
    await stack.until(() => tries.length === 1, 10_000, "the try");
    stack.advance(11 * MIN); // minute 69
    await pause();
    expect(stack.results.has("near")).toBe(false);
    stack.advance(2 * MIN); // minute 71: 13 minutes after the save began
    await unsaved("near");
  });

  it("is not begun once that time has passed", async () => {
    const tries = answers({ kept: SAVED });
    await running("over", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.advance(HOUR + 11 * MIN);
    const r = await stack.result("over", 10_000);
    expect(r.endReason).toBe("limit:ceiling");
    expect("kept" in r.git).toBe(false);
    expect(tries).toHaveLength(0);
  });

  it("counts the time with the link down, and stops waiting for it", async () => {
    const tries = answers(failed(true), { kept: SAVED });
    await running("late");
    stack.silence(true);
    engine.reply(SID("late"), "done");
    await stack.until(() => tries.length === 1, 10_000, "the first try");
    stack.advance(16 * MIN);
    await pause();
    stack.silence(false);
    stack.redial();
    await unsaved("late");
    expect(tries).toHaveLength(1);
  });

  it("ends at once when the step is called off", async () => {
    let params;
    stack.hooks.onStep = (a) => (params = a.params ?? params);
    await ended("off");
    const tries = answers(hang);
    const off = new AbortController();
    const step = stack.daemon().runner.perform({ step: "finish", jobId: "off", attempt: 1, epoch: 1, params, signal: off.signal });
    await stack.until(() => tries.length === 1, 10_000, "the try");
    off.abort();
    await step;
    expect(tries[0].signal.aborted).toBe(true);
    await settleTime();
    expect(tries).toHaveLength(1);
  });

  it("is done at the task's real end: after the last turn of a task woken at its hour", async () => {
    const tries = answers({ kept: SAVED });
    const s = await running("woke");
    s.commands = [command("sh_1")];
    engine.reply(SID("woke"), "waiting for tests");
    await settleTime();
    stack.advance(HOUR + MIN);
    await stack.until(() => engine.prompts.length === 2 && s.active, 10_000, "the wake");
    await settleTime();
    expect(tries).toHaveLength(0);
    engine.reply(SID("woke"), "committed what I could");
    expect((await stack.result("woke", 10_000)).git.kept).toEqual(SAVED);
    expect(tries).toHaveLength(1);
  });
});

describe("sending the commits at the end", () => {
  const sent = { headSha: "c".repeat(40), commits: 0, delivered: true };
  /** An upload that only ends when it is cut off. */
  const hang = ({ signal }) => new Promise((_, fail) => signal?.addEventListener("abort", () => fail(new Error("cut off"))));
  /** The box's answers to the tries, in order; the last one goes on. → the arguments of every try */
  function deliveries(...list) {
    const tries = [];
    git.deliver = async (args) => {
      tries.push(args);
      return (list.length > 1 ? list.shift() : list[0])(args);
    };
    return tries;
  }
  const pause = () => new Promise((r) => setTimeout(r, 1500));
  /** `id` ends its turn at `minute` of its one hour, and its first try at sending is under way. */
  async function sending(id, tries, minute = 58) {
    await running(id, { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.advance(minute * MIN);
    engine.reply(SID(id), "done");
    await stack.until(() => tries.length === 1, 10_000, "the first try");
  }
  const result = async (id) => {
    const r = await stack.result(id, 10_000);
    expect(r).toMatchObject({ outcome: "done", resultText: "done" });
    return r;
  };

  it("ends 5 minutes past the task's time limit, and there is still time to save and to send the answer", async () => {
    const tries = deliveries(hang);
    git.keep = async () => ({ kept: { sha: "b".repeat(40) } });
    await sending("hung", tries);
    stack.advance(6 * MIN); // minute 64
    await pause();
    expect(stack.results.has("hung")).toBe(false);
    stack.advance(2 * MIN); // minute 66
    const r = await result("hung");
    expect(r.git).toMatchObject({ delivered: false, kept: { sha: "b".repeat(40) } });
    expect(tries).toHaveLength(1);
    expect(tries[0].signal.aborted).toBe(true);
  });

  it("gives a second try only the time left", async () => {
    let fail;
    const tries = deliveries(() => new Promise((_, no) => (fail = () => no(new Error("cut")))), hang);
    await sending("slow", tries, 50);
    stack.advance(10 * MIN); // minute 60
    fail();
    await stack.until(() => tries.length === 2, 10_000, "the second try");
    stack.advance(4 * MIN); // minute 64
    await pause();
    expect(stack.results.has("slow")).toBe(false);
    stack.advance(2 * MIN);
    expect((await result("slow")).git.delivered).toBe(false);
  });

  it("stops waiting for a link that is down at that time", async () => {
    const tries = deliveries(() => Promise.reject(new Error("no link")), () => sent);
    await running("late", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.advance(58 * MIN);
    stack.silence(true);
    engine.reply(SID("late"), "done");
    await stack.until(() => tries.length === 1, 10_000, "the first try");
    stack.advance(8 * MIN); // minute 66
    await pause();
    stack.silence(false);
    stack.redial();
    expect((await result("late")).git.delivered).toBe(false);
    expect(tries).toHaveLength(1);
  });

  it("still tries once, briefly, when the task only ends after that time", async () => {
    const tries = deliveries(() => new Promise((r) => setTimeout(() => r(sent), 1500)));
    await running("over", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.advance(HOUR + 11 * MIN);
    const r = await stack.result("over", 10_000);
    expect(r.git.delivered).toBe(true);
    expect(tries).toHaveLength(1);
  });

  it("cuts an upload an earlier tool step left hanging, so it can't block the save or the answer", async () => {
    const tries = deliveries(hang, () => sent);
    await running("stepped", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    const path = join(root, "work", "stepped.1");
    execFileSync("git", ["-C", path, "commit", "-q", "--allow-empty", "-m", "work"]);
    engine.emit({ kind: "toolEnded", sessionId: SID("stepped"), callId: "c1", raw: null });
    await stack.until(() => tries.length === 1, 10_000, "the step's upload");
    stack.advance(58 * MIN);
    engine.reply(SID("stepped"), "done");
    await pause();
    stack.advance(8 * MIN); // minute 66
    await result("stepped");
    expect(tries[0].signal.aborted).toBe(true);
  });
});

describe("a pause", () => {
  it("that the turn outran ends as the turn did", async () => {
    const s = await running("outran");
    s.commands = [command("sh_1")];
    engine.reply(SID("outran"), "waiting for tests");
    await settleTime();
    stack.coordinator.command("outran:1", "pause");
    await stack.until(() => stack.jobState("outran") === "pausing", 5000, "the pause");
    s.commands = [];
    engine.reply(SID("outran"), "all passed");
    const r = await stack.result("outran", 10_000);
    expect(r).toMatchObject({ outcome: "done", endCode: "completed", resultText: "all passed" });
  });

  it("that the time limit overtakes is interrupted as a limit, and ends paused", async () => {
    await running("overtaken", { limits: { ceilingMs: HOUR, stallMs: 4 * HOUR } });
    stack.coordinator.command("overtaken:1", "pause");
    await stack.until(() => stack.jobState("overtaken") === "pausing", 5000, "the pause");
    stack.advance(HOUR + MIN);
    const r = await stack.result("overtaken", 10_000);
    expect(r).toMatchObject({ outcome: "paused", endReason: "limit:ceiling" });
  });
});

describe("the harness's link", () => {
  it("comes back after the coordinator dropped it for silence, and the result still arrives", async () => {
    await running("quiet", { limits: { ceilingMs: 4 * HOUR, stallMs: 2 * HOUR } });
    stack.advance(5 * MIN);
    await settleTime();
    await new Promise((r) => setTimeout(r, 1500)); // the coordinator's own tick
    engine.reply(SID("quiet"), "still here");
    expect((await stack.result("quiet", 10_000)).resultText).toBe("still here");
  });
});

describe("attachments", () => {
  const sha = "a".repeat(64);
  const attachments = [{ sha256: sha, bytes: 3, name: "notes.txt" }];

  it("stand where the first message and later ones name them", async () => {
    stack.submit("files", `read manta-attachment:${sha}`, { attachments });
    await stack.until(() => engine.sessions.get(SID("files"))?.active, 10_000, "the launch");
    const path = join(root, `attached ${sha}`);
    expect(engine.prompts[0].parts).toEqual([{ type: "text", text: `read ${path}` }, { type: "file", uri: pathToFileURL(path).href, name: "notes.txt" }]);
    await stack.until(() => stack.jobState("files") === "running", 10_000, "running");
    stack.coordinator.conv("conv-files", "prompt", { messageId: "msg_two", parts: [{ type: "text", text: "and this" }, { type: "file", url: `manta-attachment:${sha}`, filename: "b.txt" }], attachments });
    await stack.until(() => engine.prompts.length === 2, 10_000, "the message");
    expect(engine.prompts[1].parts[1]).toEqual({ type: "file", uri: pathToFileURL(path).href, name: "b.txt" });
    expect(fetched).toEqual([{ jobId: "files", attempt: 1, sha256: sha }, { jobId: "files", attempt: 1, sha256: sha }]);
  });
});

// The real daemon, its real link and git, against a server over HTTP: what a cut link does to the end of a task.
describe("a link cut at the end of a turn", () => {
  let world;
  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "manta-cut-"));
    const remote = makeRemote(join(dir, "remote"));
    const server = await startTestServer({ remote });
    const home = join(dir, "home");
    const profile = join(home, ".manta-worker", "default");
    const agent = fakeEngine(Date.now);
    Object.assign(agent, { events: agent.subscribe, attach: async () => true });
    const logs = [];
    const workers = [];
    const start = () => {
      const made = startWorker({
        dir: profile,
        home,
        loopbackPort: 0,
        log: (l) => logs.push(l),
        createEngine: () => agent,
        createRunner: (o) => createRunner({ ...o, settleMs: 20, quietMs: 20, log: (l) => logs.push(l) }),
      });
      workers.push(made);
      return made;
    };
    const worker = start();
    writeEnroll(profile, server);
    server.submit();
    const until = async (what, fn, ms = 20_000) => {
      for (const end = Date.now() + ms; !fn(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    };
    await until("the turn", () => agent.sessions.get("ses-job-1")?.active);
    commit(join(home, "manta-work", "repo"), "work.txt", "the agent's work\n");
    world = { dir, remote, server, agent, logs, workers, worker, start, until };
  });
  afterEach(async () => {
    for (const w of world.workers) await w.stop();
    await world.server.close();
    await rm(world.dir, { recursive: true, force: true });
    assert.deepEqual(world.server.errors, []);
  });

  /** The one result, with the commit on the run's branch of the server. */
  async function delivered(ms) {
    const { server, remote, until } = world;
    await until("the result", () => server.results.has("job-1:1"), ms);
    const r = server.results.get("job-1:1");
    expect([r.outcome, r.git.delivered, r.git.commits]).toEqual(["done", true, 1]);
    expect(gitIn(remote.dir, "rev-parse", "refs/heads/manta/job-1")).toBe(r.git.headSha);
    await new Promise((res) => setTimeout(res, 500));
    expect(server.deliveries).toEqual(["job-1:1"]);
  }

  for (const seconds of [5, 40]) {
    it(`of ${seconds} s: the commits arrive once it is back, with one result`, { timeout: 120_000 }, async () => {
      const { server, agent } = world;
      server.cut(seconds * 1000, { https: true });
      agent.reply("ses-job-1", "all done");
      await delivered((seconds + 40) * 1000);
    });
  }

  it("when the upload was taken but its answer lost: one branch, one result", { timeout: 60_000 }, async () => {
    const { server, agent } = world;
    server.loseNextUploadAnswer(5000);
    agent.reply("ses-job-1", "all done");
    await delivered(40_000);
  });

  it("a stop asked during the wait: the commits are kept, with one result", { timeout: 60_000 }, async () => {
    const { server, agent, until } = world;
    server.cut(6000, { https: true });
    agent.reply("ses-job-1", "all done");
    await until("an upload the cut took", () => server.dropped > 0);
    server.core.command("job-1:1", "stop");
    await delivered(40_000);
  });

  it("the daemon restarted during the wait: the next one delivers, with one result", { timeout: 60_000 }, async () => {
    const { server, agent, until, worker, start } = world;
    server.cut(8000, { https: true });
    agent.reply("ses-job-1", "all done");
    await until("an upload the cut took", () => server.dropped > 0);
    await worker.stop();
    start();
    await delivered(45_000);
  });
});
