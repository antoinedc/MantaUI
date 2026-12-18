import { test } from "node:test";
import assert from "node:assert/strict";
import { feedFixture, P, T, HOUR } from "./feedFixture.mjs";
import { createMarkReader, createScheduledReader, createAgentModelReader, createBoxWorkFeed } from "./feedWiring.mjs";

test("the last-looked mark reads project_mark once it exists, and is null (never looked) before", () => {
  const w = feedFixture();
  try {
    const read = createMarkReader(w.h);
    assert.equal(read(P), null);
    w.h.run("CREATE TABLE project_mark (project_slug TEXT PRIMARY KEY, last_looked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
    w.h.run("INSERT INTO project_mark VALUES (?,?,?)", P, 1234, 1234);
    assert.equal(read(P), 1234);
    assert.equal(read("other"), null);
  } finally { w.close(); }
});

test("routines are placed on their project by folder; a folder in no project is left out; agent models come by slug", async () => {
  const read = createScheduledReader({
    scheduledWork: async () => ({ routines: [{ id: "r1", name: "A", directory: "/p/envie", nextAt: 5 }, { id: "r2", name: "B", directory: "/elsewhere", nextAt: 6 }, { id: "r3", name: "C", directory: "", nextAt: 7 }], followups: [] }),
    projectOf: async (d) => (d === "/p/envie" ? "envie" : null),
  });
  assert.deepEqual(await read(), [{ project: "envie", id: "r1", name: "A", nextAt: 5 }]);
  assert.deepEqual(await createAgentModelReader(async () => [{ slug: "dev", model: "a/b" }, { slug: "x" }, {}])(), { dev: "a/b", x: null });
});

test("the box feed is built from the store, the artifact book and the engines' readers", async () => {
  const w = feedFixture();
  try {
    const it = w.item({ number: 1, title: "One", state: "active" });
    w.run({ job: "j", item: it.id, startedAt: T - HOUR });
    const feed = createBoxWorkFeed({ store: w.fx.store, artifacts: w.fx.book, liveLine: (id) => (id === "j" ? "Working" : null), scheduledWork: async () => ({ routines: [] }), projectOfDirectory: async () => null, listAgents: async () => [] });
    const r = await feed.project({ project: P });
    assert.deepEqual(r.now.map((x) => [x.number, x.line]), [[1, "Working"]]);
  } finally { w.close(); }
});
