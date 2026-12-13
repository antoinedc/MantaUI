// A scheduled firing held behind a handoff's transition fence is journalled (it survives a restart). When the
// schedule is cancelled, the held firing must be recalled from that journal; one that was already posted (or is
// being posted) is not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Crash, createWorld, readyRecord, settle, standardWorld } from "./testWorld.mjs";

const START_SEND = { how: "clear", disposition: "send" };
const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};
function pausedAt(w, name) {
  const g = gate();
  const reached = gate();
  const engine = w.build({
    hooks: {
      step: async (n) => {
        if (n === name) {
          reached.open();
          await g.p;
        }
      },
    },
  });
  return { engine, release: g.open, reached: reached.p };
}
const firing = (id, extra = {}) => ({ sessionId: "ses_p", text: `check ${id}`, messageID: `msg_${id}`, origin: "schedule", sourceRef: id, scheduleIds: [id], ...extra });
const journal = (w, target = "ses_p") => (JSON.parse(w.disk.json).held?.[target] ?? []).map((i) => i.id);

test("a firing held behind the fence is recalled when its schedule is cancelled: gone from the journal and never posted to the successor", async () => {
  const w = standardWorld();
  const r = await readyRecord(w);
  const p = pausedAt(w, "create");
  const start = p.engine.start(r.id, START_SEND);
  await p.reached;
  assert.equal((await p.engine.admitPrompt(firing("aaaa0001"))).held, true);
  await p.engine.admitPrompt({ sessionId: "ses_p", text: "typed by the user", messageID: "msg_typed", origin: "user" });
  assert.deepEqual(journal(w), ["msg_aaaa0001", "msg_typed"]);

  assert.equal(await p.engine.dropHeldForSchedule("aaaa0001"), 1);

  assert.deepEqual(journal(w), ["msg_typed"], "recalled from the durable journal");
  p.release();
  const out = await start;
  assert.deepEqual(w.acceptedIds(out.successorId), [out.messageId, "msg_typed"], "the cancelled firing never reached the conversation");
  assert.deepEqual(p.engine._state.held, {});
  assert.equal(p.engine._runtime.releasing.size, 0);
});

test("cancelled while held, then the box restarts mid-handoff: recovery does not post it", async () => {
  const w = createWorld();
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  let injected = false;
  const e1 = w.build({
    hooks: {
      step: async (n) => {
        if (!injected) {
          injected = true;
          await e1.admitPrompt(firing("bbbb0002"));
        }
        if (w.crashAt === n) throw new Crash(n);
      },
    },
  });
  const r = await readyRecord(w, { engine: e1 });
  w.crashAt = "prepare";
  const started = e1.start(r.id, START_SEND);
  await assert.rejects(started, (e) => e.crash);
  assert.deepEqual(journal(w), ["msg_bbbb0002"], "journalled before the crash");
  assert.equal(await e1.dropHeldForSchedule("bbbb0002"), 1);

  w.crashAt = null;
  const e2 = w.build();
  await e2.recover();
  await settle();
  const succ = e2.get(r.id).successorId;
  assert.ok(!w.acceptedIds(succ).includes("msg_bbbb0002"), "the cancelled firing was posted after the restart");
  assert.ok(!w.acceptedIds("ses_p").includes("msg_bbbb0002"));
});

test("held across a restart, cancelled on the new process: still recalled", async () => {
  const w = createWorld();
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  let injected = false;
  const e1 = w.build({
    hooks: {
      step: async (n) => {
        if (!injected) {
          injected = true;
          await e1.admitPrompt(firing("cccc0003"));
        }
        if (w.crashAt === n) throw new Crash(n);
      },
    },
  });
  const r = await readyRecord(w, { engine: e1 });
  w.crashAt = "prepare";
  await assert.rejects(e1.start(r.id, START_SEND), (e) => e.crash);

  w.crashAt = null;
  const e2 = w.build(); // the new process: the held firing is only on disk
  assert.equal(await e2.dropHeldForSchedule("cccc0003"), 1);
  await e2.recover();
  await settle();
  const succ = e2.get(r.id).successorId;
  assert.ok(!w.acceptedIds(succ).includes("msg_cccc0003"));
  assert.deepEqual(e2._state.held, {});
});

test("a firing merged from two schedules stays held until both are cancelled", async () => {
  const w = standardWorld();
  const r = await readyRecord(w);
  const p = pausedAt(w, "create");
  const start = p.engine.start(r.id, START_SEND);
  await p.reached;
  await p.engine.admitPrompt(firing("aaaa0004", { scheduleIds: ["aaaa0004", "bbbb0004"] }));

  assert.equal(await p.engine.dropHeldForSchedule("aaaa0004"), 0, "B still wants it");
  assert.deepEqual(journal(w), ["msg_aaaa0004"]);
  assert.deepEqual(JSON.parse(w.disk.json).held.ses_p[0].args.scheduleIds, ["bbbb0004"]);

  assert.equal(await p.engine.dropHeldForSchedule("bbbb0004"), 1);
  assert.deepEqual(journal(w), []);
  p.release();
  const out = await start;
  assert.deepEqual(w.acceptedIds(out.successorId), [out.messageId]);
});

test("a held prompt that is not a schedule's (no scheduleIds) is never touched by a cancel", async () => {
  const w = standardWorld();
  const r = await readyRecord(w);
  const p = pausedAt(w, "create");
  const start = p.engine.start(r.id, START_SEND);
  await p.reached;
  await p.engine.admitPrompt({ sessionId: "ses_p", text: "typed", messageID: "msg_typed", origin: "user" });
  assert.equal(await p.engine.dropHeldForSchedule("aaaa0005"), 0);
  assert.deepEqual(journal(w), ["msg_typed"]);
  p.release();
  const out = await start;
  assert.deepEqual(w.acceptedIds(out.successorId), [out.messageId, "msg_typed"]);
});

test("an item already being posted is not recalled (a dispatched turn is never taken back)", async () => {
  const w = standardWorld();
  const r = await readyRecord(w);
  const p = pausedAt(w, "create");
  const start = p.engine.start(r.id, START_SEND);
  await p.reached;
  await p.engine.admitPrompt(firing("aaaa0006"));
  p.engine._state.held.ses_p[0].attempted = true; // the drain has begun posting it
  assert.equal(await p.engine.dropHeldForSchedule("aaaa0006"), 0);
  assert.deepEqual(journal(w), ["msg_aaaa0006"]);
  p.release();
  await start;
});

test("recalling the last held item does not wedge the target: a later admission posts straight away", async () => {
  const w = createWorld();
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  let injected = false;
  const e1 = w.build({
    hooks: {
      step: async (n) => {
        if (!injected) {
          injected = true;
          await e1.admitPrompt(firing("dddd0007"));
        }
        if (w.crashAt === n) throw new Crash(n);
      },
    },
  });
  const r = await readyRecord(w, { engine: e1 });
  w.crashAt = "committed"; // the fence is gone, the held queue is not: the successor is still "releasing"
  await assert.rejects(e1.start(r.id, START_SEND), (e) => e.crash);
  w.crashAt = null;
  const e2 = w.build();
  const succ = e2.get(r.id).successorId;
  assert.ok(e2._runtime.releasing.has(succ), "precondition: the held queue is waiting to be released");
  assert.equal(await e2.dropHeldForSchedule("dddd0007"), 1);
  await settle();
  assert.equal(e2._runtime.releasing.size, 0, "the hold ended with its last item");
  const res = await e2.admitPrompt({ sessionId: succ, text: "later", messageID: "msg_later" });
  assert.equal(res.held, undefined);
  assert.ok(w.acceptedIds(succ).includes("msg_later"));
});
