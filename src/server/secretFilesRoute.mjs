// secretFilesRoute.mjs — POST /api/agent/secret-files {sessionID} → {checked, files}, asked by the launcher before each command
// (launcher/allowed.go). Each conversation's answer is kept in memory, and in the hidden folder for a command run while this
// server can't be reached.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { statePath } from "../shared/paths.mjs";

export const SAVED_NAME = "secret-access.json";
const KEPT_SESSIONS = 500; // the oldest go first: neither the file nor the memory grows without limit
const REFRESH_AFTER_MS = 60_000;

/** Changes whenever the secrets list does. */
function listStamp(path = statePath("secrets.json")) {
  try {
    const at = statSync(path);
    return `${at.ino}:${at.size}:${at.mtimeMs}`;
  } catch (e) {
    if (e?.code === "ENOENT") return "";
    throw e;
  }
}

export function createSecretFiles({ access, hidden, stamp = listStamp, now = Date.now, log = console.log, warn = console.warn }) {
  const file = join(hidden, SAVED_NAME);
  const writes = createMutex();
  const answers = new Map(); // sessionID → { stamp, at, result }
  const running = new Map(); // sessionID → { stamp, promise }
  let asked = false;

  async function keep(sessionID, { checked, shared, files }) {
    if (!existsSync(hidden)) return;
    const saved = readJsonSync(file, {});
    const sessions = { ...saved.sessions };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const session = sessionID && checked && !same(sessions[sessionID], files);
    if (!session && same(saved.shared, shared)) return;
    if (session) {
      delete sessions[sessionID];
      sessions[sessionID] = files;
      for (const old of Object.keys(sessions).slice(0, -KEPT_SESSIONS)) delete sessions[old];
    }
    await writeJsonAtomic(file, JSON.stringify({ shared, sessions }), { mode: 0o600 });
  }

  /** Asks `access`, once at a time per conversation, and keeps the answer even when the launcher stopped waiting for it. */
  function compute(sessionID) {
    const at = stamp();
    const going = running.get(sessionID);
    if (going?.stamp === at) return going.promise;
    const promise = (async () => {
      const found = await access.lockFiles(sessionID);
      const result = { checked: found.checked, shared: [...found.shared].sort(), files: [...found.files].sort() };
      answers.delete(sessionID);
      if (result.checked) answers.set(sessionID, { stamp: at, at: now(), result });
      for (const old of [...answers.keys()].slice(0, -KEPT_SESSIONS)) answers.delete(old);
      // a copy that can't be saved doesn't hold up the command
      await writes.runExclusive(() => keep(sessionID, result)).catch((e) => warn(`[secrets] couldn't save the answer for later: ${e?.message ?? e}`));
      return result;
    })().finally(() => {
      if (running.get(sessionID)?.promise === promise) running.delete(sessionID);
    });
    running.set(sessionID, { stamp: at, promise });
    return promise;
  }

  return async function answer(body) {
    // only the lock's own program asks: its first request is what shows commands are being started through it
    if (!asked) log("[secrets-lock] on: commands can read only the secrets their conversation is given.");
    asked = true;
    const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
    const hit = answers.get(sessionID);
    let result;
    if (hit && hit.stamp === stamp()) {
      result = hit.result;
      if (now() - hit.at >= REFRESH_AFTER_MS) compute(sessionID).catch((e) => warn(`[secrets] couldn't check again what session ${sessionID} may use: ${e?.message ?? e}`));
    } else result = await compute(sessionID);
    return { checked: result.checked, files: result.files };
  };
}
