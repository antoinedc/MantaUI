// The call after an accepted send (opencode.mjs): the real `sendPrompt` with only OpenCode's HTTP faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as oc from "../../opencode.mjs";
import { CARD_DISMISSED_REF, USER_COMMAND_REF } from "../../chatCommandRules.mjs";
import { askStores } from "../../fixtures/askStores.mjs";
import { createAskStore } from "../store.mjs";
import { createReader } from "./queue.mjs";

function opencode(t, status = () => 200) {
  oc._setOcTransport(async () => new Response("{}", { status: status(), headers: { "content-type": "application/json" } }));
  t.after(() => { oc._setOcTransport(null); oc.setAskReader(null); });
}
// `delivery` keeps the send to its one POST.
const send = (extra = {}) => oc.sendPrompt({ sessionId: "ses_main", text: "Sell gift cards", delivery: "steer", origin: "user", ...extra });

test("the send returns before the reader answers", async (t) => {
  const { store } = askStores(t, "reader-send-");
  opencode(t);
  let asked;
  const called = new Promise((r) => (asked = r));
  let answer;
  const reader = createReader({
    generate: () => new Promise((r) => { answer = r; asked(); }),
    store: createAskStore({ handle: store.trackerHandle() }),
    listMessages: async () => [], modelFor: async (_s, wanted) => wanted, lineEnabled: async () => true,
    facts: async () => ({ led: true, project: "acme-shop", own: false }),
    thread: (sessionId) => ({ parts: [{ sessionId }] }), publish: () => {},
  });
  oc.setAskReader(reader);
  await send({ messageID: "msg_1" });
  await called;
  assert.equal(store.trackerHandle().all("SELECT state FROM ask_reading")[0].state, "pending");
  answer(JSON.stringify({ parts: [{ sentences: [1], kind: "request", wants: "Gift cards", owed: true, line: null, words: "", fit: "none", title: "Gift cards" }] }));
  assert.equal((await reader.settled(["msg_1"], 5000))[0].state, "done");
});

test("only an accepted message of the user's is read", async (t) => {
  let status = 200;
  opencode(t, () => status);
  const noted = [];
  oc.setAskReader({ noteAccepted: (m) => noted.push(m.text) });
  await send({ text: "typed" });
  await send({ text: "/skill typed as a command", origin: "unknown", sourceRef: USER_COMMAND_REF });
  await send({ text: "a schedule's", origin: "schedule" });
  await send({ text: "a dismissed card", sourceRef: CARD_DISMISSED_REF });
  status = 400;
  await assert.rejects(send({ text: "refused" }), /400/);
  assert.deepEqual(noted, ["typed", "/skill typed as a command"]);
});

test("without a reader a send is as before", async (t) => {
  opencode(t);
  oc.setAskReader(null);
  await send();
});
