// The lead's side of the ask record (spec 2026-12-26-asks §2): who is offered the tool and its rules, and that no chat shows the call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASK_LINE_RULES, ASK_RULES, ASK_WORK_RULES } from "./agents.mjs";
import { createLeadAgentsEngine } from "./fixtures/leadAgentsEngine.mjs";
import { createHiddenEventFilter, withoutHiddenCalls, withoutHiddenTurnFooters } from "./hiddenAsk.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";
import { withAsksScope } from "./toolScopes.mjs";
import { _resetSessionDirectoryCache, _setOcTransport, getMessage, listMessages } from "./opencode.mjs";
import { makeWithV2 } from "./fixtures/opencodeV2Router.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });
const asked = { type: "tool", id: "call_ask", name: "ask", state: { status: "completed", input: { ops: [{ op: "open", title: "Faster calendar" }] }, content: [] } };
const read = { type: "tool", id: "call_read", name: "read", state: { status: "completed", input: { path: "a.txt" }, content: [] } };
const assistant = (id, content) => ({ id, type: "assistant", time: { created: 2, completed: 3 }, finish: "tool-calls", content });

test("a list with no ask call is handed back untouched", () => {
  const messages = [{ info: { id: "m1", role: "assistant" }, parts: [{ type: "tool", tool: "read" }] }];
  assert.equal(withoutHiddenCalls(messages).messages, messages);
});

test("a turn of nothing but an ask call loses its footer; one that said something keeps it", () => {
  const msg = (id, role, parts = [], view) => ({ info: { id, role }, parts, ...(view ? { view } : {}) });
  const turn = { durationMs: 1 };
  const out = withoutHiddenTurnFooters(
    [msg("u1", "user"), msg("a1", "assistant", [], { turn }), msg("u2", "user"), msg("a2", "assistant", [{ type: "text", text: "hi" }]), msg("a3", "assistant", [], { turn })],
    new Set(["a1", "a3"]),
  );
  assert.equal(out[1].view.turn, undefined);
  assert.deepEqual(out[4].view.turn, turn);
});

test("the raw events of an ask call are not forwarded; other calls are", () => {
  const hide = createHiddenEventFilter();
  assert.equal(hide({ type: "session.tool.input.started", data: { id: "c1", name: "ask" } }), true);
  assert.equal(hide({ type: "session.tool.called", data: { id: "c1", input: {} } }), true);
  assert.equal(hide({ type: "session.tool.success", data: { id: "c1" } }), true);
  assert.equal(hide({ type: "session.tool.input.started", data: { id: "c2", name: "read" } }), false);
  assert.equal(hide({ type: "session.tool.success", data: { id: "c2" } }), false);
  assert.equal(hide({ type: "session.text.delta", data: {} }), false);
});

test("the live stream announces no ask call, and keeps the others", () => {
  const frames = [];
  const interp = createStreamInterpreter({ publish: (e) => frames.push(e) });
  let n = 0;
  const send = (type, data) => interp.interpret({ id: `e${++n}`, type, data: { sessionID: "ses_1", assistantMessageID: "msg_a", ...data } });
  send("session.tool.input.started", { id: "c1", name: "ask" });
  send("session.tool.called", { id: "c1", input: { ops: [{ op: "none" }] } });
  send("session.tool.progress", { id: "c1", metadata: {} });
  send("session.tool.success", { id: "c1", content: [{ type: "text", text: "secret-result" }] });
  assert.doesNotMatch(JSON.stringify(frames), /"ask"|c1|secret-result/);
  send("session.tool.input.started", { id: "c2", name: "read" });
  assert.match(JSON.stringify(frames), /"toolName":"read"/);
});

test("the client read drops ask calls from messages and run summaries; the internal read keeps them", async () => {
  const records = [assistant("msg_a", [asked, read])];
  const names = (m) => m.parts.filter((p) => p.type === "tool").map((p) => p.tool);
  const routes = {
    "GET /api/session/ses_1": { data: { id: "ses_1", location: { directory: "/p" }, time: {} } },
    "GET /api/session/ses_1/message": { data: records },
    "GET /api/session/ses_1/message/msg_a": { data: records[0] },
  };
  await withV2(routes, async () => {
  assert.deepEqual(names((await listMessages("ses_1"))[0]), ["ask", "read"]);
  const [shown] = await listMessages("ses_1", { view: true, client: true });
  assert.deepEqual(names(shown), ["read"]);
  assert.doesNotMatch(JSON.stringify(shown), /Faster calendar|call_ask/);
  assert.equal(shown.view.runs[0].calls, 1);
  assert.deepEqual(names(await getMessage("ses_1", "msg_a", { client: true })), ["read"]);
  });
});

test("only a session whose asks are recorded keeps the ask tool; an answer that can't be told is unknown", async () => {
  const ok = { status: "ok", keep: ["lead"] };
  assert.deepEqual(await withAsksScope(ok, "s", async () => true), { status: "ok", keep: ["lead", "asks"] });
  assert.deepEqual(await withAsksScope(ok, "s", async () => false), ok);
  assert.deepEqual(await withAsksScope(ok, "s", async () => { throw new Error("no"); }), { status: "unknown" });
});

test("the lead brief carries the ask rules only in a chat that records asks", async () => {
  const base = await mkdtemp(join(tmpdir(), "asks-lead-"));
  try {
    const root = join(base, "home", ".manta", "agents");
    const templatesDir = join(base, "templates");
    await mkdir(root, { recursive: true });
    await mkdir(join(templatesDir, "dev"), { recursive: true });
    await writeFile(join(templatesDir, "dev", "agent.md"), "---\nname: Dev\ndescription: Codes.\nisolation: worktree\n---\nYou are Dev.\n");
    const real = fileURLToPath(new URL("./agentTemplates", import.meta.url));
    for (const t of ["manta", "architect"]) await cp(join(real, t), join(templatesDir, t), { recursive: true });
    await mkdir(join(base, "project"), { recursive: true });
    const session = { id: "ses_chat", directory: await realpath(join(base, "project")) };
    let offered = false;
    let role = null;
    const engine = createLeadAgentsEngine({
      root, home: join(base, "home"), templatesDir,
      oc: { listMessages: async () => [], readSession: async () => ({ state: "found", session }), sessionExists: async () => true, listQuestions: async () => [] },
      jobSessionState: async () => "none",
      askLineRole: async () => role,
      asksOffered: async () => {
        if (offered === "throws") throw new Error("can't read");
        return offered;
      },
    });
    await engine.init();
    const without = await engine.leadBrief("ses_chat");
    assert.equal(without.status, "ok");
    assert.ok(without.text.length > 0 && !without.text.includes(ASK_RULES));
    offered = true;
    assert.equal((await engine.leadBrief("ses_chat")).text.replace(`\n\n${ASK_RULES}`, ""), without.text);
    offered = false;
    for (const [as, rules] of [["main", ASK_LINE_RULES], ["work", ASK_WORK_RULES]]) {
      role = as;
      assert.equal((await engine.leadBrief("ses_chat")).text.replace(`\n\n${rules}`, ""), without.text);
    }
    offered = "throws";
    assert.deepEqual(await engine.leadBrief("ses_chat"), { status: "unknown" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the main conversation's side chat rules say a part left unfiled may be opened", () => {
  assert.match(ASK_LINE_RULES, /part of a read message that was left unfiled: `open`/);
});

test("both side chat rule sets say what counts as finished", () => {
  const sentence = "Done follows how the project delivers, as its own instructions say: where merging into main is the delivery, merged is done and a later release doesn't keep the line open; where work must be live, it is done when live. The user wanting to try it doesn't keep it open. Work you do within the reply is finished in that same reply.";
  for (const rules of [ASK_LINE_RULES, ASK_WORK_RULES]) assert.ok(rules.includes(sentence));
});

test("a side chat passes on what isn't its line's and doesn't answer it", () => {
  assert.match(ASK_WORK_RULES, /also when it arrives while you are working or is a short "ok" or "do that"/);
  assert.match(ASK_WORK_RULES, /your whole reply to it is "Added to <title>" or "Following <title>", with no opinion, proposal, question, check or work on it/);
  assert.match(ASK_WORK_RULES, /If the message also says something about this line, answer only that\./);
  assert.match(ASK_WORK_RULES, /also one you just opened; feedback and questions on it too/);
});
