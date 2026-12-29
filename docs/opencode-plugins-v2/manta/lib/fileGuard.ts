// Writing files stays in the chat's project (src/server/projectLock.mjs). Before `edit`, `write` or `patch` runs, the blocking
// `execute.before` hook asks the box whether one of the files lands in another project's folder or in Manta's own; a sentence back is
// THROWN, so nothing is written and the model reads why. The opposite of lib/mergeGuard.ts on failure: no answer, an error, an older
// server or an input this can't read means NOTHING IS WRITTEN.
// A refused or dropped connection, or a 503 (it finishes its open requests first), is a server restarting, not an answer: asked again until
// the limit. OpenCode hands a tool hook no abort
// signal, so the session's interruption is heard on the plugin's event stream (onEvent).

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lockPaths } from "./shellLock.ts";
import { authHeaders, serverUrl } from "./server.ts";

export const FILE_TOOLS = ["edit", "write", "patch", "apply_patch"] as const;
/** For the whole check, retries included. Restarts of manta-server on a busy box took 14 s at the median, 35 s at most (18–23 Dec). */
export const FILE_GUARD_TIMEOUT_MS = 60_000;
const FILE_GUARD_RETRY_MS = 500;
export const WRITE_UNCHECKED = "Not written: Manta couldn't check which project this file belongs to; try again";

// matched on the trimmed line, as opencode's patch parser does (it accepts an indented header)
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;

/** The files a call would write, or null when it isn't a file tool. An empty list = a file tool whose files can't be told. */
export function writtenPaths(tool: string, input: unknown): string[] | null {
  if (!(FILE_TOOLS as readonly string[]).includes(tool)) return null;
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (tool === "patch" || tool === "apply_patch") {
    const text = typeof raw.patchText === "string" ? raw.patchText : "";
    return text.split("\n").flatMap((line) => PATCH_HEADER.exec(line.trim())?.[1].trim() || []);
  }
  const path = raw.path ?? raw.filePath;
  return typeof path === "string" && path ? [path] : [];
}

// Reading: no conversation, chat or task, opens Manta's secret files with a file tool (the value would land in the transcript).
export const READ_TOOLS = ["read", "grep"] as const;
export const SECRET_READ = "Manta's secret files can't be opened with this tool. Use the secret in a command instead.";
const STATE_FILES = ["secrets.json", "auth.json", "opencode-password", "devices.json"];

/** The real location of a path, links followed; null when there is nothing there. Throws when it can't be told. */
function realOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
    throw e;
  }
}

const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** Throws SECRET_READ when a read, or a search, would reach one of Manta's secret files. */
export function checkRead(tool: string, input: unknown, directory: string | undefined, home = homedir(), hidden = lockPaths(home).hidden): void {
  if (!(READ_TOOLS as readonly string[]).includes(tool)) return;
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  let asked = (raw.path ?? raw.filePath) as unknown;
  if (tool === "grep" && (asked === undefined || asked === "")) asked = directory;
  try {
    if (typeof asked !== "string" || !asked) throw new Error("no path");
    const named = asked === "~" || asked.startsWith("~/") ? join(home, asked.slice(1)) : asked;
    if (!named.startsWith("/") && !directory) throw new Error("no directory");
    const target = realOf(resolve(directory ?? "/", named));
    if (target === null) return;
    const state = join(home, ".manta");
    const secrets = [hidden, join(home, ".manta-secrets"), join(home, ".manta-server"), ...STATE_FILES.map((f) => join(state, f))]
      .map(realOf)
      .filter((p): p is string => p !== null);
    const backup = dirname(target) === realOf(state) && STATE_FILES.some((f) => basename(target).startsWith(`${f}.`));
    if (!backup && !secrets.some((s) => within(target, s) || (tool === "grep" && within(s, target)))) return;
  } catch {
    // can't tell what this would open: refused
  }
  throw new Error(SECRET_READ);
}

export function refuseReadTool(tool: { execute: (...args: any[]) => Promise<unknown> }): void {
  tool.execute = async () => {
    throw new Error(SECRET_READ);
  };
}

/** Replaces a file tool's execute when the guard can't be registered (index.ts): an unchecked write is never left standing. */
export function refuseFileTool(tool: { execute: (...args: any[]) => Promise<unknown> }): void {
  tool.execute = async () => {
    throw new Error(WRITE_UNCHECKED);
  };
}

export function createFileGuard(deps: {
  fetch: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  timeoutMs?: number;
  retryMs?: number;
  /** The folder this plugin instance's sessions run in: what a relative path is relative to. */
  directory?: string;
  log?: (line: string) => void;
}) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const waiting = new Map<string, Set<AbortController>>();

  /** The box's answer. Only a restarting server is asked again (no connection, or 503): any other status is the answer. */
  async function ask(body: { sessionID: string; paths: string[] }) {
    const stop = new AbortController();
    const calls = waiting.get(body.sessionID) ?? new Set<AbortController>();
    waiting.set(body.sessionID, calls.add(stop));
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(deps.timeoutMs ?? FILE_GUARD_TIMEOUT_MS)]);
    try {
      for (;;) {
        try {
          const res = await deps.fetch(`${serverUrl()}/api/agent/write-check`, {
            method: "POST",
            headers: authHeaders(body),
            body: JSON.stringify(body),
            signal,
          });
          const text = await res.text();
          if (res.status !== 503) return { ok: res.ok, status: res.status, text };
        } catch (e) {
          if (signal.aborted) throw e;
        }
        await sleep(deps.retryMs ?? FILE_GUARD_RETRY_MS, undefined, { signal });
      }
    } finally {
      calls.delete(stop);
      if (!calls.size) waiting.delete(body.sessionID);
    }
  }

  return {
    onEvent(event: any): void {
      if (event?.type !== "session.execution.interrupted") return;
      for (const stop of waiting.get(event?.data?.sessionID) ?? []) stop.abort();
    },
    async beforeExecute(event: any): Promise<void> {
      checkRead(event?.tool, event?.input, deps.directory);
      const paths = writtenPaths(event?.tool, event?.input);
      if (paths === null) return;
      if (!paths.length) throw new Error("Not written: Manta couldn't tell which file this call writes");
      const body = { sessionID: typeof event.sessionID === "string" ? event.sessionID : "", paths };
      let refuse: unknown;
      try {
        const res = await ask(body);
        if (!res.ok) throw new Error(`manta-server ${res.status}`);
        refuse = JSON.parse(res.text)?.refuse;
        if (refuse !== null && !(typeof refuse === "string" && refuse)) throw new Error("manta-server answered without a verdict");
      } catch (e) {
        log(`[manta] file write not checked (refused): ${String((e as any)?.message ?? e)}`);
        throw new Error(WRITE_UNCHECKED);
      }
      if (refuse) throw new Error(refuse as string);
    },
  };
}

export function createDefaultFileGuard(directory?: string) {
  return createFileGuard({ directory, fetch: (url, init) => fetch(url, init as any) as any });
}
