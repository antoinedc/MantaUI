// The one line in rpc.mjs that gives the channels their store: with the box's request store and artifact record they work end to end, and publish on the bus.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture, input } from "./artifactFixture.mjs";
import { buildHandlers, dispatch } from "../rpc.mjs";
import { sampleChange } from "../../shared/pageChanges.sample.mjs";

test("the box's handlers store a page change in the request store and say so on the bus", async () => {
  const fx = openFixture();
  try {
    const events = [];
    const handlers = buildHandlers({ tmux: {}, oc: {}, pty: {}, bus: { publish: (e) => events.push(e) }, local: {}, push: {}, artifactBook: fx.book, requests: { store: fx.store } });
    const id = fx.book.record(input({ kind: "page", versionKey: "page:wired", payload: { pageId: "a".repeat(64) } })).row.id;
    const out = await dispatch(handlers, "artifacts:page-changes-write", [{ id, set: [sampleChange()], remove: [] }]);
    assert.equal(out.changes.length, 1);
    assert.deepEqual(events.filter((e) => e.kind === "page.changes"), [{ kind: "page.changes", payload: { lineage: out.lineage, rev: 1 } }]);
  } finally { fx.close(); }
});
