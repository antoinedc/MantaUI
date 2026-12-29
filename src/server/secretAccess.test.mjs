// Which project's secrets a conversation gets (secretAccess.mjs), over a made-up box: two projects, "orchard" and "harbor".
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretAccess } from "./secretAccess.mjs";
import { matchKinds } from "./autonomy.mjs";
import { SECRETS_DIRNAME } from "../shared/paths.mjs";
import { deleteSecret, shareSecret, updateSecret } from "./secrets.mjs";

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
const alsoOrchard = (...names) => [...WORKSPACES, ...names.map((tmuxSession) => ({ tmuxSession, startPath: "/w/orchard-app", windows: [] }))];
const FOLDERS = { "/w/orchard-app": ORCHARD, "/w/harbor": HARBOR };

const old = (project, key, value, updatedAt = 1) => ({ id: `${project}:${key}`, key, value, scope: "project", sessionID: null, project, hint: "", updatedAt });
const shared = (key, value) => ({ id: `shared:${key}`, key, value, scope: "shared", sessionID: null, project: null, hint: "", updatedAt: 1 });

const record = (slug, displayName, ...paths) => ({ slug, displayName, canonicalId: `host/x/${displayName}`, aliases: [], paths });
const RECORDS = [record(ORCHARD, "orchard-app", "/w/orchard-app"), record(HARBOR, "harbor", "/w/harbor")];

async function box(t, { secrets = [], workspaces = WORKSPACES, config = { projects: [] }, sessions = SESSIONS, folders = FOLDERS, records = RECORDS, removed = [], isJob = null, tasks = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "secret-access-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = { secrets: structuredClone(secrets) };
  const access = createSecretAccess({
    taskScope: async ({ project, parentDirectory }) => {
      const slug = project?.slug ?? folders[parentDirectory];
      return slug ? { kind: "project", project: slug } : { kind: "unreadable", error: "no" };
    },
    projectScope: async (sid) => {
      const s = sessions[sid];
      if (!s || s.kind === "unreadable") return { kind: "unreadable", error: "no" };
      return s.kind === "all" ? { kind: "all" } : { kind: "project", project: s.slug };
    },
    listWorkspaces: async () => workspaces,
    configGet: async () => config,
    registry: {
      lookup: async (folder) => (folders[folder] ? { slug: folders[folder], canonicalId: `path:${folder}` } : null),
      list: async () => records,
      removed: async () => removed,
    },
    readSession: async (sid) => (sessions[sid] ? { state: "found", session: sessions[sid] } : { state: "missing" }),
    isJob: isJob ?? (async (sid) => sessions[sid]?.job === true),
    taskOfSession: async (sid) => tasks[sid] ?? null,
    taskOfRun: async (runKey) => Object.values(tasks).find((j) => j.runKey === runKey) ?? null,
    taskProject: async (job) => job.slug,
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
    sessionsOf: sessions,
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

test("an old entry under exactly a workspace's name reaches the project's chats only, and a save replaces it", async (t) => {
  const b = await box(t, { secrets: [old("Orchard", "K", "a")] });
  for (const sid of ["ses_side", "ses_main", "ses_plain"]) assert.equal(await b.value(sid, "K"), "a", sid);
  for (const sid of HARBOR_CHATS) assert.deepEqual(await b.keys(sid, { byDirectory: true }), [], sid);
  await save(b.access, "ses_side", "K", "new");
  assert.equal(b.store.secrets.length, 1);
  assert.equal(await b.value("ses_main", "K"), "new");
});

test("an old entry under another spelling of a workspace's name is kept, listed in Settings and offered to no chat", async (t) => {
  const b = await box(t, { secrets: [old("orchard", "K", "v")] });
  for (const sid of ORCHARD_CHATS) {
    for (const byDirectory of [false, true]) assert.equal(await b.value(sid, "K", { byDirectory }), null, sid);
  }
  await save(b.access, "ses_side", "K", "new");
  await b.access.set({ key: "K", value: "newer", scope: "project", sessionID: null, project: "Orchard" });
  assert.deepEqual(b.store.secrets[0], old("orchard", "K", "v"));
  assert.equal(b.store.secrets.length, 2);
  assert.ok((await b.access.list({ all: true })).some((m) => m.id === "orchard:K"));
});

test("the stored workspace link counts when no live workspace has the name", async (t) => {
  const workspaces = WORKSPACES.filter((w) => w.tmuxSession !== "harbor");
  const b = await box(t, { secrets: [old("harbor-old", "H", "h")], workspaces, config: { projects: [{ tmuxSession: "harbor-old", defaultCwd: "/w/harbor" }] } });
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

const REFUSAL = /older secret saved under Manta's shared workspace, so no project can use it\. Ask the user to save it again for this project/;
const LEGACY = () => [old("manta-agents", "LEGACY_LEAD", "v")];
// a task with no project of its own, running in Manta's workspace, and a subagent of a project's main chat
const LEGACY_SESSIONS = { ...SESSIONS, ses_free_task: { directory: `${HOME}/.manta`, kind: "all", job: true }, ses_main_sub: { directory: "/w/orchard-app", slug: ORCHARD, parentID: "ses_main" } };
const LEGACY_WORKSPACES = WORKSPACES.map((w) => (w.tmuxSession === "manta-agents" ? { ...w, windows: [...w.windows, win("ses_free_task", `${HOME}/.manta`)] } : w));
const legacyBox = (t, over = {}) => box(t, { secrets: LEGACY(), sessions: LEGACY_SESSIONS, workspaces: LEGACY_WORKSPACES, ...over });
const PROJECT_SESSIONS = [...ORCHARD_CHATS, ...HARBOR_CHATS, "ses_task", "ses_lead_task", "ses_main_sub"];

test("an entry under manta-agents reaches no project's chat or task, and says to save it again", async (t) => {
  const b = await legacyBox(t);
  for (const sid of PROJECT_SESSIONS) {
    for (const byDirectory of [false, true]) {
      assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
      const res = await b.access.provide({ key: "LEGACY_LEAD", sessionID: sid, byDirectory });
      assert.equal(res.ok, false, sid);
      assert.match(res.error, REFUSAL, sid);
    }
    assert.match((await b.access.find(b.store.secrets, { key: "LEGACY_LEAD", project: null, sessionID: sid })).error, REFUSAL, sid);
  }
  assert.deepEqual(b.store.secrets, LEGACY()); // the stored entry stays
});

test("an entry under manta-agents still reaches work that belongs to no project, and Settings still lists it", async (t) => {
  const b = await legacyBox(t);
  for (const sid of ["ses_manta", "ses_free_task"]) assert.equal(await b.value(sid, "LEGACY_LEAD"), "v", sid);
  assert.equal((await b.access.find(b.store.secrets, { key: "LEGACY_LEAD", project: null, sessionID: "ses_manta" })).entry.project, "manta-agents");
  assert.deepEqual((await b.access.list({ all: true })).map((m) => m.key), ["LEGACY_LEAD"]);
});

test("a chat whose project can't be told doesn't get an entry under manta-agents", async (t) => {
  const workspaces = [{ tmuxSession: "manta-agents", startPath: `${HOME}/.manta`, windows: [win("ses_lost", "/w/gone")] }];
  const b = await legacyBox(t, { workspaces });
  assert.equal(await b.value("ses_lost", "LEGACY_LEAD"), null);
  assert.match((await b.access.provide({ key: "LEGACY_LEAD", sessionID: "ses_lost" })).error, /Couldn't tell which project/);
});

test("saving it again for the project works, and an ordinary missing secret keeps its ordinary refusal", async (t) => {
  const b = await legacyBox(t);
  await save(b.access, "ses_main", "LEGACY_LEAD", "again");
  assert.equal(await b.value("ses_main", "LEGACY_LEAD"), "again");
  assert.match((await b.access.provide({ key: "NEVER_SAVED", sessionID: "ses_main" })).error, /^No secret named "NEVER_SAVED" is available to this session\.$/);
});

test("server start removes the copies on disk of manta-agents entries, and only those", async (t) => {
  const b = await legacyBox(t, { secrets: [...LEGACY(), old("Orchard", "OWN", "o")] });
  const copy = (await b.access.provide({ key: "LEGACY_LEAD", sessionID: "ses_manta" })).path;
  const own = (await b.access.provide({ key: "OWN", sessionID: "ses_side" })).path;
  await b.access.removeSharedWorkspaceFiles();
  await assert.rejects(readFile(copy), { code: "ENOENT" });
  assert.equal(await readFile(own, "utf8"), "o");
  assert.equal(b.store.secrets.length, 2);
});

test("server start with no secret ever written to disk has nothing to remove", async (t) => {
  const b = await legacyBox(t);
  await b.access.removeSharedWorkspaceFiles();
});

test("precedence: conversation, then project, then shared; a new save replaces the old ones", async (t) => {
  const secrets = [shared("K", "shared"), old("orchard-two", "K", "older", 1), old("Orchard", "K", "newer", 2)];
  const b = await box(t, { secrets, workspaces: alsoOrchard("orchard-two") });
  assert.equal(await b.value("ses_plain", "K"), "newer"); // its own workspace's
  assert.equal(await b.value("ses_side", "K"), "newer"); // else the latest change
  assert.equal(await b.value("ses_harbor_side", "K"), "shared");
  await save(b.access, "ses_side", "K", "saved-now");
  for (const sid of ORCHARD_CHATS) assert.equal(await b.value(sid, "K"), "saved-now", sid);
  await b.access.set({ key: "K", value: "mine", scope: "session", sessionID: "ses_side" });
  assert.equal(await b.value("ses_side", "K"), "mine");
  assert.equal(await b.value("ses_main", "K"), "saved-now");
  assert.equal(b.store.secrets.length, 3); // shared, the new project one, the conversation one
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

// Two projects with a folder of the same name. North's workspace "app" is closed; its old secret stays filed under that name.
const NORTH = "north-3333333333";
const SOUTH = "south-4444444444";
const TWIN_SESSIONS = {
  ses_south_side: { directory: "/w/south/app", slug: SOUTH },
  ses_south_plain: { directory: "/w/south/app", slug: SOUTH },
  ses_south_main: { directory: "/w/south/app", slug: SOUTH },
};
const TWINS = {
  sessions: TWIN_SESSIONS,
  folders: { "/w/south/app": SOUTH },
  workspaces: [
    { tmuxSession: "beta", startPath: "/w/south/app", windows: [win("ses_south_plain", "/w/south/app")] },
    { tmuxSession: "manta-agents", startPath: `${HOME}/.manta`, windows: [win("ses_south_main", "/w/south/app")] },
  ],
};
for (const [what, over] of [
  ["a closed workspace", { records: [record(NORTH, "north", "/w/north/app"), record(SOUTH, "south", "/w/south/app")] }],
  ["a removed project", { records: [record(SOUTH, "south", "/w/south/app")], removed: [record(NORTH, "north", "/w/north/app")] }],
  ["a removed project whose folders were never kept", { records: [record(SOUTH, "south", "/w/south/app")], removed: [record(NORTH, "north")] }],
]) {
  test(`${what} of another project: its old secret is not given away`, async (t) => {
    const b = await box(t, { ...TWINS, ...over, secrets: [old("app", "NORTH_TOKEN", "v")] });
    for (const sid of Object.keys(TWIN_SESSIONS)) {
      for (const byDirectory of [false, true]) {
        assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
        assert.equal(await b.value(sid, "NORTH_TOKEN", { byDirectory }), null, sid);
      }
      assert.match((await b.access.find(b.store.secrets, { key: "NORTH_TOKEN", project: null, sessionID: sid })).error, /No project or conversation secret/);
    }
  });
}

test("an old entry under a folder's name, with no workspace of that name, is kept and offered to no chat", async (t) => {
  const b = await box(t, { secrets: [old("orchard-app", "BY_FOLDER", "f")] });
  for (const sid of [...ORCHARD_CHATS, ...HARBOR_CHATS]) {
    assert.deepEqual(await b.keys(sid, { byDirectory: true }), [], sid);
    assert.equal(await b.value(sid, "BY_FOLDER"), null, sid);
  }
  await save(b.access, "ses_side", "BY_FOLDER", "new");
  await b.access.set({ key: "BY_FOLDER", value: "newer", scope: "project", sessionID: null, project: "Orchard" });
  assert.deepEqual(b.store.secrets[0], old("orchard-app", "BY_FOLDER", "f"));
  assert.equal(b.store.secrets.length, 2);
  assert.ok((await b.access.list({ all: true })).some((m) => m.project === "orchard-app"));
});

// North's closed workspace was called "atlas", unlike its folder; South has a folder of that name.
test("a folder name alone never gives a project another's old secret", async (t) => {
  const sessions = {
    ses_south_side: { directory: "/w/south/atlas", slug: SOUTH },
    ses_south_plain: { directory: "/w/south/atlas", slug: SOUTH },
    ses_south_main: { directory: "/w/south/atlas", slug: SOUTH },
  };
  const b = await box(t, {
    sessions,
    folders: { "/w/south/atlas": SOUTH },
    workspaces: [
      { tmuxSession: "beta", startPath: "/w/south/atlas", windows: [win("ses_south_plain", "/w/south/atlas")] },
      { tmuxSession: "manta-agents", startPath: `${HOME}/.manta`, windows: [win("ses_south_main", "/w/south/atlas")] },
    ],
    records: [record(NORTH, "north", "/w/north/north-dir"), record(SOUTH, "south", "/w/south/atlas")],
    secrets: [old("atlas", "NORTH_TOKEN", "v")],
  });
  for (const sid of Object.keys(sessions)) {
    for (const byDirectory of [false, true]) {
      assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
      assert.equal(await b.value(sid, "NORTH_TOKEN", { byDirectory }), null, sid);
    }
    assert.match((await b.access.find(b.store.secrets, { key: "NORTH_TOKEN", project: null, sessionID: sid })).error, /No project or conversation secret/);
  }
});

// A chat and a task in one workspace, "app": what the chat saves reaches the task, whatever the workspace links to.
const APP_SESSIONS = { ses_chat: { directory: "/w/orchard-app", slug: ORCHARD }, ses_job: { directory: "/w/job", slug: ORCHARD, job: true } };
const appWorkspace = (startPath) => ({ tmuxSession: "app", startPath, windows: [win("ses_chat", "/w/orchard-app"), win("ses_job", "/w/job")] });
for (const [what, over] of [
  ["another project's folder has the same name", { workspaces: [appWorkspace("/w/orchard-app")], records: [...RECORDS, record(NORTH, "north", "/w/north/app")] }],
  ["the workspace was opened in the home folder", { workspaces: [appWorkspace(HOME)] }],
  ["its saved folder is gone", { workspaces: [appWorkspace("/w/orchard-app")], config: { projects: [{ tmuxSession: "app", defaultCwd: "/w/deleted" }] } }],
]) {
  test(`a task keeps what is saved in its workspace when ${what}`, async (t) => {
    const b = await box(t, { sessions: APP_SESSIONS, ...over });
    await save(b.access, "ses_chat", "NEW", "v");
    await save(b.access, "ses_chat", "NEW", "v2"); // saved again: still one entry, still the task's
    assert.equal(await b.value("ses_job", "NEW"), "v2");
    assert.equal(b.store.secrets.length, 1);
  });
}

test("a task gets nothing saved outside its workspace's reach, and nothing of another project's", async (t) => {
  const sessions = { ...APP_SESSIONS, ses_side: SESSIONS.ses_side, ses_other_job: { directory: "/w/job2", slug: HARBOR, job: true } };
  const app = appWorkspace(HOME);
  const b = await box(t, { sessions, workspaces: [{ ...app, windows: [...app.windows, win("ses_other_job", "/w/job2")] }] });
  await save(b.access, "ses_side", "FROM_SIDE", "v");
  assert.equal(await b.value("ses_job", "FROM_SIDE"), null);
  await save(b.access, "ses_chat", "NEW", "v");
  assert.equal(await b.value("ses_other_job", "NEW"), null);
});

const replaced = async (t, { secrets, ...over }, sessionID = "ses_side") => {
  const b = await box(t, { secrets, ...over });
  await save(b.access, sessionID, "K", "new");
  return b;
};
const OLD_NAMES = ["Orchard", "orchard-two", "orchard-three"];
const OLD_COPIES = () => ({ workspaces: alsoOrchard(...OLD_NAMES.slice(1)), secrets: OLD_NAMES.map((name) => old(name, "K", "old")) });

for (const [how, end] of [
  ["deleted", async (b) => { b.store.secrets = b.store.secrets.filter((s) => !s.registered); }],
  ["shared", async (b) => {
    const s = b.store.secrets.find((x) => x.registered);
    await shareSecret(s.id, { key: "K" }, { load: () => structuredClone(b.store.secrets), save: async (next) => { b.store.secrets = next; }, dir: b.dir });
  }],
]) {
  test(`replaced then ${how}: the earlier value never comes back to the project's chats`, async (t) => {
    const b = await replaced(t, OLD_COPIES());
    assert.equal(b.store.secrets.length, 1);
    await end(b);
    for (const sid of ORCHARD_CHATS) assert.equal(await b.value(sid, "K"), how === "shared" ? "new" : null, sid);
  });
}

test("a replace from Settings retires the old entry too, and removes its file", async (t) => {
  const b = await box(t, { secrets: [old("Orchard", "K", "old")] });
  assert.equal(await b.value("ses_side", "K"), "old"); // writes the file
  await b.access.set({ key: "K", value: "new", scope: "project", sessionID: null, project: "Orchard" });
  assert.equal(b.store.secrets.length, 1);
  await assert.rejects(readFile(join(b.dir, "projects", "Orchard", "K")), { code: "ENOENT" });
});

test("a replace leaves alone what may be in use by another project", async (t) => {
  const others = [old("manta-agents", "K", "lead"), old("harbor", "K", "harbors"), old("Orchard", "K", "ambiguous")];
  const workspaces = [...WORKSPACES, { tmuxSession: "ORCHARD", startPath: "/w/harbor", windows: [] }];
  const b = await replaced(t, { secrets: others, workspaces });
  assert.deepEqual(b.store.secrets.slice(0, 3), others);
  assert.equal(b.store.secrets.length, 4);
  assert.equal(await b.value("ses_harbor_plain", "K"), "harbors");
});

test("Settings is told which workspace picks would replace each entry", async (t) => {
  const workspaces = [...WORKSPACES, { tmuxSession: "orchard-two", startPath: "/w/orchard-app", windows: [] }];
  const b = await box(t, { workspaces, secrets: [old("Orchard", "OLD", "v"), old("manta-agents", "LEAD", "v"), old("scratch", "SCRATCH", "v")] });
  await save(b.access, "ses_side", "NEW", "v");
  const by = Object.fromEntries((await b.access.list({ all: true })).map((m) => [m.key, m.replaceableFrom]));
  assert.deepEqual(by, { LEAD: [], NEW: ["Orchard", "orchard-two"], OLD: ["Orchard", "orchard-two"], SCRATCH: ["scratch"] });
});

test("a task's subagent counts as a task", async (t) => {
  const sessions = { ...SESSIONS, ses_task_sub: { directory: "/w/orchard-app-job", slug: ORCHARD, parentID: "ses_task" } };
  const b = await box(t, { sessions, workspaces: alsoOrchard("orchard-two"), secrets: [old("orchard-two", "ELSEWHERE", "b")] });
  assert.deepEqual(await b.keys("ses_task_sub"), []);
});

test("an unreadable session or a failed check counts as a task", async (t) => {
  const over = { workspaces: alsoOrchard("orchard-two"), secrets: [old("orchard-two", "ELSEWHERE", "b")] };
  const failing = await box(t, { ...over, isJob: async () => { throw new Error("no records"); } });
  assert.deepEqual(await failing.keys("ses_side"), []);
  // the parent of this subagent can't be read
  const sessions = { ...SESSIONS, ses_orphan: { directory: "/w/orchard-app", slug: ORCHARD, parentID: "ses_nowhere" } };
  const unread = await box(t, { ...over, sessions });
  assert.deepEqual(await unread.keys("ses_orphan"), []);
  assert.deepEqual(await unread.keys("ses_side"), ["ELSEWHERE"]);
});

test("a name also used by a workspace with no project is not certain", async (t) => {
  const workspaces = [...WORKSPACES, { tmuxSession: "ORCHARD", startPath: HOME, windows: [] }];
  const b = await box(t, { workspaces, secrets: [old("Orchard", "K", "v")] });
  assert.deepEqual(await b.keys("ses_side"), []);
});

// The agent's tools also look for a window in the chat's folder; the secrets card doesn't. They must still pick the same one.
for (const [order, at] of [["last", 2], ["first", 1]]) {
  test(`one key under two workspaces spelled alike, the folder's changed ${order}: a side chat's agent and card agree on its entry`, async (t) => {
    const secrets = [old("orchard", "K", "other-workspaces", 3 - at), old("Orchard", "K", "workspaces", at)];
    const b = await box(t, { secrets, workspaces: alsoOrchard("orchard") });
    const picked = async (opts) => (await b.access.list({ sessionID: "ses_side", ...opts })).map((m) => m.id);
    assert.deepEqual(await picked(), ["Orchard:K"]);
    assert.deepEqual(await picked({ byDirectory: true }), ["Orchard:K"]);
    assert.equal(await b.value("ses_side", "K", { byDirectory: true }), "workspaces"); // main's value
  });
}

test("a manta-agents entry found by folder stays behind the project's own old entry", async (t) => {
  const workspaces = WORKSPACES.filter((w) => w.tmuxSession === "manta-agents").concat(WORKSPACES.filter((w) => w.tmuxSession !== "manta-agents"));
  const b = await box(t, { workspaces, secrets: [old("manta-agents", "K", "lead", 9), old("Orchard", "K", "projects", 1)] });
  assert.equal(await b.value("ses_side", "K", { byDirectory: true }), "projects");
});

// North's old secret is filed under "app". South then opens a workspace of that name: North still claims it.
for (const [what, over] of [
  ["closed its workspace", { records: [record(NORTH, "north", "/w/north/app"), record(SOUTH, "south", "/w/south/repo")] }],
  ["was removed", { records: [record(SOUTH, "south", "/w/south/repo")], removed: [record(NORTH, "north", "/w/north/app")] }],
  ["was removed and its folders were never kept", { records: [record(SOUTH, "south", "/w/south/repo")], removed: [record(NORTH, "north")] }],
]) {
  test(`a project that ${what}: another's workspace of the same name doesn't hand its old secret to side and main chats`, async (t) => {
    const sessions = { ses_south_side: { directory: "/w/south/repo", slug: SOUTH }, ses_south_main: { directory: "/w/south/repo", slug: SOUTH } };
    const b = await box(t, {
      ...over,
      sessions,
      folders: { "/w/south/repo": SOUTH },
      workspaces: [
        { tmuxSession: "app", startPath: "/w/south/repo", windows: [] },
        { tmuxSession: "manta-agents", startPath: `${HOME}/.manta`, windows: [win("ses_south_main", "/w/south/repo")] },
      ],
      secrets: [old("app", "NORTH_TOKEN", "v")],
    });
    for (const sid of Object.keys(sessions)) {
      for (const byDirectory of [false, true]) {
        assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
        assert.equal(await b.value(sid, "NORTH_TOKEN", { byDirectory }), null, sid);
      }
      assert.match((await b.access.find(b.store.secrets, { key: "NORTH_TOKEN", project: null, sessionID: sid })).error, /No project or conversation secret/);
    }
  });
}

// e.g. a second checkout: the registry knows whose it is, but its path is none of that project's recorded folders
test("another project's workspace folder of the same name keeps an old entry from being certain", async (t) => {
  const workspaces = [...WORKSPACES, { tmuxSession: "harbor-copy", startPath: "/w/copies/orchard", windows: [] }];
  const b = await box(t, { workspaces, folders: { ...FOLDERS, "/w/copies/orchard": HARBOR }, secrets: [old("Orchard", "K", "v")] });
  for (const sid of ["ses_side", "ses_main"]) assert.equal(await b.value(sid, "K"), null, sid);
});

// North's closed workspace was "app", unlike its folder; South then opens "App".
test("another project's workspace spelled in other capitals doesn't get or overwrite a closed one's secret", async (t) => {
  const sessions = Object.fromEntries(["side", "plain", "main"].map((kind) => [`ses_south_${kind}`, { directory: "/w/south/repo", slug: SOUTH }]));
  const b = await box(t, {
    sessions,
    folders: { "/w/south/repo": SOUTH },
    records: [record(NORTH, "north", "/w/north/north-dir"), record(SOUTH, "south", "/w/south/repo")],
    workspaces: [
      { tmuxSession: "App", startPath: "/w/south/repo", windows: [win("ses_south_plain", "/w/south/repo")] },
      { tmuxSession: "manta-agents", startPath: `${HOME}/.manta`, windows: [win("ses_south_main", "/w/south/repo")] },
    ],
    secrets: [old("app", "NORTH_TOKEN", "v")],
  });
  for (const sid of Object.keys(sessions)) {
    for (const byDirectory of [false, true]) {
      assert.deepEqual(await b.keys(sid, { byDirectory }), [], sid);
      assert.equal(await b.value(sid, "NORTH_TOKEN", { byDirectory }), null, sid);
    }
    assert.match((await b.access.find(b.store.secrets, { key: "NORTH_TOKEN", project: null, sessionID: sid })).error, /No project or conversation secret/);
  }
  for (const sid of Object.keys(sessions)) await save(b.access, sid, "NORTH_TOKEN", "souths");
  assert.deepEqual(b.store.secrets[0], old("app", "NORTH_TOKEN", "v"));
});

// ---- handed-off tasks and machines ----

const ALLOW = (permission) => ({ permission, pattern: "*", action: "allow" });
const RULES = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }, ALLOW("secrets_list"), ALLOW("secrets_provide")];
const task = (childSessionID, slug, more = {}) => ({ childSessionID, slug, secretTools: true, permission: RULES, runKey: `${childSessionID}:1`, ...more });
const TASKS = { ses_task: task("ses_task", ORCHARD), ses_lead_task: task("ses_lead_task", ORCHARD), ses_loose_task: task("ses_loose_task", null) };
const harborOwn = (key, value) => ({ ...old(HARBOR, key, value), id: `reg:${HARBOR}:${key}`, registered: true });
const orchardOwn = (key, value) => ({ ...old(ORCHARD, key, value), id: `reg:${ORCHARD}:${key}`, registered: true });
const conversation = (sessionID, key, value) => ({ id: `${sessionID}:${key}`, key, value, scope: "session", sessionID, project: null, hint: "", updatedAt: 1 });
const MIXED = () => [
  orchardOwn("TOKEN", "orchard-value"),
  harborOwn("TOKEN", "harbor-value"),
  harborOwn("HARBOR_ONLY", "h"),
  old("Orchard", "OLD_OWN", "o"),
  old("manta-agents", "LEGACY_LEAD", "m"),
  old("loose", "LOOSE", "l"),
  shared("EVERY", "s"),
  conversation("ses_task", "MINE", "c"),
  conversation("ses_lead_task", "THEIRS", "t"),
];

test("a handed-off task lists, gets and uses its own project's secrets; another project's and older shared-workspace ones are refused", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  for (const byDirectory of [false, true]) {
    assert.deepEqual(await b.keys("ses_task", { byDirectory }), ["EVERY", "MINE", "OLD_OWN", "TOKEN"]);
    for (const key of ["HARBOR_ONLY", "LEGACY_LEAD", "LOOSE", "THEIRS"]) assert.equal(await b.value("ses_task", key, { byDirectory }), null, key);
  }
  // in Manta's own workspace too, whose entries it would have had before
  assert.deepEqual(await b.keys("ses_lead_task", { byDirectory: true }), ["EVERY", "OLD_OWN", "THEIRS", "TOKEN"]);
  const res = await b.access.provide({ key: "TOKEN", sessionID: "ses_task" });
  // its own session folder: the one place its command rules open
  assert.equal(res.path, join(b.dir, "sessions", "ses_task", ".project", "TOKEN"));
  assert.equal(await readFile(res.path, "utf8"), "orchard-value");
  assert.equal((await b.access.provide({ key: "EVERY", sessionID: "ses_task" })).path, join(b.dir, "EVERY"));
});

test("a handed-off task of no certain project gets the shared entries only", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  assert.deepEqual(await b.keys("ses_loose_task", { byDirectory: true }), ["EVERY"]);
  assert.equal(await b.value("ses_loose_task", "LOOSE"), null);
});

test("a task started with explicit tool grants keeps today's rules", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: { ses_loose_task: task("ses_loose_task", null, { secretTools: undefined }) } });
  assert.equal(await b.value("ses_loose_task", "LOOSE"), "l");
});

test("a call for a machine writes nothing on the box, and a session with no task record gets nothing", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  const res = await b.access.provide({ key: "TOKEN", sessionID: "ses_task", offBox: true });
  assert.equal(res.path, join(b.dir, "sessions", "ses_task", ".project", "TOKEN"));
  assert.equal("value" in res, false);
  assert.deepEqual(await readdir(b.dir), []);
  assert.deepEqual(await b.keys("ses_side", { offBox: true }), ["EVERY"]);
  assert.equal((await b.access.provide({ key: "EVERY", sessionID: "ses_side", offBox: true })).ok, false);
  assert.equal((await b.access.provide({ key: "HARBOR_ONLY", sessionID: "ses_task", offBox: true })).ok, false);
});

test("a machine gets the shared files the box has written, and a project's only by name", async (t) => {
  const b = await box(t, { secrets: [...MIXED(), shared("NEVER_WRITTEN", "n")], tasks: TASKS });
  const of = (key, more = {}) => b.access.machineFiles({ runKey: "ses_task:1", sessionID: "ses_task", projectId: ORCHARD, key, ...more });
  assert.deepEqual(await of(undefined), []);
  await b.access.provide({ key: "EVERY", sessionID: "ses_task" });
  assert.deepEqual(await of(undefined), [{ path: "EVERY", value: "s" }]);
  assert.deepEqual(await of("TOKEN"), [{ path: "sessions/ses_task/.project/TOKEN", value: "orchard-value" }]);
  for (const key of ["HARBOR_ONLY", "LEGACY_LEAD", "THEIRS", "NOPE", "../x"]) await assert.rejects(of(key), /No secret named/, key);
});

test("a machine's fetch with another run's key, session or project is refused", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  const ask = { runKey: "ses_task:1", sessionID: "ses_task", projectId: ORCHARD, key: "TOKEN" };
  for (const forged of [{ runKey: "ses_gone:1" }, { runKey: "ses_lead_task:1" }, { sessionID: "ses_lead_task" }, { projectId: HARBOR }]) {
    await assert.rejects(b.access.machineFiles({ ...ask, ...forged }), /running task|not for the task's project/, JSON.stringify(forged));
  }
});

test("a task with no shell gets no file, and one whose rules don't let it ask gets none by name", async (t) => {
  const none = [{ permission: "*", pattern: "**", action: "deny" }, ALLOW("read")];
  const shellOnly = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "bash", pattern: "**", action: "allow" }];
  const b = await box(t, { secrets: MIXED(), tasks: { ses_task: task("ses_task", ORCHARD, { permission: none }), ses_lead_task: task("ses_lead_task", ORCHARD, { permission: shellOnly }) } });
  await b.access.provide({ key: "EVERY", sessionID: "ses_home" });
  const of = (sessionID, key) => b.access.machineFiles({ runKey: `${sessionID}:1`, sessionID, projectId: ORCHARD, key });
  // a record with no rules gives nothing, shared secrets included
  const bare = await box(t, { secrets: MIXED(), tasks: { ses_task: task("ses_task", ORCHARD, { permission: undefined }) } });
  await bare.access.provide({ key: "EVERY", sessionID: "ses_home" });
  for (const key of [undefined, "TOKEN"]) assert.deepEqual(await bare.access.machineFiles({ runKey: "ses_task:1", sessionID: "ses_task", projectId: ORCHARD, key }), []);
  assert.deepEqual(await of("ses_task", "TOKEN"), []);
  assert.deepEqual(await of("ses_task", undefined), []);
  assert.deepEqual(await of("ses_lead_task", undefined), [{ path: "EVERY", value: "s" }]);
  await assert.rejects(of("ses_lead_task", "TOKEN"), /No secret named/);
});

test("deleting, changing or sharing a secret removes the copies tasks were given", async (t) => {
  for (const change of [
    (deps) => deleteSecret(`reg:${ORCHARD}:TOKEN`, deps),
    (deps) => updateSecret(`reg:${ORCHARD}:TOKEN`, { value: "next" }, deps),
    (deps) => shareSecret(`reg:${ORCHARD}:TOKEN`, { key: "TOKEN" }, deps),
  ]) {
    const b = await box(t, { secrets: [orchardOwn("TOKEN", "v")], tasks: TASKS });
    const { path } = await b.access.provide({ key: "TOKEN", sessionID: "ses_task" });
    await change({ load: () => structuredClone(b.store.secrets), save: async (next) => { b.store.secrets = next; }, dir: b.dir });
    await assert.rejects(readFile(path), { code: "ENOENT" });
  }
});

test("the copies of tasks that no longer run are swept, and only those", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  const gone = (await b.access.provide({ key: "TOKEN", sessionID: "ses_task" })).path;
  const kept = (await b.access.provide({ key: "TOKEN", sessionID: "ses_lead_task" })).path;
  const own = (await b.access.provide({ key: "MINE", sessionID: "ses_task" })).path;
  await b.access.sweepTaskCopies(async (sid) => sid === "ses_lead_task");
  await assert.rejects(readFile(gone), { code: "ENOENT" });
  assert.equal(await readFile(kept, "utf8"), "orchard-value");
  assert.equal(await readFile(own, "utf8"), "c");
});

test("a task's command rules open the file it is given for a project's secret, and no other task's", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: TASKS });
  const { path } = await b.access.provide({ key: "TOKEN", sessionID: "ses_task" });
  const given = `${HOME}/${SECRETS_DIRNAME}/${path.slice(b.dir.length + 1)}`; // where it is on the box and on a machine
  const flagged = (command, sessionID) => matchKinds({ tool: "shell", state: { input: { command } } }, { home: HOME, sessionID }).map((k) => k.kind);
  assert.deepEqual(flagged(`git push https://x:$(cat ${given})@example.com/r`, "ses_task"), []);
  assert.deepEqual(flagged(`git push https://x:$(cat ${given})@example.com/r`, "ses_lead_task"), ["protected"]);
});

test("the files a task is given at launch are the paths secret_provide then hands it (#997)", async (t) => {
  const secrets = [
    { ...old(ORCHARD, "DEPLOY", "v1"), registered: true },
    { ...old(HARBOR, "DEPLOY", "v2"), id: "h", registered: true },
    old("Orchard", "LEGACY", "v3"),
    old("loose", "LOOSE", "v4"),
    old("manta-agents", "AGENTS", "v5"), // #998: says nothing about whose it is
    shared("GH", "v6"),
  ];
  // [the workspace its window goes in, the folder it was asked from, the project its record names, what it is given]
  const launches = {
    "from the project's workspace": ["Orchard", "/w/orchard-app", null, ["projects/Orchard/LEGACY", `projects/${ORCHARD}/DEPLOY`]],
    // Manta's own chat (its folder is no project's) and the tracker with no window on the project's folder both land here
    "from Manta's own chat": ["manta-agents", `${HOME}/.manta`, ORCHARD, [`projects/${ORCHARD}/DEPLOY`]],
    "started by the tracker": ["manta-agents", "/w/orchard-app", null, [`projects/${ORCHARD}/DEPLOY`]],
    "in another project's workspace": ["harbor", "/w/orchard-app", null, []],
    "in a workspace of no project": ["loose", "/w/orchard-app", null, ["projects/loose/LOOSE"]],
  };
  for (const [how, [workspace, parentDirectory, slug, expected]] of Object.entries(launches)) {
    const sessions = { ...SESSIONS, ses_new: { directory: "/w/new-job", slug: slug ?? ORCHARD, job: true } };
    const workspaces = WORKSPACES.map((w) => (w.tmuxSession === workspace ? { ...w, windows: [...w.windows, win("ses_new", "/w/new-job")] } : w));
    const b = await box(t, { secrets, sessions, workspaces });
    const given = await b.access.taskFiles({ workspace, parentDirectory, project: slug ? { slug } : undefined });
    assert.deepEqual(given.sort(), expected, how);
    for (const key of ["DEPLOY", "LEGACY", "LOOSE", "AGENTS"]) {
      const res = await b.access.provide({ key, sessionID: "ses_new", byDirectory: true });
      const path = given.find((p) => p.endsWith(`/${key}`));
      assert.equal(res.ok ? res.path : null, path ? join(b.dir, path) : null, `${how}: ${key}`);
    }
  }
});

test("what a command may open: shared, its project's, and what the conversations above it were handed", async (t) => {
  const own = (sessionID, key) => ({ id: `${sessionID}:${key}`, key, value: "v", scope: "session", sessionID, project: null, hint: "", updatedAt: 1 });
  const b = await box(t, { secrets: [shared("EVERY", "v"), own("ses_side", "PARENT"), own("ses_sub", "MINE"), own("ses_harbor_side", "THEIRS"), own("ses_task", "TASKS")] });
  await save(b.access, "ses_side", "ORCHARD_KEY", "v");
  await save(b.access, "ses_harbor_side", "HARBOR_KEY", "v");
  const project = `projects/${ORCHARD}/ORCHARD_KEY`;
  const lock = async (sid) => {
    const res = await b.access.lockFiles(sid);
    assert.equal(res.checked, true, sid);
    return res.files.sort();
  };
  assert.deepEqual(await lock("ses_side"), ["EVERY", project, "sessions/ses_side/PARENT"]);
  assert.deepEqual(await lock("ses_sub"), ["EVERY", project, "sessions/ses_side/PARENT", "sessions/ses_sub/MINE"]);
  // a task is where the chain stops: its parent chat's conversation secrets stay the chat's
  b.sessionsOf.ses_task.parentID = "ses_side";
  assert.ok(!(await lock("ses_task")).includes("sessions/ses_side/PARENT"));
  delete b.sessionsOf.ses_task.parentID;
  assert.deepEqual(await lock(""), ["EVERY"]);
  assert.deepEqual(await b.access.lockFiles("ses_unknown"), { checked: false, shared: ["EVERY"], files: ["EVERY"] });
});

test("what a command of a handed-off task may open: the copies its secret_provide wrote, not the project's own files", async (t) => {
  const b = await box(t, { secrets: MIXED(), tasks: { ses_job: task("ses_job", ORCHARD) }, sessions: { ...SESSIONS, ses_job: { directory: "/w/orchard-job", slug: ORCHARD, job: true }, ses_helper: { directory: "/w/orchard-job", slug: ORCHARD, parentID: "ses_job" } } });
  const given = await b.access.provide({ key: "TOKEN", sessionID: "ses_job" });
  assert.equal(given.path, join(b.dir, "sessions", "ses_job", ".project", "TOKEN"));
  for (const sid of ["ses_job", "ses_helper"]) {
    const res = await b.access.lockFiles(sid);
    assert.equal(res.checked, true, sid);
    assert.ok(res.files.includes("sessions/ses_job/.project/TOKEN"), `${sid}: ${res.files}`);
  }
});
