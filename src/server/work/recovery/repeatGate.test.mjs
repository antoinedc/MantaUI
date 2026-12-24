// The gate and the check (failed-tasks design §5, brief 3). Fixtures are built from the spec's facts, with invented names.
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_LIMIT_MS, checkPermissions, createOutsideCheck, describeCalls } from "./outsideCheck.mjs";
import { createRepeatGate } from "./repeatGate.mjs";

const call = (name, input, { status = "completed", output = "ok" } = {}) => ({ type: "tool", name, state: { status, input, content: [{ type: "text", text: output }] } });
const step = (...content) => ({ type: "assistant", content });
const quiet = { log() {}, warn() {} };

/** One failed task with `records` as its history; the model answers with `replies` in turn. */
function world(records, { replies = [], folder = null, children = {}, job = {}, ask = null, clock = null, checkOpts = {} } = {}) {
  const asked = [];
  const check = createOutsideCheck({
    ask: ask ?? (async (a) => { asked.push(a); const r = replies[Math.min(asked.length, replies.length) - 1]; return typeof r === "function" ? r() : JSON.stringify(r); }),
    sleep: async () => {},
    log: quiet,
    ...checkOpts,
  });
  const gate = createRepeatGate({
    loadJobs: async () => [{ id: "job_1", childSessionID: "ses_1", submittedAt: 1, parentDirectory: folder ?? "/nowhere", ...job }],
    readHistory: async (sid) => (sid === "ses_1" ? (typeof records === "function" ? records() : records) : children[sid]?.records ?? []),
    listChildSessions: async (sid) => Object.entries(children).filter(([, c]) => c.parent === sid).map(([id]) => ({ id })),
    folderExists: (p) => p === folder,
    check,
    log: quiet,
    ...(clock ? { now: clock } : {}),
  });
  const verdict = async (how = "retry") => {
    for (let i = 0; i < 200; i++) {
      const v = await gate.mayRepeat({ jobId: "job_1", how });
      if (v !== "checking") return v;
      await new Promise((r) => setTimeout(r, 5));
    }
    return "checking";
  };
  return { gate, verdict, asked };
}

const outreach = (lines) => [step(call("shell", { command: "python3 campaign.py run" }, { status: "running", output: lines }))];
const answer = (effect, quote, extra = {}) => ({ effect, kind: "send", done: null, total: null, evidence: [{ quote }], ...extra });

test("never started: no history, no model call", async () => {
  const w = world([], { job: { childSessionID: null, submittedAt: null } });
  assert.equal(await w.verdict(), "yes");
  assert.equal(w.asked.length, 0);
});

test("only tools that can't act outside: no model call", async () => {
  const w = world([step(call("read", { path: "a" }), call("grep", { pattern: "x" }), call("edit", { path: "a" }), call("todowrite", {}), call("webfetch", { url: "https://example.org" }))]);
  assert.equal(await w.verdict(), "yes");
  assert.equal(w.asked.length, 0);
});

test("any shell command is checked, however harmless it looks", async () => {
  const w = world([step(call("shell", { command: "ls" }, { output: "README.md listing" }))], { replies: [answer("none", "README.md listing")] });
  assert.equal(await w.verdict(), "yes");
  assert.ok(w.asked.length > 0);
});

test("a resume looks only at calls with no recorded result; a fresh session looks at every call", async () => {
  const records = [step(call("shell", { command: "send-all" }, { output: "sent 7 of 7 emails" }))];
  const resume = world(records);
  assert.equal(await resume.verdict("resume"), "yes");
  assert.equal(resume.asked.length, 0);
  const retry = world(records, { replies: [answer("all", "sent 7 of 7 emails")] });
  assert.equal(await retry.verdict("retry"), "done");
});

test("all sent: a fresh retry is settled as done; the same session resumes with that fact", async () => {
  const records = outreach("sent 7 of 7 emails");
  const reply = answer("all", "sent 7 of 7 emails", { done: 7, total: 7 });
  assert.equal(await world(records, { replies: [reply] }).verdict("retry"), "done");
  const w = world(records, { replies: [reply] });
  assert.equal(await w.verdict("resume"), "yes");
  assert.match(w.gate.sentBy("job_1", "resume"), /already taken effect: sent 7 of 7 emails\./);
});

test("7 of 10 sent: the resumed session isn't told that everything went out", async () => {
  // the check saw only the cut-off step, so "all" is about that step, not about what the task was asked to do
  const w = world(outreach("progress: 7 of 10 emails sent"), { replies: [answer("all", "7 of 10 emails sent")] });
  assert.equal(await w.verdict("resume"), "yes");
  assert.equal(w.gate.sentBy("job_1", "resume"), "This step had already taken effect: 7 of 10 emails sent. Don't repeat it. Check what is left and finish it.");
});

test("6 of 10 sent: ask", async () => {
  const w = world(outreach("progress: 6 of 10 emails sent"), { replies: [answer("some", "6 of 10 emails sent", { done: 6, total: 10 })] });
  assert.equal(await w.verdict("resume"), "ask");
  assert.equal(w.gate.sentBy("job_1", "resume"), null);
});

test("counts are kept only when a verified quote holds them", async () => {
  const check = createOutsideCheck({ ask: async () => JSON.stringify(answer("some", "emails are going out", { done: 6, total: 10 })), sleep: async () => {}, log: quiet });
  const got = await check({ calls: [{ name: "shell", input: "run", output: "emails are going out", noResult: true }], folder: null });
  assert.deepEqual([got.effect, got.done, got.total], ["some", null, null]);
});

test("a quote that isn't in the record makes the answer unknown", async () => {
  const w = world(outreach("starting"), { replies: [answer("none", "nothing was sent at all")] });
  assert.equal(await w.verdict(), "ask");
});

test("'none' without any evidence is unknown", async () => {
  const w = world(outreach("starting"), { replies: [{ effect: "none", evidence: [] }] });
  assert.equal(await w.verdict(), "ask");
});

test("an unreadable log: the check says unknown, so ask", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  const w = world(outreach("starting"), { folder, replies: [{ effect: "none", evidence: [{ quote: "0 emails sent", file: "missing.log" }] }] });
  assert.equal(await w.verdict(), "ask");
});

test("a log quoted from the run's folder is found there; one outside it is not read", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  await writeFile(join(folder, "send.log"), "dry run: 0 emails sent\n");
  const inFolder = world(outreach("starting"), { folder, replies: [{ effect: "none", evidence: [{ quote: "0 emails sent", file: "send.log" }] }] });
  assert.equal(await inFolder.verdict(), "yes");
  assert.equal(inFolder.asked[0].directory, folder);
  const outside = world(outreach("starting"), { folder, replies: [{ effect: "none", evidence: [{ quote: "0 emails sent", file: "../send.log" }] }] });
  assert.equal(await outside.verdict(), "ask");
});

test("a detached process still sending: the log is read again, and a growing one asks", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  const log = join(folder, "send.log");
  await writeFile(log, "email 1 sent\n");
  let reads = 0;
  const w = world(outreach("started in the background"), {
    folder,
    replies: [{ effect: "all", evidence: [{ quote: "email 1 sent", file: "send.log" }] }],
    checkOpts: { sleep: async () => { reads += 1; await appendFile(log, `email ${reads + 1} sent\n`); } },
  });
  assert.equal(await w.verdict(), "ask");
  assert.equal(w.asked.length, 2);
});

test("the check takes too long, or fails: ask", async () => {
  const slow = world(outreach("x"), { ask: () => new Promise(() => {}), checkOpts: { limitMs: 20 } });
  assert.equal(await slow.verdict(), "ask");
  const broken = world(outreach("x"), { ask: async () => { throw new Error("no model"); } });
  assert.equal(await broken.verdict(), "ask");
  const garbled = world(outreach("x"), { replies: [() => "I think it's fine"] });
  assert.equal(await garbled.verdict(), "ask");
});

test("an unreadable history is asked again, and after 10 minutes asks", async () => {
  let t = 0;
  const w = world(() => { throw new Error("opencode is down"); }, { clock: () => t });
  assert.equal(await w.gate.mayRepeat({ jobId: "job_1", how: "resume" }), "checking");
  t = CHECK_LIMIT_MS;
  assert.equal(await w.gate.mayRepeat({ jobId: "job_1", how: "resume" }), "ask");
});

test("a pruned record: ask", async () => {
  const w = world([]);
  assert.equal(await w.gate.mayRepeat({ jobId: "job_gone", how: "retry" }), "ask");
});

test("what a subagent ran counts", async () => {
  const w = world([step(call("subagent", {}, { output: "delegated" }))], {
    children: { ses_sub: { parent: "ses_1", records: [step(call("shell", { command: "notify" }, { output: "posted the message" }))] } },
    replies: [answer("all", "posted the message")],
  });
  assert.equal(await w.verdict(), "done");
  assert.match(w.asked[0].instruction, /posted the message/);
});

for (const [what, command, output] of [
  ["a deploy cut off midway", "./scripts/deploy.sh", "uploading release… 2 of 5 machines updated"],
  ["a package publish cut off midway", "npm publish --workspaces", "published widget-core@1.2.0; publishing widget-cli"],
]) {
  test(`independent case, ${what}: ask`, async () => {
    const quote = output.split(";")[0];
    const w = world([step(call("shell", { command }, { status: "error", output }))], { replies: [{ effect: "some", kind: "deploy", evidence: [{ quote }] }] });
    assert.equal(await w.verdict("retry"), "ask");
  });
}

test("secrets are removed before the check reads the calls", async () => {
  const w = world(outreach("API_KEY=abc123secret sent"), { replies: [answer("unknown", "x")] });
  await w.verdict();
  assert.doesNotMatch(w.asked[0].instruction, /abc123secret/);
});

const promptFor = async (input, output) => {
  const w = world([step(call("shell", input, { status: "running", output }))], { replies: [answer("unknown", "x")] });
  await w.verdict();
  return w.asked[0].instruction;
};

test("a double-quoted secret with a space is removed whole", async () => {
  const prompt = await promptFor({ command: 'export API_KEY="fake-one two-words" && run' }, "ok");
  assert.doesNotMatch(prompt, /fake-one|two-words/);
});

test("a quoted --token flag is removed", async () => {
  const prompt = await promptFor({ command: 'tool --token "fake-three four-words" go' }, "ok");
  assert.doesNotMatch(prompt, /fake-three|four-words/);
});

test("secret fields in JSON output and in structured input are removed; counts stay", async () => {
  const prompt = await promptFor(
    { url: "https://example.org", password: "fake-five six", env: { CLIENT_SECRET: "fake-seven eight" } },
    '{"user":"a","password": "fake-nine ten","access_token":"fake-eleven","max_tokens": 4096,"sent": 7}\nbody: "{\\"api_key\\": \\"fake-twelve\\"}"',
  );
  assert.doesNotMatch(prompt, /fake-(five|seven|nine|eleven|twelve)| six|eight| ten"/);
  assert.match(prompt, /"max_tokens": 4096,"sent": 7/);
});

test("a check refused once is tried again, and the task resumes", async () => {
  let tries = 0;
  const w = world(outreach("sent 7 of 7 emails"), {
    ask: async () => {
      if (++tries === 1) throw new Error("the check didn't run: budget");
      return JSON.stringify(answer("all", "sent 7 of 7 emails"));
    },
  });
  assert.equal(await w.verdict("resume"), "yes");
  assert.equal(tries, 2);
});

test("the check's session rules: everything denied but read and glob; no folder, nothing at all", () => {
  const allowed = checkPermissions("/work/run").filter((r) => r.effect === "allow").map((r) => r.action);
  assert.deepEqual(allowed, ["read", "glob"]);
  assert.deepEqual(checkPermissions("/work/run")[0], { action: "*", resource: "*", effect: "deny" });
  assert.deepEqual(checkPermissions(null).filter((r) => r.effect === "allow"), []);
});

test("a run on a machine is judged on its calls alone: a folder of this box says nothing about it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  try {
    const w = world([step(call("shell", { command: "deploy" }))], { replies: [{ effect: "unknown" }], folder, job: { place: { on: "machine", key: "job_1:1" } } });
    assert.equal(await w.verdict(), "ask");
    assert.equal(w.asked[0].directory, null);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a run the local worker did was here: its folder is read like any run's on this server", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  try {
    const w = world([step(call("shell", { command: "deploy" }))], { replies: [{ effect: "unknown" }], folder, job: { place: { on: "machine", local: true, key: "job_1:1" } } });
    assert.equal(await w.verdict(), "ask");
    assert.equal(w.asked[0].directory, folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

const inputOf = async (input, output = "ok") => promptFor(input, output);

for (const [what, command] of [
  ["escaped quotes in a nested command", 'bash -c "export API_KEY=\\"fake-one two-words\\" && run"'],
  ["an escaped quoted flag", 'ssh host "tool --password \\"fake-one two-words\\""'],
  ["curl -u", "curl -s -u admin:fake-one https://example.org"],
  ["curl --user, quoted", 'curl --user "admin:fake-one two-words" https://example.org'],
  ["curl -su, joined", "curl -suadmin:fake-one https://example.org"],
  ["an X-Api-Key header", "curl -H 'X-Api-Key: fake-one' https://example.org"],
  ["a YAML password", "cat <<X > c.yml\n  password: fake-one\n  db_pass: \"fake-one two-words\"\nX"],
  ["DB_PASS=", "DB_PASS=fake-one MYSQL_PWD='fake-one two-words' ./run"],
  ["a JSON Basic auth header", `curl -d '{"Authorization": "Basic fake-one"}' https://example.org`],
  ["a JSON auth field", `echo '{"auths":{"r.example.org":{"auth":"fake-one"}}}'`],
]) {
  test(`secrets are removed: ${what}`, async () => {
    for (const prompt of [await inputOf({ command }), await inputOf({ command: "cat log" }, command)]) assert.doesNotMatch(prompt, /fake-one|two-words/);
  });
}

test("secret fields of structured input are removed: auth and DB_PASS", async () => {
  // (a quote inside the value: once it is JSON, the patterns can't see where it ends)
  const prompt = await inputOf({ env: { DB_PASS: 'a" fake-one' }, auth: 'b" fake-two' });
  assert.doesNotMatch(prompt, /fake-(one|two)/);
});

test("ordinary text that only looks alike stays", async () => {
  const kept = "git push -u origin main:main; docker run -u 1000:1000 img; curl -s https://example.org; PWD=/work TESTS_PASSED=7 max_tokens: 4096";
  assert.ok((await inputOf({ url: "x" }, kept)).includes(kept));
});

test("a 100 KB text is cut before it is cleaned: fast, and both ends are kept", async () => {
  const seen = [];
  const long = `START ${"a.".repeat(50_000)} END`;
  const began = Date.now();
  const got = await describeCalls([{ name: "shell", input: long, output: long, noResult: true }], async (t) => { seen.push(t.length); return t; });
  assert.ok(Date.now() - began < 2_000);
  assert.ok(Math.max(...seen) < 10_000);
  assert.match(got.text, /input: START [^]* END\noutput: START [^]* END$/);
});

test("a secret across the cut is still removed", async () => {
  // the marker sits in what is left out, its value in the part that is kept
  const text = `${"x ".repeat(30_000)}DB_PASS="${"y".repeat(200)} fake-one${" z".repeat(700)}"`;
  const got = await describeCalls([{ name: "shell", input: "run", output: text, noResult: true }]);
  assert.doesNotMatch(got.text, /fake-one/);
});

test("the run's folder: links and secret files are not readable", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gate-"));
  try {
    await mkdir(join(folder, "sub"));
    await mkdir(join(folder, "node_modules"));
    for (const f of [".envrc", ".ENV", "sub/Secrets.JSON", "sub/send.log"]) await writeFile(join(folder, f), "x");
    await symlink("/etc", join(folder, "sub", "away"));
    await symlink(join(folder, ".ENV"), join(folder, "node_modules", "inner.log"));
    const w = world([step(call("shell", { command: "deploy" }))], { replies: [{ effect: "unknown" }], folder });
    await w.verdict();
    const denied = new Set(w.asked[0].permissions.filter((r) => r.action === "read" && r.effect === "deny").map((r) => r.resource));
    for (const r of [".envrc", ".ENV", "sub/Secrets.JSON", "sub/away", "sub/away/*", "node_modules/*", ".git/*", "../*"]) assert.ok(denied.has(r), r);
    assert.ok(!denied.has("sub/send.log"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a folder that can't be listed: no file access", async () => {
  const w = world([step(call("shell", { command: "deploy" }))], { replies: [{ effect: "unknown" }], folder: "/no/such/folder" });
  await w.verdict();
  assert.equal(w.asked[0].directory, null);
  assert.deepEqual(w.asked[0].permissions.filter((r) => r.effect === "allow"), []);
});
