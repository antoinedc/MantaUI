// What the box learns about refusals, and what it then offers for a refused task. The cases are the shapes of the real ones, with invented names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openFixture } from "../artifactFixture.mjs";
import { planProblems } from "../queryPlan.mjs";
import { createSeatAssigner } from "../../seatAssignment.mjs";
import { createRefusals, SQL, SWEEP_WINDOW_MS } from "./refusals.mjs";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const quiet = { warn() {}, log() {} };

const seat = (seatId, org, over = {}) => ({ seatId, accountId: `acct-${seatId}`, orgId: org, label: seatId, live: false, usable: true, file: `/d/${seatId}/c.json`, credential: {}, ...over });
/** Two seats of one organisation, one of another. */
const TWO_ORGS = () => [seat("orchard-1", "org-orchard"), seat("orchard-2", "org-orchard"), seat("harbor-1", "org-harbor")];
const ORCHARD = "org:org-orchard";
const HARBOR = "org:org-harbor";

async function rig({ seats = TWO_ORGS(), mode = "auto", activeSeatId = null, models = [] } = {}) {
  const r = { t: T0, pct: {}, state: { mode, activeSeatId: activeSeatId ?? seats[0].seatId, seats }, jobs: [], warnings: [] };
  const fx = openFixture({ now: () => r.t });
  r.fx = fx;
  r.seats = createSeatAssigner({
    accounts: { seatStates: async () => structuredClone(r.state) },
    listSeatSnapshots: () => Object.entries(r.pct).map(([seatId, pct]) => ({ provider: "claude", seatId, windows: [{ kind: "session", pct }] })),
    refreshSeatCredentials: async () => ({ ok: true }),
    load: () => null,
    save: async () => {},
    now: () => r.t,
    notePluginSeen: () => {},
    attribution: { record() {} },
    log: quiet,
  });
  r.refusals = createRefusals({ handle: fx.handle, loadJobs: async () => r.jobs, seats: r.seats, otherModels: async () => models, now: () => r.t, log: { warn: (...a) => r.warnings.push(a.join(" ")) } });
  r.change = async (fn) => {
    fn();
    await r.seats.refreshSeatTable();
  };
  let n = 0;
  const items = new Map();
  const itemOf = (name) => items.get(name) ?? items.set(name, fx.addItem({ project: "orchard" })).get(name);
  /** A run of one piece of work and its record. */
  r.run = (item, { status = "failed", seatId = "orchard-1", type = "provider.content-filter", category = "cyber", ...over } = {}) => {
    r.t += 1000;
    const id = `job_${++n}`;
    fx.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", id, itemOf(item), "orchard", "task", "filed", "Audit", status, r.t);
    const job = { id, status, childSessionID: `ses_${id}`, createdAt: r.t, startedAt: r.t, finishedAt: r.t, model: "anthropic/large", ...(status === "failed" ? { failure: { type, provider: "anthropic", seatId, category } } : {}), ...over };
    r.jobs.push(job);
    return job;
  };
  /** A refused run, recorded. */
  r.refuse = async (item, over) => {
    const job = r.run(item, over);
    await r.refusals.jobEnded(job);
    return job;
  };
  /** A run of `item` that was given `seatId`, sent a request and succeeded. */
  r.succeed = async (item, seatId, over = {}) => {
    const job = r.run(item, { status: "done", ...over });
    assert.deepEqual(await r.seats.chooseForTask(job.childSessionID, { provider: "claude", seatId }), { ok: true });
    await r.seats.resolve("claude", job.childSessionID, "ses_chat");
    await r.refusals.jobEnded(job);
    return job;
  };
  r.rows = () => fx.handle.all("SELECT organisation,refused_at IS NOT NULL AS refused,passed_at IS NOT NULL AS passed FROM account_refusal ORDER BY organisation").map((x) => [x.organisation, x.refused, x.passed]);
  r.options = async (task) => (await r.refusals.remediesFor(task)).options.map((o) => o.seatId ?? o.modelID ?? o.kind);
  r.close = () => fx.close();
  return r;
}

test("the seven refusals on one organisation, three of them repeats: the other account is offered, and after a success there the next refusal goes to it", async () => {
  const r = await rig();
  try {
    const items = ["itm_1", "itm_2", "itm_3", "itm_4"];
    let audit;
    for (const item of items) audit = await r.refuse(item);
    for (const item of items.slice(0, 3)) audit = await r.refuse(item);
    assert.deepEqual(r.rows(), [[ORCHARD, 1, 0]]);
    let remedies = await r.refusals.remediesFor(audit);
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "orchard-1", proven: false }, "one more try on the same account: the other one has no success yet");
    assert.deepEqual(remedies.options, [{ kind: "account", provider: "claude", seatId: "harbor-1", label: "harbor-1", proven: false }, { kind: "drop" }]);

    await r.succeed("itm_3", "harbor-1");
    assert.deepEqual(r.rows(), [[HARBOR, 0, 1], [ORCHARD, 1, 0]]);
    remedies = await r.refusals.remediesFor(await r.refuse("itm_9"));
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "harbor-1", proven: true });
    assert.equal(remedies.options[0].proven, true);
    await r.change(() => {
      r.state.seats.push(seat("quarry-1", "org-quarry"), seat("quarry-2", "org-quarry"));
      Object.assign(r.pct, { "harbor-1": 60, "quarry-1": 20, "quarry-2": 5 });
    });
    assert.deepEqual(await r.options(audit), ["harbor-1", "quarry-2", "drop"], "the one known to work first, then one seat per organisation, the least loaded");
    assert.equal(r.seats.assignmentOf("claude", "ses_chat"), null, "no chat was moved");
  } finally { r.close(); }
});

test("an organisation that refused another task is never used by the box, but can still be picked, last; a success there restores it", async () => {
  const r = await rig({ models: [{ providerID: "openai", modelID: "other" }] });
  try {
    await r.refuse("itm_1");
    await r.succeed("itm_1", "harbor-1");
    r.t += 1000;
    await r.refuse("itm_2", { seatId: "harbor-1" });
    const task = await r.refuse("itm_3");
    let remedies = await r.refusals.remediesFor(task);
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "orchard-1", proven: false }, "no longer preferred");
    assert.deepEqual(remedies.options.map((o) => o.seatId ?? o.modelID ?? o.kind), ["other", "harbor-1", "drop"]);
    await r.succeed("itm_3", "harbor-1");
    remedies = await r.refusals.remediesFor(await r.refuse("itm_4"));
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "harbor-1", proven: true });
    assert.deepEqual(remedies.options.map((o) => o.seatId ?? o.modelID ?? o.kind), ["harbor-1", "other", "drop"]);
  } finally { r.close(); }
});

test("each category is its own: a success for one is no approval for the other, and a refusal for one doesn't demote the other", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    await r.succeed("itm_1", "harbor-1");
    r.t += 1000;
    await r.refuse("itm_2", { seatId: "harbor-1", category: "reasoning_extraction" });
    let remedies = await r.refusals.remediesFor(await r.refuse("itm_3"));
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "harbor-1", proven: true });
    remedies = await r.refusals.remediesFor(await r.refuse("itm_4", { category: "reasoning_extraction" }));
    assert.equal(remedies.retry.seatId, "orchard-1");
    assert.equal(remedies.options[0].proven, false);
  } finally { r.close(); }
});

test("a category that couldn't be read is never an approval: the box asks", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1", { category: null });
    await r.succeed("itm_1", "harbor-1");
    const remedies = await r.refusals.remediesFor(await r.refuse("itm_2", { category: null }));
    assert.equal(remedies.retry, null);
    assert.deepEqual(remedies.options.map((o) => [o.seatId ?? o.kind, o.proven ?? null]), [["harbor-1", false], ["drop", null]]);
  } finally { r.close(); }
});

test("an organisation that refused this task is never offered to it, even after another task passed there", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1", { seatId: "harbor-1" });
    const task = await r.refuse("itm_1");
    await r.refuse("itm_2");
    await r.succeed("itm_2", "harbor-1");
    assert.deepEqual(await r.options(task), ["drop"]);
  } finally { r.close(); }
});

test("one organisation only: no account option", async () => {
  const r = await rig({ seats: [seat("orchard-1", "org-orchard"), seat("orchard-2", "org-orchard")] });
  try {
    assert.deepEqual(await r.options(await r.refuse("itm_1")), ["drop"]);
  } finally { r.close(); }
});

test("another account that is signed out or full is not offered, nor retried on", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    await r.succeed("itm_1", "harbor-1");
    const task = await r.refuse("itm_2");
    for (const fn of [() => (r.state.seats[2].usable = false), () => ((r.state.seats[2].usable = true), (r.pct["harbor-1"] = 100))]) {
      await r.change(fn);
      assert.deepEqual(await r.options(task), ["drop"]);
      assert.equal((await r.refusals.remediesFor(task)).retry.seatId, "orchard-1");
    }
  } finally { r.close(); }
});

test("manual mode: the box never retries on another organisation than the active seat's, and only on one that is safe", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    await r.succeed("itm_1", "harbor-1");
    const task = await r.refuse("itm_2");
    await r.change(() => Object.assign(r.state, { mode: "manual", activeSeatId: "orchard-2" }));
    let remedies = await r.refusals.remediesFor(task);
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "orchard-2", proven: false }, "a proven organisation exists, but the user's seat stands");
    assert.equal(remedies.options[0].seatId, "harbor-1", "the user may still pick it");
    await r.change(() => (r.state.activeSeatId = "harbor-1"));
    remedies = await r.refusals.remediesFor(task);
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "harbor-1", proven: true });
    await r.change(() => r.state.seats.push(seat("quarry-1", "org-quarry")));
    await r.change(() => (r.state.activeSeatId = "quarry-1"));
    assert.equal((await r.refusals.remediesFor(task)).retry, null, "never by itself to an account with no success");
  } finally { r.close(); }
});

test("two personal accounts with no organisation are two accounts", async () => {
  const r = await rig({ seats: [seat("first", null), seat("second", null)] });
  try {
    const task = await r.refuse("itm_1", { seatId: "first" });
    assert.deepEqual(await r.options(task), ["second", "drop"]);
    await r.succeed("itm_1", "second");
    assert.deepEqual(r.rows(), [["acct:acct-first", 1, 0], ["acct:acct-second", 0, 1]]);
  } finally { r.close(); }
});

test("a model of another provider that hasn't refused this task comes after the accounts", async () => {
  const r = await rig({ models: [{ providerID: "anthropic", modelID: "small" }, { providerID: "openai", modelID: "other" }, { providerID: "moonshot", modelID: "third" }] });
  try {
    await r.refuse("itm_1", { model: "openai/other", failure: { type: "provider.content-filter", category: "cyber", provider: "openai", seatId: null } });
    assert.deepEqual(await r.options(await r.refuse("itm_1")), ["harbor-1", "third", "drop"]);
  } finally { r.close(); }
});

test("a success counts only when the account provably served it", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    // no request of this run went through any seat
    await r.refusals.jobEnded(r.run("itm_1", { status: "done" }));
    // the session's seat was last used before this round began
    await r.refuse("itm_7");
    const resumed = r.run("itm_7", { status: "done", childSessionID: "ses_resumed" });
    await r.seats.chooseForTask("ses_resumed", { provider: "claude", seatId: "harbor-1" });
    await r.seats.resolve("claude", "ses_resumed");
    await r.refusals.jobEnded({ ...resumed, startedAt: r.t + 1 });
    // it ran on another provider's model, though its session has a seat here
    await r.refuse("itm_2");
    await r.succeed("itm_2", "harbor-1", { model: "openai/other" });
    // it ended waiting for a decision
    await r.refuse("itm_3");
    await r.succeed("itm_3", "harbor-1", { decision: { text: "which?" } });
    // the same organisation is not "elsewhere"
    await r.refuse("itm_4");
    await r.succeed("itm_4", "orchard-2");
    // the refusal is older than a success of the same task
    await r.refuse("itm_5");
    r.run("itm_5", { status: "done" });
    await r.succeed("itm_5", "harbor-1");
    // a chosen run that was served by another organisation in between (manual mode set the box's choice aside)
    await r.refuse("itm_6");
    const moved = r.run("itm_6", { status: "done" });
    await r.seats.chooseForTask(moved.childSessionID, { provider: "claude", seatId: "harbor-1" });
    await r.seats.resolve("claude", moved.childSessionID);
    await r.change(() => Object.assign(r.state, { mode: "manual", activeSeatId: "orchard-1" }));
    await r.seats.resolve("claude", moved.childSessionID);
    r.t += 10;
    await r.change(() => Object.assign(r.state, { mode: "auto" }));
    await r.seats.resolve("claude", moved.childSessionID);
    await r.refusals.jobEnded(moved);
    assert.deepEqual(r.rows(), [[ORCHARD, 1, 0]]);
  } finally { r.close(); }
});

test("a later step that succeeds elsewhere by normal placement is no approval", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    await r.change(() => Object.assign(r.state, { mode: "manual", activeSeatId: "harbor-1" }));
    const step = r.run("itm_1", { status: "done" }); // "fix the typo", on its chat's seat
    await r.seats.resolve("claude", "ses_chat");
    await r.seats.resolve("claude", step.childSessionID, "ses_chat");
    await r.refusals.jobEnded(step);
    assert.deepEqual(r.rows(), [[ORCHARD, 1, 0]]);
    assert.equal(await r.refusals.remediesFor(step), null);
  } finally { r.close(); }
});

test("a success still counts when the chosen run moved between seats of its organisation", async () => {
  const r = await rig({ seats: [seat("orchard-1", "org-orchard"), seat("harbor-1", "org-harbor"), seat("harbor-2", "org-harbor")] });
  try {
    await r.refuse("itm_1");
    const job = r.run("itm_1", { status: "done" });
    await r.seats.chooseForTask(job.childSessionID, { provider: "claude", seatId: "harbor-1" });
    await r.seats.resolve("claude", job.childSessionID);
    await r.change(() => (r.pct["harbor-1"] = 100));
    assert.equal((await r.seats.resolve("claude", job.childSessionID)).seatId, "harbor-2");
    await r.refusals.jobEnded(job);
    assert.deepEqual(r.rows(), [[HARBOR, 0, 1], [ORCHARD, 1, 0]]);
  } finally { r.close(); }
});

test("only typed refusals are recorded; the sweep catches a missed one of the last day", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1", { type: "provider.auth" });
    await r.refuse("itm_2", { type: null, error: "the provider's safeguards blocked this" });
    assert.deepEqual(r.rows(), []);
    r.run("itm_3", { finishedAt: r.t - SWEEP_WINDOW_MS - HOUR });
    await r.refusals.sweep();
    assert.deepEqual(r.rows(), []);
    r.run("itm_4");
    await r.refusals.sweep();
    await r.refusals.sweep();
    assert.deepEqual(r.rows(), [[ORCHARD, 1, 0]]);
  } finally { r.close(); }
});

test("the server records refusals at each task's end and by a sweep", () => {
  const index = readFileSync(new URL("../../index.mjs", import.meta.url), "utf8");
  assert.match(index, /refusalsSink = createRefusals\(/);
  assert.match(index, /refusalsSink\.jobEnded\(job\)/);
  assert.match(index, /startPoller\(\(\) => refusalsSink\.sweep\(\)/);
});

test("the refusal statements are answered from indexes", async () => {
  const r = await rig();
  try {
    const { any, ...statements } = SQL; // "is there any refusal at all" reads the first row
    assert.deepEqual(planProblems(r.fx.handle, statements, { forbid: ["item_run", "account_refusal"] }), []);
  } finally { r.close(); }
});

test("no account is offered for OpenAI, nor while the running Claude plugin can't keep a task on one", async () => {
  const r = await rig({ models: [{ providerID: "google", modelID: "gemini-large" }] });
  try {
    const task = await r.refuse("itm_1");
    const old = createRefusals({ handle: r.fx.handle, loadJobs: async () => r.jobs, seats: r.seats, accountChoices: () => false, now: () => r.t });
    assert.deepEqual(await old.remediesFor(task), { retry: null, options: [{ kind: "drop" }] });
    const openai = r.run("itm_2", { failure: { type: "provider.content-filter", provider: "openai", category: "cyber" }, model: "openai/gpt-large" });
    assert.deepEqual(await r.options(openai), ["gemini-large", "drop"]);
  } finally { r.close(); }
});

test("\"Use {model}\" never offers a model of the company that refused, also when another provider sells it", async () => {
  const r = await rig({ models: [{ providerID: "openrouter", modelID: "anthropic/claude-large" }, { providerID: "openrouter", modelID: "google/gemini-large" }] });
  try {
    assert.deepEqual(await r.options(await r.refuse("itm_1")), ["harbor-1", "google/gemini-large", "drop"]);
  } finally { r.close(); }
});

test("a later refusal of unknown kind cancels that organisation's approval for automatic moves", async () => {
  const r = await rig();
  try {
    await r.refuse("itm_1");
    await r.succeed("itm_1", "harbor-1");
    r.t += 1000;
    await r.refuse("itm_2", { seatId: "harbor-1", category: null });
    const remedies = await r.refusals.remediesFor(await r.refuse("itm_3"));
    assert.deepEqual(remedies.retry, { provider: "claude", seatId: "orchard-1", proven: false });
    assert.equal(remedies.options[0].proven, false);
  } finally { r.close(); }
});

test("a task on another computer: no account of this box is offered, and its refusal says nothing about them", async () => {
  const r = await rig();
  try {
    const job = await r.refuse("itm_1", { place: { on: "machine" } });
    assert.deepEqual(r.rows(), []);
    assert.deepEqual(await r.options(job), ["drop"]);
  } finally { r.close(); }
});

test("the provider that refused is never offered again, also with another company's model", async () => {
  const r = await rig({ models: [{ providerID: "openrouter", modelID: "google/gemini-large" }, { providerID: "openai", modelID: "gpt-large" }] });
  try {
    const task = await r.refuse("itm_1", { model: "openrouter/moonshot/kimi", failure: { type: "provider.content-filter", category: "cyber", provider: "openrouter", seatId: null } });
    assert.deepEqual(await r.options(task), ["gpt-large", "drop"]);
  } finally { r.close(); }
});
