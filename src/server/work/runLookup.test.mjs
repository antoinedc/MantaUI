import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";

test("a run started for a request: the attempt gives the job, the job's item and the request", () => {
  const fx = openFixture();
  try {
    const { jobId, requestId } = fx.attempt({ session: "ses_run" });
    const item = fx.addItem({ project: "envie", number: 7 });
    fx.linkJob(item, jobId);
    const p = createRunLookup({ handle: fx.handle }).producerOf("ses_run");
    assert.deepEqual(p, { project: "envie", itemId: item, itemNumber: 7, jobId, requestId, requestLinked: true, agent: null, agentName: null, model: null });
  } finally { fx.close(); }
});

test("a run the tracker dispatched: the dispatch gives the item, the item's request link makes it for a person", () => {
  const fx = openFixture();
  try {
    const item = fx.addItem({ project: "ronda", number: 3 });
    fx.dispatch({ itemId: item, session: "ses_tr", jobId: "job_tr" });
    const lookup = createRunLookup({ handle: fx.handle });
    assert.equal(lookup.producerOf("ses_tr").requestLinked, false);
    fx.linkRequest(item, "req_ask");
    const p = lookup.producerOf("ses_tr");
    assert.deepEqual([p.project, p.itemId, p.jobId, p.requestId, p.requestLinked], ["ronda", item, "job_tr", "req_ask", true]);
  } finally { fx.close(); }
});

test("a chat Manta leads has a project and no item; a session the store doesn't know has nothing", () => {
  const fx = openFixture();
  try {
    fx.enroll({ session: "ses_chat", project: "capo" });
    const lookup = createRunLookup({ handle: fx.handle });
    assert.deepEqual(lookup.producerOf("ses_chat"), { project: "capo", itemId: null, itemNumber: null, jobId: null, requestId: null, requestLinked: false, agent: null, agentName: null, model: null });
    assert.equal(lookup.producerOf("ses_nobody"), null);
    assert.equal(lookup.producerOf(""), null);
    assert.equal(lookup.producerOf(undefined), null);
  } finally { fx.close(); }
});

test("when the run table exists it answers: agent, model and item come from item_run", () => {
  const fx = openFixture();
  try {
    fx.handle.run("CREATE TABLE item_run (job_id TEXT PRIMARY KEY, item_id TEXT, project_slug TEXT NOT NULL, agent TEXT, agent_name TEXT, model TEXT, session_id TEXT)");
    fx.handle.run("CREATE INDEX item_run_session ON item_run(session_id)");
    const item = fx.addItem({ project: "envie", number: 9 });
    fx.linkRequest(item, "req_9");
    fx.handle.run("INSERT INTO item_run (job_id,item_id,project_slug,agent,agent_name,model,session_id) VALUES ('job_9',?,'envie','dev','Dev','anthropic/claude-sonnet-5-5','ses_9')", item);
    const p = createRunLookup({ handle: fx.handle }).producerOf("ses_9");
    assert.deepEqual(p, { project: "envie", itemId: item, itemNumber: 9, jobId: "job_9", requestId: "req_9", requestLinked: true, agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5" });
  } finally { fx.close(); }
});
