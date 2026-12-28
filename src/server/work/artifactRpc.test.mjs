import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { buildArtifactHandlers } from "./artifactRpc.mjs";
import { ArtifactError } from "./artifactBook.mjs";
import { createProjectNames } from "./statusReads.mjs";
import { dispatch } from "../rpc.mjs";

test("the channels read and write the book; each answers what the spec names", async () => {
  const fx = openFixture();
  try {
    const h = buildArtifactHandlers(fx.book);
    assert.deepEqual(Object.keys(h).sort(), ["artifacts:all", "artifacts:dismiss", "artifacts:feedback-target", "artifacts:get", "artifacts:page-changes", "artifacts:page-changes-checked", "artifacts:page-changes-sent", "artifacts:page-changes-write", "artifacts:ready", "artifacts:seen", "artifacts:send-feedback", "artifacts:share-page"]);
    // a file that is there: markSeen marks only what was found (a missing one stays Ready: artifactBook.test.mjs)
    const path = join(fx.dir, "f.txt");
    writeFileSync(path, "x");
    const row = fx.book.record(input({ forUser: true, project: "envie", payload: { path, name: "f.txt" } })).row;
    const ready = await dispatch(h, "artifacts:ready", [{ project: "envie" }]);
    assert.deepEqual(ready.rows.map((r) => r.id), [row.id]);
    assert.deepEqual(ready.counts, { byProject: { envie: 1 }, total: 1 });
    const all = await dispatch(h, "artifacts:all", [{ projects: ["envie"], kinds: ["file"] }]);
    assert.equal(all.rows.length, 1); assert.equal(all.nextCursor, null);
    assert.ok(all.counts.byProject && all.counts.byKind);
    const got = await dispatch(h, "artifacts:get", [{ id: row.id, markSeen: true }]);
    assert.equal(got.row.ready, false);
    assert.equal((await dispatch(h, "artifacts:seen", [{ id: row.id }])).ok, true);
    assert.equal((await dispatch(h, "artifacts:dismiss", [{ id: row.id }])).row.dismissedAt != null, true);
    assert.equal((await dispatch(h, "artifacts:ready", [])).counts.total, 0);
  } finally { fx.close(); }
});

test("errors are class 1: a safe sentence and a status, with the detail only in the log", async () => {
  const warnings = [];
  const broken = { ready: () => { throw new Error("SQLITE_CORRUPT at /home/dev/.manta/requests/state.sqlite"); }, seen: () => { throw new ArtifactError("not_found", "Artifact not found", 404); } };
  const h = buildArtifactHandlers(broken, { warn: (...a) => warnings.push(a.join(" ")) });
  await assert.rejects(h["artifacts:ready"]({}), (e) => e.rpcStatus === 503 && e.message === "Couldn't load artifacts. Try again" && !/SQLITE|\/home/.test(e.message));
  assert.match(warnings.join("\n"), /SQLITE_CORRUPT/);
  await assert.rejects(h["artifacts:seen"]({ id: "x" }), (e) => e.rpcStatus === 404 && e.code === "not_found");
  const off = buildArtifactHandlers(null);
  await assert.rejects(off["artifacts:all"]({}), (e) => e.rpcStatus === 503);
});

test("a routine's report row carries its routine's name now; other rows, and a routine the box doesn't know, carry none; a failed name read keeps the list and is logged", async () => {
  const fx = openFixture();
  try {
    const report = fx.book.record(input({ kind: "report", source: "routine", forUser: true, project: "envie", payload: { bodyFile: "x.md", routineId: "r1", runId: "run1" } })).row;
    const gone = fx.book.record(input({ kind: "report", source: "routine", forUser: true, project: "envie", payload: { bodyFile: "y.md", routineId: "r2", runId: "run2" } })).row;
    const other = fx.book.record(input({ kind: "report", source: "deliver", forUser: true, project: "envie", payload: { routineId: "r1" } })).row;
    const asked = [];
    const h = buildArtifactHandlers(fx.book, { routineNames: async (ids) => { asked.push(ids); return { r1: "Weekly disk audit" }; } });
    for (const [channel, arg] of [["artifacts:ready", { project: "envie" }], ["artifacts:all", { projects: ["envie"] }]]) {
      const rows = new Map((await dispatch(h, channel, [arg])).rows.map((r) => [r.id, r]));
      assert.equal(rows.get(report.id).routineName, "Weekly disk audit", channel);
      assert.equal("routineName" in rows.get(gone.id), false, `${channel}: a routine the box doesn't have`);
      assert.equal("routineName" in rows.get(other.id), false, `${channel}: not a routine's report`);
    }
    assert.deepEqual(asked[0].sort(), ["r1", "r2"]);

    const warnings = [];
    const broken = buildArtifactHandlers(fx.book, { warn: (...a) => warnings.push(a.join(" ")), routineNames: async () => { throw new Error("routines.json unreadable"); } });
    const rows = (await dispatch(broken, "artifacts:ready", [{ project: "envie" }])).rows;
    assert.equal(rows.length, 3);
    assert.equal(rows.some((r) => "routineName" in r), false);
    assert.match(warnings.join("\n"), /routines\.json unreadable/);
  } finally { fx.close(); }
});

test("rows and the filter carry the projects' names as the sidebar shows them, Manta's own work included; a failed name read keeps the list and is logged", async () => {
  const fx = openFixture();
  try {
    const box = "box-26f8567f25";
    for (const project of ["envie-e6", box, "gone-1"]) fx.book.record(input({ kind: "report", source: "deliver", forUser: true, project, payload: { bodyFile: `${project}.md` } }));
    const h = buildArtifactHandlers(fx.book, { projectNames: createProjectNames(async () => [{ slug: "envie-e6", name: "envie" }, { slug: box, name: "Box" }]) });
    for (const channel of ["artifacts:ready", "artifacts:all"]) {
      const out = await dispatch(h, channel, [{}]);
      assert.deepEqual(Object.fromEntries(out.rows.map((r) => [r.project, r.projectName])), { "envie-e6": "envie", [box]: "Manta", "gone-1": "gone-1" }, channel);
    }
    // a filter's page has rows of one project; the names cover every project the counts list
    const one = await dispatch(h, "artifacts:all", [{ projects: ["envie-e6"] }]);
    assert.deepEqual(one.rows.map((r) => r.project), ["envie-e6"]);
    assert.deepEqual(one.projectNames, { "envie-e6": "envie", [box]: "Manta" });

    assert.equal((await dispatch(h, "artifacts:get", [{ id: one.rows[0].id }])).row.projectName, "envie");

    const warnings = [];
    const broken = buildArtifactHandlers(fx.book, { warn: (...a) => warnings.push(a.join(" ")), projectNames: async () => { throw new Error("projects.json unreadable"); } });
    const out = await dispatch(broken, "artifacts:all", [{}]);
    assert.equal(out.rows.length, 3);
    assert.equal("projectNames" in out, false);
    assert.match(warnings.join("\n"), /projects\.json unreadable/);
  } finally { fx.close(); }
});
