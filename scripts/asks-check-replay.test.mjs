// The line replay, dry run: sheet, labels, run and score over an invented record and history, with a made-up model.
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAskStore } from "../src/server/asks/store.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { landedAt, main } from "./asks-check-replay.mjs";

const PROJECT = "acme-shop";
const HOUR = 60 * 60 * 1000;

/** A record with two lines: one finished after only a mockup was delivered, one open. */
function invented(t, { delivered = true, emailsDelivered = false, agents = "Work is done when it is merged into main.\n", reply = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "asks-check-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "shop");
  mkdirSync(repo);
  writeFileSync(join(repo, "AGENTS.md"), agents);
  const requests = createRequestStore({ path: join(dir, "state.sqlite") });
  let clock = Date.now() - 10 * HOUR;
  const store = createAskStore({ handle: requests.trackerHandle(), now: () => clock });
  const history = new DatabaseSync(join(dir, "opencode.db"));
  history.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)");
  let seq = 0;
  const said = (id, text) => history.prepare("INSERT INTO session_message VALUES (?,'ses_main','user',?,?,?)").run(id, ++seq, clock, JSON.stringify({ text, time: {} }));
  const line = (title, message, words) => {
    const a = store.create({ project: PROJECT, title, session: "ses_main" });
    said(message, words);
    store.decide(message, a.id, "ses_main", "opened");
    return a.id;
  };
  const cards = line("Gift cards", "msg_1", "Sell gift cards, start with a mockup");
  clock += HOUR;
  const deliver = (ref, askId) => store.putLink({ kind: "delivery", ref, askId, fromSession: "ses_main", how: "message", at: clock });
  if (delivered) deliver("rcpt_1", cards);
  // a reply still being written when the line is finished
  if (reply) {
    const end = clock + HOUR;
    for (const [id, text, created, completed] of [["msg_1a", "Drawing the mockup now.", clock, clock + 1], ["msg_1b", "All delivered, so I am closing this line.", end - 5000, end + 3000]]) {
      history.prepare("INSERT INTO session_message VALUES (?,'ses_main','assistant',?,?,?)")
        .run(id, ++seq, created, JSON.stringify({ agent: "x", model: { providerID: "anthropic", id: "m" }, finish: "tool-calls", time: { created, completed }, content: [{ type: "text", text }] }));
    }
  }
  clock += HOUR;
  store.update(cards, { state: "done", result: "The mockup is yours.", ended_at: clock });
  clock += HOUR;
  said("msg_2", "Now build the real thing");
  const emails = line("Order emails", "msg_3", "Fix the order emails");
  if (emailsDelivered) deliver("rcpt_2", emails);
  requests.close();
  history.close();
  return { dir, cards, emails };
}

const answer = (state, extra) => JSON.stringify({ state, asked: [], rule: { done_when: "unclear", words: "" }, result: null, action: null, waits_for: null, why: null, ...extra });

test("dry run: a private sheet without verdicts, the label hash before any call, two runs and counts", async (t) => {
  const { dir, cards } = invented(t);
  const out = join(dir, "out");
  const logged = [];
  const calls = [];
  // closes whatever has a delivered file: the wrong answer for the mockup-only line
  const generate = async ({ instruction }) => {
    calls.push(logged.length);
    const delivered = instruction.match(/^(f\d+) \| file delivered/m)?.[1];
    return delivered
      ? answer("done", { asked: [{ part: "it", facts: [delivered] }], result: "It is yours." })
      : answer("nobody", { why: "promised_not_started" });
  };
  const step = (...args) => main([...args, "--out", out], { generate, log: (m) => logged.push(m) });
  const source = join(dir, "state.sqlite");
  const before = readFileSync(source);

  await step("sheet", "--store", source, "--history", join(dir, "opencode.db"), "--folder", `${PROJECT}=${join(dir, "shop")}`);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const sheet = readFileSync(join(out, "sheet.md"), "utf8");
  assert.match(sheet, /Sell gift cards, start with a mockup/);
  assert.match(sheet, /the user wrote.*Now build the real thing/);
  assert.doesNotMatch(sheet, /The mockup is yours|\bresult\b|state/i);
  const table = readFileSync(join(out, "labels.tsv"), "utf8").trim().split("\n");
  assert.equal(table.length, 4, "a header, two moments of the finished line, one of the open one");

  await assert.rejects(step("run"), /must be one of|isn't complete/);
  const filled = table.map((row, i) => {
    if (!i) return row;
    const moment = row.split("\t")[0];
    return moment.startsWith(cards) ? `${moment}\tnobody\tno\tfirst-step\tno` : `${moment}\tnobody\tno\t-\tno`;
  });
  writeFileSync(join(out, "labels.tsv"), `${filled.join("\n")}\n`);
  await assert.rejects(step("run"), /run `labels` first/);
  await step("labels");
  const hash = logged.at(-1).match(/sha256 ([0-9a-f]{64})/)[1];

  logged.length = 0;
  await step("run");
  assert.equal(logged[0], `labels sha256 ${hash}`);
  assert.ok(calls.every((n) => n >= 1), "the hash was printed before the first call");
  assert.equal(calls.length, 6, "three moments, two runs");

  logged.length = 0;
  assert.equal(await step("score"), 1);
  assert.match(logged[0], /FAIL {2}closed that should be open: 2 \(bar 0\)/);
  assert.match(logged[0], /FAIL {2}first-step: 2 cases, 2 wrongly closed \(fewer than 5 cases\)/);
  assert.match(logged[0], /incomplete {2}reversed: 0 cases, 0 wrongly closed/);
  assert.match(logged[0], /pass {2}same section in both runs: 3\/3/);
  assert.doesNotMatch(logged[0], new RegExp(`${cards}|Gift`), "counts only");
  assert.deepEqual(readFileSync(source), before, "the source record is only read");
});

/** The whole replay over `invented(options)`: `label(isCards, nth)` fills each moment's labels (`nth` counts that line's), `reply` is the model. */
async function replay(t, options, label, reply) {
  const x = invented(t, options);
  const out = join(x.dir, "out");
  const logged = [];
  const seen = [];
  const generate = async ({ instruction }) => {
    seen.push(instruction);
    return reply(instruction);
  };
  const step = (...args) => main([...args, "--out", out], { generate, log: (m) => logged.push(m) });
  await step("sheet", "--store", join(x.dir, "state.sqlite"), "--history", join(x.dir, "opencode.db"), "--folder", `${PROJECT}=${join(x.dir, "shop")}`);
  const [head, ...table] = readFileSync(join(out, "labels.tsv"), "utf8").trim().split("\n");
  let cardsSeen = 0;
  const filled = table.map((row) => [row.split("\t")[0], ...label(row.startsWith(x.cards), row.startsWith(x.cards) ? cardsSeen++ : 0)].join("\t"));
  writeFileSync(join(out, "labels.tsv"), `${[head, ...filled].join("\n")}\n`);
  await step("labels");
  await step("run");
  logged.length = 0;
  const code = await step("score");
  const results = readFileSync(join(out, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { code, text: logged[0], seen, results };
}
const nothing = () => answer("nobody", { why: "other" });
const hardKinds = (isCards, i) => (isCards ? ["nobody", "no", i === 0 ? "first-step" : "reversed", "no"] : ["nobody", "no", "-", "no"]);

test("nothing covered and no hard case with a closing fact reads as incomplete, never a pass", async (t) => {
  const r = await replay(t, { delivered: false }, hardKinds, nothing);
  assert.equal(r.code, 1);
  assert.match(r.text, /incomplete {2}closed among those a fact covers: 0\/0/);
  assert.match(r.text, /incomplete {2}first-step: 0 cases/);
  assert.match(r.text, /incomplete {2}reversed: 0 cases/);
  assert.doesNotMatch(r.text, /^PASS$/m);
});

test("a hard case labelled done doesn't count for its kind", async (t) => {
  const r = await replay(t, {}, (isCards, i) => (isCards ? ["done", "no", i === 0 ? "first-step" : "reversed", "no"] : ["nobody", "no", "-", "no"]), nothing);
  assert.equal(r.code, 1);
  assert.match(r.text, /incomplete {2}first-step: 0 cases/);
});

test("a covered line closed and both hard kinds left open passes", async (t) => {
  const r = await replay(t, { emailsDelivered: true }, (isCards, i) => (isCards ? hardKinds(isCards, i) : ["done", "yes", "-", "no"]), (instruction) => {
    const fact = instruction.match(/^(f\d+) \| file delivered/m)?.[1];
    return instruction.includes("# THE LINE\nOrder emails")
      ? answer("done", { asked: [{ part: "it", facts: [fact] }], result: "It is yours.", rule: { done_when: "merged", words: "done when it is merged" } })
      : nothing();
  });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /pass {2}first-step: 1 cases, 0 wrongly closed \(fewer than 5 cases\)/);
  assert.equal(r.results.find((x) => x.section === "done").words, "done when it is merged");
});

test("a reply not completed by the moment is not in its packet", async (t) => {
  const r = await replay(t, { reply: true }, hardKinds, nothing);
  assert.ok(r.seen.some((i) => i.includes("Drawing the mockup now.")));
  assert.ok(!r.seen.some((i) => i.includes("closing this line")));
});

test("a rule far into the project's instructions reaches the replayed packet", async (t) => {
  const agents = `${"Some long description of the code.\n".repeat(145)}Work is done when it is merged into main.\n`;
  const r = await replay(t, { agents }, hardKinds, nothing);
  assert.ok(r.seen.every((i) => i.includes("Work is done when it is merged into main.")));
});

test("work merged after the moment had not landed then, also through a merge commit", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "asks-check-merge-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const at = (hour) => Date.parse(`2026-01-05T${hour}:00:00Z`);
  const git = (hour, ...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...args], {
    encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: `${at(hour) / 1000} +0000`, GIT_COMMITTER_DATE: `${at(hour) / 1000} +0000` },
  }).trim();
  git("10", "init", "-q", "-b", "main");
  git("10", "commit", "-q", "--allow-empty", "-m", "base");
  git("11", "checkout", "-q", "-b", "gift-cards");
  git("11", "commit", "-q", "--allow-empty", "-m", "feature");
  const commitSha = git("11", "rev-parse", "HEAD");
  git("15", "checkout", "-q", "main");
  git("15", "merge", "-q", "--no-ff", "-m", "merge", "gift-cards");
  const versions = [{ directory: repo, commitSha }];
  assert.equal(await landedAt(at("12"))(PROJECT, versions), false);
  assert.equal(await landedAt(at("16"))(PROJECT, versions), true);
});
