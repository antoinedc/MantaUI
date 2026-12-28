// Questions answered by voice (spec §3, §4.5, §6, §10 promises 4, 6 and 7), through the desk. Made-up names and questions only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { command, fakeCall } from "./testKit.mjs";

const Q = { text: "Which layout for the header?", options: ["Centered (Recommended)", "Left aligned", "Split"] };
const question = ({ id = "q1", project = "harbor", askedAt = 10, text = Q.text, options = Q.options, multiple = false, state = "open" } = {}) =>
  ({ id, project, askedAt, state, questions: [{ question: text, options: options.map((label) => ({ label })), multiple }] });

const SHOW = "Show me Harbor's question.";
const choose = (option) => command("answer_question", { option });
const CHOICES = {
  [SHOW]: command("show_question", { project: "Harbor" }),
  "The second one.": choose("2"),
  "The first one.": choose("1"),
  "La deuxième.": choose("2"),
  "La première option.": choose("1"),
  "Go with your recommendation.": choose("recommended"),
  "Prends celle que tu recommandes.": choose("recommended"),
  "Vas-y avec ta recommandation.": choose("recommended"),
  "The third one.": choose("2"),
  "The one about the logo.": choose("2"),
  "No, the second one.": choose("2"),
  "Bye": command("end_call"),
  "Pizza tonight.": { kind: "not_for_manta" },
  "Hmm.": { kind: "unclear", question: "What should I do?" },
  "What's new?": command("whats_new"),
};

const lookupWith = (scrub) => Object.assign(async () => ({}), { scrub, ahead() {} });

/** A call where Harbor's question has just been shown. `world` is what the box holds; `sent` the answers that reached an engine. */
async function call({ questions = [question()], needs = {}, show = true, result, classify, choices = {}, ...over } = {}) {
  const world = { questions, needs, sent: [] };
  const c = fakeCall({
    choices: { ...CHOICES, ...choices },
    rpcs: {
      "agents:needs-you": () => ({ questions: world.questions.filter((q) => q.state === "open"), ...world.needs }),
      "agents:question-get": ({ id }) => ({ question: world.questions.find((q) => q.id === id), closed: null }),
      "artifacts:ready": { counts: { byProject: {}, total: 0 } },
    },
    answers: {
      question: async (input) => {
        world.sent.push(input);
        return result?.(input) ?? { id: input.id };
      },
      itemWait: async (input) => {
        world.sent.push(input);
        return result?.(input) ?? { ok: true };
      },
    },
    classify,
    lookup: lookupWith(async (texts) => texts),
    ...over,
  });
  await c.hello();
  if (show) await c.say(SHOW);
  const of = (t) => c.sent.filter((m) => m.t === t);
  return { ...c, world, pending: () => of("pending"), done: () => of("pending_done") };
}

const answersOf = (c) => c.world.sent.map((s) => s.answers?.[0][0] ?? s.choice);

test("show_question shows the newest question of the named project in the window and says it", async () => {
  const c = await call({ questions: [question({ id: "q0", askedAt: 1, text: "Older?" }), question(), question({ id: "q2", project: "lantern", askedAt: 99 })] });
  assert.deepEqual(c.dos(), [{ name: "show_question", args: { id: "question:q1", project: "harbor" } }]);
  assert.deepEqual(c.spoken(), [Q.text]);
});

test("with no project named, the current one's question, else the box's newest; a named project with none says so", async () => {
  const choices = { "Show me the question.": command("show_question"), "And Bluebird's?": command("show_question", { project: "Bluebird" }) };
  const c = await call({ show: false, choices, questions: [question(), question({ id: "q2", project: "lantern", askedAt: 99 })] });
  await c.say("Show me the question.");
  assert.equal(c.dos()[0].args.id, "question:q2");
  const other = await call({ show: false, choices, questions: [question()] });
  other.window({ t: "screen", screen: { view: "project", project: "lantern", page: null } });
  await other.say("Show me the question.");
  assert.equal(other.dos()[0].args.id, "question:q1");
  await other.say("And Bluebird's?");
  assert.deepEqual(other.spoken().at(-1), "Bluebird has no question waiting.");
  assert.equal(other.dos().length, 1);
});

test("a question over 160 characters is said to be on screen", async () => {
  const c = await call({ questions: [question({ text: `${"Which way ".repeat(16)}?` })] });
  assert.deepEqual(c.spoken(), ["Harbor's question is on screen."]);
});

test("a permission and a chat's own question are shown, need a tap, and are never answered", async () => {
  for (const needs of [
    { chatPermissions: [{ id: "p1", project: "harbor", askedAt: 50 }] },
    { chatQuestions: [{ id: "c1", sessionId: "ses_9", question: "Send it?", askedAt: 50 }] },
  ]) {
    const c = await call({ questions: [], needs, show: false, choices: { "Show me the question.": command("show_question") } });
    await c.say("Show me the question.");
    assert.deepEqual(c.spoken(), ["This one needs a tap."]);
    assert.equal(c.dos()[0].name, "show_question");
    await c.say("The first one.");
    await c.clock.advance(10_000);
    assert.equal(c.pending().length, 0);
    assert.deepEqual(c.world.sent, []);
  }
});

test("a card with several answers to give needs a tap: no card of 4 s", async () => {
  const c = await call({ questions: [question({ multiple: true })] });
  await c.say("The first one.");
  assert.equal(c.spoken().at(-1), "This one needs a tap.");
  assert.equal(c.pending().length, 0);
});

test("the answer is shown for 4 s, then sent once with the box's own word, and said", async () => {
  const c = await call();
  await c.say("The second one.");
  assert.deepEqual(c.pending(), [{ t: "pending", id: "p1", title: "Harbor", text: "Left aligned", ms: 4000 }]);
  await c.clock.advance(3999);
  assert.deepEqual(c.world.sent, []);
  await c.clock.advance(1);
  assert.deepEqual(c.world.sent, [{ id: "q1", answers: [["Left aligned"]], via: "voice-call" }]);
  assert.equal(c.done().at(-1).outcome, "sent");
  assert.equal(c.spoken().at(-1), "Answered.");
  await c.clock.advance(20_000);
  assert.equal(c.world.sent.length, 1);
});

test("Don't send at 3.9 s sends nothing", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.window({ t: "dont_send", id: "p1" });
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.deepEqual(c.done(), [{ t: "pending_done", id: "p1", outcome: "not_sent" }]);
});

for (const words of ["No.", "Non.", "Stop.", "Don't send.", "N'envoie pas."]) {
  test(`"${words}" during the hold sends nothing and says the question is still open`, async () => {
    const c = await call();
    await c.say("The second one.");
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, []);
    assert.equal(c.done().at(-1).outcome, "not_sent");
    assert.equal(c.spoken().at(-1), "Not sent. The question is still open.");
  });
}

test("the call ending during the hold sends nothing: bye, the window closed, the box stopping", async () => {
  // [how it ends, whether the window is still there to be told]
  for (const [end, told] of [[(c) => c.say("Bye"), true], [(c) => c.call.gone(), false], [(c) => c.call.end("box_stopping"), true], [(c) => c.window({ t: "end" }), true]]) {
    const c = await call({ autoSay: true });
    await c.say("The second one.");
    await end(c);
    await c.clock.advance(20_000);
    assert.deepEqual(c.world.sent, []);
    assert.equal(c.done().at(-1)?.outcome, told ? "not_sent" : undefined);
  }
});

test("another answer during the hold replaces the first: one send, the second answer", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3000);
  await c.say("The first one.");
  await c.clock.advance(3999);
  assert.deepEqual(c.world.sent, []);
  await c.clock.advance(1);
  assert.deepEqual(answersOf(c), ["Centered (Recommended)"]);
});

test("an answer that is asked back stops the held one", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.say("The one about the logo.");
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "not_sent");
});

test("he starts speaking at 3.9 s: nothing goes until his words are understood", async () => {
  let understood;
  const c = await call({ choices: { "Pizza tonight.": () => new Promise((r) => (understood = r)) } });
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.on().speechStart();
  await c.clock.advance(2000);
  assert.deepEqual(c.world.sent, []);
  c.on().words({ turn: 90, text: "Pizza tonight." });
  c.on().turnEnd({ turn: 90 });
  await c.clock.advance(2000);
  assert.deepEqual(c.world.sent, []);
  understood({ kind: "not_for_manta" });
  await c.clock.advance(1);
  assert.deepEqual(answersOf(c), ["Left aligned"]);
});

test("noise at 3.9 s delays the send only until it ends; words not understood stop it", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.on().speechStart();
  await c.clock.advance(500);
  assert.deepEqual(c.world.sent, []);
  c.on().turnEnd({ turn: 91 });
  await c.clock.advance(1);
  assert.equal(c.world.sent.length, 1);
  const unclear = await call();
  await unclear.say("The second one.");
  await unclear.say("Hmm.");
  await unclear.clock.advance(10_000);
  assert.deepEqual(unclear.world.sent, []);
});

test("answered elsewhere during the hold: it says so and sends nothing", async () => {
  const c = await call();
  await c.say("The second one.");
  c.world.questions[0].state = "answered";
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.spoken().at(-1), "That one is already answered.");
  assert.equal(c.done().at(-1).outcome, "failed");
});

test("the same answer never goes twice", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.say("The second one.");
  await c.clock.advance(10_000);
  await c.say("The second one.");
  await c.clock.advance(10_000);
  assert.equal(c.world.sent.length, 1);
  assert.equal(c.spoken().at(-1), "That one is already answered.");
});

test("promise 7: an answer the engine locks is not sent; it says it needs a tap and shows its card", async () => {
  const c = await call({ result: () => ({ ok: false, code: "CONFIRM_REQUIRED" }) });
  await c.say("The first one.");
  await c.clock.advance(4000);
  assert.equal(c.done().at(-1).outcome, "needs_tap");
  assert.equal(c.spoken().at(-1), "This one needs a tap.");
  assert.equal(c.dos().filter((d) => d.name === "show_question").length, 2);
});

test("the classification runs in the background, and unfinished it means a tap with nothing sent", async () => {
  const asked = [];
  const c = await call({ classify: (id) => (asked.push(id), new Promise(() => {})) });
  assert.deepEqual(asked, ["q1"]);
  await c.say("The second one.");
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "needs_tap");
});

test("a tracker's question is answered with the option's value; one the box says moved on is already answered", async () => {
  const wait = { waitId: "itm_1", holdSeq: 3, project: "harbor", since: 5, question: "Keep it or drop it?", options: ["Keep", "Drop"], optionValues: ["keep", "drop"], recommended: "Keep" };
  const c = await call({ questions: [], needs: { itemWaits: [wait] } });
  await c.say("Go with your recommendation.");
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, [{ waitId: "itm_1", holdSeq: 3, choice: "keep", via: "voice-call" }]);
  const stale = await call({ questions: [], needs: { itemWaits: [wait] }, result: () => ({ ok: false, code: "STALE", error: "Already settled" }) });
  await stale.say("The second one.");
  await stale.clock.advance(4000);
  assert.equal(stale.spoken().at(-1), "That one is already answered.");
});

test("promise 4: the recommendation goes when there is one, in English and French, and is asked for when there is none", async () => {
  for (const words of ["Go with your recommendation.", "Prends celle que tu recommandes.", "Vas-y avec ta recommandation."]) {
    const c = await call({ language: words.startsWith("Go") ? "en" : "fr" });
    await c.say(words);
    await c.clock.advance(4000);
    assert.deepEqual(answersOf(c), ["Centered (Recommended)"], words);
    const none = await call({ questions: [question({ options: ["Centered", "Left aligned", "Split"] })], language: words.startsWith("Go") ? "en" : "fr" });
    await none.say(words);
    await none.clock.advance(10_000);
    assert.deepEqual(none.world.sent, [], words);
    assert.equal(
      none.spoken().at(-1),
      words.startsWith("Go") ? "That question has no recommended option. Which one: Centered, Left aligned or Split?" : "Cette question n'a pas d'option recommandée. Laquelle : Centered, Left aligned ou Split ?",
    );
  }
});

test("French places are heard: la deuxième, la première option", async () => {
  for (const [words, sent] of [["La deuxième.", "Left aligned"], ["La première option.", "Centered (Recommended)"]]) {
    const c = await call({ language: "fr" });
    await c.say(words);
    await c.clock.advance(4000);
    assert.deepEqual(answersOf(c), [sent], words);
  }
});

test("a number that isn't the model's, a description and a no with an answer are asked back", async () => {
  for (const words of ["The third one.", "The one about the logo.", "No, the second one."]) {
    const c = await call();
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, [], words);
    assert.equal(c.pending().length, 0, words);
    assert.equal(c.spoken().at(-1), "Which one?", words);
  }
});

test("a description the model takes for the recommendation is asked back", async () => {
  const c = await call({ choices: { "The one about the logo.": choose("recommended") } });
  await c.say("The one about the logo.");
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.spoken().at(-1), "Which one?");
});

test("an answer before any question was shown shows it first and asks which one", async () => {
  const c = await call({ show: false });
  await c.say("The second one.");
  assert.equal(c.dos()[0].name, "show_question");
  assert.equal(c.spoken().at(-1), `${Q.text} Which one?`);
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
});

test("news waits while an answer is held", async () => {
  const c = await call();
  await c.say("The second one.");
  const heard = c.call.offer({ title: "Notification", body: "The copy finished." }, { signal: new AbortController().signal, project: async () => null, madeUpTitle: true });
  await c.clock.advance(3999);
  assert.equal(c.spoken().includes("The copy finished."), false);
  await c.clock.advance(1);
  assert.equal(await heard, true);
  assert.deepEqual(c.spoken().slice(-2), ["Answered.", "The copy finished."]);
});

test("a private detail in a question reaches neither the voice nor the chooser; the card shows the real text", async () => {
  const scrub = async (texts) => texts.map((t) => t.replaceAll("zoe@example.test", "[e-mail]"));
  const lookup = lookupWith(scrub);
  const c = await call({ lookup, questions: [question({ text: "Write to zoe@example.test?", options: ["Ask zoe@example.test", "Wait"] })] });
  await c.say("The first one.");
  assert.equal(c.spoken()[0], "Write to [e-mail]?");
  assert.equal(JSON.stringify([c.spoken(), c.calls.choose.at(-1).shown, c.calls.choose.at(-1).history]).includes("zoe@"), false);
  assert.equal(c.pending()[0].text, "Ask zoe@example.test");
});

test("a window that doesn't show the card: nothing is kept to answer", async () => {
  const c = await call({ autoDid: false });
  await c.clock.advance(5000);
  assert.equal(c.spoken().at(-1), "I couldn't open it.");
});
