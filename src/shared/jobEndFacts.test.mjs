import { test } from "node:test";
import assert from "node:assert/strict";
import { redactCommandSecrets, endLineOf, firstLine, runningCommandsOf, stillRunningText, commandsLines, isEndFactLine, COULDNT_CHECK_COMMANDS, END_LINE_MAX } from "./jobEndFacts.mjs";

const report = (label, status = "completed") => ({ info: { role: "assistant" }, parts: [{ type: "tool", tool: "request_report", state: { status, input: { text: "t", ...(label === undefined ? {} : { label }) } } }] });
const MIN = 60_000;

test("the one-liner is the label of the agent's last completed request_report", () => {
  const messages = [report("first label"), report("draft sent to Ana for review")];
  assert.equal(endLineOf({ messages, resultText: "All set.\nMore." }), "draft sent to Ana for review");
});

test("a report that did not complete, or has no label, does not supply the line: the first line of the final message does", () => {
  assert.equal(endLineOf({ messages: [report("never recorded", "error")], resultText: "\n\nSummary of the work\nrest" }), "Summary of the work");
  assert.equal(endLineOf({ messages: [report(undefined)], resultText: "Researched three vendors.\nDetails below." }), "Researched three vendors.");
  assert.equal(endLineOf({ messages: [], resultText: "" }), null);
});

test("the line is one plain line, cut with an ellipsis, with no markdown heading marker", () => {
  assert.equal(firstLine("## A heading"), "A heading");
  const long = firstLine("x".repeat(500));
  assert.equal(long.length, END_LINE_MAX);
  assert.ok(long.endsWith("…"));
});

test("only a running command that names the job's own session counts; an entry that names none is skipped; duplicates collapse", () => {
  const shells = [
    { id: "sh_1", status: "running", command: "npm test\n--watch", sessionID: "ses_job", startedAt: 1000 },
    { id: "sh_1", status: "running", command: "npm test", sessionID: "ses_job", startedAt: 1000 },
    { id: "sh_2", status: "running", command: "sleep 99", sessionID: "ses_other", startedAt: 1 },
    { id: "sh_3", status: "running", command: "orphan", startedAt: 1 },
    { id: "sh_4", status: "exited", command: "done already", sessionID: "ses_job", startedAt: 1 },
  ];
  assert.deepEqual(runningCommandsOf(shells, "ses_job"), [{ command: "npm test", startedAt: 1000 }]);
});

test("the still-running line names each command's age measured to the end of the job, shows three and counts the rest", () => {
  const end = 100 * MIN;
  const one = { running: [{ command: "npm test", startedAt: end - 12 * MIN }] };
  assert.equal(stillRunningText(one, end), "Still running when it ended: `npm test` (started 12 min before it ended)");
  assert.equal(stillRunningText({ running: [] }, end), null);
  const many = { running: ["a", "b", "c", "d", "e"].map((command) => ({ command, startedAt: end - 61 * MIN })) };
  assert.equal(stillRunningText(many, end), "Still running when it ended: `a` (started 1 h 1 min before it ended); `b` (started 1 h 1 min before it ended); `c` (started 1 h 1 min before it ended); and 2 more");
});

test("nothing running says nothing; a read that failed says so", () => {
  assert.deepEqual(commandsLines(undefined, 1), []);
  assert.deepEqual(commandsLines({ checked: true, running: [] }, 1), []);
  assert.deepEqual(commandsLines({ checked: false, running: [] }, 1), [COULDNT_CHECK_COMMANDS]);
});

test("the task card recognises the lines it drops", () => {
  assert.equal(isEndFactLine(stillRunningText({ running: [{ command: "x", startedAt: null }] }, 1)), true);
  assert.equal(isEndFactLine(COULDNT_CHECK_COMMANDS), true);
  assert.equal(isEndFactLine("Branch: a (2 files changed)"), false);
});

test("a command that carries a credential is shown without its value: Authorization headers, Bearer text, flags, SECRET= variables, user:pass@ URLs", () => {
  const token = "sk-exampleSecret123";
  for (const cmd of [
    `curl -H "Authorization: Bearer ${token}" https://api.example.com/v1`,
    `curl -H 'authorization: ${token}' https://api.example.com`,
    `fetch --bearer ${token} now`,
    `deploy --token ${token} --force`,
    `deploy --api-key=${token}`,
    `API_TOKEN=${token} npm run sync`,
    `git clone https://bot:${token}@example.com/r.git`,
  ]) {
    const out = redactCommandSecrets(cmd);
    assert.ok(!out.includes(token), `${cmd} → ${out}`);
    assert.ok(out.includes("[REDACTED]"), out);
  }
  assert.equal(redactCommandSecrets(`curl -H "Authorization: Bearer ${token}" https://api.example.com/v1`), 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com/v1');
  for (const plain of ["npm test -- --watch", "sleep 360; echo long-finished", "git clone https://example.com/r.git", "echo token"]) assert.equal(redactCommandSecrets(plain), plain);
  // the shell list a job's command goes through shows it redacted, and the value is gone before the line is cut (no half of it survives the length cap)
  const listed = (command) => runningCommandsOf([{ id: "a", status: "running", sessionID: "s", startedAt: 1, command }], "s")[0].command;
  assert.equal(listed(`curl -H "Authorization: Bearer ${token}" https://api.example.com`), 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com');
  assert.ok(!listed(`curl ${"x".repeat(75)} -H "Authorization: Bearer ${token}"`).includes("sk-"), "no half of the value after the cut");
});

test("a key header with a scheme word or := loses the value, not the word; sshpass -p and docker login -p lose the password", () => {
  for (const cmd of [
    "curl -H 'X-Auth-Token: Token fake-one' https://x.test",
    "curl -H 'X-Api-Key: Basic fake-one' https://x.test",
    "api-key := fake-one",
    "sshpass -p fake-one ssh host",
    "docker login -u bo -p fake-one r.example.org",
  ]) {
    const out = redactCommandSecrets(cmd);
    assert.ok(!out.includes("fake-one") && out.includes("[REDACTED]"), `${cmd} → ${out}`);
  }
});

test("quoted values are redacted too: single and double quotes (with spaces and escaped quotes), --flag=value, --flag value, KEY=\"...\", an unterminated quote, a value across lines", () => {
  const T = "veryPrivateToken123456789";
  const cmds = [
    `deploy --token '${T}'`,
    `deploy --token "${T}"`,
    `deploy --token='${T}' now`,
    `deploy --api-key="${T} with spaces" now`,
    `env API_TOKEN='${T}' sleep 90`,
    `env API_TOKEN="${T}" sleep 90`,
    String.raw`SERVICE_SECRET="a \"quoted\" ${T}" run`,
    `deploy --password '${T} unterminated`,
    `deploy --token '${T}\nsecond line' now`,
  ];
  for (const cmd of cmds) {
    const out = redactCommandSecrets(cmd);
    assert.ok(!out.includes(T) && out.includes("[REDACTED]"), `${cmd} → ${out}`);
    // the list the job's facts come from redacts before its first-line and length cuts
    const listed = runningCommandsOf([{ id: "a", status: "running", sessionID: "s", startedAt: 1, command: cmd }], "s")[0].command;
    assert.ok(!listed.includes(T) && !listed.includes("quoted"), listed);
  }
  assert.equal(redactCommandSecrets(`deploy --token '${T}'`), "deploy --token [REDACTED]");
  assert.equal(redactCommandSecrets(`env API_TOKEN='${T}' sleep 90`), "env API_TOKEN=[REDACTED] sleep 90");
  for (const plain of ["echo 'hello world'", 'git commit -m "fix the token parser"', "npm run build --tokenize 'x'"]) assert.equal(redactCommandSecrets(plain), plain);
});
