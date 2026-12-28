import { test } from "node:test";
import assert from "node:assert/strict";
import { containerSlugs, createContainerCheck, projectPaths, projectChatCandidate } from "./container.mjs";

const folder = (slug, path) => ({ slug, canonicalId: `path:${path}`, paths: [path] });
const repo = (slug, path) => ({ slug, canonicalId: `github.com/x/${slug}`, paths: [path] });

test("a registered folder holding another registered project is a container; the project inside it is not", () => {
  const set = containerSlugs([folder("code", "/home/u/code"), repo("app", "/home/u/code/app"), repo("lonely", "/home/u/lonely")]);
  assert.deepEqual([...set], ["code"]);
});

test("a project with no project inside it is unaffected, and a sibling whose name only starts the same way is not inside it", () => {
  assert.equal(containerSlugs([repo("app", "/home/u/app"), repo("app-2", "/home/u/app-2"), repo("other", "/home/u/other")]).size, 0);
});

test("the same folder registered twice is not 'strictly inside'; a trailing slash changes nothing", () => {
  assert.equal(containerSlugs([folder("a", "/w/x"), repo("b", "/w/x/")]).size, 0);
  assert.deepEqual([...containerSlugs([folder("a", "/w/x/"), repo("b", "/w/x/y")])], ["a"]);
});

test("a path: canonical id counts as a path of its project, and recorded paths of a repo count too", () => {
  assert.deepEqual(projectPaths({ canonicalId: "path:/w/x", paths: ["/w/y"] }).sort(), ["/w/x", "/w/y"]);
  assert.deepEqual([...containerSlugs([{ slug: "p", canonicalId: "path:/w/x", paths: [] }, { slug: "q", canonicalId: "github.com/x/q", paths: ["/w/x/q"] }])], ["p"]);
});

test("the registry is read at most once a minute, even by concurrent callers; a failed read throws and is retried", async () => {
  let reads = 0;
  let t = 1000;
  let fail = true;
  const check = createContainerCheck({ list: async () => { reads++; if (fail) throw new Error("registry unreadable"); return [folder("code", "/c"), repo("app", "/c/app")]; }, now: () => t });
  await assert.rejects(check.slugs(), /registry unreadable/);
  fail = false;
  const [a, b] = await Promise.all([check.isContainer("code"), check.isContainer("app")]);
  assert.deepEqual([a, b], [true, false]);
  assert.equal(reads, 2, "the second read was shared by both callers");
  t += 59_000;
  await check.isContainer("code");
  assert.equal(reads, 2);
  t += 2_000;
  await check.isContainer("code");
  assert.equal(reads, 3);
});

test("only an ordinary chat in a registered project can be the project chat: not a task, a routine run, an agent's or Manta's own chat, the tracker's, or a workspace root's", async () => {
  const roots = ["ok", "job", "run", "home", "lead", "tracker", "outside"].map((sessionId) => ({ sessionId, role: sessionId === "job" ? "job" : "chat" }));
  const folders = { home: "/a/dev/home", lead: "/a/manta/home" };
  const d = {
    roots: () => roots,
    isRoutineRun: async (sid) => sid === "run",
    projectOfTrackerSession: (sid) => (sid === "tracker" ? "app" : null), // as the tracker engine answers
    agentHomes: async () => ({ roots: ["/a"], leads: ["manta"] }),
    directoryOf: async (sid) => folders[sid] ?? `/code/${sid}`,
    projectOfFolder: async (dir) => (dir === "/code/outside" ? null : { slug: "app" }),
    check: { isContainer: async () => false },
  };
  assert.deepEqual(await projectChatCandidate("ok", d), { slug: "app" });
  for (const sid of ["job", "run", "home", "lead", "tracker", "outside"]) assert.equal(await projectChatCandidate(sid, d), null, sid);
  assert.equal(await projectChatCandidate("new", d), undefined);
});
