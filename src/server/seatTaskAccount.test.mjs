// A task's own account (failed-tasks spec §7): chosen per task, the chat stays where it is, the task's helpers follow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeatAssigner, OWN_IDLE_TTL_MS, PIN_IDLE_TTL_MS } from "./seatAssignment.mjs";
import { createAccountsRouteHandler } from "./accountsRoute.mjs";

const quiet = { warn() {}, log() {} };
const HOUR = 60 * 60_000;

/** Seats 1–2 belong to org-a, seats 3–4 to org-b. */
const seat = (n) => ({ seatId: `seat-${n}`, accountId: n < 3 ? "acct-a" : "acct-b", orgId: n < 3 ? "org-a" : "org-b", live: false, usable: true, file: `/d/${n}/credentials.json`, credential: {} });

function box({ mode = "auto", activeSeatId = "seat-1" } = {}) {
  const b = { seats: { mode, activeSeatId, seats: [1, 2, 3, 4].map(seat) }, pct: { "seat-1": 5, "seat-2": 20, "seat-3": 30, "seat-4": 40 }, t: 1_000_000, disk: null };
  b.restart = () => {
    b.svc = createSeatAssigner({
      accounts: { seatStates: async () => structuredClone(b.seats) },
      listSeatSnapshots: () => Object.entries(b.pct).map(([seatId, pct]) => ({ provider: "claude", seatId, windows: [{ kind: "session", pct }] })),
      refreshSeatCredentials: async () => ({ ok: true }),
      load: () => (b.disk ? JSON.parse(b.disk) : null),
      save: async (d) => void (b.disk = JSON.stringify(d)),
      now: () => b.t,
      notePluginSeen: () => {},
      attribution: { record() {} },
      log: quiet,
    });
  };
  b.ask = async (sid, parent = null) => (await b.svc.resolve("claude", sid, parent)).seatId;
  b.change = async (fn) => {
    fn();
    await b.svc.refreshSeatTable();
  };
  b.choose = (sid, seatId, byUser = false) => b.svc.chooseForTask(sid, { provider: "claude", seatId, byUser });
  b.restart();
  return b;
}

/** A chat on seat-1 (org-a) whose task has already sent a request, so it shares that seat. */
async function chatAndTask(opts) {
  const b = box(opts);
  assert.equal(await b.ask("ses_chat"), "seat-1");
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-1");
  return b;
}

test("a task given another account runs on it, with its helpers, and the chat stays where it was", async () => {
  const b = await chatAndTask();
  assert.deepEqual(await b.choose("ses_task", "seat-4"), { ok: true });
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-4", "the chosen seat, though seat-3 is less loaded");
  assert.equal(await b.ask("ses_helper", "ses_task"), "seat-4");
  assert.equal(await b.ask("ses_helpers_helper", "ses_helper"), "seat-4");
  assert.equal(await b.ask("ses_chat"), "seat-1");
  assert.equal(await b.ask("ses_other_task", "ses_chat"), "seat-1");
});

test("the choice outlives a restart and hours of idling, and the task stays on the chosen organisation when its seat fills up", async () => {
  const b = await chatAndTask();
  await b.choose("ses_task", "seat-3");
  b.restart();
  b.t += PIN_IDLE_TTL_MS + HOUR;
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-3");
  await b.change(() => (b.pct["seat-3"] = 100));
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-4", "the other seat of that organisation, not the much freer org-a");
  await b.change(() => (b.pct["seat-4"] = 100));
  assert.ok(["seat-3", "seat-4"].includes(await b.ask("ses_task", "ses_chat")), "full is still the chosen organisation");
});

test("with no usable seat left on the chosen organisation the task follows its chat again, until one is back", async () => {
  const b = await chatAndTask();
  await b.choose("ses_task", "seat-3");
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-3");
  await b.change(() => (b.seats.seats[2].usable = b.seats.seats[3].usable = false));
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-1");
  assert.equal(b.svc.assignmentOf("claude", "ses_task").seatId, "seat-1");
  await b.change(() => (b.seats.seats[2].usable = true));
  assert.equal(await b.ask("ses_helper", "ses_task"), "seat-3", "a helper asking first is not led back to the chat");
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-3");
  assert.equal(b.svc.assignmentOf("claude", "ses_task").seatId, "seat-3");
});

test("manual mode: the box can't choose for a task, the user can, and switching to manual sets a box choice aside", async () => {
  const b = await chatAndTask({ mode: "manual" });
  assert.deepEqual(await b.choose("ses_task", "seat-3"), { ok: false, error: "manual" });
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-1");
  assert.deepEqual(await b.choose("ses_task", "seat-4", true), { ok: true });
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-4", "the user's pick, not the less loaded seat-3");
  b.t += 1000;
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-4", "and on the next request too");
  assert.equal(await b.ask("ses_chat"), "seat-1");

  const auto = await chatAndTask();
  await auto.choose("ses_task", "seat-3");
  assert.equal(await auto.ask("ses_task", "ses_chat"), "seat-3");
  await auto.change(() => Object.assign(auto.seats, { mode: "manual", activeSeatId: "seat-2" }));
  assert.equal(await auto.ask("ses_task", "ses_chat"), "seat-2");
});

test("a seat that is unknown, signed out or full can't be chosen, and nothing changes", async () => {
  const b = await chatAndTask();
  await b.change(() => {
    b.seats.seats[2].usable = false;
    b.pct["seat-4"] = 100;
  });
  assert.deepEqual(await b.choose("ses_task", "seat-9"), { ok: false, error: "unknown-seat" });
  assert.deepEqual(await b.choose("ses_task", "seat-3"), { ok: false, error: "unusable" });
  assert.deepEqual(await b.choose("ses_task", "seat-4"), { ok: false, error: "full" });
  assert.equal(b.svc.ownsAccount("ses_task"), false);
  assert.equal(await b.ask("ses_task", "ses_chat"), "seat-1");
});

test("a limit reported by a task with its own account marks its seat, not the chat's", async () => {
  const b = await chatAndTask();
  await b.choose("ses_task", "seat-3");
  await b.ask("ses_task", "ses_chat");
  let answer;
  const handle = createAccountsRouteHandler({
    seatAssigner: b.svc,
    readJson: async () => ({ provider: "claude", sessionID: "ses_task", parentSessionID: "ses_chat" }),
    respondJson: (_res, _status, body) => (answer = body),
  });
  await handle({ method: "POST", socket: { remoteAddress: "127.0.0.1" }, headers: {} }, {}, new URL("http://box/api/accounts/limit"));
  assert.equal(answer.seatId, "seat-4");
  assert.equal(b.svc.conversationSeatFull("claude", "ses_chat"), false);
});

test("a choice nobody has used for 30 days is forgotten", async () => {
  const b = await chatAndTask();
  await b.choose("ses_task", "seat-3");
  b.t += OWN_IDLE_TTL_MS + HOUR;
  b.restart();
  assert.equal(b.svc.ownsAccount("ses_task"), false);
});
