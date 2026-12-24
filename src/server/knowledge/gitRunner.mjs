// gitRunner.mjs — the one place the knowledge subsystem touches git.
//
// Every module takes a *runner*: `run(args, {cwd, env}) → Promise<string>` (the
// stdout of `git <args>`; throws an Error carrying `.stderr` on failure). The
// default runner is built on simple-git (spec §10: git via simple-git 4.0.2),
// loaded lazily so a missing package degrades the subsystem instead of
// crashing the server at import time. Tests inject their own runner.

// simple-git's environment guard (spec §10: simple-git 4.0.2) refuses EXPLICITLY passed `GIT_*`/editor/
// pager/ssh-command variables unless listed in `allowEnvironment`, and passing the whole ambient
// environment counts as explicit. So the child gets a whitelist of the ambient variables git
// needs (never the box user's GIT_SSH_COMMAND/EDITOR/…), plus ours, and only OUR `GIT_*` names are
// allow-listed.
import { hardenGitArgs } from "../gitHardening.mjs";
import { withSpawnSource } from "../spawnCounter.mjs";

const AMBIENT_RE = /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TMPDIR|TEMP|TMP|SYSTEMROOT|XDG_[A-Z_]+|SSH_AUTH_SOCK|HTTPS?_PROXY|NO_PROXY)$/i;
const BASE_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
const BLOCK_TIMEOUT_MS = 120_000;

/**
 * simple-git calls a task failed only when it exits non-zero AND wrote to stderr, so `diff --quiet`,
 * `merge-base --is-ancestor`, a conflicting `merge`, … would read as success. Every non-zero exit is a failure here.
 */
function failOnExitCode(error, { exitCode, stdOut, stdErr }) {
  if (error || exitCode === 0) return error;
  const output = Buffer.concat([...stdOut, ...stdErr]);
  return output.length ? output : Buffer.from(`git exited with code ${exitCode}`);
}

/** `rev-parse` for `["-c", "k=v", "-C", dir, "rev-parse", "--show-toplevel"]`: the first word that is not a flag or a flag's value. */
function subcommandOf(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" || args[i] === "-C") { i++; continue; }
    if (!String(args[i]).startsWith("-")) return String(args[i]);
  }
  return "?";
}

export function createGitRunner({ simpleGitFactory, defaultCwd } = {}) {
  let loading = null;
  const load = () => {
    if (simpleGitFactory) return Promise.resolve(simpleGitFactory);
    loading ??= import("simple-git").then((m) => m.simpleGit ?? m.default);
    return loading;
  };
  return {
    async run(args, { cwd = defaultCwd, env } = {}) {
      const simpleGit = await load();
      const ambient = Object.fromEntries(Object.entries(process.env).filter(([k]) => AMBIENT_RE.test(k)));
      const full = { ...ambient, ...BASE_ENV, ...(env ?? {}) };
      const allowEnvironment = Object.keys({ ...BASE_ENV, ...(env ?? {}) }).filter((k) => /^git_/i.test(k));
      // `allowUnsafeConfigEnvCount`: the repository writer hands the forge credential to ONE command through
      // GIT_CONFIG_COUNT/KEY_n/VALUE_n (never argv, where /proc shows it). Ambient GIT_* variables never reach the child
      // (see AMBIENT_RE), so only a caller that sets them explicitly can use this.
      // `allowUnsafeFsMonitor` / `allowUnsafeHooksPath`: simple-git refuses any `-c` naming those settings, including the
      // ones hardenGitArgs passes to switch them off.
      const git = simpleGit({ baseDir: cwd, timeout: { block: BLOCK_TIMEOUT_MS }, errors: failOnExitCode, allowEnvironment, unsafe: { allowUnsafeConfigEnvCount: true, allowUnsafeFsMonitor: true, allowUnsafeHooksPath: true } }).env(full);
      try {
        // simple-git starts git from inside node_modules, where the stack names no src/ frame: the spawn counter (B2a) reads this label
        return await withSpawnSource(`knowledge/gitRunner.mjs git ${subcommandOf(args)}`, () => git.raw(hardenGitArgs(args)));
      } catch (e) {
        const err = new Error(String(e?.message ?? e));
        err.stderr = String(e?.message ?? e);
        err.cause = e;
        throw err;
      }
    },
  };
}
