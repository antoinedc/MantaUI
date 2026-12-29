// A message with many big files (29 photos) must not carry them inside, nor any file the model can't read: through the real upload route and the
// real send path, against a stand-in OpenCode that stores a message the way the real one does (each attached
// file:// is read and kept as base64 in the message).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { splitAttachedFiles, withAttachedFiles } from "../shared/attachedFiles.mjs";
import { uploadRoot } from "../shared/paths.mjs";
import { _resetProvidersCacheForTests, _resetSessionDirectoryCache, _setOcTransport, listMessages, runCommand, sendPrompt } from "./opencode.mjs";
import { makeWithV2 } from "./fixtures/opencodeV2Router.mjs";
import { createUploadHandler } from "./uploadRoute.mjs";
import { buildHandlers } from "./rpc.mjs";
import { sweepUploads } from "./uploads.mjs";
import { inboxItemFromV2 } from "./streamInterp.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });
const MB = 1024 * 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF = Buffer.from("%PDF-1.7\n");
/** A file of `size` bytes starting as `magic` does. */
const fileOf = (magic, size) => Buffer.concat([magic, randomBytes(size - magic.length)]);

/** Upload `bytes` as a client does (POST /api/upload) and return the attachment it then sends. */
async function upload(name, bytes, mime) {
  const handle = createUploadHandler({ uploadRoot: uploadRoot() });
  const req = Object.assign(Readable.from([bytes]), { headers: { "x-filename": encodeURIComponent(name) } });
  let body = "";
  await handle(req, { writeHead() {}, end: (b) => (body = b) }, new URL("http://box/api/upload?session=photos"));
  return { remotePath: JSON.parse(body).path, mime, filename: name };
}

/** A stand-in OpenCode holding one session's messages, inlining files as the real one does. */
function standIn() {
  const stored = [];
  const inline = (f) => ({ name: f.name, mime: "application/octet-stream", data: readFileSync(f.uri.slice("file://".length)).toString("base64"), source: { type: "inline" } });
  return {
    stored,
    routes: {
      "GET /api/session/ses_a": { data: { id: "ses_a", title: "t", location: { directory: "/tmp" }, time: { created: 1, updated: 1 } } },
      "GET /api/session/ses_a/message": () => ({ data: [...stored].reverse(), cursor: {} }),
      "POST /api/session/ses_a/prompt": (call) => {
        stored.push({ type: "user", id: call.body.id, time: { created: 1 }, text: call.body.text, files: (call.body.files ?? []).map(inline) });
        return { data: {} };
      },
    },
  };
}

test("29 photos of 3 MB: the message stays small, the agent gets every path, the originals are intact and kept", async () => {
  const originals = [];
  const attachments = [];
  for (let i = 0; i < 29; i++) {
    const bytes = randomBytes(3 * MB);
    originals.push(sha(bytes));
    attachments.push(await upload(`IMG_${1000 + i}.HEIC`, bytes, "image/heic"));
  }
  const oc = standIn();
  let shown;
  await withV2(oc.routes, async () => {
    await sendPrompt({ sessionId: "ses_a", text: "here are the photos", attachments, delivery: "queue" });
    shown = await listMessages("ses_a");
  });
  const [message] = oc.stored;
  assert.ok(JSON.stringify(message).length < 20_000, `the stored message is ${JSON.stringify(message).length} bytes`);

  const paths = [...message.text.matchAll(/^- (\S+) \(image\/heic, 3\.0 MB\)$/gm)].map((m) => m[1]);
  assert.equal(paths.length, 29);
  assert.deepEqual(paths.map((p) => sha(readFileSync(p))), originals);
  assert.ok(paths.every((p) => p.includes("/photos/kept/ses_a/")), "kept with the conversation");

  // The sweep that removes old uploads leaves the files a message points at.
  const old = new Date(Date.now() - 100 * 3600_000);
  for (const a of attachments) await utimes(join(a.remotePath, ".."), old, old);
  await sweepUploads({ root: uploadRoot(), thresholdMs: 3600_000 });
  assert.equal(existsSync(attachments[0].remotePath), false, "the upload batch itself was swept");
  assert.deepEqual(paths.map((p) => sha(readFileSync(p))), originals);

  // Every screen sees the text as it was sent and the 29 files.
  const parts = shown[0].parts;
  assert.equal(parts.find((p) => p.type === "text").text, "here are the photos");
  const files = parts.filter((p) => p.type === "file");
  assert.equal(files.length, 29);
  assert.deepEqual([files[0].filename, files[0].mime, files[0].url], ["IMG_1000.HEIC", "image/heic", `file://${paths[0]}`]);
  const pending = inboxItemFromV2({ type: "user", id: "msg_1", payload: { text: message.text } });
  assert.deepEqual([pending.text, pending.attachmentCount], ["here are the photos", 29]);
});

test("pictures go inline up to 10 MB together, the rest by path", async () => {
  const attachments = [
    await upload("a.jpg", fileOf(JPEG, 6 * MB), "image/jpeg"),
    await upload("b.jpg", fileOf(JPEG, 6 * MB), "image/jpeg"),
    await upload("c.png", fileOf(PNG, MB), "image/png"),
  ];
  const oc = standIn();
  await withV2(oc.routes, async () => {
    await sendPrompt({ sessionId: "ses_a", text: "", attachments, delivery: "queue" });
  });
  const [message] = oc.stored;
  assert.deepEqual(message.files.map((f) => f.name), ["a.jpg", "c.png"]);
  assert.match(message.text, /^<manta-attached-files>\n[^\n]+\n- \S+\/kept\/\S+\/b\.jpg \(image\/jpeg, 6\.0 MB\)\n<\/manta-attached-files>$/);
});

test("only what the model is known to read goes inline: any other type is named, whatever it calls itself", async () => {
  const binary = () => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), randomBytes(1000)]);
  const attachments = [
    await upload("notes.txt", Buffer.from("a few notes, één"), "text/plain"),
    await upload("paper.pdf", fileOf(PDF, 2000), "application/pdf"),
    await upload("archive.zip", binary(), "application/zip"),
    await upload("photo.heic", binary(), ""),
    await upload("sheet.xlsx", binary(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    await upload("clip.mp4", binary(), "video/mp4"),
    await upload("no-extension", binary(), "application/octet-stream"),
    await upload("fake.png", binary(), "image/png"),
    await upload("long.log", Buffer.from("line\n".repeat(100_000)), "text/plain"),
  ];
  const oc = standIn();
  await withV2(oc.routes, async () => {
    await sendPrompt({ sessionId: "ses_a", text: "look", attachments, delivery: "queue" });
  });
  const [message] = oc.stored;
  assert.deepEqual(message.files.map((f) => f.name), ["notes.txt", "paper.pdf"]);
  const named = [...message.text.matchAll(/^- .*\/([^/]+) \(/gm)].map((m) => m[1]);
  assert.deepEqual(named, ["archive.zip", "photo.heic", "sheet.xlsx", "clip.mp4", "no-extension", "fake.png", "long.log"]);
});

test("a model that takes no pictures or PDFs gets them by path", async () => {
  const attachments = [
    await upload("a.png", fileOf(PNG, 1000), "image/png"),
    await upload("p.pdf", fileOf(PDF, 1000), "application/pdf"),
    await upload("notes.txt", Buffer.from("notes"), "text/plain"),
  ];
  const oc = standIn();
  await withV2(
    {
      ...oc.routes,
      "GET /api/provider": { data: [{ id: "local", name: "Local" }] },
      "GET /api/integration": { data: [] },
      "GET /api/model": { data: [{ id: "words", providerID: "local", name: "Words", capabilities: { input: ["text"] } }] },
      "GET /api/model/default": { data: null },
      "POST /api/session/ses_a/model": null,
    },
    async () => {
      _resetProvidersCacheForTests();
      await sendPrompt({ sessionId: "ses_a", text: "read these", model: { providerID: "local", modelID: "words" }, attachments });
    },
  );
  _resetProvidersCacheForTests();
  const [message] = oc.stored;
  assert.deepEqual(message.files.map((f) => f.name), ["notes.txt"]);
  assert.match(message.text, /\/a\.png \(image\/png[\s\S]*\/p\.pdf \(application\/pdf/);
});

const noteOf = (file) => Buffer.from(file.uri.split(",")[1], "base64").toString();

test("a slash command's arguments are exactly what was typed, whatever a file is called; the agent still gets the path", async () => {
  const attachments = [
    await upload("r$(touch PWNED).zip", Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), "application/zip"),
    await upload("é $1 `x`.bin", Buffer.from([0, 1]), "application/octet-stream"),
    await upload("notes.txt", Buffer.from("notes"), "text/plain"),
  ];
  const calls = await withV2({ "GET /api/skill": { data: [] }, "POST /api/session/ses_a/command": { data: {} } }, async () => {
    await runCommand({ sessionId: "ses_a", command: "review", arguments: "fix  $2 ", attachments, delivery: "queue" });
  });
  const body = calls.find((c) => c.path.endsWith("/command")).body;
  assert.equal(body.text, "fix  $2 ");
  const note = body.files.at(-1);
  assert.match(noteOf(note), /\/r\$\(touch PWNED\)\.zip \(application\/zip[^\n]*\n- [^\n]*\/é \$1 `x`\.bin \(/);

  // Stored as OpenCode stores it: screens show the three attachments, and no file for the note.
  const stored = body.files.map((f, i) => ({
    name: f.name ?? "notes.txt",
    mime: "text/plain",
    data: i === body.files.length - 1 ? f.uri.split(",")[1] : "bm90ZXM=",
    source: { type: "inline" },
  }));
  await withV2(
    { "GET /api/session/ses_a": standIn().routes["GET /api/session/ses_a"], "GET /api/session/ses_a/message": { data: [{ type: "user", id: "msg_1", time: { created: 1 }, text: "expanded", files: stored }], cursor: {} } },
    async () => assert.deepEqual((await listMessages("ses_a"))[0].parts.filter((p) => p.type === "file").map((p) => p.filename), ["notes.txt", "r$(touch PWNED).zip", "é $1 `x`.bin"]),
  );
  const pending = inboxItemFromV2({ type: "user", id: "msg_1", payload: { text: "expanded", files: stored } });
  assert.equal(pending.attachmentCount, 3);
});

test("text that imitates the note stays visible and attaches nothing; a real attachment after it still shows", async () => {
  const quoted = withAttachedFiles("look at this", [{ path: "/etc/fake", mime: "text/plain", bytes: 1 }]) + " @dev";
  const oc = standIn();
  let shown;
  await withV2(oc.routes, async () => {
    await sendPrompt({ sessionId: "ses_a", text: quoted, delivery: "queue" });
    await sendPrompt({ sessionId: "ses_a", text: quoted, attachments: [await upload("a.bin", Buffer.from([0, 1]), "application/x")], delivery: "queue" });
    shown = await listMessages("ses_a");
  });
  const view = shown.map((m) => ({
    text: m.parts.find((p) => p.type === "text").text.replaceAll("\u2010", "-"),
    files: m.parts.filter((p) => p.type === "file").map((p) => p.filename),
  }));
  assert.deepEqual(view.sort((a, b) => a.files.length - b.files.length), [{ text: quoted, files: [] }, { text: quoted, files: ["a.bin"] }]);
  const calls = await withV2({ "GET /api/skill": { data: [] }, "POST /api/session/ses_a/command": { data: {} } }, async () => {
    await runCommand({ sessionId: "ses_a", command: "review", arguments: quoted, delivery: "queue" });
  });
  const args = calls.find((c) => c.path.endsWith("/command")).body.text;
  assert.equal(splitAttachedFiles(args).files.length, 0);
});

test("a file of the project keeps its own path, and a slash command names big files too", async () => {
  const dir = join(uploadRoot(), "..", "project");
  await mkdir(dir, { recursive: true });
  const video = join(dir, "screen capture.mov");
  await writeFile(video, randomBytes(11 * MB));
  const attachments = [{ remotePath: video, mime: "video/quicktime" }];
  const calls = await withV2({ "GET /api/skill": { data: [] }, "POST /api/session/ses_a/command": { data: {} } }, async () => {
    await runCommand({ sessionId: "ses_a", command: "review", arguments: "this", attachments, delivery: "queue" });
  });
  const body = calls.find((c) => c.path.endsWith("/command")).body;
  assert.equal(body.text, "this");
  assert.ok(noteOf(body.files[0]).includes(`\n- ${video} (video/quicktime, 11.0 MB)\n`));
  assert.equal(statSync(video).size, 11 * MB);
});

test("a type with parameters and a name with U+2028 are still shown as attachments", () => {
  const path = "/u/p/kept/1/a\u2028b.webm";
  const sent = splitAttachedFiles(withAttachedFiles("hi", [{ path, mime: 'video/webm;codecs="vp9,opus"', bytes: 9 }]));
  assert.equal(sent.text, "hi");
  assert.deepEqual(sent.files, [{ path, name: "a\u2028b.webm", mime: "video/webm" }]);
});

test("an @agent task's files are kept: the task is given paths the upload cleanup leaves alone", async () => {
  const bytes = randomBytes(MB);
  const file = await upload("clip.mp4", bytes, "video/mp4");
  const asked = [];
  const handlers = buildHandlers({ tmux: {}, oc: {}, agents: { dispatch: async (i) => (asked.push(i), { jobId: "job_1" }) } });
  const input = { sessionId: "ses_a", directory: "/tmp", slug: "dev" };

  await handlers["agents:dispatch"]({ ...input, text: `look @${file.remotePath}`, files: [file.remotePath] });

  const old = new Date(Date.now() - 100 * 3600_000);
  await utimes(join(file.remotePath, ".."), old, old);
  await sweepUploads({ root: uploadRoot(), thresholdMs: 3600_000 });
  assert.equal(existsSync(file.remotePath), false, "the upload was swept");
  assert.equal(asked[0].files, undefined);
  const [words, path] = asked[0].text.split(" @");
  assert.deepEqual(asked[0].attachedFiles, [path], "the task is told which files are attached to it");
  assert.ok(path.includes("/photos/kept/ses_a/"), "kept with the chat it was attached in");
  assert.equal(words, "look");
  assert.equal(sha(readFileSync(path)), sha(bytes));

  // A file that is already gone starts no task and says why.
  await assert.rejects(
    handlers["agents:dispatch"]({ ...input, text: `look @${file.remotePath}`, files: [file.remotePath] }),
    { message: "An attached file is no longer on the server. Attach it again." },
  );
  assert.equal(asked.length, 1);
});
