// Unit tests for the shell-environment strip (docs/opencode-plugins-v2/manta/lib/shellEnv.ts + its registration in the manta plugin's
// index.ts; unattended-work spec step 1 / 4.E, docs/superpowers/specs/2026-12-17-unattended-work-reliability.md, AC-E1). Pure: no network,
// no opencode binary. The proof on the real pinned binary (a child `opencode run` cannot open the live store) is
// scripts/opencode-v2/shell-env.e2e.mjs.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskScratchDir } from "../../src/server/scratchRetention.mjs";
import { markTaskWorktree } from "../../src/server/worktreeLock.mjs";
import { loadManta } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("5c6d".repeat(8));
after(() => tree.cleanup());
const { stripShellEnv, registerShellEnvStrip, SHELL_ENV_STRIPPED } = await imp("lib/shellEnv.mjs");
const pluginDef = (await imp("index.mjs")).default;

/** What OpenCode hands `shell.hook("create.before")`: the whole spawn description, with the serve's own environment in `env`. */
const spawnOf = (env) => ({ command: "env", cwd: "/work/proj", shell: "/bin/bash", env });
const serveEnv = () => ({ PATH: "/usr/bin", HOME: "/home/dev", OPENCODE_DB: "/home/dev/.local/share/opencode/opencode-v2.db", OPENCODE_PASSWORD: "s3cret", OPENCODE_DISABLE_AUTOUPDATE: "1", TERM: "xterm-256color" });

/** A plugin context that records the hooks registered on `shell` and on `tool`. */
function ctxWith({ shellHook, logs } = {}) {
  const hooks = {};
  const ctx = {
    location: { directory: "/work/proj" },
    tool: { transform: async () => undefined },
    ...(shellHook === undefined ? { shell: { hook: async (name, fn) => void (hooks[name] = fn) } } : shellHook === null ? {} : { shell: { hook: shellHook } }),
  };
  return { ctx, hooks, logs };
}

describe("AC-E1: no shell inherits the serve's live database path or its password", () => {
  test("the two names are taken out of a shell's environment, in place; everything else is left", () => {
    const event = spawnOf(serveEnv());
    const removed = stripShellEnv(event);
    assert.deepEqual(removed.sort(), ["OPENCODE_DB", "OPENCODE_PASSWORD"]);
    assert.deepEqual(event.env, { PATH: "/usr/bin", HOME: "/home/dev", OPENCODE_DISABLE_AUTOUPDATE: "1", TERM: "xterm-256color" });
    assert.deepEqual([...SHELL_ENV_STRIPPED].sort(), ["OPENCODE_DB", "OPENCODE_PASSWORD"]);
  });

  test("an environment without them, or no environment at all, is left as it is", () => {
    const clean = spawnOf({ PATH: "/usr/bin" });
    assert.deepEqual(stripShellEnv(clean), []);
    assert.deepEqual(clean.env, { PATH: "/usr/bin" });
    assert.deepEqual(stripShellEnv(spawnOf(undefined)), []);
    assert.deepEqual(stripShellEnv(spawnOf(null)), []);
  });

  test("the real plugin registers a `create.before` hook on the shell service, and the hook strips the spawn it is given", async () => {
    const { ctx, hooks } = ctxWith();
    await pluginDef.setup(ctx);
    assert.equal(typeof hooks["create.before"], "function", "create.before is registered on ctx.shell");
    const event = spawnOf(serveEnv());
    await hooks["create.before"](event);
    assert.equal(event.env.OPENCODE_DB, undefined);
    assert.equal(event.env.OPENCODE_PASSWORD, undefined);
    assert.equal(event.env.PATH, "/usr/bin");
  });

  test("an instance with no shell hook says so loudly (agent shells would keep both variables) and still sets up", async () => {
    const lines = [];
    assert.equal(await registerShellEnvStrip({}, (l) => lines.push(l)), false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /shell_env_strip_unavailable/);
    assert.match(lines[0], /OPENCODE_DB/);
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => void logged.push(a.join(" "));
    try {
      await pluginDef.setup(ctxWith({ shellHook: null }).ctx);
    } finally {
      console.log = realLog;
    }
    assert.ok(logged.some((l) => /shell_env_strip_unavailable/.test(l)), "the plugin entry logs it too");
  });

  test("a registration that throws is logged as an error and does not take the plugin's tools down", async () => {
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => void logged.push(a.join(" "));
    let transformed = false;
    try {
      const { ctx } = ctxWith({ shellHook: async () => { throw new Error("no such hook"); } });
      ctx.tool.transform = async () => void (transformed = true);
      await pluginDef.setup(ctx);
    } finally {
      console.log = realLog;
    }
    assert.ok(logged.some((l) => /shell_env_strip_error no such hook/.test(l)), logged.join("\n"));
    assert.ok(transformed, "the tools were still registered");
  });
});

describe("B3: a task's commands use the task's own temp folder", () => {
  async function repoWithTask(t) {
    const base = await realpath(await mkdtemp(join(tmpdir(), "manta-shell-scratch-")));
    const repo = join(base, "repo");
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", repo, ...a], { stdio: "pipe" });
    await mkdir(repo);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const worktrees = [join(base, "repo-task"), join(base, "repo-other-task"), join(base, "repo-mine")];
    worktrees.forEach((w, i) => git("worktree", "add", "-q", "-b", `b${i}`, w));
    await markTaskWorktree(worktrees[0], "job_one");
    await markTaskWorktree(worktrees[1], "job_two");
    const made = worktrees.map((w) => taskScratchDir(w));
    t.after(async () => {
      for (const d of [base, ...made]) await rm(d, { recursive: true, force: true });
    });
    const { ctx, hooks } = ctxWith();
    await pluginDef.setup(ctx);
    const run = async (cwd) => {
      const event = { ...spawnOf(serveEnv()), cwd };
      await hooks["create.before"](event);
      return event.env.TMPDIR;
    };
    return { repo, worktrees, run };
  }

  test("a command anywhere in a task's worktree gets the folder manta-server removes, made if missing; two tasks don't share one", async (t) => {
    const { worktrees, run } = await repoWithTask(t);
    await mkdir(join(worktrees[0], "src"));
    const one = await run(join(worktrees[0], "src"));
    assert.equal(one, join(taskScratchDir(worktrees[0]), "tmp"));
    assert.ok(existsSync(one));
    const two = await run(worktrees[1]);
    assert.equal(two, join(taskScratchDir(worktrees[1]), "tmp"));
    assert.notEqual(one, two);
  });

  test("a repository's own folder, a worktree no task owns and a folder outside git keep the default", async (t) => {
    const { repo, worktrees, run } = await repoWithTask(t);
    for (const cwd of [repo, worktrees[2], tmpdir()]) assert.equal(await run(cwd), undefined, cwd);
    assert.equal(existsSync(taskScratchDir(worktrees[2])), false);
  });
});
