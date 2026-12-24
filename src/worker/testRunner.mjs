// Test support, not API: a scripted stand-in for unit B's engine and runner. The engine is a file (it "survives" a daemon that dies);
// the runner performs each step of a task for real against the daemon's git, and its "agent" commits one file.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobKey, splitRecord } from "../shared/workerProtocol/index.mjs";
import { commit } from "./testServer.mjs";

export function fakeEngine(file) {
  const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { id: 0, up: false, starts: 0, sessions: {} });
  const write = (s) => writeFileSync(file, JSON.stringify(s));
  const engine = {
    info: { version: "2.0.30", records: "opencode-2.0" },
    options: null,
    async start() {
      const s = read();
      write({ ...s, id: s.id + 1, up: true, starts: s.starts + 1 });
      return { id: s.id + 1 };
    },
    attach: async ({ id }) => read().up && read().id === id,
    alive: async () => read().up,
    subscriptions: [],
    events() {
      const subscription = { stopped: false, stop: () => (subscription.stopped = true) };
      engine.subscriptions.push(subscription);
      return subscription;
    },
    kill: () => write({ ...read(), up: false }),
    peek: read,
    /** A subagent the agent started. */
    subagent(sid, parent) {
      const s = read();
      (s.subagents ??= {})[sid] = parent;
      write(s);
    },
    createSession(id, directory) {
      const s = read();
      s.sessions[id] ??= { directory, records: [] };
      write(s);
    },
    prompt(sid, messageId, text) {
      const s = read();
      const records = s.sessions[sid].records;
      if (records.some((r) => r.id === messageId)) return;
      records.push({ id: messageId, type: "user", text }, { id: `${messageId}-a`, type: "assistant", content: [{ type: "text", text: "done" }] });
      write(s);
    },
  };
  return (options) => Object.assign(engine, { options });
}

/**
 * @param {{ script?: (ctx) => Promise<void>, at?: (step: string) => unknown, seen?: any[] }} opts
 *   `at(step)` is called before each thing the runner does (a test kills the daemon there); `script` is the agent's turn.
 */
export function fakeRunner({ script = async () => {}, at = () => {}, seen = [], asked = [] } = {}) {
  return ({ core, engine, git, fetchAttachment, sendLog, startEngine }) => {
    const turns = new Set();
    const sent = new Set();
    const params = new Map(); // convId → the run's params, as the steps carry them
    async function flush(convId) {
      const p = params.get(convId);
      if (!p) return;
      for (const [i, record] of (engine.peek().sessions[p.session.id]?.records ?? []).entries()) {
        for (const part of [...splitRecord(record, i)].reverse()) {
          if (sent.has(part.partId)) continue;
          sent.add(part.partId);
          await core.emit("conv.part", { convId, sessionId: p.session.id, ...part, rev: core.nextRev(), final: true });
        }
      }
    }
    const checkout = (a) => git.checkout({ jobId: a.jobId, attempt: a.attempt, workdir: a.params.workdir, signal: a.signal });
    async function turn(a) {
      const key = jobKey(a);
      if (turns.has(key)) return;
      turns.add(key);
      await at("running");
      const { path } = await checkout(a);
      await script({ path, core, engine, action: a, fetchAttachment, sendLog, startEngine });
      if (!existsSync(join(path, "work.txt"))) commit(path, "work.txt", "the agent's work\n");
      await flush(a.params.convId);
      const version = core.messageVersion(a.params.convId);
      await core.job(key, "outcome", { outcome: "done", resultText: "ok", version });
    }
    return {
      flush,
      async conversationOf(sessionId) {
        asked.push(sessionId);
        const parent = engine.peek().subagents?.[sessionId];
        const root = [...params.values()].find((p) => p.session.id === parent);
        return root ? core.child(root.convId, { sessionId }) : null;
      },
      onEvent() {},
      async perform(a) {
        seen.push(a.step ?? a.op);
        if (a.op === "prompt") return core.delivered(a.convId, { messageId: a.messageId });
        if (!a.step || a.step === "setLimits") return;
        const key = jobKey(a);
        const p = a.params;
        params.set(p.convId, p);
        await at(a.step);
        if (a.step === "prepare") {
          await checkout(a);
          await core.job(key, "prepared");
        } else if (a.step === "launch") {
          const { path } = await checkout(a);
          engine.createSession(p.session.id, path);
          engine.prompt(p.session.id, p.session.prompt.messageId, p.session.prompt.text);
          await core.job(key, "launched");
          void turn(a).catch((e) => console.log(`turn: ${e.stack}`));
        } else if (a.step === "observe") void turn(a).catch((e) => console.log(`turn: ${e.stack}`));
        else if (a.step === "abort") await core.job(key, "aborted");
        else if (a.step === "pauseAtBoundary") await core.job(key, "boundary");
        else if (a.step === "finish") {
          const { path, baseSha } = await checkout(a);
          await flush(p.convId);
          const d = await git.deliver({ jobId: a.jobId, attempt: a.attempt, path, branch: p.workdir.branch, baseSha });
          await at("delivered");
          await core.job(key, "finished", { git: { branch: p.workdir.branch, baseSha, ...d }, complete: true });
        }
      },
    };
  };
}

/** A folder as a task of the worker beside the server has it: on its own branch with one commit. → `git(...args)` in it */
export function makeTaskRepo(dir, branch = "task-a") {
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  writeFileSync(join(dir, "a"), "a");
  git("add", "a");
  git("commit", "-qm", "one");
  return git;
}
