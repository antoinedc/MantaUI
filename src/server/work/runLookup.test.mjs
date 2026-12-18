import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture } from "./artifactFixture.mjs";
import { createRunLookup } from "./runLookup.mjs";

/** A row of W1's run table (`kind`, `how`, `title`, `status` and `created_at` are its required columns). */
const insertRun = (fx, { job, item, project, session }) =>
  fx.handle.run("INSERT INTO item_run (job_id,item_id,project_slug,kind,how,agent,agent_name,model,title,session_id,status,created_at) VALUES (?,?,?,'task','filed','dev','Dev','anthropic/claude-sonnet-5-5','A run',?,'running',1)", job, item, project, session);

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
    const item = fx.addItem({ project: "envie", number: 9 });
    fx.linkRequest(item, "req_9");
    insertRun(fx, { job: "job_9", item, project: "envie", session: "ses_9" });
    const p = createRunLookup({ handle: fx.handle }).producerOf("ses_9");
    assert.deepEqual(p, { project: "envie", itemId: item, itemNumber: 9, jobId: "job_9", requestId: "req_9", requestLinked: true, agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5" });
  } finally { fx.close(); }
});

test("a run in the table whose own attempt served a request names that request, not the item's first request link", () => {
  const fx = openFixture();
  try {
    const { jobId, requestId } = fx.attempt({ session: "ses_a" });
    const item = fx.addItem({ project: "envie", number: 11 });
    fx.linkRequest(item, "req_first_of_item");
    insertRun(fx, { job: jobId, item, project: "envie", session: "ses_a" });
    const p = createRunLookup({ handle: fx.handle }).producerOf("ses_a");
    assert.deepEqual([p.itemId, p.requestId], [item, requestId]);
    insertRun(fx, { job: "job_plain", item, project: "envie", session: "ses_plain" });
    assert.equal(createRunLookup({ handle: fx.handle }).producerOf("ses_plain").requestId, "req_first_of_item", "no attempt: the item's first request link");
  } finally { fx.close(); }
});
