import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createAttachments } from "./attachments.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
function setup(t, respond) {
  const root = mkdtempSync(join(tmpdir(), "manta-worker-att-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asked = [];
  const api = async (path, init = {}) => (asked.push({ path, ...init }), respond(path));
  return { root, asked, dir: join(root, "attachments"), ...createAttachments({ api, dir: join(root, "attachments") }) };
}

test("an attachment is fetched by hash from the run's route, once", async (t) => {
  const { asked, fetchAttachment } = setup(t, () => new Response("picture"));
  const args = { jobId: "job-1", attempt: 2, sha256: sha("picture") };
  const path = await fetchAttachment(args);
  assert.equal(readFileSync(path, "utf8"), "picture");
  assert.equal(await fetchAttachment(args), path);
  assert.deepEqual(asked.map((a) => a.path), [`/worker/v1/runs/job-1/2/attachments/${sha("picture")}`]);
});

test("an attachment that doesn't match its hash, or isn't there, is refused and nothing is left", async (t) => {
  let answer = () => new Response("other");
  const { dir, fetchAttachment } = setup(t, () => answer());
  const args = { jobId: "job-1", attempt: 1, sha256: sha("picture") };
  await assert.rejects(fetchAttachment(args), /hash/);
  answer = () => new Response("no", { status: 404 });
  await assert.rejects(fetchAttachment(args), /404/);
  assert.equal(existsSync(join(dir, args.sha256)), false);
  await assert.rejects(fetchAttachment({ ...args, sha256: "../../etc/passwd" }), /sha256/);
});

test("the engine's log goes gzipped, its newest part when it is over 20 MiB", async (t) => {
  const { root, asked, sendLog } = setup(t, () => new Response("{}"));
  const file = join(root, "engine.log");
  writeFileSync(file, "old\n" + "x".repeat(21 * 1024 * 1024) + "\nnewest\n");
  await sendLog({ jobId: "job-1", attempt: 1, file });
  assert.equal(asked[0].path, "/worker/v1/runs/job-1/1/engine.log.gz");
  assert.equal(asked[0].method, "PUT");
  const text = gunzipSync(asked[0].body).toString();
  assert.ok(Buffer.byteLength(text) <= 20 * 1024 * 1024);
  assert.ok(text.endsWith("\nnewest\n"));
  assert.ok(!text.startsWith("old"));
});

test("a log that didn't arrive says so", async (t) => {
  const { root, sendLog } = setup(t, () => new Response("no", { status: 413 }));
  writeFileSync(join(root, "engine.log"), "a\n");
  await assert.rejects(sendLog({ jobId: "job-1", attempt: 1, file: join(root, "engine.log") }), /413/);
});

test("a log the server already has for this attempt (409) is done", async (t) => {
  const { root, sendLog } = setup(t, () => new Response("have it", { status: 409 }));
  writeFileSync(join(root, "engine.log"), "a\n");
  await sendLog({ jobId: "job-1", attempt: 1, file: join(root, "engine.log") });
});
