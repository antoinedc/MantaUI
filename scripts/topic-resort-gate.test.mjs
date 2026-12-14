import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore } from "../src/server/topics/store.mjs";
import { BANDS, FILLER, OTHER_BAND, bandOf, contentHashes, expectedHome, multiProjectFacts, nameOf, waitClass, wholeRule } from "./topic-resort-gate.mjs";

test("the pass marks are the brief's: Leasebot 1–2, Envie 10–17, ronda 3–6, mantaui 3–8, cantina 0–1, every other project 0–1; a project is named without its hash", () => {
  assert.deepEqual(BANDS, { leasebot: [1, 2], envie: [10, 17], ronda: [3, 6], mantaui: [3, 8], cantina: [0, 1] });
  assert.equal(nameOf("envie-e62e8dd2a3"), "envie");
  assert.equal(nameOf("plugin-builder-d874132f06"), "plugin-builder");
  assert.deepEqual(bandOf("leasebot-1386489c9a"), [1, 2]);
  assert.deepEqual(bandOf("airtranscript-c0c60a5fe9"), OTHER_BAND);
});

test("content hashes cover every table but the run bookkeeping, and change when a row does", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const store = createTopicStore({ path: join(dir, "s.sqlite") });
  try {
    store.ensure();
    store.write(({ run }) => run("INSERT INTO topic (id, project_slug, thread_key, title, created_by) VALUES ('t','p','k','A','migration')"));
    const a = contentHashes(store);
    assert.ok(a.topic && a.topic_message && a.topic_replaced, "a table the file does not have yet reads as empty");
    assert.equal(a.topic_migration, undefined, "run bookkeeping is not content");
    store.write(({ run }) => run("UPDATE topic SET title = 'B' WHERE id = 't'"));
    const b = contentHashes(store);
    assert.notDeepEqual(a.topic, b.topic);
    assert.deepEqual(a.topic_message, b.topic_message);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a waiting reason is classed: an answer the model gave that was refused, a service error, a cap or the setting, no writer", () => {
  assert.equal(waitClass('model failed: invalid answer (/topics/8 must NOT have additional properties (the key "x"))'), "invalid answer");
  assert.equal(waitClass("model failed: answer over the output limit"), "invalid answer");
  assert.equal(waitClass("model failed: seat service 503"), "service error");
  assert.equal(waitClass("cost cap: calls per run"), "cap or budget");
  assert.equal(waitClass("background budget: off"), "cap or budget");
  assert.equal(waitClass("no writer"), "no writer");
});

test("a conversation the brief counted as one whole topic is one while it has at most 10 founder messages; above that the AI sorts it (every such mark, not only two)", () => {
  const whole = { title: "Ronda pricing", people: 9, state: "planned", topics: 1, kinds: ["whole"], modelUsed: false };
  assert.equal(wholeRule(whole, "x").ok, true);
  assert.equal(wholeRule({ ...whole, topics: 3, kinds: ["model"] }, "x").ok, false, "9 messages sorted into 3 topics is not one whole topic");
  const grown = { ...whole, people: 18, topics: 3, kinds: ["model"], modelUsed: true };
  const m = wholeRule(grown, "x");
  assert.deepEqual([m.over, m.ok], [true, true]);
  assert.match(m.text, /more than 10 founder messages/);
  assert.equal(wholeRule({ ...grown, modelUsed: false }, "x").ok, false, "over 10 and not AI-sorted fails");
  assert.equal(wholeRule({ ...grown, state: "waiting" }, "x").ok, false, "over 10 and still waiting fails");
  assert.equal(wholeRule(undefined, "x").ok, false);
});

test("the home of a replaced topic's link and id is exact: the new topic holding its first message, else the kept one holding it, else the latest-started topic before it", () => {
  const newTopics = [{ id: "n1", startedAt: 100 }, { id: "n2", startedAt: 300 }];
  const keptTopics = [{ id: "k1", startedAt: 200 }];
  const old = { startedAt: 250 };
  assert.deepEqual(expectedHome({ holder: "n2", newTopics, keptTopics, old }), { id: "n2", how: "the new topic holding its first message" });
  assert.deepEqual(expectedHome({ holder: "k1", newTopics, keptTopics, old }), { id: "k1", how: "the kept topic holding its first message" });
  assert.deepEqual(expectedHome({ holder: null, newTopics, keptTopics, old }), { id: "k1", how: "the latest-started topic before it" }, "plain chat: the latest-started topic at or before 250 is the kept one at 200, not the new one at 100");
  assert.equal(expectedHome({ holder: null, newTopics, keptTopics, old: { startedAt: 50 } }).id, "n1", "before every topic: the first one");
  assert.equal(expectedHome({ holder: "elsewhere", newTopics, keptTopics, old }).id, "k1", "a holder that is neither new nor kept is not a home");
  assert.equal(expectedHome({ holder: null, newTopics: [], keptTopics: [], old }), null);
});

test("the filler titles of the founder's main chat are recognised by their opening words, however punctuated", () => {
  for (const t of ["I agree with your recommendations.", "I think it's a mix…", "I think it’s a mix of both", "And for your question about the plan", "In the project's eternal main branch"]) assert.ok(FILLER.some((re) => re.test(t)), t);
  for (const t of ["Reel moments v3: build plan", "Pricing and the envie flow"]) assert.ok(!FILLER.some((re) => re.test(t)), t);
});

test("the multi-project mark: a topic holds a request source message of its own project, and the plain-chat count is what the model answered minus the topics made", () => {
  const requests = [{ id: "rq1", sourceMessageId: "x1", project: "envie" }, { id: "rq2", sourceMessageId: "x2", project: "ronda" }];
  const mem = (messageId, at) => ({ messageId, sessionId: "s", at });
  const plan = {
    topics: [
      { id: "t1", title: "own", project: "envie", kind: "model", members: [mem("x1", 1), mem("x3", 3)] },
      { id: "t2", title: "follow-ups only", project: "ronda", kind: "model", members: [mem("x3", 3), mem("x4", 4)] },
      { id: "t3", title: "wrong project", project: "ronda", kind: "model", members: [mem("x1", 1)] },
    ],
    modelResult: { topics: [{}, {}, {}, {}] },
    plainChat: ["x5", "x6"],
  };
  const f = multiProjectFacts(plan, requests);
  assert.deepEqual(f.withoutOwn.map((t) => t.id), ["t2", "t3"]);
  assert.deepEqual(f.topics[0].ownSources, [{ messageId: "x1", at: 1, request: "rq1" }]);
  assert.deepEqual([f.answered, f.made, f.plainTopics, f.plainMessages], [4, 3, 1, 2]);
});
