// The box's own git runner for work that can be slow (a copy of a real project, a log over a long history).
//
// `tmux.run("git", …)` is tmux's helper: it kills anything after 10 s and says "tmux timed out" even when the command was
// git — so a clone of a real project failed every time with a message pointing at the wrong program. This runs git directly:
// execFile (no shell, the argv is never parsed), a timeout that suits the command, and errors that name git.
import { execFile as nodeExecFile } from "node:child_process";
import { tmuxSpawnEnv } from "./tmux.mjs";
import { hardenGitArgs } from "./gitHardening.mjs";
import { armChildDeadline } from "./childDeadline.mjs";

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 32 * 1024 * 1024;

/**
 * `createGitRunner({ execFileImpl?, defaultTimeoutMs? })` → `git(args, { timeoutMs?, env?, input?, raw? }) → Promise<{ stdout, stderr }>`
 * (`env`: extra variables for this one call, on top of the server's own environment; `input`: written to git's standard input;
 * `raw`: `stdout` is the bytes, a Buffer, not text).
 * A timed-out git is killed (SIGKILL) by the shared child deadline and rejects with "git <subcommand> timed out after <n>s";
 * a failing git rejects with "git exited <code>: <stderr>" (the same shape the tmux helper used, so callers that show it keep reading the same).
 * Every command runs hardened (gitHardening.mjs): the folder may hold a hook or setting an agent planted.
 */
export function createGitRunner({ execFileImpl = nodeExecFile, defaultTimeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  return function git(args, { timeoutMs = defaultTimeoutMs, env, input, raw = false } = {}) {
    return new Promise((resolve, reject) => {
      // No execFile `timeout` option: it is a bare timer that kills a git which already finished when the main thread was
      // frozen. The shared deadline reads the child's pending exit first (childDeadline.mjs) and rejects in our words.
      let deadline = null;
      let finished = false;
      const child = execFileImpl(
        "git",
        hardenGitArgs(args),
        { killSignal: "SIGKILL", maxBuffer: MAX_BUFFER, encoding: raw ? "buffer" : "utf8", env: env ? { ...tmuxSpawnEnv(), ...env } : tmuxSpawnEnv() },
        (err, stdout, stderr) => {
          finished = true;
          deadline?.clear();
          if (!err) return resolve({ stdout: raw ? stdout : String(stdout ?? ""), stderr: String(stderr ?? "") });
          const detail = String(stderr ?? "").trim() || String(stdout ?? "").trim() || err.message;
          reject(new Error(`git exited ${err.code ?? "?"}: ${detail}`));
        },
      );
      if (input !== undefined) {
        // a git that exits before reading it all breaks the pipe; its exit is what the callback reports
        child.stdin.on("error", () => {});
        child.stdin.end(input);
      }
      if (finished) return; // a callback that ran before execFile returned (a test fake)
      deadline = armChildDeadline(child, timeoutMs, {
        label: "git",
        onExpire() {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
          // `-c k=v` and `-C dir` pairs come first; the subcommand is the first word that isn't one of them
          const sub = subcommandOf(args);
          reject(new Error(`git${sub ? ` ${sub}` : ""} timed out after ${Math.round(timeoutMs / 1000)}s`));
        },
      });
    });
  };
}

function subcommandOf(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" || args[i] === "-C") { i++; continue; }
    if (String(args[i]).startsWith("-")) continue;
    return String(args[i]);
  }
  return "";
}

/** The runner the server wires into the engines that run git. */
export const gitRun = createGitRunner();
