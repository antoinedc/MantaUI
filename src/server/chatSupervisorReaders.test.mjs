// What the chat supervisor reads from the box's stores (spec step 5 §4.C "work in flight"): the readers, with fake stores.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createPendingWork, createIsSupervised, createCandidates, createLimitFor } from "./chatSupervisorReaders.mjs";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const job = (id, extra = {}) => ({ id, parentSessionID: "ses_lead", status: "running", completionOwner: "manta", title: id, ...extra });
const done = (id, at, extra = {}) => job(id, { status: "done", finishedAt: at, completionDelivery: "delivered", ...extra });

function readers({ jobs = [], schedules = [], items = 0, chain = ["ses_lead"], manta = null, itemChats = {} } = {}) {
  const seen = { itemsAsked: [] };
  const completionOwnerOf = (j) => j.completionOwner ?? "manta";
  const pendingWork = createPendingWork({
    loadJobs: async () => jobs,
    listSchedules: async (ids) => schedules.filter((s) => ids.includes(s.sessionID)),
    chainOf: () => chain,
    completionOwnerOf,
    titleOf: (j) => j.title,
    trackerItems: async (project, sid) => (seen.itemsAsked.push([project, sid]), items),
    now: () => NOW,
  });
  const candidates = createCandidates({ loadJobs: async () => jobs, listSchedules: async () => schedules, completionOwnerOf, mantaConversation: async () => manta, mantaItemChats: async () => itemChats, liveEnd: (s) => s, now: () => NOW });
  return { pendingWork, candidates, seen };
}
const ASK = { kind: "project", project: "envie", since: NOW - 6 * HOUR };

describe("pendingWork", () => {
  test("running and queued tasks of the chat, and results that finished since its last normal turn", async () => {
    const { pendingWork } = readers({ jobs: [job("build"), job("next", { status: "queued" }), done("owner review", NOW - HOUR), done("old", NOW - 7 * HOUR), done("elsewhere", NOW - HOUR, { parentSessionID: "ses_other" })] });
    assert.deepEqual(await pendingWork("ses_lead", ASK), { running: ["build"], queued: ["next"], results: ["owner review"], schedules: 0, items: 0 });
  });
  test("a result still being delivered counts; one nobody is told of, one superseded, a session merely observed and a task opencode reports do not", async () => {
    const { pendingWork } = readers({
      jobs: [
        done("being delivered", NOW - HOUR, { completionDelivery: "pending" }),
        done("silent routine", NOW - HOUR, { completionDelivery: "not-needed" }),
        done("withheld", NOW - HOUR, { completionDelivery: "withheld" }),
        done("replaced", NOW - HOUR, { supersededBy: "job_2" }),
        done("observed", NOW - HOUR, { origin: "observed" }),
        done("opencode's", NOW - HOUR, { completionOwner: "opencode" }),
      ],
    });
    assert.deepEqual((await pendingWork("ses_lead", ASK)).results, ["being delivered"]);
  });
  test("a result older than a day is never waiting, whatever the last normal turn was", async () => {
    const { pendingWork } = readers({ jobs: [done("ancient", NOW - 30 * HOUR)] });
    assert.deepEqual((await pendingWork("ses_lead", { ...ASK, since: NOW - 40 * HOUR })).results, []);
  });
  test("tasks of an earlier part of the chat's handoff chain count; check-ins of the chat count unless disabled", async () => {
    const { pendingWork } = readers({ chain: ["ses_lead", "ses_before"], jobs: [job("a", { parentSessionID: "ses_before" })], schedules: [{ sessionID: "ses_before" }, { sessionID: "ses_lead", disabled: true }, { sessionID: "ses_lead" }, { sessionID: "ses_other" }] });
    const w = await pendingWork("ses_lead", ASK);
    assert.deepEqual([w.running, w.schedules], [["a"], 2]);
  });
  test("tracker items are asked about only for a project's chat; Manta's own conversation has none", async () => {
    const r = readers({ items: 3 });
    assert.equal((await r.pendingWork("ses_lead", ASK)).items, 3);
    assert.deepEqual(r.seen.itemsAsked, [["envie", "ses_lead"]]);
    assert.equal((await r.pendingWork("ses_lead", { kind: "manta", project: null, since: 0 })).items, 0);
    assert.equal((await r.pendingWork("ses_lead", { kind: "project", project: null, since: 0 })).items, 0);
    assert.equal(r.seen.itemsAsked.length, 1);
  });
  test("a job store that can't be read is an error, never an empty answer", async () => {
    const pw = createPendingWork({ loadJobs: async () => { throw new Error("store down"); }, listSchedules: async () => [], chainOf: () => [], completionOwnerOf: () => "manta", titleOf: (j) => j.id });
    await assert.rejects(pw("ses_lead", ASK), /store down/);
  });
});

describe("candidates", () => {
  test("parents of open or unread work, chats with check-ins, Manta's conversation and the lead chats of projects with items on a Manta step; once each", async () => {
    const { candidates } = readers({
      jobs: [job("running", { parentSessionID: "ses_a" }), job("queued", { parentSessionID: "ses_b", status: "queued" }), done("unread", NOW - HOUR, { parentSessionID: "ses_c" }), done("read", NOW - HOUR, { parentSessionID: "ses_d", completionDelivery: "not-needed" }), done("long ago", NOW - 30 * HOUR, { parentSessionID: "ses_e" }), done("seen", NOW - HOUR, { parentSessionID: "ses_a" })],
      schedules: [{ sessionID: "ses_f" }, { sessionID: "ses_g", disabled: true }],
      manta: "ses_manta",
      itemChats: { envie: "ses_h" },
    });
    assert.deepEqual((await candidates()).sort(), ["ses_a", "ses_b", "ses_c", "ses_f", "ses_h", "ses_manta"]);
  });
});

describe("limitFor", () => {
  const limitFor = (over = {}) => createLimitFor({ modelOfSession: () => ({ adapterId: "codex", model: "gpt-6.2-sol" }), seatOf: () => "seat1", classifyLimit: () => ({ kind: "refusal" }), limitOf: (a, seat, model) => ({ limited: true, label: "Codex", resetsAt: 42, a, seat, model }), ...over });
  test("the chat's own plan, when the failure is a plan limit and the shared fact knows the reset", () => {
    const l = limitFor()("ses_lead", { name: "ApiError", data: { message: "The usage limit has been reached" } });
    assert.deepEqual([l.limited, l.resetsAt, l.a, l.seat, l.model], [true, 42, "codex", "seat1", "gpt-6.2-sol"]);
  });
  test("null when the error is not a plan limit (a stall on a limited provider), the plan has room, or the chat's provider was never seen", () => {
    assert.equal(limitFor({ classifyLimit: () => null })("s", {}), null);
    assert.equal(limitFor({ limitOf: () => ({ limited: false }) })("s", {}), null);
    assert.equal(limitFor({ modelOfSession: () => null })("s", {}), null);
  });
});

test("the supervisor leaves the sessions of tasks and routine runs alone", async () => {
  const supervised = createIsSupervised({
    isSupervised: async () => ({ kind: "project", project: "envie" }),
    loadJobs: async () => [{ childSessionID: "ses_task", origin: "delegate" }, { childSessionID: "ses_adopted", origin: "observed" }],
    isRunSession: async (sid) => sid === "ses_run",
  });
  assert.equal(await supervised("ses_task"), null);
  assert.equal(await supervised("ses_run"), null);
  assert.deepEqual(await supervised("ses_lead"), { kind: "project", project: "envie" });
  assert.deepEqual(await supervised("ses_adopted"), { kind: "project", project: "envie" });
});

test("an open side-chat line is work in flight; one with an open question says so", async () => {
  let open = { title: "Gift cards", asking: false };
  const pendingWork = createPendingWork({ loadJobs: async () => [], listSchedules: async () => [], chainOf: () => [], completionOwnerOf: () => "manta", titleOf: (j) => j.title, openLine: async () => open });
  const read = () => pendingWork("ses_side", { kind: "side", project: "envie", since: 0 });
  assert.deepEqual((await read()).lines, ["Gift cards"]);
  open = { title: "Gift cards", asking: true };
  assert.equal((await read()).asking, true);
  open = null;
  assert.equal((await read()).lines, undefined);
});
