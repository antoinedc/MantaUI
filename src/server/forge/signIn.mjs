// signIn.mjs — Manta's own GitHub sign-in ("Connect GitHub", the device grant), kept where only manta-server reads it.
//
// It used to be saved as the SHARED secret GITHUB_TOKEN, and shared secrets are handed to every agent by the secret tool, so any agent
// could push and open pull requests with the owner's full-repository token and skip Manta's publish rules (spec
// docs/superpowers/specs/2026-12-19-github-signin-out-of-shared-secrets.md, tracker #119). This store is a separate owner-only file in the
// server-only folder (serverOnlyRoot, 0700, so the test sandbox covers it): nothing lists it, no RPC returns it, the secret tool never sees it.
// It is NOT in the state folder (~/.manta): the agent-command isolation grants that folder whole to the opencode service and can't hide one file
// inside it (spec 2026-12-17 FR-002a, tracker #132). Its temp files (`writeJsonAtomic`) land beside it, so they stay out of that grant too.
//
// File shape: { v: 1, github?: { token, savedAt }, sharedMoveDone?: true }. `sharedMoveDone` records the one-time move of an old
// shared GITHUB_TOKEN into this store (moveSharedSignIn); it survives a Disconnect so the move never runs twice.

import { readFile, mkdir, chmod, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serverOnlyRoot, statePath } from "../../shared/paths.mjs";
import { createMutex, removeStaleTempFiles, writeJsonAtomic } from "../jsonStore.mjs";
import { loadSecretsStrict, deleteSecret } from "../secrets.mjs";

export const STORE_PATH = join(serverOnlyRoot(), "forge-signin.json");
// Where the store was until #132. The isolation check reads any sign-in file left here as "not isolated" (spec 2026-12-17 FR-008).
const LEGACY_STORE_PATH = statePath("forge-signin.json");
// GitHub's format for an OAuth-app token (the device sign-in is an OAuth app); a personal access token is ghp_ / github_pat_.
export const SIGNIN_TOKEN_PREFIX = "gho_";

const lock = createMutex();

async function readDoc(path) {
  let text;
  try {
    text = await readFile(path, "utf-8");
  } catch (e) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("the sign-in store isn't valid JSON"); // never the parser's message: it quotes the file's text
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("the sign-in store has an unexpected shape");
  return doc;
}

// The folder is owner-only too: created 0700, and an existing looser one is tightened (a failure to do so throws, like any failed write).
async function writeDoc(path, doc) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeJsonAtomic(path, JSON.stringify(doc, null, 2), { mode: 0o600 });
}

/** Manta's own GitHub token, or null when there is none. Throws when the file exists but can't be read (callers say so, never treat it as "none"). */
export async function readGithubSignIn({ path = join(serverOnlyRoot(), "forge-signin.json") } = {}) {
  const t = (await readDoc(path)).github?.token;
  return typeof t === "string" && t ? t : null;
}

/** Store the token (replacing any earlier one), keeping the move marker. */
export function saveGithubSignIn(token, { path = join(serverOnlyRoot(), "forge-signin.json"), now = Date.now } = {}) {
  if (typeof token !== "string" || !token) throw new Error("a sign-in token is required");
  return lock.runExclusive(async () => writeDoc(path, { ...(await readDoc(path)), v: 1, github: { token, savedAt: now() } }));
}

/** Delete Manta's own token only. Returns whether there was one. */
export function deleteGithubSignIn({ path = join(serverOnlyRoot(), "forge-signin.json") } = {}) {
  return lock.runExclusive(async () => {
    const { github, ...rest } = await readDoc(path);
    if (!github) return false;
    await writeDoc(path, rest);
    return true;
  });
}

/** Whether the one-time move out of shared secrets has completed. */
export async function sharedMoveDone({ path = join(serverOnlyRoot(), "forge-signin.json") } = {}) {
  return (await readDoc(path)).sharedMoveDone === true;
}

function markSharedMoveDone({ path = join(serverOnlyRoot(), "forge-signin.json") } = {}) {
  return lock.runExclusive(async () => writeDoc(path, { ...(await readDoc(path)), v: 1, sharedMoveDone: true }));
}

// Carry what the old state-folder file holds (a sign-in, the move record) into the store, then delete it and its temp copies. What the store
// already holds wins. The old file is deleted only after the new one is written.
function moveOutOfStateFolder({ path, legacyPath }) {
  return lock.runExclusive(async () => {
    const old = await readDoc(legacyPath);
    if (old.github || old.sharedMoveDone) await writeDoc(path, { ...old, ...(await readDoc(path)), v: 1 });
    await rm(legacyPath, { force: true });
    await removeStaleTempFiles(legacyPath, { olderThanMs: 0 }); // nothing writes here any more, so none is in flight
  });
}

/**
 * The one-time move (spec FR-004), run at server start until it has completed: a shared secret GITHUB_TOKEN that starts with `gho_` is
 * Manta's own old sign-in. Order: (1) write it to this store, keeping a sign-in already stored here; (2) delete the shared entry (which also
 * removes the secret tool's file for it); (3) record the move as done. Any failure stops there, keeps the shared entry, and the next start
 * retries (a retry after step 1 finds the token already stored and only deletes). A shared value that isn't `gho_` is the owner's own and
 * is left alone; the move is still recorded. Logs one line, never the value. Never throws.
 *
 * Every start also removes this store's old leftover temp files (they can hold the token): the state folder's boot sweep doesn't reach here.
 * Before the shared-secrets move, every start also empties the store's old place in the state folder (#324); if that fails, the old file
 * stays, nothing else is moved, and the next start retries.
 *
 * @returns {Promise<{ status: "already-done" | "moved" | "left-alone" | "failed", step?: string }>}
 */
export async function moveSharedSignIn({
  path = join(serverOnlyRoot(), "forge-signin.json"),
  legacyPath = LEGACY_STORE_PATH,
  loadSecrets = loadSecretsStrict,
  removeSecret = deleteSecret,
  save = saveGithubSignIn,
  log = console,
} = {}) {
  await removeStaleTempFiles(path); // never throws
  let step = "moving the old sign-in file out of the state folder";
  try {
    await moveOutOfStateFolder({ path, legacyPath });
    step = "checking whether the move already ran";
    if (await sharedMoveDone({ path })) return { status: "already-done" };
    step = "reading the shared secrets";
    const entry = loadSecrets().find((s) => s?.scope === "shared" && s.key === "GITHUB_TOKEN");
    if (typeof entry?.value !== "string" || !entry.value.startsWith(SIGNIN_TOKEN_PREFIX)) {
      step = "recording that the move is done";
      await markSharedMoveDone({ path });
      log.info?.(`[forge] GitHub sign-in move: ${entry ? "the shared GITHUB_TOKEN isn't Manta's sign-in, left alone" : "nothing to move"}`);
      return { status: "left-alone" };
    }
    step = "writing the sign-in to Manta's own store";
    if (!(await readGithubSignIn({ path }))) await save(entry.value, { path });
    step = "deleting the shared GITHUB_TOKEN";
    const res = await removeSecret(entry.id);
    if (res?.ok === false) throw new Error(res.error || "the secrets store refused the delete");
    step = "recording that the move is done";
    await markSharedMoveDone({ path });
    log.info?.("[forge] GitHub sign-in move: moved out of shared secrets into Manta's own store");
    return { status: "moved" };
  } catch (e) {
    log.warn?.(`[forge] GitHub sign-in move failed while ${step}: ${e?.message ?? e}; what has not moved stays where it is, and the move retries at the next start`);
    return { status: "failed", step };
  }
}
