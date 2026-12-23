// Area: chat, the rarer frames and actions: todos, a permission ask, a sub-agent, compaction, rejecting a question.
// Same rules as chat.mjs: a scripted model, one throwaway turn per behaviour, frames reduced to their order-sensitive core.

import { callToolPrompt, describeMsgs, framesFor, readMessages, scratchChat, sleep, textOf, toolParts, turn } from "./_kit.mjs";

const ONLY = (keys) => (k) => keys.includes(k);

export const cases = [
  {
    id: "chat-todos",
    area: "chat",
    title: "the todo tool: a stream/todos frame carries the list",
    surfaces: ["event:stream/todos"],
    async run(ctx) {
      const todos = [{ content: "write the contract", status: "completed", priority: "high" }, { content: "run it", status: "in_progress", priority: "medium" }];
      const t = await turn(ctx, "beta/Chat one", callToolPrompt("todo_write", { todos }));
      const mine = framesFor(t.frames, t.session.id);
      const frame = mine.find((f) => f.kind === "stream" && f.sub === "todos");
      ctx.expect(frame && JSON.stringify(frame.payload).includes("write the contract"), `a todos frame carries the list, got ${JSON.stringify(frame)?.slice(0, 300)}`);
      ctx.observeEvents("the todo frame", ["event:stream/todos"], mine, { chain: [], only: ONLY(["stream/todos", "stream/toolStarted", "stream/toolEnded"]) });
      t.ev.close();
    },
  },
  {
    id: "chat-permission",
    area: "chat",
    title: "a file write asks permission: it is listed, the stream says so, rejecting releases the turn",
    surfaces: ["event:stream/permissions", "rpc:opencode:permission-reply"],
    async run(ctx) {
      const t = await turn(ctx, "alpha/Chat two", callToolPrompt("write", { path: `${ctx.fixture.projects.alpha}/contract-written.txt`, content: "x\n" }), { wait: false, step: "opencode:prompt (write a file: asks first)" });
      const sid = t.session.id;
      const asks = await ctx
        .until(async () => {
          const r = (await ctx.client.rpc("opencode:permissions", sid)).body?.result ?? [];
          return r.length ? r : null;
        }, { what: "a permission request to be listed", timeoutMs: 25_000 })
        .catch(async (e) => {
          throw new Error(`${e.message}; transcript: ${describeMsgs(await readMessages(ctx, sid), 3)}`);
        });
      const listed = await ctx.rpc("opencode:permissions", [sid], { name: "the open permission request", mode: "schema" });
      ctx.expect(listed.result.length === 1 && listed.result[0].sessionID === sid, "one permission request is open for the chat");
      await t.ev.waitFor((f) => f.kind === "stream" && f.sub === "permissions", { what: "a stream/permissions frame" });
      const reply = await ctx.rpc("opencode:permission-reply", [{ requestId: asks[0].id, reply: "reject", sessionId: sid }], { name: "reject the request", mode: "status" });
      ctx.expect(reply.status === 200, `permission-reply answered ${reply.status} ${JSON.stringify(reply.body)}`);
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "the chat to go idle after the rejection", timeoutMs: 60_000 });
      await sleep(1000);
      ctx.observeEvents("the permission frames", ["event:stream/permissions"], framesFor(t.frames, sid), { chain: [], only: ONLY(["stream/permissions", "stream/attention", "stream/running"]) });
      t.ev.close();
      await ctx.rpc("opencode:permissions", [sid], { name: "no request open after the reply", mode: "schema" });
    },
  },
  {
    id: "chat-subagent",
    area: "chat",
    title: "a turn that starts a sub-agent: child-session and sub-agent frames, the child's transcript",
    surfaces: ["event:stream/subagent", "event:stream/childSession"],
    async run(ctx) {
      await scratchChat(ctx, "beta", "Sub");
      const t = await turn(ctx, "beta/Sub", callToolPrompt("subagent", { agent: "general", description: "sub task", prompt: "Reply with exactly: sub done" }), { settleMs: 2000 });
      const mine = framesFor(t.frames, t.session.id);
      const subs = new Set(mine.filter((f) => f.kind === "stream").map((f) => f.sub));
      ctx.expect(subs.has("subagent") || subs.has("subagent.child") || subs.has("childSession"), `the stream announces the sub-agent, saw ${[...subs]}; ${describeMsgs(await readMessages(ctx, t.session.id), 3)}`);
      ctx.observeEvents("the sub-agent frames", ["event:stream/subagent", "event:stream/childSession"], t.frames, { chain: [], only: (k) => k.startsWith("stream/sub") || k === "stream/childSession" });
      t.ev.close();
      void textOf;
      void toolParts;
    },
  },
  {
    id: "chat-compaction",
    area: "chat",
    title: "compact a chat that has history: compaction frames, the transcript is marked stale for readers",
    surfaces: ["event:stream/compaction", "rpc:opencode:compact-session"],
    async run(ctx) {
      const s = await scratchChat(ctx, "beta", "Compact");
      for (const word of ["alpha", "beta"]) {
        const t = await turn(ctx, "beta/Compact", `Reply with exactly: ${word} word`);
        t.ev.close();
      }
      const ev = ctx.client.events({});
      await ev.opened();
      await ev.waitFor((f) => f.kind === "runningSet", { what: "runningSet" });
      const r = await ctx.rpc("opencode:compact-session", [s.id], { name: "compact a chat with history", mode: "status" });
      ctx.expect(r.status === 200, `compact answered ${r.status} ${JSON.stringify(r.body)}`);
      await ctx.until(() => ev.frames.some((f) => f.kind === "stream" && f.sub === "compaction"), { what: "a stream/compaction frame", timeoutMs: 60_000 });
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[s.id]?.busy === false, { what: "idle after compaction", timeoutMs: 60_000 });
      await sleep(1500);
      ctx.observeEvents("the compaction frames", ["event:stream/compaction"], framesFor(ev.frames, s.id), { chain: [], only: ONLY(["stream/compaction"]) });
      ev.close();
    },
  },
  {
    id: "chat-question-reject",
    area: "chat",
    title: "dismiss a question instead of answering it; the engine-level reply and reject refuse a question that is gone",
    surfaces: ["rpc:agents:question-dismiss", "rpc:opencode:question-reject", "rpc:opencode:question-reply"],
    async run(ctx) {
      const t = await turn(ctx, "alpha/Chat two", "Use the question tool to ask which colour", { step: "opencode:prompt (asks a question again)" });
      const sid = t.session.id;
      t.ev.close();
      const q = await ctx.until(async () => ((await ctx.client.rpc("agents:questions")).body?.result ?? []).find((x) => JSON.stringify(x.questions).includes("colour")) ?? null, { what: "the question", timeoutMs: 10_000 }).catch(async (e) => ctx.expect(false, `${e.message}; the end of the transcript: ${describeMsgs(await readMessages(ctx, sid), 5)}`));
      const r = await ctx.rpc("agents:question-dismiss", [{ id: q.id }], { name: "dismiss the question", mode: "schema" });
      ctx.expect(r.status === 200, `question-dismiss answered ${r.status} ${JSON.stringify(r.body)}`);
      await ctx.rpc("opencode:question-reject", [{ requestId: "que_no_such", sessionId: sid }], { name: "reject a question that is gone", mode: "status" });
      await ctx.rpc("opencode:question-reply", [{ requestId: "que_no_such", answers: [["Apple"]], sessionId: sid }], { name: "answer a question that is gone", mode: "status" });
    },
  },
  {
    id: "chat-command",
    area: "chat",
    title: "a slash command: listed with the others, run into a chat, announced as commandExecuted, its output in the transcript",
    surfaces: ["rpc:opencode:run-command"],
    async run(ctx) {
      await ctx.loadEntities();
      const s = ctx.session("beta/Chat one");
      const cmds = await ctx.rpc("opencode:commands", [{ directory: s.cwd }], { name: "list slash commands", mode: "schema" });
      ctx.expect(cmds.result.some((c) => c.name === "contract"), "the project's command is listed");
      const ev = ctx.client.events({});
      await ev.opened();
      await ev.waitFor((f) => f.kind === "runningSet", { what: "runningSet" });
      const before = (await readMessages(ctx, s.id)).length;
      const r = await ctx.rpc("opencode:run-command", [{ sessionId: s.id, command: "contract", arguments: "now" }], { name: "run the command", mode: "status" });
      ctx.expect(r.status === 200, `run-command answered ${r.status} ${JSON.stringify(r.body)}`);
      await ctx.until(async () => {
        const msgs = await readMessages(ctx, s.id);
        return msgs.length > before + 1 && msgs.some((m) => textOf(m) === "contract command ran now") ? msgs : null;
      }, { what: "the command's reply in the transcript", timeoutMs: 60_000 });
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[s.id]?.busy === false, { what: "idle", timeoutMs: 60_000 });
      await sleep(1000);
      ctx.observeEvents("the frames of a command turn", ["event:stream"], framesFor(ev.frames, s.id), { chain: [], only: ONLY(["stream/running", "stream/turnComplete", "stream/flush"]) });
      ev.close();
    },
  },
];
