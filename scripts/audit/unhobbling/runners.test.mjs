import { test } from "node:test";
import assert from "node:assert/strict";
import { createCodingRunner, createJudge, createResearchRunner, createRoutingRunner, diffFacts, evaluateChecks, waitForFinish } from "./runners.mjs";

const asst = (created, completed, cost, text = "done", finish = "stop") => ({
  info: { role: "assistant", cost, finish, tokens: { input: 10, output: 5 }, time: { created, completed } },
  parts: [{ type: "text", text }],
});

function fakeOc({ replies = [], messages } = {}) {
  const calls = { created: [], prompts: [], generate: [] };
  return {
    calls,
    createSession: async (a) => {
      calls.created.push(a);
      return { id: "ses_1" };
    },
    sendPrompt: async (a) => {
      calls.prompts.push(a);
    },
    listMessages: async () => messages,
    generateTextStrict: async ({ instruction }) => {
      calls.generate.push(instruction);
      return replies.shift() ?? '{"action":"answer"}';
    },
  };
}

test("waitForFinish returns once the last assistant message is finished and stable for two polls", async () => {
  const oc = fakeOc({ messages: [{ info: { role: "user", time: { created: 1 } } }, asst(2, 3, 0.1)] });
  let t = 0;
  const out = await waitForFinish({ oc, sessionId: "s", deadlineMs: 1e9, now: () => (t += 1), sleep: async () => {} });
  assert.equal(out.timedOut, false);
});

test("waitForFinish never treats a turn that stopped for tool calls as finished, and reports the timeout", async () => {
  const oc = fakeOc({ messages: [asst(2, 3, 0.1, "x", "tool-calls")] });
  let t = 0;
  const out = await waitForFinish({ oc, sessionId: "s", deadlineMs: 50, now: () => (t += 10), sleep: async () => {} });
  assert.equal(out.timedOut, true);
});

test("the routing runner scores each case against its expectation and estimates cost from bytes at the list price", async () => {
  const oc = fakeOc({ replies: ['{"action":"handoff","agent":"dev"}', '{"action":"answer"}'] });
  const cases = [
    { message: "Fix the upload bug in src/x.mjs", team: ["dev", "seo"], expect: "handoff:dev" },
    { message: "What is a worktree?", team: ["dev", "seo"], expect: "ask" },
  ];
  const run = createRoutingRunner({ oc, model: { providerID: "p", modelID: "m" }, cases, priceOf: () => ({ in: 3, out: 15 }) });
  const r = await run({ id: "R1", kind: "routing", cases: [0, 1] }, "baseline");
  assert.equal(r.objective.accuracy, 0.5);
  assert.match(r.artifact, /ok\s+expect handoff:dev got handoff:dev/);
  assert.match(r.artifact, /MISS expect ask got answer/);
  assert.ok(r.usage.usd > 0 && r.usage.usd < 0.1, `cost ${r.usage.usd}`);
  assert.equal(oc.calls.generate.length, 2);
  // the revised variant really changes the brief the model sees
  const rev = fakeOc();
  await createRoutingRunner({ oc: rev, model: { providerID: "p", modelID: "m" }, cases, priceOf: () => ({ in: 0, out: 0 }) })({ id: "R1", kind: "routing", cases: [0] }, "revised");
  assert.notEqual(rev.calls.generate[0], oc.calls.generate[0]);
  assert.ok(rev.calls.generate[0].length < oc.calls.generate[0].length);
});

test("the coding runner: worktree at the parent, the agent's work first, the hidden tests laid over it only afterwards, cleanup always", async () => {
  const order = [];
  const git = async (args) => {
    order.push(`git ${args.slice(0, 3).join(" ")}`);
    return { stdout: args.includes("diff") ? "+changed line\n" : "" };
  };
  const sh = async (cmd, args) => {
    order.push(`${cmd} ${args[0]}`);
    return cmd === "node" ? { code: 0, stdout: "# pass 3\n# fail 0\n" } : { code: 0, stdout: "" };
  };
  const written = [];
  const oc = fakeOc({ messages: [asst(10, 20, 0.4, "Implemented and ran the tests.")] });
  const run = createCodingRunner({
    oc,
    model: { providerID: "p", modelID: "m" },
    sh,
    git,
    tmpRoot: "/tmp/ev",
    root: "/repo",
    readFileAtSha: async (sha, f) => `TEST ${sha} ${f}`,
    writeFile: async (p, text) => {
      order.push("write hidden");
      written.push([p, text]);
    },
    now: (() => { let t = 0; return () => (t += 1); })(),
  });
  const r = await run({ id: "C1", kind: "coding", sha: "abc123", hiddenTests: ["src/server/a.test.mjs"], prompt: "Make /provider reads single-flight." }, "baseline");
  assert.equal(r.objective.testsPass, true);
  assert.equal(r.usage.usd, 0.4);
  assert.match(r.artifact, /FINAL MESSAGE:\nImplemented and ran the tests\./);
  assert.match(r.artifact, /\+changed line/);
  assert.match(r.artifact, /CHECK: # pass 3 # fail 0/);
  assert.deepEqual(written, [[`${oc.calls.created[0].directory}/src/server/a.test.mjs`, "TEST abc123 src/server/a.test.mjs"]]);
  // the agent was prompted BEFORE the hidden test was written; the worktree was removed at the end
  assert.ok(order.indexOf("write hidden") > order.findIndex((o) => o.startsWith("git -C") && o.includes("diff")));
  assert.equal(order.at(-1).startsWith("git worktree remove"), true);
  const text = oc.calls.prompts[0].text;
  assert.match(text, /Make \/provider reads single-flight\./);
  assert.doesNotMatch(text, /TEST abc123/, "the agent never sees the hidden test");
  assert.match(oc.calls.created[0].directory, /^\/tmp\/ev\/C1-[a-f0-9-]+$/);
  assert.doesNotMatch(text + oc.calls.created[0].title, /\bC1-(?:baseline|revised)-/i);
});

test("the coding runner removes its worktree even when the session fails", async () => {
  const removed = [];
  const oc = fakeOc({ messages: [] });
  oc.createSession = async () => {
    throw new Error("no session for you");
  };
  const run = createCodingRunner({
    oc,
    model: { providerID: "p", modelID: "m" },
    sh: async () => ({ code: 0, stdout: "" }),
    git: async (args) => {
      if (args[0] === "worktree" && args[1] === "remove") removed.push(args.at(-1));
      return { stdout: "" };
    },
    tmpRoot: "/tmp/ev",
    root: "/repo",
    readFileAtSha: async () => "",
    writeFile: async () => {},
  });
  await assert.rejects(run({ id: "C2", kind: "coding", sha: "d", hiddenTests: ["t.test.mjs"], prompt: "p" }, "revised", 2), /no session for you/);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^\/tmp\/ev\/C2-[a-f0-9-]+$/);
});

test("the coding runner records tests that could not run as a failure with the reason, not as a pass", async () => {
  const oc = fakeOc({ messages: [asst(1, 2, 0.1)] });
  const run = createCodingRunner({
    oc,
    model: { providerID: "p", modelID: "m" },
    sh: async (cmd) => {
      if (cmd === "node") throw new Error("spawn timed out");
      return { code: 0, stdout: "" };
    },
    git: async () => ({ stdout: "" }),
    tmpRoot: "/tmp/ev",
    root: "/repo",
    readFileAtSha: async () => "",
    writeFile: async () => {},
    now: (() => { let t = 0; return () => (t += 1); })(),
  });
  const r = await run({ id: "C3", kind: "coding", sha: "e", hiddenTests: ["t.test.mjs"], prompt: "p" }, "baseline", 1);
  assert.equal(r.objective.testsPass, false);
  assert.match(r.artifact, /tests did not run: spawn timed out/);
});

test("the research runner marks a timed-out session incomplete so it is never scored as an answer", async () => {
  const oc = fakeOc({ messages: [asst(1, 2, 0.1, "partial", "tool-calls")] });
  let t = 0;
  const run = createResearchRunner({ oc, model: { providerID: "p", modelID: "m" }, emptyDir: "/tmp/empty", timeoutMs: 30, now: () => (t += 10) });
  const r = await run({ id: "S1", kind: "research", prompt: "q" }, "baseline");
  assert.equal(r.usage.complete, false);
});

test("the judge prompt names no variant and carries the answer key; its JSON is parsed", async () => {
  const oc = fakeOc({ replies: ['{"score": 8, "reason": "covers three of four points"}'] });
  const judge = createJudge({ oc, model: { providerID: "other", modelID: "j" } });
  const v = await judge({ id: "j001", taskId: "S1", artifact: "The post says to show real limits." }, { kind: "research", prompt: "What does the post say?", key: ["show real time and token limits", "6,000-token budget resolved 41%"] });
  assert.deepEqual(v, { score: 8, reason: "covers three of four points" });
  const sent = oc.calls.generate[0];
  assert.match(sent, /6,000-token budget resolved 41%/);
  assert.doesNotMatch(sent, /baseline|revised/i);
  assert.match(sent, /identifier j001/);
});

const DIFF = [
  "diff --git a/src/server/recent.mjs b/src/server/recent.mjs",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/server/recent.mjs",
  "+import { statePath } from \"../shared/paths.mjs\";",
  "+const file = statePath(\"recent.json\");",
  "diff --git a/src/server/recent.test.mjs b/src/server/recent.test.mjs",
  "--- /dev/null",
  "+++ b/src/server/recent.test.mjs",
  "+import { homedir } from \"node:os\";",
  " context line that is not added",
  "-removed line",
].join("\n");

test("diffFacts lists the touched files and the lines each one ADDED, never context or removed lines", () => {
  const f = diffFacts(DIFF);
  assert.deepEqual(f.map((x) => x.file), ["src/server/recent.mjs", "src/server/recent.test.mjs"]);
  assert.deepEqual(f[1].added, ['import { homedir } from "node:os";']);
});

test("evaluateChecks: `match` needs an added line, `absent` forbids one, `in` limits both to files whose path matches", () => {
  const ok = evaluateChecks(DIFF, [
    { name: "uses statePath", in: "^src/server/recent\\.mjs$", match: "statePath\\(" },
    { name: "no homedir in the module", in: "^src/server/recent\\.mjs$", absent: "homedir" },
  ]);
  assert.equal(ok.pass, true);
  const bad = evaluateChecks(DIFF, [
    { name: "no homedir anywhere", absent: "homedir" },
    { name: "touches dbTasks", in: "dbTasks", match: "." },
  ]);
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.results.map((r) => r.ok), [false, false]);
});

test("a recall task starts from the current tree, lays the variant's docs over it and commits them before the agent runs, and is scored by its checks", async () => {
  const calls = [];
  const git = async (args) => {
    calls.push(args.join(" "));
    return { stdout: args.includes("diff") ? DIFF : "" };
  };
  const oc = fakeOc({ messages: [asst(10, 20, 0.3, "Done.")] });
  const docs = [];
  const run = createCodingRunner({
    oc,
    model: { providerID: "p", modelID: "m" },
    sh: async () => ({ code: 0, stdout: "" }),
    git,
    tmpRoot: "/tmp/ev",
    root: "/repo",
    readFileAtSha: async () => { throw new Error("a recall task has no hidden tests"); },
    writeFile: async () => { throw new Error("a recall task has no hidden tests"); },
    applyDocs: async (dir, variant) => docs.push([dir, variant, calls.length]),
    now: (() => { let t = 0; return () => (t += 1); })(),
  });
  const r = await run({ id: "RR1", kind: "recall", prompt: "Add recent.mjs", checks: [{ name: "statePath", match: "statePath\\(" }, { name: "no homedir", absent: "homedir" }] }, "agents-split", 1);
  assert.match(calls[0], /^worktree add --detach \/tmp\/ev\/RR1-[a-f0-9-]+ HEAD$/);
  assert.equal(docs.length, 1);
  assert.equal(docs[0][1], "agents-split");
  const commit = calls.findIndex((c) => / commit /.test(c));
  assert.ok(commit > docs[0][2] - 1 && commit < calls.findIndex((c) => c.includes("diff")), "the docs are committed before the diff is taken");
  assert.equal(r.objective.checksPass, false, "the second check fails: a homedir import was added");
  assert.match(r.artifact, /CHECK: statePath ok; no homedir FAILED/);
  assert.doesNotMatch(oc.calls.prompts[0].text, /statePath|homedir/, "the checks are never shown to the agent");
});
