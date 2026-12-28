import { test } from "node:test";
import assert from "node:assert/strict";
import { commandCheckResponse, createChatCommandRules, replyInputs } from "./chatCommandRules.mjs";
import { MODES } from "./autonomy.mjs";

const DELETE = "gh release delete v1 --yes";
const ASK_DELETE = "Your settings say to ask before this (delete or overwrite data that cannot be recovered). Ask the user, then run it in the turn that answers them.";
const NEVER_DELETE = "Your settings don't allow this (delete or overwrite data that cannot be recovered). Tell the user; only they can change it in Settings.";

const user = (id) => ({ type: "user", id });
const synthetic = (id) => ({ type: "synthetic", id });
const step = (finish) => ({ type: "assistant", ...(finish ? { finish } : {}) });
const idle = { type: "idle" };

function rules({ settings = { ...MODES.balanced }, chat = { kind: "project", directory: "/p" }, records = [synthetic("s1"), step()], typed = [], patterns = {} } = {}) {
  const state = { settings, records };
  const api = createChatCommandRules({
    reach: async () => {
      if (chat instanceof Error) throw chat;
      return chat;
    },
    policy: async () => {
      if (state.settings instanceof Error) throw state.settings;
      return state.settings;
    },
    projectPatterns: async (directory) => patterns[directory] ?? [],
    timeline: async () => state.records,
    userStarted: (id) => typed.includes(id),
    log: {},
  });
  return { state, run: (command, tool = "shell") => api.refusal("ses_a", tool, command), api };
}

test("AC-1: on Ask, a delete in a turn the user didn't start is refused", async () => {
  assert.equal(await rules().run(DELETE), ASK_DELETE);
});

test("AC-1: a result that starts a new reply does not borrow the user's earlier message", async () => {
  // typed message answered in full, then a task's result wakes the chat without an idle between
  const records = [user("u1"), step("tool-calls"), step("stop"), synthetic("s1"), step("tool-calls")];
  assert.equal(await rules({ records, typed: ["u1"] }).run(DELETE), ASK_DELETE);
  // and after an idle
  assert.equal(await rules({ records: [user("u1"), step("stop"), idle, synthetic("s1"), step()], typed: ["u1"] }).run(DELETE), ASK_DELETE);
  // a user-role message the user didn't type (a schedule)
  assert.equal(await rules({ records: [user("sched"), step()] }).run(DELETE), ASK_DELETE);
});

test("AC-2: in the turn that answers the user's message it runs", async () => {
  assert.equal(await rules({ records: [step("stop"), idle, user("u1"), step("tool-calls")], typed: ["u1"] }).run(DELETE), null);
  // their message stays the turn's while it goes on: a background result arrives, or they steer a card answer into a woken turn
  assert.equal(await rules({ records: [user("u1"), step("tool-calls"), synthetic("s1"), step()], typed: ["u1"] }).run(DELETE), null);
  assert.equal(await rules({ records: [synthetic("s1"), step("tool-calls"), user("u2"), step("tool-calls")], typed: ["u2"] }).run(DELETE), null);
  // the calling message counts as unfinished whatever its finish says
  assert.equal(await rules({ records: [user("u1"), step("stop")], typed: ["u1"] }).run(DELETE), null);
});

test("AC-3: on Never it is refused also in the user's own turn", async () => {
  const r = rules({ settings: { ...MODES.balanced, delete_data: "never" }, records: [user("u1"), step()], typed: ["u1"] });
  assert.equal(await r.run(DELETE), NEVER_DELETE);
});

test("AC-4: Auto and Tell me change nothing, for commands and tools", async () => {
  for (const level of ["auto", "tell"]) {
    const settings = Object.fromEntries(Object.keys(MODES.balanced).map((k) => [k, level]));
    const r = rules({ settings, chat: new Error("must not be needed") });
    assert.equal(await r.run(DELETE), null);
    assert.equal(await r.run("", "serve_page"), null);
  }
});

test("AC-5: a changed setting applies to the next command", async () => {
  const r = rules({ settings: { ...MODES.balanced, delete_data: "tell" } });
  assert.equal(await r.run(DELETE), null);
  r.state.settings = { ...MODES.balanced, delete_data: "never" };
  assert.equal(await r.run(DELETE), NEVER_DELETE);
});

test("AC-7: a project's listed commands follow the same rules, in that project only", async () => {
  const patterns = { "/p": [{ kind: "deploy", pattern: "./scripts/deploy.sh*", label: "./scripts/deploy.sh" }] };
  const command = "cd /p && ./scripts/deploy.sh prod";
  assert.match(await rules({ patterns }).run(command), /^Your settings say to ask before this \(deploy or release anything\)/);
  assert.equal(await rules({ patterns, chat: { kind: "project", directory: "/other" } }).run(command), null);
});

test("AC-8: unreadable settings refuse a command on the built-in list, and only that", async () => {
  const r = rules({ settings: new Error("broken") });
  assert.match(await r.run(DELETE), /couldn't read your settings .*Try again\.$/);
  assert.equal(await r.run("ls -la"), null);
  // a task's session has its own rules
  assert.equal(await rules({ settings: new Error("broken"), chat: { kind: "none" } }).run(DELETE), null);
});

test("the tool rules: serve_page is publishing, webhook_create is sending", async () => {
  assert.match(await rules().run("", "serve_page"), /ask before this \(publish anything others can see\)/);
  assert.match(await rules().run("", "webhook_create"), /ask before this \(send messages or data/);
});

test("a task or an agent's own conversation is left to its own rules; an ordinary command and a merge run", async () => {
  assert.equal(await rules({ chat: { kind: "none" } }).run(DELETE), null);
  assert.equal(await rules().run("git status"), null);
  assert.equal(await rules({ settings: { ...MODES.cautious } }).run("gh pr merge 3"), null);
});

test("a subagent of a led chat doesn't inherit the user's turn on Ask", async () => {
  const r = rules({ chat: { kind: "project", directory: "/p", viaSubagent: true }, records: [user("u1"), step()], typed: ["u1"] });
  assert.match(await r.run(DELETE), /report back that it needs the user's go-ahead/);
});

test("a conversation that can't be checked refuses a listed command", async () => {
  const r = rules({ chat: new Error("opencode is down") });
  assert.match(await r.run(DELETE), /couldn't check this conversation .*Try again\.$/);
  assert.equal(await r.run("ls"), null);
});

test("replyInputs stops at an idle record", () => {
  assert.deepEqual(replyInputs([user("u1"), idle, synthetic("s"), step()]), []);
});

test("the route answers a verdict and refuses a bad body", async () => {
  const { api } = rules();
  assert.deepEqual(await commandCheckResponse({ sessionID: "ses_a", tool: "shell", command: DELETE }, api), { status: 200, body: { refuse: ASK_DELETE } });
  assert.equal((await commandCheckResponse({ tool: "shell" }, api)).status, 400);
  assert.equal((await commandCheckResponse({ sessionID: "ses_a", tool: "edit" }, api)).status, 400);
});
