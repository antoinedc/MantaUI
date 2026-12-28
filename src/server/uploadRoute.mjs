// uploadRoute.mjs — POST /api/upload route logic (BET-1460).
//
// Extracted from index.mjs on the projectsRoute.mjs pattern (BET-1458): the
// real route logic is unit-testable here. The 500 catch goes through the
// shared safe-500 writer (safeApiError.mjs) because BOTH consumer surfaces
// render the response's error text to the end user — the desktop chat
// panel's attachment chip (hover text on the red chip) and the iOS composer
// (MantaAPIClient wraps `error` into MantaError.server and shows it). A raw
// fs/stream message would leak absolute UPLOAD_ROOT paths and EPIPE/ENOSPC
// output onto the user's screen; the underlying error is logged server-side
// instead.
//
// Contract:
//   - 200 { path, size } — the absolute remote path the bytes were saved to,
//     and the file's size so far
//   - 409 { error } — a later piece that doesn't follow on from what is there
//   - 507 { error } — a file over 16 MB that would leave less than 2 GB free,
//                     or a write that ran out of space (class 1: a person reads
//                     it). Nothing of the file is left behind.
//   - 400 { error } — "bad session" (session query missing/invalid) or
//                     "missing X-Filename" (no usable filename header)
//   - 500 { error: <UPLOAD_SAFE_500_MESSAGE> } — mkdir/stream failure; the
//     raw error goes to console.warn with an `[api/upload]` tag.
//
// Byte flow: raw bytes on the request body, filename + batch id in headers
// (X-Filename percent-encoded, X-Batch-Id optional). No multipart parser. A
// large file comes in several requests (a tunnel caps one request at 100 MB):
// the first is an ordinary upload, each next one repeats its batch id, names
// the file it got (the basename of `path`) and says in X-Upload-Offset how
// many bytes are already there. Batch dirs are swept by startUploadCleanupPoller
// (src/server/uploads.mjs). The first request of a large file says the whole
// size in X-Upload-Size, so it is refused before anything is sent for nothing.

import { mkdir, open, rm, rmdir, stat, utimes } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { extname, join } from "node:path";
import { defaultFreeBytes } from "./jsonStore.mjs";
import { respondSafe500, UPLOAD_SAFE_500_MESSAGE } from "./safeApiError.mjs";

export const SESSION_RE = /^[A-Za-z0-9._-]+$/;
export const BATCH_RE = /^[0-9]{6,20}$/;

export function safeBasename(name) {
  // Strip path separators and control chars; collapse oddballs to "_".
  let n = String(name).replace(/[\x00-\x1f\\/:*?"<>|]/g, "_");
  if (n === "." || n === "..") n = "file";
  if (!n) n = "file";
  if (n.length > 200) n = n.slice(0, 200);
  return n;
}

/** Create an empty file named `filename` in `dir` without taking over one that is there ("a (2).jpg"). */
async function reserve(dir, filename) {
  const ext = extname(filename);
  for (let n = 1; ; n++) {
    const target = join(dir, n === 1 ? filename : `${filename.slice(0, filename.length - ext.length)} (${n})${ext}`);
    try {
      await (await open(target, "wx")).close();
      return target;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

const LOST_PLACE = "The upload lost its place. Attach the file again.";
const NO_SPACE = "Not enough disk space on the server for this file. Free some space there, then attach it again.";
/** Files up to this size are never refused: screenshots go on a nearly full disk too. */
const UNCHECKED_BYTES = 16 * 1024 * 1024;
const KEEP_FREE_BYTES = 2 * 1024 * 1024 * 1024;

/** A size from a header, 0 when it isn't a whole number. */
const bytesOf = (header) => (/^\d+$/.test(header ?? "") ? Number(header) : 0);

/** Delete what arrived of `target`, and its folder when that leaves it empty. */
async function discard(dir, target) {
  if (target) await rm(target, { force: true });
  await rmdir(dir).catch((e) => {
    if (e.code !== "ENOTEMPTY" && e.code !== "ENOENT") throw e;
  });
}

/** The size of the file at `path`, or -1 when there is none. */
async function sizeOf(path) {
  try {
    return (await stat(path)).size;
  } catch (e) {
    if (e.code === "ENOENT") return -1;
    throw e;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.uploadRoot  Absolute base dir (~/.manta-uploads).
 *        Stream/fs implementations are injectable for failure-path tests;
 *        defaults are the real node implementations.
 */
export function createUploadHandler({
  uploadRoot,
  mkdirImpl = mkdir,
  pipelineImpl = pipeline,
  createWriteStreamImpl = createWriteStream,
  freeBytesImpl = defaultFreeBytes,
}) {
  async function hasRoom(bytes) {
    // The root is made first: on a server that never had an upload there is nothing to measure.
    await mkdirImpl(uploadRoot, { recursive: true });
    try {
      return (await freeBytesImpl(uploadRoot)) - bytes >= KEEP_FREE_BYTES;
    } catch (e) {
      console.warn("[api/upload] couldn't read the free disk space:", e?.message ?? e);
      return true;
    }
  }

  function refuse(res) {
    res.writeHead(507, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: NO_SPACE }));
  }

  return async function handleUpload(req, res, url) {
    const session = url.searchParams.get("session");
    if (!session || !SESSION_RE.test(session)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad session" }));
      return;
    }
    const rawName = req.headers["x-filename"];
    if (typeof rawName !== "string" || !rawName) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "missing X-Filename" }));
      return;
    }
    let decoded;
    try { decoded = decodeURIComponent(rawName); } catch { decoded = rawName; }
    const filename = safeBasename(decoded);

    const batchHeader = req.headers["x-batch-id"];
    const batch = typeof batchHeader === "string" && BATCH_RE.test(batchHeader)
      ? batchHeader
      : String(Date.now());

    const dir = join(uploadRoot, session, batch);
    const offsetHeader = req.headers["x-upload-offset"];
    const offset = offsetHeader === undefined ? null : Number(offsetHeader);
    let target;
    let size;

    const length = bytesOf(req.headers["content-length"]);

    try {
      if (offset === null) {
        const whole = Math.max(length, bytesOf(req.headers["x-upload-size"]));
        if (whole > UNCHECKED_BYTES && !(await hasRoom(whole))) return refuse(res);
        await mkdirImpl(dir, { recursive: true });
        // Files sent together share a batch (the same millisecond), and can share a name.
        target = await reserve(dir, filename);
        await pipelineImpl(req, createWriteStreamImpl(target));
      } else {
        const partial = join(dir, filename);
        if (batch !== batchHeader || !(offset > 0) || (await sizeOf(partial)) !== offset) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: LOST_PLACE }));
          return;
        }
        target = partial;
        // Every later piece belongs to a large file, however small it is itself.
        if (!(await hasRoom(length))) {
          await discard(dir, target);
          return refuse(res);
        }
        // The sweeper goes by the folder's age, which appending doesn't renew.
        await utimes(dir, new Date(), new Date());
        await pipelineImpl(req, createWriteStreamImpl(target, { flags: "a" }));
      }
      size = await sizeOf(target);
    } catch (e) {
      if (e?.code === "ENOSPC" || e?.code === "EDQUOT") {
        console.warn("[api/upload] out of disk space:", e.message);
        await discard(dir, target).catch((err) => console.warn("[api/upload] couldn't delete the partial file:", err?.message ?? err));
        return refuse(res);
      }
      respondSafe500(res, "upload", UPLOAD_SAFE_500_MESSAGE, e);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: target, size }));
  };
}
