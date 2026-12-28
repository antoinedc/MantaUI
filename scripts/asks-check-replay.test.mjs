// The line replay, dry run: sheet, labels, run and score over an invented record and history, with a made-up model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAskStore } from "../src/server/asks/store.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { main } from "./asks-check-replay.mjs";

const PROJECT = "acme-shop";
const HOUR = 60 * 60 * 1000;

/** A record with two lines: one finished after only a mockup was delivered, one open. */
function invented(t) {
  const dir = mkdtempSync(join(tmpdir(), "asks-check-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "shop");
  mkdirSync(repo);
  writeFileSync(join(repo, "AGENTS.md"), "Work is done when it is merged into main.\n");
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
  store.putLink({ kind: "delivery", ref: "rcpt_1", askId: cards, fromSession: "ses_main", how: "message", at: clock });
  clock += HOUR;
  store.update(cards, { state: "done", result: "The mockup is yours.", ended_at: clock });
  clock += HOUR;
  said("msg_2", "Now build the real thing");
  const emails = line("Order emails", "msg_3", "Fix the order emails");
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
  assert.match(logged[0], /FAIL {2}reversed: 0 cases, 0 wrongly closed: no case, the replay is incomplete/);
  assert.match(logged[0], /pass {2}same section in both runs: 3\/3/);
  assert.doesNotMatch(logged[0], new RegExp(`${cards}|Gift`), "counts only");
  assert.deepEqual(readFileSync(source), before, "the source record is only read");
});
