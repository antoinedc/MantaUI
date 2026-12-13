import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  validateCron,
  cronMatches,
  minuteKey,
  cronForInstant,
  isJobFireable,
  firstCronMatchAtOrAfter,
  createJob,
  createScheduler,
  listJobs,
} from "./schedule.mjs";

// ----------------------------------------------------------------------------
// validateCron
// ----------------------------------------------------------------------------

test("validateCron accepts standard 5-field expressions", () => {
  for (const ok of [
    "*/5 * * * *",
    "0 * * * *",
    "7 * * * *",
    "0 9 * * *",
    "0 9 * * 1-5",
    "30 14 15 3 *",
    "0,15,30,45 * * * *",
    "0 0 * * 7", // sunday as 7
  ]) {
    assert.equal(validateCron(ok).valid, true, `${ok} should be valid`);
  }
});

test("validateCron rejects malformed expressions", () => {
  for (const bad of [
    "* * * *", // 4 fields
    "* * * * * *", // 6 fields
    "60 * * * *", // minute out of range
    "* 24 * * *", // hour out of range
    "* * 0 * *", // dom < 1
    "* * * 13 *", // month > 12
    "* * * * 8", // dow > 7
    "*/0 * * * *", // zero step
    "5-2 * * * *", // inverted range
    "abc * * * *", // non-numeric
  ]) {
    assert.equal(validateCron(bad).valid, false, `${bad} should be invalid`);
  }
});

test("validateCron rejects non-strings", () => {
  assert.equal(validateCron(null).valid, false);
  assert.equal(validateCron(42).valid, false);
});

// ----------------------------------------------------------------------------
// cronMatches — uses LOCAL time
// ----------------------------------------------------------------------------

// Build a local-time Date. (new Date(y, mIdx, d, h, min) is local.)
function localDate(y, m, d, h, min) {
  return new Date(y, m - 1, d, h, min, 0, 0);
}

test("cronMatches wildcard matches everything", () => {
  assert.equal(cronMatches("* * * * *", localDate(2026, 6, 20, 15, 5)), true);
});

test("cronMatches step on minutes", () => {
  const expr = "*/5 * * * *";
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 15, 0)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 15, 5)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 15, 3)), false);
});

test("cronMatches single minute+hour", () => {
  const expr = "30 9 * * *";
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 9, 30)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 9, 31)), false);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 10, 30)), false);
});

test("cronMatches comma list", () => {
  const expr = "0,15,30,45 * * * *";
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 1, 15)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 1, 45)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 1, 20)), false);
});

test("cronMatches weekday range (Mon-Fri at 9am)", () => {
  const expr = "0 9 * * 1-5";
  // 2026-06-22 is a Monday
  assert.equal(cronMatches(expr, localDate(2026, 6, 22, 9, 0)), true);
  // 2026-06-20 is a Saturday
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 9, 0)), false);
});

test("cronMatches Sunday as 0 or 7", () => {
  // 2026-06-21 is a Sunday
  assert.equal(cronMatches("0 0 * * 0", localDate(2026, 6, 21, 0, 0)), true);
  assert.equal(cronMatches("0 0 * * 7", localDate(2026, 6, 21, 0, 0)), true);
});

test("cronMatches vixie DOM/DOW either-match semantics", () => {
  // Both DOM and DOW restricted → match if EITHER matches.
  // "0 0 13 * 5" = midnight on the 13th OR any Friday.
  const expr = "0 0 13 * 5";
  // 2026-06-13 is a Saturday → matches via DOM (13).
  assert.equal(cronMatches(expr, localDate(2026, 6, 13, 0, 0)), true);
  // 2026-06-19 is a Friday → matches via DOW (5).
  assert.equal(cronMatches(expr, localDate(2026, 6, 19, 0, 0)), true);
  // 2026-06-20 is a Saturday, not the 13th → no match.
  assert.equal(cronMatches(expr, localDate(2026, 6, 20, 0, 0)), false);
});

test("cronMatches DOM-only restriction ignores weekday", () => {
  const expr = "0 0 15 * *";
  assert.equal(cronMatches(expr, localDate(2026, 6, 15, 0, 0)), true);
  assert.equal(cronMatches(expr, localDate(2026, 6, 16, 0, 0)), false);
});

test("cronMatches returns false for malformed expr (no throw)", () => {
  assert.equal(cronMatches("garbage", localDate(2026, 6, 20, 0, 0)), false);
  assert.equal(cronMatches("* * * *", localDate(2026, 6, 20, 0, 0)), false);
});

// ----------------------------------------------------------------------------
// minuteKey
// ----------------------------------------------------------------------------

test("minuteKey is stable per-minute local key", () => {
  assert.equal(minuteKey(localDate(2026, 6, 20, 15, 5)), "2026-06-20T15:05");
  assert.equal(minuteKey(localDate(2026, 1, 2, 3, 4)), "2026-01-02T03:04");
});

// ----------------------------------------------------------------------------
// cronForInstant — a 5-field one-shot cron for a local instant
// ----------------------------------------------------------------------------

test("cronForInstant renders M H D MO * from a local date", () => {
  assert.equal(cronForInstant(localDate(2026, 8, 18, 9, 1)), "01 09 18 8 *");
});

test("cronForInstant handles a December date (month off-by-one)", () => {
  // JS getMonth() is 0-11; cron months are 1-12. December = getMonth() 11 → "12".
  assert.equal(cronForInstant(localDate(2026, 12, 31, 23, 59)), "59 23 31 12 *");
});

test("cronForInstant output matches cronMatches at that instant", () => {
  const when = localDate(2026, 8, 18, 9, 1);
  assert.equal(cronMatches(cronForInstant(when), when), true);
  assert.equal(cronMatches(cronForInstant(when), localDate(2026, 8, 18, 9, 2)), false);
});

// ----------------------------------------------------------------------------
// createJob — kind field (BET-739)
// ----------------------------------------------------------------------------

test("createJob defaults kind to prompt and stores it on the job", async () => {
  const { ok, job } = await createJob(
    { cron: "0 9 * * *", prompt: "check the deploy", recurring: false, sessionID: "ses_x" },
    { load: async () => [], save: async () => {} }, // never touch the live store
  );
  assert.equal(ok, true);
  assert.equal(job.kind, "prompt");
});

test("createJob accepts kind notify", async () => {
  const { ok, job } = await createJob(
    { cron: "1 9 * * *", prompt: "reset happened", recurring: false, sessionID: "ses_x", kind: "notify" },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(ok, true);
  assert.equal(job.kind, "notify");
});

test("createJob rejects an unknown kind", async () => {
  const res = await createJob(
    { cron: "1 9 * * *", prompt: "x", recurring: false, sessionID: "ses_x", kind: "bogus" },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /kind/);
});

// ----------------------------------------------------------------------------
// createJob — fireAt (BET-777: render the cron on the box)
// ----------------------------------------------------------------------------

test("createJob derives cron from fireAt on the box and stores no fireAt key", async () => {
  // An unambiguous absolute instant (epoch ms). The renderer sends this; the
  // box renders the cron in ITS local timezone.
  const fireAt = Date.UTC(2026, 7, 13, 16, 0); // 2026-08-13T16:00:00Z
  let saved = null;
  const { ok, job } = await createJob(
    { fireAt, prompt: "remind me", recurring: false, sessionID: "ses_x" },
    {
      load: async () => [],
      save: async (jobs) => {
        saved = jobs;
      },
    },
  );
  assert.equal(ok, true);
  assert.equal(job.cron, cronForInstant(new Date(fireAt)));
  assert.equal("fireAt" in job, false);
  assert.equal("fireAt" in saved[0], false);
});

test("createJob's derived cron round-trips through cronMatches at that instant", async () => {
  const fireAt = Date.UTC(2026, 11, 31, 23, 59); // December → month off-by-one
  const { ok, job } = await createJob(
    { fireAt, prompt: "reset", recurring: false, sessionID: "ses_x" },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(ok, true);
  assert.equal(cronMatches(job.cron, new Date(fireAt)), true);
});

test("createJob rejects a non-finite fireAt and persists nothing", async () => {
  const saved = [];
  for (const bad of [NaN, Infinity, "123"]) {
    const res = await createJob(
      { fireAt: bad, prompt: "x", recurring: false, sessionID: "ses_x" },
      {
        load: async () => [],
        save: async (jobs) => saved.push(jobs),
      },
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /fireAt/);
  }
  assert.equal(saved.length, 0);
});

test("createJob's existing cron-string path still works unchanged", async () => {
  const { ok, job } = await createJob(
    { cron: "0 9 * * *", prompt: "check", recurring: false, sessionID: "ses_x" },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(ok, true);
  assert.equal(job.cron, "0 9 * * *");
  assert.equal("fireAt" in job, false);
});

// ----------------------------------------------------------------------------
// createScheduler.tick — kind branching (BET-739)
// ----------------------------------------------------------------------------

// Harness that records BOTH delivery paths so a test can assert which one ran.
function branchHarness(initialJobs, fixedNow) {
  let jobs = initialJobs.map((j) => ({ ...j }));
  const promptSent = [];
  const notifySent = [];
  const deps = {
    load: async () => jobs.map((j) => ({ ...j })),
    save: async (next) => {
      jobs = next.map((j) => ({ ...j }));
    },
    sendPrompt: async (args) => promptSent.push(args),
    fireNotify: async (args) => notifySent.push(args),
    now: () => fixedNow,
    publish: () => {},
  };
  return {
    deps,
    promptSent,
    notifySent,
    get jobs() {
      return jobs;
    },
  };
}

test("tick fires a kind:notify job via fireNotify and NOT sendPrompt", async () => {
  const now = localDate(2026, 8, 18, 9, 1);
  const notifyJob = { ...baseJob, id: "notify1", cron: "1 9 18 8 *", recurring: false, kind: "notify" };
  const h = branchHarness([notifyJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.promptSent.length, 0);
  assert.equal(h.notifySent.length, 1);
  assert.deepEqual(h.notifySent[0], {
    message: "check the deploy",
    urgent: true,
    sessionID: "ses_abc",
  });
  // one-shot removed after firing
  assert.equal(h.jobs.length, 0);
});

test("tick fires a job with no kind as prompt (regression for legacy store jobs)", async () => {
  const now = localDate(2026, 8, 18, 9, 1);
  const legacy = { ...baseJob, id: "legacy1", cron: "1 9 18 8 *", recurring: false }; // no `kind`
  const h = branchHarness([legacy], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.promptSent.length, 1);
  assert.deepEqual(h.promptSent[0], {
    sessionId: "ses_abc",
    text: "check the deploy",
    coalesceKey: "sched:legacy1",
    origin: "schedule",
    sourceRef: "legacy1",
    eventKey: "legacy1:0:2026-08-18T09:01",
    schedule: { id: "legacy1", createdAt: 0, minute: "2026-08-18T09:01", recurring: false },
  });
  assert.equal(h.notifySent.length, 0);
});

test("tick defaults a kind:prompt job to sendPrompt (explicit prompt kind)", async () => {
  const now = localDate(2026, 8, 18, 9, 1);
  const promptJob = { ...baseJob, id: "prompt1", cron: "1 9 18 8 *", recurring: false, kind: "prompt" };
  const h = branchHarness([promptJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.promptSent.length, 1);
  assert.equal(h.notifySent.length, 0);
});

// ----------------------------------------------------------------------------
// createScheduler.tick — fire / dedup / one-shot / recurring / persist
// ----------------------------------------------------------------------------

// In-memory store + sendPrompt spy harness.
function harness(initialJobs, fixedNow) {
  let jobs = initialJobs.map((j) => ({ ...j }));
  const sent = [];
  const published = [];
  const deps = {
    load: async () => jobs.map((j) => ({ ...j })),
    save: async (next) => {
      jobs = next.map((j) => ({ ...j }));
    },
    sendPrompt: async (args) => {
      sent.push(args);
    },
    now: () => fixedNow,
    publish: (evt) => published.push(evt),
  };
  return {
    deps,
    sent,
    published,
    get jobs() {
      return jobs;
    },
  };
}

const baseJob = {
  id: "job1",
  cron: "*/5 * * * *",
  prompt: "check the deploy",
  recurring: true,
  label: "",
  sessionID: "ses_abc",
  directory: "",
  createdAt: 0,
  lastFiredMinute: null,
};

test("tick fires a due recurring job and stamps lastFiredMinute", async () => {
  const now = localDate(2026, 6, 20, 15, 5); // matches */5
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    sessionId: "ses_abc",
    text: "check the deploy",
    coalesceKey: "sched:job1",
    origin: "schedule",
    sourceRef: "job1",
    eventKey: "job1:0:2026-06-20T15:05",
    schedule: { id: "job1", createdAt: 0, minute: "2026-06-20T15:05", recurring: true },
  });
  assert.equal(h.jobs.length, 1, "recurring job survives");
  assert.equal(h.jobs[0].lastFiredMinute, "2026-06-20T15:05");
});

test("fired prompt carries coalesceKey sched:<jobId>", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent[0].coalesceKey, "sched:job1");
});

test("every firing minute delivers again (the same text never dedupes recurring fires)", async () => {
  const now = localDate(2026, 6, 20, 15, 5); // matches */5
  const h = harness([{ ...baseJob, lastFiredMinute: "2026-06-20T15:00" }], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 1);
  // Advance one firing interval: same job, same prompt text — it fires again.
  const next = localDate(2026, 6, 20, 15, 10);
  h.deps.now = () => next;
  h.deps.load = async () => h.jobs.map((j) => ({ ...j }));
  const { tick: tick2 } = createScheduler(h.deps);
  await tick2();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].text, h.sent[0].text, "identical text, delivered again");
});

test("tick does NOT fire a job that isn't due this minute", async () => {
  const now = localDate(2026, 6, 20, 15, 3); // not a */5 minute
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 0);
});

test("tick does NOT double-fire within the same minute", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick(); // fires, stamps lastFiredMinute=...15:05
  await tick(); // same minute → guard prevents re-fire
  assert.equal(h.sent.length, 1);
});

test("tick deletes a one-shot job after firing", async () => {
  const now = localDate(2026, 6, 20, 15, 0);
  const oneShot = { ...baseJob, id: "once1", cron: "0 15 * * *", recurring: false };
  const h = harness([oneShot], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.jobs.length, 0, "one-shot removed after firing");
});

test("tick publishes schedule.updated for fired sessions", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.published.length, 1);
  assert.equal(h.published[0].kind, "schedule.updated");
  assert.equal(h.published[0].payload.sessionID, "ses_abc");
});

test("a firing whose intake threw is OWED: the job keeps it under the original minute and offers it again", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  h.deps.sendPrompt = async () => {
    throw new Error("opencode down");
  };
  const { tick } = createScheduler(h.deps);
  await tick(); // must not throw
  assert.equal(h.jobs[0].lastFiredMinute, null, "not consumed");
  assert.equal(h.jobs[0].owedMinute, "2026-06-20T15:05");
  // the next tick is in a later minute that does NOT match the cron: the owed firing still goes out, with its old identity
  const sent = [];
  const later = localDate(2026, 6, 20, 15, 8);
  const h2 = { ...h.deps, now: () => later, sendPrompt: async (a) => sent.push(a) };
  await createScheduler(h2).tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].eventKey, "job1:0:2026-06-20T15:05", "same key across the retry");
  assert.equal(h.jobs[0].owedMinute, undefined);
  assert.equal(h.jobs[0].lastFiredMinute, "2026-06-20T15:08");
});

test("a refused intake (queue full / store unavailable) keeps a one-shot instead of dropping it", async () => {
  const now = localDate(2026, 6, 20, 15, 0);
  const oneShot = { ...baseJob, id: "once1", cron: "0 15 * * *", recurring: false };
  const h = harness([oneShot], now);
  h.deps.sendPrompt = async () => ({ delivered: false, queued: false, unavailable: true });
  await createScheduler(h.deps).tick();
  assert.equal(h.jobs.length, 1);
  assert.equal(h.jobs[0].owedMinute, "2026-06-20T15:00");
  h.deps.sendPrompt = async () => ({ delivered: false, queued: true });
  h.deps.now = () => localDate(2026, 6, 20, 15, 30);
  await createScheduler(h.deps).tick();
  assert.equal(h.jobs.length, 0, "dropped only once the firing is taken over");
});

test("a preamble is cleared only after the intake took the firing", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([{ ...baseJob, routineId: "r1", preamble: "memory" }], now);
  h.deps.sendPrompt = async () => ({ rejected: true });
  await createScheduler(h.deps).tick();
  assert.equal(h.jobs[0].preamble, "memory");
  h.deps.sendPrompt = async (a) => {
    assert.equal(a.text, "memory\n\ncheck the deploy");
    return { queued: true };
  };
  h.deps.now = () => localDate(2026, 6, 20, 15, 6);
  await createScheduler(h.deps).tick();
  assert.equal(h.jobs[0].preamble, undefined);
});

test("a cancelled job never fires, and a deletion landing during a tick is not written back over", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob, { ...baseJob, id: "job2" }], now);
  const sent = [];
  h.deps.isCancelled = (j) => j.id === "job1";
  h.deps.sendPrompt = async (a) => {
    sent.push(a.sourceRef);
    // the person deletes job2 while this firing is being delivered
    const cur = await h.deps.load();
    await h.deps.save(cur.filter((j) => j.id !== "job2"));
  };
  await createScheduler(h.deps).tick();
  assert.deepEqual(sent, ["job2"], "the cancelled job did not fire");
  assert.deepEqual(h.jobs, [], "job1 was projected away and job2 stayed deleted");
});

test("deleteJob journals the cancellation before removing, and a journal failure leaves the job in place", async () => {
  const { setScheduleCancellationHook, deleteJob } = await import("./schedule.mjs");
  let jobs = [{ ...baseJob }];
  const deps = { load: async () => jobs.map((j) => ({ ...j })), save: async (n) => (jobs = n) };
  const seen = [];
  setScheduleCancellationHook(async (j) => seen.push([j.id, jobs.length]));
  try {
    const r = await deleteJob("job1", deps);
    assert.deepEqual(r, { ok: true, deleted: true });
    assert.deepEqual(seen, [["job1", 1]], "the journal ran while the job was still in the store");
    jobs = [{ ...baseJob }];
    setScheduleCancellationHook(async () => {
      throw new Error("disk");
    });
    const bad = await deleteJob("job1", deps);
    assert.equal(bad.ok, false);
    assert.equal(jobs.length, 1);
  } finally {
    setScheduleCancellationHook(null);
  }
});

test("tick leaves non-due jobs untouched and persists nothing", async () => {
  const now = localDate(2026, 6, 20, 15, 3);
  const h = harness([baseJob], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.published.length, 0);
  assert.equal(h.jobs[0].lastFiredMinute, null);
});

// ----------------------------------------------------------------------------
// isJobFireable — pure helper
// ----------------------------------------------------------------------------

test("isJobFireable returns ok for a job with an existing directory", () => {
  const job = { ...baseJob, directory: "/tmp/exists" };
  const fakeFs = (p) => p === "/tmp/exists";
  const result = isJobFireable(job, { directoryExists: fakeFs });
  assert.equal(result.ok, true);
});

test("isJobFireable returns skip when directory is gone", () => {
  const job = { ...baseJob, directory: "/tmp/gone" };
  const fakeFs = () => false;
  const result = isJobFireable(job, { directoryExists: fakeFs });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "directory gone");
});

test("isJobFireable returns skip for a disabled job regardless of directory", () => {
  const job = { ...baseJob, directory: "/tmp/gone", disabled: true };
  const fakeFs = () => false;
  const result = isJobFireable(job, { directoryExists: fakeFs });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "disabled");
});

test("isJobFireable allows jobs with empty directory (no cwd set)", () => {
  const job = { ...baseJob, directory: "" };
  const fakeFs = () => false;
  const result = isJobFireable(job, { directoryExists: fakeFs });
  assert.equal(result.ok, true);
});

// ----------------------------------------------------------------------------
// createScheduler.tick — dead-cwd handling
// ----------------------------------------------------------------------------

test("tick does NOT fire a job whose directory no longer exists", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const deadJob = { ...baseJob, id: "dead1", directory: "/tmp/never-existed-xyz" };
  const h = harness([deadJob], now);
  // Inject a fake filesystem where nothing exists.
  const { tick } = createScheduler({ ...h.deps, directoryExists: () => false });
  await tick();
  assert.equal(h.sent.length, 0, "prompt was NOT sent to dead session");
});

test("tick fires a job whose directory exists (regression)", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  const { tick } = createScheduler({ ...h.deps, directoryExists: () => true });
  await tick();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    sessionId: "ses_abc",
    text: "check the deploy",
    coalesceKey: "sched:job1",
    origin: "schedule",
    sourceRef: "job1",
    eventKey: "job1:0:2026-06-20T15:05",
    schedule: { id: "job1", createdAt: 0, minute: "2026-06-20T15:05", recurring: true },
  });
});

test("tick auto-disables a job whose directory is gone and does not re-fire it", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const deadJob = { ...baseJob, id: "dead2", directory: "/tmp/gone-xyz" };
  const h = harness([deadJob], now);
  const { tick } = createScheduler({ ...h.deps, directoryExists: () => false });

  // First tick: job is due, directory is gone → auto-disable, no fire.
  await tick();
  assert.equal(h.sent.length, 0, "no prompt sent on first detection");
  assert.equal(h.jobs.length, 1, "job still in store");
  assert.equal(h.jobs[0].disabled, true);
  assert.equal(h.jobs[0].disabledReason, "directory gone");

  // Second tick (next minute): disabled job must NOT fire.
  const next = localDate(2026, 6, 20, 15, 6);
  // Reload jobs to reflect the auto-disable from the first tick.
  h.deps.load = async () => h.jobs.map((j) => ({ ...j }));
  const { tick: tick2 } = createScheduler({ ...h.deps, directoryExists: () => false, now: () => next });
  await tick2();
  assert.equal(h.sent.length, 0, "no prompt sent on second tick either");
});

test("tick auto-disables dead-cwd job and persists the flag", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const deadJob = { ...baseJob, id: "dead3", directory: "/tmp/gone-xyz" };
  let saved;
  const h = harness([deadJob], now);
  h.deps.save = async (next) => {
    saved = next;
    h.jobs = next;
  };
  const { tick } = createScheduler({ ...h.deps, directoryExists: () => false });
  await tick();
  assert.ok(saved, "save was called");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].disabled, true);
  assert.equal(saved[0].disabledReason, "directory gone");
});

test("tick processes a mix of live and dead-cwd jobs correctly", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const liveJob = { ...baseJob, id: "live1" };
  const deadJob = { ...baseJob, id: "dead4", directory: "/tmp/gone-xyz" };
  const h = harness([liveJob, deadJob], now);
  const { tick } = createScheduler({ ...h.deps, directoryExists: (p) => p === "/home/dev/x" });
  await tick();
  // Live job fires, dead job does not.
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    sessionId: "ses_abc",
    text: "check the deploy",
    coalesceKey: "sched:live1",
    origin: "schedule",
    sourceRef: "live1",
    eventKey: "live1:0:2026-06-20T15:05",
    schedule: { id: "live1", createdAt: 0, minute: "2026-06-20T15:05", recurring: true },
  });
  // Both jobs survive: live with stamped minute, dead auto-disabled.
  assert.equal(h.jobs.length, 2);
  const live = h.jobs.find((j) => j.id === "live1");
  const dead = h.jobs.find((j) => j.id === "dead4");
  assert.equal(live.lastFiredMinute, "2026-06-20T15:05");
  assert.equal(dead.disabled, true);
  assert.equal(dead.disabledReason, "directory gone");
});

test("tick does not re-evaluate already-disabled jobs", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const disabledJob = { ...baseJob, id: "disabled1", disabled: true, directory: "/tmp/gone-xyz" };
  const h = harness([disabledJob], now);
  // directoryExists is called only for non-disabled jobs — if it were called
  // for the disabled job we'd see extra calls. Use a counter to verify.
  let existsCalls = 0;
  const fakeFs = () => {
    existsCalls++;
    return false;
  };
  const { tick } = createScheduler({ ...h.deps, directoryExists: fakeFs });
  await tick();
  assert.equal(existsCalls, 0, "directoryExists was NOT called for disabled job");
  assert.equal(h.sent.length, 0);
  assert.equal(h.jobs.length, 1);
  assert.equal(h.jobs[0].disabled, true);
});

// ----------------------------------------------------------------------------
// firstCronMatchAtOrAfter — BET-778 one-shot expiry
// ----------------------------------------------------------------------------

test("firstCronMatchAtOrAfter returns the exact instant when from is before it", () => {
  const res = firstCronMatchAtOrAfter("30 14 15 3 *", localDate(2026, 3, 10, 0, 0));
  assert.equal(res?.getTime(), localDate(2026, 3, 15, 14, 30).getTime());
});

test("firstCronMatchAtOrAfter at-or-after returns the same minute when from is exactly on it", () => {
  const res = firstCronMatchAtOrAfter("30 14 15 3 *", localDate(2026, 3, 15, 14, 30));
  assert.equal(res?.getTime(), localDate(2026, 3, 15, 14, 30).getTime());
});

test("firstCronMatchAtOrAfter for a daily cron with from at 10:00 returns next day 09:00", () => {
  const res = firstCronMatchAtOrAfter("0 9 * * *", localDate(2026, 6, 20, 10, 0));
  assert.equal(res?.getTime(), localDate(2026, 6, 21, 9, 0).getTime());
});

test("firstCronMatchAtOrAfter for an impossible date returns null without hanging", () => {
  // 30 February never occurs.
  const res = firstCronMatchAtOrAfter("0 0 30 2 *", localDate(2026, 1, 1, 0, 0));
  assert.equal(res, null);
});

// ----------------------------------------------------------------------------
// createJob — dueAt stamping (BET-778)
// ----------------------------------------------------------------------------

test("createJob stores a dueAt equal to the matching instant for a one-shot", async () => {
  const { ok, job } = await createJob(
    {
      cron: "0 9 18 8 *",
      prompt: "reset",
      recurring: false,
      sessionID: "ses_x",
      now: () => localDate(2026, 8, 13, 9, 0),
    },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(ok, true);
  assert.equal(job.dueAt, localDate(2026, 8, 18, 9, 0).getTime());
});

test("createJob stores dueAt null for a recurring job", async () => {
  const { ok, job } = await createJob(
    {
      cron: "0 9 * * *",
      prompt: "check",
      recurring: true,
      sessionID: "ses_x",
      now: () => localDate(2026, 8, 13, 9, 0),
    },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(ok, true);
  assert.equal(job.dueAt, null);
});

// ----------------------------------------------------------------------------
// createScheduler.tick — drop an expired one-shot (BET-778)
// ----------------------------------------------------------------------------

test("tick drops a one-shot whose dueAt is in the past without firing", async () => {
  const now = localDate(2026, 8, 19, 9, 0);
  const expired = {
    ...baseJob,
    id: "expired1",
    cron: "0 9 18 8 *",
    recurring: false,
    dueAt: localDate(2026, 8, 18, 9, 0).getTime(),
  };
  const h = harness([expired], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 0, "expired one-shot must not fire");
  assert.equal(h.jobs.length, 0, "expired one-shot is not in survivors");
});

test("tick FIRES a one-shot at its due minute (tie goes to firing, not expiry)", async () => {
  const now = localDate(2026, 8, 18, 9, 0);
  const due = {
    ...baseJob,
    id: "due1",
    cron: "0 9 18 8 *",
    recurring: false,
    dueAt: localDate(2026, 8, 18, 9, 0).getTime(),
  };
  const h = harness([due], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 1, "one-shot at its due minute fires");
  assert.equal(h.jobs.length, 0, "fired one-shot is removed as before");
});

test("tick does NOT drop a recurring job with a past dueAt present", async () => {
  const now = localDate(2026, 6, 20, 15, 3); // not a */5 minute → not due
  const recurring = { ...baseJob, id: "rec1", dueAt: 0 };
  const h = harness([recurring], now);
  const { tick } = createScheduler(h.deps);
  await tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.jobs.length, 1, "recurring job survives despite past dueAt");
  assert.equal(h.jobs[0].id, "rec1");
});

// Shared arrange for the legacy one-shot tests: a pre-dueAt job whose cron
// match must be stamped (or the job dropped) on the same tick.
function legacyOneShotHarness({ id, now }) {
  const legacy = {
    ...baseJob,
    id,
    cron: "0 9 18 8 *",
    recurring: false,
    createdAt: localDate(2026, 8, 1, 0, 0).getTime(),
  };
  delete legacy.dueAt;
  const h = harness([legacy], now);
  return { h, tick: createScheduler(h.deps).tick };
}

test("tick stamps and drops a legacy one-shot with no dueAt and a PAST cron date on the same tick", async () => {
  const { h, tick } = legacyOneShotHarness({ id: "legacy1", now: localDate(2026, 8, 19, 9, 0) });
  await tick();
  assert.equal(h.sent.length, 0, "stale legacy one-shot must not fire");
  assert.equal(h.jobs.length, 0, "stale legacy one-shot is dropped this tick");
});

test("tick stamps a legacy one-shot with a FUTURE cron date and lets it survive", async () => {
  const { h, tick } = legacyOneShotHarness({ id: "legacy2", now: localDate(2026, 8, 13, 9, 0) });
  await tick();
  assert.equal(h.sent.length, 0, "not due yet, must not fire");
  assert.equal(h.jobs.length, 1, "future legacy one-shot survives");
  assert.equal(h.jobs[0].dueAt, localDate(2026, 8, 18, 9, 0).getTime());
});

// ----------------------------------------------------------------------------
// Timezone switch (boxTimeZone.mjs sets process.env.TZ at runtime)
// ----------------------------------------------------------------------------

// Runs a module script in a child process started under TZ=UTC; resolves to the JSON on its last output line.
function runUtcScript(script) {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "UTC" },
    cwd: new URL("../..", import.meta.url).pathname,
    encoding: "utf8",
  });
  return JSON.parse(out.trim().split("\n").pop());
}

test("a TZ switch between two instants in the SAME wall minute fires a recurring job once (dedupe key is wall-clock)", () => {
  // TZ is process-wide and sticky, so this runs in a child process: nothing can leak into the suite.
  const script = `
    import { createScheduler } from "./src/server/schedule.mjs";
    let jobs = [{ id: "j", kind: "prompt", sessionID: "ses_x", prompt: "p", cron: "0 9 * * *", recurring: true, lastFiredMinute: null, directory: "" }];
    let at = new Date("2026-10-29T09:00:00Z"); // 09:00 under TZ=UTC
    let fired = 0;
    const { tick } = createScheduler({
      load: async () => jobs.map((j) => ({ ...j })),
      save: async (next) => { jobs = next.map((j) => ({ ...j })); },
      sendPrompt: async () => { fired++; },
      now: () => at,
      publish: () => {},
    });
    await tick();
    const afterFirst = fired;
    process.env.TZ = "Europe/Paris"; // what boxTimeZone does when the desktop reports Paris
    at = new Date("2026-10-29T08:00:00Z"); // a DIFFERENT instant, but 09:00 on the Paris wall clock
    await tick();
    console.log(JSON.stringify({ afterFirst, total: fired }));
  `;
  assert.deepEqual(runUtcScript(script), { afterFirst: 1, total: 1 });
});

test("cron is evaluated in the process TZ: the same instant matches 09:00 only in the zone where it is 09:00", () => {
  const script = `
    import { cronMatches } from "./src/server/schedule.mjs";
    const at = new Date("2026-10-29T08:00:00Z");
    const utc = cronMatches("0 9 * * *", at);
    process.env.TZ = "Europe/Paris";
    const paris = cronMatches("0 9 * * *", at);
    console.log(JSON.stringify({ utc, paris }));
  `;
  assert.deepEqual(runUtcScript(script), { utc: false, paris: true });
});

// ----------------------------------------------------------------------------
// Routines (spec §8.2): optional `routineId` + one-shot `preamble`
// ----------------------------------------------------------------------------

test("createJob stores routineId and preamble only when given; the rest of the shape is unchanged", async () => {
  const plain = await createJob({ cron: "0 9 * * *", prompt: "p", sessionID: "ses_x" }, { load: async () => [], save: async () => {} });
  assert.equal("routineId" in plain.job, false);
  assert.equal("preamble" in plain.job, false);
  const moved = await createJob(
    { cron: "0 9 * * *", prompt: "p", sessionID: "ses_x", routineId: "ab12cd34", preamble: "Notes:\n\nbaseline" },
    { load: async () => [], save: async () => {} },
  );
  assert.equal(moved.job.routineId, "ab12cd34");
  assert.equal(moved.job.preamble, "Notes:\n\nbaseline");
  assert.deepEqual(Object.keys(plain.job).sort(), Object.keys(moved.job).filter((k) => k !== "routineId" && k !== "preamble").sort());
  const blank = await createJob({ cron: "0 9 * * *", prompt: "p", sessionID: "ses_x", preamble: "  " }, { load: async () => [], save: async () => {} });
  assert.equal("preamble" in blank.job, false);
});

test("tick prepends the preamble on the first delivered firing only, then clears it", async () => {
  const job = { ...baseJob, id: "job9", cron: "*/5 * * * *", routineId: "ab12cd34", preamble: "Notes from earlier runs of this routine:\n\nbaseline" };
  const h = harness([job], localDate(2026, 6, 20, 15, 5));
  await createScheduler(h.deps).tick();
  assert.equal(h.sent[0].text, "Notes from earlier runs of this routine:\n\nbaseline\n\ncheck the deploy");
  assert.equal("preamble" in h.jobs[0], false, "consumed");
  assert.equal(h.jobs[0].routineId, "ab12cd34", "routineId stays");
  h.deps.now = () => localDate(2026, 6, 20, 15, 10);
  await createScheduler(h.deps).tick();
  assert.equal(h.sent[1].text, "check the deploy");
});

test("a rejected delivery keeps the preamble for the next firing; a queued or coalesced one counts as delivered; a thrown one keeps it", async () => {
  const job = { ...baseJob, id: "job9", preamble: "P" };
  for (const [result, kept] of [
    [{ rejected: true }, true],
    [{ delivered: false, queued: true }, false],
    [{ delivered: false, queued: true, coalesced: true }, false],
    [{ delivered: true }, false],
    [undefined, false],
  ]) {
    const h = harness([job], localDate(2026, 6, 20, 15, 5));
    h.deps.sendPrompt = async (args) => {
      h.sent.push(args);
      return result;
    };
    await createScheduler(h.deps).tick();
    assert.equal("preamble" in h.jobs[0], kept, JSON.stringify(result));
  }
  const h = harness([job], localDate(2026, 6, 20, 15, 5));
  h.deps.sendPrompt = async () => {
    throw new Error("down");
  };
  await createScheduler(h.deps).tick();
  assert.equal(h.jobs[0].preamble, "P", "a failed send never delivered it");
});

test("listJobs takes a replacement chain: a successor session lists its predecessors' jobs", async () => {
  const jobs = [
    { id: "a", sessionID: "ses_old" },
    { id: "b", sessionID: "ses_new" },
    { id: "c", sessionID: "ses_other" },
  ];
  const load = async () => jobs;
  assert.deepEqual((await listJobs(["ses_old", "ses_new"], { load })).map((j) => j.id), ["a", "b"]);
  assert.deepEqual((await listJobs("ses_new", { load })).map((j) => j.id), ["b"]);
  assert.equal((await listJobs(undefined, { load })).length, 3);
  assert.equal((await listJobs([], { load })).length, 3);
});

test("a fired follow-up records who sent it: origin schedule, source reference = the job id", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([baseJob], now);
  await createScheduler(h.deps).tick();
  assert.equal(h.sent[0].origin, "schedule");
  assert.equal(h.sent[0].sourceRef, "job1");
});

test("a routine moved into a chat fires as origin routine with the routine id as source reference", async () => {
  const now = localDate(2026, 6, 20, 15, 5);
  const h = harness([{ ...baseJob, routineId: "rt_42", preamble: "memory" }], now);
  await createScheduler(h.deps).tick();
  assert.equal(h.sent[0].origin, "routine");
  assert.equal(h.sent[0].sourceRef, "rt_42");
  assert.equal(h.sent[0].coalesceKey, "sched:job1", "pacing is unchanged");
});
