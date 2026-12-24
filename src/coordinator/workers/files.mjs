// The files a machine hands to the user: uploaded by hash, kept per run (so a run can only name its own), and read by the server from
// this copy. The server copies what it keeps, so these are dropped after an hour.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { statePath } from "../../shared/paths.mjs";
import { defaultFreeBytes } from "../../server/jsonStore.mjs";

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const KEEP_MS = 3_600_000;
const MIN_FREE_BYTES = 2 * 1024 ** 3; // the floor a trial copy keeps (agentTrials.mjs)
const AT_ONCE = 3; // per run, as code uploads (bundles.mjs)

export class FileError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createRunFiles({ dir = statePath("coordinator-files"), maxBytes = MAX_FILE_BYTES, now = Date.now, freeBytes = defaultFreeBytes } = {}) {
  const uploading = new Map(); // key → uploads in flight
  // `key` is `<jobId>:<attempt>`, both already checked by whoever made the run
  const runDir = (key) => join(dir, encodeURIComponent(key));

  async function sweep() {
    for (const name of await readdir(dir).catch((e) => (e.code === "ENOENT" ? [] : Promise.reject(e)))) {
      const path = join(dir, name);
      const at = await stat(path).then((s) => s.mtimeMs, () => null);
      if (at !== null && now() - at > KEEP_MS) await rm(path, { recursive: true, force: true });
    }
  }

  /** `req`: the upload's body. Kept only if the bytes have the hash they were named with. `counted(bytes)`: what arrived. */
  async function receive(key, sha256, req, counted = () => {}) {
    const n = uploading.get(key) ?? 0;
    if (n >= AT_ONCE) throw new FileError(429, "Too many transfers at once; try again shortly.");
    uploading.set(key, n + 1);
    try {
      await sweep();
      await mkdir(runDir(key), { recursive: true, mode: 0o700 });
      if ((await freeBytes(dir)) < MIN_FREE_BYTES) throw new FileError(507, "The box is low on disk space; the file was not taken.");
      return await store(key, sha256, req, counted);
    } finally {
      if (uploading.get(key) === 1) uploading.delete(key);
      else uploading.set(key, uploading.get(key) - 1);
    }
  }

  async function store(key, sha256, req, counted) {
    const temp = join(runDir(key), `${randomUUID()}.tmp`);
    const hash = createHash("sha256");
    let size = 0;
    const measure = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > maxBytes) return done(new FileError(413, "The file is over the size limit."));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(req, measure, createWriteStream(temp, { mode: 0o600 }));
      if (hash.digest("hex") !== sha256) throw new FileError(400, "The bytes don't match their hash.");
      await rename(temp, join(runDir(key), sha256));
    } finally {
      counted(size);
      await rm(temp, { force: true });
    }
    return { sha256, bytes: size };
  }

  /** The run's upload under the file name the tool used → its path, or null when this run uploaded no such file. */
  async function take(key, sha256, name) {
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
    const file = basename(String(name));
    if (!file || file === "." || file === "..") return null;
    const folder = join(runDir(key), `${sha256}.d`);
    const path = join(folder, file);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await link(join(runDir(key), sha256), path);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      if (e.code !== "EEXIST") throw e;
    }
    return path;
  }

  return { receive, take, sweep };
}
