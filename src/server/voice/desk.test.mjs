// The desk: the promises of spec §10 that are its own (1, 2, 3, 6), and how turns and calls behave (§4, §9).
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "./commands.mjs";
import { createDesk } from "./desk.mjs";
import { command, fakeCall, HOME, PROJECTS, timedVoice } from "./testKit.mjs";

const AGENT_ERROR = Object.assign(new Error("That project's folder couldn't be found"), { name: "AgentError" });
const chat = { "agents:open-project-chat": { sessionId: "ses_1" }, "opencode:prompt": {} };

test("hello opens the service with the project names and says ready; none within 5 s ends the call", async () => {
  const c = fakeCall();
  await c.hello();
  assert.deepEqual(c.calls.names, ["Harbor", "Lantern", "Bluebird", "Cedar Notes"]);
  assert.deepEqual(c.sent.slice(0, 2), [{ t: "ready", callId: "c1" }, { t: "state", state: "listening" }]);
  const late = fakeCall();
  await late.clock.advance(5000);
  assert.equal(late.ends()[0].code, "bad_hello");
});

test("a quick result is one line, after the words are understood", async () => {
  const c = fakeCall({ choices: { "Open Harbor.": command("open_project", { project: "Harbor" }) } });
  await c.hello();
  await c.say("Open Harbor.");
  assert.deepEqual(c.dos(), [{ name: "open_project", args: { project: "harbor" } }]);
  assert.deepEqual(c.spoken(), ["On it. Harbor is open."]);
  assert.deepEqual(c.said(), ["On it. Harbor is open."]);
  assert.deepEqual(c.sent.filter((m) => m.t === "heard").at(-1), { t: "heard", id: "h1", text: "Open Harbor.", final: true });
  assert.ok(c.audioOut.length > 0);
});

test("a slow result: the acknowledgement at once, the result when it is there, never a bare one", async () => {
  let done;
  const c = fakeCall({ choices: { "What's new?": command("whats_new") }, rpcs: { "agents:needs-you": () => new Promise((r) => (done = r)), "artifacts:ready": { counts: { byProject: {}, total: 0 } } } });
  await c.hello();
  await c.say("What's new?");
  await c.clock.advance(399);
  assert.deepEqual(c.spoken(), []);
  await c.clock.advance(1);
  assert.deepEqual(c.spoken(), ["Let me check."]);
  done({ questions: [{ state: "open", project: "harbor" }, { state: "open", project: "lantern" }, { state: "open", project: "lantern" }] });
  await c.clock.advance(1);
  assert.deepEqual(c.spoken(), ["Let me check.", "Harbor needs an answer, and two more are waiting."]);
  assert.deepEqual(c.dos(), [{ name: "open_home", args: {} }]);
});

test("acknowledgements take turns", async () => {
  const c = fakeCall({ choices: { Back: command("go_back") } });
  await c.hello();
  for (let i = 0; i < 4; i++) await c.say("Back");
  assert.deepEqual(c.spoken(), ["On it. Back.", "Sure. Back.", "Will do. Back.", "On it. Back."]);
});

test("a command that fails says so, with a reason for the person on the bar only, after the acknowledgement it already gave", async () => {
  const c = fakeCall({ choices: { "Tell Harbor hi": command("tell_project", { project: "Harbor", message: "hi" }) }, rpcs: { "agents:open-project-chat": () => { throw AGENT_ERROR; } } });
  await c.hello();
  await c.say("Tell Harbor hi");
  assert.deepEqual(c.spoken(), ["That didn't work."]);
  assert.deepEqual(c.said(), ["That didn't work. That project's folder couldn't be found"]);
  const secret = fakeCall({ choices: { "Tell Harbor hi": command("tell_project", { project: "Harbor", message: "hi" }) }, rpcs: { "agents:open-project-chat": () => { throw new Error("/home/x/secret failed"); } } });
  await secret.hello();
  await secret.say("Tell Harbor hi");
  assert.deepEqual(secret.said(), ["That didn't work."]);
});

test("tell_project sends once to the project's chat, spoken, with an id of the call and the turn", async () => {
  const c = fakeCall({ choices: { "Tell Lantern to add a dark mode": command("tell_project", { project: "Lantern", message: "Add a dark mode" }) }, rpcs: chat });
  await c.hello();
  await c.say("Tell Lantern to add a dark mode");
  assert.deepEqual(c.calls.rpc, [
    ["agents:open-project-chat", { project: "lantern" }],
    ["opencode:prompt", { sessionId: "ses_1", text: "Add a dark mode", delivery: "steer", spoken: { noteId: "voice-c1-1", recordedAt: c.clock.now() } }],
  ]);
  assert.deepEqual(c.spoken(), ["On it. Sent to Lantern."]);
});

test("promise 1: what nothing here does is said, and nothing runs", async () => {
  // with no fallback command registered
  const c = fakeCall({ commands: COMMANDS.filter((x) => !x.fallback), choices: { "Clear all the notes": { kind: "no_such_command", wanted: "clear notes" }, "Rename Harbor": { kind: "no_such_command", wanted: null } } });
  await c.hello();
  await c.say("Clear all the notes");
  await c.say("Rename Harbor");
  assert.deepEqual(c.spoken(), ["I can't clear notes yet.", "I can't do that yet."]);
  assert.deepEqual(c.calls.rpc, []);
  assert.deepEqual(c.dos(), []);
});

test("promise 2: every turn with words ends in a result, one question or silence", async () => {
  const c = fakeCall({ choices: { "pizza tonight": { kind: "not_for_manta" }, "I don't clear all the notes": { kind: "unclear", question: "What should I do?" } } });
  await c.hello();
  await c.say("pizza tonight");
  assert.deepEqual(c.spoken(), []);
  await c.say("I don't clear all the notes");
  assert.deepEqual(c.spoken(), ["What should I do?"]);
});

test("promise 3: a question before anything is sent, and the next words are read with the first", async () => {
  const c = fakeCall({
    choices: {
      "Tell Harbor to use the red button, don't": command("tell_project", { project: "Harbor", message: "use the red button" }),
      "Yes": command("tell_project", { project: "Harbor", message: "use the red button" }),
    },
    rpcs: chat,
  });
  await c.hello();
  await c.say("Tell Harbor to use the red button, don't");
  assert.deepEqual(c.spoken(), ["Should I send that or not?"]);
  assert.deepEqual(c.calls.rpc, []);
  await c.say("Yes");
  assert.equal(c.calls.choose[1].question, "Should I send that or not?");
  assert.equal(c.calls.choose[1].history[0].words, "Tell Harbor to use the red button, don't");
  assert.equal(c.calls.rpc.filter(([ch]) => ch === "opencode:prompt").length, 1);
});

test("an unreachable chooser says so once, runs nothing and isn't retried", async () => {
  const c = fakeCall({ choices: { "Open Harbor": () => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })) } });
  await c.hello();
  await c.say("Open Harbor");
  assert.deepEqual(c.spoken(), ["That didn't go through. Say it again."]);
  assert.equal(c.calls.choose.length, 1);
  assert.deepEqual(c.dos(), []);
});

test("words added while choosing drop the choice: they are chosen together, and only that runs", async () => {
  let first;
  const c = fakeCall({
    choices: {
      "Open Harbor": () => new Promise((r) => (first = r)),
      "Open Harbor no, Bluebird": command("open_project", { project: "Bluebird" }),
    },
  });
  await c.hello();
  await c.say("Open Harbor");
  await c.say("no, Bluebird");
  first(command("open_project", { project: "Harbor" }));
  await c.clock.advance(1);
  assert.deepEqual(c.dos(), [{ name: "open_project", args: { project: "bluebird" } }]);
});

test("a choice that arrives while he is still talking waits for his turn to end", async () => {
  let first;
  const c = fakeCall({ choices: { "Open Harbor": () => new Promise((r) => (first = r)) } });
  await c.hello();
  await c.say("Open Harbor");
  c.on().speechStart();
  first(command("open_project", { project: "Harbor" }));
  await c.clock.advance(1);
  assert.deepEqual(c.dos(), []);
  c.on().turnEnd({ turn: 2 }); // noise: no words
  await c.clock.advance(1);
  assert.deepEqual(c.dos(), [{ name: "open_project", args: { project: "harbor" } }]);
  assert.equal(c.calls.choose.length, 1);
});

test("promise 6: the same turn handed over twice, a repeated text and a repeated did run one command", async () => {
  const c = fakeCall({ choices: { Back: command("go_back") }, autoDid: false });
  await c.hello();
  await c.say("Back");
  c.on().turnEnd({ turn: 1 });
  c.on().words({ turn: 1, text: "Back" });
  c.on().turnEnd({ turn: 1 });
  await c.clock.advance(1);
  assert.equal(c.dos().length, 1);
  const id = c.sent.find((m) => m.t === "do").id;
  c.window({ t: "did", id, ok: true });
  c.window({ t: "did", id, ok: true });
  await c.clock.advance(1);
  assert.deepEqual(c.spoken(), ["On it. Back."]);
  c.window({ t: "text", id: "t1", text: "Back" });
  await c.clock.advance(1);
  c.window({ t: "text", id: "t1", text: "Back" });
  await c.clock.advance(1);
  assert.equal(c.dos().length, 2);
});

test("a window that says nothing for 5 s: it couldn't; a did that comes later is ignored", async () => {
  const c = fakeCall({ choices: { "Open Harbor": command("open_project", { project: "Harbor" }) }, autoDid: false });
  await c.hello();
  await c.say("Open Harbor");
  await c.clock.advance(5000);
  assert.deepEqual(c.spoken(), ["On it.", "I couldn't open it."]);
  c.window({ t: "did", id: c.sent.find((m) => m.t === "do").id, ok: true });
  await c.clock.advance(100);
  assert.equal(c.spoken().length, 2);
});

test("the window's refusals: nothing to go back to, and its own reason on the bar", async () => {
  const c = fakeCall({ choices: { Back: command("go_back"), "Open Harbor": command("open_project", { project: "Harbor" }) }, autoDid: false });
  await c.hello();
  await c.say("Back");
  c.window({ t: "did", id: "d1", ok: false, code: "nothing_there", message: "x" });
  await c.clock.advance(1);
  await c.say("Open Harbor");
  c.window({ t: "did", id: "d2", ok: false, code: "failed", message: "The page didn't load." });
  await c.clock.advance(1);
  assert.deepEqual(c.spoken(), ["There's nothing to go back to.", "That didn't work."]);
  assert.equal(c.said()[1], "That didn't work. The page didn't load.");
});

test("speaking over Manta stops it at once: hush, flush, and what was waiting stays on the bar unsaid", async () => {
  const c = fakeCall({ choices: { "Open Harbor": command("open_project", { project: "Harbor" }) }, autoSay: false });
  await c.hello();
  await c.say("Open Harbor");
  const id = "s1";
  c.on().audio(Buffer.alloc(4));
  c.on().speechStart();
  assert.ok(c.calls.service.includes("hush"));
  assert.deepEqual(c.sent.at(-1).t === "state" ? c.sent.at(-2) : c.sent.at(-1), { t: "flush", n: 1 });
  c.on().sayDone({ id, spoken: "", cut: true });
  await c.clock.advance(1);
});

test("stop_talking: silence, no second sentence, and the work goes on", async () => {
  let done;
  const c = fakeCall({
    choices: { "Tell Harbor hi": command("tell_project", { project: "Harbor", message: "hi" }), Stop: command("stop_talking") },
    rpcs: { "agents:open-project-chat": () => new Promise((r) => (done = r)), "opencode:prompt": {} },
    autoSay: false,
  });
  await c.hello();
  await c.say("Tell Harbor hi");
  await c.clock.advance(400);
  c.on().audio(Buffer.alloc(4));
  await c.say("Stop");
  assert.deepEqual(c.spoken(), ["On it."]);
  c.on().sayDone({ id: "s1", spoken: "", cut: true });
  done({ sessionId: "ses_1" });
  await c.clock.advance(1);
  assert.equal(c.calls.rpc.filter(([ch]) => ch === "opencode:prompt").length, 1);
  assert.deepEqual(c.spoken(), ["On it."]); // no second sentence
  assert.deepEqual(c.said(), ["On it.", "Sent to Harbor."]); // the result is on the bar
});

test("end_call says bye, then ends once it has been played", async () => {
  const c = fakeCall({ choices: { Bye: command("end_call") }, autoSay: false });
  await c.hello();
  await c.say("Bye");
  assert.deepEqual(c.spoken(), ["Bye."]);
  c.on().audio(Buffer.alloc(4));
  c.on().sayDone({ id: "s1", spoken: "Bye.", cut: false });
  assert.deepEqual(c.ends(), []);
  c.window({ t: "played" });
  assert.deepEqual(c.ends(), [{ t: "ended", code: "bye", message: "Bye." }]);
  assert.ok(c.calls.service.includes("closed"));
});

test("a minute of silence ends the call; noise and talk not for Manta don't reset it", async () => {
  const c = fakeCall({ choices: { pizza: { kind: "not_for_manta" } } });
  await c.hello();
  await c.clock.advance(40_000);
  await c.say("pizza");
  c.on().speechStart();
  c.on().turnEnd({ turn: 99 });
  await c.clock.advance(19_000);
  assert.deepEqual(c.ends(), []);
  await c.clock.advance(1500);
  assert.deepEqual(c.ends(), [{ t: "ended", code: "silence", message: "Call ended after a minute of silence." }]);
});

test("words for Manta restart the minute, also when muted", async () => {
  const c = fakeCall({ choices: { Back: command("go_back") } });
  await c.hello();
  await c.clock.advance(50_000);
  await c.say("Back");
  await c.clock.advance(59_000);
  assert.deepEqual(c.ends(), []);
  c.window({ t: "mute", on: true });
  await c.clock.advance(2000);
  assert.equal(c.ends()[0].code, "silence");
});

test("muted: silence goes to the service every 40 ms, and the window's audio is left out", async () => {
  const c = fakeCall();
  await c.hello();
  c.call.audio(Buffer.from([1, 1]));
  c.window({ t: "mute", on: true });
  await c.clock.advance(120);
  c.call.audio(Buffer.from([2, 2]));
  assert.equal(c.calls.audioIn.length, 4);
  assert.ok(c.calls.audioIn.slice(1).every((b) => b.length === 1920 && b.every((v) => v === 0)));
  c.window({ t: "mute", on: false });
  await c.clock.advance(120);
  assert.equal(c.calls.audioIn.length, 4);
});

test("55 minutes ends the call", async () => {
  const c = fakeCall({ choices: { Back: command("go_back") } });
  await c.hello();
  for (let i = 0; i < 65; i++) {
    await c.say("Back");
    await c.clock.advance(50_000);
  }
  assert.deepEqual(c.ends(), []); // 54 minutes 10
  await c.say("Back");
  await c.clock.advance(50_000);
  assert.equal(c.ends()[0].code, "limit");
});

test("two missed pings end the call within 15 s", async () => {
  const c = fakeCall({ autoPong: false });
  await c.hello();
  await c.clock.advance(5000);
  c.call.pong();
  await c.clock.advance(10_000);
  assert.ok(!c.calls.service.includes("terminated"));
  await c.clock.advance(5000);
  assert.ok(c.calls.service.includes("terminated"));
  assert.ok(c.calls.service.includes("closed"));
});

test("each 5 s ping repeats the current state, so the window can tell a quiet call from a lost one", async () => {
  const c = fakeCall();
  await c.hello();
  const before = c.sent.length;
  await c.clock.advance(15_000);
  const listening = { t: "state", state: "listening" };
  assert.deepEqual(c.sent.slice(before), [listening, listening, listening]);
});

test("the window ends the call, or goes away: the service is closed and a waiting command is not reported as done", async () => {
  const c = fakeCall({ choices: { "Open Harbor": command("open_project", { project: "Harbor" }) }, autoDid: false });
  await c.hello();
  await c.say("Open Harbor");
  c.window({ t: "end" });
  assert.equal(c.ends()[0].code, "user");
  assert.ok(c.calls.service.includes("closed"));
  await c.clock.advance(10_000);
  assert.ok(!c.spoken().some((s) => s.includes("Harbor is open")));
  const gone = fakeCall();
  await gone.hello();
  gone.call.gone();
  assert.deepEqual(gone.ends(), []);
  assert.ok(gone.calls.service.includes("closed"));
});

test("the service refusing or dropping ends the call with the same words", async () => {
  const refused = fakeCall({ openService: async () => { throw Object.assign(new Error("no"), { code: "refused" }); } });
  await refused.hello();
  assert.deepEqual(refused.ends(), [{ t: "ended", code: "service_refused", message: "The voice service stopped. Your work goes on." }]);
  for (const [code, end] of [["lost", "service_lost"], ["limit", "service_refused"], ["refused", "service_refused"]]) {
    const c = fakeCall();
    await c.hello();
    c.on().closed({ code, message: "x" });
    assert.equal(c.ends()[0].code, end);
    assert.equal(c.ends()[0].message, "The voice service stopped. Your work goes on.");
  }
});

test("a second window takes over and the first says so; shutdown ends the one that is live", async () => {
  const desk = createDesk();
  const make = () => {
    const c = fakeCall();
    desk.start(() => c.call);
    return c;
  };
  const first = make();
  await first.hello(HOME);
  const second = make();
  assert.equal(first.ends()[0].code, "taken_over");
  await second.hello(HOME);
  await desk.close();
  assert.deepEqual(second.ends(), [{ t: "ended", code: "box_stopping", message: "Your box is restarting. The call ended." }]);
});

test("the log has the words, the result, what was said, timings and billed seconds, and no audio", async () => {
  const c = fakeCall({ choices: { Back: command("go_back") } });
  await c.hello();
  await c.say("Back");
  const turn = c.calls.log.find((e) => e.event === "turn");
  assert.equal(turn.words, "Back");
  assert.equal(turn.result, "go_back");
  assert.equal(turn.said, "On it. Back.");
  assert.equal(typeof turn.choiceMs, "number");
  assert.equal(typeof turn.resultMs, "number");
  assert.equal(turn.billedSeconds, 12);
});

// Refusals and reversals across turns (spec §4; owner review, finding 1): from his words to what reaches the project's chat.
const SEND_OR_NOT = "Should I send that or not?";
const tell = (message, project = "Harbor") => command("tell_project", { project, message });

async function converse(turns) {
  const c = fakeCall({ choices: Object.fromEntries(turns), rpcs: chat });
  await c.hello();
  for (const [words] of turns) await c.say(words);
  return { ...c, sentText: () => c.calls.rpc.filter(([channel]) => channel === "opencode:prompt").map(([, arg]) => arg.text) };
}

test("a don't from an earlier turn isn't forgotten: it asks what to tell the project, and a repeat doesn't send the reverse", async () => {
  const c = await converse([
    ["Tell them don't deploy tonight", tell("deploy tonight", "them")],
    ["Harbor", tell("deploy tonight")],
    ["Yes", tell("deploy tonight")],
  ]);
  assert.deepEqual(c.sentText(), []);
  assert.deepEqual(c.spoken().slice(0, 2), ["Which project?", "What should I tell Harbor?"]);
});

test("a message that keeps the earlier don't is sent as said", async () => {
  const c = await converse([["Tell them don't deploy", tell("don't deploy", "them")], ["Harbor", tell("don't deploy")]]);
  assert.deepEqual(c.sentText(), ["don't deploy"]);
});

for (const refusal of ["No", "Nope, leave it", "Cancel that.", "No, thank you."]) {
  test(`"${refusal}" closes the question: nothing is sent then or on a later "Okay, good"`, async () => {
    const c = await converse([
      ["Don't tell Harbor to deploy tonight", tell("deploy tonight")],
      [refusal, tell("deploy tonight")],
      ["Okay, good", tell("deploy tonight")],
    ]);
    assert.deepEqual(c.sentText(), []);
    assert.deepEqual(c.spoken().slice(0, 2), [SEND_OR_NOT, "Okay, I'll leave it."]);
    assert.equal(c.calls.choose[2].question, null);
  });
}

test("a refusal with more words and no new command closes the question too, silently when it isn't for Manta", async () => {
  const c = await converse([["Don't tell Harbor to deploy tonight", tell("deploy tonight")], ["Leave it, I changed my mind", tell("deploy tonight")], ["Yes", tell("deploy tonight")]]);
  assert.deepEqual(c.sentText(), []);
  const aside = await converse([["Don't tell Harbor to deploy tonight", tell("deploy tonight")], ["No, we get pizza", { kind: "not_for_manta" }], ["Yes", tell("deploy tonight")]]);
  assert.deepEqual(aside.sentText(), []);
  assert.equal(aside.spoken()[1], "What should I tell Harbor?");
});

test("only a clear yes to the send-or-not question sends", async () => {
  for (const words of ["Okay, good", "Deploy tonight", "Yes but tomorrow"]) {
    const c = await converse([["Don't tell Harbor to deploy tonight", tell("deploy tonight")], [words, tell("deploy tonight")]]);
    assert.deepEqual(c.sentText(), [], words);
  }
  for (const words of ["Yes", "Yes, send it.", "Yes, send them.", "Send the message", "Go ahead"]) {
    const c = await converse([["Don't tell Harbor to deploy tonight", tell("deploy tonight")], [words, tell("deploy tonight")]]);
    assert.deepEqual(c.sentText(), ["deploy tonight"], words);
  }
});

test("a no that opens a new command asks, and yes sends it once", async () => {
  const c = await converse([["No, tell Harbor we ship Friday", tell("we ship Friday")], ["Yes", tell("we ship Friday")]]);
  assert.deepEqual(c.sentText(), ["we ship Friday"]);
  assert.equal(c.spoken()[0], SEND_OR_NOT);
});

test("the send-or-not question asked for a \"nope\" isn't answered by anything but yes", async () => {
  const c = await converse([["Nope, tell Harbor we ship Friday", tell("we ship Friday")], ["Ship Friday", tell("ship Friday")]]);
  assert.equal(c.spoken()[0], SEND_OR_NOT);
  assert.deepEqual(c.sentText(), []);
});

test("after it asks what to tell the project, the refused words are gone: a new message sends", async () => {
  const c = await converse([["Tell them don't deploy", tell("deploy", "them")], ["Harbor", tell("deploy")], ["Tell Harbor we ship Friday", tell("we ship Friday")]]);
  assert.deepEqual(c.sentText(), ["we ship Friday"]);
});

test("a bare \"Cancel\" is a refusal, not a request the app can't do", async () => {
  const c = await converse([["Don't tell Harbor to deploy tonight", tell("deploy tonight")], ["Cancel", { kind: "no_such_command", wanted: "cancel" }]]);
  assert.equal(c.spoken()[1], "Okay, I'll leave it.");
});

// "Should I send that or not?" is answered once, by his very next words, and only a clear yes sends (owner review, round 2).
const ASKED = ["Don't tell Harbor to deploy tonight", tell("deploy tonight")];
const YES = ["Yes", tell("deploy tonight")];
const LEAVE = "Okay, I'll leave it.";

for (const [answer, heard] of [
  ["Never mind", LEAVE], ["Don't", LEAVE], ["Don't send it", LEAVE], ["Not now", LEAVE], ["Forget it", LEAVE], ["No", LEAVE],
  ["Okay", "What should I tell Harbor?"], ["What's new?", "What should I tell Harbor?"],
]) {
  test(`"${answer}" closes the send question for good: a later "Yes" sends nothing`, async () => {
    const same = await converse([ASKED, [answer, tell("deploy tonight")], YES]);
    assert.deepEqual(same.sentText(), []);
    assert.deepEqual(same.spoken().slice(0, 2), [SEND_OR_NOT, heard]);
    const aside = await converse([ASKED, [answer, { kind: "not_for_manta" }], YES]);
    assert.deepEqual(aside.sentText(), []);
    assert.deepEqual(aside.spoken(), [SEND_OR_NOT, "What should I tell Harbor?"]); // silence for the answer itself
  });
}

test("a clear yes straight after the question sends once, and a second yes sends nothing more", async () => {
  const c = await converse([ASKED, YES, YES]);
  assert.deepEqual(c.sentText(), ["deploy tonight"]);
});

test("a yes that wasn't acted on has used the question up", async () => {
  const answers = [{ kind: "not_for_manta" }, tell("deploy tonight")];
  const c = fakeCall({ choices: { [ASKED[0]]: ASKED[1], Yes: () => answers.shift() }, rpcs: chat });
  await c.hello();
  for (const words of [ASKED[0], "Yes", "Yes"]) await c.say(words);
  assert.deepEqual(c.calls.rpc, []);
});

test("an answer the chooser never got has used the question up", async () => {
  const c = await converse([ASKED, ["Never mind", () => Promise.reject(new Error("down"))], YES]);
  assert.deepEqual(c.sentText(), []);
});

test("a new message after the question runs on its own words", async () => {
  const plain = await converse([ASKED, ["Tell Harbor we ship Friday", tell("we ship Friday")], YES]);
  assert.deepEqual(plain.sentText(), ["we ship Friday"]);
  for (const words of ["No, tell Harbor we ship Friday", "Forget it, tell Harbor we ship Friday"]) {
    const c = await converse([ASKED, [words, tell("we ship Friday")]]);
    assert.deepEqual([c.sentText(), c.spoken()[1]], [[], SEND_OR_NOT], words);
    await c.say("Yes"); // the fake chooses "deploy tonight" for this: not said in the new words
    assert.deepEqual(c.sentText(), [], words);
  }
  const yes = fakeCall({ choices: { [ASKED[0]]: ASKED[1], "No, tell Harbor we ship Friday": tell("we ship Friday"), Yes: tell("we ship Friday") }, rpcs: chat });
  await yes.hello();
  for (const words of [ASKED[0], "No, tell Harbor we ship Friday", "Yes", "Yes"]) await yes.say(words);
  assert.deepEqual(yes.calls.rpc.filter(([ch]) => ch === "opencode:prompt").map(([, a]) => a.text), ["we ship Friday"]);
});

test("words that don't name the project need a yes of their own before anything is sent", async () => {
  const c = await converse([ASKED, ["Deploy tonight", tell("deploy tonight")]]);
  assert.deepEqual([c.sentText(), c.spoken()[1]], [[], SEND_OR_NOT]);
});

for (const words of ["Never mind", "Forget it"]) {
  test(`"${words}" declines any other open question too`, async () => {
    const c = await converse([["Tell them to run the tests", tell("run the tests", "them")], [words, tell("run the tests", "them")], ["Harbor", tell("run the tests")]]);
    assert.deepEqual(c.spoken().slice(0, 2), ["Which project?", LEAVE]);
    assert.deepEqual(c.sentText(), []);
  });
}

test("words that only decline run nothing, even when the model picks a command for them", async () => {
  for (const words of ["Never mind", "Nevermind", "Don't", "Do not send it", "Don't send it", "Not now", "Forget it"]) {
    const c = await converse([ASKED, [words, command("go_back")]]);
    assert.deepEqual([c.dos(), c.spoken()[1]], [[], LEAVE], words);
  }
});

// ---------- never silent (spec 2026-12-29-voice-fluid-calls.md, steps 1 and 4) ----------

const STILL = "Still looking.";
const SLOW = "It's slow, I'm still on it.";
const PARTIAL = "I can't read everything yet.";
const LATE = "About Harbor: the export is merged.";

/** A `check` command the test finishes by hand: `runs[n]` holds its `ctx`, `args` and `done(outcome)`. */
function held(name = "ask") {
  const runs = [];
  const entry = { name, input: {}, sends: false, ack: "check", run: (ctx, args) => new Promise((done) => runs.push({ ctx, args, done })) };
  return { entry, runs };
}

const later = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

/** A call with a voice that takes time, and one command `ask` that the test drives. */
async function slowCall({ choices, ...more } = {}) {
  const ask = held();
  const c = fakeCall({ ...more, commands: [ask.entry, ...(more.commands ?? [])], choices: choices ?? { q: command("ask"), Stop: command("stop_talking"), hm: { kind: "not_for_manta" } } });
  const sounds = timedVoice(c);
  await c.hello();
  const logged = (event) => c.calls.log.filter((e) => e.event === event);
  return { ...c, ask, sounds, logged, heardTexts: () => sounds.map((s) => s.text) };
}

const longestGap = (from, sounds) => Math.max(...sounds.map((s, i) => s.from - (i ? sounds[i - 1].to : from)));

test("from the end of words to the first answer no silence passes 5 s, with the list and the choice as slow as they may be", async () => {
  let lists = 0;
  let choose;
  const c = await slowCall({ choices: { q: () => new Promise((r) => (choose = r)) }, projects: () => (lists++ ? new Promise(() => {}) : PROJECTS) });
  const from = c.clock.now();
  await c.say("q");
  await c.clock.advance(5000); // 1 s for the list, 4 s for the choice
  choose(command("ask"));
  await c.clock.advance(20_000);
  c.ask.runs[0].ctx.speak(PARTIAL, { kind: "partial" });
  await c.clock.advance(8000);
  const first = c.sounds.findIndex((s) => s.text === PARTIAL);
  assert.ok(first > 0, JSON.stringify(c.heardTexts()));
  const before = c.sounds.slice(0, first + 1);
  assert.ok(longestGap(from, before) <= 5000, String(longestGap(from, before)));
  assert.equal(before[0].text, STILL);
  assert.ok(before.filter((s) => s.text === STILL || s.text === SLOW).map((s) => s.text).every((t, i) => t === (i % 2 ? SLOW : STILL)));
  assert.equal(c.sounds.length, first + 1, "no filler once an answer has started");
  const [turn] = c.logged("turn");
  assert.equal(turn.answered, "partial");
  assert.equal(turn.answerMs, c.sounds[first].from - from);
  assert.equal(turn.silenceMs, longestGap(from, before));
});

const stopping = { name: "stop_talking", input: {}, sends: false, ack: null, run: async (ctx) => (ctx.hush(), {}) };

test("no filler while he speaks or after stop", async () => {
  const c = await slowCall({ commands: [stopping] });
  await c.say("q");
  await c.clock.advance(1000);
  c.on().speechStart();
  const heardSoFar = c.sounds.length;
  await c.clock.advance(20_000);
  assert.equal(c.sounds.length, heardSoFar);
  c.on().turnEnd({ turn: 99 });
  await c.say("Stop");
  const afterStop = c.sounds.length;
  await c.clock.advance(20_000);
  assert.equal(c.sounds.length, afterStop);
});

test("the project list hangs: after 1 s the last list read in this call is used", async () => {
  let lists = 0;
  const c = await slowCall({ projects: () => (lists++ ? new Promise(() => {}) : PROJECTS) });
  await c.say("q");
  await c.clock.advance(999);
  assert.equal(c.calls.choose.length, 0);
  await c.clock.advance(1);
  assert.deepEqual(c.calls.choose[0].projects, PROJECTS);
});

test("a late answer waits for a quiet moment, is said once, and a newer question doesn't cancel it", async () => {
  const c = await slowCall();
  const a = later();
  const b = later();
  await c.say("q");
  await c.clock.advance(1000);
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise, remember: "(answered about Harbor)" });
  await c.say("q");
  c.ask.runs[1].done({ say: "Lantern is slow too.", kind: "partial", later: b.promise });
  await c.clock.advance(70_000); // what is still being looked for keeps the call open
  assert.deepEqual(c.ends(), []);
  c.on().speechStart();
  a.resolve({ say: LATE });
  await c.clock.advance(2000);
  assert.ok(!c.heardTexts().includes(LATE), "not over him");
  c.on().turnEnd({ turn: 99 });
  b.resolve({ say: "About Lantern: done." });
  await c.clock.advance(20_000);
  assert.deepEqual(c.heardTexts().filter((t) => t.startsWith("About ")), [LATE, "About Lantern: done."]);
  assert.deepEqual(c.logged("sound").filter((e) => e.kind === "late").map((e) => [e.turn, e.cut]), [[1, null], [2, null]]);
});

test("speaking over a late answer stops it for good and it stays on the bar", async () => {
  const c = await slowCall();
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ later: a.promise });
  await c.clock.advance(100);
  a.resolve({ say: LATE });
  await c.clock.advance(1200); // 300 ms into it
  c.on().speechStart();
  c.on().turnEnd({ turn: 99 });
  await c.clock.advance(20_000);
  assert.equal(c.heardTexts().filter((t) => t === LATE).length, 1);
  assert.equal(c.said().at(-1), LATE);
  const [line] = c.logged("sound").filter((e) => e.kind === "late");
  assert.equal(line.cut, "speech");
  assert.equal(line.endMs - line.firstSoundMs, 300);
});

test("after stop, the late answer of an earlier question goes on the bar only", async () => {
  const c = await slowCall({ commands: [stopping] });
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ later: a.promise });
  await c.say("Stop");
  a.resolve({ say: LATE });
  await c.clock.advance(5000);
  assert.ok(!c.spoken().includes(LATE));
  assert.equal(c.said().at(-1), LATE);
});

test("a later answer of null says nothing; a rejected one says it couldn't finish", async () => {
  const c = await slowCall();
  const none = later();
  const bad = later();
  await c.say("q");
  c.ask.runs[0].done({ later: none.promise });
  await c.say("q");
  c.ask.runs[1].done({ later: bad.promise });
  none.resolve(null);
  bad.reject(new Error("gone"));
  await c.clock.advance(20_000);
  assert.deepEqual(c.spoken().filter((t) => t !== "Let me check." && t !== STILL && t !== SLOW), ["I couldn't finish looking that up."]);
  assert.equal(c.logged("command_failed").length, 1);
});

test("the sentences of one answer share the bar's line, show replaces it until another line is shown, and spoken adds nothing", async () => {
  const c = await slowCall();
  await c.say("q");
  const { ctx, done } = c.ask.runs[0];
  ctx.speak("The fix is merged.");
  ctx.speak("The export waits.");
  await c.clock.advance(5000);
  ctx.show("Fix #12 is merged.\nThe export waits.");
  const said = c.sent.filter((m) => m.t === "said");
  assert.equal(said.at(-1).text, "Fix #12 is merged.\nThe export waits.");
  assert.equal(said.at(-1).id, said.at(-2).id);
  done({ spoken: true });
  await c.clock.advance(100);
  assert.deepEqual(c.spoken(), ["The fix is merged.", "The export waits."]);
  assert.equal(c.logged("turn")[0].answered, "full");
  await c.say("hm");
  const count = c.sent.filter((m) => m.t === "said").length;
  ctx.show("Too late.");
  assert.equal(c.sent.filter((m) => m.t === "said").length, count);
});

test("the call ending takes what is still owed with it: aborted, and logged as undelivered", async () => {
  const records = { moved() {} };
  const c = await slowCall({ records });
  await c.say("q");
  c.ask.runs[0].done({ later: later().promise });
  await c.say("q");
  const { ctx } = c.ask.runs[1];
  assert.equal(ctx.records, records);
  c.window({ t: "end" });
  assert.equal(ctx.callSignal.aborted, true);
  assert.deepEqual(c.logged("lookup"), [1, 2].map((turn) => ({ event: "lookup", turn, command: "ask", undelivered: true })));
  assert.deepEqual(c.logged("turn").map((e) => e.answered), ["none", "none"]);
  for (const line of c.logged("sound")) assert.deepEqual(Object.keys(line), ["event", "turn", "say", "kind", "firstSoundMs", "endMs", "cut"]);
  assert.doesNotMatch(JSON.stringify(c.logged("sound")), /[A-Z]|Buffer|audio/);
});

test("a sentence followed by another ends by its audio's length, the last by the window's `played`", async () => {
  const c = fakeCall({ autoSay: false, choices: { q: command("ask") }, commands: [{ name: "ask", input: {}, sends: false, ack: null, run: async (ctx) => (ctx.speak("One."), ctx.speak("Two."), { spoken: true }) }] });
  await c.hello();
  await c.say("q");
  const start = c.clock.now();
  const [first, second] = ["s2", "s3"];
  c.on().audio(Buffer.alloc(48_000)); // 1 s
  c.on().sayDone({ id: first, spoken: "", cut: false });
  await c.clock.advance(200);
  c.on().audio(Buffer.alloc(48_000));
  c.on().sayDone({ id: second, spoken: "", cut: false });
  await c.clock.advance(2300);
  c.window({ t: "played" });
  const ends = c.calls.log.filter((e) => e.event === "sound").map((e) => [e.say, e.firstSoundMs, e.endMs]);
  assert.equal(c.clock.now(), start + 2500);
  assert.deepEqual(ends, [[first, 0, 1000], [second, 200, 2000]]);
});

// What nothing does is passed on, with a card (step 4).
const passing = (sent) => ({
  name: "pass", input: {}, sends: true, ack: null, fallback: true,
  async run(ctx, args) {
    ctx.hold({ kind: "message", title: "Harbor", text: ctx.words, send: async (commit) => (commit() ? (sent.push([ctx.words, args]), { outcome: "sent", say: ctx.t.sentTo("Harbor") }) : { outcome: "waiting" }) });
    return { say: ctx.t.passingOn("Harbor") };
  },
});
const ARCHIVE = "Archive the old invoices in Harbor";
const passChoices = { [ARCHIVE]: { kind: "no_such_command", wanted: "archive invoices", project: "Harbor" }, No: { kind: "not_for_manta" }, "Rename it": { kind: "no_such_command", wanted: null } };

async function passCall() {
  const sent = [];
  const c = fakeCall({ commands: [passing(sent)], choices: passChoices });
  await c.hello();
  const of = (t) => c.sent.filter((m) => m.t === t);
  return { ...c, sentOn: sent, pending: () => of("pending"), done: () => of("pending_done") };
}

test("what nothing does goes to the fallback: a card of kind message, then one message with his words", async () => {
  const c = await passCall();
  await c.say(ARCHIVE);
  assert.deepEqual(c.spoken(), ["I can't do that myself. I'm passing it to Harbor's chat."]);
  assert.deepEqual(c.pending(), [{ t: "pending", id: "p1", title: "Harbor", text: ARCHIVE, ms: 4000, kind: "message" }]);
  await c.clock.advance(10_000);
  assert.deepEqual(c.sentOn, [[ARCHIVE, { wanted: "archive invoices", project: "Harbor" }]]);
  assert.equal(c.spoken().at(-1), "Sent to Harbor.");
  assert.deepEqual(c.calls.log.filter((e) => e.event === "message"), [{ event: "message", outcome: "sent" }]);
});

for (const [what, stop] of [["Don't send", (c) => c.window({ t: "dont_send", id: "p1" })], ["no", (c) => c.say("No")], ["End", (c) => c.window({ t: "end" })]]) {
  test(`${what} within the 4 s sends no message`, async () => {
    const c = await passCall();
    await c.say(ARCHIVE);
    await c.clock.advance(3000);
    await stop(c);
    await c.clock.advance(10_000);
    assert.deepEqual(c.sentOn, []);
    assert.equal(c.done()[0].outcome, "not_sent");
    assert.equal(c.calls.log.filter((e) => e.event === "message")[0].outcome, "not_sent");
    assert.equal(c.calls.log.filter((e) => e.event === "answer").length, 0);
  });
}

test("stopping a message by voice says only that it wasn't sent", async () => {
  const c = fakeCall({ commands: [passing([])], choices: passChoices });
  await c.hello();
  await c.say(ARCHIVE);
  await c.say("Don't send");
  assert.equal(c.spoken().at(-1), "Not sent.");
});

test("a second card drops the first, which doesn't go", async () => {
  const c = await passCall();
  await c.say(ARCHIVE);
  await c.say("Rename it");
  await c.clock.advance(10_000);
  assert.deepEqual(c.done().map((m) => [m.id, m.outcome]), [["p1", "not_sent"], ["p2", "sent"]]);
  assert.deepEqual(c.sentOn.map(([words]) => words), ["Rename it"]);
});

test("a command that holds while a card is up drops the first too", async () => {
  const c = fakeCall({ commands: [{ name: "two", input: {}, sends: false, ack: null, run: async (ctx) => {
    for (const text of ["one", "two"]) ctx.hold({ kind: "message", title: "Harbor", text, send: async () => ({ outcome: "sent" }) });
    return {};
  } }], choices: { q: command("two") } });
  await c.hello();
  await c.say("q");
  assert.deepEqual(c.sent.filter((m) => m.t.startsWith("pending")).map((m) => [m.t, m.id]), [["pending", "p1"], ["pending_done", "p1"], ["pending", "p2"]]);
});

test("a sentence that arrives after he spoke over the one before goes on the bar only", async () => {
  const c = await slowCall();
  await c.say("q");
  const { ctx } = c.ask.runs[0];
  ctx.speak("The fix is merged.");
  await c.clock.advance(5000);
  ctx.speak("It is long.");
  await c.clock.advance(1200);
  c.on().speechStart();
  c.on().turnEnd({ turn: 99 });
  ctx.speak("The export waits.");
  await c.clock.advance(5000);
  assert.ok(!c.spoken().includes("The export waits."));
  assert.match(c.said().at(-1), /The export waits\.$/);
});

test("a partial answer returned by the command ends the fillers", async () => {
  const c = await slowCall();
  await c.say("q");
  await c.clock.advance(5000);
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: later().promise });
  await c.clock.advance(30_000);
  assert.equal(c.heardTexts().at(-1), PARTIAL);
});

test("typed words get a filler too while they are being chosen", async () => {
  const c = await slowCall({ choices: { q: () => new Promise(() => {}) } });
  c.window({ t: "text", id: "t1", text: "q" });
  await c.clock.advance(3000);
  assert.deepEqual(c.spoken(), [STILL]);
});

// A question of Manta's he leaves unanswered holds what he is owed for 8 s, no longer.
const UNCLEAR = { kind: "unclear", question: "Which one?" };
const asking = { q: command("ask"), hm: UNCLEAR, "that one": command("ask") };
const QUESTION = "Which one?";
const questionEnd = (c) => c.sounds.find((s) => s.text === QUESTION).to;

test("while Manta waits for his answer there is no filler and no late answer for 8 s, then both may come", async () => {
  const c = await slowCall({ choices: asking });
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
  await c.clock.advance(5000);
  await c.say("hm");
  a.resolve({ say: LATE });
  await c.clock.advance(9000); // the question is heard out 2.4 s in
  assert.equal(c.heardTexts().at(-1), QUESTION);
  await c.clock.advance(5000);
  const late = c.sounds.find((s) => s.text === LATE);
  assert.ok(late.from - questionEnd(c) >= 8000 && late.from - questionEnd(c) <= 11_000, String(late.from - questionEnd(c)));
});

for (const seconds of [20, 75]) {
  test(`an ignored question and a late answer ${seconds} s later: said once, and the call is still open`, async () => {
    const c = await slowCall({ choices: asking });
    const a = later();
    await c.say("q");
    c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
    await c.clock.advance(5000);
    await c.say("hm");
    await c.clock.advance(seconds * 1000);
    assert.deepEqual(c.ends(), []);
    a.resolve({ say: LATE });
    await c.clock.advance(20_000);
    assert.equal(c.heardTexts().filter((t) => t === LATE).length, 1);
    assert.deepEqual(c.ends(), []);
  });
}

test("a question asked before the first answer: a filler within 10 s of its end, then more until the answer", async () => {
  const c = await slowCall({ choices: asking });
  await c.say("q");
  await c.clock.advance(500);
  await c.say("hm");
  await c.clock.advance(30_000);
  const after = c.sounds.slice(c.sounds.findIndex((s) => s.text === QUESTION));
  assert.ok(after.length >= 4, JSON.stringify(c.heardTexts()));
  assert.ok(after.slice(1).every((s) => s.text === STILL || s.text === SLOW));
  assert.ok(after[1].from - after[0].to <= 10_000, String(after[1].from - after[0].to));
  assert.ok(longestGap(after[1].from, after.slice(1)) <= 5000, "a filler doesn't start the 8 s again");
});

test("an answer within 8 s is understood with the words behind it, and the late answer comes after", async () => {
  const c = await slowCall({ choices: asking });
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
  await c.clock.advance(5000);
  await c.say("hm");
  await c.clock.advance(3000);
  a.resolve({ say: LATE });
  await c.clock.advance(2000);
  await c.say("that one");
  assert.deepEqual([c.calls.choose.at(-1).question, c.calls.choose.at(-1).behind], [QUESTION, "hm"]);
  c.ask.runs[1].done({ say: "Lantern is fine." });
  await c.clock.advance(10_000);
  assert.deepEqual(c.heardTexts().slice(-2), ["Let me check. Lantern is fine.", LATE]);
});

test("after a late answer, a yes no longer answers \"send it or not?\": nothing is sent", async () => {
  const c = await slowCall({
    commands: [COMMANDS.find((x) => x.name === "tell_project")], rpcs: chat,
    choices: { q: command("ask"), "Don't tell Harbor to deploy tonight": tell("deploy tonight"), Yes: tell("deploy tonight") },
  });
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
  await c.clock.advance(5000);
  await c.say("Don't tell Harbor to deploy tonight");
  a.resolve({ say: LATE });
  await c.clock.advance(15_000);
  assert.deepEqual(c.heardTexts().slice(-2), ["Should I send that or not?", LATE]);
  await c.say("Yes");
  await c.clock.advance(5000);
  assert.deepEqual(c.calls.rpc, []);
});

test("with nothing owed, an unanswered question ends the call after a minute, and news still waits behind it", async () => {
  const c = await slowCall({ choices: asking });
  await c.say("hm");
  await c.clock.advance(3000);
  c.call.offer({ body: "Backup finished." }, { signal: new AbortController().signal, project: async () => null });
  await c.clock.advance(15_000);
  c.on().speechStart(); // a noise: what waits is looked at again
  c.on().turnEnd({ turn: 99 });
  await c.clock.advance(10_000);
  assert.deepEqual(c.spoken(), [QUESTION]);
  await c.clock.advance(35_000);
  assert.deepEqual(c.ends().map((e) => e.code), ["silence"]);
});

test("a late answer the voice service never sounds is on the bar and doesn't keep the call open", async () => {
  const c = await slowCall();
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
  await c.clock.advance(5000);
  c.service.say = (id) => queueMicrotask(() => c.on().sayDone({ id, spoken: "", cut: true }));
  a.resolve({ say: LATE });
  await c.clock.advance(70_000);
  assert.equal(c.said().at(-1), LATE);
  assert.deepEqual(c.ends().map((e) => e.code), ["silence"]);
});

test("the project list fails after a good read: the last one is used", async () => {
  let lists = 0;
  const c = await slowCall({ projects: () => (lists++ ? Promise.reject(new Error("down")) : PROJECTS) });
  await c.say("q");
  assert.deepEqual(c.calls.choose[0].projects, PROJECTS);
  assert.equal(c.logged("projects_failed").length, 1);
});

test("a late answer waits while a newer question is being looked at", async () => {
  const c = await slowCall();
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ later: a.promise });
  await c.say("q");
  await c.clock.advance(5000);
  a.resolve({ say: LATE });
  await c.clock.advance(2000);
  assert.ok(!c.heardTexts().includes(LATE));
  c.ask.runs[1].done({ say: "Lantern is fine." });
  await c.clock.advance(10_000);
  assert.deepEqual(c.heardTexts().slice(-2), ["Lantern is fine.", LATE]);
});

test("a late answer he spoke over before its first sound is on the bar, not undelivered", async () => {
  const c = await slowCall();
  const a = later();
  await c.say("q");
  c.ask.runs[0].done({ say: PARTIAL, kind: "partial", later: a.promise });
  await c.clock.advance(5000);
  a.resolve({ say: LATE });
  await c.clock.advance(100); // asked of the service, no audio yet
  c.on().speechStart();
  c.window({ t: "end" });
  assert.equal(c.said().at(-1), LATE);
  assert.deepEqual(c.logged("lookup"), []);
});

test("no filler behind something Manta is already saying", async () => {
  const c = await slowCall();
  await c.say("q");
  c.ask.runs[0].done({ later: later().promise });
  await c.clock.advance(7500); // one filler heard out at 5.4 s, the next due at 8.4 s
  c.call.offer({ body: "Backup finished." }, { signal: new AbortController().signal, project: async () => null });
  await c.clock.advance(2000); // the filler falls due while the news is being said
  assert.deepEqual(c.spoken(), [STILL, "Backup finished."]);
});

test("the bar keeps one project per line and takes up to 1,200 characters; what is spoken stays within 400", async () => {
  const list = Array.from({ length: 80 }, (_, i) => `Project ${i} merged a fix.`).join("\n");
  const c = fakeCall({ choices: { q: command("list") }, commands: [{ name: "list", input: {}, sends: false, ack: null, run: async () => ({ say: "Many merged. ".repeat(40), detail: list }) }] });
  await c.hello();
  await c.say("q");
  const [shown] = c.said();
  assert.match(shown, /Project 0 merged a fix\.\nProject 1 merged a fix\.\n/);
  assert.ok(shown.length > 1150 && shown.length <= 1200, String(shown.length));
  assert.ok(c.spoken()[0].length <= 400);
});

test("a card's kind on the wire is message or left out, never null", async () => {
  for (const kind of [null, undefined, "answer"]) {
    const c = fakeCall({ choices: { q: command("card") }, commands: [{ name: "card", input: {}, sends: false, ack: null, run: async (ctx) => (ctx.hold({ kind, title: "Harbor", text: "x", send: async () => ({ outcome: "sent" }) }), {}) }] });
    await c.hello();
    await c.say("q");
    assert.deepEqual(c.sent.find((m) => m.t === "pending"), { t: "pending", id: "p1", title: "Harbor", text: "x", ms: 4000 });
  }
});
