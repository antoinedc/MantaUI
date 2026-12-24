// The plain `Result:` line of a run (spec 2026-12-23-iphone-app.md C1): parsed from the final message, stored on the run, and read for the
// merge card from the EARLIEST ended run that left the card's commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequestStore } from "../requests/store.mjs";
import { ensureWorkSchema } from "./schema.mjs";
import { resultLineOf } from "./runItem.mjs";
import { P, Q, runWorld } from "./runItemWorld.mjs";

const SHA = "a".repeat(40);

test("the last `Result:` line wins; other text is not a Result", () => {
  assert.equal(resultLineOf("Done.\nResult: first\nmore\nResult: You can now export a report.\n\n## Actions from your list\n- None"), "You can now export a report.");
  assert.equal(resultLineOf("Result: kept\r\n"), "kept");
  for (const none of ["", null, "Fixed it.", "  Result: indented", "The Result: inline", "Result:", "Result:   "]) assert.equal(resultLineOf(none), null, JSON.stringify(none));
});

async function ended(w, over) {
  const job = w.job(over.job);
  await w.bind(job);
  w.now += 1000;
  w.end(job, { baseSha: "0".repeat(40), endHead: SHA, ...over.end });
  return job;
}

test("the Result of a commit is the earliest ended run's: the author's, not the reviewer's", async (t) => {
  const w = runWorld(t);
  const author = await ended(w, { end: { resultLine: "You can now export a report." } });
  await ended(w, { job: { continues: author.id, agentName: "Reviewer" }, end: { resultLine: "The change is safe to merge." } });
  const item = w.items()[0];
  assert.deepEqual(w.binder.resultOf(P, SHA), { text: "You can now export a report.", itemId: item.id, number: item.number });
});

test("no line on the earliest run, no run with the commit, or another project: no Result", async (t) => {
  const w = runWorld(t);
  const author = await ended(w, { end: {} });
  await ended(w, { job: { continues: author.id }, end: { resultLine: "Said later." } });
  assert.equal(w.binder.resultOf(P, SHA), null, "a later run doesn't stand in for the first one");
  assert.equal(w.binder.resultOf(P, "f".repeat(40)), null);
  assert.equal(w.binder.resultOf(Q, SHA), null);
  assert.equal(w.binder.resultOf(null, SHA), null);
});

test("a run that was cut off at the commit doesn't hide the line of the run that resumed it", async (t) => {
  const w = runWorld(t);
  const cut = await ended(w, { end: { status: "failed" } });
  await ended(w, { job: { continues: cut.id }, end: { resultLine: "You can now export a report." } });
  assert.equal(w.binder.resultOf(P, SHA)?.text, "You can now export a report.");
});

test("a line longer than 300 characters is stored cut to 300; a failed run stores none", async (t) => {
  const w = runWorld(t);
  await ended(w, { end: { resultLine: "x".repeat(400) } });
  await ended(w, { job: { title: "Another thing" }, end: { status: "failed", resultLine: "Half of it works." } });
  assert.deepEqual(w.rows().map((r) => r.result_text), ["x".repeat(300), null]);
});

test("a store from before the Result column gets it once and keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-result-schema-"));
  try {
    const path = join(dir, "state.sqlite");
    const store = createRequestStore({ path });
    store.trackerHandle().run("INSERT INTO item_run(job_id,project_slug,kind,how,title,status,created_at,model,code_version) VALUES ('j1','app','task','filed','t','done',1,'a/b','abc')");
    store.close();
    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE item_run DROP COLUMN result_text");
    ensureWorkSchema(old);
    ensureWorkSchema(old);
    assert.equal(old.prepare("PRAGMA table_info(item_run)").all().filter((c) => c.name === "result_text").length, 1);
    const row = old.prepare("SELECT model, code_version, result_text FROM item_run WHERE job_id='j1'").get();
    assert.deepEqual([row.model, row.code_version, row.result_text], ["a/b", "abc", null]);
    old.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
