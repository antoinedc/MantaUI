// W6: the `deliver` plugin tool (tools/deliver.ts): a thin registrar over POST /api/artifacts/deliver that sends exactly the arguments the model gave plus the
// call's own identity, relays the box's refusal as the error the model reads, and is listed the way the rest of the pack lists a verified tool.
// Pure: no network, no opencode binary (a fake box answers).
import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadManta, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";
import { serveJson } from "./serve-json.mjs";

const { tree, imp } = await loadManta("9d3e".repeat(8));
after(() => tree.cleanup());
restoreFetchAfterEach(afterEach);
const { allTools } = await imp("tools/index.mjs");
const { CODE_MODE_TOOLS, KEPT_DIRECT_BY_NAME, isCodeModeTool } = await imp("tools/codemode.mjs");
const { TOOL_SCOPES } = await imp("tools/scopes.mjs");

const CTX = { sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3", directory: "/work/proj" };
const deliver = allTools.find((t) => t.name === "deliver");

describe("the deliver tool", () => {
  test("is registered once, with a closed schema whose required arguments are kind and title", () => {
    assert.equal(allTools.filter((t) => t.name === "deliver").length, 1);
    assert.equal(deliver.input.additionalProperties, false);
    assert.deepEqual(Object.keys(deliver.input.properties), ["kind", "title", "body", "url", "path", "for_user", "changes", "answers"]);
    assert.deepEqual(deliver.input.required, ["kind", "title"]);
    assert.deepEqual(deliver.input.properties.kind.enum, ["text", "report", "link", "file", "page"]);
    assert.equal(deliver.input.properties.for_user.type, "boolean");
  });

  test("its description says when to use it: text to paste or a document to read, mentioned in one sentence", () => {
    assert.match(deliver.description, /text to paste or a document to read, deliver it with this tool and mention it in one sentence/);
  });

  test("its description says a mockup, chart or research write-up goes through deliver as a page or report, that a page is an .html file with everything inline, and how to mark feedback spots", () => {
    assert.match(deliver.description, /kind 'page' is a standalone HTML document, an \.html file inside this conversation's folder, in `path` \(up to 5 MB\)/);
    assert.match(deliver.description, /Mockups, prototypes, charts and research write-ups go through this tool, as a 'page'.* or a 'report'/);
    assert.match(deliver.description, /use `serve_page` only when the person asks for a public link/);
    assert.match(deliver.description, /data-feedback=.*data-feedback-ask=/);
    assert.match(deliver.description, /no CDN, no web fonts, no fetch/);
  });

  test("its description says what the page's notes do with the marked spots, that the notes come back as ONE message, and to keep the ids stable across versions", () => {
    assert.match(deliver.description, /in the page's notes the person sees each marked spot dashed and numbered, with your question over the box where they write/);
    assert.match(deliver.description, /reach you as ONE message/);
    assert.match(deliver.description, /Keep the same ids on the same elements when you deliver a new version \(the same title\)/);
    assert.match(deliver.description, /'not placed'/);
  });

  test("its description says a research write-up is a report (or a page for a table or chart), never a loose .md file; to save the library entry first so the box links it; and that kind 'file' stays for real files", () => {
    assert.match(deliver.description, /A research write-up \(what you found, with its sources\) is a 'report', or a 'page' when a table or chart says it better: never a loose \.md file in the worktree/);
    assert.match(deliver.description, /call research_library_save first.*the box links the report to it/);
    assert.match(deliver.description, /kind 'file' stays for real files/);
  });

  test("research_library_save's description says to deliver the write-up as a report, after saving", async () => {
    const save = allTools.find((t) => t.name === "research_library_save");
    assert.match(save.description, /deliver the write-up with `deliver` as a report \(or a page when a table or chart says it better\), never as a loose \.md file/);
  });

  test("serve_page's description says it is only for when the person asks for a public link, and that mockups, charts and write-ups go through deliver", () => {
    const servePage = allTools.find((t) => t.name === "serve_page");
    assert.match(servePage.description, /ONLY for when the person asks for a public link/);
    assert.match(servePage.description, /goes through `deliver` \(kind 'page' or 'report'\)/);
  });

  test("posts a page delivery as the model gave it, path included", async () => {
    const calls = serveJson(200, { ok: true, id: "art_9", title: "Mock" });
    await deliver.execute({ kind: "page", title: "Mock", path: "mock.html" }, CTX);
    assert.deepEqual(calls[0].body, { kind: "page", title: "Mock", path: "mock.html", sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3" });
  });

  test("posts exactly the model's arguments plus the call's own session, message and call ids, and nothing else", async () => {
    const calls = serveJson(200, { ok: true, id: "art_1", title: "Release notes" });
    const out = await deliver.execute({ kind: "text", title: "Release notes", body: "Fixed it." }, CTX);
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].method, calls[0].path], ["POST", "/api/artifacts/deliver"]);
    assert.deepEqual(calls[0].body, { kind: "text", title: "Release notes", body: "Fixed it.", sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3" });
    assert.match(out, /^Delivered "Release notes" \(art_1\)\./);
    assert.match(out, /Mention it in one sentence/);
  });

  test("an omitted for_user is not sent (the box compares the arguments with the running call's own input); a given one is", async () => {
    let calls = serveJson(200, { ok: true, id: "art_1", title: "t" });
    await deliver.execute({ kind: "link", title: "t", url: "https://example.com" }, CTX);
    assert.equal(Object.hasOwn(calls[0].body, "for_user"), false);
    calls = serveJson(200, { ok: true, id: "art_1", title: "t" });
    await deliver.execute({ kind: "link", title: "t", url: "https://example.com", for_user: false }, CTX);
    assert.equal(calls[0].body.for_user, false);
  });

  test("its description says to fill `changes` when the same title is delivered again, naming the places, not inside the page", () => {
    assert.match(deliver.description, /`changes`.*whenever you deliver the same title again/);
    assert.match(deliver.description, /name the places that changed, in words the person reading the page would use/);
    assert.match(deliver.description, /Don't write it inside the page/);
  });

  test("posts `changes`, and says in one sentence when the person sees no \"what changed\" for this version", async () => {
    let calls = serveJson(200, { ok: true, id: "art_1", title: "Mock" });
    const given = await deliver.execute({ kind: "page", title: "Mock", path: "mock.html", changes: "New headline." }, CTX);
    assert.equal(calls[0].body.changes, "New headline.");
    assert.doesNotMatch(given, /what changed/);
    calls = serveJson(200, { ok: true, id: "art_2", title: "Mock", noChanges: true });
    const missing = await deliver.execute({ kind: "page", title: "Mock", path: "mock.html" }, CTX);
    assert.match(missing, /The person sees no "what changed" for this version: pass `changes` next time\./);
  });

  test("asks for data-feedback on changed elements and takes `answers`, posted as given; what the box dropped is relayed", async () => {
    assert.match(deliver.description, /put `data-feedback="<keep_id>"` on each changed element/);
    assert.match(deliver.description, /`answers`.*not built as asked/);
    const answers = [{ n: 3, text: "Kept wide, the label didn't fit." }];
    const calls = serveJson(200, { ok: true, id: "art_1", title: "Mock", answersDropped: "Answers not kept: 9 (not a sent change of this page)." });
    const out = await deliver.execute({ kind: "page", title: "Mock", path: "mock.html", answers }, CTX);
    assert.deepEqual(calls[0].body.answers, answers);
    assert.match(out, /Mention it in one sentence\.\nAnswers not kept: 9 \(not a sent change of this page\)\.$/);
  });

  test("relays what the box read of the page's declared controls, and adds nothing when the box said nothing", async () => {
    serveJson(200, { ok: true, id: "art_1", title: "Mock", controls: "Controls read from this page:\n- theme: 2 options, no result named\nNot read: none" });
    const read = await deliver.execute({ kind: "page", title: "Mock", path: "mock.html" }, CTX);
    assert.match(read, /Mention it in one sentence\.\nControls read from this page:\n- theme: 2 options, no result named\nNot read: none$/);
    serveJson(200, { ok: true, id: "art_2", title: "Mock" });
    assert.match(await deliver.execute({ kind: "page", title: "Mock", path: "mock.html" }, CTX), /Mention it in one sentence\.$/);
  });

  test("relays the boards line after the controls, and tells the agent how to mark boards", async () => {
    serveJson(200, { ok: true, id: "art_3", title: "Mock", controls: "Controls read from this page:", boards: 'Boards: "A", "B" on a canvas.' });
    const read = await deliver.execute({ kind: "page", title: "Mock", path: "mock.html" }, CTX);
    assert.match(read, /Mention it in one sentence\.\nControls read from this page:\nBoards: "A", "B" on a canvas\.$/);
    assert.match(deliver.description, /data-manta-board="<name>"/);
    assert.match(deliver.description, /<div data-manta-canvas>/);
  });

  test("its description has the control declaration and the diagram recipe, with diagrams drawn unasked and their boxes left unmarked", () => {
    assert.match(deliver.description, /data-manta-control=.*data-manta-shows=.*data-result=.*id="manta-views"/);
    assert.match(deliver.description, /fork, a loop, or three or more parts that talk to each other, draw one .*without being asked/);
    assert.match(deliver.description, /mermaid@13\.0\.0 render/);
    assert.match(deliver.description, /no `data-feedback` on a diagram's boxes/);
    assert.doesNotMatch(deliver.description, /only an anchor/);
  });

  test("the box's refusal is the error the model reads, word for word", async () => {
    serveJson(409, { error: "This conversation isn't in a project, so there is nowhere to deliver this. Put it in your reply instead" });
    await assert.rejects(() => deliver.execute({ kind: "text", title: "t", body: "b" }, CTX), /^Error: This conversation isn't in a project/);
    serveJson(400, { error: "body is too long for kind \"text\" (at most 64 KB)" });
    await assert.rejects(() => deliver.execute({ kind: "text", title: "t", body: "b" }, CTX), /too long/);
  });
});

describe("deliver among the pack's lists (#1941 and the tool-scope rules)", () => {
  test("it sends its call id, so it is kept direct by name and never behind Code Mode (through `execute` the box could not verify the call)", () => {
    assert.ok(KEPT_DIRECT_BY_NAME.includes("deliver"));
    assert.ok(!CODE_MODE_TOOLS.includes("deliver"));
    assert.equal(isCodeModeTool("deliver"), false);
  });

  test("it is in no tool-scope group: a job and the lead both keep it", () => {
    assert.deepEqual(Object.entries(TOOL_SCOPES).filter(([, names]) => names.includes("deliver")), []);
  });
});
