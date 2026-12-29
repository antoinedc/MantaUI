#!/usr/bin/env node
// A chat whose folder was deleted can still hand off work (src/server/parentFolder.mjs). On the REAL pinned OpenCode V2 binary: the chat's
// worktree is deleted, OpenCode refuses a child under it, then the box's own launch (delegate.startJob) moves the chat to the project's main
// folder, creates the child, and the child runs. The chat's history is still there. No API spend (mock-anthropic.mjs plays the model).
//
//   node scripts/opencode-v2/parent-folder.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) is never contacted.

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheck } from "./e2e-check.mjs";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const scratch = await realpath(await mkdtemp(join(tmpdir(), "manta-parent-folder-")));
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }); // before HOME moves: it is cached under it
process.env.HOME = join(scratch, "home");
process.env.MANTA_STATE_HOME = join(scratch, "state"); // before the server modules: they resolve the state folder at import
const oc = await import("../../src/server/opencode.mjs");
const { startJob } = await import("../../src/server/delegate.mjs");
const { createKnowledgeEngine } = await import("../../src/server/knowledge/engine.mjs");
const { execGitRunner, fakeBackgroundBudget } = await import("../../src/server/knowledge/testHelpers.mjs");
const { createAgentsEngine } = await import("../../src/server/agents.mjs");

const { results, check } = createCheck({ max: 900 });
const mock = await startMockAnthropic({ decideFn: () => ({ kind: "text", text: "done" }) });
let sb;
let knowledge;
let unsubscribe;
try {
  const main = join(scratch, "work", "app");
  const gone = join(scratch, "work", "app-debug");
  await mkdir(main, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("worktree", "add", "-q", "-b", "debug", gone);

  sb = await startSandbox({
    binary,
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);

  // the real project registry and record of where a chat started, fed from the server's own events
  knowledge = createKnowledgeEngine({
    backgroundBudget: fakeBackgroundBudget(),
    dir: join(scratch, "knowledge"),
    git: execGitRunner(join(scratch, "knowledge")),
    config: { get: async () => ({ knowledge: { enabled: false } }), update: async () => {} },
    getSession: async (id) => (await oc.readSession(id)).session ?? null,
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
    secretValues: () => [],
    fireNotify: async () => {},
    maintenanceMs: 3_600_000,
    listSessionsPage: async () => [],
    log: () => {},
  });
  await knowledge.start();
  const home = join(scratch, "home");
  await mkdir(join(home, ".manta", "agents"), { recursive: true });
  const agents = createAgentsEngine({ root: join(home, ".manta", "agents"), home, oc, delegate: { loadRecordsStrict: async () => [] }, tmux: {}, registry: knowledge.registry, chatOrigin: knowledge.chatOrigin });
  unsubscribe = oc.subscribeEvents((ev) => void knowledge.observeRaw(ev));

  const api = sandboxApi(sb);
  const turn = async (id, text) => {
    await api("POST", `/api/session/${id}/prompt`, { text });
    await api("POST", `/api/experimental/session/${id}/wait`);
  };
  const texts = async (id) => (await oc.listRawTimeline(id)).filter((m) => m.type === "user" || m.type === "assistant").map((m) => m.text ?? m.content?.[0]?.text);
  const folderOf = async (id) => (await oc.readSession(id)).session?.directory;

  const parent = (await oc.createSession({ directory: gone, agent: "build", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, title: "parent", permissions: [{ action: "*", resource: "*", effect: "allow" }] })).id;
  await turn(parent, "hello");
  const project = (await knowledge.registry.lookup(main))?.slug;
  check("the chat in the worktree is recorded on its project", !!project && (await knowledge.chatOrigin(parent, gone)).slug === project, String(project));
  await rm(gone, { recursive: true, force: true });
  const refused = await oc.createSession({ directory: main, parentID: parent, title: "probe" }).then(() => null, (e) => e.message);
  check("OpenCode refuses a child under the chat whose folder is gone", /no longer exists/.test(refused ?? ""), String(refused));

  const jobs = [];
  const res = await startJob(
    { prompt: "Say done", model: "anthropic/claude-haiku-4-5", name: "handed off", parentSessionID: parent, parentDirectory: main },
    {
      load: async () => jobs.map((j) => ({ ...j })),
      save: async (next) => void jobs.splice(0, jobs.length, ...next.map((j) => ({ ...j }))),
      publish: () => {},
      listProjects: async () => [{ tmuxSession: "app", defaultCwd: main, windows: [{ index: 0, opencodeSessionId: parent, paneCurrentPath: gone }] }],
      newWindow: async () => ({ windowIndex: 1 }),
      createChildSession: (input) => oc.createSession(input),
      moveSession: (sid, directory) => oc.moveSession(sid, directory),
      sendChildPrompt: (input) => oc.sendPrompt(input),
      readSession: (sid) => oc.readSession(sid),
      listActiveIds: () => oc.listActiveSessionIds(),
      // as src/server/index.mjs wires them
      parentFolders: {
        chatProjectOf: async (sid, dir) => { const at = await knowledge.chatOrigin(sid, dir); return at?.slug && at.canonicalId !== "box" ? at.slug : null; },
        projectOf: async (dir) => (await knowledge.registry.lookup(dir))?.slug ?? null,
        projectFolders: (slug) => agents.registeredFoldersOf(slug),
      },
    },
  );
  check("the handed-off task starts", res.ok === true && !res.uncertain, JSON.stringify(res));
  check("the chat now sits in the project's main folder", (await folderOf(parent)) === main, String(await folderOf(parent)));
  const child = res.job?.childSessionID;
  if (child) await api("POST", `/api/experimental/session/${child}/wait`);
  const childTexts = child ? await texts(child) : [];
  check("the child ran and answered", childTexts.at(-1) === "done", JSON.stringify(childTexts).slice(0, 300));
  const before = await texts(parent);
  check("the chat's history is intact", before[0] === "hello" && before[1] === "done", JSON.stringify(before));
  await turn(parent, "again");
  check("and the chat answers again", (await texts(parent)).slice(-2).join() === "again,done", JSON.stringify(await texts(parent)));
} finally {
  unsubscribe?.();
  await knowledge?.stop();
  await mock.close();
  await sb?.stop();
  await rm(scratch, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} FAILED` : `\nall ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
