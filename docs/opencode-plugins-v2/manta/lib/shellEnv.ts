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

/** The variables no shell child may inherit. */
export const SHELL_ENV_STRIPPED = ["OPENCODE_DB", "OPENCODE_PASSWORD"] as const;

/** What OpenCode hands `create.before`: the spawn description of a shell, mutated in place. */
export interface ShellCreateEvent {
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
    log("[manta] shell_env_strip_unavailable this OpenCode has no shell.hook: agent shells keep OPENCODE_DB and OPENCODE_PASSWORD");
    return false;
  }
  await ctx.shell.hook("create.before", (event: ShellCreateEvent) => {
    stripShellEnv(event);
  });
  return true;
}
