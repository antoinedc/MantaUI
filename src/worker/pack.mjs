// The files an agent needs in its home (`params.pack`: definition, brief, skills, instructions), fetched by hash. They are written
// only under the three folders below, never through a link, never under a name that walks elsewhere. All of them are checked before
// the first is fetched.
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const PACK_FOLDERS = Object.freeze([".config/opencode/", ".agents/", ".manta/agents/"]);
const AT_ONCE = 8;
const refused = (path, why) => new Error(`pack file ${JSON.stringify(path)} ${why}`);

function checkPath(path) {
  const parts = String(path).split("/");
  const plain = parts.every((p) => p !== "" && p !== "." && p !== "..") && !/[\\\0]/.test(path);
  if (!plain || !PACK_FOLDERS.some((f) => path.startsWith(f))) throw refused(path, "is not allowed: not a plain path under an allowed folder");
}

/** No existing piece of the way to the file, nor the file, may be a link. */
async function checkNoLink(home, path) {
  let at = home;
  for (const part of path.split("/")) {
    at = join(at, part);
    let s;
    try {
      s = await lstat(at);
    } catch (e) {
      if (e.code === "ENOENT") return;
      throw e;
    }
    if (s.isSymbolicLink()) throw refused(path, "goes through a link");
  }
}

export async function installPack({ files, home, fetchFile, signal }) {
  for (const f of files) {
    checkPath(f.path);
    await checkNoLink(home, f.path);
  }
  const waiting = [...files];
  const failed = new AbortController();
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  async function installNext() {
    for (let f = waiting.shift(); f; f = waiting.shift()) {
      stop.throwIfAborted();
      await installFile(f);
    }
  }
  async function installFile(f) {
    const content = await fetchFile(f.sha256, { signal: stop });
    if (content.length !== f.bytes || createHash("sha256").update(content).digest("hex") !== f.sha256) throw refused(f.path, "does not have the hash it was listed with");
    const target = join(home, f.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await checkNoLink(home, f.path);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temp, content, { mode: 0o600, flag: "wx" });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }
  let first;
  const giveUp = (e) => {
    first ??= e;
    failed.abort(e);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, () => installNext().catch(giveUp)));
  if (first) throw first;
}
