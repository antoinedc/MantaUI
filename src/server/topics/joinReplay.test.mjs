import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JOIN_MAX_CANDIDATES } from "./joinCheck.mjs";
import { JOIN_PROMPT_VERSION, MARKS, casesOf, promptOf, promptHash, scoreReplay, meetsMarks, describeScore, judge, candidateId } from "./joinReplay.mjs";

const read = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8"));
const fixture = read("joinCases.json");
const cases = casesOf(fixture);
const recordedPath = fileURLToPath(new URL("../fixtures/joinRecorded.json", import.meta.url));

/** Answers that follow the labels exactly. */
const perfect = () => Object.fromEntries(cases.map((c) => [c.id, c.label.answer === "new" ? "new" : c.label.ids[0]]));
const wrongTopicOf = (c) => c.candidates.find((k) => !c.label.ids.includes(k.id)).id;

// ---------- the labelled set ----------

test("the set is the 24 hand-offs of 11 Dec: 11 + 10 + 3 over three project chats, each with an open topic to join", () => {
  assert.equal(cases.length, 24);
  assert.equal(new Set(cases.map((c) => c.id)).size, 24);
  const perThread = (t) => fixture.cases.filter((c) => c.thread === t).length;
  assert.deepEqual([perThread("a"), perThread("b"), perThread("c")], [11, 10, 3]);
  for (const c of fixture.cases) assert.ok(c.candidates.length > 0, `${c.id} has no open topic, so the check would not run`);
});

test("every case is well formed: candidates exist in its thread, at most 30, no repeats; a join label names listed candidates; a message fits the 600-character read", () => {
  for (const c of fixture.cases) {
    const topics = fixture.threads[c.thread].topics;
    assert.ok(c.candidates.length <= JOIN_MAX_CANDIDATES, c.id);
    assert.equal(new Set(c.candidates).size, c.candidates.length, `${c.id} repeats a candidate`);
    for (const k of c.candidates) {
      assert.equal(typeof topics[k]?.title, "string", `${c.id}: ${k} is not a topic of thread ${c.thread}`);
      assert.ok(topics[k].asked.trim() && topics[k].asked.length <= 200, `${k} needs an 'asked' note that fits the 200-character read`);
    }
    assert.ok(c.message.trim() && c.message.length <= 600, `${c.id} message`);
    assert.ok(["join", "new"].includes(c.label.answer), c.id);
    if (c.label.answer === "join") {
      assert.ok(c.label.topics.length >= 1, `${c.id} joins nothing`);
      for (const k of c.label.topics) assert.ok(c.candidates.includes(k), `${c.id}: label ${k} is not a candidate`);
    } else assert.equal(c.label.topics, undefined, `${c.id}`);
    assert.equal(typeof c.note, "string", `${c.id} needs the reason for its label`);
  }
});

test("a case's prompt is the floor's own prompt: it lists the message, the request title and every candidate id", () => {
  const c = cases[3];
  const p = promptOf(c);
  assert.ok(p.includes(`Message that started the work: ${c.message}`));
  assert.ok(p.includes(`Title of the request: ${c.requestTitle}`));
  for (const k of c.candidates) assert.ok(p.includes(`- ${k.id} | ${k.title} | asked: ${k.asked}`), "the floor shows each candidate's asked note too");
  assert.match(candidateId("a01"), /^top_[0-9a-f]{24}$/);
  assert.notEqual(candidateId("a01"), candidateId("b01"));
});

// This repository is public and the real hand-offs are private chat text. The set is a hand-written generic rewrite; this scan is the tripwire for what
// must never be in it: addresses, e-mails, paths, amounts of money, ids, and the names of this box's own projects or the vendors it talks to.
const PRIVATE_LOOKING = [
  [/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|dev|app|ai|net|org|co|pages)\b/i, "a web address"],
  [/\S@\S+\.\S/, "an e-mail address"],
  [/(^|[\s"'(])(~\/|\/(home|users|tmp|var|etc|mnt|opt|root)\b)/i, "a file path"],
  [/[$€£]\s?\d|\d\s?(usd|eur|gbp|dollars?|euros?|cents?)\b|\b\d+(\.\d\d)?\s?\/\s?(mo|month|yr|year)\b/i, "an amount of money"],
  [/\b[0-9a-f]{8,}\b|\d{6,}/i, "an id or a long number"],
  [/\b(ronda|envie|leasebot|tenanture|stripe|anthropic|claude|openai|posthog|plaid|instagram|tiktok|reels?)\b/i, "a project or vendor name"],
];

test("the committed set holds nothing that looks private: no address, e-mail, path, amount, id or real project / vendor name", () => {
  const texts = [];
  const walk = (v, where) => {
    if (typeof v === "string") texts.push([where, v]);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  };
  walk(fixture, "joinCases");
  assert.ok(texts.length > 200);
  for (const [where, text] of texts) for (const [re, what] of PRIVATE_LOOKING) assert.ok(!re.test(text), `${where} looks like it holds ${what}: ${text.slice(0, 80)}`);
});

// ---------- scoring ----------

test("answers that follow the labels meet the marks with nothing wrong and every join found", () => {
  const s = scoreReplay(cases, perfect());
  assert.equal(s.cases, 24);
  assert.equal(s.wrongJoins, 0);
  assert.equal(s.joinsFound, s.joinsLabelled);
  assert.equal(s.joinsLabelled, 18);
  assert.equal(meetsMarks(s), true);
});

test("a join to a topic the label doesn't accept is a wrong join, whether the label says new or names other topics", () => {
  const newCase = cases.find((c) => c.label.answer === "new");
  const joinCase = cases.find((c) => c.label.answer === "join");
  assert.equal(judge(newCase, wrongTopicOf(newCase)).outcome, "wrong-join");
  assert.equal(judge(joinCase, wrongTopicOf(joinCase)).outcome, "wrong-join");
  assert.equal(judge(joinCase, joinCase.label.ids[joinCase.label.ids.length - 1]).outcome, "found", "any listed topic counts");
});

test("new, an unreadable answer, an unlisted id and no answer all make a new topic: kept new when the label says new, a missed join otherwise", () => {
  const newCase = cases.find((c) => c.label.answer === "new");
  const joinCase = cases.find((c) => c.label.answer === "join");
  for (const text of ["new", "New.", "", null, undefined, "top_000000000000000000000000", "I think it is the first one", `${joinCase.label.ids[0]} or new`]) {
    assert.equal(judge(newCase, text).outcome, "right-new", String(text));
    assert.equal(judge(joinCase, text).outcome, "missed", String(text));
  }
});

test("the marks: no wrong join is allowed, not even one; at least half the labelled joins must be found", () => {
  const wrongOn = (n) => {
    const a = perfect();
    const news = cases.filter((c) => c.label.answer === "new");
    for (const c of news.slice(0, n)) a[c.id] = wrongTopicOf(c);
    return scoreReplay(cases, a);
  };
  assert.equal(meetsMarks(wrongOn(0)), true);
  assert.equal(meetsMarks(wrongOn(1)), false, "one wrong join fails the gate");
  assert.equal(meetsMarks(wrongOn(2)), false);
  const missJoins = (n) => {
    const a = perfect();
    for (const c of cases.filter((x) => x.label.answer === "join").slice(0, n)) a[c.id] = "new";
    return scoreReplay(cases, a);
  };
  assert.equal(meetsMarks(missJoins(9)), true, "9 of 18 found is half");
  assert.equal(meetsMarks(missJoins(10)), false, "8 of 18 found is under half");
  assert.equal(meetsMarks(scoreReplay(cases, {})), false, "a model that never joins finds nothing");
  assert.deepEqual(MARKS, { maxWrongJoins: 0, minFoundShare: 0.5 });
});

test("strict scoring leaves the borderline cases out, and a description names the wrong joins", () => {
  const all = scoreReplay(cases, perfect());
  const strict = scoreReplay(cases, perfect(), { strict: true });
  assert.equal(strict.cases, 24 - cases.filter((c) => c.borderline).length);
  assert.ok(strict.cases < all.cases);
  const a = perfect();
  const newCase = cases.find((c) => c.label.answer === "new");
  a[newCase.id] = wrongTopicOf(newCase);
  assert.match(describeScore(scoreReplay(cases, a)), new RegExp(`1 wrong joins \\(max 0: ${newCase.id}\\)`));
});

// ---------- the recorded answers (spec §7.3: record once, replay with no network) ----------
// This is the release gate: a missing recording, a prompt change, a case change, a failed call or a missing answer fails it, and so does a replay outside
// the marks. Record with `node scripts/topics/join-replay-record.mjs --model <the Summary model>` on the box.

const recorded = existsSync(recordedPath) ? read("joinRecorded.json") : null;

test("the recorded answers replay within the marks of spec §7.3, in every recorded pass", () => {
  assert.ok(recorded, "src/server/fixtures/joinRecorded.json is missing: run `node scripts/topics/join-replay-record.mjs --model <the Summary model>` on the box");
  assert.equal(recorded.promptVersion, JOIN_PROMPT_VERSION, "the prompt moved: re-record");
  assert.match(recorded.model, /^[^/]+\/.+/, "the recording names the model it was made with");
  assert.ok(recorded.passes.length >= 2, "one pass can be luck: record at least two");
  for (const c of cases) assert.equal(recorded.promptHashes[c.id], promptHash(promptOf(c)), `${c.id}: the prompt or the case changed since it was recorded: re-record`);
  recorded.passes.forEach((pass, i) => {
    assert.deepEqual(pass.failed, [], `pass ${i + 1} has failed calls`);
    for (const c of cases) assert.equal(typeof pass.answers[c.id], "string", `pass ${i + 1} has no answer for ${c.id}`);
    const score = scoreReplay(cases, pass.answers);
    assert.ok(meetsMarks(score), `pass ${i + 1}: ${describeScore(score)}`);
  });
});
