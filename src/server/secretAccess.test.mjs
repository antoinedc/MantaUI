// Which project's secrets a conversation gets (secretAccess.mjs), over a made-up box: two projects, "orchard" and "harbor".
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretAccess } from "./secretAccess.mjs";

const HOME = "/home/someone";
const ORCHARD = "orchard-1111111111";
const HARBOR = "harbor-2222222222";

// session → the folder it runs in, what `projectScope` says, and (for a task or a subagent) its parent
const SESSIONS = {
  ses_main: { directory: "/w/orchard-app", slug: ORCHARD },
  ses_side: { directory: "/w/orchard-app", slug: ORCHARD },
  ses_plain: { directory: "/w/orchard-app", slug: ORCHARD },
  ses_sub: { directory: "/w/orchard-app", slug: ORCHARD, parentID: "ses_side" },
  ses_task: { directory: "/w/orchard-app-job", slug: ORCHARD, job: true },
  ses_lead_task: { directory: "/w/orchard-app-job2", slug: ORCHARD, job: true },
  ses_loose_task: { directory: "/w/elsewhere-job", slug: ORCHARD, job: true },
  ses_harbor_main: { directory: "/w/harbor", slug: HARBOR },
  ses_harbor_side: { directory: "/w/harbor", slug: HARBOR },
  ses_harbor_plain: { directory: "/w/harbor", slug: HARBOR },
  ses_home: { directory: HOME, kind: "all" },
  ses_manta: { directory: `${HOME}/.manta`, kind: "all" },
  ses_lost: { directory: "/w/gone", kind: "unreadable" },
  ses_moved: { directory: "/w/gone", kind: "unreadable" },
};

const win = (opencodeSessionId, paneCurrentPath) => ({ opencodeSessionId, paneCurrentPath });
const WORKSPACES = [
  { tmuxSession: "Orchard", startPath: "/w/orchard-app", windows: [win("ses_plain", "/w/orchard-app"), win("ses_task", "/w/orchard-app-job")] },
  { tmuxSession: "harbor", startPath: "/w/harbor", windows: [win("ses_harbor_plain", "/w/harbor")] },
  { tmuxSession: "scratch", startPath: HOME, windows: [win("ses_home", HOME), win("ses_moved", "/w/gone")] },
  {
    tmuxSession: "manta-agents",
    startPath: `${HOME}/.manta`,
    windows: [win("ses_main", "/w/orchard-app"), win("ses_harbor_main", "/w/harbor"), win("ses_lead_task", "/w/orchard-app-job2"), win("ses_manta", `${HOME}/.manta`)],
  },
  { tmuxSession: "loose", startPath: "/w/loose", windows: [win("ses_loose_task", "/w/elsewhere-job")] },
];
const FOLDERS = { "/w/orchard-app": ORCHARD, "/w/harbor": HARBOR };

const old = (project, key, value, updatedAt = 1) => ({ id: `${project}:${key}`, key, value, scope: "project", sessionID: null, project, hint: "", updatedAt });
const shared = (key, value) => ({ id: `shared:${key}`, key, value, scope: "shared", sessionID: null, project: null, hint: "", updatedAt: 1 });

async function box(t, { secrets = [], workspaces = WORKSPACES, config = { projects: [] }, sessions = SESSIONS } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "secret-access-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = { secrets: structuredClone(secrets) };
  const access = createSecretAccess({
    projectScope: async (sid) => {
      const s = sessions[sid];
      if (!s || s.kind === "unreadable") return { kind: "unreadable", error: "no" };
      return s.kind === "all" ? { kind: "all" } : { kind: "project", project: s.slug };
    },
    listWorkspaces: async () => workspaces,
    configGet: async () => config,
    registry: {
      lookup: async (folder) => (FOLDERS[folder] ? { slug: FOLDERS[folder], canonicalId: `path:${folder}` } : null),
      list: async () => [{ slug: ORCHARD, displayName: "orchard-app" }, { slug: HARBOR, displayName: "harbor" }],
    },
    readSession: async (sid) => (sessions[sid] ? { state: "found", session: sessions[sid] } : { state: "missing" }),
    isJob: async (sid) => sessions[sid]?.job === true,
    load: () => structuredClone(store.secrets),
    save: async (next) => { store.secrets = next; },
    dir,
    home: HOME,
    warn: () => {},
  });
  return {
    access,
    store,
    keys: async (sessionID, opts) => (await access.list({ sessionID, ...opts })).map((m) => m.key),
    /** The value `key` resolves to for this session (read from the file it was handed), or null when refused. */
    value: async (sessionID, key, opts) => {
      const res = await access.provide({ key, sessionID, ...opts });
      return res.ok ? readFile(res.path, "utf8") : null;
    },
    dir,
  };
}

const save = (access, sessionID, key, value) => access.set({ key, value, scope: "project", sessionID, project: null });
const ORCHARD_CHATS = ["ses_side", "ses_main", "ses_plain", "ses_sub"];
const HARBOR_CHATS = ["ses_harbor_main", "ses_harbor_side", "ses_harbor_plain"];

test("a side chat saves for its project; the project's chats get it and another project's don't", async (t) => {
  const b = await box(t);
  const res = await save(b.access, "ses_side", "SIDE_TOKEN", "v-side");
  assert.equal(res.ok, true);
  assert.equal(res.meta.project, "Orchard"); // the name the user sees
  assert.equal(b.store.secrets[0].project, ORCHARD);
  for (const sid of ORCHARD_CHATS) {
    assert.deepEqual(await b.keys(sid), ["SIDE_TOKEN"], sid);
    const provided = await b.access.provide({ key: "SIDE_TOKEN", sessionID: sid, byDirectory: true });
    assert.equal(provided.path, join(b.dir, "projects", ORCHARD, "SIDE_TOKEN"), sid);
  }
  for (const sid of [...HARBOR_CHATS, "ses_home", "ses_manta", "ses_lost", "ses_unknown"]) {
    for (const byDirectory of [false, true]) {
      assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
      assert.equal(await b.value(sid, "SIDE_TOKEN", { byDirectory }), null, sid);
    }
  }
});

test("a main chat's new secret is filed under its project, not under Manta's workspace", async (t) => {
  const b = await box(t);
  await save(b.access, "ses_main", "LEAD_TOKEN", "v-lead");
  assert.equal(b.store.secrets[0].project, ORCHARD);
  assert.equal(await b.value("ses_side", "LEAD_TOKEN"), "v-lead");
  assert.equal(await b.value("ses_harbor_main", "LEAD_TOKEN"), null);
});

test("the project a caller claims is ignored", async (t) => {
  const b = await box(t);
  await b.access.set({ key: "CLAIMED", value: "v", scope: "project", sessionID: "ses_harbor_side", project: ORCHARD });
  assert.equal(b.store.secrets[0].project, HARBOR);
  assert.equal(await b.value("ses_side", "CLAIMED"), null);
});

test("a project that can't be told: a plain error, nothing saved", async (t) => {
  const b = await box(t);
  for (const sid of ["ses_lost", "ses_moved", "ses_manta", "ses_unknown"]) {
    const res = await save(b.access, sid, "NOPE", "v");
    assert.equal(res.ok, false, sid);
    assert.match(res.error, /Couldn't tell which project this conversation belongs to, so nothing was saved/);
  }
  assert.deepEqual(b.store.secrets, []);
  assert.match((await b.access.provide({ key: "NOPE", sessionID: "ses_lost" })).error, /Couldn't tell which project/);
});

test("a workspace named like another project's id gets nothing of that project, and overwrites nothing", async (t) => {
  const workspaces = [...WORKSPACES, { tmuxSession: ORCHARD, startPath: HOME, windows: [win("ses_home2", HOME)] }];
  const b = await box(t, { workspaces, sessions: { ...SESSIONS, ses_home2: { directory: HOME, kind: "all" } } });
  await save(b.access, "ses_side", "K", "orchards");
  assert.equal(await b.value("ses_home2", "K"), null);
  await save(b.access, "ses_home2", "K", "other");
  assert.equal(await b.value("ses_side", "K"), "orchards");
  assert.equal(b.store.secrets.length, 2);
});

test("a chat in a workspace that is no project keeps saving for that workspace", async (t) => {
  const b = await box(t);
  assert.equal((await save(b.access, "ses_home", "SCRATCH", "v")).ok, true);
  assert.equal(b.store.secrets[0].project, "scratch");
  assert.equal(await b.value("ses_home", "SCRATCH"), "v");
});

test("old entries under a workspace, another spelling or the folder's name reach the project's chats only", async (t) => {
  const b = await box(t, { secrets: [old("Orchard", "BY_WORKSPACE", "a"), old("orchard", "BY_SPELLING", "b"), old("orchard-app", "BY_FOLDER", "c")] });
  for (const sid of ["ses_side", "ses_main", "ses_plain"]) {
    assert.deepEqual(await b.keys(sid), ["BY_FOLDER", "BY_SPELLING", "BY_WORKSPACE"], sid);
    assert.equal(await b.value(sid, "BY_SPELLING"), "b", sid);
  }
  for (const sid of HARBOR_CHATS) assert.deepEqual(await b.keys(sid, { byDirectory: true }), [], sid);
});

test("the stored workspace link counts when no live workspace has the name", async (t) => {
  const workspaces = WORKSPACES.filter((w) => w.tmuxSession !== "harbor");
  const b = await box(t, { secrets: [old("harbor-old", "H", "h")], workspaces, config: { projects: [{ tmuxSession: "Harbor-Old", defaultCwd: "/w/harbor" }] } });
  assert.equal(await b.value("ses_harbor_side", "H"), "h");
  assert.equal(await b.value("ses_side", "H"), null);
});

test("an old name two projects could mean stays where it was", async (t) => {
  const workspaces = [...WORKSPACES, { tmuxSession: "ORCHARD", startPath: "/w/harbor", windows: [] }];
  const b = await box(t, { secrets: [old("Orchard", "K", "v"), old("orchard", "L", "v")], workspaces });
  assert.equal(await b.value("ses_plain", "K"), "v"); // its own workspace, as before
  for (const sid of ["ses_side", "ses_main", ...HARBOR_CHATS]) assert.deepEqual(await b.keys(sid), [], sid);
  assert.deepEqual(await b.keys("ses_plain"), ["K"]);
});

test("entries under manta-agents stay readable by main chats only and are not moved", async (t) => {
  const b = await box(t, { secrets: [old("manta-agents", "LEGACY_LEAD", "v")] });
  for (const sid of ["ses_main", "ses_harbor_main"]) assert.equal(await b.value(sid, "LEGACY_LEAD"), "v", sid);
  for (const sid of ["ses_side", "ses_plain", "ses_harbor_side", "ses_harbor_plain"]) assert.equal(await b.value(sid, "LEGACY_LEAD"), null, sid);
  assert.equal(b.store.secrets[0].project, "manta-agents");
});

test("precedence: conversation, then project, then shared; a new save wins over an old one, which is kept", async (t) => {
  const b = await box(t, { secrets: [shared("K", "shared"), old("orchard", "K", "older", 1), old("Orchard", "K", "newer", 2)] });
  assert.equal(await b.value("ses_plain", "K"), "newer"); // its own workspace's spelling
  assert.equal(await b.value("ses_side", "K"), "newer"); // else the latest change
  assert.equal(await b.value("ses_harbor_side", "K"), "shared");
  await save(b.access, "ses_side", "K", "saved-now");
  for (const sid of ORCHARD_CHATS) assert.equal(await b.value(sid, "K"), "saved-now", sid);
  await b.access.set({ key: "K", value: "mine", scope: "session", sessionID: "ses_side" });
  assert.equal(await b.value("ses_side", "K"), "mine");
  assert.equal(await b.value("ses_main", "K"), "saved-now");
  assert.equal(b.store.secrets.length, 5);
});

test("a background task gets no more than the workspace it runs in gave it", async (t) => {
  const b = await box(t, { secrets: [old("orchard-app", "BY_FOLDER", "f")] });
  await save(b.access, "ses_side", "NEW", "n");
  // in the project's workspace, or in Manta's: the project's new ones, never an old entry of another spelling
  for (const sid of ["ses_task", "ses_lead_task"]) assert.deepEqual(await b.keys(sid), ["NEW"], sid);
  // in another workspace, or none: nothing
  assert.deepEqual(await b.keys("ses_loose_task", { byDirectory: true }), []);
});

test("Settings: a save for a picked workspace is filed under its project; Manta's workspace is refused", async (t) => {
  const b = await box(t);
  const pick = (project) => b.access.set({ key: "PICKED", value: "v", scope: "project", sessionID: null, project });
  assert.equal((await pick("Orchard")).meta.project, "Orchard");
  assert.equal(b.store.secrets[0].project, ORCHARD);
  assert.match((await pick("manta-agents")).error, /can't be saved/);
  assert.equal((await pick("..")).ok, false);
  assert.equal(b.store.secrets.length, 1);
  assert.equal((await b.access.list({ all: true }))[0].project, "Orchard");
});

test("secret_share finds a project secret by the name the user sees, and only the chat's own project's", async (t) => {
  const b = await box(t);
  await save(b.access, "ses_side", "DEPLOY", "v");
  const find = (sessionID, project) => b.access.find(b.store.secrets, { key: "DEPLOY", project, sessionID });
  for (const project of ["Orchard", "orchard", ORCHARD, null]) {
    const found = await find("ses_main", project);
    assert.equal(found.entry?.project, ORCHARD, String(project));
    assert.equal(found.projectName, "Orchard");
  }
  for (const project of ["Orchard", ORCHARD, null]) assert.match((await find("ses_harbor_main", project)).error, /No project or conversation secret/);
  assert.equal((await find("ses_manta", "Orchard")).entry.project, ORCHARD); // Manta's own conversation reaches every project
});
