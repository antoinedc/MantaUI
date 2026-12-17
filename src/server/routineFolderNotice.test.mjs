// routineFolderNotice.mjs — the routines on a folder no project owns are listed ONCE to Manta's conversation (AC-R1, last bullet).
// Everything is a fake: no routines file, no conversation, no opencode.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createFolderNotice, startFolderNotice, folderNoticeText } from "./routineFolderNotice.mjs";

const HOME = "/home/dev/.manta/agents/manta/home";
const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i + 1}`.padEnd(8, "0"), name: `Routine ${i + 1}`, directory: HOME }));

function world({ found = rows(11), conversation = true } = {}) {
  const w = { found, posts: [], saved: null, logs: [], conversation, failPost: false, failSave: false, failFind: false };
  w.notice = createFolderNotice({
    find: async () => {
      if (w.failFind) throw new Error("the project registry isn't ready yet");
      return w.found;
    },
    load: async () => w.saved,
    save: async (s) => {
      if (w.failSave) throw new Error("disk full");
      w.saved = JSON.parse(JSON.stringify(s));
    },
    post: async (a) => {
      if (w.failPost) throw new Error("the chat is gone");
      if (!w.conversation) return { posted: false };
      w.posts.push(a);
      return { posted: true };
    },
    log: (...a) => w.logs.push(a.join(" ")),
  });
  return w;
}

test("11 routines on Manta's home are listed once, with their names, in one message to Manta's conversation", async () => {
  const w = world();
  assert.deepEqual(await w.notice.run(), { done: true, listed: 11 });
  assert.equal(w.posts.length, 1);
  for (const r of rows(11)) assert.ok(w.posts[0].text.includes(r.name) && w.posts[0].text.includes(r.id), r.name);
  assert.match(w.posts[0].text, /11 routines run in a folder that belongs to no project/);
  assert.match(w.posts[0].messageId, /^msg_[0-9a-f]{32}$/);
  assert.equal(w.logs.filter((l) => l.startsWith("[supervise] routine-folders-listed")).length, 1);
});

test("listed once: a second pass (a restart) posts nothing; a routine that turns up later is listed alone", async () => {
  const w = world();
  await w.notice.run();
  assert.deepEqual(await w.notice.run(), { done: true, listed: 0 });
  assert.equal(w.posts.length, 1);
  w.found = [...rows(11), { id: "late0001", name: "Late one", directory: HOME }];
  assert.deepEqual(await w.notice.run(), { done: true, listed: 1 });
  assert.equal(w.posts.length, 2);
  assert.ok(w.posts[1].text.includes("Late one") && !w.posts[1].text.includes("Routine 1 "));
});

test("nothing to list: nothing is posted and nothing is saved", async () => {
  const w = world({ found: [] });
  assert.deepEqual(await w.notice.run(), { done: true, listed: 0 });
  assert.equal(w.posts.length, 0);
  assert.equal(w.saved, null);
});

test("no Manta conversation yet: nothing is posted or remembered, and the pass is not done (asked again later)", async () => {
  const w = world({ conversation: false });
  assert.deepEqual(await w.notice.run(), { done: false, listed: 0 });
  assert.equal(w.saved, null);
  w.conversation = true;
  assert.deepEqual(await w.notice.run(), { done: true, listed: 11 });
});

test("a failed lookup or post is said in the log, nothing is remembered, and the pass is not done", async () => {
  const w = world();
  w.failFind = true;
  assert.equal((await w.notice.run()).done, false);
  assert.match(w.logs.at(-1), /couldn't check the routine folders: the project registry isn't ready yet/);
  w.failFind = false;
  w.failPost = true;
  assert.equal((await w.notice.run()).done, false);
  assert.match(w.logs.at(-1), /couldn't list the routines without a project folder to Manta: the chat is gone/);
  assert.equal(w.saved, null);
});

test("a failed save after the post is said in the log; the pass still counts as done", async () => {
  const w = world();
  w.failSave = true;
  assert.deepEqual(await w.notice.run(), { done: true, listed: 11 });
  assert.match(w.logs.at(-1), /couldn't remember it: disk full/);
});

test("the text for one routine is singular and says nothing was changed", () => {
  const t = folderNoticeText(rows(1));
  assert.match(t, /^One routine runs in a folder/);
  assert.match(t, /Nothing was changed\.$/);
});

test("startFolderNotice asks again until a pass is done, then stops", async () => {
  const timers = [];
  let calls = 0;
  const notice = { run: async () => ({ done: ++calls >= 3 }) };
  startFolderNotice(notice, { setTimer: (fn, ms) => (timers.push({ fn, ms }), { unref() {} }) });
  assert.equal(timers.length, 1);
  await timers.shift().fn();
  assert.equal(timers.length, 1, "not done: asked again");
  await timers.shift().fn();
  await timers.shift().fn();
  assert.equal(timers.length, 0, "done: no more timers");
  assert.equal(calls, 3);
});
