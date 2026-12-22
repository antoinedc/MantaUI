// The write lock of a project chat's shell (src/server/projectLock.mjs, src/server/shell-lock/shell-lock.c). Three hooks:
//   execute.before (shell)  asks the box to write this session's policy file, before the shell starts;
//   shell.create.before     puts the launcher the box installed in the shell's place. opencode sets OPENCODE_SESSION_ID after this hook,
//                           and the launcher picks the policy by it: none (Manta's own conversation, a user's `!` command) = no lock;
//   execute.after (shell)   when a command was stopped by the lock, adds one line saying why.
// A lock that can't be applied never stops a command: with no answer from the box it runs under the session's last policy, or with none.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { authHeaders, serverUrl } from "./server.ts";

export const SHELL_LOCK_TIMEOUT_MS = 5000;
const MAX_TRACKED = 500;
const MAX_CANDIDATES = 20;
const DENIED = /permission denied|operation not permitted|\bEACCES\b|\bEPERM\b/i;
const SUDO_BLOCKED = /sudo:.*no new privileges/i;

/** Where the box keeps the policies, and the launcher under `bin/`. */
export function lockDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.MANTA_STATE_HOME || homedir(), ".manta", "shell-lock");
}

/** Puts the launcher in the shell's place, in place; false when the box installed none for this shell. */
export function lockShell(event: { shell?: string; env?: Record<string, string | undefined> | null }, dir: string = lockDir()): boolean {
  const shell = event?.shell;
  const env = event?.env;
  if (typeof shell !== "string" || !isAbsolute(shell) || !env) return false;
  const launcher = join(dir, "bin", basename(shell));
  if (shell.startsWith(join(dir, "bin")) || !existsSync(launcher)) return false;
  // only the id opencode sets for THIS command counts, never one the server process happened to inherit
  delete env.OPENCODE_SESSION_ID;
  env.MANTA_LOCK_DIR = dir;
  env.MANTA_LOCK_SHELL = shell;
  event.shell = launcher;
  return true;
}

/** The paths a command's denial lines name, resolved against the folder it ran in and the ones it moved to with `cd`. */
export function deniedPaths(output: string, command: string, workdir: string): string[] {
  const bases = [workdir, ...[...command.matchAll(/(?:^|[;&|(]|\n)\s*(?:cd|git\s+-C)\s+["']?([^\s"';&|)]+)/g)].map((m) => m[1])];
  const found = new Set<string>();
  for (const line of output.split("\n")) {
    if (!DENIED.test(line)) continue;
    const quoted = [...line.matchAll(/['"‘“]([^'"‘’“”]+)['"’”]/g)].map((m) => m[1]);
    // `sh: 1: cannot create x: Permission denied`, `bash: line 1: x: Permission denied`
    const before = /(?:^|:\s+|create\s+)([^:'"\s]+):\s*(?:permission denied|operation not permitted)/i.exec(line)?.[1];
    const slashed = line.split(/[\s'"‘’“”(),]+/).map((t) => t.replace(/:+$/, "")).filter((t) => t.includes("/"));
    for (const token of [...quoted, ...(before ? [before] : []), ...slashed]) {
      if (!token || token.includes("://") || found.size >= MAX_CANDIDATES) continue;
      if (isAbsolute(token) || token.startsWith("~")) found.add(token);
      else for (const base of bases) found.add(base ? join(base, token) : token);
    }
  }
  return [...found].slice(0, MAX_CANDIDATES);
}

interface Lock {
  locked: boolean;
  beside: string[];
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export function createShellLock(deps: { fetch: FetchFn; log?: (line: string) => void }) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const locks = new Map<string, Lock>();

  async function post(path: string, body: unknown): Promise<any> {
    const res = await deps.fetch(`${serverUrl()}${path}`, { method: "POST", headers: authHeaders(body), body: JSON.stringify(body), signal: AbortSignal.timeout(SHELL_LOCK_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`manta-server ${res.status}`);
    return res.json();
  }

  return {
    async beforeExecute(event: any): Promise<void> {
      if (event?.tool !== "shell" || typeof event.sessionID !== "string" || !event.sessionID) return;
      try {
        const answer = await post("/api/agent/shell-lock", { sessionID: event.sessionID });
        locks.delete(event.sessionID);
        locks.set(event.sessionID, { locked: answer?.locked === true, beside: Array.isArray(answer?.beside) ? answer.beside : [] });
        if (locks.size > MAX_TRACKED) locks.delete(locks.keys().next().value as string);
      } catch (e) {
        log(`[manta] shell write lock not refreshed (the command runs under this chat's last one, or none): ${String((e as any)?.message ?? e)}`);
      }
    },

    /** One line on a result the lock stopped. Never throws: the result stays as it was. */
    async afterExecute(event: any): Promise<void> {
      try {
        const lock = event?.tool === "shell" ? locks.get(event.sessionID) : undefined;
        const content = event?.result?.content;
        if (!lock?.locked || !Array.isArray(content)) return;
        const output = content.map((p: any) => (p?.type === "text" ? String(p.text) : "")).join("\n");
        let why = "";
        if (SUDO_BLOCKED.test(output)) why = "sudo doesn't work in a project chat's commands.";
        else {
          const command = String(event.input?.command ?? "");
          const workdir = typeof event.input?.workdir === "string" ? event.input.workdir : "";
          const paths = deniedPaths(output, command, workdir);
          if (!paths.length) return;
          const refuse = (await post("/api/agent/write-check", { sessionID: event.sessionID, paths }))?.refuse;
          if (typeof refuse === "string" && refuse) why = refuse;
          else {
            const at = paths.map((p) => dirname(resolve("/", p.replace(/^~(?=\/|$)/, homedir())))).find((d, i) => isAbsolute(paths[i].replace(/^~/, "/")) && lock.beside.includes(d));
            if (at) why = `a project chat's commands can't create anything new directly in ${at}, which sits above another project's folder; make it in /tmp/opencode or inside this project.`;
          }
        }
        if (why) content.push({ type: "text", text: `manta: ${why}` });
      } catch (e) {
        log(`[manta] couldn't say why a command was refused: ${String((e as any)?.message ?? e)}`);
      }
    },
  };
}

/** Registers the three hooks. Returns false (and says so) where this opencode has no shell hook: commands then run as before. */
export async function installShellLockHooks(ctx: any, deps: { fetch: FetchFn; log?: (line: string) => void } = { fetch: (url, init) => fetch(url, init as any) as any }): Promise<boolean> {
  const log = deps.log ?? ((line: string) => console.log(line));
  if (typeof ctx?.shell?.hook !== "function" || typeof ctx?.tool?.hook !== "function") {
    log("[manta] shell_lock_unavailable this OpenCode has no shell hook: commands run with no write lock");
    return false;
  }
  const lock = createShellLock(deps);
  await ctx.tool.hook("execute.before", (event: any) => lock.beforeExecute(event));
  await ctx.tool.hook("execute.after", (event: any) => lock.afterExecute(event));
  await ctx.shell.hook("create.before", (event: any) => {
    lockShell(event);
  });
  return true;
}
