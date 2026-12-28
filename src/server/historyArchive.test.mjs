// The one request seam of the conversation archive (#93) and its event filter. OpenCode here is a stand-in that keeps the fixture's
// history file; the shapes are compared with the real one by scripts/opencode-v2/history-archive.e2e.mjs.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archiveFixtureSessions, createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { createHistoryArchive, RETURN_FAILED_MESSAGE, UNREADABLE_MESSAGE } from "./historyArchive.mjs";
import { archivePath } from "./historyArchiveFile.mjs";
import { runDbTask } from "./dbOffload.mjs";
import { forgetKeptFiles } from "./uploads.mjs";

const BASE = "http://oc";
const seed = () => ({
  sessions: [
    { id: "ses_root", directory: "/repo", title: "root chat", timeCreated: 1, timeUpdated: 10 },
    { id: "ses_sub", parentId: "ses_root", directory: "/repo", title: "sub", timeCreated: 2, timeUpdated: 9 },
    { id: "ses_other", directory: "/repo", title: "other", timeCreated: 3, timeUpdated: 8 },
    { id: "ses_live", directory: "/repo", title: "live", timeCreated: 4, timeUpdated: 50 },
  ],
  messages: [
    ...[1, 2, 3, 4, 5].map((n) => ({ id: `msg_r${n}`, sessionId: "ses_root", timeCreated: n, data: { role: "user", text: `r${n}` } })),
    { id: "msg_s1", sessionId: "ses_sub", timeCreated: 6, data: { role: "user", text: "s1" } },
    { id: "msg_o1", sessionId: "ses_other", timeCreated: 7, data: { role: "user", text: "o1" } },
  ],
});

/** OpenCode's import, lists and deletes over the fixture's history file; records what it was asked. */
function engine(dbPath, { importStatus = null, answerAfterImport = 200, alter = (m) => m } = {}) {
  const calls = [];
  const sql = (fn) => {
    const db = new DatabaseSync(dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const forward = async (url, init) => {
    const { pathname, search, searchParams } = new URL(url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${pathname}${search}`);
    if (pathname === "/api/experimental/session/import") {
      const { info, messages } = JSON.parse(init.body);
      if (importStatus) return new Response("refused", { status: importStatus });
      const there = sql((db) => db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(info.id));
      if (there) return new Response("exists", { status: 409 });
      // as OpenCode: a child can't be imported before its parent
      if (info.parentID && !sql((db) => db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(info.parentID))) return new Response("no parent", { status: 404 });
      sql((db) => {
        db.prepare("INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated) VALUES (?,?,?,?,?,?)").run(info.id, info.parentID ?? null, info.location.directory, info.title, info.time.created, info.time.updated);
        const add = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)");
        messages.map(alter).forEach(({ id, type, ...data }, seq) => add.run(id, info.id, type, seq, data.time.created, data.time.created, JSON.stringify(data)));
      });
      return new Response("{}", { status: answerAfterImport });
    }
    if (pathname === "/api/session" && method === "GET") {
      const dir = searchParams.get("directory");
      const data = searchParams.get("cursor") ? [] : sql((db) => db.prepare("SELECT id FROM session_v2 WHERE directory = ? ORDER BY time_updated DESC").all(dir ?? "")).map((r) => ({ id: r.id }));
      return Response.json({ data, cursor: { previous: null, next: data.length ? "live-next" : null } });
    }
    return new Response(method === "GET" ? '{"data":"from opencode"}' : "{}", { status: 200 });
  };
  return { calls, forward, imports: () => calls.filter((c) => c.includes("/import")).length, live: (id) => sql((db) => db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(id)) !== undefined };
}

async function world(fn, { archived = ["ses_root", "ses_sub", "ses_other"], engineOptions, deps } = {}) {
  const fx = await createFixtureDb(seed());
  try {
    await withFixtureDb(fx, async () => {
      await archiveFixtureSessions(fx.dbPath, archived);
      const oc = engine(fx.dbPath, engineOptions);
      const tasks = [];
      const deleted = [];
      const warnings = [];
      const history = createHistoryArchive({
        run: (task, args, opts) => (tasks.push(task), runDbTask(task, args, opts)),
        onDeleted: (id) => deleted.push(id),
        log: { warn: (m) => warnings.push(m) },
        ...deps,
      });
      const ask = (method, path, body) => history.request(BASE + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }, oc.forward);
      const get = async (path) => (await ask("GET", path)).json();
      await fn({ fx, oc, history, ask, get, tasks, deleted, warnings });
    });
  } finally {
    fx.close();
  }
}
const archivedIds = (fx) => {
  const db = new DatabaseSync(archivePath(fx.dbPath), { readOnly: true });
  try {
    return db.prepare("SELECT id FROM session_v2 ORDER BY id").all().map((r) => r.id);
  } finally {
    db.close();
  }
};

test("an archived conversation is read from the archive, without asking OpenCode", () =>
  world(async ({ oc, get, ask }) => {
    assert.equal((await get("/api/session/ses_root")).data.title, "root chat");
    assert.deepEqual((await get("/api/session/ses_root/message/msg_r2")).data, { id: "msg_r2", type: "user", text: "r2", time: { created: 2 } });
    for (const list of ["inbox", "form", "permission"]) assert.deepEqual(await get(`/api/session/ses_root/${list}`), { data: [] });
    assert.deepEqual((await get("/api/session?parentID=ses_root")).data.map((s) => s.id), ["ses_sub"]);
    const missing = await ask("GET", "/api/session/ses_root/message/msg_nope");
    assert.equal(missing.status, 404);
    assert.deepEqual(oc.calls, []);
  }));

test("messages page like OpenCode's: newest first, a cursor each way, type, limit", () =>
  world(async ({ get, ask }) => {
    const texts = (b) => b.data.map((m) => m.text);
    const first = await get("/api/session/ses_root/message?limit=2");
    assert.deepEqual(texts(first), ["r5", "r4"]);
    const second = await get(`/api/session/ses_root/message?limit=2&cursor=${first.cursor.next}`);
    assert.deepEqual(texts(second), ["r3", "r2"]);
    assert.deepEqual(texts(await get(`/api/session/ses_root/message?limit=2&cursor=${second.cursor.previous}`)), ["r5", "r4"]);
    assert.deepEqual(texts(await get("/api/session/ses_root/message?order=asc&limit=3")), ["r1", "r2", "r3"]);
    assert.deepEqual(await get("/api/session/ses_root/message?type=assistant"), { data: [], cursor: { previous: null, next: null } });
    for (const bad of ["limit=0", "limit=201", "type=nope", `order=asc&cursor=${first.cursor.next}`, "cursor=abc"]) assert.equal((await ask("GET", `/api/session/ses_root/message?${bad}`)).status, 400, bad);
  }));

test("a request for a live conversation is forwarded with no read at all", () =>
  world(async ({ oc, ask, tasks, history }) => {
    await history.load();
    tasks.length = 0;
    await ask("GET", "/api/session/ses_live/message");
    await ask("POST", "/api/session/ses_live/prompt", { text: "hi" });
    assert.deepEqual(tasks, []);
    assert.equal(oc.calls.length, 2);
  }));

test("a change brings the whole tree back, parents first, then is forwarded; the copy is dropped", () =>
  world(async ({ fx, oc, ask }) => {
    await ask("POST", "/api/session/ses_sub/prompt", { text: "go on" });
    assert.deepEqual(oc.calls, ["POST /api/experimental/session/import", "POST /api/experimental/session/import", "POST /api/session/ses_sub/prompt"]);
    assert.ok(oc.live("ses_root") && oc.live("ses_sub"));
    assert.deepEqual(archivedIds(fx), ["ses_other"]);
  }));

test("two changes at once import each conversation once", () =>
  world(async ({ oc, ask }) => {
    await Promise.all([ask("POST", "/api/session/ses_root/prompt", { text: "a" }), ask("POST", "/api/session/ses_sub/prompt", { text: "b" }), ask("POST", "/api/session/ses_root/compact")]);
    assert.equal(oc.imports(), 2);
  }));

// The two orderings of "two changes at once" a loaded machine can produce, forced: the history reads are held back by hand.
const gate = () => {
  let open;
  const opened = new Promise((r) => (open = r));
  return { open, opened };
};
/** `run` for createHistoryArchive: `hold(task, nth, read)` decides when the nth read of a task runs and is answered. */
const heldRun = (hold) => {
  const seen = new Map();
  return (task, args, opts) => {
    seen.set(task, (seen.get(task) ?? 0) + 1);
    return hold(task, seen.get(task), () => runDbTask(task, args, opts));
  };
};

// Both forced orderings name their reads by the order they are ASKED for (the first change's first), never by which finishes first.
test("a change whose read of the tree is answered after another change brought it back is still sent", { timeout: 30_000 }, () => {
  const secondLooked = gate(); // the second change has seen the conversation as archived
  const firstAskedTree = gate();
  const secondReadTree = gate();
  const firstSent = gate();
  return world(
    async ({ oc, ask }) => {
      const first = ask("POST", "/api/session/ses_other/prompt", { text: "a" }).finally(firstSent.open);
      const second = ask("POST", "/api/session/ses_other/compact");
      assert.deepEqual((await Promise.all([first, second])).map((r) => r.status), [200, 200]);
      assert.equal(oc.imports(), 1);
      assert.equal(oc.calls.at(-1), "POST /api/session/ses_other/compact");
    },
    {
      deps: {
        run: heldRun(async (task, nth, read) => {
          if (task === "archiveTree" && nth === 1) firstAskedTree.open();
          // nothing is imported before the second change has read the tree
          if (task === "archiveImportBody") await secondReadTree.opened;
          const out = await read();
          if (task === "archiveState" && nth === 1) await secondLooked.opened;
          if (task === "archiveState" && nth === 2) {
            secondLooked.open();
            await firstAskedTree.opened;
          }
          if (task === "archiveTree" && nth === 2) {
            secondReadTree.open();
            await firstSent.opened;
          }
          return out;
        }),
      },
    },
  );
});

test("a change that finds the conversation live while it is still being brought back waits for the return", { timeout: 30_000 }, () => {
  const imported = gate();
  const secondLooked = gate();
  return world(
    async ({ fx, oc, history }) => {
      let seq = 10;
      // as OpenCode: a prompt adds a message, so one sent too early makes the returned copy differ from the archived one
      const forward = async (url, init) => {
        const res = await oc.forward(url, init);
        if (url.endsWith("/import")) imported.open();
        if (url.endsWith("/prompt")) {
          const db = new DatabaseSync(fx.dbPath);
          db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_other', 'user', ?, 99, 99, '{}')").run(`msg_${JSON.parse(init.body).text}`, ++seq);
          db.close();
        }
        return res;
      };
      const send = (text) => history.request(`${BASE}/api/session/ses_other/prompt`, { method: "POST", body: JSON.stringify({ text }) }, forward);
      assert.deepEqual((await Promise.all([send("a"), send("b")])).map((r) => r.status), [200, 200]);
    },
    {
      deps: {
        run: heldRun(async (task, nth, read) => {
          if (task === "archiveState" && nth === 2) {
            await imported.opened;
            const out = await read();
            secondLooked.open();
            return out;
          }
          if (task === "archiveCompare") {
            await secondLooked.opened;
            await new Promise((r) => setImmediate(r)); // whatever the second change does with its answer happens first
          }
          return read();
        }),
      },
    },
  );
});

test("every other method, and any other read, counts as a change", () =>
  world(async ({ oc, ask }) => {
    await ask("PATCH", "/api/session/ses_other", { title: "x" });
    assert.equal(oc.imports(), 1);
    await ask("GET", "/api/session/ses_root/context");
    assert.equal(oc.imports(), 3);
  }));

test("500 archived conversations read in bulk bring none back", async () => {
  const sessions = Array.from({ length: 500 }, (_, i) => ({ id: `ses_${i}`, directory: "/bulk", timeUpdated: i }));
  const fx = await createFixtureDb({ sessions, messages: sessions.map((s) => ({ id: `msg_${s.id}`, sessionId: s.id, data: { role: "user", text: "x" } })) });
  try {
    await withFixtureDb(fx, async () => {
      await archiveFixtureSessions(fx.dbPath);
      const oc = engine(fx.dbPath);
      const history = createHistoryArchive();
      for (const s of sessions) {
        for (const path of ["", "/message", "/inbox", "/form", "/permission"]) assert.equal((await history.request(`${BASE}/api/session/${s.id}${path}`, {}, oc.forward)).status, 200);
      }
      assert.deepEqual(oc.calls, []);
      assert.equal(fx.rowCount("session_v2"), 0);
    });
  } finally {
    fx.close();
  }
});

test("an import answering 'already exists' is compared, then finished", () =>
  world(
    async ({ fx, oc, ask }) => {
      await ask("POST", "/api/session/ses_other/prompt", { text: "hi" });
      assert.equal(oc.calls.at(-1), "POST /api/session/ses_other/prompt");
      assert.deepEqual(archivedIds(fx), ["ses_root", "ses_sub"]);
    },
    { engineOptions: { answerAfterImport: 409 } },
  ));

for (const [name, engineOptions] of [
  ["the import is refused", { importStatus: 500 }],
  ["what came back differs", { alter: (m) => ({ ...m, text: "changed" }) }],
]) {
  test(`${name}: the fixed sentence, the copy untouched, the message not sent`, () =>
    world(
      async ({ fx, oc, ask, warnings }) => {
        await assert.rejects(ask("POST", "/api/session/ses_other/prompt", { text: "hi" }), { message: RETURN_FAILED_MESSAGE, rpcStatus: 503 });
        assert.ok(!oc.calls.some((c) => c.endsWith("/prompt")));
        assert.deepEqual(archivedIds(fx), ["ses_other", "ses_root", "ses_sub"]);
        assert.equal(warnings.length, 1);
      },
      { engineOptions },
    ));
}

test("a handoff chain comes back together", () =>
  world(
    async ({ oc, ask }) => {
      await ask("POST", "/api/session/ses_other/prompt", { text: "hi" });
      assert.equal(oc.imports(), 3);
    },
    { deps: { chainOf: (id) => (id === "ses_other" || id === "ses_root" ? ["ses_root", "ses_other"] : [id]) } },
  ));

test("deleting an archived conversation removes the tree's copy, brings nothing back and announces each once", () =>
  world(async ({ fx, oc, ask, deleted }) => {
    assert.equal((await ask("DELETE", "/api/session/ses_root")).status, 204);
    assert.deepEqual(deleted.sort(), ["ses_root", "ses_sub"]);
    assert.deepEqual(archivedIds(fx), ["ses_other"]);
    assert.deepEqual(oc.calls, []);
  }));

test("an archived conversation's kept files survive the move's own 'deleted'; deleting it for good removes them", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-kept-"));
  const file = join(root, "p", "kept", "ses_root", "1700000000000-1", "a.zip");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "x");
  const forgotten = [];
  const forget = (id) => forgotten.push(forgetKeptFiles(id, { root }));
  await world(
    async ({ history, ask }) => {
      await history.load();
      // As the server's event pump does: a swallowed event reaches no reaction.
      const event = { type: "session.deleted", data: { sessionID: "ses_root" } };
      if (!history.swallows(event)) forget(event.data.sessionID);
      await Promise.all(forgotten);
      assert.equal(existsSync(file), true, "moved to the archive");

      await ask("DELETE", "/api/session/ses_root");
      await Promise.all(forgotten);
      assert.equal(existsSync(file), false, "deleted for good");
    },
    { deps: { onDeleted: forget } },
  );
  await rm(root, { recursive: true });
});

test("deleting a conversation that is in both files drops the copy first, then asks OpenCode", () =>
  world(
    async ({ fx, oc, ask, history, deleted }) => {
      const w = new DatabaseSync(fx.dbPath);
      w.exec("INSERT INTO session_v2 (id, directory) VALUES ('ses_other', '/repo')");
      w.close();
      await ask("DELETE", "/api/session/ses_other");
      assert.deepEqual(archivedIds(fx), []);
      assert.deepEqual(oc.calls, ["DELETE /api/session/ses_other"]);
      assert.deepEqual(deleted, []);
      assert.equal(history.swallows({ type: "session.deleted", data: { sessionID: "ses_other" } }), false, "OpenCode's own announcement passes");
    },
    { archived: ["ses_other"] },
  ));

test("a folder list carries the archived conversations after the live ones, a page at a time", () =>
  world(async ({ get, oc }) => {
    const ids = (b) => b.data.map((s) => s.id);
    assert.deepEqual(ids(await get("/api/session?directory=%2Frepo&limit=100")), ["ses_live", "ses_root", "ses_sub", "ses_other"]);
    const first = await get("/api/session?directory=%2Frepo&limit=2");
    assert.deepEqual(ids(first), ["ses_live", "ses_root"]);
    oc.calls.length = 0;
    const next = await get(`/api/session?directory=%2Frepo&limit=2&cursor=${first.cursor.next}`);
    assert.deepEqual(ids(next), ["ses_sub", "ses_other"]);
    assert.deepEqual(oc.calls, [], "the archive's own cursor");
    assert.deepEqual(ids(await get(`/api/session?directory=%2Frepo&limit=2&cursor=${next.cursor.next}`)), []);
  }));

test("events: a 'deleted' for an archived conversation and the 'created' of a returning one reach nobody", () =>
  world(async ({ oc, history, ask }) => {
    await history.load();
    const deleted = (sessionID) => history.swallows({ type: "session.deleted", data: { sessionID } });
    assert.equal(deleted("ses_other"), true);
    assert.equal(deleted("ses_live"), false);
    const created = { type: "session.created", data: { sessionID: "ses_other" } };
    assert.equal(history.swallows(created), false, "not being brought back");
    await ask("POST", "/api/session/ses_other/prompt", { text: "hi" });
    assert.equal(oc.imports(), 1);
    assert.equal(history.swallows(created), true);
    assert.equal(history.swallows(created), false, "once");
    assert.equal(deleted("ses_other"), false, "it is live again");
  }));

test("an archive that can't be read: 'not found' is not believed, and no shorter folder list is given", async () => {
  const fx = await createFixtureDb(seed());
  try {
    await withFixtureDb(fx, async () => {
      writeFileSync(archivePath(fx.dbPath), "not a database, and long enough to be rejected as one by SQLite");
      const history = createHistoryArchive({ log: { warn: () => {} } });
      const notFound = async () => new Response("{}", { status: 404 });
      await assert.rejects(history.request(`${BASE}/api/session/ses_gone`, {}, notFound), { message: UNREADABLE_MESSAGE });
      await assert.rejects(history.request(`${BASE}/api/session?directory=%2Frepo`, {}, notFound), { message: UNREADABLE_MESSAGE });
      assert.equal((await history.request(`${BASE}/api/session/ses_live`, {}, async () => Response.json({ data: 1 }))).status, 200);
    });
  } finally {
    fx.close();
  }
});

test("an older read of the archived ids that finishes last does not undo a newer one", async () => {
  const gates = [];
  await world(
    async ({ fx, history }) => {
      const first = history.load();
      await new Promise((r) => setTimeout(r, 20));
      await archiveFixtureSessions(fx.dbPath, ["ses_live"]);
      const second = history.refresh();
      await new Promise((r) => setTimeout(r, 20));
      gates[1]();
      await new Promise((r) => setTimeout(r, 20));
      gates[0]();
      await Promise.all([first, second]);
      // the mover's delete of ses_live must not look like a deletion
      assert.equal(history.swallows({ type: "session.deleted", data: { sessionID: "ses_live" } }), true);
    },
    {
      deps: {
        run: async (task, args, opts) => {
          const rows = await runDbTask(task, args, opts);
          if (task === "archiveIndex") await new Promise((resolve) => gates.push(resolve));
          return rows;
        },
      },
    },
  );
});
