#!/usr/bin/env node
// A chat's project is where it STARTED (src/server/projectScope.mjs): moving it with OpenCode's own `session.move` gives it no other
// project. On the REAL pinned OpenCode V2 binary: a scripted stand-in plays the model and calls the real move tool from `execute`; the
// box side is the real project registry, the real record of where a chat started (fed from the server's real event stream) and the real
// checks of the agents engine. No API spend.
//
//   node scripts/opencode-v2/session-move-scope.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) is never contacted.

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const scratch = await realpath(await mkdtemp(join(tmpdir(), "manta-move-scope-")));
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }); // before HOME moves: it is cached under it
process.env.HOME = join(scratch, "home"); // "the home folder" of this run: a throwaway one, never the box's
process.env.MANTA_STATE_HOME = join(scratch, "state"); // before the server modules: they resolve the state folder at import
const oc = await import("../../src/server/opencode.mjs");
const { createKnowledgeEngine } = await import("../../src/server/knowledge/engine.mjs");
const { execGitRunner, fakeBackgroundBudget } = await import("../../src/server/knowledge/testHelpers.mjs");
const { createAgentsEngine } = await import("../../src/server/agents.mjs");
const { movedRefusal } = await import("../../src/server/projectScope.mjs");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};

async function repo(name, remote) {
  const path = join(scratch, "work", name);
  await mkdir(path, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", path, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("remote", "add", "origin", remote);
  return { path, git };
}

// the scripted model: "RUNCODE <js>" calls `execute` with that code once; anything else is just answered
const decideFn = (body) => {
  const last = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
  const content = Array.isArray(last?.content) ? last.content : [{ type: "text", text: last?.content ?? "" }];
  if (content.some((c) => c.type === "tool_result")) return { kind: "text", text: "done" };
  const m = /RUNCODE ([\s\S]*)/.exec(content.filter((c) => c.type === "text").map((c) => c.text).join("\n"));
  return m && (body.tools ?? []).some((t) => t.name === "execute") ? { kind: "tool", name: "execute", input: { code: m[1].trim() } } : { kind: "text", text: "done" };
};

const mock = await startMockAnthropic({ decideFn });
let sb;
let knowledge;
let unsubscribe;
try {
  sb = await startSandbox({
    binary,
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);

  const ronda = await repo("ronda", "git@github.com:acme/ronda.git");
  const mantaui = await repo("mantaui", "git@github.com:acme/mantaui.git");
  const worktree = join(scratch, "work", "ronda-fix");
  ronda.git("worktree", "add", "-q", "-b", "fix", worktree);
  const plain = join(scratch, "plain");
  const home = join(scratch, "home");
  await mkdir(plain, { recursive: true });
  await mkdir(join(home, ".manta", "agents"), { recursive: true });

  const getSession = async (id) => {
    const r = await oc.readSession(id);
    return r.state === "found" ? r.session : null;
  };
  knowledge = createKnowledgeEngine({
    backgroundBudget: fakeBackgroundBudget(),
    dir: join(scratch, "knowledge"),
    git: execGitRunner(join(scratch, "knowledge")),
    config: { get: async () => ({ knowledge: { enabled: false } }), update: async () => {} }, // the record is kept with the layer off too
    getSession,
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
    secretValues: () => [],
    fireNotify: async () => {},
    maintenanceMs: 3_600_000,
    listSessionsPage: async () => [],
    log: () => {},
  });
  await knowledge.start();
  const registry = knowledge.registry;
  const RONDA = (await registry.identify(ronda.path)).slug;
  const MANTAUI = (await registry.identify(mantaui.path)).slug;

  const agents = createAgentsEngine({
    root: join(home, ".manta", "agents"),
    home,
    oc,
    delegate: { loadRecordsStrict: async () => [] },
    tmux: {},
    registry,
    chatOrigin: knowledge.chatOrigin,
  });

  const seen = [];
  unsubscribe = oc.subscribeEvents((ev) => {
    seen.push(ev);
    void knowledge.observeRaw(ev);
  });

  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const chat = async () => (await oc.createSession({ directory: ronda.path, agent: "build", model, title: "move-scope", permissions: [{ action: "*", resource: "*", effect: "allow" }] })).id;
  const turn = async (id, text) => {
    await api("POST", `/api/session/${id}/prompt`, { text });
    await Promise.race([api("POST", `/api/experimental/session/${id}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), 90_000))]);
  };
  const folderOf = async (id) => (await getSession(id))?.directory;
  /** The model calls the real move tool; returns once OpenCode has stored the new folder. */
  const move = async (id, to) => {
    await turn(id, `RUNCODE return await tools.opencode.session.move({ directory: ${JSON.stringify(to)} })`);
    for (let i = 0; i < 100 && (await folderOf(id)) !== to; i++) await new Promise((r) => setTimeout(r, 100));
    if ((await folderOf(id)) !== to) {
      const part = JSON.stringify(mock.requests.at(-1)?.body?.messages?.slice(-2));
      throw new Error(`session.move did not move the chat to ${to}: ${part?.slice(0, 700)}`);
    }
  };
  const repositoryAllowed = async (sessionID, repoName) => !(await agents.forgeRulesScope({ sessionID, repo: `github.com/acme/${repoName}` })).error;
  const refusals = async (id) => ({
    delegate: await agents.delegateScopeRefusal(id),
    routine: await agents.routineScopeRefusal({ sessionID: id, directory: mantaui.path, done: "scheduled" }),
    forge: (await agents.forgeRulesScope({ sessionID: id, repo: "github.com/acme/mantaui" })).error ?? null,
  });
  const allMoved = (r) => Object.values(r).every((v) => v === movedRefusal("ronda"));

  const id = await chat();
  await turn(id, "hello");
  check("the chat starts in Ronda: its own repository is allowed, MantaUI's is not", (await repositoryAllowed(id, "ronda")) && !(await repositoryAllowed(id, "mantaui")));
  check("the server's events reached the box's record", seen.some((e) => e.type === "session.created") && seen.some((e) => e.type === "session.execution.started"), [...new Set(seen.map((e) => e.type))].join());

  await move(id, worktree);
  check("moved to a worktree of Ronda: nothing changes", (await repositoryAllowed(id, "ronda")) && (await agents.delegateScopeRefusal(id)) === null, JSON.stringify(await refusals(id)));

  for (const [where, to] of [["another project", mantaui.path], ["a plain folder", plain], ["the home folder", home]]) {
    await move(id, to);
    const r = await refusals(id);
    check(`moved to ${where} with session.move: still held to Ronda, nothing changes`, allMoved(r) && !(await repositoryAllowed(id, "ronda")), JSON.stringify(r));
  }

  await move(id, mantaui.path);
  const next = (await oc.createSession({ directory: mantaui.path, agent: "build", model, title: "successor" })).id;
  await knowledge.inheritChatOrigin(id, next, mantaui.path);
  await turn(next, "hello");
  check("the fresh chat that replaces the moved one inherits Ronda", allMoved(await refusals(next)), JSON.stringify(await refusals(next)));

  await move(id, ronda.path);
  check("moved back, the chat works on Ronda again", (await repositoryAllowed(id, "ronda")) && (await agents.delegateScopeRefusal(id)) === null);
  check("the projects are two", RONDA !== MANTAUI);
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
