// Owner review of V2, commit f0466b77: what Dev's tests don't run. Every way the command can end, then the next first-choice request; and talking,
// leaving or hanging up while the second choice is being made. Run: npm run test:file -- <this file>
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRequest, readChoice } from "../../../../src/server/voice/chooser.mjs";
import { COMMANDS } from "../../../../src/server/voice/commands.mjs";
import { optionsOf, readPick } from "../../../../src/server/voice/mockup.mjs";
import { command, fakeCall } from "../../../../src/server/voice/testKit.mjs";

const L = "ZQMARK message Harbor";
const VIEWS = { choices: [{ name: "zqc", label: L + " group", values: [{ value: "zqa", label: L + " A" }, { value: "zqb", label: L + " B" }] }], actions: [{ name: "zqact", label: L + " act", when: { zqc: "zqa" } }] };
const O = optionsOf(VIEWS);
const SCREEN = { view: "page", project: "harbor", page: { id: "art_1", title: "Checkout", current: null, notes: [], shown: { id: "art_v2", controls: true } } };
const boom = (name, message) => () => { throw Object.assign(new Error(message), { name }); };
const flush = async (c) => { for (let i = 0; i < 6; i++) await c.clock.flush(); };

async function call({ pick = async () => ({ kind: "option", option: O[0] }), get = () => ({ page: { views: VIEWS } }), did = () => ({ ok: true, data: { verdict: "done" } }), language = "en" }) {
  const c = fakeCall({ language, autoDid: false, pick, rpcs: { "artifacts:get": get }, choices: { one: command("show_on_mockup"), two: command("show_on_mockup") } });
  const seen = new Set();
  c.answer = async () => {
    for (const m of c.sent) if (m.t === "do" && !seen.has(m.id)) { seen.add(m.id); const r = did(m); if (r) c.window({ t: "did", id: m.id, ...r }); }
    await flush(c);
  };
  await c.hello(SCREEN);
  return c;
}

test("whatever way it ends, the next first-choice request holds no label", async () => {
  const verdict = (data) => ({ did: () => ({ ok: true, data }) });
  const ways = {
    ...Object.fromEntries(["done", "changed", "not-done", "already", "selected", "gone", "stale", "typing", L].map((v) => [v, verdict({ verdict: v, choice: L })])),
    needs: { ...verdict({ verdict: "needs", choice: "zqc" }), pick: async () => ({ kind: "option", option: O[2] }) },
    needsProto: { ...verdict({ verdict: "needs", choice: "constructor" }), pick: async () => ({ kind: "option", option: O[2] }) },
    windowFails: { did: () => ({ ok: false, code: "failed", message: L }) },
    windowSilent: { did: () => null },
    none: { pick: async () => ({ kind: "none" }) }, unclear: { pick: async () => ({ kind: "unclear" }) },
    pickThrows: { pick: boom("Error", L) }, pickLate: { pick: boom("TimeoutError", L) },
    readThrows: { get: boom("Error", L) }, readThrowsForPeople: { get: boom("ArtifactError", L) },
    brokenViews: { get: () => ({ page: { views: { choices: [{ name: "zqc", label: L }], actions: [] } } }) },
  };
  for (const language of ["en", "fr"]) for (const [way, options] of Object.entries(ways)) {
    const c = await call({ ...options, language });
    await c.say("one"); await flush(c); await c.answer();
    await c.clock.advance(6000); await c.answer();
    await c.say("two"); await flush(c);
    assert.equal(c.calls.choose.length, 2, way);
    const body = JSON.stringify(buildRequest({ commands: COMMANDS, ...c.calls.choose[1], language }));
    assert.doesNotMatch(body, /zq/i, way);
    if (language === "en") console.log(way.slice(0, 20).padEnd(20), "|", c.spoken().filter((s) => s !== "On it.")[0], "| told next:", c.calls.choose[1].history[0].said, "| asked:", c.calls.choose[1].question);
  }
});

test("hostile replies of the second model give a stored option, none or unclear, or throw", () => {
  const fc = (name, args) => ({ type: "function_call", name, arguments: args });
  for (const out of [[fc("pick", '{"id":"__proto__"}')], [fc("pick", '{"id":["v1"]}')], [fc("send_notes", '{"id":"v1"}')], [fc("tell_project", '{"project":"Harbor","message":"x"}')], [fc("pick", "null")], "x", [null]]) {
    let got; try { got = readPick({ output: out }, O); } catch { got = "throws"; }
    assert.ok(got === "throws" || got.kind === "unclear", JSON.stringify(out));
  }
  assert.equal(readChoice({ output: [fc("pick", '{"id":"v1"}')] }, COMMANDS).kind, "unclear"); // and the first choice knows no `pick`
});

test("a correction said while the second choice is being made", async () => {
  const waiting = [];
  const c = await call({ pick: () => new Promise((r) => waiting.push(r)) });
  await c.say("one"); await flush(c);
  await c.clock.advance(500);
  await c.say("two"); await flush(c);
  waiting[0]({ kind: "option", option: O[0] }); await flush(c); await c.answer();
  waiting[1]({ kind: "option", option: O[1] }); await flush(c); await c.answer();
  console.log("pressed, in order:", c.dos().map((d) => d.args.press.value).join(", "), "| said:", c.spoken().join(" / "));
  assert.deepEqual(c.dos().map((d) => d.args.press.value), ["zqa", "zqb"]);
});

test("a call that ended while the second choice was being made presses nothing", async () => {
  let release;
  const c = await call({ pick: () => new Promise((r) => (release = r)) });
  await c.say("one"); await flush(c);
  c.window({ t: "end" }); release({ kind: "option", option: O[0] }); await flush(c);
  assert.deepEqual(c.dos(), []);
});
