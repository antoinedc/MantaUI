// iPhone app C3: one prompt per noteId (also two sends at once, and after a restart), and the model is told the message was spoken and when.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpokenNotes } from "./spokenNotes.mjs";
import { buildHandlers } from "./rpc.mjs";

const SPOKEN = { noteId: "note-1", recordedAt: Date.UTC(2026, 11, 23, 9, 30) };

async function rig(t, { fail = null, found = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "spoken-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const state = { fail, found, failNote: null };
  const make = () => createSpokenNotes({ path: join(dir, "spoken-notes.json"), readMessage: async () => ({ state: state.found ? "found" : "missing" }) });
  const io = {
    postNote: async (sessionId, note) => {
      if (state.failNote) throw state.failNote;
      calls.push({ note: note.text, sessionId, ...note });
    },
    postPrompt: async (input) => {
      calls.push({ prompt: input });
      if (state.fail) throw state.fail;
      return { deliveredTo: input.sessionId, n: calls.filter((c) => c.prompt).length };
    },
  };
  return { calls, state, io, make, path: join(dir, "spoken-notes.json"), prompts: () => calls.filter((c) => c.prompt).map((c) => c.prompt), notes: () => calls.filter((c) => c.note) };
}
const input = (over = {}) => ({ sessionId: "ses_a", text: "yes, ship it", spoken: SPOKEN, ...over });

test("two sends of one note at the same time, and one after a restart, are ONE prompt with the first answer", async (t) => {
  const r = await rig(t);
  const box = r.make();
  const [a, b] = await Promise.all([box.send(input(), r.io), box.send(input(), r.io)]);
  const c = await r.make().send(input({ sessionId: "ses_other" }), r.io);
  assert.deepEqual([a, b, c], [a, a, a]);
  assert.equal(r.prompts().length, 1);
  assert.equal(r.notes().length, 1);
});

test("the note is admitted before the message, starts nothing, and says when it was said", async (t) => {
  const r = await rig(t);
  await r.make().send(input(), r.io);
  const [note, prompt] = r.calls;
  assert.deepEqual([note.delivery, note.resume, note.metadata], ["steer", false, { source: "spoken", noteId: "note-1" }]);
  assert.match(note.text, /yes, ship it.*spoken.*2026-12-23T09:30:00\.000Z.*question tool/s);
  assert.equal(prompt.prompt.text, "yes, ship it", "the person's words are unchanged");
});

test("a send whose outcome is unknown is repeated under the same message id; one that did arrive is not repeated", async (t) => {
  const r = await rig(t, { fail: new Error("socket hang up") });
  await assert.rejects(r.make().send(input(), r.io), /socket hang up/);
  r.state.fail = null;
  await r.make().send(input(), r.io);
  const ids = r.prompts().map((p) => p.messageID);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(r.notes().length, 1);

  const s = await rig(t, { fail: new Error("socket hang up") });
  await assert.rejects(s.make().send(input(), s.io));
  s.state.found = true;
  assert.deepEqual(await s.make().send(input(), s.io), { deliveredTo: "ses_a" });
  assert.equal(s.prompts().length, 1);
});

test("a refused send is not remembered; a note with no id or time is not sent", async (t) => {
  const r = await rig(t, { fail: Object.assign(new Error("no such session"), { status: 404 }) });
  await assert.rejects(r.make().send(input(), r.io));
  r.state.fail = null;
  assert.equal((await r.make().send(input({ sessionId: "ses_b" }), r.io)).deliveredTo, "ses_b");
  for (const spoken of [{}, { noteId: "a b", recordedAt: 1 }, { noteId: "a" }, { noteId: "a", recordedAt: 1e300 }]) {
    assert.throws(() => r.make().send(input({ spoken }), r.io), /noteId/);
  }
});

const http = (status) => Object.assign(new Error(`opencode ${status}`), { status });

test("a chat that is gone when the note is sent doesn't hold the recording: a resend to another chat gives exactly one message", async (t) => {
  const r = await rig(t);
  r.state.failNote = http(404);
  await assert.rejects(r.make().send(input(), r.io), /404/);
  r.state.failNote = null;
  assert.equal((await r.make().send(input({ sessionId: "ses_b" }), r.io)).deliveredTo, "ses_b");
  assert.deepEqual(r.prompts().map((p) => p.sessionId), ["ses_b"]);
});

test("a 409 is not \"nothing was sent\": the note or the message is repeated under the same message id, in the same chat", async (t) => {
  for (const at of ["failNote", "fail"]) {
    const r = await rig(t);
    r.state[at] = http(409);
    await assert.rejects(r.make().send(input({ messageID: undefined }), r.io), /409/);
    const [first] = JSON.parse(await readFile(r.path, "utf-8"));
    r.state[at] = null;
    assert.equal((await r.make().send(input({ sessionId: "ses_b" }), r.io)).deliveredTo, "ses_a", at);
    assert.equal(r.prompts().at(-1).messageID, first.messageID, at);
  }
});

test("opencode:prompt with `spoken` goes through it: one message for two sends; without `spoken`, as before", async (t) => {
  const r = await rig(t);
  const sent = [];
  const notes = [];
  const handlers = buildHandlers({ spokenNotes: r.make(), oc: { sendPrompt: async (a) => { sent.push(a); }, postSynthetic: async (sid, body) => { notes.push([sid, body]); } } });
  await Promise.all([handlers["opencode:prompt"](input()), handlers["opencode:prompt"](input())]);
  await handlers["opencode:prompt"](input());
  assert.equal(sent.length, 1);
  assert.equal(notes.length, 1);
  assert.deepEqual([sent[0].spoken, sent[0].origin], [SPOKEN, "user"]);
  await handlers["opencode:prompt"]({ sessionId: "ses_a", text: "typed" });
  await handlers["opencode:prompt"]({ sessionId: "ses_a", text: "typed" });
  assert.equal(sent.length, 3);
  assert.equal(notes.length, 1);
});
