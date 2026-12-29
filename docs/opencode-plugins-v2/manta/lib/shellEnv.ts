// No shell an agent or a lead chat runs inherits the serve's database path or its password (unattended-work spec, step 1 /
// 4.E: docs/superpowers/specs/2026-12-17-unattended-work-reliability.md).
//
// opencode-serve runs with OPENCODE_DB (the live store) and OPENCODE_PASSWORD in its environment, and opencode builds every shell
// child's environment from the serve's own. A throwaway `opencode run` started from a lead's shell on 2026-12-17 therefore opened the
// LIVE store (its HOME was a temp folder; its OPENCODE_DB was not), "resumed" four sessions that were mid-turn in another process and
// failed them. Every shell could also read the password. OpenCode's `shell` service triggers a `create.before` hook with the command's
// whole spawn description (`{ command, cwd, shell, env }`) just before the process starts; the manta plugin removes both names from
// that `env`. The hook is the only place the strip happens, so a shell that can't be stripped is never silently allowed: see
// `registerShellEnvStrip`.
//
// Manta's own paths are unaffected: manta-server reads the password from its own file (~/.manta/opencode-password) and the box token
// from ~/.manta/auth.json, the plugin's tools talk to manta-server with the box token (lib/server.ts), and plugins call opencode
// in-process. None reads these two variables.

// The same hook gives a background task's commands their own temp folder (no-trash design 2026-12-22, brief B3): a command whose folder is
// a task's worktree runs with TMPDIR = <os temp>/opencode/task-<hash of the worktree>/tmp, whose task folder manta-server removes when the task ends
// (src/server/scratchRetention.mjs `taskScratchDir`: the two names must stay the same; shell-env.test.mjs holds them together).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lockShell } from "./shellLock.ts";

/** The temp folder for a command run in `cwd`, made if missing; null when `cwd` is not inside a task's worktree. */
export function taskScratchFor(cwd: string, root = join(tmpdir(), "opencode")): string | null {
  let dir = realpathSync(cwd);
  // the first `.git` upwards is the checkout the command is in
  while (!existsSync(join(dir, ".git"))) {
    if (dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
  let mark: { path?: string };
  try {
    // a linked worktree's `.git` is a file naming its admin folder, where manta-server wrote the task's mark
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1];
    if (!gitDir) return null;
    mark = JSON.parse(readFileSync(join(resolve(dir, gitDir.trim()), "manta-task"), "utf8"));
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "EISDIR") return null; // no mark, or a repository's own folder
    throw e;
  }
  if (mark?.path !== dir) return null; // moved or copied since: somebody's own
  const scratch = join(root, `task-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`);
  // `tmp/` inside it: what tools make there is throwaway, what the agent puts beside it by name is checked for unsaved git work first
  const temp = join(scratch, "tmp");
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  return temp;
}

/** The variables no shell child may inherit. */
export const SHELL_ENV_STRIPPED = ["OPENCODE_DB", "OPENCODE_PASSWORD"] as const;

/** What OpenCode hands `create.before`: the spawn description of a shell, mutated in place. */
export interface ShellCreateEvent {
  cwd?: string;
  env?: Record<string, string | undefined> | null;
}

/** Removes the stripped names from `event.env` in place; returns the names that were there. */
export function stripShellEnv(event: ShellCreateEvent): string[] {
  const env = event?.env;
  if (!env || typeof env !== "object") return [];
  const removed: string[] = [];
  for (const name of SHELL_ENV_STRIPPED) {
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Registers the strip on `ctx.shell`. Returns true when registered. Without a `shell.hook` on this instance (a different OpenCode
 * than the pinned one) shells would keep both variables, so that is logged as an error, never ignored: the e2e
 * (scripts/opencode-v2/shell-env.e2e.mjs) must be re-run on every pin bump. A throw from the registration propagates (the caller
 * logs it); a throw inside the hook fails the shell call rather than letting the variables through.
 */
export async function registerShellEnvStrip(ctx: any, log: (line: string) => void = (l) => console.log(l)): Promise<boolean> {
  if (typeof ctx?.shell?.hook !== "function") {
    log("[manta] shell_env_strip_unavailable this OpenCode has no shell.hook: agent shells keep OPENCODE_DB and OPENCODE_PASSWORD, and the secrets lock is off (commands can read every secret)");
    return false;
  }
  await ctx.shell.hook("create.before", (event: ShellCreateEvent) => {
    stripShellEnv(event);
    lockShell(event); // only the secrets this conversation was given (lib/shellLock.ts)
    if (!event?.env || !event.cwd) return;
    // a scratch folder that can't be set up is said, and the command runs with the default temp folder rather than not at all
    try {
      const scratch = taskScratchFor(event.cwd);
      if (scratch) event.env.TMPDIR = scratch;
    } catch (e) {
      log(`[manta] task_scratch_error ${String((e as any)?.message ?? e)}: this command uses the default temp folder`);
    }
  });
  return true;
}
