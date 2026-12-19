import { test } from "node:test";
import assert from "node:assert/strict";
import { feedFixture, P, T, HOUR } from "./feedFixture.mjs";
import { createMarkReader, createStatusBlock, createScheduledReader, createAgentModelReader, createBoxWorkFeed } from "./feedWiring.mjs";
import { createWorkVersions } from "./versions.mjs";

test("the last-looked mark is W3's project_mark: one lookup by key, null for a project never looked at", () => {
  const w = feedFixture();
  try {
    const read = createMarkReader(w.h);
    assert.equal(read(P), null);
    w.h.run("INSERT INTO project_mark VALUES (?,?,?)", P, 1234, 1234);
    assert.equal(read(P), 1234);
    assert.equal(read("other"), null);
  } finally { w.close(); }
});

test("the status block is W3's snapshot of the project: its rule table and its facts; null for a project it doesn't list", async () => {
  const snapshot = { rule: { envie: { state: "on-track", rule: [] } }, home: { projects: [{ slug: "envie", facts: { running: 2 } }] } };
  const block = createStatusBlock({ snapshot: async () => snapshot });
  assert.deepEqual(await block("envie"), { status: { state: "on-track", rule: [] }, facts: { running: 2 } });
  assert.equal(await block("elsewhere"), null);
});

test("routines are placed on their project by folder; a folder in no project is left out; agent models come by slug", async () => {
  const read = createScheduledReader({
    scheduledWork: async () => ({ routines: [{ id: "r1", name: "A", directory: "/p/envie", nextAt: 5 }, { id: "r2", name: "B", directory: "/elsewhere", nextAt: 6 }, { id: "r3", name: "C", directory: "", nextAt: 7 }], followups: [] }),
    projectOf: async (d) => (d === "/p/envie" ? "envie" : null),
  });
  assert.deepEqual(await read(), [{ project: "envie", id: "r1", name: "A", nextAt: 5 }]);
  assert.deepEqual(await createAgentModelReader(async () => [{ slug: "dev", model: "a/b" }, { slug: "x" }, {}])(), { dev: "a/b", x: null });
});

test("the box feed reads W3's version, mark and status: a touch of the project recomputes, a touch of another does not, and status and facts ride along", async () => {
  const w = feedFixture();
  try {
    const it = w.item({ number: 1, title: "One", state: "active" });
    w.run({ job: "j", item: it.id, startedAt: T - HOUR });
    w.h.run("INSERT INTO project_mark VALUES (?,?,?)", P, T - 2 * HOUR, T);
    const versions = createWorkVersions({ publish: () => {} });
    const statusReads = { snapshot: async () => ({ rule: { [P]: { state: "on-track", rule: [] } }, home: { projects: [{ slug: P, facts: { running: 1 } }] } }) };
    const feed = createBoxWorkFeed({ store: w.fx.store, versions, statusReads, artifacts: w.fx.book, liveLine: (id) => (id === "j" ? "Working" : null), scheduledWork: async () => ({ routines: [] }), projectOfDirectory: async () => null, listAgents: async () => [] });
    const r = await feed.project({ project: P });
    assert.deepEqual(r.now.map((x) => [x.number, x.line]), [[1, "Working"]]);
    assert.deepEqual([r.status.state, r.facts, r.lastLookedAt], ["on-track", { running: 1 }, T - 2 * HOUR]);
    w.h.run("UPDATE item SET title='Renamed' WHERE id=?", it.id);
    assert.equal((await feed.project({ project: P })).now[0].title, "One", "no one said the project changed: the cached read stands");
    versions.touch(["other"]);
    assert.equal((await feed.project({ project: P })).now[0].title, "One", "another project's change is not this project's");
    versions.touch([P]);
    assert.equal((await feed.project({ project: P })).now[0].title, "Renamed", "this project's version moved: read again");
  } finally { w.close(); }
});
