import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync, symlinkSync, existsSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPACTING_MESSAGE,
  COOLDOWN_MS,
  createHistoryShrink,
  diskNeededBytes,
  inWindow,
  isWorthIt,
  parseSqliteHeader,
  readPageFacts,
  rebuildBudgetMs,
} from "./historyShrink.mjs";
import { countRows, rebuildAndCheck } from "./historyShrinkRebuild.mjs";

// --------------------------------------------------------------------------------------------------- fixtures

const NIGHT = new Date(2026, 11, 22, 3, 0, 0).getTime(); // 03:00 box local time
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

// A V2-shaped history file with half its conversations deleted: ~half the pages are free.
function makeHistory(dir, { name = "opencode.db", sessions = 20, perSession = 12, removeEveryOther = true } = {}) {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);`);
  const addSession = db.prepare("INSERT INTO session_v2 VALUES (?, ?)");
  const addMessage = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)");
  for (let s = 0; s < sessions; s++) {
    addSession.run(`ses_${s}`, `conversation ${s}`);
    for (let m = 0; m < perSession; m++) addMessage.run(`msg_${s}_${m}`, `ses_${s}`, m, `{"text":"${"x".repeat(3000)}"}`);
  }
  if (removeEveryOther) {
    db.exec("DELETE FROM session_message WHERE CAST(substr(session_id, 5) AS INTEGER) % 2 = 0");
    db.exec("DELETE FROM session_v2 WHERE CAST(substr(id, 5) AS INTEGER) % 2 = 0");
  }
  db.close();
  return path;
}

function harness(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shrink-engine-"));
  const real = over.dbFile ?? makeHistory(dir);
  const events = [];
  const logs = [];
  const gateSeen = [];
  let running = true;
  let gateNow = null;
  let saved = over.state ?? null;
  let clock = over.now ?? NIGHT;
  const service = {
    supervisor: "systemd",
    stop: async () => {
      events.push("stop");
      running = false;
      over.afterStop?.(real);
    },
    start: async () => {
      events.push("start");
      running = true;
    },
    isRunning: async () => running,
    ...(over.service ?? {}),
  };
  const deps = {
    now: () => clock,
    dbPath: () => over.dbPath ?? real,
    freeDiskBytes: async () => over.freeDisk ?? 10_000_000_000,
    service,
    busy: over.busy ?? (async () => null),
    background: {
      pauseBackground: async () => void events.push("pause"),
      resumeBackground: async () => void events.push("resume"),
    },
    readers: {
      close: async () => void events.push("close-readers"),
      open: () => void events.push("open-readers"),
    },
    gate: (m) => {
      gateNow = m;
      events.push(m ? "gate-on" : "gate-off");
    },
    rebuild: async (a) => {
      events.push("rebuild");
      gateSeen.push(gateNow);
      return over.rebuild ? over.rebuild(a) : rebuildAndCheck({ src: a.src, dest: a.dest, sqlite: { DatabaseSync } });
    },
    waitAnswering: over.waitAnswering ?? (async () => (events.push("answers"), true)),
    loadState: async () => saved,
    saveState: async (s) => {
      saved = JSON.parse(JSON.stringify(s));
    },
    log: (l) => logs.push(l),
    sleep: async (ms) => {
      clock += ms;
    },
    minFreeBytes: 1000, // a test file is not 1 GB
    diskExtraBytes: 0,
    stopWaitMs: 10_000,
    turnPollMs: 1000,
    ...(over.deps ?? {}),
  };
  const engine = createHistoryShrink(deps);
  return {
    deps,
    dir,
    real,
    engine,
    events,
    logs,
    gateSeen,
    saved: () => saved,
    setClock: (t) => (clock = t),
    isRunning: () => running,
    setRunning: (v) => (running = v),
    gate: () => gateNow,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    run: async () => {
      const r = await engine.check();
      await engine.whenIdle();
      return r;
    },
  };
}

const files = (dir) => readdirSync(dir).sort();

// ------------------------------------------------------------------------------------------ pure decision parts

test("the page facts read from the file header match what SQLite itself reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-engine-"));
  try {
    const path = makeHistory(dir, { sessions: 10, perSession: 10 });
    const facts = await readPageFacts(path);
    const db = new DatabaseSync(path, { readOnly: true });
    const pc = Number(db.prepare("PRAGMA page_count").get().page_count);
    const fl = Number(db.prepare("PRAGMA freelist_count").get().freelist_count);
    const ps = Number(db.prepare("PRAGMA page_size").get().page_size);
    db.close();
    assert.deepEqual([facts.pageCount, facts.freePages, facts.pageSize], [pc, fl, ps]);
    assert.ok(facts.freePages > 0);
    assert.equal(parseSqliteHeader(Buffer.alloc(100), 4096), null, "not an SQLite file");
    assert.equal(await readPageFacts(join(dir, "missing.db")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FR-001: worth a rebuild only with at least 25 % AND at least 1 GB of the file free", () => {
  const f = (totalGb, freeGb) => ({ totalBytes: totalGb * 1e9, freeBytes: freeGb * 1e9 });
  assert.equal(isWorthIt(f(14.4, 7)), true);
  assert.equal(isWorthIt(f(14.4, 3.6)), true, "exactly 25 %");
  assert.equal(isWorthIt(f(14.4, 3.5)), false, "just under 25 %");
  assert.equal(isWorthIt(f(2, 1.2)), true, "60 % and over 1 GB");
  assert.equal(isWorthIt(f(3, 0.9)), false, "30 % but under 1 GB");
  assert.equal(isWorthIt(f(14.38, 0.0028)), false, "today's file: nothing free");
});

test("FR-003: the disk needed is the space in use × 1.1 + 1 GB", () => {
  assert.equal(diskNeededBytes({ inUseBytes: 7e9 }), 7e9 * 1.1 + 1e9);
});

test("FR-004: the window is 02:00 up to, not including, 05:00 local time", () => {
  const at = (h, m) => new Date(2026, 11, 22, h, m);
  assert.equal(inWindow(at(1, 59)), false);
  assert.equal(inWindow(at(2, 0)), true);
  assert.equal(inWindow(at(4, 59)), true);
  assert.equal(inWindow(at(5, 0)), false);
  assert.equal(inWindow(at(14, 0)), false);
});

test("FR-006: the time budget is at least 10 minutes and scales with the content", () => {
  assert.equal(rebuildBudgetMs(1e6), 10 * 60_000);
  assert.ok(rebuildBudgetMs(50e9) > 10 * 60_000);
  assert.ok(rebuildBudgetMs(100e9) > rebuildBudgetMs(50e9));
});

// ------------------------------------------------------------------------------------------------ US-1 the run

test("US-1: a worthwhile file is rebuilt at night: stopped cleanly, rebuilt, swapped, started, old file deleted, nothing lost", async () => {
  const h = harness();
  try {
    const before = statSync(h.real).size;
    const rowsBefore = (() => {
      const d = new DatabaseSync(h.real, { readOnly: true });
      try {
        return countRows(d);
      } finally {
        d.close();
      }
    })();
    assert.deepEqual(await h.run(), { run: true });

    // the order: quiet first, readers closed before the stop, swap, start, answer
    assert.deepEqual(h.events, ["pause", "gate-on", "close-readers", "stop", "rebuild", "start", "answers", "open-readers", "gate-off", "resume"]);
    assert.equal(h.gateSeen[0], COMPACTING_MESSAGE, "clients get the sentence while the rebuild runs");

    const after = statSync(h.real).size;
    assert.ok(after < before * 0.7, `shrunk from ${before} to ${after}`);
    assert.deepEqual(files(h.dir), ["opencode.db"], "no new file, backup or side file is left");
    const d = new DatabaseSync(h.real, { readOnly: true });
    try {
      assert.deepEqual(countRows(d), rowsBefore);
      assert.equal(d.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      d.close();
    }
    assert.equal(h.saved().step, "done");
    assert.ok(h.saved().lastAttemptAt);
    assert.match(h.logs.at(-1), /^\[history-shrink\] done: .* GB → .* GB .*rebuild \d+ s, opencode down \d+ s$/);
    assert.equal(h.gate(), null);
  } finally {
    h.cleanup();
  }
});

test("privacy: the swapped-in file has the original's permissions, whatever they are (the rebuild writes a world-readable file)", async () => {
  for (const mode of [0o600, 0o640]) {
    const h = harness();
    try {
      chmodSync(h.real, mode);
      await h.run();
      assert.equal(h.saved().step, "done");
      assert.equal(statSync(h.real).mode & 0o7777, mode, `mode ${mode.toString(8)} carried over`);
    } finally {
      h.cleanup();
    }
  }
});

test("FR-002: when the history path is a symlink the real file is rebuilt beside itself and the link keeps working", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-engine-"));
  const data = join(dir, "relocated");
  mkdirSync(data);
  const real = makeHistory(data);
  const link = join(dir, "opencode.db");
  symlinkSync(real, link);
  const h = harness({ dbFile: real, dbPath: link });
  try {
    const before = statSync(real).size;
    await h.run();
    assert.ok(statSync(real).size < before * 0.7);
    assert.ok(statSync(link).size < before * 0.7, "the link follows the rebuilt file");
    assert.deepEqual(files(data), ["opencode.db"]);
    assert.deepEqual(files(dir), ["opencode.db", "relocated"]);
  } finally {
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------------------- US-4 boxes not needing it

test("US-4: a file with nothing free inside is left alone: nothing stopped, nothing written, one log line a day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-engine-"));
  const path = makeHistory(dir, { removeEveryOther: false });
  const h = harness({ dbFile: path });
  try {
    const listing = files(h.dir);
    const hash = sha(path);
    assert.deepEqual(await h.run(), { run: false, reason: "not-worth-it" });
    assert.deepEqual(await h.run(), { run: false, reason: "not-worth-it" });
    assert.deepEqual(h.events, []);
    assert.deepEqual(files(h.dir), listing);
    assert.equal(sha(path), hash);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /skipped: not enough free space inside the file to be worth a rebuild \(file .* GB, free inside 0\.0 GB/);
    assert.equal(h.saved(), null, "no state was written either");
  } finally {
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file with a large free share but under the byte minimum is not rebuilt", async () => {
  const h = harness({ deps: { minFreeBytes: 1e12 } });
  try {
    assert.equal((await h.run()).reason, "not-worth-it");
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});

test("FR-004: outside the night window nothing happens", async () => {
  const h = harness({ now: new Date(2026, 11, 22, 14, 0).getTime() });
  try {
    assert.deepEqual(await h.run(), { run: false, reason: "outside-window" });
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});

test("FR-001: within 7 days of the last attempt it waits; after 7 days it runs", async () => {
  const recent = harness({ state: { version: 1, step: "failed", lastAttemptAt: NIGHT - 6 * 24 * 3_600_000, error: "x" } });
  const old = harness({ state: { version: 1, step: "failed", lastAttemptAt: NIGHT - COOLDOWN_MS - 1000, error: "x" } });
  try {
    assert.equal((await recent.run()).reason, "cooldown");
    assert.deepEqual(recent.events, []);
    assert.deepEqual(await old.run(), { run: true });
    assert.ok(old.events.includes("stop"));
  } finally {
    recent.cleanup();
    old.cleanup();
  }
});

test("FR-003: without enough free disk for a second copy nothing is stopped, and the need is logged", async () => {
  const h = harness({ freeDisk: 1000 });
  try {
    assert.equal((await h.run()).reason, "not-enough-disk");
    assert.deepEqual(h.events, []);
    assert.match(h.logs[0], /not enough free disk for a second copy .*needs .* GB free disk, has 0\.0 GB/);
  } finally {
    h.cleanup();
  }
});

test("a box whose opencode has no service definition to restart it from is never rebuilt", async () => {
  const h = harness({ service: { supervisor: "nohup" } });
  try {
    assert.equal((await h.run()).reason, "unsupported-service");
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------------------------------------------ US-3 busy

test("US-3: work running at the check means opencode is not stopped, and the reason is logged", async () => {
  const h = harness({ busy: async () => "2 turns running" });
  try {
    assert.equal((await h.run()).reason, "busy");
    assert.deepEqual(h.events, []);
    assert.match(h.logs[0], /skipped: work is running \(2 turns running\)/);
  } finally {
    h.cleanup();
  }
});

test("US-3: a check that cannot tell whether work is running counts as busy", async () => {
  const h = harness({
    busy: async () => {
      throw new Error("opencode unreachable");
    },
  });
  try {
    assert.equal((await h.run()).reason, "busy");
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});

test("FR-004: work that starts between the check and the stop is waited for, then the night is skipped without a cooldown", async () => {
  let calls = 0;
  const h = harness({ busy: async () => (++calls === 1 ? null : "a background task running") });
  try {
    await h.run();
    assert.equal(h.events.includes("stop"), false, "opencode was not stopped");
    assert.deepEqual(h.events, ["pause", "open-readers", "gate-off", "resume"]);
    assert.equal(h.saved(), null, "a skipped night starts no cooldown");
    assert.ok(calls > 2, "it kept looking until the wait ran out");
  } finally {
    h.cleanup();
  }
});

test("FR-004: work that finishes within the wait lets the rebuild go ahead", async () => {
  let calls = 0;
  const h = harness({ busy: async () => (++calls === 2 || calls === 3 ? "a turn running" : null) });
  try {
    const before = statSync(h.real).size;
    await h.run();
    assert.ok(h.events.includes("stop"));
    assert.ok(statSync(h.real).size < before);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------- US-2 failures keep the original

/** Run one failing night; the original must come out byte-identical, opencode running, partial files gone, and a 7-day wait started. */
async function failureCase(over, { error, leaves = [], rebuilt = true }) {
  const h = harness(over);
  try {
    const hash = sha(h.real);
    await h.run();
    assert.equal(sha(h.real), hash, "the original is byte-identical");
    assert.deepEqual(files(h.dir), ["opencode.db", ...leaves].sort(), "partial files are removed");
    assert.equal(h.isRunning(), true, "opencode is running again");
    assert.equal(h.events.at(-1), "resume");
    assert.ok(h.events.includes("open-readers"));
    assert.equal(h.gate(), null);
    assert.equal(h.events.includes("rebuild"), rebuilt);
    assert.equal(h.saved().step, "failed");
    assert.match(h.saved().error, error);
    assert.equal(h.saved().lastAttemptAt, NIGHT, "the 7-day wait starts");
    assert.match(h.logs.at(-1), /failed, the original file is in place/);
    h.setClock(NIGHT + 24 * 3_600_000);
    assert.equal((await h.run()).reason, "cooldown", "and the next night does nothing");
    return h;
  } finally {
    h.cleanup();
  }
}

test("US-2: a rebuild that runs out of time leaves the original in place and opencode running", async () => {
  await failureCase(
    {
      rebuild: async ({ dest }) => {
        writeFileSync(dest, "half a file"); // what the killed child left behind
        throw new Error("the rebuild did not finish within 10 minutes");
      },
    },
    { error: /did not finish within 10 minutes/ },
  );
});

test("US-2: a check that finds a difference leaves the original in place", async () => {
  await failureCase(
    {
      rebuild: async ({ dest }) => {
        writeFileSync(dest, "x");
        throw new Error("row count of session_message differs: 400 before, 399 after");
      },
    },
    { error: /row count of session_message differs/ },
  );
});

test("US-2: a WAL with content left after the stop (an unclean stop) means no rebuild at all, and that WAL is not touched", async () => {
  await failureCase(
    { afterStop: (real) => writeFileSync(`${real}-wal`, "unflushed frames") },
    { error: /did not close cleanly/, leaves: ["opencode.db-wal"], rebuilt: false },
  );
});

test("US-2: after the stop the file is measured again; if it is no longer worth it nothing is rebuilt", async () => {
  let hashAfterStop = null;
  const h = harness({
    // opencode's last act before it stopped refilled the free pages
    afterStop: (real) => {
      const db = new DatabaseSync(real);
      const add = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)");
      for (let i = 0; i < 200; i++) add.run(`late_${i}`, "ses_1", 1000 + i, "z".repeat(3000));
      db.close();
      hashAfterStop = sha(real);
    },
  });
  try {
    await h.run();
    assert.equal(h.events.includes("rebuild"), false);
    assert.equal(sha(h.real), hashAfterStop);
    assert.equal(h.isRunning(), true);
    assert.equal(h.saved().step, "failed");
    assert.match(h.saved().error, /no longer worth a rebuild/);
  } finally {
    h.cleanup();
  }
});

test("US-2: a rebuilt file that is not smaller is not swapped in", async () => {
  await failureCase(
    {
      rebuild: async ({ dest }) => {
        writeFileSync(dest, "y".repeat(10));
        return { srcBytes: 1, destBytes: 1e12, tables: {}, ms: 1 };
      },
    },
    { error: /is not smaller than the original/ },
  );
});

test("US-2: an original that changed while it was rebuilt (opencode wrote to it) is not replaced", async () => {
  await failureCase(
    {
      rebuild: async ({ src, dest }) => {
        const r = rebuildAndCheck({ src, dest, sqlite: { DatabaseSync } });
        writeFileSync(`${src}-wal`, "frames written by a restarted opencode");
        return r;
      },
    },
    { error: /original file changed during the rebuild/, leaves: ["opencode.db-wal"] },
  );
});

test("US-2: an original whose size or time changed while it was rebuilt (no WAL involved) is not replaced", async () => {
  await failureCase(
    {
      rebuild: async ({ src, dest }) => {
        const r = rebuildAndCheck({ src, dest, sqlite: { DatabaseSync } });
        const later = new Date(Date.now() + 60_000);
        utimesSync(src, later, later);
        return r;
      },
    },
    { error: /original file changed during the rebuild/ },
  );
});

test("US-2: free disk is checked again after the stop; if it dropped below the need nothing is rebuilt", async () => {
  let calls = 0;
  await failureCase(
    { deps: { freeDiskBytes: async () => (++calls === 1 ? 10_000_000_000 : 1000) } },
    { error: /after the stop: needs .* GB free disk, has 0\.0 GB/, rebuilt: false },
  );
});

test("US-2: opencode that is running again after the rebuild means no swap", async () => {
  let rebuilt = false;
  await failureCase(
    {
      service: { isRunning: async () => rebuilt },
      rebuild: async ({ src, dest }) => {
        const r = rebuildAndCheck({ src, dest, sqlite: { DatabaseSync } });
        rebuilt = true;
        return r;
      },
    },
    { error: /opencode started again during the rebuild/ },
  );
});

test("US-2: opencode that will not answer on the new file gets the original back", async () => {
  let answers = 0;
  const h = harness({ waitAnswering: async () => ++answers > 1 });
  try {
    const hash = sha(h.real);
    // the original's content must survive as a hard link, so take its hash BEFORE the run and compare after the roll-back
    await h.run();
    assert.equal(sha(h.real), hash, "the original is back, byte-identical");
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.deepEqual(h.events.filter((e) => e === "start" || e === "stop"), ["stop", "start", "stop", "start"]);
    assert.equal(h.isRunning(), true);
    assert.equal(h.saved().step, "failed");
    assert.match(h.saved().error, /put back/);
    assert.equal(h.gate(), null);
  } finally {
    h.cleanup();
  }
});

test("a failure before anything is stopped (the background pause fails) touches nothing, starts no cooldown and is logged", async () => {
  const h = harness();
  try {
    const hash = sha(h.real);
    const engine = createHistoryShrink({
      ...h.deps,
      background: { pauseBackground: async () => { throw new Error("poller wedged"); }, resumeBackground: async () => void h.events.push("resume") },
    });
    await engine.check();
    await engine.whenIdle();
    assert.equal(sha(h.real), hash);
    assert.equal(h.events.includes("stop"), false);
    assert.equal(h.saved(), null);
    assert.match(h.logs.at(-1), /could not start: poller wedged/);
  } finally {
    h.cleanup();
  }
});

// -------------------------------------------------------------------------------------------- FR-008 a restart

const rebuiltInto = (h) => rebuildAndCheck({ src: h.real, dest: `${h.real}.shrink-new`, sqlite: { DatabaseSync } });

function interrupted(step, extra = {}) {
  return { version: 1, step, db: null, lastAttemptAt: NIGHT, startedAt: NIGHT, ...extra };
}

test("FR-008: a restart with no rebuild in progress does nothing", async () => {
  const h = harness();
  try {
    assert.deepEqual(await h.engine.boot(), { action: "none" });
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart while the new file was still being built removes it, starts opencode and keeps the original", async () => {
  const killed = [];
  const h = harness({ deps: { killRebuild: (pid) => killed.push(pid) } });
  try {
    h.setRunning(false);
    const hash = sha(h.real);
    writeFileSync(`${h.real}.shrink-new`, "partial");
    h.engine._state(); // not loaded yet
    const h2 = harness({
      dbFile: h.real,
      state: interrupted("rebuilding", { db: h.real, tmp: `${h.real}.shrink-new`, backup: `${h.real}.pre-shrink`, pid: 4242 }),
      deps: { killRebuild: (pid) => killed.push(pid) },
    });
    h2.setRunning(false);
    assert.deepEqual(await h2.engine.boot(), { action: "rolled-back" });
    assert.deepEqual(killed, [4242]);
    assert.equal(sha(h.real), hash);
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.equal(h2.isRunning(), true);
    assert.equal(h2.saved().step, "failed");
    assert.equal(h2.saved().lastAttemptAt, NIGHT);
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart before the stop does not restart an opencode that is running", async () => {
  const h = harness();
  try {
    const h2 = harness({ dbFile: h.real, state: interrupted("stopping", { db: h.real, tmp: `${h.real}.shrink-new`, backup: `${h.real}.pre-shrink` }) });
    assert.deepEqual(await h2.engine.boot(), { action: "rolled-back" });
    assert.deepEqual(h2.events, ["resume"]);
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart after the swap finishes the job: start, wait for an answer, delete the old file", async () => {
  const h = harness();
  try {
    const tmp = `${h.real}.shrink-new`;
    const backup = `${h.real}.pre-shrink`;
    const before = statSync(h.real).size;
    rebuiltInto(h);
    const newIno = statSync(tmp).ino;
    linkSync(h.real, backup);
    renameSync(tmp, h.real);
    const h2 = harness({ dbFile: h.real, state: interrupted("swapping", { db: h.real, tmp, backup, newIno }) });
    h2.setRunning(false);
    assert.deepEqual(await h2.engine.boot(), { action: "finished" });
    assert.deepEqual(h2.events, ["start", "answers", "resume"]);
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.ok(statSync(h.real).size < before);
    assert.equal(h2.saved().step, "done");
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart during the swap step, before the rename happened, keeps the original", async () => {
  const h = harness();
  try {
    const tmp = `${h.real}.shrink-new`;
    const backup = `${h.real}.pre-shrink`;
    const hash = sha(h.real);
    rebuiltInto(h);
    linkSync(h.real, backup); // the link was made, the rename was not
    const h2 = harness({ dbFile: h.real, state: interrupted("swapping", { db: h.real, tmp, backup, newIno: statSync(tmp).ino }) });
    h2.setRunning(false);
    assert.deepEqual(await h2.engine.boot(), { action: "rolled-back" });
    assert.equal(sha(h.real), hash);
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.equal(h2.isRunning(), true);
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart after the swap where opencode will not answer puts the original back", async () => {
  const h = harness();
  try {
    const tmp = `${h.real}.shrink-new`;
    const backup = `${h.real}.pre-shrink`;
    const hash = sha(h.real);
    rebuiltInto(h);
    const newIno = statSync(tmp).ino;
    linkSync(h.real, backup);
    renameSync(tmp, h.real);
    const h2 = harness({ dbFile: h.real, state: interrupted("starting", { db: h.real, tmp, backup, newIno }), waitAnswering: async () => false });
    assert.deepEqual(await h2.engine.boot(), { action: "finished" });
    assert.equal(sha(h.real), hash, "the original is back");
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.equal(h2.saved().step, "failed");
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("FR-008: a restart after the swap with no backup left and opencode slow to answer treats the shrink as done and leaves opencode running", async () => {
  const h = harness();
  try {
    const tmp = `${h.real}.shrink-new`;
    const backup = `${h.real}.pre-shrink`;
    rebuiltInto(h);
    const newIno = statSync(tmp).ino;
    renameSync(tmp, h.real); // swapped; the backup was already deleted, the "done" marker was not saved
    const rebuilt = sha(h.real);
    const h2 = harness({ dbFile: h.real, state: interrupted("starting", { db: h.real, tmp, backup, newIno }), waitAnswering: async () => false });
    assert.deepEqual(await h2.engine.boot(), { action: "finished" });
    assert.equal(h2.events.includes("stop"), false, "opencode is not stopped");
    assert.equal(h2.isRunning(), true);
    assert.equal(sha(h.real), rebuilt, "the rebuilt file stays in place");
    assert.deepEqual(files(h.dir), ["opencode.db"]);
    assert.equal(h2.saved().step, "done");
    assert.equal(h2.saved().error ?? null, null);
    h2.cleanup();
  } finally {
    h.cleanup();
  }
});

test("a check does not start while a restart recovery is still owed", async () => {
  const h = harness({ state: interrupted("rebuilding", { db: "/x" }) });
  try {
    assert.deepEqual(await h.run(), { run: false, reason: "interrupted" });
    assert.deepEqual(h.events, []);
  } finally {
    h.cleanup();
  }
});
