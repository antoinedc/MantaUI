// Area: the user's standing work — tracker items, routines, schedules / follow-ups, webhooks, secrets.
// App routes are /rpc channels; the agents' routes are /api/* reached through the Manta plugin by making the scripted model call the
// tool, exactly as production does (a few are also hit directly to record their refusals).

import { callToolPrompt, describeMsgs, fixture, readMessages, sleep, textOf, toolCall, toolParts, turn } from "./_kit.mjs";

async function runStatus(ctx, runId) {
  const r = (await ctx.client.rpc("routines:run-get", runId)).body?.result;
  return r?.run?.status;
}

export const cases = [
  {
    id: "tracker",
    area: "tracker",
    title: "the work-item tracker through its tools: file (deduped), read, comment, suggest, notes; Fleet and Needs you read it",
    surfaces: ["http:POST /api/tracker/:op", "rpc:agents:fleet", "rpc:agents:needs-you", "rpc:agents:tasks", "rpc:agents:projects", "rpc:agents:list", "rpc:agents:conversations", "rpc:agents:chats", "rpc:agents:autonomy-get"],
    async run(ctx) {
      await fixture(ctx);
      const chat = "beta/Chat one";
      const read = await toolCall(ctx, chat, "tracker_read", {}, ["http:POST /api/tracker/:op"], { parse: true });
      ctx.expect(read.value?.items?.some((i) => i.title === "Fixture item"), `the seeded item is listed, got ${read.output.slice(0, 300)}`);
      const again = await toolCall(ctx, chat, "tracker_file", { title: "Fixture item", why: "filed by the contract fixture" }, ["http:POST /api/tracker/:op"], { parse: true });
      ctx.expect(again.value?.deduped === true, "filing the same thing again updates the item instead of making a second one");
      const second = await toolCall(ctx, chat, "tracker_file", { title: "Second item", why: "to be commented", suggestPriority: "high" }, ["http:POST /api/tracker/:op"], { parse: true });
      ctx.expect(second.value?.ok === true && second.value.item?.number === 2, "a new item gets the next number");
      await toolCall(ctx, chat, "tracker_comment", { item: "#2", text: "a comment from the contract" }, ["http:POST /api/tracker/:op"], { parse: true });
      await toolCall(ctx, chat, "tracker_suggest", { item: "#2", priority: "low", note: "suggest low" }, ["http:POST /api/tracker/:op"], { parse: true });
      const one = await toolCall(ctx, chat, "tracker_read", { item: "#2" }, ["http:POST /api/tracker/:op"], { parse: true });
      ctx.expect(JSON.stringify(one.value).includes("a comment from the contract"), "the comment is on the item's events");
      await ctx.http("POST", "/api/tracker/read", { body: {}, name: "tracker route without a live tool call", mode: "exact" });
      await ctx.http("GET", `/api/tracker/notes?sessionID=${ctx.session(chat).id}`, { name: "the tracker's notes for a chat", mode: "status" });
      await ctx.http("POST", "/api/tracker/nonsense", { body: {}, name: "unknown tracker operation", mode: "exact" });
      await ctx.rpc("agents:fleet", [], { name: "Fleet reads the tracker", mode: "schema" });
      await ctx.rpc("agents:needs-you", [], { name: "Needs you", mode: "schema" });
      await ctx.rpc("agents:tasks", [], { name: "agents:tasks", mode: "schema" });
      await ctx.rpc("agents:projects", [], { name: "agents:projects", mode: "schema" });
      await ctx.rpc("agents:list", [], { name: "agents:list", mode: "schema" });
      await ctx.rpc("agents:conversations", [], { name: "agents:conversations", mode: "schema" });
      await ctx.rpc("agents:chats", [], { name: "agents:chats", mode: "schema" });
      await ctx.rpc("agents:autonomy-get", [], { name: "agents:autonomy-get", mode: "schema" });
    },
  },
  {
    id: "routines",
    area: "routines",
    title: "routines: create, read, update, run now to a report, read the run, mark read, memory, delete — and the tools' routes",
    surfaces: [
      "rpc:routines:summary", "rpc:routines:get", "rpc:routines:create", "rpc:routines:update", "rpc:routines:delete", "rpc:routines:run-now", "rpc:routines:run-get",
      "rpc:routines:mark-read", "rpc:routines:memory-set", "rpc:routines:keep-in-sidebar", "rpc:routines:move-to-chat", "rpc:routines:move-to-routines",
      "rpc:routines:convert-preview", "rpc:routines:convert-commit", "event:routines.updated",
      "http:GET /api/routines", "http:POST /api/routines", "http:PATCH /api/routines/:param", "http:DELETE /api/routines/:param", "http:POST /api/routines/:param/run", "http:POST /api/routines/report",
    ],
    async run(ctx) {
      await fixture(ctx);
      const dir = ctx.fixture.projects.alpha;
      const ev = ctx.client.events({ kinds: ["routines.updated"] });
      await ev.opened();
      const report = callToolPrompt("routine_report", { outcome: "findings", title: "Contract report", summary: "The contract routine ran.", body: "- ran" });
      const created = await ctx.rpc("routines:create", [{ name: "Contract routine", prompt: report, directory: dir, cron: "0 7 * * *", icon: "chart", notify: "findings" }], { name: "create a routine", volatile: ["body.result.createdAt"] });
      ctx.expect(created.status === 200 && /^[0-9a-f]{8}$/.test(created.result?.id), `routines:create answered ${JSON.stringify(created.body)?.slice(0, 300)}`);
      const id = created.result.id;
      await ctx.rpc("routines:get", [id], { name: "read it", mode: "schema" });
      const updated = await ctx.rpc("routines:update", [id, { name: "Contract routine (renamed)", cron: "30 7 * * *" }], { name: "update it", mode: "schema" });
      ctx.expect(updated.result?.name === "Contract routine (renamed)" && updated.result?.cron === "30 7 * * *", "update returns the changed routine");
      const run = await ctx.rpc("routines:run-now", [id], { name: "run it now", mode: "schema" });
      ctx.expect(run.result?.run?.id, `run-now answered ${JSON.stringify(run.body)?.slice(0, 200)}`);
      const runId = run.result.run.id;
      await ctx.until(async () => ["done", "needs_input", "failed", "timed_out"].includes(await runStatus(ctx, runId)), { what: "the run to end", timeoutMs: 120_000, intervalMs: 700 });
      const got = await ctx.rpc("routines:run-get", [runId], { name: "read the run", mode: "schema" });
      ctx.expect(got.result?.run?.status === "done" && got.result.run.report?.title === "Contract report", `the run ends done with the report the model filed, got ${JSON.stringify(got.result?.run)?.slice(0, 400)}`);
      await ctx.rpc("routines:mark-read", [[runId]], { name: "mark the run read", mode: "schema" });
      await ctx.rpc("routines:memory-set", [id, "contract memory"], { name: "set the routine's memory", mode: "schema" });
      await ctx.rpc("routines:keep-in-sidebar", [runId], { name: "keep the run's session in the sidebar", mode: "status" });
      await ctx.rpc("routines:summary", [], { name: "the Routines page", mode: "schema" });
      const chat = ctx.session("alpha/Chat one");
      await ctx.rpc("routines:move-to-chat", [id, { type: "session", sessionID: chat.id }], { name: "move the routine into a chat", mode: "status" });
      await ctx.rpc("routines:move-to-routines", [id], { name: "move it back", mode: "status" });
      await ctx.rpc("routines:convert-preview", ["no-such-followup"], { name: "convert a follow-up (unknown)", mode: "status" });
      await ctx.rpc("routines:convert-commit", ["no-such-followup", { name: "x", prompt: "x", directory: dir, cron: "0 7 * * *", memory: "" }], { name: "commit a conversion (unknown)", mode: "status" });

      // the agents' routes, through the plugin
      const viaTool = await toolCall(ctx, "beta/Chat one", "routine_create", { name: "Tool routine", prompt: "Summarise.", cron: "0 6 * * *" }, ["http:POST /api/routines"], { mask: [/Id [0-9a-f]{8}/g, /Next run: .*?\./g] });
      const list = await toolCall(ctx, "beta/Chat one", "routine_list", {}, ["http:GET /api/routines"], { record: false });
      ctx.expect(list.output.includes("Tool routine"), "routine_list shows the routine the tool made");
      const toolId = (viaTool.output.match(/Id ([0-9a-f]{8})/) ?? [])[1];
      ctx.expect(toolId, "the tool names the routine id");
      ctx.alias("id8", toolId, "tool-routine");
      await toolCall(ctx, "beta/Chat one", "routine_update", { id: toolId, name: "Tool routine v2" }, ["http:PATCH /api/routines/:param"], { mask: [/Next run: .*?\./g, /[0-9a-f]{8}/g] });
      await toolCall(ctx, "beta/Chat one", "routine_run", { id: toolId }, ["http:POST /api/routines/:param/run"], { mask: [/[0-9a-f]{10}/g, /[0-9a-f]{8}/g] });
      await ctx.until(async () => (await ctx.client.rpc("routines:get", toolId)).body?.result?.runs?.[0]?.status !== "running", { what: "the tool-started run to leave running", timeoutMs: 120_000, intervalMs: 700 });
      await toolCall(ctx, "beta/Chat one", "routine_delete", { id: toolId }, ["http:DELETE /api/routines/:param"], { mask: [/[0-9a-f]{8}/g] });
      await ctx.http("POST", "/api/routines/report", { body: { outcome: "nothing", title: "t", summary: "s" }, name: "a routine report outside a routine run", mode: "status" });
      await ctx.rpc("routines:delete", [id], { name: "delete the routine", mode: "schema" });
      await sleep(500);
      ctx.observeEvents("routines.updated frames", ["event:routines.updated"], ev.frames, { only: (k) => k === "routines.updated", chain: [] });
      ctx.expect(ev.frames.some((f) => f.kind === "routines.updated"), "routines.updated hints are sent when routines change");
      ev.close();
    },
  },
  {
    id: "schedules",
    area: "schedules",
    title: "follow-ups: create, list, delete over /rpc and the tools' route; a one-shot follow-up fires into its chat on time",
    surfaces: ["rpc:schedule:create", "rpc:schedule:list", "rpc:schedule:delete", "http:POST /api/schedule", "http:GET /api/schedule", "http:DELETE /api/schedule"],
    slow: true,
    async run(ctx) {
      await fixture(ctx);
      const chat = ctx.session("alpha/Chat two");
      const created = await ctx.rpc("schedule:create", [{ cron: "15 9 * * 2", prompt: "Weekly contract check", recurring: true, label: "weekly", sessionID: chat.id, directory: chat.cwd }], { name: "create a recurring follow-up", mode: "schema" });
      const jobId = created.result?.job?.id;
      ctx.expect(/^[0-9a-f]{8}$/.test(jobId), `schedule:create returns {ok, job}, got ${JSON.stringify(created.body)}`);
      const listed = await ctx.rpc("schedule:list", [chat.id], { name: "list a chat's follow-ups", mode: "schema" });
      ctx.expect(listed.result.some((j) => j.id === jobId && j.cron === "15 9 * * 2" && j.recurring === true), "the follow-up is listed with its cron");
      await ctx.rpc("schedule:list", [], { name: "list every follow-up", mode: "schema" });
      const del = await ctx.rpc("schedule:delete", [jobId], { name: "delete it", mode: "exact" });
      ctx.expect(del.result?.deleted === true, "delete answers {deleted:true}");
      await ctx.rpc("schedule:delete", [jobId], { name: "delete it again", mode: "exact" });

      const viaRoute = await ctx.http("POST", "/api/schedule", { body: { cron: "0 5 1 1 *", prompt: "once a year", recurring: false, label: "yearly", sessionID: chat.id, directory: chat.cwd }, name: "POST /api/schedule", mode: "schema" });
      ctx.expect(viaRoute.status === 200 && viaRoute.body?.id, "the tools' route creates a follow-up");
      const got = await ctx.http("GET", `/api/schedule?sessionID=${encodeURIComponent(chat.id)}`, { name: "GET /api/schedule", mode: "schema" });
      ctx.expect(got.body.jobs.some((j) => j.id === viaRoute.body.id), "the tools' list route shows it");
      await ctx.http("DELETE", `/api/schedule?id=${viaRoute.body.id}`, { name: "DELETE /api/schedule", mode: "exact" });
      await toolCall(ctx, "beta/Chat one", "schedule_list", {}, ["http:GET /api/schedule"], { mask: [/\[[0-9a-f]{8}\]/g] });

      // a one-shot follow-up fires into its chat at the minute it names (box clock; the runner is on the same machine as a local box)
      const now = new Date();
      const due = new Date(now.getTime() + 70_000);
      const cron = `${due.getMinutes()} ${due.getHours()} ${due.getDate()} ${due.getMonth() + 1} *`;
      const before = (await readMessages(ctx, chat.id)).length;
      const fired = await ctx.http("POST", "/api/schedule", { body: { cron, prompt: "Reply with exactly: follow-up fired", recurring: false, label: "fires", sessionID: chat.id, directory: chat.cwd }, name: "schedule a one-shot follow-up for the next minute", mode: "schema" });
      ctx.expect(fired.status === 200, `the one-shot is accepted, got ${fired.status}`);
      await ctx
        .until(async () => {
          const msgs = await readMessages(ctx, chat.id);
          return msgs.length > before + 1 && msgs.some((m) => textOf(m) === "follow-up fired") ? msgs : null;
        }, { what: "the follow-up to fire into the chat", timeoutMs: 120_000, intervalMs: 1000 })
        .catch(async (e) => {
          const jobs = (await ctx.client.rpc("schedule:list", chat.id)).body?.result;
          throw new Error(`${e.message}; cron ${cron}, now ${new Date().toString()}; jobs ${JSON.stringify(jobs)}; transcript ${describeMsgs(await readMessages(ctx, chat.id), 2)}`);
        });
      await ctx.until(async () => !((await ctx.client.rpc("schedule:list", chat.id)).body?.result ?? []).some((j) => j.id === fired.body.id), { what: "the one-shot to delete itself after firing", timeoutMs: 30_000 });
      ctx.observe("the one-shot follow-up fired", ["http:POST /api/schedule"], { replyInChat: true, jobGoneAfterFiring: true });
    },
  },
  {
    id: "webhooks-secrets",
    area: "work",
    title: "webhooks (create, deliver, list, delete) and secrets (list names only, provide a path, set, update, delete)",
    surfaces: ["http:POST /api/webhook", "http:GET /api/webhook", "http:DELETE /api/webhook", "http:POST /hook/:param", "rpc:webhook:list", "rpc:webhook:delete", "http:GET /api/secrets", "http:POST /api/secrets/provide", "rpc:secrets:list", "rpc:secrets:set", "rpc:secrets:update", "rpc:secrets:delete", "rpc:secrets:session-info"],
    async run(ctx) {
      await fixture(ctx);
      const chat = ctx.session("alpha/Chat two");
      const made = await ctx.http("POST", "/api/webhook", { body: { label: "contract hook", instructions: "Say what arrived.", unsigned: true, sessionID: chat.id, directory: chat.cwd }, name: "create an unsigned webhook", mode: "schema" });
      ctx.expect(made.status === 200 && /\/hook\/[0-9a-f]{32}$/.test(made.body?.url), `the hook has a public url, got ${JSON.stringify(made.body)}`);
      const token = made.body.url.split("/hook/")[1];
      ctx.alias("hex32", token, "hook-token");
      await ctx.rpc("webhook:list", [chat.id], { name: "list a chat's hooks", mode: "schema" });
      await ctx.http("GET", `/api/webhook?sessionID=${encodeURIComponent(chat.id)}`, { name: "GET /api/webhook", mode: "schema" });
      const before = (await readMessages(ctx, chat.id)).length;
      const hit = await ctx.http("POST", `/hook/${token}`, { auth: false, body: { event: "contract", n: 1 }, name: "deliver to the hook (public, no token)", mode: "status" });
      ctx.expect(hit.status === 200 || hit.status === 202, `delivery answers 200/202, got ${hit.status} ${JSON.stringify(hit.body)}`);
      await ctx.until(async () => (await readMessages(ctx, chat.id)).length > before, { what: "the delivery to wake the chat", timeoutMs: 60_000 });
      await ctx.http("POST", "/hook/ffffffffffffffffffffffffffffffff", { auth: false, body: {}, name: "deliver to an unknown hook", mode: "exact" });
      await ctx.http("POST", `/hook/${token}`, { auth: false, rawBody: "not json", headers: { "content-type": "text/plain" }, name: "deliver a non-JSON body", mode: "status" });
      await ctx.http("DELETE", `/api/webhook?id=${made.body.id}`, { name: "DELETE /api/webhook", mode: "exact" });
      await ctx.rpc("webhook:delete", ["no-such-hook"], { name: "webhook:delete (unknown id)", mode: "schema" });

      const set = await ctx.rpc("secrets:set", [{ key: "CONTRACT_SECRET", value: "not-a-real-secret", hint: "contract", scope: "shared" }], { name: "set a secret", mode: "schema" });
      ctx.expect(set.result?.ok === true, `secrets:set answered ${JSON.stringify(set.body)}`);
      const sid = set.result.meta.id;
      const list = await ctx.rpc("secrets:list", [], { name: "list secrets (names and hints only)", mode: "schema", volatile: [] });
      ctx.expect(!JSON.stringify(list.body).includes("not-a-real-secret"), "a secret's value is never listed");
      const viaRoute = await ctx.http("GET", `/api/secrets?sessionID=${encodeURIComponent(chat.id)}`, { name: "GET /api/secrets", mode: "schema" });
      ctx.expect(!JSON.stringify(viaRoute.body).includes("not-a-real-secret"), "the tools' list route never carries a value either");
      const provided = await ctx.http("POST", "/api/secrets/provide", { body: { key: "CONTRACT_SECRET", sessionID: chat.id }, name: "POST /api/secrets/provide", mode: "schema" });
      ctx.expect(provided.status === 200 && typeof provided.body?.path === "string" && !JSON.stringify(provided.body).includes("not-a-real-secret"), "provide returns a file path, never the value");
      await ctx.rpc("secrets:update", [sid, { hint: "updated hint" }], { name: "update a secret", mode: "schema" });
      await ctx.rpc("secrets:session-info", [[chat.id]], { name: "which chats a secret is visible to", mode: "schema" });
      await ctx.rpc("secrets:delete", [sid], { name: "delete the secret", mode: "schema" });
      await ctx.http("POST", "/api/secrets/provide", { body: { key: "CONTRACT_SECRET", sessionID: chat.id }, name: "provide a deleted secret", mode: "status" });
    },
  },
];

void textOf;
void toolParts;
void turn;
