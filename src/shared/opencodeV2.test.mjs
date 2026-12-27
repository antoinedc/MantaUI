// Pure V2 → Manta converters (src/shared/opencodeV2.mjs), tested on the recorded
// corpus in src/server/fixtures/opencodeV2Events/ (opencode 2.0.30, Haiku).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mapTimeline,
  mapToolBlock,
  toolTitle,
  toolNameFromV2,
  permissionKeyToV2,
  normalizeToolInput,
  errorFromV2,
  contentText,
  toolOutputText,
  normalizeToolMetadata,
  backgroundResultText,
  isBackgroundSubagent,
  sessionFromV2,
  permissionFromV2,
  isQuestionForm,
  questionFromForm,
  formAnswerFromAnswers,
  createLifecycleAdapter,
} from "./opencodeV2.mjs";
import { isAssistantTurnComplete, isAssistantTurnInProgress } from "./streamInterpretation.mjs";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "server", "fixtures", "opencodeV2Events");
const timeline = (n) => JSON.parse(readFileSync(join(DIR, `${n}.timeline.json`), "utf8"));
const events = (n) => readFileSync(join(DIR, `${n}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const names = ["01-plain-text", "02-slow-bash", "03-edit-todo", "04-task-subagent", "05-question", "06-abort", "07-command-compact", "08-permission"];

test("tool names: V2's shell/subagent are bash/task for every reader; others pass through", () => {
  assert.equal(toolNameFromV2("shell"), "bash");
  assert.equal(toolNameFromV2("subagent"), "task");
  assert.equal(toolNameFromV2("edit"), "edit");
  assert.equal(permissionKeyToV2("bash"), "shell");
  assert.equal(permissionKeyToV2("task"), "subagent");
  assert.equal(permissionKeyToV2("edit"), "edit");
});

test("normalizeToolInput adds the V1 spellings without dropping V2's", () => {
  assert.deepEqual(normalizeToolInput("read", { path: "a" }), { path: "a", filePath: "a" });
  assert.deepEqual(normalizeToolInput("subagent", { agent: "explore" }), { agent: "explore", subagent_type: "explore" });
  assert.deepEqual(normalizeToolInput("shell", null), {});
});

test("errorFromV2: typed classes get the V1 names; status → statusCode + isRetryable; response body kept", () => {
  assert.deepEqual(errorFromV2({ type: "provider.no-route", message: "m" }), { name: "ApiError", data: { message: "m", type: "provider.no-route" } });
  assert.equal(errorFromV2({ type: "provider.auth", message: "m" }).name, "ProviderAuthError");
  assert.equal(errorFromV2({ type: "context.length", message: "m" }).name, "ContextOverflowError");
  assert.equal(errorFromV2({ type: "aborted", message: "m" }).name, "MessageAbortedError");
  const e = errorFromV2({ type: "provider.internal", message: "Overloaded", status: 529, response: { body: "{}" } });
  assert.deepEqual(e.data, { message: "Overloaded", statusCode: 529, isRetryable: true, responseBody: "{}", type: "provider.internal" });
  assert.equal(errorFromV2({ type: "x", message: "m", status: 402 }).data.isRetryable, false);
  assert.equal(errorFromV2(null), undefined);
  assert.equal(errorFromV2({ type: "weird" }).name, "UnknownError");
});

test("contentText / toolOutputText: text joins, files become a marker, the subagent wrapper is unwrapped", () => {
  assert.equal(contentText([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "ab");
  assert.equal(contentText([{ type: "file", name: "x.png", mime: "image/png" }]), "[file x.png image/png]");
  assert.equal(contentText(undefined), "");
  assert.equal(toolOutputText("subagent", [{ type: "text", text: '<subagent sessionID="s" state="completed">\nres\n</subagent>' }]), "res");
  assert.equal(toolOutputText("shell", [{ type: "text", text: "<subagent>x</subagent>" }]), "<subagent>x</subagent>");
});

test("normalizeToolMetadata: sessionID → sessionId; a patch becomes diff/filediff", () => {
  assert.equal(normalizeToolMetadata("subagent", { sessionID: "ses_c" }).sessionId, "ses_c");
  const md = normalizeToolMetadata("edit", { files: [{ file: "a", patch: "P", additions: 2, deletions: 1 }] });
  assert.equal(md.diff, "P");
  assert.deepEqual(md.filediff, { file: "a", patch: "P", additions: 2, deletions: 1 });
  assert.equal(normalizeToolMetadata("edit", { diff: "keep", files: [{ patch: "P" }] }).diff, "keep");
});

test("sessionFromV2 exposes the V1 `directory` and a string title", () => {
  assert.equal(sessionFromV2({ id: "s", location: { directory: "/d" } }).directory, "/d");
  assert.equal(sessionFromV2({ id: "s" }).title, "");
  assert.equal(sessionFromV2(null), null);
});

test("permissionFromV2: file actions get filepath metadata, shell gets command; tool ref kept", () => {
  const edit = permissionFromV2({ id: "p", sessionID: "s", action: "edit", resources: ["/a/b"], save: ["/a/*"] });
  assert.equal(edit.permission, "edit");
  assert.equal(edit.metadata.filepath, "/a/b");
  assert.equal("tool" in edit, false);
  const sh = permissionFromV2({ id: "p", sessionID: "s", action: "shell", resources: ["ls"], save: [], source: { type: "tool", messageID: "m", id: "t" } });
  assert.equal(sh.permission, "bash");
  assert.equal(sh.metadata.command, "ls");
  assert.deepEqual(sh.tool, { messageID: "m", callID: "t" });
});

test("questions: kind gate, shape and the answer mapping (single, multiselect, free text, missing)", () => {
  const form = { id: "frm", sessionID: "s", metadata: { kind: "question", tool: { messageID: "m", id: "t" } }, fields: [
    { key: "a", title: "A", description: "Q A?", type: "string", options: [{ value: "x", label: "X" }], custom: false },
    { key: "b", title: "B", description: "Q B?", type: "multiselect", options: [{ value: "1", label: "One" }] },
  ] };
  assert.equal(isQuestionForm(form), true);
  assert.equal(isQuestionForm({ metadata: { kind: "oauth" } }), false);
  const q = questionFromForm(form);
  assert.equal(q.id, "frm");
  assert.equal(q.questions[0].custom, false);
  assert.equal(q.questions[1].multiple, true);
  assert.deepEqual(formAnswerFromAnswers(form, [["X", "typed"], ["One"]]), { a: "X, typed", b: ["One"] });
  assert.deepEqual(formAnswerFromAnswers(form, []), { a: "", b: [] });
});

// ---- the recorded timelines ----

test("every recorded timeline maps to well-formed messages: unique part ids, known part types, chronological", () => {
  for (const n of names) {
    const msgs = mapTimeline(timeline(n), { sessionID: "ses_x" });
    assert.ok(msgs.length >= 2, n);
    const ids = msgs.flatMap((m) => m.parts.map((p) => p.id));
    assert.equal(new Set(ids).size, ids.length, `${n}: part ids unique`);
    for (const m of msgs) {
      assert.ok(["user", "assistant"].includes(m.info.role), n);
      assert.equal(m.info.sessionID, "ses_x");
      for (const p of m.parts) {
        assert.ok(["text", "reasoning", "tool", "step-finish", "file", "agent"].includes(p.type), `${n}: ${p.type}`);
        assert.equal(p.messageID, m.info.id);
      }
    }
    assert.equal(msgs[0].info.role, "user", n);
  }
});

test("03-edit-todo: tools keep their ids/order; todo_write input is the full list; edit carries a diff", () => {
  const tools = mapTimeline(timeline("03-edit-todo")).flatMap((m) => m.parts).filter((p) => p.type === "tool");
  assert.deepEqual(tools.map((t) => t.tool), ["todo_write", "read", "edit", "todo_write"]);
  assert.equal(tools[0].state.input.todos.length, 2);
  assert.ok(tools.every((t) => t.state.status === "completed" && t.callID === t.id));
  assert.match(tools[2].state.metadata.diff, /-beta\n\+BETA/);
  assert.equal(tools[1].state.input.filePath, tools[1].state.input.path);
});

test("04-task-subagent: the subagent block is a `task` part carrying the child id and the unwrapped result", () => {
  const task = mapTimeline(timeline("04-task-subagent")).flatMap((m) => m.parts).find((p) => p.tool === "task");
  assert.match(task.state.metadata.sessionId, /^ses_/);
  assert.equal(task.state.input.subagent_type, "explore");
  assert.ok(!task.state.output.includes("<subagent"));
});

test("06-abort: the interrupted shell is an errored bash part; the assistant row carries the error", () => {
  const [, a] = mapTimeline(timeline("06-abort"));
  const t = a.parts.find((p) => p.type === "tool");
  assert.equal(t.tool, "bash");
  assert.equal(t.state.status, "error");
  assert.equal(a.info.error.name, "MessageAbortedError");
});

test("07-command-compact: the completed compaction is a summary message holding the summary text", () => {
  const msgs = mapTimeline(timeline("07-command-compact"));
  const summary = msgs.find((m) => m.info.summary);
  assert.ok(summary);
  assert.match(summary.parts[0].text, /^## Objective/);
});

test("assistant token usage rides a step-finish part so the token selectors keep working", () => {
  const a = mapTimeline(timeline("01-plain-text")).find((m) => m.info.role === "assistant");
  assert.ok(a.info.tokens.input >= 0);
  const sf = a.parts.at(-1);
  assert.equal(sf.type, "step-finish");
  assert.deepEqual(sf.tokens, a.info.tokens);
  assert.equal(a.info.modelID, "claude-haiku-4-5");
});

test("mapTimeline tolerates junk", () => {
  assert.deepEqual(mapTimeline(null), []);
  assert.deepEqual(mapTimeline([null, 5, { type: "idle" }, { id: "x", type: "agent-switched" }]), []);
});

// ---- lifecycle adapter ----

const adaptAll = (name) => {
  const a = createLifecycleAdapter();
  return events(name).flatMap((e) => a.adapt(e));
};
const types = (list) => list.map((e) => e.type);

test("lifecycle: a plain turn is busy → … → idle + session.idle, with step.ended usage", () => {
  const out = adaptAll("01-plain-text");
  assert.equal(out.find((e) => e.type === "session.status").properties.status.type, "busy");
  const tail = types(out).slice(-2);
  assert.deepEqual(tail, ["session.status", "session.idle"]);
  const step = out.find((e) => e.type === "session.next.step.ended");
  assert.equal(step.properties.providerID, "anthropic");
  assert.equal(step.properties.finish, "end_turn");
  assert.ok(step.properties.tokens);
});

test("lifecycle: tools surface as message.part.updated tool parts (running → completed) under their V1 name", () => {
  const parts = adaptAll("02-slow-bash").filter((e) => e.type === "message.part.updated").map((e) => e.properties.part);
  assert.deepEqual(parts.map((p) => [p.tool, p.state.status]), [["bash", "running"], ["bash", "completed"]]);
  assert.equal(parts[0].state.input.command.startsWith("for i in"), true);
  assert.equal(parts[0].callID, parts[1].callID);
});

test("lifecycle: an aborted turn → session.error MessageAbortedError, then the idle edge; the tool part errors", () => {
  const out = adaptAll("06-abort");
  const err = out.find((e) => e.type === "session.error");
  assert.equal(err.properties.error.name, "MessageAbortedError");
  const i = types(out);
  assert.ok(i.indexOf("session.error") < i.lastIndexOf("session.idle"));
  assert.equal(out.filter((e) => e.type === "message.part.updated").at(-1).properties.part.state.status, "error");
});

test("lifecycle: a failed turn → session.error (+ an assistant error row for the health registers) then idle", () => {
  const a = createLifecycleAdapter();
  a.adapt({ id: "1", type: "session.step.started", data: { sessionID: "s", model: { providerID: "p", id: "m" }, assistantMessageID: "a" } });
  const out = a.adapt({ id: "2", type: "session.execution.failed", data: { sessionID: "s", error: { type: "provider.internal", message: "Overloaded", status: 529 } } });
  assert.deepEqual(types(out), ["session.error", "message.updated", "session.status", "session.idle"]);
  assert.equal(out[0].properties.error.data.statusCode, 529);
  assert.equal(out[1].properties.info.providerID, "p");
  assert.equal(out[1].properties.info.error.data.statusCode, 529);
});

test("lifecycle: a retry is a session.status retry with attempt/message/next", () => {
  const [r] = createLifecycleAdapter().adapt({ id: "1", type: "session.retry.scheduled", data: { sessionID: "s", attempt: 3, at: 99, error: { message: "Overloaded", status: 529 } } });
  assert.deepEqual(r.properties.status, { type: "retry", attempt: 3, message: "Overloaded", next: 99, statusCode: 529 });
});

test("lifecycle: subagent progress yields a task part with the child id; session.created announces parent", () => {
  const out = adaptAll("04-task-subagent");
  const running = out.filter((e) => e.type === "message.part.updated" && e.properties.part.tool === "task");
  const withChild = running.find((e) => e.properties.part.state.metadata?.sessionId);
  assert.equal(withChild.properties.part.state.status, "running");
  assert.match(withChild.properties.part.state.metadata.sessionId, /^ses_/);
  assert.equal(running.at(-1).properties.part.state.status, "completed");
  const created = out.filter((e) => e.type === "session.created");
  assert.ok(created.some((e) => typeof e.properties.info.parentID === "string"));
});

test("lifecycle: forms → question.asked/replied; permissions keep their names with the card shape", () => {
  const q = adaptAll("05-question");
  const asked = q.find((e) => e.type === "question.asked");
  assert.match(asked.properties.id, /^frm_/);
  assert.equal(asked.properties.questions[0].options.length, 3);
  assert.ok(q.some((e) => e.type === "question.replied" && e.properties.requestID === asked.properties.id));
  const p = adaptAll("08-permission");
  assert.equal(p.find((e) => e.type === "permission.asked").properties.permission, "bash");
  assert.ok(p.some((e) => e.type === "permission.replied"));
});

test("lifecycle: a user prompt entering the inbox is a user.message.created; a non-user item is not", () => {
  const a = createLifecycleAdapter();
  const [u] = a.adapt({ id: "1", type: "session.inbox.enqueued", data: { sessionID: "s", item: { type: "user", payload: { text: "hi" } } } });
  assert.deepEqual(u.properties.message, { role: "user", text: "hi" });
  assert.deepEqual(a.adapt({ id: "2", type: "session.inbox.enqueued", data: { sessionID: "s", item: { type: "compaction" } } }), []);
});

test("lifecycle: events the adapter does not translate produce nothing; junk is safe", () => {
  const a = createLifecycleAdapter();
  for (const t of ["session.text.delta", "project.updated", "shell.created", "session.usage.updated"]) assert.deepEqual(a.adapt({ id: "x", type: t, data: { sessionID: "s" } }), []);
  assert.deepEqual(a.adapt(null), []);
  assert.deepEqual(a.adapt({ type: 5 }), []);
});

// ---- tool card titles ----

test("toolTitle: shell/bash → the full command (multi-line kept as-is)", () => {
  assert.equal(toolTitle("shell", { command: "npm test" }), "npm test");
  assert.equal(toolTitle("bash", { command: "a\nb" }), "a\nb");
  assert.equal(toolTitle("shell", { command: "  " }), undefined);
  assert.equal(toolTitle("shell", {}), undefined);
});

test("toolTitle: file tools → the path relative to the session directory when inside it, else as given", () => {
  const directory = "/home/dev/proj";
  for (const tool of ["read", "edit", "write"]) {
    assert.equal(toolTitle(tool, { path: "/home/dev/proj/src/a.ts" }, { directory }), "src/a.ts");
    assert.equal(toolTitle(tool, { filePath: "/home/dev/proj/b.js" }, { directory: "/home/dev/proj/" }), "b.js");
    assert.equal(toolTitle(tool, { path: "/etc/hosts" }, { directory }), "/etc/hosts");
    assert.equal(toolTitle(tool, { path: "/home/dev/project2/x" }, { directory }), "/home/dev/project2/x");
    assert.equal(toolTitle(tool, { path: "notes.txt" }, { directory }), "notes.txt");
    assert.equal(toolTitle(tool, { path: "/home/dev/proj/a" }), "/home/dev/proj/a");
  }
  assert.equal(toolTitle("read", { path: "/home/dev/proj" }, { directory }), ".");
  assert.equal(toolTitle("read", {}), undefined);
});

test("toolTitle: grep/glob → pattern; task/subagent → description; web tools → url / query", () => {
  assert.equal(toolTitle("grep", { pattern: "^def greet", path: "/x" }), "^def greet");
  assert.equal(toolTitle("glob", { pattern: "**/*.ts" }), "**/*.ts");
  assert.equal(toolTitle("subagent", { description: "Find greet" }), "Find greet");
  assert.equal(toolTitle("task", { description: "Find greet" }), "Find greet");
  assert.equal(toolTitle("webfetch", { url: "https://a.b/c" }), "https://a.b/c");
  assert.equal(toolTitle("websearch", { query: "node test runner" }), "node test runner");
});

test("toolTitle: todo_write/todowrite → '<n> todos' counting the not-completed ones", () => {
  const todos = [{ status: "completed" }, { status: "in_progress" }, { status: "pending" }];
  assert.equal(toolTitle("todo_write", { todos }), "2 todos");
  assert.equal(toolTitle("todowrite", { todos }), "2 todos");
  assert.equal(toolTitle("todo_write", { todos: [{ status: "completed" }] }), "0 todos");
  assert.equal(toolTitle("todo_write", {}), undefined);
});

test("toolTitle: other tools and junk input have no title", () => {
  assert.equal(toolTitle("schedule_create", { cron: "* * * * *" }), undefined);
  assert.equal(toolTitle("mcp_x", { command: "ls" }), undefined);
  assert.equal(toolTitle("shell", null), undefined);
  assert.equal(toolTitle("shell", "ls"), undefined);
  assert.equal(toolTitle(undefined, { command: "ls" }), undefined);
});

test("mapToolBlock: running, completed and error tool parts all carry the title", () => {
  const base = { id: "toolu_1", name: "shell", time: { created: 1 } };
  const input = { command: "npm test" };
  const running = mapToolBlock({ ...base, state: { status: "running", input } }, { messageID: "m", sessionID: "s" });
  const done = mapToolBlock({ ...base, state: { status: "completed", input, content: [] } }, { messageID: "m", sessionID: "s" });
  const err = mapToolBlock({ ...base, state: { status: "error", input, error: { message: "x" } } }, { messageID: "m", sessionID: "s" });
  for (const p of [running, done, err]) assert.equal(p.state.title, "npm test");
  assert.deepEqual([running.state.status, done.state.status, err.state.status], ["running", "completed", "error"]);
});

test("mapToolBlock: file paths are made relative to the directory; a streaming block has no title; a V2-provided title wins", () => {
  const edit = { id: "t", name: "edit", state: { status: "running", input: { path: "/w/src/a.ts" } } };
  assert.equal(mapToolBlock(edit, { messageID: "m", sessionID: "s", directory: "/w" }).state.title, "src/a.ts");
  const streaming = { id: "t", name: "shell", state: { status: "streaming", input: '{"comm' } };
  assert.equal(mapToolBlock(streaming, { messageID: "m", sessionID: "s" }).state.title, undefined);
  const own = { id: "t", name: "shell", state: { status: "running", input: { command: "ls" }, title: "Listing" } };
  assert.equal(mapToolBlock(own, { messageID: "m", sessionID: "s" }).state.title, "Listing");
});

test("mapTimeline threads the directory to tool titles (recorded edit)", () => {
  const tl = timeline("03-edit-todo");
  const dir = "/tmp/manta-rec/dirs/repo";
  const parts = mapTimeline(tl, { sessionID: "s", directory: dir }).flatMap((m) => m.parts).filter((p) => p.type === "tool");
  const byTool = Object.fromEntries(parts.map((p) => [p.tool, p.state.title]));
  assert.equal(byTool.read, "notes.txt");
  assert.equal(byTool.edit, "notes.txt");
  assert.equal(byTool.todo_write, "0 todos");
});

test("lifecycle: a live running tool part carries the title (and keeps it when it completes)", () => {
  const parts = adaptAll("02-slow-bash").filter((e) => e.type === "message.part.updated").map((e) => e.properties.part);
  assert.equal(parts[0].state.status, "running");
  assert.equal(parts[0].state.title, parts[0].state.input.command);
  assert.equal(parts[1].state.title, parts[0].state.title);
  const edit = adaptAll("03-edit-todo").filter((e) => e.type === "message.part.updated").map((e) => e.properties.part);
  assert.equal(edit.find((p) => p.tool === "edit" && p.state.status === "running").state.title, "notes.txt");
  const grep = adaptAll("04-task-subagent").filter((e) => e.type === "message.part.updated").map((e) => e.properties.part);
  assert.equal(grep.find((p) => p.tool === "grep").state.title, "^def greet|^function greet|^export.*greet|^const greet");
});

// ---- N4: a background child's result (recorded on 2.0.30: native `subagent: true` command, `.md` command, command with a subagent `agent`) ----

test("mapTimeline: a subagent synthetic becomes a background-result message; other synthetics stay dropped", () => {
  const msgs = mapTimeline(timeline("09-background-result"), { sessionID: "ses_p" });
  assert.equal(msgs.length, 3, "the plan-mode reminder synthetic is dropped");
  const [md] = msgs;
  assert.deepEqual(md.info, { id: "msg_16a2009810019mUinCPlKl6Rwm", sessionID: "ses_p", role: "assistant", time: { created: 1792781849736, completed: 1792781849736 }, background: true });
  assert.deepEqual(md.parts, [
    {
      id: "msg_16a2009810019mUinCPlKl6Rwm:bg",
      messageID: "msg_16a2009810019mUinCPlKl6Rwm",
      sessionID: "ses_p",
      type: "background-result",
      childSessionId: "ses_e95dff694ffe223zzHtDhYP5y3",
      state: "completed",
      agent: "build",
      text: "md ran X",
    },
  ]);
  assert.equal(msgs[2].parts[0].agent, "explore");
});

test("mapTimeline: a background result is never read as an assistant turn still in flight", () => {
  const msgs = mapTimeline(
    [{ id: "msg_u", type: "user", time: { created: 1 }, text: "go" }, ...timeline("09-background-result").slice(0, 1)],
    { sessionID: "s" },
  );
  assert.equal(isAssistantTurnComplete(msgs), true);
  assert.equal(isAssistantTurnInProgress(msgs), false);
});

test("mapTimeline: V2 does not entity-encode the envelope, so the body is returned raw (even containing </subagent>)", () => {
  const [, native] = mapTimeline(timeline("09-background-result"), { sessionID: "s" });
  assert.equal(native.parts[0].text, 'native ran a<b & "c" </subagent> d');
  assert.equal(native.parts[0].name, undefined, "a description that is not a /command is not a name");
});

test("mapTimeline: background-result name — metadata.manta.name, else a '/…' description; jobId from metadata.manta", () => {
  const rec = (over) => ({
    id: "msg_x",
    type: "synthetic",
    time: { created: 5 },
    description: "/review HEAD~1",
    metadata: { source: "subagent", childID: "ses_c", agent: "build", state: "failed" },
    text: '<subagent sessionID="ses_c" state="failed" description="/review HEAD~1">\nboom\n</subagent>',
    ...over,
  });
  const part = (r) => mapTimeline([r], { sessionID: "s" })[0].parts[0];
  assert.equal(part(rec()).name, "/review HEAD~1");
  assert.equal(part(rec()).state, "failed");
  assert.equal(part(rec()).jobId, undefined);
  const withManta = part(rec({ metadata: { source: "subagent", childID: "ses_c", state: "completed", manta: { jobId: "job1", name: "/review HEAD~1 deep" } } }));
  assert.equal(withManta.jobId, "job1");
  assert.equal(withManta.name, "/review HEAD~1 deep");
  assert.equal(withManta.agent, undefined);
  assert.equal(part(rec({ description: undefined })).name, undefined);
  assert.equal(part(rec({ description: "task: find it" })).name, undefined);
  assert.equal(part(rec({ description: "/review HEAD~1" })).text, "boom");
});

test("mapTimeline: endedBlocked rides the result's manta metadata onto the part (only when true), and the 'needs a decision' header is stripped", () => {
  const part = (manta, text = '[background job "fix-it" needs a decision]\n\nWhich one?') =>
    mapTimeline(
      [{ id: "msg_b", type: "synthetic", time: { created: 1 }, metadata: { source: "subagent", childID: "ses_c", state: "completed", manta }, text }],
      { sessionID: "s" },
    )[0].parts[0];
  const blocked = part({ jobId: "job1", name: "fix-it", endedBlocked: true });
  assert.equal(blocked.endedBlocked, true);
  assert.equal(blocked.state, "completed", "the execution state stays completed");
  assert.equal(blocked.text, "Which one?");
  assert.equal("endedBlocked" in part({ jobId: "job1", name: "fix-it" }), false, "absent means false");
  assert.equal("endedBlocked" in part({ jobId: "job1", endedBlocked: false }), false);
});

test("mapTimeline: the model a task ran on rides the result's manta metadata onto the part (only a provider/model string)", () => {
  const part = (manta) =>
    mapTimeline(
      [{ id: "msg_m", type: "synthetic", time: { created: 1 }, metadata: { source: "subagent", childID: "ses_c", state: "completed", manta }, text: '[background job "x" done]\n\nok' }],
      { sessionID: "s" },
    )[0].parts[0];
  assert.equal(part({ jobId: "job1", model: "openai/gpt-6-sol" }).model, "openai/gpt-6-sol");
  assert.equal("model" in part({ jobId: "job1" }), false, "absent when the result names none (an older result)");
  assert.equal("model" in part({ jobId: "job1", model: "nonsense" }), false);
  assert.equal("model" in part({ jobId: "job1", model: 7 }), false);
});

/** The card part of a job\'s result carrying `manta` metadata. */
const jobResultPart = (manta) =>
  mapTimeline(
    [{ id: "msg_t", type: "synthetic", time: { created: 1 }, metadata: { source: "subagent", childID: "ses_c", state: "completed", manta }, text: '[background job "x" done]\n\nok' }],
    { sessionID: "s" },
  )[0].parts[0];

test("mapTimeline: a specialist's told / blocked actions ride the result's manta metadata onto the part (valid entries only, at most 10); absent when none", () => {
  const part = jobResultPart;
  const p = part({
    jobId: "job1",
    toldActions: [{ kind: "deploy", summary: "fly deploy" }, { kind: 3, summary: "bad" }, "nope"],
    blockedActions: [{ kind: "merge", level: "never", summary: "gh pr merge" }, { kind: "deploy", level: "ask", summary: "fly deploy", extra: "dropped" }, { kind: "publish", level: "weird", summary: "gh gist create" }],
  });
  assert.deepEqual(p.toldActions, [{ kind: "deploy", summary: "fly deploy" }]);
  assert.deepEqual(p.blockedActions, [
    { kind: "merge", level: "never", summary: "gh pr merge" },
    { kind: "deploy", level: "ask", summary: "fly deploy" },
    { kind: "publish", summary: "gh gist create" },
  ]);
  assert.equal(part({ jobId: "job1", toldActions: Array.from({ length: 14 }, (_, i) => ({ kind: "deploy", summary: `s${i}` })) }).toldActions.length, 10);
  for (const none of [{ jobId: "job1" }, { jobId: "job1", toldActions: [], blockedActions: "x" }]) {
    const q = part(none);
    assert.equal("toldActions" in q, false);
    assert.equal("blockedActions" in q, false);
  }
});

test("mapTimeline: the action lists are strict — kind must be an action kind or 'protected', `source` survives only as \"agent\", an exceeded entry needs an ask / never level", () => {
  const part = jobResultPart;
  const p = part({
    jobId: "job1",
    toldActions: [{ kind: "deploy", summary: "fly deploy", source: "agent" }, { kind: "launch_missiles", summary: "bad kind" }, { kind: "publish", summary: "x", source: "user" }, { kind: "edit_code", summary: "ok kind" }],
    blockedActions: [{ kind: "protected", level: "never", summary: "Manta settings or credentials" }, { kind: "merge", level: "ask", summary: "m", source: "agent" }, { kind: "nonsense", level: "ask", summary: "z" }],
    exceededActions: [
      { kind: "deploy", level: "ask", summary: "fly deploy" },
      { kind: "spend", level: "never", summary: "a VM", source: "agent", extra: "dropped" },
      { kind: "publish", summary: "no level" },
      { kind: "send_external", level: "weird", summary: "bad level" },
      { kind: "launch_missiles", level: "ask", summary: "bad kind" },
      { kind: "protected", level: "never", summary: "p" },
      { kind: "delete_data", level: "ask" },
    ],
  });
  assert.deepEqual(p.toldActions, [{ kind: "deploy", summary: "fly deploy", source: "agent" }, { kind: "publish", summary: "x" }, { kind: "edit_code", summary: "ok kind" }]);
  assert.deepEqual(p.blockedActions, [{ kind: "protected", level: "never", summary: "Manta settings or credentials" }, { kind: "merge", level: "ask", summary: "m", source: "agent" }]);
  assert.deepEqual(p.exceededActions, [
    { kind: "deploy", level: "ask", summary: "fly deploy" },
    { kind: "spend", level: "never", summary: "a VM", source: "agent" },
    { kind: "protected", level: "never", summary: "p" },
  ]);
  assert.equal(part({ jobId: "job1", exceededActions: Array.from({ length: 14 }, (_, i) => ({ kind: "deploy", level: "ask", summary: `s${i}` })) }).exceededActions.length, 10);
  for (const none of [{ jobId: "job1" }, { jobId: "job1", exceededActions: [] }, { jobId: "job1", exceededActions: "x" }, { jobId: "job1", exceededActions: [{ kind: "deploy", summary: "no level" }] }]) {
    assert.equal("exceededActions" in part(none), false, JSON.stringify(none));
  }
});

test("mapTimeline: a Manta-posted result's card text drops the '[background job …]' header + its blank line only", () => {
  const part = (text, manta = { jobId: "job1" }) =>
    mapTimeline(
      [{ id: "msg_m", type: "synthetic", time: { created: 1 }, metadata: { source: "subagent", childID: "ses_c", state: "completed", ...(manta ? { manta } : {}) }, text }],
      { sessionID: "s" },
    )[0].parts[0];
  assert.equal(part('[background job "/review HEAD~1" done]\n\nall good\nsecond line').text, "all good\nsecond line");
  assert.equal(part('[background job "x" failed]\n\nError: timed out after 30 minutes').text, "Error: timed out after 30 minutes");
  // a delegate job: the Branch/Worktree lines stay
  assert.equal(
    part('[background job "fix-it" done]\nBranch: b (2 files changed)\nWorktree: /w\n\ndone it').text,
    "Branch: b (2 files changed)\nWorktree: /w\n\ndone it",
  );
  // a name holding quotes still matches; an empty body leaves an empty text
  assert.equal(part('[background job "say "hi" now" done]\n\nbody').text, "body");
  assert.equal(part('[background job "n" done]\n\n').text, "");
  // not that shape → untouched
  assert.equal(part("[background job n done]\n\nbody").text, "[background job n done]\n\nbody");
  assert.equal(part('see [background job "n" done]\n\nbody').text, 'see [background job "n" done]\n\nbody');
  // without metadata.manta.jobId the text is never touched
  assert.equal(part('[background job "n" done]\n\nbody', null).text, '[background job "n" done]\n\nbody');
});

test("mapTimeline: background-result tolerates a missing/odd envelope and missing metadata fields", () => {
  const part = (r) => mapTimeline([{ id: "m", type: "synthetic", time: { created: 1 }, ...r }], { sessionID: "s" })[0]?.parts[0];
  assert.equal(part({ metadata: { source: "subagent", childID: "c", state: "completed" }, text: "plain result" }).text, "plain result");
  assert.equal(part({ metadata: { source: "subagent", childID: "c", state: "completed" }, text: "<subagent sessionID=\"c\" state=\"completed\">no close" }).text, '<subagent sessionID="c" state="completed">no close');
  assert.equal(part({ metadata: { source: "subagent", childID: "c", state: "completed" }, text: '<subagent sessionID="c" state="completed">\nx\n</subagent>' }).text, "x", "envelope without a description attribute");
  // metadata without childID/state: read them from the envelope
  const fromEnv = part({ metadata: { source: "subagent" }, text: '<subagent sessionID="ses_e" state="cancelled" description="a > b">\nbody\n</subagent>' });
  assert.equal(fromEnv.childSessionId, "ses_e");
  assert.equal(fromEnv.state, "cancelled");
  assert.equal(fromEnv.text, "body");
  // no child id anywhere → nothing to pair by → dropped; no text → empty text
  assert.equal(part({ metadata: { source: "subagent" }, text: "orphan" }), undefined);
  assert.equal(part({ metadata: { source: "subagent", childID: "c" } }).text, "");
  assert.equal(part({ metadata: { source: "subagent", childID: "c" } }).state, "unknown");
  // a synthetic that is not a subagent result is still dropped
  assert.equal(part({ metadata: { source: "other" }, text: "x" }), undefined);
  assert.equal(part({ text: "x" }), undefined);
});

test("mapTimeline: a task an agent started from its conversation carries its project, branch and where it started onto the result part (so the card needs no job record); malformed values are dropped", () => {
  const part = (manta) =>
    mapTimeline(
      [{ id: "msg_c", type: "synthetic", time: { created: 1 }, metadata: { source: "subagent", childID: "ses_c", state: "completed", manta }, text: '[background job "x" done]\nProject: Ronda\n\nok' }],
      { sessionID: "s" },
    )[0].parts[0];
  const p = part({ jobId: "j1", name: "Fix it", startedFrom: "agent-chat", project: { slug: "ronda-0f9e8d7c6b", name: "Ronda" }, branch: "agent/dev/fix", isolation: "worktree" });
  assert.equal(p.startedFrom, "agent-chat");
  assert.deepEqual(p.project, { slug: "ronda-0f9e8d7c6b", name: "Ronda" });
  assert.equal(p.branch, "agent/dev/fix");
  assert.equal(p.isolation, "worktree");
  const bad = part({ jobId: "j1", startedFrom: "mention", project: { slug: 3 }, branch: 7, isolation: "weird" });
  for (const k of ["startedFrom", "project", "branch", "isolation"]) assert.equal(k in bad, false, k);
});

test("OpenCode 2.6.7's background-result envelope is peeled like the older one, also without metadata", () => {
  const text = '<background-result kind="subagent" sessionID="ses_c" state="completed" description="say <hi>">\nran a </subagent> b\n</background-result>';
  assert.equal(backgroundResultText(text, { childID: "ses_c", state: "completed", description: "say <hi>" }), "ran a </subagent> b");
  assert.equal(backgroundResultText(text, {}), "ran a </subagent> b");
});

test("a subagent is a background one when asked to be, or (2.6.7, no such input) while its result says the child is running", () => {
  assert.equal(isBackgroundSubagent({ background: true }, {}), true);
  assert.equal(isBackgroundSubagent({ agent: "general" }, { sessionID: "ses_c", status: "running" }), true);
  assert.equal(isBackgroundSubagent({ agent: "general" }, { sessionID: "ses_c", status: "completed" }), false);
  assert.equal(normalizeToolMetadata("subagent", { sessionID: "ses_c", status: "running" }, {}).background, true);
});

test("a note that the user wrote in a side chat maps to a message carrying askNote", () => {
  const note = { ask: "ask_1", title: "Slow calendar on phones", count: 2 };
  const [m] = mapTimeline([{ id: "msg_n", type: "synthetic", time: { created: 5 }, text: "for the model", metadata: { source: "manta", askNote: note } }], { sessionID: "ses_1" });
  assert.deepEqual(m.info.askNote, note);
  assert.equal(m.info.background, true);
});
