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
import { uploadRoot } from "../shared/paths.mjs";
import { _resetProvidersCacheForTests, _resetSessionDirectoryCache, _setOcTransport, listMessages, runCommand, sendPrompt } from "./opencode.mjs";
import { makeWithV2 } from "./fixtures/opencodeV2Router.mjs";
import { createUploadHandler } from "./uploadRoute.mjs";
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
  assert.equal(body.files, undefined);
  assert.ok(body.text.startsWith("this\n\n<manta-attached-files>\n"));
  assert.ok(body.text.includes(`\n- ${video} (video/quicktime, 11.0 MB)\n`));
  assert.equal(statSync(video).size, 11 * MB);
});
