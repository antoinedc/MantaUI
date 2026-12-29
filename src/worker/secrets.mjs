// The secret files of the task on this machine: `~/.manta-secrets/<path>`, the same paths as on the box, 0600, in a folder kept
// in memory (manta-worker.service). The values come from the server over the worker's own route and are written nowhere else; no
// log line or error holds a name or a value.
//
//   bring(run, { name, signal })  without `name`: the shared ones, at a round's start; with one: the secret a task asked for
//   clear()                       every file goes: when a round ends, and before the next one is prepared
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SECRETS_DIRNAME } from "../shared/paths.mjs";
import { HTTP } from "../shared/workerProtocol/index.mjs";
import { runPath } from "./git.mjs";

/** How long the start of a round keeps trying a server that doesn't answer. */
const RETRY_FOR_MS = 2 * 60_000;
const SEGMENT = /^\.?[A-Za-z0-9_-]{1,128}$/;

export function createSecretFiles({ api, home, retryForMs = RETRY_FOR_MS, pauseMs = 1000 }) {
  const root = join(home, SECRETS_DIRNAME);

  /** → the files, after tries with growing pauses. A refusal (4xx) is final. */
  async function fetchFiles(run, name, signal) {
    const path = `${runPath(HTTP.secrets, run)}${name === undefined ? "" : `?key=${encodeURIComponent(name)}`}`;
    // one limit for all of it: a request or an answer that stalls is cut at it too, and a stop cuts sooner
    const until = Date.now() + retryForMs;
    const deadline = AbortSignal.timeout(retryForMs);
    const cut = signal ? AbortSignal.any([signal, deadline]) : deadline;
    for (let pause = pauseMs; ; pause = Math.min(pause * 2, 15_000)) {
      let why;
      try {
        const res = await api(path, { signal: cut });
        if (res.status === 404) return []; // a server that hands machines none
        if (res.ok) {
          const files = (await res.json().catch(() => null))?.secrets; // never the parser's message: it quotes the answer
          if (Array.isArray(files)) return files;
          why = "the answer can't be read";
        } else {
          why = `HTTP ${res.status}`;
          if (res.status < 500 && res.status !== 429) throw new Error(`the server refused this task's secrets (${why})`);
        }
      } catch (e) {
        if (signal?.aborted || e.message.startsWith("the server refused")) throw e;
        why = e.cause?.code ?? e.name;
      }
      signal?.throwIfAborted();
      if (deadline.aborted) why = "no answer in time";
      if (deadline.aborted || Date.now() + pause > until) throw new Error(`this task's secrets could not be fetched (${why})`);
      await sleep(pause, undefined, { signal }); // a stop ends the pause at once
    }
  }

  async function write(path, value) {
    const parts = String(path).split("/");
    if (!parts.every((p) => SEGMENT.test(p)) || typeof value !== "string") throw new Error("the server sent a secret file this machine can't write");
    const file = join(root, ...parts);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, value, { mode: 0o600 });
    await chmod(`${file}.tmp`, 0o600);
    await rename(`${file}.tmp`, file);
  }

  async function bring(run, { name, signal } = {}) {
    const files = await fetchFiles(run, name, signal);
    for (const f of files) await write(f.path, f.value);
    if (name !== undefined && files.length === 0) throw new Error("the server sent no file for it");
    return files.length;
  }

  /** Every file goes. What is in the folder, not the folder itself: it is a mount. */
  async function clear() {
    let names;
    try {
      names = await readdir(root);
    } catch (e) {
      if (e.code === "ENOENT") return;
      throw e;
    }
    for (const name of names) await rm(join(root, name), { recursive: true, force: true });
  }

  return { bring, clear };
}
