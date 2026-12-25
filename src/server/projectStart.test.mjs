import test from "node:test";
import assert from "node:assert/strict";
import { createProjectStart, UNKNOWN_PROJECT, COULD_NOT_CHECK } from "./projectStart.mjs";

const record = { slug: "web", displayName: "web", canonicalId: "github.com/a/web", aliases: [], paths: ["/code/web"] };
const session = (name, dir) => ({ tmuxSession: name, startPath: dir, windows: [{ owner: "user", paneCurrentPath: dir }] });
// the registry has no write method here: a read that tried to register would throw
function make({ sessions = [], chat = null, dirs = ["/code/web", "/code/web/src", "/code/other"], folders = ["/code/web"], sidebar = [{ slug: "web", name: "Webapp" }], lookup } = {}) {
  return createProjectStart({
    registry: async () => ({
      get: async (s) => (s === "web" ? record : null),
      list: async () => [record],
      lookup: lookup ?? (async (d) => (d.startsWith("/code/web") ? { slug: "web" } : null)),
    }),
    sidebarProjects: async () => sidebar,
    sessions: async () => sessions,
    projectFolders: async () => folders,
    chatWorkspace: async () => chat,
    statFn: async (p) => { if (!dirs.includes(p)) throw new Error("ENOENT"); return { isDirectory: () => true }; },
    warn: () => {},
  });
}
const web = { slug: "web", name: "Webapp" };

test("a project: its folder, and the workspace of its latest chat", async () => {
  const s = make({ chat: "web-2", sessions: [session("web", "/code/web")] });
  assert.deepEqual(await s.startTarget({ project: "web" }), { project: web, folder: "/code/web", tmuxSession: "web-2" });
});
test("no chat: any workspace open on it; none, or only the agents' space: create one", async () => {
  assert.equal((await make({ sessions: [session("web", "/code/web")] }).startTarget({ project: "web" })).tmuxSession, "web");
  assert.equal((await make({ sessions: [session("manta-agents", "/code/web")] }).startTarget({ project: "web" })).tmuxSession, null);
});
test("a folder of a project keeps the folder asked about; an unknown one is no project", async () => {
  const s = make({ sessions: [session("web", "/code/web")] });
  assert.deepEqual(await s.startTarget({ directory: "/code/web/src" }), { project: web, folder: "/code/web/src", tmuxSession: "web" });
  assert.deepEqual(await s.startTarget({ directory: "/code/other" }), { project: null, folder: "/code/other", tmuxSession: null });
});
test("a workspace in the home folder is no project of yours", async () => {
  const s = make({ sidebar: [], sessions: [session("main", "/code/other")], lookup: async () => ({ slug: "box-1", canonicalId: "box" }) });
  assert.equal((await s.startTarget({ directory: "/code/other" })).project, null);
});
test("a project set up a moment ago (open workspace, not in the sidebar yet) already counts", async () => {
  const s = make({ sidebar: [], sessions: [session("web", "/code/web")] });
  assert.equal((await s.startTarget({ directory: "/code/web" })).project.slug, "web");
});
test("sentences: unknown project, folder gone, failed check", async () => {
  await assert.rejects(make().startTarget({ project: "nope" }), { message: UNKNOWN_PROJECT });
  await assert.rejects(make({ folders: [], dirs: [] }).startTarget({ project: "web" }), { message: "Webapp has no folder on this box" });
  await assert.rejects(make({ folders: [] }).startTarget({ project: "web" }), { message: COULD_NOT_CHECK });
  await assert.rejects(make({ lookup: async () => { throw new Error("git timed out"); } }).startTarget({ directory: "/code/web" }), { message: COULD_NOT_CHECK });
});
test("repositories say which of your projects they are; an origin URL asks git nothing", async () => {
  const s = make({ lookup: async () => { throw new Error("no git expected"); } });
  const out = await s.withProjects({ repos: [{ path: "/x", originUrl: "git@github.com:a/web.git" }, { path: "/y", originUrl: "https://github.com/a/other" }] });
  assert.deepEqual(out.repos.map((r) => r.project), ["web", null]);
});
