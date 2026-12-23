import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import {
  isValidKey,
  isValidScope,
  isValidProject,
  toMeta,
  visibleSecrets,
  resolveSecret,
  materializedPath,
  setSecret,
  deleteSecret,
  updateSecret,
  sessionInfoFor,
  SESSION_INFO_MAX,
  listSecrets,
  sortSecretMetas,
  provideSecret,
  saveSecrets,
  loadSecretsStrict,
  findShareable,
  shareSecret,
} from "./secrets.mjs";

// ----------------------------------------------------------------------------
// isValidKey / isValidScope
// ----------------------------------------------------------------------------

test("isValidKey accepts env-var-style identifiers", () => {
  for (const ok of ["GITHUB_PAT", "x", "_priv", "a1", "API_KEY_2", "k".repeat(64)]) {
    assert.equal(isValidKey(ok), true, `${ok} should be valid`);
  }
});

test("isValidKey rejects unsafe / path-like keys", () => {
  for (const bad of [
    "",
    "1leading",
    "has-dash",
    "has.dot",
    "has/slash",
    "../escape",
    "has space",
    "k".repeat(65),
    null,
    42,
  ]) {
    assert.equal(isValidKey(bad), false, `${JSON.stringify(bad)} should be invalid`);
  }
});

test("isValidScope allows shared|session|project", () => {
  assert.equal(isValidScope("shared"), true);
  assert.equal(isValidScope("session"), true);
  assert.equal(isValidScope("project"), true);
  assert.equal(isValidScope("global"), false);
  assert.equal(isValidScope(""), false);
});

test("isValidProject accepts workspace names, rejects path-unsafe", () => {
  for (const ok of ["Ronda", "MANTA", "ethernal", "my-proj_1.2"]) {
    assert.equal(isValidProject(ok), true, `${ok} valid`);
  }
  for (const bad of ["", "a/b", "../x", "name space", "x".repeat(65), null]) {
    assert.equal(isValidProject(bad), false, `${JSON.stringify(bad)} invalid`);
  }
});

// ----------------------------------------------------------------------------
// toMeta — never leaks value
// ----------------------------------------------------------------------------

test("toMeta strips the value and reports hasValue", () => {
  const meta = toMeta({
    id: "abc",
    key: "K",
    value: "supersecret",
    scope: "shared",
    sessionID: null,
    hint: "use it",
    createdAt: 1,
    updatedAt: 2,
  });
  assert.equal("value" in meta, false);
  assert.equal(meta.hasValue, true);
  assert.equal(meta.key, "K");
  assert.equal(meta.hint, "use it");
});

test("toMeta hasValue=false for empty value", () => {
  assert.equal(toMeta({ key: "K", value: "" }).hasValue, false);
  assert.equal(toMeta({ key: "K" }).hasValue, false);
});

// ----------------------------------------------------------------------------
// visibleSecrets — shared + session, with shadowing
// ----------------------------------------------------------------------------

const SAMPLE = [
  { id: "1", key: "SHARED_A", value: "a", scope: "shared", sessionID: null },
  { id: "2", key: "SHARED_B", value: "b", scope: "shared", sessionID: null },
  { id: "3", key: "OWN", value: "x", scope: "session", sessionID: "ses_1" },
  { id: "4", key: "OTHER", value: "y", scope: "session", sessionID: "ses_2" },
  { id: "5", key: "SHARED_B", value: "override", scope: "session", sessionID: "ses_1" },
];

test("visibleSecrets returns shared + own session secrets", () => {
  const keys = visibleSecrets(SAMPLE, "ses_1").map((m) => m.key).sort();
  // SHARED_A, SHARED_B (own override shadows shared), OWN
  assert.deepEqual(keys, ["OWN", "SHARED_A", "SHARED_B"]);
  // OTHER (ses_2) must NOT be visible to ses_1
  assert.equal(keys.includes("OTHER"), false);
});

test("visibleSecrets session-scoped shadows shared of same name", () => {
  const metas = visibleSecrets(SAMPLE, "ses_1");
  const b = metas.filter((m) => m.key === "SHARED_B");
  assert.equal(b.length, 1, "only one SHARED_B visible");
  assert.equal(b[0].scope, "session", "the session-scoped one wins");
});

test("visibleSecrets with no sessionID returns only shared", () => {
  const keys = visibleSecrets(SAMPLE, undefined).map((m) => m.key).sort();
  assert.deepEqual(keys, ["SHARED_A", "SHARED_B"]);
});

test("visibleSecrets never leaks values", () => {
  for (const m of visibleSecrets(SAMPLE, "ses_1")) {
    assert.equal("value" in m, false);
  }
});

// ----------------------------------------------------------------------------
// resolveSecret — session wins over shared
// ----------------------------------------------------------------------------

test("resolveSecret prefers session-scoped over shared", () => {
  const r = resolveSecret(SAMPLE, "SHARED_B", "ses_1");
  assert.equal(r.value, "override");
});

test("resolveSecret falls back to shared", () => {
  assert.equal(resolveSecret(SAMPLE, "SHARED_A", "ses_1").value, "a");
});

test("resolveSecret does not return another session's secret", () => {
  assert.equal(resolveSecret(SAMPLE, "OTHER", "ses_1"), null);
});

test("resolveSecret returns null for unknown key", () => {
  assert.equal(resolveSecret(SAMPLE, "NOPE", "ses_1"), null);
});

// ----------------------------------------------------------------------------
// materializedPath
// ----------------------------------------------------------------------------

test("materializedPath: shared at root, session + project namespaced", () => {
  assert.equal(
    materializedPath({ key: "K", scope: "shared", sessionID: null }, "/d"),
    "/d/K",
  );
  assert.equal(
    materializedPath({ key: "K", scope: "session", sessionID: "ses_1" }, "/d"),
    "/d/sessions/ses_1/K",
  );
  assert.equal(
    materializedPath({ key: "K", scope: "project", project: "Ronda" }, "/d"),
    "/d/projects/Ronda/K",
  );
});

// ----------------------------------------------------------------------------
// project scope: visibility + precedence (session > project > shared)
// ----------------------------------------------------------------------------

const SAMPLE_P = [
  { id: "1", key: "SHARED_A", value: "a", scope: "shared", sessionID: null, project: null },
  { id: "2", key: "DUP", value: "shared", scope: "shared", sessionID: null, project: null },
  { id: "3", key: "RONDA_ONLY", value: "r", scope: "project", project: "Ronda" },
  { id: "4", key: "DUP", value: "ronda", scope: "project", project: "Ronda" },
  { id: "5", key: "BANN_ONLY", value: "b", scope: "project", project: "Bannerman" },
  { id: "6", key: "DUP", value: "sess", scope: "session", sessionID: "ses_1" },
];

test("visibleSecrets includes this project's secrets, not other projects'", () => {
  const keys = visibleSecrets(SAMPLE_P, undefined, "Ronda").map((m) => m.key).sort();
  assert.deepEqual(keys, ["DUP", "RONDA_ONLY", "SHARED_A"]);
  assert.equal(keys.includes("BANN_ONLY"), false);
});

test("visibleSecrets precedence: session > project > shared on same key", () => {
  // ses_1 + Ronda: DUP exists at all three tiers → session wins.
  const dup = visibleSecrets(SAMPLE_P, "ses_1", "Ronda").filter((m) => m.key === "DUP");
  assert.equal(dup.length, 1);
  assert.equal(dup[0].scope, "session");
  // Ronda only (no session): project wins over shared.
  const dup2 = visibleSecrets(SAMPLE_P, undefined, "Ronda").filter((m) => m.key === "DUP");
  assert.equal(dup2[0].scope, "project");
});

test("resolveSecret precedence session > project > shared", () => {
  assert.equal(resolveSecret(SAMPLE_P, "DUP", "ses_1", "Ronda").value, "sess");
  assert.equal(resolveSecret(SAMPLE_P, "DUP", undefined, "Ronda").value, "ronda");
  assert.equal(resolveSecret(SAMPLE_P, "DUP", undefined, "Bannerman").value, "shared");
  assert.equal(resolveSecret(SAMPLE_P, "RONDA_ONLY", undefined, "Bannerman"), null);
});

test("setSecret project scope round-trips with its own slot", async () => {
  const store = [];
  const load = () => store.slice();
  const save = async (s) => {
    store.length = 0;
    store.push(...s);
  };
  const r = await setSecret(
    { key: "API", value: "v", scope: "project", project: "Ronda", hint: "ronda api" },
    { load, save },
  );
  assert.equal(r.ok, true);
  assert.equal(r.meta.scope, "project");
  assert.equal(r.meta.project, "Ronda");
  // A shared API and a Bannerman API coexist as separate slots.
  await setSecret({ key: "API", value: "s", scope: "shared" }, { load, save });
  await setSecret({ key: "API", value: "b", scope: "project", project: "Bannerman" }, { load, save });
  assert.equal(store.length, 3);
});

test("setSecret rejects project scope without a valid project", async () => {
  const load = () => [];
  const save = async () => {};
  assert.equal((await setSecret({ key: "K", value: "v", scope: "project" }, { load, save })).ok, false);
  assert.equal(
    (await setSecret({ key: "K", value: "v", scope: "project", project: "a/b" }, { load, save })).ok,
    false,
  );
});

test("provideSecret resolves a project-scoped secret", async () => {
  const { dir } = await tmpStore();
  const store = [{ id: "1", key: "API", value: "rv", scope: "project", project: "Ronda" }];
  const load = () => store;
  const r = await provideSecret({ key: "API", project: "Ronda", dir }, { load });
  assert.equal(r.ok, true);
  assert.equal(r.path, join(dir, "projects", "Ronda", "API"));
  assert.equal("value" in r, false);
  await rm(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// BET-1531 — listing order: alphabetical by key (sortSecretMetas / listSecrets)
// ----------------------------------------------------------------------------

// Pure/injected-load only — the suite runs on a live box, so no real store
// writes and never ~/.manta/secrets.json.
const SORT_STORE = [
  { id: "1", key: "ZEBRA", value: "z", scope: "shared", sessionID: null, project: null },
  { id: "2", key: "alpha", value: "a", scope: "shared", sessionID: null, project: null },
  { id: "3", key: "MIDDLE", value: "m", scope: "shared", sessionID: null, project: null },
];

test("listSecrets returns keys alphabetically regardless of insertion order", () => {
  const keys = listSecrets({ includeAll: true }, { load: () => SORT_STORE }).map((m) => m.key);
  assert.deepEqual(keys, ["alpha", "MIDDLE", "ZEBRA"]);
});

test("listSecrets ordering is case-insensitive", () => {
  const store = [
    { id: "1", key: "ALPHA", value: "a", scope: "shared", sessionID: null, project: null },
    { id: "2", key: "beta", value: "b", scope: "shared", sessionID: null, project: null },
    { id: "3", key: "Gamma", value: "g", scope: "shared", sessionID: null, project: null },
  ];
  const keys = listSecrets({ includeAll: true }, { load: () => store }).map((m) => m.key);
  assert.deepEqual(keys, ["ALPHA", "beta", "Gamma"]);
});

test("listSecrets ordering is numeric-aware (KEY_2 before KEY_10)", () => {
  const store = [
    { id: "1", key: "KEY_10", value: "a", scope: "shared", sessionID: null, project: null },
    { id: "2", key: "KEY_2", value: "b", scope: "shared", sessionID: null, project: null },
  ];
  const keys = listSecrets({ includeAll: true }, { load: () => store }).map((m) => m.key);
  assert.deepEqual(keys, ["KEY_2", "KEY_10"]);
});

test("listSecrets interleaves scopes: shared AAA sorts before session-scoped ZZZ", () => {
  const store = [
    { id: "1", key: "ZZZ", value: "z", scope: "session", sessionID: "ses_1", project: null },
    { id: "2", key: "AAA", value: "a", scope: "shared", sessionID: null, project: null },
  ];
  const keys = listSecrets({ sessionID: "ses_1" }, { load: () => store }).map((m) => m.key);
  assert.deepEqual(keys, ["AAA", "ZZZ"]);
});

test("shadowing holds after sorting: one TOKEN visible and it is the session's", () => {
  const store = [
    { id: "1", key: "TOKEN", value: "shared", scope: "shared", sessionID: null, project: null },
    { id: "2", key: "TOKEN", value: "scoped", scope: "session", sessionID: "ses_1", project: null },
  ];
  const metas = listSecrets({ sessionID: "ses_1" }, { load: () => store });
  const toks = metas.filter((m) => m.key === "TOKEN");
  assert.equal(toks.length, 1, "exactly one TOKEN visible");
  assert.equal(toks[0].scope, "session", "the session-scoped one wins");
});

test("includeAll surfaces the same key at two scopes, session before shared, rest alphabetical", () => {
  const store = [
    { id: "1", key: "TOKEN", value: "shared", scope: "shared", sessionID: null, project: null },
    { id: "2", key: "BETA", value: "b", scope: "shared", sessionID: null, project: null },
    { id: "3", key: "TOKEN", value: "scoped", scope: "session", sessionID: "ses_1", project: null },
    { id: "4", key: "ALPHA", value: "a", scope: "shared", sessionID: null, project: null },
  ];
  const keys = listSecrets({ sessionID: "ses_1", includeAll: true }, { load: () => store }).map((m) => m.key);
  assert.deepEqual(keys, ["ALPHA", "BETA", "TOKEN", "TOKEN"]);
  const tokenScopes = listSecrets({ sessionID: "ses_1", includeAll: true }, { load: () => store })
    .filter((m) => m.key === "TOKEN")
    .map((m) => m.scope);
  assert.deepEqual(tokenScopes, ["session", "shared"]);
});

test("sortSecretMetas does not mutate its input array", () => {
  const input = [
    { id: "1", key: "Z", scope: "shared", sessionID: null, project: null },
    { id: "2", key: "A", scope: "shared", sessionID: null, project: null },
  ];
  const snapshot = JSON.parse(JSON.stringify(input));
  const out = sortSecretMetas(input);
  assert.deepEqual(input, snapshot, "input array unchanged");
  assert.notEqual(out, input, "returns a new array");
  assert.deepEqual(out.map((m) => m.key), ["A", "Z"]);
});

// ----------------------------------------------------------------------------
// CRUD round-trip against a temp store (real fs)
// ----------------------------------------------------------------------------

async function tmpStore() {
  const dir = await mkdtemp(join(tmpdir(), "manta-secrets-test-"));
  return { dir, path: join(dir, "secrets.json") };
}

test("setSecret upsert + listSecrets meta, value never in meta", async () => {
  const { dir, path } = await tmpStore();
  const load = () => listFromFile(path);
  const save = async (s) => saveToFile(path, s);

  const published = [];
  const r1 = await setSecret(
    { key: "GITHUB_PAT", value: "ghp_aaa", scope: "shared", hint: "git push" },
    { load, save, publish: (e) => published.push(e) },
  );
  assert.equal(r1.ok, true);
  assert.equal("value" in r1.meta, false);
  assert.equal(published[0].kind, "secrets.updated");

  // Upsert same slot replaces value, keeps id.
  const r2 = await setSecret({ key: "GITHUB_PAT", value: "ghp_bbb", scope: "shared" }, { load, save });
  assert.equal(r2.meta.id, r1.meta.id);

  const metas = listSecrets({ includeAll: true }, { load });
  assert.equal(metas.length, 1);
  assert.equal(metas[0].key, "GITHUB_PAT");
  assert.equal("value" in metas[0], false);

  // Underlying file holds exactly one entry with the latest value.
  const raw = JSON.parse(await readFile(path, "utf-8"));
  assert.equal(raw.secrets.length, 1);
  assert.equal(raw.secrets[0].value, "ghp_bbb");

  await rm(dir, { recursive: true, force: true });
});

test("setSecret rejects bad input", async () => {
  const load = () => [];
  const save = async () => {};
  assert.equal((await setSecret({ key: "bad-key", value: "x" }, { load, save })).ok, false);
  assert.equal((await setSecret({ key: "K", value: "" }, { load, save })).ok, false);
  assert.equal(
    (await setSecret({ key: "K", value: "x", scope: "session" }, { load, save })).ok,
    false,
    "session scope needs sessionID",
  );
});

test("setSecret session + shared with same key coexist as separate slots", async () => {
  const store = [];
  const load = () => store.slice();
  const save = async (s) => {
    store.length = 0;
    store.push(...s);
  };
  await setSecret({ key: "TOK", value: "shared", scope: "shared" }, { load, save });
  await setSecret({ key: "TOK", value: "scoped", scope: "session", sessionID: "ses_1" }, { load, save });
  assert.equal(store.length, 2);
});

test("deleteSecret removes by id", async () => {
  const store = [
    { id: "keep", key: "A", value: "1", scope: "shared", sessionID: null },
    { id: "drop", key: "B", value: "2", scope: "shared", sessionID: null },
  ];
  const load = () => store.slice();
  const save = async (s) => {
    store.length = 0;
    store.push(...s);
  };
  const r = await deleteSecret("drop", { load, save });
  assert.equal(r.deleted, true);
  assert.equal(store.length, 1);
  assert.equal(store[0].id, "keep");

  const r2 = await deleteSecret("nope", { load, save });
  assert.equal(r2.deleted, false);
});

// ----------------------------------------------------------------------------
// provideSecret — writes a 0600 file, returns path only (never the value)
// ----------------------------------------------------------------------------

test("provideSecret materializes a 0600 file and returns only the path", async () => {
  const { dir } = await tmpStore();
  const store = [
    { id: "1", key: "GITHUB_PAT", value: "ghp_secret", scope: "shared", sessionID: null, hint: "git" },
  ];
  const load = () => store;

  const r = await provideSecret({ key: "GITHUB_PAT", sessionID: "ses_1", dir }, { load });
  assert.equal(r.ok, true);
  assert.equal("value" in r, false, "provide result must NOT contain the value");
  assert.equal(r.path, join(dir, "GITHUB_PAT"));
  assert.equal(r.hint, "git");

  // File on disk holds the value with 0600 perms.
  assert.equal(await readFile(r.path, "utf-8"), "ghp_secret");
  const mode = (await stat(r.path)).mode & 0o777;
  assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);

  await rm(dir, { recursive: true, force: true });
});

test("provideSecret session-scoped writes under sessions/<id>/", async () => {
  const { dir } = await tmpStore();
  const store = [
    { id: "1", key: "DEPLOY", value: "v", scope: "session", sessionID: "ses_9" },
  ];
  const load = () => store;
  const r = await provideSecret({ key: "DEPLOY", sessionID: "ses_9", dir }, { load });
  assert.equal(r.ok, true);
  assert.equal(r.path, join(dir, "sessions", "ses_9", "DEPLOY"));
  await rm(dir, { recursive: true, force: true });
});

test("provideSecret fails for a key not visible to the session", async () => {
  const { dir } = await tmpStore();
  const store = [
    { id: "1", key: "OTHER", value: "v", scope: "session", sessionID: "ses_2" },
  ];
  const load = () => store;
  const r = await provideSecret({ key: "OTHER", sessionID: "ses_1", dir }, { load });
  assert.equal(r.ok, false);
  await rm(dir, { recursive: true, force: true });
});

// A provide writes the 0600 file and returns its path — and nothing else.
test("provideSecret provides the secret as before", async () => {
  const { dir } = await tmpStore();
  const store = [
    { id: "1", key: "STRIPE_KEY", value: "sk_live_x", scope: "shared", sessionID: null, hint: "pay" },
  ];
  const r = await provideSecret({ key: "STRIPE_KEY", sessionID: "ses_1", project: "manta", dir }, { load: () => store });
  assert.equal(r.ok, true);
  assert.equal(r.key, "STRIPE_KEY");
  assert.equal(r.hint, "pay");
  assert.equal(await readFile(r.path, "utf-8"), "sk_live_x");
  await rm(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// provideSecret scope behavior
// ----------------------------------------------------------------------------

const SCOPE_STORE = [
  { id: "a", key: "GITHUB_TOKEN", value: "durable-shared-value", scope: "shared", sessionID: null, project: null, hint: "user's durable PAT" },
  { id: "b", key: "GITHUB_TOKEN", value: "scratch-session-value", scope: "session", sessionID: "ses_9", project: null, hint: "scratch copy a chat stored" },
  { id: "c", key: "DEPLOY_KEY", value: "project-value", scope: "project", sessionID: null, project: "manta", hint: "" },
];

test("ordinary provideSecret scope behavior is UNCHANGED — a session-less call cannot see scoped entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manta-ordinary-"));
  try {
    const load = () => SCOPE_STORE;
    const scoped = await provideSecret({ key: "GITHUB_TOKEN", dir }, { load });
    assert.equal(scoped.ok, true);
    assert.equal(await readFile(scoped.path, "utf-8"), "durable-shared-value", "session-less provide = shared tier, as always");
    const missing = await provideSecret({ key: "DEPLOY_KEY", dir }, { load });
    assert.equal(missing.ok, false, "a project-scoped key is invisible without project context");
    const withProject = await provideSecret({ key: "DEPLOY_KEY", project: "manta", dir }, { load });
    assert.equal(withProject.ok, true, "with the project context it resolves, exactly as before");
    const withSession = await provideSecret({ key: "GITHUB_TOKEN", sessionID: "ses_9", dir }, { load });
    assert.equal(await readFile(withSession.path, "utf-8"), "scratch-session-value", "per-session shadowing unchanged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------------------------
// updateSecret — rename / replace value / hint, scope + owner immutable
// ----------------------------------------------------------------------------

function memStore(initial) {
  const store = initial.map((e) => ({ ...e }));
  let saves = 0;
  return {
    store,
    saves: () => saves,
    load: () => store.map((e) => ({ ...e })),
    save: async (s) => {
      saves++;
      store.length = 0;
      store.push(...s.map((e) => ({ ...e })));
    },
  };
}

const seed = () => [
  { id: "a", key: "GITHUB_PAT", value: "ghp_1", scope: "shared", sessionID: null, project: null, hint: "git", createdAt: 1, updatedAt: 1 },
  { id: "b", key: "OPENAI_API_KEY", value: "sk_1", scope: "shared", sessionID: null, project: null, hint: "", createdAt: 1, updatedAt: 1 },
  { id: "c", key: "GITHUB_PAT", value: "ghp_s", scope: "session", sessionID: "ses_1", project: null, hint: "", createdAt: 1, updatedAt: 1 },
  { id: "d", key: "STRIPE", value: "st_1", scope: "project", sessionID: null, project: "manta", hint: "", createdAt: 1, updatedAt: 1 },
];

test("updateSecret renames, keeps value/id/createdAt, bumps updatedAt, publishes, no value in meta", async () => {
  const m = memStore(seed());
  const published = [];
  const r = await updateSecret("a", { key: "GH_TOKEN" }, { load: m.load, save: m.save, publish: (e) => published.push(e), now: () => 99 });
  assert.equal(r.ok, true);
  assert.equal(r.meta.key, "GH_TOKEN");
  assert.equal(r.meta.id, "a");
  assert.equal(r.meta.createdAt, 1);
  assert.equal(r.meta.updatedAt, 99);
  assert.equal("value" in r.meta, false);
  assert.equal(m.store.find((e) => e.id === "a").value, "ghp_1");
  assert.deepEqual(published, [{ kind: "secrets.updated", payload: { sessionID: null, project: null } }]);
});

test("updateSecret rename collides within the same slot, not across slots", async () => {
  const m = memStore(seed());
  const deps = { load: m.load, save: m.save };
  const clash = await updateSecret("a", { key: "OPENAI_API_KEY" }, deps);
  assert.equal(clash.ok, false);
  assert.equal(clash.error, 'A shared secret named "OPENAI_API_KEY" already exists here.');
  assert.equal(m.saves(), 0);
  // GITHUB_PAT exists as shared AND session; renaming the session one to a
  // shared-only name is a different slot, so it succeeds.
  const ok = await updateSecret("c", { key: "OPENAI_API_KEY" }, deps);
  assert.equal(ok.ok, true);
  // ...but renaming a session secret onto another secret in ITS slot is refused.
  const m2 = memStore([...seed(), { id: "e", key: "OTHER", value: "x", scope: "session", sessionID: "ses_1", project: null, hint: "" }]);
  const clash2 = await updateSecret("c", { key: "OTHER" }, { load: m2.load, save: m2.save });
  assert.equal(clash2.error, 'A session secret named "OTHER" already exists here.');
  // Same name in another session's slot is not a collision.
  const m3 = memStore([...seed(), { id: "f", key: "OTHER", value: "x", scope: "session", sessionID: "ses_2", project: null, hint: "" }]);
  assert.equal((await updateSecret("c", { key: "OTHER" }, { load: m3.load, save: m3.save })).ok, true);
  // project slot
  const m4 = memStore([...seed(), { id: "g", key: "P2", value: "x", scope: "project", sessionID: null, project: "manta", hint: "" }]);
  assert.equal((await updateSecret("d", { key: "P2" }, { load: m4.load, save: m4.save })).error, 'A project secret named "P2" already exists here.');
});

test("updateSecret rejects an invalid key and an unknown id", async () => {
  const m = memStore(seed());
  const bad = await updateSecret("a", { key: "2FA-CODE" }, { load: m.load, save: m.save });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Invalid key/);
  const missing = await updateSecret("zzz", { hint: "x" }, { load: m.load, save: m.save });
  assert.deepEqual(missing, { ok: false, error: "Secret not found." });
  assert.equal(m.saves(), 0);
});

test("updateSecret replaces the value only when given; empty string is rejected", async () => {
  const m = memStore(seed());
  const deps = { load: m.load, save: m.save, now: () => 50 };
  const keep = await updateSecret("a", { hint: "new hint" }, deps);
  assert.equal(keep.ok, true);
  assert.equal(m.store.find((e) => e.id === "a").value, "ghp_1");
  const keep2 = await updateSecret("a", { value: undefined, hint: "new hint 2" }, deps);
  assert.equal(keep2.ok, true);
  assert.equal(m.store.find((e) => e.id === "a").value, "ghp_1");
  const empty = await updateSecret("a", { value: "" }, deps);
  assert.deepEqual(empty, { ok: false, error: "value cannot be empty" });
  const rep = await updateSecret("a", { value: "ghp_NEW" }, deps);
  assert.equal(rep.ok, true);
  assert.equal(m.store.find((e) => e.id === "a").value, "ghp_NEW");
  assert.equal("value" in rep.meta, false);
});

test("updateSecret hint-only change trims and keeps key + value", async () => {
  const m = memStore(seed());
  const r = await updateSecret("a", { hint: "  push token  " }, { load: m.load, save: m.save, now: () => 7 });
  assert.equal(r.meta.hint, "push token");
  assert.equal(r.meta.key, "GITHUB_PAT");
  assert.equal(r.meta.updatedAt, 7);
  assert.equal(m.store.find((e) => e.id === "a").value, "ghp_1");
});

test("updateSecret never changes scope or owner", async () => {
  const m = memStore(seed());
  const r = await updateSecret(
    "c",
    { key: "RENAMED", scope: "shared", sessionID: "ses_other", project: "x" },
    { load: m.load, save: m.save },
  );
  assert.equal(r.ok, true);
  assert.equal(r.meta.scope, "session");
  assert.equal(r.meta.sessionID, "ses_1");
  assert.equal(r.meta.project, null);
  const d = await updateSecret("d", { hint: "h", project: "other", scope: "shared" }, { load: m.load, save: m.save });
  assert.equal(d.meta.scope, "project");
  assert.equal(d.meta.project, "manta");
});

test("updateSecret no-op leaves updatedAt and the store untouched, and publishes nothing", async () => {
  const m = memStore(seed());
  const published = [];
  const r = await updateSecret("a", { key: "GITHUB_PAT", hint: "git" }, { load: m.load, save: m.save, now: () => 1234, publish: (e) => published.push(e) });
  assert.equal(r.ok, true);
  assert.equal(r.meta.updatedAt, 1);
  assert.equal(m.saves(), 0);
  assert.deepEqual(published, []);
});

test("updateSecret removes the stale materialized file on rename and on value change, not on hint-only", async () => {
  const { dir } = await tmpStore();
  try {
    const m = memStore(seed());
    const deps = { load: m.load, save: m.save, dir };
    await provideSecret({ key: "OPENAI_API_KEY", dir }, { load: m.load });
    const file = join(dir, "OPENAI_API_KEY");
    assert.equal(await readFile(file, "utf-8"), "sk_1");

    await updateSecret("b", { hint: "just a hint" }, deps);
    assert.equal(await readFile(file, "utf-8"), "sk_1", "hint-only change keeps the file");

    await updateSecret("b", { value: "sk_2" }, deps);
    await assert.rejects(() => stat(file), /ENOENT/, "value change removes the old file");

    await provideSecret({ key: "OPENAI_API_KEY", dir }, { load: m.load });
    assert.equal(await readFile(file, "utf-8"), "sk_2");
    await updateSecret("b", { key: "OPENAI_KEY_2" }, deps);
    await assert.rejects(() => stat(file), /ENOENT/, "rename removes the file at the old name");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("updateSecret removes the old session-scoped materialized file at its own path", async () => {
  const { dir } = await tmpStore();
  try {
    const m = memStore(seed());
    await provideSecret({ key: "GITHUB_PAT", sessionID: "ses_1", dir }, { load: m.load });
    const file = join(dir, "sessions", "ses_1", "GITHUB_PAT");
    assert.equal(await readFile(file, "utf-8"), "ghp_s");
    await updateSecret("c", { value: "ghp_s2" }, { load: m.load, save: m.save, dir });
    await assert.rejects(() => stat(file), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------------------------
// visibleSecrets `overrides`
// ----------------------------------------------------------------------------

test("visibleSecrets flags what a session/project secret overrides", () => {
  const list = [
    { id: "1", key: "A", value: "x", scope: "shared" },
    { id: "2", key: "A", value: "x", scope: "project", project: "manta" },
    { id: "3", key: "A", value: "x", scope: "session", sessionID: "ses_1" },
    { id: "4", key: "B", value: "x", scope: "shared" },
    { id: "5", key: "B", value: "x", scope: "session", sessionID: "ses_1" },
    { id: "6", key: "C", value: "x", scope: "project", project: "manta" },
    { id: "7", key: "C", value: "x", scope: "shared" },
    { id: "8", key: "D", value: "x", scope: "session", sessionID: "ses_1" },
  ];
  const out = Object.fromEntries(visibleSecrets(list, "ses_1", "manta").map((m) => [m.key, m]));
  assert.equal(out.A.scope, "session");
  assert.equal(out.A.overrides, "project", "session shadowing both reports the highest tier");
  assert.equal(out.B.overrides, "shared");
  assert.equal(out.C.scope, "project");
  assert.equal(out.C.overrides, "shared");
  assert.equal(out.D.overrides, null);
  for (const m of Object.values(out)) assert.equal("value" in m, false);
});

test("visibleSecrets: shared is never an override; session only sees its own project's tier", () => {
  const list = [
    { id: "1", key: "A", value: "x", scope: "shared" },
    { id: "2", key: "A", value: "x", scope: "project", project: "other" },
    { id: "3", key: "A", value: "x", scope: "session", sessionID: "ses_1" },
  ];
  const shared = visibleSecrets(list, null, null);
  assert.equal(shared[0].overrides, null);
  const s = visibleSecrets(list, "ses_1", "manta");
  assert.equal(s[0].overrides, "shared", "other project's secret is not shadowed");
});

test("includeAll listing reports overrides: null on every row", () => {
  const list = [
    { id: "1", key: "A", value: "x", scope: "shared" },
    { id: "3", key: "A", value: "x", scope: "session", sessionID: "ses_1" },
  ];
  const metas = listSecrets({ includeAll: true }, { load: () => list });
  assert.equal(metas.length, 2);
  for (const m of metas) assert.equal(m.overrides, null);
});

// ----------------------------------------------------------------------------
// sessionInfoFor — found / missing / unknown per session id
// ----------------------------------------------------------------------------

test("sessionInfoFor maps the three states and takes the title only from a found session", async () => {
  const reads = {
    ses_found: { state: "found", session: { title: "Some chat" } },
    ses_untitled: { state: "found", session: { title: "" } },
    ses_notitle: { state: "found", session: {} },
    ses_gone: { state: "missing" },
    ses_unk: { state: "unknown" },
    ses_weird: { state: "banana" },
    ses_null: null,
  };
  const out = await sessionInfoFor(Object.keys(reads), async (id) => reads[id]);
  assert.deepEqual(out, {
    ses_found: { state: "found", title: "Some chat" },
    ses_untitled: { state: "found", title: null },
    ses_notitle: { state: "found", title: null },
    ses_gone: { state: "missing", title: null },
    ses_unk: { state: "unknown", title: null },
    ses_weird: { state: "unknown", title: null },
    ses_null: { state: "unknown", title: null },
  });
});

test("sessionInfoFor: a thrown or rejected lookup is unknown and does not sink the others", async () => {
  const out = await sessionInfoFor(["ok", "boom", "sync"], (id) => {
    if (id === "sync") throw new Error("sync throw");
    if (id === "boom") return Promise.reject(new Error("net"));
    return Promise.resolve({ state: "missing" });
  });
  assert.deepEqual(out, {
    ok: { state: "missing", title: null },
    boom: { state: "unknown", title: null },
    sync: { state: "unknown", title: null },
  });
});

test("sessionInfoFor dedupes, drops non-string/blank ids, caps the batch, and reads concurrently", async () => {
  const seen = [];
  let inFlight = 0;
  let peak = 0;
  const read = async (id) => {
    seen.push(id);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return { state: "missing" };
  };
  const out = await sessionInfoFor(["a", "a", "", "  ", null, 7, undefined, {}, "b"], read);
  assert.deepEqual(Object.keys(out).sort(), ["a", "b"]);
  assert.deepEqual(seen.sort(), ["a", "b"], "each id read once");
  assert.equal(peak, 2, "lookups overlap");

  const many = Array.from({ length: SESSION_INFO_MAX + 50 }, (_, i) => `ses_${i}`);
  const capped = await sessionInfoFor(many, async () => ({ state: "missing" }));
  assert.equal(Object.keys(capped).length, SESSION_INFO_MAX);
  assert.ok(capped.ses_0 && !capped[`ses_${SESSION_INFO_MAX}`], "first N kept");
});

test("sessionInfoFor tolerates a non-array input", async () => {
  assert.deepEqual(await sessionInfoFor(undefined, async () => ({ state: "found", session: {} })), {});
  assert.deepEqual(await sessionInfoFor("ses_a", async () => ({ state: "found", session: {} })), {});
});

// --- tiny file-backed helpers for the round-trip tests above ---
import { readFileSync } from "node:fs";
import { writeFile as writeFileP } from "node:fs/promises";
function listFromFile(path) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf-8")).secrets ?? [];
  } catch {
    /* empty */
  }
  return [];
}
async function saveToFile(path, secrets) {
  await writeFileP(path, JSON.stringify({ secrets }, null, 2));
}

// ---- sharing a project or conversation secret (the `secret_share` tool) ------------------------------------------------------------

const VALUE = "ghp_the-secret-value-0123456789";
const narrow = (over = {}) => ({ id: "p1", key: "YC_TOKEN", value: VALUE, scope: "project", sessionID: null, project: "leases", hint: "YC", createdAt: 1, updatedAt: 1, ...over });

async function store(secrets) {
  const dir = await mkdtemp(join(tmpdir(), "secrets-share-"));
  const path = join(dir, "secrets.json");
  await saveSecrets(secrets, path);
  const events = [];
  const deps = { load: () => loadSecretsStrict(path), save: (s) => saveSecrets(s, path), publish: (e) => events.push(e), dir: join(dir, "files") };
  return { dir, path, events, deps, list: () => loadSecretsStrict(path), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("shareSecret moves a project secret to shared: same value and hint, the project copy and its file gone", async () => {
  const s = await store([narrow()]);
  try {
    const old = (await provideSecret({ key: "YC_TOKEN", project: "leases", dir: s.deps.dir }, s.deps)).path;
    const found = findShareable(s.list(), { key: "YC_TOKEN" });
    assert.equal(found.entry.id, "p1");
    const r = await shareSecret(found.entry.id, { key: "YC_TOKEN" }, s.deps);
    assert.equal(r.ok, true);
    assert.deepEqual(s.list().map((e) => [e.id, e.scope, e.project, e.sessionID, e.value, e.hint]), [["p1", "shared", null, null, VALUE, "YC"]]);
    assert.equal(existsSync(old), false);
    assert.deepEqual(s.events, [{ kind: "secrets.updated", payload: { sessionID: null, project: "leases" } }]);
    assert.equal(JSON.stringify(r).includes(VALUE), false);
  } finally {
    await s.cleanup();
  }
});

test("shareSecret never overwrites a shared secret of the same name", async () => {
  const s = await store([narrow(), narrow({ id: "g1", scope: "shared", project: null, value: "other-value" })]);
  try {
    const found = findShareable(s.list(), { key: "YC_TOKEN" });
    assert.match(found.error, /shared secret named YC_TOKEN already exists/);
    const r = await shareSecret("p1", { key: "YC_TOKEN" }, s.deps);
    assert.equal(r.ok, false);
    assert.match(r.error, /already exists/);
    assert.deepEqual(s.list().map((e) => [e.id, e.scope, e.value]), [["p1", "project", VALUE], ["g1", "shared", "other-value"]]);
    assert.equal(JSON.stringify([found, r]).includes(VALUE), false);
  } finally {
    await s.cleanup();
  }
});

test("findShareable asks for the project when the name is in several, and finds a conversation secret", () => {
  const list = [narrow(), narrow({ id: "p2", project: "billing" }), narrow({ id: "s1", key: "OTHER", scope: "session", sessionID: "ses_a", project: null })];
  const many = findShareable(list, { key: "YC_TOKEN" });
  assert.match(many.error, /leases.*billing|billing.*leases/);
  assert.equal(findShareable(list, { key: "YC_TOKEN", project: "billing" }).entry.id, "p2");
  assert.equal(findShareable(list, { key: "OTHER" }).entry.id, "s1");
  assert.match(findShareable(list, { key: "NOPE" }).error, /No project or conversation secret named NOPE/);
  assert.match(findShareable(list, { key: "YC_TOKEN", project: "nope" }).error, /No project/);
  // several conversations hold the name: only this conversation's own one can be picked
  const two = [list[2], narrow({ id: "s2", key: "OTHER", scope: "session", sessionID: "ses_b", project: null })];
  assert.equal(findShareable(two, { key: "OTHER", sessionID: "ses_b" }).entry.id, "s2");
  assert.match(findShareable(two, { key: "OTHER", sessionID: "ses_c" }).error, /conversations/);
  assert.equal(JSON.stringify(many).includes(VALUE), false);
});

test("shareSecret: two moves at once both land, and an unreadable store is not saved over", async () => {
  const s = await store([narrow(), narrow({ id: "p2", key: "OTHER" })]);
  try {
    const slow = { ...s.deps, save: async (x) => { await new Promise((r) => setTimeout(r, 20)); await s.deps.save(x); } };
    const rs = await Promise.all([shareSecret("p1", { key: "YC_TOKEN" }, slow), shareSecret("p2", { key: "OTHER" }, slow)]);
    assert.deepEqual(rs.map((r) => r.ok), [true, true]);
    assert.deepEqual(s.list().map((e) => e.scope), ["shared", "shared"]);
    await writeFile(s.path, `{"secrets":[{"value":"${VALUE}"`);
    const logged = [];
    const r = await shareSecret("p1", { key: "YC_TOKEN" }, { ...s.deps, log: { warn: (m) => logged.push(m) } });
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify([r, logged]).includes(VALUE), false, "a parse error quotes the file: it must not be passed on");
    assert.match(await readFile(s.path, "utf-8"), /^\{"secrets"/);
  } finally {
    await s.cleanup();
  }
});
