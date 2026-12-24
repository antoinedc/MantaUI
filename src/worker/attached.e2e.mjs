#!/usr/bin/env node
// M3-N on the REAL OpenCode, with a scripted model: a worker attached to an engine that is not its own, beside work that is not its
// task's (a second session, command, subagent and folder).
//
//   node src/worker/attached.e2e.mjs
//
// Everything lives in a throwaway directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinRecords } from "../shared/workerProtocol/index.mjs";
import { ensureBinary } from "../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../scripts/opencode-v2/mock-anthropic.mjs";
import { createAttachedEngine } from "./attached.mjs";
import { createEngine } from "./engine.mjs";
import { createFolderGit } from "./folderGit.mjs";
import { createStack, makeRepos } from "./testStack.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const g = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const scripts = new Map();
const seen = [];
const mock = await startMockAnthropic({
  decideFn: (body) => {
    if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "title" };
    const name = /SCRIPT\[([\w-]+)\]/.exec(JSON.stringify(body.messages[0]))?.[1];
    const turn = body.messages.filter((m) => m.role === "assistant").length;
    seen.push({ script: name, turn });
    const step = scripts.get(name)?.(turn, JSON.stringify(body.messages)) ?? "ok";
    return typeof step === "string" ? { kind: "text", text: step } : { kind: "tool", name: step.tool ?? "shell", input: step.input };
  },
});
const sh = (command, extra = {}) => ({ input: { command, description: "x", ...extra } });
const steps = (...list) => (turn) => list[Math.min(turn, list.length - 1)];

const root = await mkdtemp(join(tmpdir(), "manta-attached-e2e-"));
const home = join(root, "home");
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
writeFileSync(join(home, ".config", "opencode", "opencode.jsonc"), JSON.stringify({ providers: { anthropic: { settings: { baseURL: `${mock.url}/v1` } } } }));
// the engine that already runs: started and owned here, never by the worker
const owner = createEngine({ binary: await ensureBinary(), env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, ANTHROPIC_API_KEY: "x" }, cwd: home, logFile: join(root, "engine.log") });
await owner.start();
const service = () => JSON.parse(readFileSync(join(home, ".local", "state", "opencode", "service.json"), "utf8"));

const attached = createAttachedEngine({ find: async () => service(), env: { PATH: process.env.PATH, HOME: home } });
assert.ok(await attached.start());
// every session the worker asks the engine about
const touched = new Set();
const watched = new Proxy(attached, {
  get: (t, name) =>
    ["createSession", "session", "prompt", "answer", "abort", "records", "state", "commands", "asks"].includes(name)
      ? (first, ...rest) => (touched.add(typeof first === "string" ? first : first.id), t[name](first, ...rest))
      : t[name],
});

const repos = makeRepos(root);
const worktree = (name) => {
  const path = join(root, "trees", name);
  g(repos.source, "worktree", "add", "-q", "-b", name, path, repos.baseSha);
  return path;
};
const logs = [];
const stack = createStack({ engine: watched, git: createFolderGit(), repos, root, runnerOptions: {}, log: (m) => logs.push(m) });
await stack.startDaemon();

const ALLOW = [{ action: "*", resource: "*", effect: "allow" }];
const sidOf = (id) => `ses_${id.padEnd(26, "0")}`;
/** As Manta does: the folder and the session exist before the run is submitted. */
async function hand(job, text) {
  const path = worktree(`task-${job}`);
  await owner.createSession({ id: sidOf(job), directory: path, model: "anthropic/claude-haiku-4-5", ruleset: ALLOW });
  stack.submit(job, text, { workdir: { source: "local", localPath: path, branch: `task-${job}`, baseSha: repos.baseSha } });
  return path;
}

// ---- somebody else's work ----
const FOREIGN = sidOf("foreign");
const folder = worktree("foreign");
writeFileSync(join(folder, "draft.txt"), "not committed\n");
scripts.set("foreign", (turn) => (turn === 0 ? { tool: "subagent", input: { agent: "general", description: "d", prompt: "SCRIPT[fchild] look" } } : turn === 1 ? sh("exec -a manta-foreign-command sleep 900", { background: true }) : "waiting"));
await owner.createSession({ id: FOREIGN, directory: folder, model: "anthropic/claude-haiku-4-5", ruleset: ALLOW });
const foreignCommandRuns = () => {
  try {
    return execFileSync("pgrep", ["-f", "^manta-foreign-command"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
async function foreignNow() {
  return {
    records: (await owner.records(FOREIGN)).map((r) => r.record),
    commands: (await owner.commands(FOREIGN)).map((c) => c.command),
    process: foreignCommandRuns(),
    head: g(folder, "rev-parse", "HEAD"),
    status: g(folder, "status", "--porcelain"),
    draft: readFileSync(join(folder, "draft.txt"), "utf8"),
  };
}

const cases = {
  async "a task beside foreign work: one result, its own records, nothing else read or changed"() {
    scripts.set("work", steps(sh("sleep 6; echo hello > a.txt && git add a.txt && git commit -qm one"), "committed"));
    const pid = service().pid;
    const path = await hand("work", "SCRIPT[work] commit a file");
    // the foreign session works while the task does
    await owner.prompt(FOREIGN, { id: "msg_foreign1", parts: [{ type: "text", text: "SCRIPT[foreign] go" }] });
    const r = await stack.result("work", 90_000);
    assert.equal(r.outcome, "done", `${r.endCode} ${r.endReason}`);
    assert.equal(r.resultText, "committed");
    assert.deepEqual(r.git, { branch: "task-work", baseSha: repos.baseSha, headSha: g(path, "rev-parse", "HEAD"), delivered: true, commits: 1, uncommitted: { count: 0, paths: [] } });
    assert.equal(stack.deliveries.length, 1);
    assert.deepEqual(joinRecords(stack.store.parts("conv-work")), (await owner.records(sidOf("work"))).map((x) => x.record));
    assert.deepEqual([...touched], [sidOf("work")], "only the task's session was asked about");
    assert.equal(service().pid, pid);
  },

  async "stop ends the task's command and leaves the foreign one, its folder and its conversation"() {
    await stack.until(async () => foreignCommandRuns() && !(await owner.state(FOREIGN)).active, 60_000, "the foreign session to be idle beside its command");
    const before = await foreignNow();
    scripts.set("halt", steps(sh("sleep 600")));
    await hand("halt", "SCRIPT[halt] long work");
    await stack.until(async () => (await owner.commands(sidOf("halt"))).length === 1, 60_000, "the task's command");
    stack.coordinator.command("halt:1", "stop");
    const r = await stack.result("halt", 90_000);
    assert.equal(r.outcome, "stopped");
    assert.deepEqual(await owner.commands(sidOf("halt")), []);
    assert.deepEqual(await foreignNow(), before);
  },

  async "a daemon killed mid-turn: one prompt, one result"() {
    scripts.set("again", steps(sh("sleep 5; echo one"), "finished"));
    await hand("again", "SCRIPT[again] work");
    await stack.until(() => seen.some((s) => s.script === "again"), 60_000);
    stack.killDaemon();
    await sleep(1000);
    await stack.startDaemon();
    const r = await stack.result("again", 90_000);
    assert.equal(r.resultText, "finished");
    assert.equal((await owner.records(sidOf("again"))).filter((x) => x.record.type === "user").length, 1);
    assert.equal(stack.deliveries.filter((j) => j === "again").length, 1);
  },

  async "an engine frozen for 60 s: nothing ends"() {
    scripts.set("frozen", steps(sh("sleep 3; echo one"), "thawed"));
    await hand("frozen", "SCRIPT[frozen] work");
    await stack.until(async () => (await owner.commands(sidOf("frozen"))).length === 1, 60_000, "the command");
    const { pid } = service();
    process.kill(pid, "SIGSTOP");
    try {
      await sleep(60_000);
      assert.equal(stack.results.get("frozen"), undefined);
      assert.equal(stack.jobState("frozen"), "running");
    } finally {
      process.kill(pid, "SIGCONT");
    }
    const r = await stack.result("frozen", 150_000);
    assert.equal(r.outcome, "done", `${r.endCode} ${r.endReason}`);
    assert.equal(r.resultText, "thawed");
  },
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${e.stack}\n${logs.slice(-15).join("\n")}`);
  }
}
stack.close();
owner.stop();
try {
  execFileSync("pkill", ["-f", "^manta-foreign-command"]);
} catch {
  /* it is gone */
}
await mock.close?.();
rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
