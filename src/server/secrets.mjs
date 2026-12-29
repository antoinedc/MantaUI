// secrets.mjs — secure secret store for manta-server (the always-on Linux box).
//
// PROBLEM: the user wants to hand a secret (e.g. a GitHub PAT) to a working
// agent WITHOUT the value ever appearing in the AI transcript. A secret leaks
// the instant its VALUE enters the agent's context — i.e. if it appears in a
// tool's return text, a command string the agent types, or command stdout the
// agent reads back. So the rule baked into this module is:
//
//   The store NEVER returns a secret value to the agent. The `secret_provide`
//   tool MATERIALIZES the value into a 0600 file on the box and returns ONLY
//   the file PATH. The agent then uses it by reference, e.g.
//       git push https://x-access-token:$(cat <path>)@github.com/owner/repo
//   The value lives on disk; the transcript only ever holds the path + the
//   key name + a human-written usage hint (all non-secret).
//
// The HUMAN sets secrets via the manta UI (a key-value card) → the value travels
// renderer → HTTPS → here, never through opencode. There is NO
// `secret_set` tool, on purpose: if an agent could store a secret, the value
// would pass through the transcript.
//
// Two namespaces:
//   - "shared"  → visible to every chat-mode session on the box.
//   - "session" → scoped to one opencode sessionID; only that session's tools
//                 can list/provide it. A session-scoped key SHADOWS a shared
//                 key of the same name for that session.
//
// Server-owned + durable (survives Mac-app-close / reboot), same pattern as
// schedule.mjs / servePage.mjs. Store: ~/.manta/secrets.json (0600).
// Materialized files: ~/.manta-secrets/ (dir 0700, files 0600).

import { readFileSync } from "node:fs";
import { writeFile, mkdir, chmod, rm, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { statePath, secretsRoot } from "../shared/paths.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

const STORE_PATH = statePath("secrets.json");
// Where `secret_provide` writes the materialized value files. Shared secrets go
// directly under here; session-scoped under sessions/<sessionID>/ so two
// sessions can hold same-named secrets without colliding on disk.
const SECRETS_DIR = secretsRoot();

// ---------------------------------------------------------------------------
// Pure helpers (tested)
// ---------------------------------------------------------------------------

// A secret key must be a safe env-var-ish identifier so it's also a safe
// filename and a usable shell variable name: letter/underscore start, then
// letters/digits/underscore, 1-64 chars. Rejects path separators, dots, dashes.
export function isValidKey(key) {
  return typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key);
}

export function isValidScope(scope) {
  return scope === "shared" || scope === "session" || scope === "project";
}

// A stored project is a registry slug (`registered: true`) or a workspace (tmux session) name, as entries saved before that
// were. Used as a path segment for materialized project secrets, so keep it filesystem-safe.
export function isValidProject(name) {
  return typeof name === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(name) && name !== "." && name !== "..";
}

// Which project entries a caller gets: a function `entry → rank` (lowest wins, null = not theirs; secretAccess.mjs), or a
// workspace name, which gets the entries saved under that name.
const asRank = (project) =>
  typeof project === "function" ? project : (s) => (project && !s.registered && s.project === project ? 0 : null);

/** Of the project entries `project` gives this caller, one per name: the best rank, then the latest change. */
function projectEntries(list, project) {
  const rank = asRank(project);
  const best = new Map();
  for (const s of list) {
    if (s.scope !== "project") continue;
    const r = rank(s);
    if (r === null) continue;
    const seen = best.get(s.key);
    if (!seen || r < seen.r || (r === seen.r && (s.updatedAt ?? 0) > (seen.s.updatedAt ?? 0))) best.set(s.key, { s, r });
  }
  return [...best.values()].map((b) => b.s);
}

// Strip the value from a stored entry for safe listing. NEVER let `value`
// escape to the agent — only metadata (key, scope, hint, hasValue, timestamps).
export function toMeta(entry) {
  return {
    id: entry.id,
    key: entry.key,
    scope: entry.scope,
    sessionID: entry.sessionID ?? null,
    project: entry.project ?? null,
    hint: entry.hint ?? "",
    hasValue: typeof entry.value === "string" && entry.value.length > 0,
    createdAt: entry.createdAt ?? null,
    updatedAt: entry.updatedAt ?? null,
  };
}

// The secrets VISIBLE to a given caller: session-scoped (this sessionID) +
// project-scoped (this project) + shared, with shadowing by key in that
// precedence (session > project > shared). Returns metadata only (no values).
// sessionID/project may each be falsy (the corresponding tier is just empty).
// With neither set → only shared (a bare "shared" view).
//
// The returned array order is the TIERING order (session, then project, then
// shared) — that is an implementation artifact of the shadowing filter chain,
// not a display contract. Display order is imposed by `listSecrets` (BET-1531:
// alphabetical by key) before the list reaches any consumer.
export function visibleSecrets(secrets, sessionID, project) {
  const list = Array.isArray(secrets) ? secrets : [];
  const sessionScoped = sessionID
    ? list.filter((s) => s.scope === "session" && s.sessionID === sessionID)
    : [];
  const sessionKeys = new Set(sessionScoped.map((s) => s.key));
  const ofProject = projectEntries(list, project);
  const projectScoped = ofProject.filter((s) => !sessionKeys.has(s.key));
  const shadowed = new Set([...sessionKeys, ...projectScoped.map((s) => s.key)]);
  const shared = list.filter((s) => s.scope === "shared" && !shadowed.has(s.key));
  // `overrides` names the highest-precedence tier a visible entry shadows, so a
  // UI can flag that the value an agent gets is not the same-named one below.
  const sharedKeys = new Set(list.filter((s) => s.scope === "shared").map((s) => s.key));
  const projectKeys = new Set(ofProject.map((s) => s.key));
  const withOverrides = (entry) => {
    let overrides = null;
    if (entry.scope === "session") {
      overrides = projectKeys.has(entry.key) ? "project" : sharedKeys.has(entry.key) ? "shared" : null;
    } else if (entry.scope === "project") {
      overrides = sharedKeys.has(entry.key) ? "shared" : null;
    }
    return { ...toMeta(entry), overrides };
  };
  return [...sessionScoped, ...projectScoped, ...shared].map(withOverrides);
}

// Display order for every secrets listing: alphabetical by key, case-
// insensitive (keys are conventionally SHOUTY_SNAKE but not enforced to be).
// Ties are broken deterministically so the order never depends on store
// insertion order: exact key (so `Foo` and `foo` are stable), then scope in
// resolution precedence (session > project > shared — only reachable in the
// includeAll view, since the visible view shadows duplicate keys), then owner,
// then id. Pure; sorts a COPY.
const SCOPE_RANK = { session: 0, project: 1, shared: 2 };

export function sortSecretMetas(metas) {
  const owner = (m) => m.sessionID ?? m.project ?? "";
  return [...(Array.isArray(metas) ? metas : [])].sort(
    (a, b) =>
      a.key.localeCompare(b.key, "en", { sensitivity: "base", numeric: true }) ||
      a.key.localeCompare(b.key, "en") ||
      (SCOPE_RANK[a.scope] ?? 3) - (SCOPE_RANK[b.scope] ?? 3) ||
      owner(a).localeCompare(owner(b), "en") ||
      String(a.id ?? "").localeCompare(String(b.id ?? ""), "en"),
  );
}

// Resolve which stored entry a `secret_provide(key)` call should materialize
// for a caller. Precedence: session-scoped (this sessionID) > project-scoped
// (this project) > shared. Returns the full entry (with value) or null.
export function resolveSecret(secrets, key, sessionID, project) {
  const list = Array.isArray(secrets) ? secrets : [];
  if (sessionID) {
    const own = list.find(
      (s) => s.scope === "session" && s.sessionID === sessionID && s.key === key,
    );
    if (own) return own;
  }
  const proj = projectEntries(list, project).find((s) => s.key === key);
  if (proj) return proj;
  return list.find((s) => s.scope === "shared" && s.key === key) ?? null;
}

// Identity of an entry within the store: a secret is unique per
// (scope, owner, key) where owner is sessionID for session scope, project for
// project scope (a registry slug and a workspace name spelled alike are two owners),
// and null for shared.
function sameSlot(a, scope, owner, key, registered = false) {
  if (scope === "project" && !!a.registered !== !!registered) return false;
  const aOwner = scope === "session" ? (a.sessionID ?? null) : scope === "project" ? (a.project ?? null) : null;
  return a.scope === scope && aOwner === (scope === "shared" ? null : owner) && a.key === key;
}

/** Under a task's own session folder: the files of the project secrets it was given (a key can't start with a dot, so no clash). */
export const TASK_PROJECT_DIR = ".project";

/** Every task's copy of the secret `key`: removed with the file of an entry that is deleted or changed. */
export async function removeTaskCopies(key, dir = SECRETS_DIR) {
  let sessions;
  try {
    sessions = await readdir(join(dir, "sessions"));
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  for (const sid of sessions) await rm(join(dir, "sessions", sid, TASK_PROJECT_DIR, key), { force: true });
}

async function removeFiles(entry, dir) {
  await rm(materializedPath(entry, dir), { force: true });
  if (entry.scope === "project") await removeTaskCopies(entry.key, dir);
}

// Path the value file is materialized to for a resolved entry. Shared →
// ~/.manta-secrets/<key>; session → ~/.manta-secrets/sessions/<sessionID>/<key>;
// project → ~/.manta-secrets/projects/<project>/<key>.
export function materializedPath(entry, dir = SECRETS_DIR) {
  if (entry.scope === "session" && entry.sessionID) {
    return join(dir, "sessions", entry.sessionID, entry.key);
  }
  if (entry.scope === "project" && entry.project) {
    return join(dir, "projects", entry.project, entry.key);
  }
  return join(dir, entry.key);
}

// ---------------------------------------------------------------------------
// Store (atomic write + 0600, same shape as schedule.mjs / servePage.mjs)
// ---------------------------------------------------------------------------

export function loadSecrets(path = STORE_PATH) {
  const parsed = readJsonSync(path, {});
  return Array.isArray(parsed?.secrets) ? parsed.secrets : [];
}

/**
 * The stored secrets, read STRICTLY: a missing store is empty, but a read, parse or schema error THROWS. For checks that
 * must refuse rather than guess (a source definition is scanned for stored values; an unreadable store is not "no secrets").
 */
export function loadSecretsStrict(path = STORE_PATH) {
  let text;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.secrets)) throw new Error("the secrets store has an unexpected shape");
  for (const s of parsed.secrets) {
    if (!s || typeof s !== "object" || typeof s.key !== "string" || (s.value !== undefined && typeof s.value !== "string")) {
      throw new Error("the secrets store has an unexpected entry");
    }
  }
  return parsed.secrets;
}

export async function saveSecrets(secrets, path = STORE_PATH) {
  await writeJsonAtomic(path, JSON.stringify({ secrets }, null, 2), { mode: 0o600 });
}

function genId() {
  return randomBytes(4).toString("hex");
}

// ---------------------------------------------------------------------------
// CRUD — I/O injectable via {load, save, publish} for tests
// ---------------------------------------------------------------------------

// Every change reads the whole list and writes it back, so changes take turns: two at once would lose one.
const writes = createMutex();
const oneAtATime = (fn) => (...args) => writes.runExclusive(() => fn(...args));

// Upsert a secret. Identity = (scope, sessionID, key). Re-setting an existing
// key replaces its value/hint and bumps updatedAt. Returns { ok, meta } or
// { ok:false, error }. The returned meta NEVER includes the value.
export const setSecret = oneAtATime(setSecretNow);
async function setSecretNow(
  { key, value, scope = "shared", sessionID = null, project = null, registered = false, workspace = null, retires = null, hint = "", now = () => Date.now() },
  { load = loadSecrets, save = saveSecrets, publish, dir = SECRETS_DIR } = {},
) {
  if (!isValidKey(key)) {
    return {
      ok: false,
      error: `Invalid key "${key}". Use 1-64 chars: a letter or underscore, then letters/digits/underscores (env-var style).`,
    };
  }
  if (!isValidScope(scope)) {
    return { ok: false, error: `Invalid scope "${scope}". Use "shared", "session", or "project".` };
  }
  if (scope === "session" && !sessionID) {
    return { ok: false, error: "session-scoped secret requires a sessionID" };
  }
  if (scope === "project" && !isValidProject(project)) {
    return { ok: false, error: "project-scoped secret requires a valid project name" };
  }
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, error: "value is required" };
  }

  const sid = scope === "session" ? sessionID : null;
  const proj = scope === "project" ? project : null;
  const owner = scope === "session" ? sid : scope === "project" ? proj : null;
  const bySlug = scope === "project" && registered;
  let secrets = load();
  // `retires` (secretAccess.mjs): the older workspace-named entries this project save replaces, gone in the same write
  const retired = bySlug && retires ? secrets.filter((s) => s.scope === "project" && !s.registered && s.key === key && retires(s)) : [];
  if (retired.length > 0) secrets = secrets.filter((s) => !retired.includes(s));
  const idx = secrets.findIndex((s) => sameSlot(s, scope, owner, key, bySlug));
  const t = now();
  let entry;
  if (idx >= 0) {
    entry = {
      ...secrets[idx],
      value,
      hint: typeof hint === "string" ? hint : "",
      updatedAt: t,
    };
    secrets[idx] = entry;
  } else {
    entry = {
      id: genId(),
      key,
      value,
      scope,
      sessionID: sid,
      project: proj,
      ...(bySlug ? { registered: true } : {}),
      hint: typeof hint === "string" ? hint : "",
      createdAt: t,
      updatedAt: t,
    };
    secrets.push(entry);
  }
  // the workspaces it was saved in: what a task in a workspace of no project goes by (secretAccess.mjs)
  if (bySlug && workspace && !entry.workspaces?.includes(workspace)) {
    entry.workspaces = [...(entry.workspaces ?? []), workspace];
  }
  await save(secrets);
  for (const old of retired) {
    try {
      await removeFiles(old, dir);
    } catch {
      console.warn(`[secrets] couldn't remove the old file of ${key}`);
    }
  }
  publish?.({ kind: "secrets.updated", payload: { sessionID: sid, project: proj } });
  return { ok: true, meta: toMeta(entry) };
}

// Edit an existing secret by store id: rename (key), replace the value, and/or
// change the hint. Scope and owner are immutable here. Absent/null `value`
// keeps the stored one — the value is only ever REPLACED, never read back. The
// previously materialized file is removed when the key or value changes so a
// stale name/value can't be re-read off disk. Returns { ok, meta } or
// { ok:false, error }; the meta never includes the value.
export const updateSecret = oneAtATime(updateSecretNow);
async function updateSecretNow(
  id,
  patch,
  { load = loadSecrets, save = saveSecrets, publish, now = () => Date.now(), dir = SECRETS_DIR } = {},
) {
  const p = patch ?? {};
  const secrets = load();
  const idx = secrets.findIndex((s) => s.id === id);
  if (idx === -1) return { ok: false, error: "Secret not found." };
  const current = secrets[idx];

  let nextKey = current.key;
  if (p.key !== undefined && p.key !== null && p.key !== current.key) {
    if (!isValidKey(p.key)) {
      return {
        ok: false,
        error: `Invalid key "${p.key}". Use 1-64 chars: a letter or underscore, then letters/digits/underscores (env-var style).`,
      };
    }
    const owner = current.scope === "session" ? (current.sessionID ?? null) : current.scope === "project" ? (current.project ?? null) : null;
    if (secrets.some((s) => s.id !== current.id && sameSlot(s, current.scope, owner, p.key, current.registered))) {
      return { ok: false, error: `A ${current.scope} secret named "${p.key}" already exists here.` };
    }
    nextKey = p.key;
  }

  let nextValue = current.value;
  if (p.value !== undefined && p.value !== null) {
    if (typeof p.value !== "string" || p.value.length === 0) {
      return { ok: false, error: "value cannot be empty" };
    }
    nextValue = p.value;
  }

  const currentHint = typeof current.hint === "string" ? current.hint : "";
  const nextHint = typeof p.hint === "string" ? p.hint.trim() : currentHint;

  const nameOrValueChanged = nextKey !== current.key || nextValue !== current.value;
  const changed = nameOrValueChanged || nextHint !== currentHint;
  const entry = changed
    ? { ...current, key: nextKey, value: nextValue, hint: nextHint, updatedAt: now() }
    : current;

  if (changed) {
    secrets[idx] = entry;
    await save(secrets);
    if (nameOrValueChanged) {
      try {
        await removeFiles(current, dir);
      } catch {
        /* best-effort */
      }
    }
  }
  if (changed) {
    publish?.({ kind: "secrets.updated", payload: { sessionID: entry.sessionID ?? null, project: entry.project ?? null } });
  }
  return { ok: true, meta: toMeta(entry) };
}

// Whether each opencode session a secret is scoped to still exists, so the
// Settings page can tell a closed chat from a session that simply has no tmux
// window (a background job). `readSession` is the
// three-state opencode read — only a definitive "missing" proves absence; a
// thrown or unrecognised lookup is "unknown". Ids are deduped, non-strings and
// blanks dropped, and the batch capped. Returns { [id]: { state, title } }.
export const SESSION_INFO_MAX = 200;

export async function sessionInfoFor(ids, readSession, { max = SESSION_INFO_MAX } = {}) {
  const unique = [
    ...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && id.trim() !== "")),
  ].slice(0, max);
  const settled = await Promise.allSettled(unique.map((id) => Promise.resolve().then(() => readSession(id))));
  const out = {};
  unique.forEach((id, i) => {
    const r = settled[i];
    const v = r.status === "fulfilled" ? r.value : null;
    if (v?.state === "found") {
      const title = v.session?.title;
      out[id] = { state: "found", title: typeof title === "string" && title.trim() !== "" ? title : null };
    } else if (v?.state === "missing") {
      out[id] = { state: "missing", title: null };
    } else {
      out[id] = { state: "unknown", title: null };
    }
  });
  return out;
}

// Delete by store id (the UI passes the id from a listed meta). Also removes
// any materialized value file. Returns { ok, deleted }.
export const deleteSecret = oneAtATime(deleteSecretNow);
async function deleteSecretNow(id, { load = loadSecrets, save = saveSecrets, publish, dir = SECRETS_DIR } = {}) {
  const secrets = load();
  const idx = secrets.findIndex((s) => s.id === id);
  if (idx === -1) return { ok: true, deleted: false };
  const [removed] = secrets.splice(idx, 1);
  await save(secrets);
  // Best-effort: remove the materialized file so a deleted secret can't be
  // re-read off disk by a later `cat`.
  try {
    await removeFiles(removed, dir);
  } catch {
    /* best-effort */
  }
  publish?.({ kind: "secrets.updated", payload: { sessionID: removed?.sessionID ?? null } });
  return { ok: true, deleted: true };
}

// ---------------------------------------------------------------------------
// Share — move a project or conversation secret into the shared namespace
// ---------------------------------------------------------------------------

const sharedClash = (key) => `A shared secret named ${key} already exists, so nothing was changed`;

/**
 * Which project or conversation secret `key` means: `{ entry }` or `{ error }` (a sentence, never a value). `project` picks among
 * projects, by the name the user sees (`nameOf`) or the stored one; several conversations holding the name are told apart only by
 * being this one (`sessionID`). `rank` (a chat of a project) leaves out the project secrets that chat doesn't get.
 */
export function findShareable(secrets, { key, project = null, sessionID = null, nameOf = (s) => s.project, rank = null }) {
  if (!isValidKey(key)) return { error: "That isn't a valid secret name" };
  const list = Array.isArray(secrets) ? secrets : [];
  let found = list.filter((s) => s.key === key && s.scope !== "shared");
  if (rank) found = found.filter((s) => s.scope !== "project" || rank(s) !== null);
  if (project) {
    const named = found.filter((s) => s.scope === "project");
    const exact = named.filter((s) => s.project === project);
    found = exact.length > 0 ? exact : named.filter((s) => String(nameOf(s)).toLowerCase() === String(project).toLowerCase());
  }
  if (found.length === 0) return { error: `No project or conversation secret named ${key}${project ? ` in ${project}` : ""}` };
  if (list.some((s) => s.key === key && s.scope === "shared")) return { error: sharedClash(key) };
  // one project's secret saved twice (before and after it was filed under the project): the one its chats get
  if (found.length > 1 && found.every((s) => s.scope === "project") && new Set(found.map(nameOf)).size === 1) {
    found = projectEntries(found, rank ?? ((s) => (s.registered ? 0 : 1)));
  }
  if (found.length === 1) return { entry: found[0] };
  const projects = [...new Set(found.filter((s) => s.scope === "project").map(nameOf))];
  if (projects.length > 0) return { error: `Several secrets are named ${key}; say which project's: ${projects.join(", ")}` };
  const own = found.find((s) => s.sessionID === sessionID);
  return own ? { entry: own } : { error: `Several conversations hold a secret named ${key}; ask in the conversation whose secret it is` };
}

// The move, in ONE write: the same entry (value, hint) becomes shared, so the narrow copy is gone with it. The store is read
// strictly (an unreadable one is never saved over) and its error is never passed on: a parse error quotes the file.
export const shareSecret = oneAtATime(shareSecretNow);
async function shareSecretNow(
  id,
  { key, updatedAt },
  { load = loadSecretsStrict, save = saveSecrets, publish, now = () => Date.now(), dir = SECRETS_DIR, log = console } = {},
) {
  let current;
  try {
    const secrets = load();
    const idx = secrets.findIndex((s) => s.id === id && s.key === key && s.scope !== "shared");
    if (idx === -1) return { ok: false, error: `The secret ${key} is no longer there, so nothing was changed` };
    if (secrets.some((s) => s.key === key && s.scope === "shared")) return { ok: false, error: sharedClash(key) };
    current = secrets[idx];
    // `updatedAt`: when it was last changed as the user saw it (null: never recorded); left out, it isn't compared
    if (updatedAt !== undefined && (current.updatedAt ?? null) !== updatedAt) return { ok: false, error: `The secret ${key} changed since you were asked, so nothing was changed` };
    const { registered: _registered, workspaces: _workspaces, ...kept } = current;
    secrets[idx] = { ...kept, scope: "shared", sessionID: null, project: null, updatedAt: now() };
    await save(secrets);
  } catch {
    log.warn?.(`[secrets] couldn't share ${key}: the secrets store couldn't be read or written`);
    return { ok: false, error: "Couldn't read or write the secrets store, so nothing was changed" };
  }
  try {
    await removeFiles(current, dir);
  } catch {
    log.warn?.(`[secrets] couldn't remove the old file of ${key}`);
  }
  publish?.({ kind: "secrets.updated", payload: { sessionID: current.sessionID ?? null, project: current.project ?? null } });
  return { ok: true };
}

// List metadata visible to a caller (values stripped). includeAll → every
// secret's metadata (a full-management view); otherwise shared + this session's
// + this project's secrets (what an agent in that session/project can use).
// BET-1531: the list is returned sorted alphabetically by key (see
// sortSecretMetas) — this is the single chokepoint feeding every consumer
// (GET /api/secrets for the agent tool, secrets:list RPC for the desktop
// SecretsCard + the iOS secrets sheet), so every listing shows A→Z and no
// client needs its own sort.
export function listSecrets({ sessionID, project, includeAll = false, nameOf = (s) => s.project } = {}, { load = loadSecrets } = {}) {
  const secrets = load();
  const metas = includeAll ? secrets.map((s) => ({ ...toMeta(s), overrides: null })) : visibleSecrets(secrets, sessionID, project);
  const byId = new Map(secrets.map((s) => [s.id, s]));
  return sortSecretMetas(metas.map((m) => (m.scope === "project" ? { ...m, project: nameOf(byId.get(m.id)) } : m)));
}

// ---------------------------------------------------------------------------
// Materialize — write the resolved value to a 0600 file, return ONLY the path
// ---------------------------------------------------------------------------

// Write a resolved entry's value to its 0600 materialized file and return the
// path. The one place a secret value ever touches the filesystem on a provide.
async function materializeEntry(entry, dir, path) {
  await mkdir(dirname(path), { recursive: true });
  // Tighten the containing dir(s) to 0700 (best-effort).
  await chmod(dir, 0o700).catch(() => {});
  await writeFile(path, entry.value, { mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
  return path;
}

// Resolve `key` for `sessionID`, write its value to a 0600 file under
// ~/.manta-secrets/, and return { ok, path, key, hint }. The VALUE IS NEVER
// RETURNED — only the path, so nothing secret reaches the transcript. The
// caller (secret_provide tool) instructs the agent to use $(cat <path>).
export async function provideSecret(
  { key, sessionID, project, dir = SECRETS_DIR, pathOf = materializedPath },
  { load = loadSecrets } = {},
) {
  if (!isValidKey(key)) {
    return { ok: false, error: `Invalid key "${key}".` };
  }
  const secrets = load();
  const entry = resolveSecret(secrets, key, sessionID, project);
  if (!entry) {
    return { ok: false, error: `No secret named "${key}" is available to this session.` };
  }
  const path = await materializeEntry(entry, dir, pathOf(entry, dir));
  return { ok: true, path, key: entry.key, hint: entry.hint ?? "" };
}

