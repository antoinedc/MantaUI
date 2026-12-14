// Area: chat. Read a transcript, send a prompt and follow the live stream, answer a question, abort, the inbox, session actions.
// The model is the scripted mock, so every turn is deterministic. Mutating cases use dedicated throwaway chats made by the case.

import { MODEL, describeMsgs, fixture, framesFor, messageCount, readMessages, sleep, textOf, toolParts, turn, waitTurnEnd } from "./_kit.mjs";

const STREAM_FRAMES = [
  "event:runningSet", "event:stream", "event:stream/running", "event:stream/flush", "event:stream/turnComplete", "event:stream/windowStatus",
  "event:stream/context", "event:stream/cache", "event:stream/toolRuns", "event:stream/inbox", "event:status", "event:sync", "event:ws /events",
  "event:opencode",
];

export const cases = [
  {
    id: "chat-read",
    area: "chat",
    title: "read the seeded history: transcript, one message, context, cache, inbox, permissions, questions, session agent",
    surfaces: [
      "rpc:opencode:messages", "rpc:opencode:message", "rpc:opencode:context", "rpc:opencode:cache", "rpc:opencode:inbox",
      "rpc:opencode:permissions", "rpc:opencode:questions", "rpc:opencode:session-agent", "rpc:progress:get", "rpc:opencode:list-sessions",
      "rpc:opencode:vcs-branch", "rpc:opencode:commands", "rpc:opencode:agents", "rpc:opencode:find-files", "rpc:opencode:references",
      "rpc:opencode:models", "rpc:opencode:default-model", "rpc:opencode:model-catalog", "rpc:model-prefs:get",
    ],
    async run(ctx) {
      await fixture(ctx);
      const one = ctx.session("alpha/Chat one");
      const all = await ctx.rpc("opencode:messages", [one.id], { name: "full transcript" });
      ctx.expect(all.status === 200 && all.result.length >= 4, `the seeded chat has at least 4 messages, got ${all.result?.length}`);
      ctx.expect(textOf(all.result[0]).includes("first answer") && all.result.some((m) => textOf(m) === "first answer"), "the first turn's text is in the transcript");
      ctx.expect(toolParts(all.result, "bash").length === 1, "the shell tool call is a tool part of the transcript");
      const last = all.result.at(-1);
      await ctx.rpc("opencode:messages", [one.id, { limit: 2 }], { name: "transcript tail (limit)" });
      const view = await ctx.rpc("opencode:messages", [one.id, { view: true }], { name: "transcript with the box's reading (view)", mode: "schema" });
      ctx.expect(view.status === 200, "view:true must be accepted");
      await ctx.rpc("opencode:message", [one.id, last.info.id], { name: "one message by id" });
      await ctx.rpc("opencode:message", [one.id, "msg_does_not_exist"], { name: "one message, unknown id" });
      await ctx.rpc("opencode:context", [one.id], { name: "context meter" });
      await ctx.rpc("opencode:cache", [one.id], { name: "cache pill", volatile: ["body.result.idleMs", "body.result.staleAt", "body.result.lastCompleted"], mode: "schema" });
      await ctx.rpc("opencode:inbox", [one.id], { name: "pending inbox" });
      await ctx.rpc("opencode:permissions", [one.id], { name: "open permissions" });
      await ctx.rpc("opencode:questions", [one.id], { name: "open questions (none)" });
      await ctx.rpc("opencode:session-agent", [one.id], { name: "session agent" });
      await ctx.rpc("progress:get", [one.id], { name: "progress record" });
      await ctx.rpc("opencode:list-sessions", [one.cwd], { name: "sessions of a folder", mode: "schema" });
      await ctx.rpc("opencode:vcs-branch", [one.cwd], { name: "branch of a folder" });
      await ctx.rpc("opencode:commands", [{ directory: one.cwd }], { name: "slash commands", mode: "schema" });
      await ctx.rpc("opencode:agents", [], { name: "agents for @-mentions", mode: "schema" });
      const files = await ctx.rpc("opencode:find-files", [{ directory: one.cwd, query: "READ" }], { name: "file typeahead" });
      ctx.expect(files.result.includes("README.md"), "file typeahead finds README.md in the project");
      await ctx.rpc("opencode:references", [], { name: "references", mode: "schema" });
      await ctx.rpc("opencode:models", [], { name: "model list", mode: "schema" });
      await ctx.rpc("opencode:default-model", [], { name: "default model" });
      await ctx.rpc("opencode:model-catalog", [], { name: "model catalogue", mode: "status" });
      await ctx.rpc("model-prefs:get", [], { name: "model prefs", mode: "schema" });
    },
  },
  {
    id: "chat-send-stream",
    area: "chat",
    title: "send a prompt; the live stream carries the turn (running → text → turnComplete); the transcript has the reply",
    surfaces: ["rpc:opencode:prompt", "event:ws /events", "event:runningSet", "event:stream", "event:stream/running", "event:stream/flush", "event:stream/turnComplete", "event:stream/windowStatus", "event:stream/context", "event:stream/cache", "event:stream/toolRuns", "event:stream/inbox", "event:stream/messageChanged", "event:status", "event:opencode", "rpc:sessions:window-status", "rpc:sync:snapshot"],
    async run(ctx) {
      const { session, ev, frames, before } = await turn(ctx, "alpha/Chat one", "Reply with exactly: pong from the contract");
      const mine = framesFor(frames, session.id);
      const stream = mine.filter((f) => f.kind === "stream");
      ctx.expect(frames[0]?.kind === "runningSet" && typeof frames[0].payload?.epoch === "string", "the first frame of /events is runningSet carrying the interpreter epoch");
      const running = stream.filter((f) => f.sub === "running");
      ctx.expect(running.some((f) => f.payload?.running === true), "a stream/running frame says the turn started");
      ctx.expect(stream.some((f) => f.sub === "turnComplete"), "a stream/turnComplete frame ends the turn");
      const flushed = stream.filter((f) => f.sub === "flush" && f.payload?.replay !== true).map((f) => f.payload?.text ?? "").join("");
      ctx.expect(flushed.includes("pong from the contract"), `the streamed text reaches the client (flush frames said: ${JSON.stringify(flushed)})`);
      const firstRunning = mine.findIndex((f) => f.kind === "stream" && f.sub === "running" && f.payload?.running === true);
      const complete = mine.findIndex((f) => f.kind === "stream" && f.sub === "turnComplete");
      ctx.expect(firstRunning >= 0 && firstRunning < complete, "running starts before the turn completes");
      ctx.observeEvents("the /events stream of one text turn", ["event:ws /events", "event:runningSet", "event:stream", "event:stream/running", "event:stream/flush", "event:stream/turnComplete", "event:stream/windowStatus", "event:stream/context", "event:stream/cache", "event:stream/toolRuns", "event:stream/inbox", "event:stream/messageChanged", "event:status", "event:opencode"], mine, {
        only: (k) => !["sessions.nesting", "summaryHint", "agentFleet", "topics.updated", "sync"].includes(k),
      });
      ev.close();
      const msgs = await readMessages(ctx, session.id);
      ctx.expect(msgs.length === before + 2 && textOf(msgs.at(-1)) === "pong from the contract", "the transcript gained the user message and the reply");
      await ctx.rpc("sessions:window-status", [], { name: "window status after the turn", mode: "schema" });
      await ctx.rpc("sync:snapshot", [{}], { name: "sync snapshot", mode: "schema" });
    },
  },
  {
    id: "chat-tool-turn",
    area: "chat",
    title: "a turn that runs a shell tool: toolStarted → toolOutput → toolEnded, the tool part in the transcript",
    surfaces: ["event:stream/toolStarted", "event:stream/toolOutput", "event:stream/toolEnded", "event:stream/toolRuns", "event:stream/toolBoundary", "event:stream/stepEnded"],
    async run(ctx) {
      const { session, ev, frames } = await turn(ctx, "alpha/Chat one", "Run exactly this shell command and nothing else: echo contract-tool-ok . Then reply with exactly: tool turn done");
      const mine = framesFor(frames, session.id);
      const subs = mine.filter((f) => f.kind === "stream").map((f) => f.sub);
      for (const need of ["toolStarted", "toolEnded"]) ctx.expect(subs.includes(need), `the stream carries ${need}`);
      ctx.expect(subs.indexOf("toolStarted") < subs.indexOf("toolEnded"), "toolStarted comes before toolEnded");
      ctx.observeEvents("the /events stream of a tool turn", ["event:stream/toolStarted", "event:stream/toolOutput", "event:stream/toolEnded", "event:stream/toolRuns", "event:stream/toolBoundary", "event:stream/stepEnded"], mine, {
        only: (k) => k.startsWith("stream/tool") || k === "stream/stepEnded" || k === "stream/running" || k === "stream/turnComplete",
      });
      ev.close();
      const msgs = await readMessages(ctx, session.id);
      const part = toolParts(msgs, "bash").at(-1);
      ctx.expect(part?.state?.status === "completed" && String(part.state.output).includes("contract-tool-ok"), "the transcript has the completed shell part with its output");
      ctx.expect(textOf(msgs.at(-1)) === "tool turn done", `the final text follows the tool: ${describeMsgs(msgs, 4)}`);
    },
  },
  {
    id: "chat-question",
    area: "chat",
    title: "the seeded chat is waiting on a question: it is replayed on connect, listed, and answering resumes the turn",
    surfaces: ["rpc:opencode:question-reply", "rpc:opencode:questions", "event:stream/questions", "event:stream/attention"],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session("alpha/Chat two").id;
      // a client that connects while a question is open is told about it at once (the sidebar badge and the card)
      const ev = ctx.client.events({});
      await ev.opened();
      await ev.waitFor((f) => f.kind === "stream" && f.sub === "questions" && f.sessionId === sid, { what: "the open question replayed on connect" });
      const listed = await ctx.rpc("opencode:questions", [sid], { name: "the open question" });
      const q = listed.result.find((x) => x.sessionID === sid);
      ctx.expect(q && q.questions?.[0]?.options?.length === 2, `the question lists its options, got ${JSON.stringify(listed.body)?.slice(0, 300)}`);
      const answered = await ctx.rpc("opencode:question-reply", [{ requestId: q.id, answers: [["Apple"]], sessionId: sid }], { name: "answer the question" });
      ctx.expect(answered.status === 200, `question-reply answered ${answered.status}`);
      await ctx.until(async () => toolParts(await readMessages(ctx, sid), "question").at(-1)?.state?.status === "completed", { what: "the question tool to complete" });
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "the chat to go idle", timeoutMs: 60_000 });
      await sleep(1000);
      ctx.observeEvents("the /events stream around a question", ["event:stream/questions", "event:stream/attention"], framesFor(ev.frames, sid), { chain: [], only: (k) => ["stream/questions", "stream/attention", "stream/running", "stream/turnComplete"].includes(k) });
      ev.close();
      const part = toolParts(await readMessages(ctx, sid), "question").at(-1);
      ctx.expect(String(part.state.output).includes("Apple"), `the answer is in the question tool's output: ${JSON.stringify(part.state)?.slice(0, 300)}`);
      await ctx.rpc("opencode:questions", [sid], { name: "no open question after the answer" });
    },
  },
  {
    id: "chat-abort",
    area: "chat",
    title: "abort a turn that is still running (a long shell command); the chat goes idle",
    surfaces: ["rpc:opencode:abort", "event:stream/aborted"],
    async run(ctx) {
      const t = await turn(ctx, "alpha/Chat two", "Run exactly this shell command and nothing else: sleep 120 . Then reply with exactly: never", { wait: false, step: "opencode:prompt (long command)" });
      const sid = t.session.id;
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === true, { what: "the chat to be busy" });
      await ctx.until(async () => toolParts(await readMessages(ctx, sid), "bash").some((p) => p.state?.status === "running"), { what: "the shell tool to be running" });
      const aborted = await ctx.rpc("opencode:abort", [sid], { name: "abort the running turn" });
      ctx.expect(aborted.status === 200, `abort answered ${aborted.status}`);
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "the chat to go idle after the abort" });
      await sleep(1000);
      ctx.observeEvents("the /events stream around an abort", ["event:stream/aborted"], framesFor(t.frames, sid), { only: (k) => ["stream/running", "stream/aborted", "stream/windowStatus", "stream/turnComplete"].includes(k) });
      t.ev.close();
      const msgs = await readMessages(ctx, sid);
      ctx.expect(!textOf(msgs.at(-1)).includes("never"), "the reply the aborted turn would have given never arrives");
    },
  },
  {
    id: "chat-inbox",
    area: "chat",
    title: "send a second message while the agent works: it queues in the inbox, can change delivery and be cancelled",
    surfaces: ["rpc:opencode:inbox", "rpc:opencode:inbox-set-delivery", "rpc:opencode:inbox-cancel", "event:stream/inbox"],
    async run(ctx) {
      const t = await turn(ctx, "alpha/Chat two", "Run exactly this shell command and nothing else: sleep 90 . Then reply with exactly: first done", { wait: false, step: "opencode:prompt (works for a while)" });
      const sid = t.session.id;
      await ctx.until(async () => toolParts(await readMessages(ctx, sid), "bash").some((p) => p.state?.status === "running" && String(p.state?.input?.command ?? "").includes("sleep 90")), { what: "the long command to run" });
      const second = await ctx.rpc("opencode:prompt", [{ sessionId: sid, text: "Reply with exactly: second", model: MODEL, delivery: "queue" }], { name: "opencode:prompt while the agent works (queued)" });
      ctx.expect(second.status === 200, `second prompt answered ${second.status}`);
      const inbox = await ctx.until(async () => {
        const r = (await ctx.client.rpc("opencode:inbox", sid)).body?.result;
        return r?.items?.length ? r : null;
      }, { what: "the queued message to show in the inbox" });
      const item = inbox.items[0];
      await ctx.rpc("opencode:inbox", [sid], { name: "the pending inbox", unordered: [] });
      const steered = await ctx.rpc("opencode:inbox-set-delivery", [{ sessionId: sid, id: item.id, delivery: "steer" }], { name: "change delivery to steer", mode: "schema" });
      ctx.expect(steered.status === 200, `set-delivery answered ${steered.status} ${JSON.stringify(steered.body)}`);
      const cancelled = await ctx.rpc("opencode:inbox-cancel", [{ sessionId: sid, id: item.id, restore: true }], { name: "cancel the queued message", mode: "schema" });
      ctx.expect(cancelled.status === 200, `inbox-cancel answered ${cancelled.status} ${JSON.stringify(cancelled.body)}`);
      await ctx.rpc("opencode:abort", [sid], { name: "abort to end the long command" });
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "idle after abort" });
      await sleep(800);
      ctx.observeEvents("the inbox frames while a message is queued", ["event:stream/inbox"], framesFor(t.frames, sid), { chain: [], only: (k) => k === "stream/inbox" });
      t.ev.close();
    },
  },
  {
    id: "chat-sessions",
    area: "chat",
    title: "session actions: fork, clear, compact, ephemeral session, delete, slash command",
    surfaces: ["rpc:opencode:fork-session", "rpc:opencode:clear-session", "rpc:opencode:compact-session", "rpc:opencode:create-ephemeral-session", "rpc:opencode:delete-session-raw", "rpc:opencode:generate-title", "rpc:opencode:search-messages"],
    async run(ctx) {
      await fixture(ctx);
      const one = ctx.session("alpha/Chat one");
      const eph = await ctx.rpc("opencode:create-ephemeral-session", [{ directory: one.cwd, title: "contract ephemeral" }], { name: "create an ephemeral session" });
      ctx.expect(eph.result?.ok === true && /^ses_/.test(eph.result.sessionId), "an ephemeral session is created");
      ctx.alias("ses", eph.result.sessionId, "ephemeral");
      const del = await ctx.rpc("opencode:delete-session-raw", [eph.result.sessionId], { name: "delete the ephemeral session" });
      ctx.expect(del.result?.ok === true, "the ephemeral session is deleted");
      const forked = await ctx.rpc("opencode:fork-session", [{ sessionId: one.id, sessionName: "alpha", windowName: "Forked", cwd: one.cwd }], { name: "fork a chat into a new window", mode: "schema" });
      ctx.expect(forked.status === 200 && /^ses_/.test(forked.result?.newSessionId), `fork answered ${forked.status} ${JSON.stringify(forked.body)?.slice(0, 200)}`);
      ctx.alias("ses", forked.result.newSessionId, "alpha/Forked");
      const forkedMsgs = await readMessages(ctx, forked.result.newSessionId);
      ctx.expect(forkedMsgs.length > 0, "the fork carries the history");
      const cleared = await ctx.rpc("opencode:clear-session", [{ sessionName: "alpha", windowIndex: forked.result.projects.find((p) => p.tmuxSession === "alpha").windows.find((w) => w.opencodeSessionId === forked.result.newSessionId).index, cwd: one.cwd, title: "Cleared" }], { name: "clear a chat (new session in the same window)", mode: "schema" });
      ctx.expect(cleared.status === 200 && /^ses_/.test(cleared.result?.newSessionId), "clear gives a new session");
      ctx.alias("ses", cleared.result.newSessionId, "alpha/Forked (cleared)");
      const compact = await ctx.rpc("opencode:compact-session", [cleared.result.newSessionId], { name: "compact an empty session", mode: "status" });
      const title = await ctx.rpc("opencode:generate-title", [{ directory: one.cwd, instruction: "Reply with exactly: A title", sessionId: one.id }], { name: "generate a title", mode: "status" });
      ctx.expect(compact.status > 0 && title.status > 0, "both calls answered");
      // search: the transcript index is built in the background; wait until the first turn is findable
      const hits = await ctx.until(async () => {
        const r = (await ctx.client.rpc("opencode:search-messages", { query: "first answer", scope: "all", primarySessionId: one.id })).body?.result;
        return r?.hits?.length ? r : null;
      }, { timeoutMs: 45_000, what: "the transcript search to find 'first answer'" });
      await ctx.rpc("opencode:search-messages", [{ query: "first answer", scope: "all", primarySessionId: one.id }], { name: "search messages", mode: "schema" });
      ctx.expect(hits.hits.some((h) => JSON.stringify(h).includes("first answer")), "search finds the seeded turn");
      await ctx.rpc("opencode:search-messages", [{ query: "zzzz-no-such-text-zzzz", scope: "all", primarySessionId: one.id }], { name: "search with no hits", mode: "schema" });
    },
  },
];

void STREAM_FRAMES;
void messageCount;
void waitTurnEnd;
