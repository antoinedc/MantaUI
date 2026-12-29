// A command opens only the secret files its conversation was given. manta-server moves those files into a folder beside the
// home; here the shell of every command is swapped for the launcher (launcher/, installed by manta-server inside that folder), which refuses the rest
// of that folder and becomes the real shell. On only where both are there: without them commands run as before.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface LockPaths {
  launcher: string;
  /** The same folder as src/shared/paths.mjs `hiddenRoot` (shell-lock.test.mjs holds them together). */
  hidden: string;
}

// Asked of the system: inside OpenCode, `os.userInfo().username` reads the environment and answers "unknown" without USER.
let userName: string | undefined;
const currentUser = () => (userName ??= execFileSync("id", ["-un"], { encoding: "utf8" }).trim());

export function lockPaths(home = homedir(), user = currentUser()): LockPaths {
  const hidden = join(dirname(home), `.manta-${user}`);
  return { launcher: join(hidden, "bin", "manta-lock"), hidden };
}

export function lockIsOn(paths: LockPaths = lockPaths(), platform = process.platform): boolean {
  return platform === "linux" && existsSync(paths.launcher) && existsSync(paths.hidden);
}

/** Swaps the command's shell for the launcher. With the lock on, a command that can't be swapped does not run. */
export function lockShell(event: any, paths: LockPaths = lockPaths(), platform = process.platform): void {
  if (!lockIsOn(paths, platform)) return;
  if (!event?.env || typeof event.shell !== "string" || !event.shell) {
    throw new Error("Couldn't protect your secrets for this command: OpenCode didn't say which shell it starts. It did not run.");
  }
  event.env.MANTA_LOCK_SHELL = event.shell;
  event.env.MANTA_LOCK_HIDDEN = paths.hidden;
  event.shell = paths.launcher;
}

export const PORT_LINE = "Manta: a command can't see which process holds a port opened by another command. Use pkill -f or the process id you saved.";

const AT = String.raw`(?:^|[;&|(\n]\s*)(?:\S*\/)?`;
const BY_OUTPUT = new RegExp(`${AT}(?:lsof\\b[^;&|\\n]*\\s-[a-zA-Z]*i|fuser\\b[^;&|\\n]*\\b\\d+/(?:tcp|udp))`);
const BY_PID = new RegExp(`${AT}ss(?:\\s+-[a-zA-Z0-9]+)*\\s+-[a-zA-Z]*p`);

/** True when a port lookup came back without the process. */
export function portLookupCameBackEmpty(command: string, output: string): boolean {
  if (BY_PID.test(command)) return !output.includes("pid=");
  return BY_OUTPUT.test(command) && output.trim() === "";
}

/** `execute.after`: one added line, only where the lock is what hides the process. */
export function addPortLine(event: any, on: () => boolean = lockIsOn): void {
  if (event?.tool !== "shell" || event.status !== "completed") return;
  const command = event.input?.command;
  const output = event.result?.output?.output;
  const content = event.result?.content;
  if (typeof command !== "string" || typeof output !== "string" || !Array.isArray(content)) return;
  if (portLookupCameBackEmpty(command, output) && on()) content.push({ type: "text", text: PORT_LINE });
}
