// Area: the agents' Manta tools. Each tool is a thin registrar over a box route (docs/opencode-plugins-v2/manta/tools/*.ts → /api/*).
// The cases make the scripted model CALL the tool, so the whole path is exercised — tool → plugin → route → box — and record what the
// tool answered. Routes that only answer inside a live tool call are also hit directly, to record their refusals.
//
// Needs a real model or a network and is therefore NOT covered (see notcovered.mjs): research_fetch / research_search (outside web),
// agent_trial / agent_propose (model runs), plan_render with a real plan, topic_* and agent_* on a chat Manta leads.

import { describeMsgs, fixture, readMessages, toolCall } from "./_kit.mjs";

const CHAT = "beta/Chat one";

export const cases = [
  {
    id: "tools-session",
    area: "tools",
    title: "peers, notify, progress, app control, box read, resource snapshot, plugin and forge-rule docs",
    surfaces: [
      "http:GET /api/peers", "http:POST /api/peers", "http:POST /api/notify", "http:POST /api/progress", "http:POST /api/app-control",
      "http:GET /api/plugins/docs", "http:GET /api/forge-rules", "http:POST /api/forge-rules", "http:GET /api/forge-rules/docs", "http:POST /api/session-links",
      "http:POST /api/plan-render", "http:GET /api/model-list", "rpc:progress:get", "event:progress.updated", "event:appControl", "rpc:forge:rules-list",
    ],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session(CHAT).id;
      const ev = ctx.client.events({ kinds: ["progress.updated", "appControl", "desktopNotify", "sync"] });
      await ev.opened();

      const peers = await toolCall(ctx, CHAT, "peers_list", {}, ["http:GET /api/peers"], { mask: [/\/\S+/g] });
      ctx.expect(/alpha|beta|Chat/.test(peers.output), "peers_list names the other chats of the workspace");
      await ctx.http("GET", `/api/peers?sessionID=${sid}`, { name: "GET /api/peers", mode: "schema" });
      await ctx.http("GET", `/api/peers?sessionID=${sid}&target=nobody-here`, { name: "inspect a peer that does not exist", mode: "status" });
      await ctx.http("POST", "/api/peers", { body: { sessionID: sid, target: "nobody-here", message: "hi" }, name: "message a peer that does not exist", mode: "status" });

      await toolCall(ctx, CHAT, "progress_report", { label: "step 2 of 5", step: 2, total: 5, state: "working" }, ["http:POST /api/progress"], { mask: [] });
      const prog = await ctx.rpc("progress:get", [sid], { name: "the progress the tool wrote", mode: "schema" });
      ctx.expect(prog.result?.label === "step 2 of 5", `progress:get returns what the tool reported, got ${JSON.stringify(prog.result)}`);
      await ctx.http("POST", "/api/progress", { body: { sessionID: sid, label: 7 }, name: "a malformed progress report", mode: "status" });

      await toolCall(ctx, CHAT, "notify", { message: "contract notification", title: "Contract" }, ["http:POST /api/notify"], { mask: [] });
      await ctx.http("POST", "/api/notify", { body: {}, name: "notify without a message", mode: "status" });

      await toolCall(ctx, CHAT, "manta_list_sessions", {}, ["http:POST /api/app-control"], { mask: [/\/\S+/g] });
      await toolCall(ctx, CHAT, "manta_rename_session", { name: "Chat one (renamed)" }, ["http:POST /api/app-control"], { mask: [] });
      await toolCall(ctx, CHAT, "manta_rename_session", { name: "Chat one" }, ["http:POST /api/app-control"], { mask: [], record: false });
      await ctx.http("POST", "/api/app-control", { body: { action: "explode", sessionID: sid }, name: "app-control with an unknown action", mode: "exact" });

      await toolCall(ctx, CHAT, "box_read", { tool: "list_sessions", args: {} }, ["http:POST /api/box-read"], { mask: [/\/\S+/g, /ses_[A-Za-z0-9]+/g], record: true });
      await ctx.http("POST", "/api/box-read", { body: { tool: "no_such_verb", args: {}, sessionID: sid }, name: "box-read with an unknown verb", mode: "exact" });
      await ctx.http("GET", "/api/resource-snapshot", { name: "GET /api/resource-snapshot", mode: "status" });
      await ctx.http("GET", "/api/model-list", { name: "GET /api/model-list", mode: "status" });

      await toolCall(ctx, CHAT, "plugin_docs", {}, ["http:GET /api/plugins/docs"], { mask: [/[\s\S]+/] });
      await toolCall(ctx, CHAT, "forge_rules_list", {}, ["http:GET /api/forge-rules"], { mask: [] });
      await toolCall(ctx, CHAT, "forge_rules_docs", {}, ["http:GET /api/forge-rules/docs"], { mask: [/[\s\S]+/] });
      await ctx.http("POST", "/api/forge-rules", { body: { repo: "github.com/contract/none", yaml: "on: {}" }, name: "save forge rules for an unknown repo", mode: "status" });
      await ctx.rpc("forge:rules-list", [], { name: "the forge rules the app lists", mode: "schema" });
      await ctx.http("POST", "/api/session-links", { body: { sessionID: sid, parentSessionID: sid }, name: "link a session under a parent", mode: "status" });
      await ctx.http("POST", "/api/plan-render", { body: { sessionID: sid, file: "/does/not/exist.html" }, name: "render a plan that does not exist", mode: "status" });
      await ctx.until(() => ev.frames.some((f) => f.kind === "progress.updated"), { what: "a progress.updated frame", timeoutMs: 10_000 });
      ctx.observeEvents("what the session tools publish", ["event:progress.updated", "event:appControl"], ev.frames, { chain: [], only: (k) => ["progress.updated", "appControl"].includes(k) });
      ev.close();
    },
  },
  {
    id: "tools-box",
    area: "tools",
    title: "the agent-facing routes that need a live tool call or a lead chat: their refusals; the desktop plugin executor's routes",
    surfaces: [
      "http:POST /api/agents/change", "http:POST /api/agents/chat-projects", "http:POST /api/agents/chat-start", "http:POST /api/agents/handoff", "http:POST /api/agents/read",
      "http:POST /api/agents/skills-installed", "http:POST /api/agents/propose", "http:POST /api/agents/trial", "http:POST /api/agents/trial-read", "http:POST /api/agents/trial-wait",
      "http:POST /api/topics/lead/:op", "http:GET /api/requests/context", "http:POST /api/requests/report",
      "http:POST /api/cap", "http:GET /api/cap", "http:GET /api/cap/:param", "http:POST /api/cap/:param/start", "http:POST /api/cap/:param/log", "http:POST /api/cap/:param/done", "http:PUT /api/plugins/registry", "http:GET /api/plugins/registry",
    ],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session(CHAT).id;
      const body = { sessionID: sid, messageID: "msg_contract", callID: "call_contract" };
      // Without a verified live tool call of a chat Manta leads, each is refused: the status and the refusal's shape are the contract
      for (const [path, extra] of [
        ["/api/agents/change", { action: "create", draft: {} }],
        ["/api/agents/chat-projects", {}],
        ["/api/agents/chat-start", { project: "x" }],
        ["/api/agents/handoff", { agent: "dev", title: "t", brief: "b" }],
        ["/api/agents/read", { agent: "dev" }],
        ["/api/agents/skills-installed", {}],
        ["/api/agents/propose", {}],
        ["/api/agents/trial", {}],
        ["/api/agents/trial-read", { trialId: "x", case: "y" }],
        ["/api/agents/trial-wait", { trialId: "x" }],
        ["/api/topics/lead/start", { title: "t" }],
        ["/api/requests/report", { text: "r" }],
      ]) {
        await ctx.http("POST", path, { body: { ...body, ...extra }, name: `POST ${path} outside a lead chat`, mode: "status" });
      }
      await ctx.http("GET", `/api/requests/context?sessionID=${sid}&messageID=&callID=`, { name: "GET /api/requests/context outside a request", mode: "status" });
      await ctx.http("GET", "/api/topics/lead/turn-context?sessionID=" + sid, { name: "turn context of a chat Manta does not lead", mode: "status" });

      // the desktop app's plugin executor (src/main/capExecutor.ts): publish the registry, create / read / run a cap job
      const reg = await ctx.http("PUT", "/api/plugins/registry", { body: [{ name: "contract-plugin", description: "d", valid: true, inputs: [], yaml: "name: contract-plugin\n" }], name: "publish the plugin registry", mode: "schema" });
      ctx.expect(reg.status === 200, `registry publish answered ${reg.status} ${JSON.stringify(reg.body)}`);
      await ctx.http("GET", "/api/plugins/registry", { name: "read the registry back", mode: "schema" });
      await ctx.http("PUT", "/api/plugins/registry", { body: [], name: "clear the registry", mode: "schema" });
      const jobsChat = ctx.session("beta/Jobs");
      const made = await ctx.http("POST", "/api/cap", { body: { capability: "contract.noop", input: { n: 1 }, sessionID: jobsChat.id, directory: jobsChat.cwd }, name: "queue a capability job", mode: "schema" });
      ctx.expect(made.status === 200 && /^[0-9a-f]{8}$/.test(made.body?.id), `POST /api/cap answered ${made.status} ${JSON.stringify(made.body)}`);
      const id = made.body.id;
      const queued = await ctx.http("GET", `/api/cap/${id}`, { name: "read the queued job", mode: "schema" });
      ctx.expect(queued.body?.status === "queued", "a new job is queued");
      await ctx.http("POST", `/api/cap/${id}/log`, { body: { chunk: "too early" }, name: "log before the job started (refused)", mode: "status" });
      const start = await ctx.http("POST", `/api/cap/${id}/start`, { body: {}, name: "the executor claims the job", mode: "exact" });
      ctx.expect(start.status === 200 && start.body?.ok === true, "a queued job can be started");
      await ctx.http("POST", `/api/cap/${id}/start`, { body: {}, name: "claim it twice (refused)", mode: "status" });
      await ctx.http("POST", `/api/cap/${id}/log`, { body: { chunk: "step one\n" }, name: "append to the job's log", mode: "exact" });
      const before = (await readMessages(ctx, jobsChat.id)).length;
      await ctx.http("POST", `/api/cap/${id}/done`, { body: { status: "done", result: { ok: true } }, name: "finish the job", mode: "exact" });
      await ctx.until(async () => (await readMessages(ctx, jobsChat.id)).length > before, { what: "the chat to be told the capability job finished", timeoutMs: 60_000 });
      await ctx
        .until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[jobsChat.id]?.busy === false, { what: "the chat to go idle", timeoutMs: 40_000 })
        .catch(async (e) => {
          const st = (await ctx.client.rpc("sessions:window-status")).body?.result?.[jobsChat.id];
          throw new Error(`${e.message}; status ${JSON.stringify(st)}; transcript ${describeMsgs(await readMessages(ctx, jobsChat.id), 4)}`);
        });
      const done = await ctx.http("GET", `/api/cap/${id}`, { name: "read the finished job", mode: "schema" });
      ctx.expect(done.body?.status === "done", "the job is done");
      await ctx.http("GET", `/api/cap?sessionID=${encodeURIComponent(jobsChat.id)}`, { name: "list a chat's capability jobs", mode: "schema" });
      await ctx.http("GET", "/api/cap/0badf00d", { name: "read an unknown job", mode: "exact" });
    },
  },
  {
    id: "push-notify",
    area: "push",
    title: "push and presence routes, recorded at the server boundary only (no APNs / gateway is ever contacted)",
    surfaces: ["http:POST /push/register-apns", "http:POST /push/focus", "http:POST /push/desktop-presence", "rpc:push:register-apns", "http:POST /api/diagnostics/ios"],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session(CHAT).id;
      await ctx.http("POST", "/push/register-apns", { body: { token: "00".repeat(32), env: "development" }, name: "register an APNs token", mode: "schema" });
      await ctx.http("POST", "/push/register-apns", { body: {}, name: "register without a token", mode: "exact" });
      await ctx.rpc("push:register-apns", ["11".repeat(32)], { name: "register an APNs token over /rpc", mode: "schema" });
      await ctx.rpc("push:register-apns", [""], { name: "register an empty token over /rpc", mode: "exact" });
      await ctx.http("POST", "/push/focus", { body: { sessionID: sid, focused: true }, name: "tell the box a chat is in focus", mode: "status" });
      await ctx.http("POST", "/push/focus", { body: { sessionID: sid, focused: false }, name: "tell the box the chat lost focus", mode: "status" });
      await ctx.http("POST", "/push/desktop-presence", { body: { active: true }, name: "desktop presence", mode: "status" });
      await ctx.http("POST", "/api/diagnostics/ios", { body: { events: [{ at: 1, kind: "contract", message: "diagnostic" }] }, name: "an iOS diagnostics upload", mode: "status" });
      await ctx.http("POST", "/push/answer", { body: { sessionID: sid }, name: "answer a push action without a pending question", mode: "status" });
    },
  },
];
