// Files beside the socket, for the runner: a message's large files and pictures come in by hash, the engine's log goes out.
//
//   fetchAttachment({ jobId, attempt, sha256, signal }) → path     the file in the profile, checked against its hash
//   sendLog({ jobId, attempt, file, signal })                     gzip to `HTTP.log`; throws when it didn't arrive (409: it has one, done)
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { HTTP } from "../shared/workerProtocol/index.mjs";
import { runPath } from "./git.mjs";

const compress = promisify(gzip);
/** The server takes 20 MiB. Cut before compressing, with room for gzip's own bytes: what is sent is under it however it is counted. */
export const LOG_BYTES = 20 * 1024 * 1024 - 64 * 1024;

async function sha256Of(path) {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  return hash.digest("hex");
}

/** The newest `max` bytes of a file. */
async function tail(path, max) {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const bytes = Buffer.alloc(Math.min(size, max));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, size - bytes.length);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export function createAttachments({ api, dir }) {
  async function fetchAttachment({ jobId, attempt, sha256, signal }) {
    if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error("an attachment is named by its sha256");
    const path = join(dir, sha256);
    if ((await sha256Of(path)) === sha256) return path;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const res = await api(runPath(HTTP.attachment, { jobId, attempt }).replace(":sha256", sha256), { signal });
    if (!res.ok) throw new Error(`an attachment could not be fetched (HTTP ${res.status})`);
    const temp = `${path}.${process.pid}.tmp`;
    const hash = createHash("sha256");
    const counted = new Transform({
      transform(chunk, _, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), counted, createWriteStream(temp, { mode: 0o600 }), { signal });
      if (hash.digest("hex") !== sha256) throw new Error("an attachment does not have the hash it was named with");
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
    return path;
  }

  async function sendLog({ jobId, attempt, file, signal }) {
    const body = await compress(await tail(file, LOG_BYTES));
    const res = await api(runPath(HTTP.log, { jobId, attempt }), { method: "PUT", headers: { "content-type": "application/gzip" }, body, signal });
    if (!res.ok && res.status !== 409) throw new Error(`the engine's log could not be sent (HTTP ${res.status})`);
  }

  return { fetchAttachment, sendLog };
}
