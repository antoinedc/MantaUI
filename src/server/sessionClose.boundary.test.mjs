// What a whole-conversation delete removes, at the real seam: opencode.mjs's session list and delete, through the conversation
// archive, over a fixture history file. OpenCode itself is a stand-in whose delete takes a session's children with it, as V2's does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { archiveFixtureSessions, createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { createHistoryArchive } from "./historyArchive.mjs";
import { archivePath } from "./historyArchiveFile.mjs";
import { runDbTask } from "./dbOffload.mjs";
import { _setOcTransport, deleteSessionRaw, listChildSessions, setHistoryArchive } from "./opencode.mjs";
import { closeSession, KEPT_WORK_REFUSAL } from "./sessionClose.mjs";

const PARTS = ["ses_1", "ses_2", "ses_3"];
const session = (id, parentId) => ({ id, ...(parentId ? { parentId } : {}), directory: "/repo", title: id, timeCreated: 1, timeUpdated: 1 });
const TASK = { manta: {}, codemodeAgent: { childID: "ses_task" } };

const rows = (path, sql, ...args) => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};

/** OpenCode over the fixture's live file: list by parent, and a delete that cascades. */
function stubEngine(dbPath, metadata) {
  return async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if ((init?.method ?? "GET") === "GET") {
      const data = rows(dbPath, "SELECT id, parent_id FROM session_v2 WHERE parent_id = ?", searchParams.get("parentID")).map((r) => ({ id: r.id, parentID: r.parent_id, metadata: metadata[r.id] }));
      return Response.json({ data, cursor: { next: null } });
    }
    const gone = [pathname.split("/").pop()];
    for (const id of gone) gone.push(...rows(dbPath, "SELECT id FROM session_v2 WHERE parent_id = ?", id).map((r) => r.id));
    for (const id of gone) rows(dbPath, "DELETE FROM session_v2 WHERE id = ?", id);
    return new Response("{}", { status: 200 });
  };
}

async function world(sessions, archived, fn, metadata = {}) {
  const fx = await createFixtureDb({ sessions, messages: [] });
  try {
    await withFixtureDb(fx, async () => {
      await archiveFixtureSessions(fx.dbPath, archived, (r) => ({ id: r.id, ...(r.parent_id ? { parentID: r.parent_id } : {}), title: r.title, metadata: metadata[r.id], location: { directory: r.directory }, time: { created: 1, updated: 1 } }));
      setHistoryArchive(createHistoryArchive({ run: runDbTask }));
      _setOcTransport(stubEngine(fx.dbPath, metadata));
      const survivors = () => [...new Set([...rows(fx.dbPath, "SELECT id FROM session_v2"), ...rows(archivePath(fx.dbPath), "SELECT id FROM session_v2")].map((r) => r.id))].sort();
      const close = () =>
        closeSession(
          { project: "p", windowIndex: 0, deleteConversation: true, wholeThread: true, expect: { opencodeSessionId: "ses_3" } },
          {
            listProjects: async () => [{ tmuxSession: "p", windows: [{ index: 0, name: "chat", opencodeSessionId: "ses_3" }] }],
            cleanOnClose: async () => false,
            removeWorktree: async () => ({ removed: true }),
            killWindow: async () => {},
            killSession: async () => {},
            projectMetaDelete: async () => {},
            refresh: async () => {},
            warn: () => {},
            deleteConversation: deleteSessionRaw,
            childrenOf: listChildSessions,
            isAgentConversation: async () => false,
            holdThread: async (_sid, run) => run({ parts: PARTS, isLinked: (id) => PARTS.includes(id) || id === "ses_branch" }),
          },
        );
      await fn({ close, survivors });
    });
  } finally {
    setHistoryArchive(null);
    _setOcTransport(null);
    fx.close();
  }
}

const OTHERS = [session("ses_branch"), session("ses_other")];

test("a kept task archived under an earlier part: nothing at all is deleted", () =>
  world(
    [session("ses_1"), session("ses_2"), session("ses_3"), session("ses_task", "ses_1"), ...OTHERS],
    ["ses_1", "ses_task"],
    async ({ close, survivors }) => {
      assert.deepEqual(await close(), { ok: false, error: KEPT_WORK_REFUSAL });
      assert.deepEqual(survivors(), ["ses_1", "ses_2", "ses_3", "ses_branch", "ses_other", "ses_task"]);
    },
    { ses_task: TASK },
  ));

test("the parts and their own subagents go, live and archived; a branch and other chats stay", () =>
  world(
    [session("ses_1"), session("ses_2"), session("ses_3"), session("ses_sub1", "ses_1"), session("ses_sub2", "ses_2"), ...OTHERS],
    ["ses_1", "ses_sub1", "ses_other"],
    async ({ close, survivors }) => {
      const r = await close();
      assert.equal(r.ok, true);
      assert.deepEqual(r.warnings, []);
      assert.deepEqual(survivors(), ["ses_branch", "ses_other"]);
    },
  ));
