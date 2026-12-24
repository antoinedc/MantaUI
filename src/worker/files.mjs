// A tool that names a file of this machine: the bytes go to the box first (by hash, `HTTP.file`), and the call says which upload they
// are. Only a regular file inside the task's folder, also after links are followed. The path itself stays in the call as the agent gave
// it (the box compares it with the running tool call); the box never reads it.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { OUTBOX_DIRNAME } from "../shared/paths.mjs";
import { fileArg } from "../shared/toolFileArgs.mjs";
import { HTTP } from "../shared/workerProtocol/index.mjs";
import { runPath } from "./git.mjs";

export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** A sentence for the model: the tool call is answered with it and nothing is sent. */
export class FileRefusal extends Error {}

/** A copy the box made (`media_save` answers with its path): it is not on this machine. The box allows only its own of this conversation. */
const isBoxCopy = (path) => isAbsolute(path) && basename(dirname(dirname(path))) === OUTBOX_DIRNAME;

const inside = (folder, path) => {
  const rel = relative(folder, path);
  return Boolean(rel) && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};

export function createToolFiles({ api, folder, maxBytes = MAX_FILE_BYTES }) {
  async function upload({ jobId, attempt }, sha256, size, body) {
    const res = await api(runPath(HTTP.file, { jobId, attempt }).replace(":sha256", sha256), {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
      body: body(),
      duplex: "half",
    });
    if (!res.ok) throw new FileRefusal(`The file could not be handed to the box (HTTP ${res.status}); nothing was done. Try again.`);
  }

  async function uploadPath(run, given) {
    const outside = () => new FileRefusal(`"${given}" is not inside this task's folder (${folder}). Only files in it can be handed over; copy it there first.`);
    const lexical = resolve(folder, given);
    let real, root;
    try {
      [real, root] = await Promise.all([realpath(lexical), realpath(folder)]);
    } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") throw new FileRefusal(`No file at "${given}".`);
      throw e;
    }
    if (!inside(root, real)) throw outside();
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new FileRefusal(`"${given}" is not a regular file.`);
      if (stat.size > maxBytes) throw new FileRefusal(`"${given}" is over the ${maxBytes / 1048576} MB limit for handing over a file.`);
      const read = () => handle.createReadStream({ start: 0, autoClose: false, ...(stat.size ? { end: stat.size - 1 } : {}) });
      const hash = createHash("sha256");
      if (stat.size) for await (const chunk of read()) hash.update(chunk);
      const sha256 = hash.digest("hex");
      await upload(run, sha256, stat.size, () => (stat.size ? read() : Buffer.alloc(0)));
      return sha256;
    } finally {
      await handle.close();
    }
  }

  /** → the payload to send: unchanged, or with `mantaFile` naming the upload. `run`: { jobId, attempt } or null. */
  async function prepare(run, pathname, payload) {
    const save = pathname === "/api/media" && payload?.action === "save";
    // media_save with bytes and no file: the bytes are uploaded, under the name the box would give them
    if (save && payload.data && !payload.sourcePath && run) {
      const { data, ...rest } = payload;
      const bytes = Buffer.from(String(data), "base64");
      if (!bytes.length) return payload;
      if (bytes.length > maxBytes) throw new FileRefusal(`The media is over the ${maxBytes / 1048576} MB limit.`);
      const name = typeof rest.filename === "string" && rest.filename.trim() ? rest.filename.split("/").at(-1) : "media";
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await upload(run, sha256, bytes.length, () => bytes);
      return { ...rest, sourcePath: name.replace(/[^A-Za-z0-9._-]/g, "_") || "media", mantaFile: sha256 };
    }
    const arg = fileArg(pathname, payload);
    const given = arg && payload?.[arg];
    // both `data` and `sourcePath`: the box says what is wrong with that, without reading either
    if (typeof given !== "string" || !given.trim() || (save && payload.data) || isBoxCopy(given)) return payload;
    if (!run) throw new FileRefusal("No task runs in this conversation, so no file can be handed over.");
    const mantaFile = await uploadPath(run, given);
    return mantaFile ? { ...payload, mantaFile } : payload;
  }

  return { prepare };
}
