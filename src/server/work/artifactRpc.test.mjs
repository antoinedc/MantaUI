import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { buildArtifactHandlers } from "./artifactRpc.mjs";
import { ArtifactError } from "./artifactBook.mjs";
import { dispatch } from "../rpc.mjs";

test("the channels read and write the book; each answers what the spec names", async () => {
  const fx = openFixture();
  try {
    const h = buildArtifactHandlers(fx.book);
    assert.deepEqual(Object.keys(h).sort(), ["artifacts:all", "artifacts:dismiss", "artifacts:feedback-target", "artifacts:get", "artifacts:ready", "artifacts:seen", "artifacts:send-feedback", "artifacts:share-page"]);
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
