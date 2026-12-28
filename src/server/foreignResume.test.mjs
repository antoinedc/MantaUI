// A "restart" notice in a session while the box's opencode-serve did not restart is a takeover by another process: one
// `[supervise] foreign-resume` line (unattended-work spec step 1, AC-E2). Pure: every read is injected. The record shape is the one
// the pinned 2.0.30 returns (proved by scripts/opencode-v2/shell-env.e2e.mjs against the real binary).

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createForeignResumeWatch, isRestartNotice, parseEtimeMs, readServeProcess, readServeUptimeMs, SERVE_START_GRACE_MS } from "./foreignResume.mjs";

const NOW = 10_000_000_000;
const HOUR = 3600_000;
/** The synthetic record a process posts into a session it resumed. */
const notice = (id, createdAgoMs, extra = {}) => ({ id, type: "synthetic", text: "The server restarted while you were working", description: "Continuing after restart", metadata: { notice: "restart" }, time: { created: NOW - createdAgoMs }, ...extra });

function watchWith({ upMs, records = {}, now = () => NOW, listRunning, readSynthetics } = {}) {
  const lines = [];
  const warns = [];
  const watch = createForeignResumeWatch({
    serveUptimeMs: async () => upMs ?? null,
    listRunning: listRunning ?? (async () => Object.keys(records)),
    readSynthetics: readSynthetics ?? (async (sid) => records[sid] ?? []),
    now,
    log: (l) => lines.push(l),
    warn: (...a) => warns.push(a.join(" ")),
  });
  return { watch, lines, warns };
}

describe("AC-E2: a restart notice while the serve did not restart", () => {
  test("a serve up for hours: one foreign-resume line naming the session", async () => {
    const { watch, lines } = watchWith({ upMs: 5 * HOUR, records: { ses_lead: [notice("msg_1", 20_000)] } });
    assert.equal(await watch.sweep(), 1);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[supervise\] foreign-resume session=ses_lead pid-unchanged serve-up=\d+s source=process$/);
  });

  test("the same notice seen by the next sweep is not logged again", async () => {
    const { watch, lines } = watchWith({ upMs: 5 * HOUR, records: { ses_lead: [notice("msg_1", 20_000)] } });
    await watch.sweep();
    assert.equal(await watch.sweep(), 0);
    assert.equal(lines.length, 1);
  });

  test("a victim the foreign process already failed (no longer running at the next sweep) is still read, logged once, and then dropped", async () => {
    const records = { ses_lead: [] };
    const reads = [];
    let running = ["ses_lead"];
    const { watch, lines } = watchWith({ upMs: 5 * HOUR, listRunning: async () => running, readSynthetics: async (sid) => (reads.push(sid), records[sid] ?? []) });
    assert.equal(await watch.sweep(), 0, "sweep 1: the lead runs, no notice yet");
    records.ses_lead = [notice("msg_1", 2_000)];
    running = []; // the takeover posted its notice and failed the lead: it is off the running list
    assert.equal(await watch.sweep(), 1, "sweep 2: read because sweep 1 saw it running");
    assert.match(lines[0], /session=ses_lead /);
    reads.length = 0;
    assert.equal(await watch.sweep(), 0);
    assert.deepEqual(reads, [], "sweep 3: no longer running now or before, so not read again");
    assert.equal(lines.length, 1);
  });

  test("the serve's own start-up resume (the notice written within the grace of the serve's start) is nothing", async () => {
    const { watch, lines } = watchWith({ upMs: 8_000 + 20_000, records: { ses_lead: [notice("msg_1", 20_000)] } }); // started 28 s ago, notice 20 s ago: written 8 s after the start
    assert.equal(await watch.sweep(), 0);
    assert.deepEqual(lines, []);
    // exactly at the grace limit is still the serve's own start
    const edge = watchWith({ upMs: SERVE_START_GRACE_MS + 1000, records: { ses_lead: [notice("msg_2", 1000)] } });
    assert.equal(await edge.watch.sweep(), 0);
    // one second past it is a takeover
    const past = watchWith({ upMs: SERVE_START_GRACE_MS + 2000, records: { ses_lead: [notice("msg_3", 0)] } });
    assert.equal(await past.watch.sweep(), 1);
  });

  test("a notice from a takeover that ended before the box looked, 3 hours ago, is history: not logged", async () => {
    const { watch, lines } = watchWith({ upMs: 8 * HOUR, records: { ses_lead: [notice("msg_old", 3 * HOUR)] } });
    assert.equal(await watch.sweep(), 0);
    assert.deepEqual(lines, []);
  });

  test("two sessions told in one takeover: one line each; other synthetic records and other notices are ignored", async () => {
    const jobResult = { id: "msg_job", type: "synthetic", metadata: { source: "subagent", childID: "ses_c" }, time: { created: NOW - 5_000 } };
    const other = { ...notice("msg_other", 5_000), metadata: { notice: "other" } };
    const { watch, lines } = watchWith({ upMs: 3 * HOUR, records: { ses_one: [notice("msg_a", 9_000), jobResult], ses_two: [notice("msg_b", 8_000), other], ses_three: [jobResult] } });
    assert.equal(await watch.sweep(), 2);
    assert.deepEqual(lines.map((l) => /session=(\S+)/.exec(l)[1]), ["ses_one", "ses_two"]);
  });

  test("no process uptime (a nohup serve): the last stream connect stands for the serve's start", async () => {
    let t = NOW;
    const at = (id, createdAt) => ({ ...notice(id, 0), time: { created: createdAt } });
    const records = { ses_lead: [] };
    const { watch, lines } = watchWith({ upMs: null, records, now: () => t });
    watch.onConnect(); // connected at NOW
    t = NOW + 10 * 60_000;
    records.ses_lead = [at("msg_1", NOW + 1_000)]; // written 1 s after the connect: the serve's own
    assert.equal(await watch.sweep(), 0);
    records.ses_lead = [at("msg_2", NOW + 9 * 60_000)]; // written 9 min after the connect, no drop: a takeover
    assert.equal(await watch.sweep(), 1);
    assert.match(lines[0], /source=stream/);
    watch.onDisconnect(); // the serve restarted
    t += 1_000;
    watch.onConnect();
    records.ses_lead = [at("msg_3", t + 500)]; // 0.5 s after the new connect
    assert.equal(await watch.sweep(), 0, "right after a reconnect it is the serve's own resume");
    assert.equal(lines.length, 1);
  });

  test("nothing known about when the serve started: never a guess", async () => {
    const { watch, lines } = watchWith({ upMs: null, records: { ses_lead: [notice("msg_1", 1_000)] } });
    assert.equal(await watch.sweep(), 0);
    assert.deepEqual(lines, []);
  });

  test("a session that can't be read doesn't stop the others; the failure is said once, not every sweep", async () => {
    let t = NOW;
    const { watch, lines, warns } = watchWith({
      upMs: 5 * HOUR,
      now: () => t,
      listRunning: async () => ["ses_bad", "ses_ok"],
      readSynthetics: async (sid) => {
        if (sid === "ses_bad") throw new Error("opencode 500");
        return [notice(`msg_${t}`, 1_000)];
      },
    });
    assert.equal(await watch.sweep(), 1);
    t += 30_000;
    await watch.sweep();
    assert.equal(lines.length, 2);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /couldn't read ses_bad/);
  });

  test("the running list failing is said (once) and the sweep returns", async () => {
    const { watch, warns } = watchWith({ listRunning: async () => { throw new Error("opencode down"); } });
    assert.equal(await watch.sweep(), 0);
    assert.equal(await watch.sweep(), 0);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /sweep failed/);
  });
});

describe("a logged takeover is a wake event for the chat supervisor (spec step 5)", () => {
  const withCallback = (records, upMs) => {
    const told = [];
    const lines = [];
    const watch = createForeignResumeWatch({ serveUptimeMs: async () => upMs, listRunning: async () => Object.keys(records), readSynthetics: async (sid) => records[sid] ?? [], now: () => NOW, log: (l) => lines.push(l), warn: () => {}, onForeignResume: (sid) => void told.push(sid) });
    return { watch, told, lines };
  };
  test("each takeover that is logged tells the supervisor once, with the session; the serve's own start tells nobody", async () => {
    const takeover = withCallback({ ses_lead: [notice("msg_1", 20_000)] }, 5 * HOUR);
    await takeover.watch.sweep();
    await takeover.watch.sweep();
    assert.deepEqual(takeover.told, ["ses_lead"]);
    assert.equal(takeover.lines.length, 1);
    const own = withCallback({ ses_lead: [notice("msg_1", 20_000)] }, 30_000);
    await own.watch.sweep();
    assert.deepEqual(own.told, []);
  });
  test("a supervisor that throws or rejects never breaks the sweep or loses the log line", async () => {
    for (const fail of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }]) {
      const lines = [];
      const warns = [];
      const watch = createForeignResumeWatch({ serveUptimeMs: async () => 5 * HOUR, listRunning: async () => ["ses_lead"], readSynthetics: async () => [notice("msg_1", 20_000)], now: () => NOW, log: (l) => lines.push(l), warn: (...a) => warns.push(a.join(" ")), onForeignResume: fail });
      assert.equal(await watch.sweep(), 1);
      await new Promise((r) => setImmediate(r));
      assert.equal(lines.length, 1);
      assert.match(warns.join("\n"), /handling a foreign resume failed/);
    }
  });
});

describe("helpers", () => {
  test("isRestartNotice: a synthetic with notice 'restart' only", () => {
    assert.equal(isRestartNotice(notice("m", 0)), true);
    assert.equal(isRestartNotice({ ...notice("m", 0), type: "user" }), false);
    assert.equal(isRestartNotice({ type: "synthetic", metadata: { source: "subagent" } }), false);
    assert.equal(isRestartNotice(null), false);
  });

  test("ps etime forms: mm:ss, hh:mm:ss, dd-hh:mm:ss; anything else is unknown", () => {
    assert.equal(parseEtimeMs("  05:07\n"), 307_000);
    assert.equal(parseEtimeMs("03:02:01"), (3 * 3600 + 2 * 60 + 1) * 1000);
    assert.equal(parseEtimeMs("2-00:00:10"), (48 * 3600 + 10) * 1000);
    assert.equal(parseEtimeMs(""), null);
    assert.equal(parseEtimeMs("abc"), null);
  });

  test("readServeProcess: the same process reads the same every time; no pid or an unreadable start is null", async () => {
    const read = (lstart) => readServeProcess({ supervisor: "systemd", readPid: async () => 4242, lstart: async () => lstart });
    assert.deepEqual(await read("Thu Dec 24 05:00:00 2026\n"), { id: `4242:${Date.UTC(2026, 11, 24, 5)}`, startedAt: Date.UTC(2026, 11, 24, 5) });
    assert.equal(await read(""), null);
    assert.equal(await readServeProcess({ supervisor: "nohup", readPid: async () => null }), null);
  });

  test("readServeUptimeMs: pid → ps etime; no pid or a failing read is null", async () => {
    assert.equal(await readServeUptimeMs({ supervisor: "systemd", readPid: async () => 4242, etime: async (pid) => (assert.equal(pid, 4242), "01:00") }), 60_000);
    assert.equal(await readServeUptimeMs({ supervisor: "nohup", readPid: async () => null, etime: async () => "01:00" }), null);
    assert.equal(await readServeUptimeMs({ supervisor: "systemd", readPid: async () => 1, etime: async () => { throw new Error("no ps"); } }), null);
  });
});
