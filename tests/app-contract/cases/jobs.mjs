// Area: background jobs. Start, list, stop, continue, delete; approvals; the tools' send/extend/stop routes. All jobs run from the
// dedicated chat "beta/Jobs" so the completion messages they post land in a chat no other case reads.
// Not reachable from any client: PAUSE (delegate.pauseJob is called only by the box's own usage stopper / the migration), so the
// paused → resume path cannot be recorded; delegate:resume is recorded against a job that is not paused (its refusal).

import { MODEL, MODEL_NAME, callToolPrompt, describeMsgs, fixture, readMessages, sleep, textOf, toolCall, toolParts, turn } from "./_kit.mjs";

const JOB_OPTIONAL = ["cleanedUp", "completionMessageId", "completionDelivery", "completionOwner", "launchState", "submittedAt"]; // appear as the engine tidies a finished job

async function listJobs(ctx, sessionId) {
  return (await ctx.client.rpc("delegate:list", sessionId)).body?.result ?? [];
}
async function jobStatus(ctx, id, sessionId) {
  return (await listJobs(ctx, sessionId)).find((j) => j.id === id)?.status;
}
async function parentIdle(ctx, sid) {
  await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "the parent chat to be idle", timeoutMs: 60_000 });
  await sleep(800);
}

export const cases = [
  {
    id: "jobs-lifecycle",
    area: "jobs",
    title: "start a job, follow it to its result, start a long one and stop it, resume a non-paused job, delete",
    surfaces: [
      "rpc:delegate:start", "rpc:delegate:list", "rpc:delegate:stop", "rpc:delegate:resume", "rpc:delegate:delete", "rpc:delegate:job-for-session",
      "rpc:delegate:open-session", "http:GET /api/delegate", "event:delegate.updated", "event:agentFleet", "rpc:progress:get",
    ],
    async run(ctx) {
      await fixture(ctx);
      const parent = ctx.session("beta/Jobs");
      const ev = ctx.client.events({});
      await ev.opened();

      const started = await ctx.rpc("delegate:start", [{ prompt: "Reply with exactly: job one done", sessionID: parent.id, directory: parent.cwd, model: MODEL }], { name: "start a quick job", mode: "schema" });
      ctx.expect(started.result?.ok === true && /^[0-9a-f]{8}$/.test(started.result.job?.id), `delegate:start must answer {ok:true, job}, got ${JSON.stringify(started.body)?.slice(0, 300)}`);
      const quick = started.result.job.id;
      await ctx.until(async () => (await jobStatus(ctx, quick, parent.id)) === "done", { what: "the quick job to finish", timeoutMs: 90_000 });
      const finished = (await listJobs(ctx, parent.id)).find((j) => j.id === quick);
      ctx.expect(finished.result === "job one done", `the job's result is the model's final text, got ${JSON.stringify(finished.result)}`);
      ctx.expect(typeof finished.worktree === "string" && typeof finished.branch === "string", "a job has its own worktree and branch");
      await ctx.rpc("delegate:list", [parent.id], { name: "list this chat's jobs (one finished)", mode: "schema", optional: JOB_OPTIONAL });
      const http = await ctx.http("GET", `/api/delegate?sessionID=${encodeURIComponent(parent.id)}`, { name: "GET /api/delegate (the tools' list)", mode: "schema", optional: JOB_OPTIONAL });
      ctx.expect(http.body?.jobs?.some((j) => j.id === quick), "the tools' list route shows the job");
      await ctx.rpc("delegate:job-for-session", [{ sessionId: finished.childSessionID }], { name: "is the job's own session read-only?", mode: "schema" });
      await ctx.rpc("progress:get", [finished.childSessionID], { name: "progress of the job's own session", mode: "schema" });
      await ctx.rpc("delegate:open-session", [{ jobId: quick }], { name: "open the job's chat window", mode: "status" });
      await ctx.rpc("delegate:resume", [quick], { name: "resume a job that is not paused (refused)" });
      await ctx.rpc("delegate:stop", [quick], { name: "stop a job that already finished (refused)" });
      await parentIdle(ctx, parent.id);

      const long = await ctx.rpc("delegate:start", [{ prompt: "Run exactly this shell command and nothing else: sleep 150 . Then reply with exactly: long done", sessionID: parent.id, directory: parent.cwd, model: MODEL }], { name: "start a long job", mode: "schema" });
      ctx.expect(long.result?.ok === true, "the long job starts");
      const longId = long.result.job.id;
      await ctx.until(async () => (await jobStatus(ctx, longId, parent.id)) === "running", { what: "the long job to run" });
      const running = (await listJobs(ctx, parent.id)).find((j) => j.id === longId);
      await ctx.until(async () => toolParts(await readMessages(ctx, running.childSessionID), "bash").some((p) => p.state?.status === "running"), { what: "the long job's shell command to run" });
      await ctx.rpc("delegate:list", [parent.id], { name: "list while one job runs", mode: "schema", optional: JOB_OPTIONAL });
      const stopped = await ctx.rpc("delegate:stop", [longId], { name: "stop the running job" });
      ctx.expect(stopped.result?.ok === true, `stop answered ${JSON.stringify(stopped.body)}`);
      await ctx.until(async () => (await jobStatus(ctx, longId, parent.id)) === "stopped", { what: "the job to be stopped" });
      await ctx.rpc("delegate:resume", [longId], { name: "resume a stopped job (refused)" });
      const del = await ctx.rpc("delegate:delete", [quick], { name: "delete the finished job", mode: "schema" });
      ctx.expect(del.result?.ok === true, `delete answered ${JSON.stringify(del.body)}`);
      await ctx.until(async () => !(await listJobs(ctx, parent.id)).some((j) => j.id === quick), { what: "the deleted job to leave the list" });
      await parentIdle(ctx, parent.id);
      ctx.observeEvents("the /events stream of the job lifecycle", ["event:delegate.updated", "event:agentFleet"], ev.frames, {
        only: (k) => k === "delegate.updated" || k === "agentFleet",
        chain: [],
      });
      ctx.expect(ev.frames.some((f) => f.kind === "delegate.updated" && f.payload?.status === "running"), "a delegate.updated frame says a job is running");
      ctx.expect(ev.frames.some((f) => f.kind === "delegate.updated" && f.payload?.status === "done"), "a delegate.updated frame says a job is done");
      ev.close();
    },
  },
  {
    id: "jobs-approval",
    area: "jobs",
    title: "a tool-started job waits for approval; approve one, decline one; send / extend / stop through the tools' routes",
    surfaces: [
      "http:POST /api/delegate", "rpc:delegate:pending-approvals", "rpc:delegate:approve", "rpc:delegate:decline",
      "http:POST /api/delegate/:param/send", "http:POST /api/delegate/:param/extend", "http:POST /api/delegate/:param/stop", "event:delegate.approval.requested",
    ],
    async run(ctx) {
      await fixture(ctx);
      const parent = ctx.session("beta/Jobs");
      const ev = ctx.client.events({});
      await ev.opened();
      // the tool → plugin → POST /api/delegate; trust mode is off, so the job waits for the user's approval
      const t = await turn(ctx, "beta/Jobs", callToolPrompt("delegate", { prompt: "Reply with exactly: approved job done", model: MODEL_NAME, tools: [{ permission: "bash", pattern: "echo *" }] }), { wait: false, step: "opencode:prompt (the model calls the delegate tool)" });
      const pending = await ctx
        .until(async () => {
          const r = (await ctx.client.rpc("delegate:pending-approvals", parent.id)).body?.result ?? [];
          return r.length ? r : null;
        }, { what: "an approval card", timeoutMs: 20_000 })
        .catch(async (e) => {
          throw new Error(`${e.message}; transcript: ${describeMsgs(await readMessages(ctx, parent.id), 3)}`);
        });
      const shown = await ctx.rpc("delegate:pending-approvals", [parent.id], { name: "the pending approval", mode: "schema" });
      ctx.expect(shown.result.length === 1 && JSON.stringify(shown.result[0]).includes(parent.id), `one approval is pending for this chat, got ${JSON.stringify(shown.result)?.slice(0, 300)}`);
      ctx.observe("the approval card the delegate tool raised", ["http:POST /api/delegate"], { held: true, toolsDeclared: pending[0].tools });
      const approvalId = pending[0].id;
      const approved = await ctx.rpc("delegate:approve", [{ id: approvalId }], { name: "approve it", mode: "schema" });
      ctx.expect(approved.result?.ok === true, `approve answered ${JSON.stringify(approved.body)}`);
      await ctx.until(async () => (await listJobs(ctx, parent.id)).some((j) => j.status === "done" && j.result === "approved job done"), { what: "the approved job to finish", timeoutMs: 90_000 });
      await parentIdle(ctx, parent.id);
      ctx.expect(textOf((await readMessages(ctx, parent.id)).find((m) => toolParts([m], "delegate").length) ?? {}) !== undefined, "the delegate tool call is in the transcript");
      await ctx.rpc("delegate:pending-approvals", [parent.id], { name: "no approval pending after approving" });

      const t2 = await turn(ctx, "beta/Jobs", callToolPrompt("delegate", { prompt: "Reply with exactly: declined job", model: MODEL_NAME, tools: [{ permission: "bash", pattern: "ls *" }] }), { wait: false, step: "opencode:prompt (a second delegate call)" });
      const second = await ctx.until(async () => {
        const r = (await ctx.client.rpc("delegate:pending-approvals", parent.id)).body?.result ?? [];
        return r.length ? r : null;
      }, { what: "the second approval card" });
      const declined = await ctx.rpc("delegate:decline", [second[0].id], { name: "decline it" });
      ctx.expect(declined.result?.ok === true, "decline answers ok");
      await parentIdle(ctx, parent.id);

      // the tools' send / extend / stop routes, driven through the model exactly as production does
      const done = (await listJobs(ctx, parent.id)).find((j) => j.status === "done" && j.result === "approved job done");
      await ctx.http("POST", `/api/delegate/${done.id}/send`, { body: { prompt: "x" }, name: "POST /api/delegate/:id/send without a live tool call", mode: "status" });
      await ctx.http("POST", `/api/delegate/${done.id}/extend`, { body: { minutes: 15, reason: "x" }, name: "POST /api/delegate/:id/extend without a live tool call", mode: "status" });
      await ctx.http("POST", `/api/delegate/${done.id}/stop`, { body: {}, name: "POST /api/delegate/:id/stop without a live tool call", mode: "status" });
      const stop = await toolCall(ctx, "beta/Jobs", "delegate_stop", { id: done.id }, ["http:POST /api/delegate/:param/stop"], { expectStatus: "error", mask: [/job_[0-9a-f-]{36}/g, /[0-9a-f]{8}/g] });
      ctx.expect(/not running|finished|already/i.test(stop.output), `stopping a finished job is refused with a sentence, got ${stop.output}`);
      await toolCall(ctx, "beta/Jobs", "delegate_extend", { id: done.id, minutes: 15, reason: "contract" }, ["http:POST /api/delegate/:param/extend"], { mask: [/job_[0-9a-f-]{36}/g, /[0-9a-f]{8}/g] });
      const sentRound = await toolCall(ctx, "beta/Jobs", "delegate_send", { id: done.id, prompt: "Reply with exactly: second round" }, ["http:POST /api/delegate/:param/send"], { mask: [/job_[0-9a-f-]{36}/g, /[0-9a-f]{8}/g] });
      ctx.expect(sentRound.part.state.status === "completed", "delegate_send starts another round of a finished job");
      await ctx.until(async () => (await listJobs(ctx, parent.id)).some((j) => j.status === "done" && j.result === "second round"), { what: "the second round to finish", timeoutMs: 90_000 });
      await parentIdle(ctx, parent.id);
      ctx.observeEvents("the /events stream of an approval", ["event:delegate.approval.requested", "event:delegate.updated"], ev.frames, { only: (k) => k.startsWith("delegate."), chain: [] });
      ev.close();
      t.ev.close();
      t2.ev.close();
    },
  },
];
