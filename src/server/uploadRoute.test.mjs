// Tests for the POST /api/upload route (BET-1460).
//
// These drive the REAL handler (src/server/uploadRoute.mjs — the same module
// index.mjs wires) against a real temp dir; the failure paths inject a
// rejecting mkdir / pipeline. No re-implemented route mock.
//
// Contract pinned:
//   - 400 "bad session" on a missing/invalid session query
//   - 400 "missing X-Filename" on an unusable filename header
//   - 200 { path } on success, with the filename sanitized (no separators)
//   - failure: 500 whose body is ONLY the safe human message — raw
//     fs/stream error text (absolute paths, errno output) never reaches the
//     client body — and the underlying error carried on console.warn.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BATCH_RE,
  SESSION_RE,
  createUploadHandler,
  safeBasename,
} from "./uploadRoute.mjs";
import { UPLOAD_SAFE_500_MESSAGE } from "./safeApiError.mjs";

class FakeRes {
  constructor() {
    this.statusCode = null;
    this.headers = null;
    this.body = "";
  }
  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers;
    return this;
  }
  end(chunk) {
    this.body = typeof chunk === "string" ? chunk : String(chunk ?? "");
  }
}

function makeReq(body, headers = {}) {
  const req = Readable.from([Buffer.from(body ?? "")]);
  req.headers = headers;
  return req;
}

function makeUrl(session) {
  return new URL(`http://x/api/upload${session ? `?session=${encodeURIComponent(session)}` : ""}`);
}

test("the session/filename regexes are pinned (path-traversal guards)", () => {
  assert.equal(SESSION_RE.source, "^[A-Za-z0-9._-]+$");
  assert.equal(BATCH_RE.source, "^[0-9]{6,20}$");
});

test("safeBasename strips separators and control chars", () => {
  // Dots are not separators — "../etc/passwd" collapses to a flat name whose
  // only risk (join()ing upward) is neutralized by the SESSION_RE-guarded
  // session and the BATCH_RE-guarded batch around it. Pinned as-is.
  assert.equal(safeBasename("../etc/passwd"), ".._etc_passwd");
  assert.equal(safeBasename("a/b\\c:d*e?f\"g<h>i|j\u0000k"), "a_b_c_d_e_f_g_h_i_j_k");
  assert.equal(safeBasename("."), "file");
  assert.equal(safeBasename(""), "file");
  assert.equal(safeBasename("x".repeat(300)), "x".repeat(200));
});

test("400 bad session on a missing/invalid session query", async () => {
  const handler = createUploadHandler({ uploadRoot: "/tmp/unused" });
  for (const session of [null, "bad session!", "../escape"]) {
    const res = new FakeRes();
    await handler(makeReq("", { "x-filename": "a.txt" }), res, makeUrl(session));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: "bad session" });
  }
});

test("400 missing X-Filename on an unusable filename header", async () => {
  const handler = createUploadHandler({ uploadRoot: "/tmp/unused" });
  const res = new FakeRes();
  await handler(makeReq("bytes", {}), res, makeUrl("sess1"));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(JSON.parse(res.body), { error: "missing X-Filename" });
});

test("success stores the bytes under <root>/<session>/<batch>/<name> and returns 200 { path }", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-upload-test-"));
  try {
    const handler = createUploadHandler({ uploadRoot: root });
    const res = new FakeRes();
    await handler(
      makeReq("FILEBYTES", { "x-filename": "report.pdf", "x-batch-id": "123456" }),
      res,
      makeUrl("better-ui"),
    );
    assert.equal(res.statusCode, 200);
    const parsed = JSON.parse(res.body);
    assert.deepEqual(parsed, { path: join(root, "better-ui", "123456", "report.pdf"), size: 9 });
    assert.equal(await readFile(parsed.path, "utf8"), "FILEBYTES");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mkdir failure returns 500 with ONLY the safe literal — raw error goes to console.warn", async () => {
  const warnSpy = mock.method(console, "warn");
  const rawError = new Error(
    "EACCES: permission denied, mkdir '/home/dev/.manta-uploads/better-ui'",
  );
  try {
    const handler = createUploadHandler({
      uploadRoot: "/tmp/unused",
      mkdirImpl: async () => {
        throw rawError;
      },
    });
    const res = new FakeRes();
    await handler(
      makeReq("bytes", { "x-filename": "a.txt" }),
      res,
      makeUrl("sess"),
    );
    assert.equal(res.statusCode, 500);
    assert.equal(res.headers["content-type"], "application/json");
    // The exact BET-1460 safe body — pinned literally.
    assert.deepEqual(JSON.parse(res.body), { error: UPLOAD_SAFE_500_MESSAGE });
    assert.ok(!res.body.includes("EACCES"), "raw errno leaked into the 500 body");
    assert.ok(!res.body.includes(".manta-uploads"), "raw path leaked into the 500 body");
    assert.ok(
      warnSpy.mock.calls.some(
        (c) =>
          c.arguments[0] === "[api/upload] 500 → safe body:" &&
          c.arguments[1] === rawError.message,
      ),
      "expected console.warn('[api/upload] 500 → safe body:', <underlying message>)",
    );
  } finally {
    warnSpy.mock.restore();
  }
});

test("two files of one batch with the same name are both kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-upload-test-"));
  try {
    const handler = createUploadHandler({ uploadRoot: root });
    const paths = await Promise.all(
      ["ONE", "TWO"].map(async (bytes) => {
        const res = new FakeRes();
        await handler(makeReq(bytes, { "x-filename": "image.png", "x-batch-id": "123456" }), res, makeUrl("p"));
        return JSON.parse(res.body).path;
      }),
    );
    assert.deepEqual(paths.map((p) => p.slice(join(root, "p", "123456").length + 1)).sort(), ["image (2).png", "image.png"]);
    assert.deepEqual((await Promise.all(paths.map((p) => readFile(p, "utf8")))).sort(), ["ONE", "TWO"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stream failure returns the same 500 contract", async () => {
  const handler = createUploadHandler({
    uploadRoot: "/tmp/unused",
    pipelineImpl: async () => {
      throw new Error("stream blew up mid-pipe");
    },
  });
  const res = new FakeRes();
  await handler(makeReq("bytes", { "x-filename": "a.txt" }), res, makeUrl("sess"));
  assert.equal(res.statusCode, 500);
  assert.deepEqual(JSON.parse(res.body), { error: UPLOAD_SAFE_500_MESSAGE });
  assert.ok(!res.body.includes("mid-pipe"), "raw stream error leaked into the body");
});

/** One upload request against `root`; answers `{ status, body }`. */
async function send(handler, bytes, headers) {
  const res = new FakeRes();
  await handler(makeReq(bytes, { "x-batch-id": "123456", ...headers }), res, makeUrl("p"));
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test("a file sent in pieces ends up whole, under the name the first piece got", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-upload-test-"));
  try {
    const handler = createUploadHandler({ uploadRoot: root });
    await send(handler, "other", { "x-filename": "big.zip" });
    const first = await send(handler, "AAAA", { "x-filename": "big.zip" });
    assert.equal(first.body.path, join(root, "p", "123456", "big (2).zip"));
    assert.equal(first.body.size, 4);
    const name = encodeURIComponent("big (2).zip");
    const second = await send(handler, "BBBB", { "x-filename": name, "x-upload-offset": "4" });
    const third = await send(handler, "CC", { "x-filename": name, "x-upload-offset": "8" });
    assert.deepEqual(third, { status: 200, body: { path: first.body.path, size: 10 } });
    assert.equal(second.body.size, 8);
    assert.equal(await readFile(first.body.path, "utf8"), "AAAABBBBCC");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a piece that doesn't follow on from what is there is refused and changes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-upload-test-"));
  try {
    const handler = createUploadHandler({ uploadRoot: root });
    const first = await send(handler, "AAAA", { "x-filename": "big.zip" });
    for (const headers of [
      { "x-filename": "big.zip", "x-upload-offset": "3" },
      { "x-filename": "big.zip", "x-upload-offset": "junk" },
      { "x-filename": "gone.zip", "x-upload-offset": "4" },
      { "x-filename": "big.zip", "x-upload-offset": "4", "x-batch-id": "nope" },
    ]) {
      const r = await send(handler, "BBBB", headers);
      assert.equal(r.status, 409, JSON.stringify(headers));
      assert.match(r.body.error, /Attach the file again/);
    }
    assert.equal(await readFile(first.body.path, "utf8"), "AAAA");
    assert.deepEqual(await readdir(join(root, "p", "123456")), ["big.zip"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("each piece keeps the upload from being swept as an old one", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-upload-test-"));
  try {
    const handler = createUploadHandler({ uploadRoot: root });
    await send(handler, "AAAA", { "x-filename": "big.zip" });
    const dir = join(root, "p", "123456");
    await utimes(dir, new Date(0), new Date(0));
    await send(handler, "BBBB", { "x-filename": "big.zip", "x-upload-offset": "4" });
    assert.ok((await stat(dir)).mtimeMs > Date.now() - 60_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
