import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnsureTrackerSession } from "./session.mjs";

function rig({ read, create } = {}) {
  const created = [];
  const ensure = makeEnsureTrackerSession({
    readSession: read ?? (async () => ({ state: "found", session: {} })),
    createSession: create ?? (async (args) => { created.push(args); return { id: "ses_new" }; }),
    folderOf: async (project) => `/work/${project}`,
    markInternal: (m) => ({ ...m, internal: true }),
  });
  return { ensure, created };
}

test("a tracker conversation that is there is kept; one that is gone is made again", async () => {
  const a = rig();
  assert.equal(await a.ensure("p", "ses_old"), "ses_old");
  assert.deepEqual(a.created, []);
  const b = rig({ read: async () => ({ state: "missing" }) });
  assert.equal(await b.ensure("p", "ses_old"), "ses_new");
  assert.equal(b.created[0].directory, "/work/p");
  const c = rig();
  assert.equal(await c.ensure("p", null), "ses_new");
});

test("a conversation that can't be read refuses with the reason the read gave, and makes no new conversation", async () => {
  const w = rig({ read: async () => ({ state: "unknown", reason: "read ECONNRESET" }) });
  await assert.rejects(w.ensure("p", "ses_old"), { message: "couldn't read the tracker conversation (read ECONNRESET)" });
  assert.deepEqual(w.created, []);
});

test("a read with no reason still refuses, without empty brackets", async () => {
  const w = rig({ read: async () => ({ state: "unknown" }) });
  await assert.rejects(w.ensure("p", "ses_old"), { message: "couldn't read the tracker conversation" });
});
