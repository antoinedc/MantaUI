// The archive's mover (#93). The history file and the archive are real files; OpenCode is a stand-in that deletes from the fixture. The
// same move is made against the real OpenCode by scripts/opencode-v2/history-archive.e2e.mjs.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { createHistoryArchive } from "./historyArchive.mjs";
import { archivePath } from "./historyArchiveFile.mjs";
import { runArchiveWrite } from "./historyArchiveWorker.mjs";
import { createHistoryMover, selectMovable, IDLE_MS, MIN_FREE_BYTES } from "./historyMover.mjs";
import { protectionSources, readProtected } from "./historyProtection.mjs";
import { runDbTask } from "./dbOffload.mjs";

const DAY = 24 * 3_600_000;
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime(); // noon: outside the night window
const ago = (days) => NOW - days * DAY;
const conv = (id, days, extra = {}) => ({ id, timeCreated: ago(days), timeUpdated: ago(days), directory: "/repo", title: id, ...extra });
const said = (id, sessionId, days, text = id) => ({ id, sessionId, timeCreated: ago(days), data: { role: "user", text } });

const seed = () => ({
  sessions: [conv("ses_old", 30), conv("ses_sub", 30, { parentId: "ses_old" }), conv("ses_subsub", 29, { parentId: "ses_sub" }), conv("ses_new", 3)],
  messages: [said("msg_o1", "ses_old", 30), said("msg_o2", "ses_old", 20), said("msg_s1", "ses_sub", 30), said("msg_ss", "ses_subsub", 29), said("msg_n1", "ses_new", 3)],
});

const sql = (path, fn) => {
  const db = new DatabaseSync(path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const liveIds = (fx) => sql(fx.dbPath, (db) => db.prepare("SELECT id FROM session_v2 ORDER BY id").all().map((r) => r.id));
const archivedIds = (fx) => (existsSync(archivePath(fx.dbPath)) ? sql(archivePath(fx.dbPath), (db) => db.prepare("SELECT id FROM session_v2 ORDER BY id").all().map((r) => r.id)) : []);
const liveMessages = (fx, id) => sql(fx.dbPath, (db) => db.prepare("SELECT count(*) AS n FROM session_message WHERE session_id = ?").get(id).n);

const SOURCE_NAMES = ["windows", "runningSessions", "queuedSessions", "waitingSessions", "projectChats", "internalSessions"];

/** Real protection sources over temp store files; `facts` overrides what each answers. */
function sources(dir, facts = {}) {
  const fns = Object.fromEntries(SOURCE_NAMES.map((n) => [n, async () => facts[n]?.() ?? []]));
  return protectionSources({
    ...fns,
    jobs: async () => (facts.jobs ? facts.jobs() : []),
    routinesPath: join(dir, "routines.json"),
    schedulePath: join(dir, "schedule.json"),
    webhooksPath: join(dir, "webhooks.json"),
  });
}

async function world(fn, { data = seed(), facts = {}, moverDeps = {}, onRemove, info, prepare } = {}) {
  const fx = await createFixtureDb(data);
  const dir = mkdtempSync(join(tmpdir(), "history-mover-"));
  try {
    sql(fx.dbPath, (db) => {
      db.exec("ALTER TABLE session_v2 ADD COLUMN revert TEXT");
      prepare?.(db);
    });
    await withFixtureDb(fx, async () => {
      const removed = [];
      const lines = [];
      const slept = [];
      const deleted = [];
      const history = createHistoryArchive({ run: runDbTask, onDeleted: (id) => deleted.push(id), log: { warn: (m) => lines.push(m), log: (m) => lines.push(m) } });
      const engine = {
        info: async (id) => {
          await info?.(id);
          return sql(fx.dbPath, (db) => {
            const r = db.prepare("SELECT * FROM session_v2 WHERE id = ?").get(id);
            return { id, ...(r.parent_id ? { parentID: r.parent_id } : {}), title: r.title, location: { directory: r.directory }, time: { created: r.time_created, updated: r.time_updated } };
          });
        },
        remove: async (id) => {
          await onRemove?.(id, { fx, history });
          sql(fx.dbPath, (db) => {
            db.prepare("DELETE FROM session_message WHERE session_id = ?").run(id);
            db.prepare("DELETE FROM session_v2 WHERE id = ?").run(id);
          });
          removed.push(id);
        },
      };
      const protection = sources(dir, facts);
      const mover = createHistoryMover({
        dbPath: () => fx.dbPath,
        read: runDbTask,
        write: runArchiveWrite,
        archive: history,
        readProtected: () => readProtected(protection),
        chainOf: (id) => [id],
        engine,
        freeDiskBytes: async () => 100 * MIN_FREE_BYTES,
        now: () => NOW,
        sleep: async (ms) => void slept.push(ms),
        log: (l) => lines.push(l),
        ...moverDeps,
      });
      await fn({ fx, dir, mover, history, removed, lines, slept, deleted });
    });
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an idle tree moves whole, subagents deepest first, paced; a recent conversation stays", () =>
  world(async ({ fx, mover, removed, lines, slept, history, deleted }) => {
    await mover.runNow();
    assert.deepEqual(removed, ["ses_subsub", "ses_sub", "ses_old"]);
    assert.deepEqual(liveIds(fx), ["ses_new"]);
    assert.deepEqual(archivedIds(fx), ["ses_old", "ses_sub", "ses_subsub"]);
    assert.deepEqual(slept, [2000, 2000, 2000]);
    assert.match(lines.join("\n"), /moved ses_old \(\+2\): 3 conversation\(s\), 4 messages, /);
    assert.doesNotMatch(lines.join("\n"), /msg_|"text"/);
    // OpenCode's "deleted" for them reaches nobody, and nothing runs the deletion reactions
    for (const id of removed) assert.equal(history.swallows({ type: "session.deleted", data: { sessionID: id } }), true);
    assert.deepEqual(deleted, []);
  }));

const PROTECTIONS = {
  "open in the sidebar": { facts: { windows: () => ["ses_old"] } },
  running: { facts: { runningSessions: () => ["ses_sub"] } },
  "with a queued message": { facts: { queuedSessions: () => ["ses_old"] } },
  "waiting on the user": { facts: { waitingSessions: () => ["ses_subsub"] } },
  "a project's current chat": { facts: { projectChats: () => ["ses_old"] } },
  "Manta's own": { facts: { internalSessions: () => new Set(["ses_old"]) } },
  "an unfinished task": { facts: { jobs: () => [{ status: "running", childSessionID: "ses_sub" }] } },
  "the chat of an unfinished task": { facts: { jobs: () => [{ status: "paused", parentSessionID: "ses_old" }] } },
  "an unfinished routine run": { file: ["routines.json", { runs: [{ status: "needs_input", sessionID: "ses_old" }] }] },
  "the target of a schedule": { file: ["schedule.json", { jobs: [{ sessionID: "ses_old" }] }] },
  "the target of a webhook": { file: ["webhooks.json", { hooks: [{ sessionID: "ses_old" }] }] },
};

for (const [name, { facts, file }] of Object.entries(PROTECTIONS)) {
  test(`a tree stays when a conversation of it is ${name}`, () =>
    world(
      async ({ fx, dir, mover, removed }) => {
        if (file) writeFileSync(join(dir, file[0]), JSON.stringify(file[1]));
        await mover.runNow();
        assert.deepEqual(removed, []);
        assert.equal(liveIds(fx).length, 4);
        assert.deepEqual(archivedIds(fx), []);
      },
      { facts },
    ));
}

test("finished tasks and runs protect nothing", () =>
  world(
    async ({ dir, mover, removed }) => {
      writeFileSync(join(dir, "routines.json"), JSON.stringify({ runs: [{ status: "done", sessionID: "ses_old" }] }));
      await mover.runNow();
      assert.equal(removed.length, 3);
    },
    { facts: { jobs: () => [{ status: "done", childSessionID: "ses_old" }] } },
  ));

const unreadable = () => {
  throw new Error("boom");
};
const UNREADABLE = {
  ...Object.fromEntries(SOURCE_NAMES.map((n) => [n, { facts: { [n]: unreadable } }])),
  "task records": { facts: { jobs: () => null } },
  "routines.json": { file: "routines.json" },
  "schedule.json": { file: "schedule.json" },
  "webhooks.json": { file: "webhooks.json" },
};

for (const [name, { facts, file }] of Object.entries(UNREADABLE)) {
  test(`nothing moves when ${name} can't be read, and the log says so`, () =>
    world(
      async ({ dir, mover, removed, lines, fx }) => {
        if (file) writeFileSync(join(dir, file), "{ not json");
        await mover.runNow();
        assert.deepEqual(removed, []);
        assert.deepEqual(archivedIds(fx), []);
        assert.match(lines.join("\n"), /pass skipped: couldn't read what may move/);
      },
      { facts },
    ));
}

test("a continued conversation moves only when every part is idle, then whole", () => {
  const data = { sessions: [conv("ses_first", 60), conv("ses_second", 3)], messages: [said("msg_a", "ses_first", 60), said("msg_b", "ses_second", 3)] };
  const chainOf = () => ["ses_first", "ses_second"];
  return world(
    async ({ fx, mover, removed }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      sql(fx.dbPath, (db) => {
        db.prepare("UPDATE session_v2 SET time_updated = ?, time_created = ? WHERE id = 'ses_second'").run(ago(20), ago(20));
        db.prepare("UPDATE session_message SET time_created = ? WHERE session_id = 'ses_second'").run(ago(20));
      });
      await mover.runNow();
      assert.deepEqual(archivedIds(fx), ["ses_first", "ses_second"]);
    },
    { data, moverDeps: { chainOf } },
  );
});

test("an undo in progress or rows in another OpenCode table keep a tree where it is, and are counted", () =>
  world(
    async ({ mover, removed, lines }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.match(lines.join("\n"), /kept where they are: 1 with an undo in progress, 1 with other OpenCode data, 0 whose/);
    },
    {
      data: { sessions: [conv("ses_undo", 30), conv("ses_blob", 30)], messages: [] },
      prepare: (db) => {
        db.exec("UPDATE session_v2 SET revert = '{}' WHERE id = 'ses_undo'");
        db.exec("CREATE TABLE session_asset (id TEXT, session_id TEXT); INSERT INTO session_asset VALUES ('a', 'ses_blob')");
      },
    },
  ));

test("a delete that takes over a second ends the pass", () => {
  let clock = NOW;
  const data = { sessions: [conv("ses_a", 40), conv("ses_b", 30)], messages: [] };
  return world(
    async ({ mover, removed, lines }) => {
      await mover.runNow();
      assert.deepEqual(removed, ["ses_a"]);
      assert.match(lines.join("\n"), /pass ended: a delete took 1500 ms/);
      await mover.runNow();
      assert.deepEqual(removed, ["ses_a", "ses_b"]);
    },
    { data, onRemove: () => (clock += 1500), moverDeps: { now: () => clock } },
  );
});

test("a pass makes at most 100 deletes", () => {
  const data = { sessions: Array.from({ length: 103 }, (_, i) => conv(`ses_${String(i).padStart(3, "0")}`, 30)), messages: [] };
  return world(
    async ({ mover, removed }) => {
      await mover.runNow();
      assert.equal(removed.length, 100);
      await mover.runNow();
      assert.equal(removed.length, 103);
    },
    { data },
  );
});

/** `n` idle one-conversation trees of `messages` messages each. */
const big = (n, messages = 501) => ({
  sessions: Array.from({ length: n }, (_, i) => conv(`ses_big${String(i).padStart(2, "0")}`, 30)),
  messages: Array.from({ length: n }, (_, i) => Array.from({ length: messages }, (__, j) => said(`msg_${i}_${j}`, `ses_big${String(i).padStart(2, "0")}`, 30, "x"))).flat(),
});
const at = (day, hour, minute = 0) => new Date(2026, 5, day, hour, minute).getTime();

test("a large tree stays by day, nothing running or not, and moves from 02:00 to 05:00", () => {
  let clock = NOW;
  return world(
    async ({ mover, removed }) => {
      for (const time of [NOW, at(16, 1, 59), at(16, 5)]) {
        clock = time;
        await mover.runNow();
        assert.deepEqual(removed, [], new Date(time).toTimeString());
      }
      clock = at(17, 2);
      await mover.runNow();
      assert.deepEqual(removed, ["ses_big00"]);
    },
    { data: big(1), moverDeps: { now: () => clock } },
  );
});

test("a tree of 500 messages is not large: it moves by day", () =>
  world(
    async ({ mover, removed }) => {
      await mover.runNow();
      assert.equal(removed.length, 1);
    },
    { data: big(1, 500) },
  ));

test("at most 20 large trees a night, and only the ones really moved are counted", () => {
  let clock = at(16, 3);
  return world(
    async ({ mover, removed, fx }) => {
      await mover.runNow();
      // the oldest one changed while it was being moved, so it stayed: 20 others went
      assert.equal(removed.length, 20);
      assert.ok(!removed.includes("ses_big00"));
      await mover.runNow();
      assert.equal(removed.length, 20);
      clock = at(17, 3);
      await mover.runNow();
      assert.equal(removed.length, 22);
      assert.equal(liveIds(fx).length, 0);
    },
    {
      data: big(22),
      moverDeps: {
        now: () => clock,
        write: (() => {
          let changed = false;
          return async (op, args) => {
            const out = await runArchiveWrite(op, args);
            if (op === "copy" && !changed) {
              changed = true;
              sql(args.livePath, (db) => db.prepare("UPDATE session_v2 SET title = 'renamed' WHERE id = ?").run(args.sessions[0].id));
            }
            return out;
          };
        })(),
      },
    },
  );
});

test("with less than 2 GB left after the copy nothing moves", () =>
  world(
    async ({ fx, mover, removed, lines }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.deepEqual(archivedIds(fx), []);
      assert.match(lines.join("\n"), /pass skipped: less than 1\.9 GB of disk would be left/);
    },
    { moverDeps: { freeDiskBytes: async () => MIN_FREE_BYTES } },
  ));

test("nothing moves during an upgrade, or while paused", () =>
  world(
    async ({ mover, removed }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
    },
    { moverDeps: { blocked: () => "an upgrade is running" } },
  ).then(() =>
    world(async ({ mover, removed }) => {
      await mover.pause();
      await mover.runNow();
      assert.deepEqual(removed, []);
      mover.resume();
      await mover.runNow();
      assert.equal(removed.length, 3);
    }),
  ));

test("a disk that fills during the copy: the history file untouched, no half archive, nothing deleted", () =>
  world(async ({ fx, mover, removed, lines }) => {
    // an earlier move made the archive; now the third message of the next one can't be written
    await runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_new", info: { id: "ses_new" } }] });
    await runArchiveWrite("remove", { livePath: fx.dbPath, ids: ["ses_new"] });
    sql(archivePath(fx.dbPath), (db) => db.exec("CREATE TRIGGER full BEFORE INSERT ON session_message WHEN NEW.id = 'msg_s1' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"));
    await mover.runNow();
    assert.deepEqual(removed, []);
    assert.equal(liveIds(fx).length, 4);
    assert.deepEqual(archivedIds(fx), []);
    assert.match(lines.join("\n"), /couldn't move ses_old .*disk is full/);
  }));

test("the read-back check catches a copy that differs in one byte of one message, one column, or one side row", async () => {
  const fx = await createFixtureDb({ sessions: [conv("ses_old", 30)], messages: [said("msg_1", "ses_old", 30)] });
  try {
    sql(fx.dbPath, (db) => db.exec("CREATE TABLE instruction_state (session_id TEXT, v TEXT); INSERT INTO instruction_state VALUES ('ses_old', 'a')"));
    const copy = () => runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_old", info: { id: "ses_old" } }] });
    const differs = () => runArchiveWrite("verify", { livePath: fx.dbPath, ids: ["ses_old"] });
    await copy();
    assert.deepEqual(await differs(), []);
    for (const change of ["UPDATE session_message SET data = '{}'", "UPDATE session_v2 SET title = 'other'", "UPDATE instruction_state SET v = 'b'", "DELETE FROM session_message"]) {
      await copy();
      sql(fx.dbPath, (db) => db.exec(change));
      assert.deepEqual(await differs(), ["ses_old"], change);
    }
  } finally {
    fx.close();
  }
});

test("a conversation that changes after the copy stays, and its copy goes", () =>
  world(
    async ({ fx, mover, removed }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.deepEqual(archivedIds(fx), []);
      assert.equal(liveMessages(fx, "ses_old"), 2);
    },
    {
      data: { sessions: [conv("ses_old", 30)], messages: [said("msg_1", "ses_old", 30), said("msg_2", "ses_old", 30)] },
      moverDeps: {
        write: async (op, args) => {
          const out = await runArchiveWrite(op, args);
          // OpenCode edits a message without moving any date
          if (op === "copy") sql(args.livePath, (db) => db.prepare("UPDATE session_message SET data = '{\"text\":\"edited\"}' WHERE id = 'msg_2'").run());
          return out;
        },
      },
    },
  ));

test("a tree that becomes protected after the copy stays", () => {
  let copied = false;
  return world(
    async ({ fx, mover, removed }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.deepEqual(archivedIds(fx), []);
    },
    {
      facts: { windows: () => (copied ? ["ses_old"] : []) },
      moverDeps: {
        write: async (op, args) => {
          const out = await runArchiveWrite(op, args);
          if (op === "copy") copied = true;
          return out;
        },
      },
    },
  );
});

test("a message sent while its conversation moves waits for the move, then brings it back", () => {
  const sent = [];
  let during;
  return world(
    async ({ mover }) => {
      await mover.runNow();
      await during;
      assert.equal(sent[0], "moved", "the prompt must not reach OpenCode before the deletes are done");
      assert.ok(sent.some((c) => c.endsWith("/api/experimental/session/import")));
      assert.ok(sent.at(-1).endsWith("/api/session/ses_old/prompt"));
    },
    {
      data: { sessions: [conv("ses_old", 30)], messages: [said("msg_1", "ses_old", 30)] },
      onRemove: async (id, { fx, history }) => {
        const forward = async (url, init) => {
          sent.push(new URL(url).pathname);
          if (url.endsWith("/import")) {
            const { info, messages } = JSON.parse(init.body);
            sql(fx.dbPath, (db) => {
              db.prepare("INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?,?,?,?,?)").run(info.id, info.location.directory, info.title, info.time.created, info.time.updated);
              messages.forEach(({ id: mid, type, ...d }, seq) => db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)").run(mid, info.id, type, seq, d.time.created, d.time.created, JSON.stringify(d)));
            });
          }
          return new Response("{}");
        };
        during = history.request("http://oc/api/session/ses_old/prompt", { method: "POST", body: "{}" }, forward);
        // time enough for the request to get through, were it not held
        await new Promise((r) => setTimeout(r, 200));
        sent.push("moved");
      },
    },
  );
});

test("a move cut off after a delete keeps the copy, and the next pass finishes it", () => {
  let fail = true;
  return world(
    async ({ fx, mover, removed, lines }) => {
      await mover.runNow();
      assert.deepEqual(removed, ["ses_subsub"]);
      assert.deepEqual(archivedIds(fx), ["ses_old", "ses_sub", "ses_subsub"]);
      assert.match(lines.join("\n"), /couldn't move ses_old .*connection lost/);
      fail = false;
      await mover.runNow();
      assert.deepEqual(liveIds(fx), ["ses_new"]);
      assert.deepEqual(archivedIds(fx), ["ses_old", "ses_sub", "ses_subsub"]);
    },
    {
      onRemove: (id) => {
        if (fail && id === "ses_sub") throw new Error("connection lost");
      },
    },
  );
});

test("a first delete that fails may still have happened: the copy is kept, and the next pass finishes", () => {
  let fail = true;
  return world(
    async ({ fx, mover }) => {
      await mover.runNow();
      assert.deepEqual(archivedIds(fx), ["ses_old", "ses_sub", "ses_subsub"]);
      assert.equal(liveIds(fx).length, 4);
      fail = false;
      await mover.runNow();
      assert.deepEqual(liveIds(fx), ["ses_new"]);
    },
    {
      onRemove: () => {
        if (fail) throw new Error("socket hang up");
      },
    },
  );
});

test("a copy left behind of a conversation that may not move is dropped, the live one stays", () =>
  world(
    async ({ fx, mover, removed }) => {
      await runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_new", info: { id: "ses_new" } }] });
      await mover.runNow();
      assert.ok(!removed.includes("ses_new"));
      assert.ok(liveIds(fx).includes("ses_new"));
      assert.ok(!archivedIds(fx).includes("ses_new"));
    },
  ));

test("a user's delete of a moved conversation leaves no copy, subagents included", () =>
  world(async ({ fx, mover, history, deleted }) => {
    await mover.runNow();
    const res = await history.request("http://oc/api/session/ses_old", { method: "DELETE" }, async () => new Response(null, { status: 204 }));
    assert.equal(res.status, 204);
    assert.deepEqual(archivedIds(fx), []);
    assert.deepEqual(deleted.sort(), ["ses_old", "ses_sub", "ses_subsub"]);
  }));

test("selectMovable: the edge of 14 days, and a protected part that is no longer in the history file", () => {
  const c = (id, lastAt, extra = {}) => ({ id, parentID: null, lastAt, messages: 1, undo: false, otherData: false, ...extra });
  const pick = (conversations, protectedIds = new Set(), chainOf) => selectMovable({ conversations, protectedIds, now: NOW, ...(chainOf ? { chainOf } : {}) }).units.map((u) => u.ids);
  assert.deepEqual(pick([c("ses_a", NOW - IDLE_MS), c("ses_b", NOW - IDLE_MS - 1)]), [["ses_b"]]);
  assert.deepEqual(pick([c("ses_a", 0)], new Set(["ses_head"]), () => ["ses_a", "ses_head"]), []);
  assert.deepEqual(pick([c("ses_kid", 0, { parentID: "ses_gone" })], new Set(["ses_gone"])), []);
  assert.deepEqual(pick([c("ses_kid", 0, { parentID: "ses_p" }), c("ses_p", 0)]), [["ses_p", "ses_kid"]]);
});

test("a copy holding something the live conversation lacks or has differently is kept, and not written over", () =>
  world(
    async ({ fx, mover, removed, lines }) => {
      await runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_old", info: { id: "ses_old" } }] });
      // as after a return that came back different
      sql(fx.dbPath, (db) => db.exec("UPDATE session_message SET data = '{\"text\":\"mangled\"}' WHERE id = 'msg_2'"));
      await mover.runNow();
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.equal(await runDbTask("archiveMessage", { id: "ses_old", messageId: "msg_2" }).then((m) => m.text), "msg_2");
      assert.match(lines.join("\n"), /1 whose archived copy differs/);
    },
    { data: { sessions: [conv("ses_old", 30)], messages: [said("msg_1", "ses_old", 30), said("msg_2", "ses_old", 30)] } },
  ));

// OpenCode is written to directly (not through Manta, so nothing holds it) while the tree's conversations are deleted one by one
const STRAIGHT_WRITES = {
  "a message": "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_late', 'ses_old', 'user', 9, 1, 1, '{}')",
  "a message still waiting to be taken up": "INSERT INTO session_inbox VALUES ('inbox_late', 'ses_old')",
  "a new subagent": "INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated) VALUES ('ses_late', 'ses_old', '/repo', 'late', 1, 1)",
};

for (const [name, write] of Object.entries(STRAIGHT_WRITES)) {
  test(`${name} written straight to OpenCode during a move: that conversation isn't deleted`, () =>
    world(
      async ({ fx, mover, removed, lines }) => {
        await mover.runNow();
        assert.deepEqual(removed, ["ses_subsub", "ses_sub"]);
        assert.ok(liveIds(fx).includes("ses_old"));
        assert.deepEqual(archivedIds(fx), ["ses_sub", "ses_subsub"]);
        assert.match(lines.join("\n"), /stopped ses_old \(\+2\): ses_old changed/);
      },
      {
        prepare: (db) => db.exec("CREATE TABLE session_inbox (id TEXT, session_id TEXT)"),
        onRemove: (id, { fx }) => {
          if (id === "ses_sub") sql(fx.dbPath, (db) => db.exec(write));
        },
      },
    ));
}

/** The real write, then `after(args)` once the copy is made. */
const afterCopy = (after) => async (op, args) => {
  const out = await runArchiveWrite(op, args);
  if (op === "copy") await after(args);
  return out;
};

test("a parent changed between the copy and the first delete: not even its subagents are deleted", () =>
  world(
    async ({ mover, removed, fx }) => {
      await mover.runNow();
      assert.deepEqual(removed, []);
      assert.deepEqual(archivedIds(fx), []);
    },
    // a title: no date moves and no message differs, so only the comparison sees it
    { moverDeps: { write: afterCopy(({ livePath }) => sql(livePath, (db) => db.prepare("UPDATE session_v2 SET title = 'renamed' WHERE id = 'ses_old'").run())) } },
  ));

test("a change already on its way through Manta keeps the tree where it is", () => {
  let answer;
  let sending;
  return world(
    async ({ mover, removed, history, fx }) => {
      sending = history.request("http://oc/api/session/ses_old/prompt", { method: "POST", body: "{}" }, () => new Promise((resolve) => (answer = resolve)));
      await new Promise((r) => setTimeout(r, 100));
      await mover.runNow();
      answer(new Response("{}"));
      await sending;
      assert.deepEqual(removed, []);
      assert.deepEqual(archivedIds(fx), []);
    },
  );
});

test("a read during a move waits for it, and is answered from the archive", () => {
  let reading;
  let asked = 0;
  return world(
    async ({ mover }) => {
      await mover.runNow();
      const res = await reading;
      assert.equal((await res.json()).data.id, "ses_old");
      assert.equal(asked, 0, "OpenCode was asked while it deleted: it can answer 'no such conversation'");
    },
    {
      onRemove: async (id, { history }) => {
        if (reading) return;
        reading = history.request("http://oc/api/session/ses_old", { method: "GET" }, async () => (asked++, new Response("{}", { status: 404 })));
        await new Promise((r) => setTimeout(r, 200));
      },
    },
  );
});

test("a copy that reads back differently from what was written is dropped, and nothing is deleted", () =>
  world(async ({ fx, mover, removed, lines }) => {
    // an earlier move made the archive; now it garbles what it is given
    await runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_new", info: { id: "ses_new" } }] });
    await runArchiveWrite("remove", { livePath: fx.dbPath, ids: ["ses_new"] });
    sql(archivePath(fx.dbPath), (db) => db.exec("CREATE TRIGGER garble AFTER INSERT ON session_v2 BEGIN UPDATE session_v2 SET title = 'garbled' WHERE id = NEW.id; END"));
    await mover.runNow();
    assert.deepEqual(removed, []);
    assert.deepEqual(archivedIds(fx), []);
    assert.match(lines.join("\n"), /couldn't move ses_old .*archived copy differs/);
  }));

// #907 criteria 7-9: "holds more" is order and time too, for a tree old enough to move and for one that is not
const DIFFERENCES = {
  "in content": "UPDATE session_message SET data = '{\"text\":\"mangled\"}' WHERE id = 'msg_2'",
  "in order only": "UPDATE session_message SET seq = 99 WHERE id = 'msg_1'",
  "in the time of a message only": "UPDATE session_message SET time_created = time_created + 1 WHERE id = 'msg_2'",
  "by a message the live one lacks": "DELETE FROM session_message WHERE id = 'msg_2'",
  "by its last message, which the live one lacks": "DELETE FROM session_message WHERE id = 'msg_3'",
};
const twoMessages = (days) => ({ sessions: [conv("ses_old", days)], messages: [said("msg_1", "ses_old", days), said("msg_2", "ses_old", days), said("msg_3", "ses_old", days)] });
const copyOld = (fx) => runArchiveWrite("copy", { livePath: fx.dbPath, sessions: [{ id: "ses_old", info: { id: "ses_old" } }] });
const copied = (fx) => sql(archivePath(fx.dbPath), (db) => db.prepare("SELECT * FROM session_message ORDER BY seq").all());

for (const days of [30, 3]) {
  for (const [name, change] of Object.entries(DIFFERENCES)) {
    test(`a copy that differs ${name} is left as it is, idle ${days} days`, () =>
      world(
        async ({ fx, mover, removed, lines }) => {
          await copyOld(fx);
          const before = copied(fx);
          sql(fx.dbPath, (db) => db.exec(change));
          await mover.runNow();
          await mover.runNow();
          assert.deepEqual(removed, []);
          assert.deepEqual(copied(fx), before);
          assert.equal(lines.filter((l) => /1 whose archived copy differs/.test(l)).length, 1);
        },
        { data: twoMessages(days) },
      ));
  }
}

test("a copy of a conversation that only gained newer messages is dropped", () =>
  world(
    async ({ fx, mover, lines }) => {
      await copyOld(fx);
      sql(fx.dbPath, (db) => db.prepare("INSERT INTO session_message VALUES ('msg_4', 'ses_old', 'user', 9, ?, ?, '{}')").run(ago(3), ago(3)));
      await mover.runNow();
      assert.deepEqual(archivedIds(fx), []);
      assert.doesNotMatch(lines.join("\n"), /copy differs/);
    },
    { data: twoMessages(3) },
  ));

test("the whole read of what may move and the size check get longer than a short read, the re-check under the hold does not", () => {
  const limits = [];
  const sizeLimits = [];
  const read = (task, args, opts) => {
    if (task === "moverCandidates") limits.push([Boolean(args.ids), opts?.timeoutMs]);
    if (task === "moverSize") sizeLimits.push(opts?.timeoutMs);
    return runDbTask(task, args, opts);
  };
  return world(
    async ({ mover }) => {
      await mover.runNow();
      assert.deepEqual(limits, [
        [false, 120_000],
        [true, undefined],
      ]);
      assert.deepEqual(sizeLimits, [120_000]);
    },
    { moverDeps: { read } },
  );
});

test("a user's delete already on its way when the copy lands is not taken for the mover's own, subagents included", () => {
  let history;
  let answer;
  let sent;
  return world(
    async (w) => {
      history = w.history;
      const announced = [];
      const hold = history.hold;
      // OpenCode's "deleted" arrives here: the archive already lists the copy, which is not dropped yet
      history.hold = (ids) => {
        for (const id of ids) announced.push([id, history.swallows({ type: "session.deleted", data: { sessionID: id } })]);
        return hold(ids);
      };
      await w.mover.runNow();
      assert.deepEqual(announced.sort(), [
        ["ses_old", false],
        ["ses_sub", false],
        ["ses_subsub", false],
      ]);
      assert.deepEqual(w.removed, []);
      assert.deepEqual(archivedIds(w.fx), []);
      answer(new Response(null, { status: 204 }));
      await sent;
    },
    {
      // sent before the archive knows the conversation, still unanswered when the copy is in it
      info: (id) => {
        if (id === "ses_old") sent = history.request("http://oc/api/session/ses_old", { method: "DELETE" }, () => new Promise((resolve) => (answer = resolve)));
      },
    },
  );
});

test("a user's delete that failed leaves the mover's own delete unannounced", () =>
  world(async ({ mover, history, removed }) => {
    await history.request("http://oc/api/session/ses_old", { method: "DELETE" }, async () => new Response("{}", { status: 500 }));
    await history.request("http://oc/api/session/ses_old", { method: "DELETE" }, async () => {
      throw new Error("socket hang up");
    }).catch(() => {});
    await mover.runNow();
    assert.equal(removed.length, 3);
    for (const id of removed) assert.equal(history.swallows({ type: "session.deleted", data: { sessionID: id } }), true);
  }));

test("a user's delete that waits for the move: the mover's own delete stays unannounced, so the clean-up runs once", () => {
  let deletion;
  const announced = [];
  return world(
    async ({ mover, deleted }) => {
      await mover.runNow();
      assert.equal((await deletion).status, 204);
      assert.deepEqual(announced, [true, true, true]);
      assert.deepEqual(deleted.sort(), ["ses_old", "ses_sub", "ses_subsub"]);
    },
    {
      onRemove: async (id, { history }) => {
        deletion ??= history.request("http://oc/api/session/ses_old", { method: "DELETE" }, async () => new Response(null, { status: 204 }));
        await new Promise((r) => setTimeout(r, 100));
        // OpenCode announces this delete while the user's still waits here
        announced.push(history.swallows({ type: "session.deleted", data: { sessionID: id } }));
      },
    },
  );
});
