// A handoff successor starts on its predecessor's organisation, and a chat back
// after idling returns to its last one: the REAL handoff
// engine (over its fake opencode/tmux) wired to the REAL seat assigner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeatAssigner } from "./seatAssignment.mjs";
import { FULL_BODY, createWorld, readyRecord, settle } from "./handoff/testWorld.mjs";

const HOUR = 60 * 60_000;
const quiet = { warn() {}, log() {} };

/** Seats 1–2 belong to org-a, seats 3–4 to org-b. */
const seat = (n) => ({
  seatId: `seat-${n}`,
  accountId: n < 3 ? "acct-a" : "acct-b",
  orgId: n < 3 ? "org-a" : "org-b",
  live: false,
  usable: true,
  file: `/d/${n}/credentials.json`,
  credential: {},
});

/** A box: one handoff world, one seat assigner over its own "disk"; `restart()` rebuilds both from disk. */
function box() {
  const b = {
    w: createWorld(),
    seats: { mode: "auto", activeSeatId: "seat-1", seats: [1, 2, 3, 4].map(seat) },
    pct: {},
    t: 1_000_000,
    disk: null,
    onStep: null,
  };
  /** 5h load per seat number; `providerPct` for both providers. */
  b.load = (...pct) => (b.pct = Object.fromEntries(pct.map((p, i) => [`seat-${i + 1}`, p])));
  b.restart = () => {
    b.seatSvc = createSeatAssigner({
      accounts: { seatStates: async () => structuredClone(b.seats) },
      listSeatSnapshots: () => ["claude", "codex"].flatMap((provider) => Object.entries(b.pct).map(([seatId, pct]) => ({ provider, seatId, windows: [{ kind: "session", pct }] }))),
      refreshSeatCredentials: async () => ({ ok: true }),
      load: () => (b.disk ? JSON.parse(b.disk) : null),
      save: async (d) => void (b.disk = JSON.stringify(d)),
      now: () => b.t,
      notePluginSeen: () => {},
      attribution: { record() {} },
      log: quiet,
    });
    b.engine = b.w.build({ inheritSeat: (pred, succ) => b.seatSvc.inherit(pred, succ), hooks: { step: async (name) => b.onStep?.(name) } });
  };
  /** The seat a request of this conversation is served from. */
  b.ask = async (sid, { provider = "claude", parent = null } = {}) => (await b.seatSvc.resolve(provider, sid, parent)).seatId;
  /** Change something on the seats and let the table see it. */
  b.change = async (fn) => {
    fn();
    await b.seatSvc.refreshSeatTable();
  };
  b.handoff = async (sid, { how = "clear", disposition = "send" } = {}) => {
    const card = await readyRecord(b.w, { sessionId: sid, engine: b.engine });
    const done = await b.engine.start(card.id, { how, disposition });
    assert.equal(done.state, "committed");
    return done.successorId;
  };
  b.w.addSession("ses_p");
  b.w.addWindow("proj", 3, "work", "ses_p");
  b.restart();
  return b;
}

/** `ses_p` on seat-1 (org-a), after which org-b is by far the least loaded. */
async function onOrgA() {
  const b = box();
  b.load(5, 20, 30, 30);
  assert.equal(await b.ask("ses_p"), "seat-1");
  b.load(60, 65, 5, 10);
  return b;
}

test("the successor keeps the predecessor's own seat, and its sub-agents follow", async () => {
  const b = await onOrgA();
  const succ = await b.handoff("ses_p");
  assert.equal(await b.ask(succ), "seat-1");
  assert.equal(await b.ask("ses_kid", { parent: succ }), "seat-1");
});

test("a request sent the moment the successor exists already lands on the organisation", async () => {
  const b = await onOrgA();
  let first = null;
  b.onStep = async (name) => {
    if (name === "create") first = await b.ask("ses_new2");
  };
  const succ = await b.handoff("ses_p");
  assert.equal(succ, "ses_new2");
  assert.equal(first, "seat-1");
});

test("a full predecessor seat: another seat of the same organisation", async () => {
  const b = await onOrgA();
  b.load(100, 90, 5, 10);
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-2");
});

test("an unusable predecessor seat: another seat of the same organisation", async () => {
  const b = await onOrgA();
  await b.change(() => (b.seats.seats[0].usable = false));
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-2");
});

test("a removed predecessor seat: another seat of the same organisation", async () => {
  const b = await onOrgA();
  await b.change(() => b.seats.seats.shift());
  b.seatSvc.forgetSeat("claude", "seat-1");
  await b.seatSvc.refreshSeatTable();
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-2");
});

test("no seat of the organisation can serve: the normal choice across all", async () => {
  const b = await onOrgA();
  b.load(100, 100, 5, 10);
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-3");
});

test("a manual cross-organisation move survives two handoffs", async () => {
  const b = await onOrgA();
  await b.change(() => Object.assign(b.seats, { mode: "manual", activeSeatId: "seat-3" }));
  assert.equal(await b.ask("ses_p"), "seat-3");
  await b.change(() => (b.seats.mode = "auto"));
  b.load(5, 10, 60, 65);
  const second = await b.handoff("ses_p");
  assert.equal(await b.ask(second), "seat-3");
  const third = await b.handoff(second);
  assert.equal(await b.ask(third), "seat-3");
});

test("a chain whose middle successor never sent anything still carries the organisation", async () => {
  const b = await onOrgA();
  const second = await b.handoff("ses_p", { disposition: "draft" });
  const third = await b.handoff(second);
  assert.equal(await b.ask(third), "seat-1");
});

test("a restart between the handoff and the successor's first request", async () => {
  const b = await onOrgA();
  const succ = await b.handoff("ses_p", { disposition: "draft" });
  b.restart(); // nothing flushed by hand: the handoff itself saved it
  assert.equal(await b.ask(succ), "seat-1");
});

test("a predecessor idle for hours, and a successor first used hours later, keep the organisation — across restarts", async () => {
  const b = await onOrgA();
  await b.seatSvc.flush(); // the shutdown flush
  b.t += 7 * HOUR;
  b.restart(); // loading drops the idle pin
  const succ = await b.handoff("ses_p", { disposition: "draft" });
  b.t += 30 * HOUR;
  b.restart();
  assert.equal(await b.ask(succ), "seat-1");
});

test("a new-session handoff (a branch) starts on the organisation too", async () => {
  const b = await onOrgA();
  assert.equal(await b.ask(await b.handoff("ses_p", { how: "new-session" })), "seat-1");
});

test("a brand-new conversation is placed as before", async () => {
  const b = await onOrgA();
  await b.handoff("ses_p");
  assert.equal(await b.ask("ses_other"), "seat-3");
});

/** Seven idle hours with the cleanup really run: saved, then loaded again. */
async function idle(b) {
  await b.seatSvc.flush();
  b.t += 7 * HOUR;
  b.restart();
}

test("back after the idle cleanup: the normal choice, within the last organisation", async () => {
  const b = await onOrgA();
  await idle(b);
  b.load(60, 20, 5, 10);
  assert.equal(await b.ask("ses_p"), "seat-2", "load is spread inside org-a");
});

test("back after idling, before any cleanup ran: the same", async () => {
  const b = await onOrgA();
  b.t += 7 * HOUR;
  b.load(60, 20, 5, 10);
  assert.equal(await b.ask("ses_p"), "seat-2");
});

test("back after idling with no seat of the organisation usable: any seat", async () => {
  const b = await onOrgA();
  await idle(b);
  b.load(100, 100, 5, 10);
  assert.equal(await b.ask("ses_p"), "seat-3");
});

test("after an automatic cross-organisation move, the new organisation is the last one", async () => {
  const b = await onOrgA();
  b.load(100, 100, 5, 10);
  assert.equal(await b.ask("ses_p"), "seat-3");
  await idle(b);
  b.load(5, 10, 60, 30);
  assert.equal(await b.ask("ses_p"), "seat-4");
});

test("an idle chat that writes its own handoff summary: it and its successor stay on the organisation", async () => {
  const b = await onOrgA();
  await idle(b);
  let writer = null;
  b.w.generateText = async (sid) => {
    writer = await b.ask(sid); // the summary is a model request of the chat itself
    return FULL_BODY;
  };
  const card = await b.engine.create({ sessionId: "ses_p", trigger: "user" });
  await settle();
  const done = await b.engine.start(card.id, { how: "clear", disposition: "send" });
  assert.equal(writer, "seat-1");
  assert.equal(await b.ask(done.successorId), "seat-1");
});

test("through the cleanup, a successor keeps the exact seat and an idle chat only the organisation", async () => {
  const b = box();
  b.load(5, 20, 30, 30);
  assert.equal(await b.ask("ses_p"), "seat-1");
  assert.equal(await b.ask("ses_q"), "seat-1");
  await idle(b);
  const succ = await b.handoff("ses_p", { disposition: "draft" });
  await idle(b);
  b.load(60, 20, 5, 10);
  assert.equal(await b.ask(succ), "seat-1");
  assert.equal(await b.ask("ses_q"), "seat-2");
});

/** seat-1 is removed and its number goes to a new, idle seat of org-b. */
async function reuseSeat1(b) {
  await b.change(() => b.seats.seats.shift());
  b.seatSvc.forgetSeat("claude", "seat-1");
  await b.change(() => b.seats.seats.unshift({ ...seat(1), accountId: "acct-b", orgId: "org-b" }));
  b.load(5, 60, 30, 30);
}

test("a removed seat's number reused by another organisation is not the remembered seat", async () => {
  const b = await onOrgA();
  await reuseSeat1(b);
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-2");
});

test("a seat saved before organisations were stored gets one on its next request", async () => {
  const b = box();
  b.disk = JSON.stringify({ providers: { claude: { ses_p: { seatId: "seat-1", assignedAt: b.t, lastUsedAt: b.t } } } });
  b.restart();
  assert.equal(await b.ask("ses_p"), "seat-1");
  await reuseSeat1(b);
  assert.equal(await b.ask(await b.handoff("ses_p")), "seat-2");
});

test("failing to record the predecessor's seat does not fail the handoff", async () => {
  const b = await onOrgA();
  const warned = [];
  b.engine = b.w.build({
    inheritSeat: async () => {
      throw new Error("seat store broken");
    },
    warn: (...a) => warned.push(a.join(" ")),
  });
  await b.handoff("ses_p");
  assert.ok(warned.some((line) => /seat store broken/.test(line)));
});

test("a second provider inherits its own predecessor seat", async () => {
  const b = box();
  b.load(30, 30, 30, 5);
  assert.equal(await b.ask("ses_p", { provider: "codex" }), "seat-4");
  b.load(5, 10, 60, 65);
  const succ = await b.handoff("ses_p");
  assert.equal(await b.ask(succ, { provider: "codex" }), "seat-4");
  assert.equal(await b.ask(succ), "seat-1", "the other provider had nothing to inherit");
});

test("a chat idle on organisation A comes back on the seat of organisation B that manual mode was set to meanwhile", async () => {
  const b = await onOrgA();
  b.t += 7 * HOUR;
  await b.change(() => Object.assign(b.seats, { mode: "manual", activeSeatId: "seat-3" }));
  assert.equal(await b.ask("ses_p"), "seat-3");
});
