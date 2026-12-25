// Area: projects, sidebar and topology. What the sidebar is built from (tmux:list / sync:snapshot / window status), and the actions on
// it: new project, new chat, rename, select, close, materialize. Mutations work on a throwaway project "gamma" made by the case.
//
// v3 turns the tmux windows into coordinator records; the shapes below (project → windows → opencodeSessionId, the sync cursor) are
// what the apps keep reading.

import { fixture, sleep } from "./_kit.mjs";

export const cases = [
  {
    id: "projects-read",
    area: "projects",
    title: "the sidebar's reads: project list, sync snapshot, window status, config",
    surfaces: [
      "rpc:tmux:list", "rpc:sync:snapshot", "rpc:sessions:window-status", "rpc:config:get", "rpc:sessions:propose-name", "rpc:sessions:close-preview", "rpc:tmux:restore-preview",
      "rpc:tmux:config-status", "rpc:projects:start-target", "event:status",
    ],
    async run(ctx) {
      await fixture(ctx);
      const list = await ctx.rpc("tmux:list", [], { name: "the project list", volatile: ["body.result[].startPath"] });
      const alpha = list.result.find((p) => p.tmuxSession === "alpha");
      ctx.expect(alpha && alpha.windows.length >= 2 && alpha.windows.every((w) => typeof w.opencodeSessionId === "string"), "alpha has its chats, each bound to an opencode session");
      ctx.expect(list.result.find((p) => p.tmuxSession === "beta"), "beta is listed");
      await ctx.http("GET", "/api/projects", { name: "GET /api/projects", mode: "schema" });
      await ctx.rpc("sync:snapshot", [{}], { name: "full sync snapshot", mode: "schema" });
      const snap = (await ctx.client.rpc("sync:snapshot", {})).body.result;
      await ctx.rpc("sync:snapshot", [{ sinceSeq: snap.seq, sinceGen: snap.gen }], { name: "sync delta since the cursor (nothing changed)", mode: "schema" });
      await ctx.rpc("sessions:window-status", [], { name: "status of every chat", mode: "schema" });
      await ctx.rpc("config:get", [], { name: "the box config", mode: "schema" });
      await ctx.rpc("sessions:propose-name", [{ kind: "project", hint: "gamma" }], { name: "propose a project name" });
      await ctx.rpc("sessions:propose-name", [{ kind: "project", hint: "alpha" }], { name: "propose a name that is taken" });
      await ctx.rpc("projects:start-target", [{ directory: ctx.fixture.projects.beta }], { name: "which project a folder is, and its workspace", mode: "schema" });
      await ctx.rpc("sessions:close-preview", [{ project: "alpha", windowIndex: 0 }], { name: "preview closing a chat", mode: "schema" });
      await ctx.rpc("tmux:restore-preview", [], { name: "preview restoring the topology", mode: "schema" });
      await ctx.rpc("tmux:config-status", [], { name: "tmux config status", mode: "schema" });
      const ev = ctx.client.events({ kinds: ["sync", "status", "sessions.nesting"] });
      await ev.opened();
      await ctx.until(() => ev.frames.some((f) => f.kind === "runningSet" || f.kind === "status" || f.kind === "sync"), { what: "a first frame", timeoutMs: 10_000 });
      await sleep(2500);
      ctx.observeEvents("the sidebar's live frames at connect", ["event:status"], ev.frames, { chain: [], only: (k) => ["runningSet", "status"].includes(k) });
      ev.close();
    },
  },
  {
    id: "projects-mutate",
    area: "projects",
    title: "new project, new chat, rename chat and project, select, close (preview then close), materialize, config update",
    surfaces: [
      "rpc:tmux:new-session", "rpc:tmux:new-window", "rpc:tmux:rename-window", "rpc:tmux:rename-session", "rpc:tmux:select-window", "rpc:tmux:kill-window", "rpc:tmux:kill-session",
      "rpc:sessions:close", "rpc:sessions:materialize", "rpc:project:meta:delete", "rpc:config:update", "rpc:tmux:restore-topology", "event:sync", "event:sessions.nesting", "rpc:tmux:setup-config", "rpc:tmux:restore-config", "rpc:accounts:session-seat",
    ],
    async run(ctx) {
      await fixture(ctx);
      const dir = ctx.fixture.projects.beta;
      const ev = ctx.client.events({ kinds: ["sync", "status", "sessions.nesting"] });
      await ev.opened();
      const made = await ctx.rpc("tmux:new-session", [{ nameHint: "gamma", cwd: dir, windowName: "First", chatMode: true }], { name: "new project (the box picks the name)", volatile: ["body.result.projects"], mode: "exact" });
      ctx.expect(made.status === 200 && made.result?.name && /^ses_/.test(made.result.sessionId), `new-session answered ${JSON.stringify(made.body)?.slice(0, 300)}`);
      const gamma = made.result.name;
      ctx.alias("ses", made.result.sessionId, `${gamma}/First`);
      const second = await ctx.rpc("tmux:new-window", [{ sessionName: gamma, windowName: "Second", cwd: dir, chatMode: true }], { name: "new chat in a project", volatile: ["body.result.projects"] });
      ctx.expect(second.status === 200 && second.result.windowIndex === 1, "the second chat is window 1");
      ctx.alias("ses", second.result.sessionId, `${gamma}/Second`);
      await ctx.rpc("tmux:rename-window", [{ sessionName: gamma, windowIndex: 1, newName: "Renamed" }], { name: "rename a chat", mode: "schema" });
      await ctx.rpc("tmux:rename-window", [{ sessionName: gamma, windowIndex: 1, newName: "bad:name" }], { name: "rename a chat to an invalid name", mode: "exact" });
      await ctx.rpc("tmux:select-window", [{ sessionName: gamma, windowIndex: 0 }], { name: "select a chat", mode: "status" });
      await ctx.rpc("accounts:session-seat", [{ sessionId: made.result.sessionId }], { name: "which seat serves a chat", mode: "schema" });
      const renamed = await ctx.rpc("tmux:rename-session", [{ oldName: gamma, newName: "gamma-renamed", returnName: true }], { name: "rename a project", mode: "schema" });
      ctx.expect(renamed.result?.name === "gamma-renamed", `rename-session returns the final name, got ${JSON.stringify(renamed.body)?.slice(0, 200)}`);
      const mat = await ctx.rpc("sessions:materialize", [{ sessionId: second.result.sessionId }], { name: "open a conversation that already has a window", mode: "schema" });
      ctx.expect(mat.status === 200, "materialize answers");
      const prev = await ctx.rpc("sessions:close-preview", [{ project: "gamma-renamed", windowIndex: 1 }], { name: "preview closing a chat", mode: "schema" });
      ctx.expect(prev.result?.confirmLabel, "the close preview words the confirmation");
      await ctx.rpc("sessions:close", [{ project: "gamma-renamed", windowIndex: 1 }], { name: "close a chat", mode: "schema" });
      await ctx.rpc("tmux:kill-window", [{ sessionName: "gamma-renamed", windowIndex: 99 }], { name: "kill a window that does not exist", mode: "status" });
      await ctx.rpc("config:update", [{ worktreePerSession: true }], { name: "change a config option", mode: "schema" });
      await ctx.rpc("config:update", [{ worktreePerSession: false }], { name: "change it back", mode: "schema" });
      await ctx.rpc("tmux:restore-topology", [], { name: "restore the topology", mode: "status" });
      await ctx.rpc("tmux:kill-session", ["gamma-renamed"], { name: "kill a project", mode: "schema" });
      await ctx.rpc("project:meta:delete", ["gamma-renamed"], { name: "forget the project's metadata", mode: "schema" });
      await ctx.rpc("tmux:setup-config", [], { name: "write the managed tmux config", mode: "status" });
      await ctx.rpc("tmux:restore-config", [], { name: "restore the tmux config", mode: "status" });
      await sleep(1500);
      ctx.observeEvents("the sidebar's live frames while projects change", ["event:sync", "event:sessions.nesting"], ev.frames, { chain: [], only: (k) => ["sync", "status", "sessions.nesting"].includes(k) });
      ctx.expect(ev.frames.filter((f) => f.kind === "sync").length >= 2, "sync deltas are published as projects change");
      ev.close();
    },
  },
];
