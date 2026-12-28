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
import { runArchiveWrite } from "./historyArchiveWorker.mjs";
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
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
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
  const db = new DatabaseSync(archivePath(fx.dbPath), { readOnly: true, timeout: 5000 });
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
          const db = new DatabaseSync(fx.dbPath, { timeout: 5000 });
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
      const w = new DatabaseSync(fx.dbPath, { timeout: 5000 });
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

// ---- a delete counts as under way (#907) ----

/** The stand-in engine as OpenCode treats a conversation it doesn't have: 404; and a DELETE removes the live one, subagents included. */
const strictly = (fx, oc) => async (url, init) => {
  const res = await oc.forward(url, init);
  const id = /\/api\/session\/(ses_[^/]+)/.exec(new URL(url).pathname)?.[1];
  if (!id) return res;
  if (!oc.live(id)) return new Response("{}", { status: 404 });
  if (init?.method === "DELETE") {
    const db = new DatabaseSync(fx.dbPath, { timeout: 5000 });
    db.prepare("DELETE FROM session_v2 WHERE id = ? OR parent_id = ?").run(id, id);
    db.close();
  }
  return res;
};
/** Waits until `request` is answered, or (it is waiting for something the test holds) long enough for it to have got there. */
const answeredOrWaiting = (request) => Promise.race([request.catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
/** Holds the first call matching `match` until `open()`; `asked` resolves when it arrives. */
const holdFirst = (match, call) => {
  const asked = gate();
  const held = gate();
  let used = false;
  const run = async (...args) => {
    if (used || !match(...args)) return call(...args);
    used = true;
    asked.open();
    await held.opened;
    return call(...args);
  };
  return { run, asked: asked.opened, open: held.open };
};
const removal = () => holdFirst((op) => op === "remove", runArchiveWrite);
const treeRead = () => holdFirst((task) => task === "archiveTree", runDbTask);
/** The first read of a tree is made at once; its answer is held until `open()`. */
const treeAnswer = () => {
  const asked = gate();
  const held = gate();
  let used = false;
  const run = async (task, ...rest) => {
    const out = await runDbTask(task, ...rest);
    if (used || task !== "archiveTree") return out;
    used = true;
    asked.open();
    await held.opened;
    return out;
  };
  return { run, asked: asked.opened, open: held.open };
};

/** A delete, held where `hold` says, then `other` arriving while it is under way. */
async function deleteThen({ hold, key, del, other, opts, check }) {
  const held = hold();
  await world(
    async (w) => {
      const forward = strictly(w.fx, w.oc);
      const send = ([method, path]) => w.history.request(BASE + path, { method }, forward);
      await w.history.load();
      const deletion = send(["DELETE", del]);
      await held.asked;
      const second = send(other);
      await answeredOrWaiting(second);
      held.open();
      await check({ ...w, deletion, second });
    },
    { ...opts, deps: { [key]: held.run, ...opts?.deps } },
  );
}
const slowRemoval = { hold: removal, key: "write" };
const slowTreeRead = { hold: treeRead, key: "run" };

for (const [name, other] of [
  ["a message to it", ["POST", "/api/session/ses_root/prompt"]],
  ["a message to its subagent", ["POST", "/api/session/ses_sub/prompt"]],
  ["a read that needs it live", ["GET", "/api/session/ses_root/context"]],
  ["a read that needs its subagent live", ["GET", "/api/session/ses_sub/context"]],
]) {
  for (const [where, held] of [["removing the copy", slowRemoval], ["looking up its subagents", slowTreeRead]]) {
    test(`delete, then ${name} while the delete is ${where}: it stays deleted`, { timeout: 30_000 }, () =>
      deleteThen({
        ...held,
        del: "/api/session/ses_root",
        other,
        check: async ({ fx, oc, deletion, second, deleted }) => {
          assert.equal((await deletion).status, 204);
          assert.equal((await second).status, 404, "as for any deleted conversation");
          assert.equal(oc.imports(), 0);
          assert.ok(!oc.live("ses_root") && !oc.live("ses_sub"));
          assert.deepEqual(archivedIds(fx), ["ses_other"]);
          assert.deepEqual(deleted.sort(), ["ses_root", "ses_sub"]);
        },
      }));
  }
}

for (const [name, task, answer] of [
  ["being imported", "archiveImportBody", 200],
  ["still looking up its tree", "archiveTree", 404],
]) {
  test(`a message, then a delete while the conversation is ${name}: it ends up deleted`, { timeout: 30_000 }, () => {
    const held = holdFirst((t) => t === task, runDbTask);
    return world(
      async ({ fx, oc, history }) => {
        const forward = strictly(fx, oc);
        const send = (method, path) => history.request(BASE + path, { method }, forward);
        const message = send("POST", "/api/session/ses_root/prompt");
        await held.asked;
        const deletion = send("DELETE", "/api/session/ses_root");
        await answeredOrWaiting(deletion);
        held.open();
        assert.equal((await message).status, answer);
        assert.ok((await deletion).status < 300);
        assert.ok(!oc.live("ses_root") && !oc.live("ses_sub"));
        assert.deepEqual(archivedIds(fx), ["ses_other"]);
      },
      { deps: { run: held.run } },
    );
  });
}

test("a subagent deleted while its parent's return is reading the tree stays deleted; the parent comes back", { timeout: 30_000 }, () => {
  const held = treeAnswer();
  return world(
    async ({ fx, oc, history }) => {
      const forward = strictly(fx, oc);
      const message = history.request(`${BASE}/api/session/ses_root/prompt`, { method: "POST" }, forward);
      await held.asked;
      await history.request(`${BASE}/api/session/ses_sub`, { method: "DELETE" }, forward);
      held.open();
      assert.equal((await message).status, 200);
      assert.ok(oc.live("ses_root") && !oc.live("ses_sub"));
      assert.deepEqual(archivedIds(fx), ["ses_other"]);
    },
    { deps: { run: held.run } },
  );
});

test("a subagent being deleted does not come back with its parent", { timeout: 30_000 }, () =>
  deleteThen({
    ...slowRemoval,
    del: "/api/session/ses_sub",
    other: ["POST", "/api/session/ses_root/prompt"],
    check: async ({ oc, deletion, second }) => {
      assert.equal((await deletion).status, 204);
      assert.equal((await second).status, 200);
      assert.ok(oc.live("ses_root") && !oc.live("ses_sub"));
    },
  }));

test("one part of a continued conversation is deleted while the other gets a message: only that other one comes back", { timeout: 30_000 }, () =>
  deleteThen({
    ...slowRemoval,
    del: "/api/session/ses_other",
    other: ["POST", "/api/session/ses_root/prompt"],
    opts: { deps: { chainOf: (id) => (id === "ses_other" || id === "ses_root" ? ["ses_root", "ses_other"] : [id]) } },
    check: async ({ fx, oc, deletion, second }) => {
      assert.equal((await deletion).status, 204);
      assert.equal((await second).status, 200);
      assert.ok(oc.live("ses_root") && oc.live("ses_sub") && !oc.live("ses_other"));
      assert.deepEqual(archivedIds(fx), []);
    },
  }));

test("a live conversation is being deleted: its archived subagent does not come back", { timeout: 30_000 }, () =>
  deleteThen({
    ...slowTreeRead,
    del: "/api/session/ses_root",
    other: ["POST", "/api/session/ses_sub/prompt"],
    opts: { archived: ["ses_sub"] },
    check: async ({ fx, oc, deletion, second }) => {
      assert.equal((await deletion).status, 200);
      assert.equal((await second).status, 404);
      assert.equal(oc.imports(), 0);
      assert.deepEqual(archivedIds(fx), []);
    },
  }));

for (const [name, other] of [
  ["a message", ["POST", "/api/session/ses_root/prompt"]],
  ["a read that needs it live", ["GET", "/api/session/ses_root/context"]],
]) {
  test(`the archive can't be written: the delete says so and changes nothing; ${name} that waited is handled normally`, { timeout: 30_000 }, () => {
    const held = holdFirst((op) => op === "remove", async (op, args) => {
      if (!held.failed) {
        held.failed = true;
        throw new Error("disk I/O error at /secret/path");
      }
      return runArchiveWrite(op, args);
    });
    return deleteThen({
      hold: () => held,
      key: "write",
      del: "/api/session/ses_root",
      other,
      check: async ({ oc, deletion, second, deleted, warnings }) => {
        await assert.rejects(deletion, { message: "This conversation couldn't be deleted. Try again.", rpcStatus: 503 });
        assert.equal((await second).status, 200);
        assert.ok(oc.live("ses_root") && oc.live("ses_sub"), "brought back whole");
        assert.ok(!oc.calls.some((c) => c.startsWith("DELETE")));
        assert.deepEqual(deleted, []);
        assert.match(warnings.join("\n"), /disk I\/O error/);
      },
    });
  });
}

test("two deletes at once run the clean-up once per conversation", { timeout: 30_000 }, () =>
  deleteThen({
    ...slowRemoval,
    del: "/api/session/ses_root",
    other: ["DELETE", "/api/session/ses_root"],
    check: async ({ deletion, second, deleted }) => {
      assert.equal((await deletion).status, 204);
      assert.equal((await second).status, 404);
      assert.deepEqual(deleted.sort(), ["ses_root", "ses_sub"]);
    },
  }));

for (const [name, firstId, secondId, hold] of [
  ["the subagent finishes while the parent is reading its tree", "ses_root", "ses_sub", treeAnswer],
  ["the subagent is under way when the parent looks", "ses_sub", "ses_root", removal],
  ["the parent is under way when the subagent's arrives", "ses_root", "ses_sub", removal],
]) {
  test(`a delete of a conversation and of its subagent at once, ${name}: clean-up once each`, { timeout: 30_000 }, () => {
    const held = hold();
    return world(
      async ({ fx, oc, history, deleted }) => {
        const send = (id) => history.request(`${BASE}/api/session/${id}`, { method: "DELETE" }, strictly(fx, oc));
        await history.load();
        const a = send(firstId);
        await held.asked;
        const b = send(secondId);
        await answeredOrWaiting(b);
        held.open();
        await Promise.all([a, b]);
        assert.deepEqual(deleted.sort(), ["ses_root", "ses_sub"]);
        assert.deepEqual(archivedIds(fx), ["ses_other"]);
      },
      { deps: hold === removal ? { write: held.run } : { run: held.run } },
    );
  });
}

test("a message still waits when the delete has taken the last copy and is at OpenCode", { timeout: 30_000 }, () => {
  const asked = gate();
  const held = gate();
  return world(
    async ({ fx, oc, history }) => {
      const inner = strictly(fx, oc);
      const forward = async (url, init) => {
        if (init?.method === "DELETE") {
          asked.open();
          await held.opened;
        }
        return inner(url, init);
      };
      const deletion = history.request(`${BASE}/api/session/ses_root`, { method: "DELETE" }, forward);
      await asked.opened;
      const message = history.request(`${BASE}/api/session/ses_root/prompt`, { method: "POST" }, forward);
      await answeredOrWaiting(message);
      held.open();
      assert.equal((await deletion).status, 200);
      assert.equal((await message).status, 404);
    },
    { archived: ["ses_sub"] },
  );
});

test("a message and a delete both waiting for a return that fails: the message waits for the delete too", { timeout: 30_000 }, () => {
  const imported = holdFirst((t) => t === "archiveCompare", runDbTask);
  const asked = gate();
  const held = gate();
  return world(
    async ({ fx, oc, history }) => {
      const inner = strictly(fx, oc);
      const forward = async (url, init) => {
        if (init?.method === "DELETE") {
          asked.open();
          await held.opened;
        }
        return inner(url, init);
      };
      const send = (method, path) => history.request(BASE + path, { method }, forward);
      const failing = assert.rejects(send("POST", "/api/session/ses_other/prompt"), { message: RETURN_FAILED_MESSAGE });
      await imported.asked;
      const deletion = send("DELETE", "/api/session/ses_other");
      const message = send("POST", "/api/session/ses_other/compact");
      imported.open();
      await failing;
      await asked.opened;
      await answeredOrWaiting(message);
      held.open();
      assert.equal((await deletion).status, 200);
      assert.equal((await message).status, 404);
    },
    { engineOptions: { alter: (m) => ({ ...m, text: "changed" }) }, deps: { run: imported.run } },
  );
});

test("two deletes waiting for a return that fails run the clean-up once", { timeout: 30_000 }, () => {
  const imported = holdFirst((t) => t === "archiveImportBody", runDbTask);
  return world(
    async ({ fx, oc, history, deleted }) => {
      const forward = strictly(fx, oc);
      const send = (method, path) => history.request(BASE + path, { method }, forward);
      const failing = assert.rejects(send("POST", "/api/session/ses_other/prompt"), { message: RETURN_FAILED_MESSAGE });
      await imported.asked;
      const deletions = [send("DELETE", "/api/session/ses_other"), send("DELETE", "/api/session/ses_other")];
      imported.open();
      await failing;
      assert.deepEqual((await Promise.all(deletions)).map((r) => r.status), [204, 404]);
      assert.deepEqual(deleted, ["ses_other"]);
    },
    { engineOptions: { importStatus: 500 }, deps: { run: imported.run } },
  );
});

// ---- a delete or a return next to the mover's hold ----

test("a tree read across a move is read again: what the mover took out meanwhile comes back too", { timeout: 30_000 }, () => {
  const held = treeAnswer();
  return world(
    async ({ fx, oc, history }) => {
      await history.load();
      // a move cut off after the subagent: its parent is still live
      const message = history.request(`${BASE}/api/session/ses_sub/context`, {}, strictly(fx, oc));
      await held.asked;
      // as the next pass does it: the copy, then the hold, then the delete
      await archiveFixtureSessions(fx.dbPath, ["ses_root"]);
      await history.refresh();
      history.hold(["ses_root"]).release();
      held.open();
      assert.equal((await message).status, 200);
      assert.ok(oc.live("ses_root") && oc.live("ses_sub"));
    },
    { archived: ["ses_sub"], deps: { run: held.run } },
  );
});

test("a return that finds the mover holding the conversation waits, then brings it back", { timeout: 30_000 }, () => {
  const held = holdFirst((task) => task === "archiveState", runDbTask);
  return world(
    async ({ fx, oc, history }) => {
      await history.load();
      let answered = false;
      const read = history.request(`${BASE}/api/session/ses_other/context`, {}, strictly(fx, oc)).finally(() => (answered = true));
      await held.asked;
      const hold = history.hold(["ses_other"]);
      held.open();
      await answeredOrWaiting(read);
      assert.equal(answered, false);
      hold.release();
      assert.equal((await read).status, 200);
      assert.ok(oc.live("ses_other"));
    },
    { deps: { run: held.run } },
  );
});
