// Area: chat. Read a transcript, send a prompt and follow the live stream, answer a question, abort, the inbox, session actions.
// The model is the scripted mock, so every turn is deterministic. Mutating cases use dedicated throwaway chats made by the case.

import { MODEL, describeMsgs, fixture, framesFor, messageCount, readMessages, scratchChat, sleep, textOf, toolParts, turn, waitTurnEnd } from "./_kit.mjs";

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
      // rev counts the changes the box saw, which depends on how the first one raced the first read: apps only compare it with itself
      await ctx.rpc("opencode:inbox", [one.id], { name: "pending inbox", volatile: ["body.result.rev"] });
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
      // the catalogue is OpenCode's and changes under us: not every model has these (the apps decode each as optional)
      await ctx.rpc("opencode:models", [], { name: "model list", mode: "schema", optional: ["family", "variants", "reasoning"] });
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
    title: "a chat asked a question: the turn went on, the box holds the question, and the answer reaches the chat as a message",
    surfaces: ["rpc:agents:questions", "rpc:agents:question-answer", "rpc:agents:question-get", "rpc:opencode:questions", "event:taskQuestion"],
    async run(ctx) {
      await fixture(ctx);
      const sid = ctx.session("alpha/Chat two").id;
      const ev = ctx.client.events({});
      await ev.opened();
      const none = await ctx.rpc("opencode:questions", [sid], { name: "nothing is left waiting inside the turn" });
      ctx.expect(none.result.length === 0, `the turn is not held by its question, got ${JSON.stringify(none.body)?.slice(0, 200)}`);
      const listed = await ctx.rpc("agents:questions", [], { name: "the open question", mode: "schema" });
      const q = listed.result.find((x) => x.questions?.[0]?.options?.length === 2);
      ctx.expect(q, `the question lists its options, got ${JSON.stringify(listed.body)?.slice(0, 400)}`);
      const before = (await readMessages(ctx, sid)).length;
      const answered = await ctx.rpc("agents:question-answer", [{ id: q.id, answers: [["Apple"]] }], { name: "answer the question", mode: "schema" });
      ctx.expect(answered.status === 200, `question-answer answered ${answered.status} ${JSON.stringify(answered.body)}`);
      await ctx.until(async () => (await readMessages(ctx, sid)).slice(before).some((m) => JSON.stringify(m).includes("Apple")), { what: "the answer to arrive in the chat", timeoutMs: 60_000 });
      await ctx.until(async () => (await ctx.client.rpc("sessions:window-status")).body?.result?.[sid]?.busy === false, { what: "the chat to go idle", timeoutMs: 60_000 });
      ctx.observeEvents("the /events stream around an answer", ["event:taskQuestion"], ev.frames, { chain: [], only: (k) => k === "taskQuestion" });
      ev.close();
      const left = (await ctx.client.rpc("agents:questions")).body.result;
      ctx.expect(!left.some((x) => x.id === q.id), "an answered question is no longer open");
      const became = await ctx.rpc("agents:question-get", [{ id: q.id }], { name: "what became of the answered question", mode: "schema" });
      ctx.expect(became.result?.question?.id === q.id && became.result.question.state === "answered" && became.result.closed === null, `an answered question reads as answered, got ${JSON.stringify(became.body)?.slice(0, 400)}`);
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
      await ctx.rpc("opencode:inbox", [sid], { name: "the pending inbox", volatile: ["body.result.rev"] });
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
  {
    // handoff-thread-1: the read both apps build a continued conversation from. Its own scratch chat, and late in the order:
    // it adds a window, which the cases before it must not see.
    id: "chat-thread",
    area: "chat",
    title: "thread:get: a chat alone, with a handoff suggested, and continued into a second part",
    surfaces: ["rpc:thread:get"],
    async run(ctx) {
      const chat = await scratchChat(ctx, "alpha", "Thread chat");
      const thread = (sessionId, name) => ctx.rpc("thread:get", [sessionId], { name, volatile: ["body.result.handoff.id"] });
      const alone = await thread(chat.id, "a chat that was never handed off");
      ctx.expect(alone.result.parts.length === 1 && alone.result.handoff === null, `thread:get answered ${JSON.stringify(alone.body)}`);

      const body = ["Goal", "Current state", "Decisions (and why)", "Dead ends tried", "Next step", "Open questions"].map((h) => `## ${h}\nReply with exactly: ok`).join("\n\n");
      const made = await ctx.rpc("handoff:create", [{ sessionId: chat.id, trigger: "agent", action: "suggest", body }], { mode: "status", name: "a suggested handoff" });
      const suggested = await thread(chat.id, "with a suggestion");
      ctx.expect(suggested.result.handoff?.state === "suggested" && suggested.result.handoff.paused === false, `thread:get answered ${JSON.stringify(suggested.body)}`);

      await ctx.rpc("handoff:start", [{ id: made.result.handoff.id, how: "clear", disposition: "send" }], { mode: "status", name: "hand off" });
      const continued = await thread(chat.id, "continued: asked from the earlier part");
      ctx.expect(continued.result.threadId === chat.id && continued.result.parts.length === 2 && continued.result.liveSessionId !== chat.id, `thread:get answered ${JSON.stringify(continued.body)}`);
      await waitTurnEnd(ctx, continued.result.liveSessionId, 0);
      const live = await thread(continued.result.liveSessionId, "continued: asked from the live part");
      ctx.expect(live.result.threadId === chat.id, `thread:get answered ${JSON.stringify(live.body)}`);
    },
  },
];

void STREAM_FRAMES;
void messageCount;
void waitTurnEnd;
