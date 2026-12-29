// manta-server client for the Manta tools. One shared module — the V1 tools
// each carried their own copy of `call` plus a sibling-copied manta-auth.ts;
// a V2 plugin is an ordinary module graph so none of that is needed.
//
// Rules are unchanged from V1 (docs/opencode-tools/manta-auth.ts + the per-tool
// `call` helper):
//   - base URL: MANTA_SERVER_URL or http://127.0.0.1:8787
//   - every /api route needs `Authorization: Bearer <box_token>`; the token is
//     MANTA_BOX_TOKEN or `box_token` in ~/.manta/auth.json (0600, same user,
//     same box), RE-READ on every call so a rotation never needs a restart
//   - non-2xx → throw Error(json.error || `manta-server <status>`)

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

/** Read per call (not at import) so tests / a changed env take effect. */
export function serverUrl(): string {
  return process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";
}

/** The home, or once the lock is installed the folder the secret files moved to: never through the link left in the home. */
function movedHome(home: string): string {
  const hidden = join(dirname(home), `.manta-${userInfo().username}`);
  return existsSync(join(hidden, "bin", "manta-lock")) ? hidden : home;
}

export function boxToken(): string | null {
  const fromEnv = process.env.MANTA_BOX_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const raw = readFileSync(join(movedHome(homedir()), ".manta", "auth.json"), "utf-8");
    const tok = JSON.parse(raw)?.box_token;
    return typeof tok === "string" && /^[0-9a-f]{32}$/.test(tok) ? tok : null;
  } catch {
    return null; // no store yet (auth disabled / first run) → send no header
  }
}

export function authHeaders(body?: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (body) headers["content-type"] = "application/json";
  const tok = boxToken();
  if (tok) headers["authorization"] = `Bearer ${tok}`;
  return headers;
}

/** How long a tool waits for a manta-server that isn't listening: a restart takes about 12 s, 43 s at worst (Dec 2026). */
export const RESTART_WAIT_MS = 45_000;
const RETRY_EVERY_MS = 1_000;

const isRefused = (e: any): boolean =>
  [e?.code, e?.cause?.code].some((c) => c === "ECONNREFUSED" || c === "ConnectionRefused") || /ECONNREFUSED/.test(String(e?.message ?? ""));

/** The running tool call's own cancel signal (index.ts sets it): a call stopped during the wait must send nothing afterwards. */
export const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

/** The answer of a server that is shutting down (src/server/drain.mjs), given before anything is handled. Other 503s mean something else. */
const isRestarting = async (res: Response): Promise<boolean> =>
  res.status === 503 && (await res.clone().json().catch(() => null))?.restarting === true;

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const stopped = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("The call was stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stopped);
      resolve();
    }, ms);
    if (signal?.aborted) stopped();
    else signal?.addEventListener("abort", stopped, { once: true });
  });

/**
 * `fetch` to manta-server that waits out its restart. Only a refused connection and the server's own "restarting" answer are tried
 * again: neither was handled, so nothing can happen twice. Any other failure is thrown at once. A stopped call ends during the wait.
 * MANTA_SERVER_WAIT_MS replaces the wait (the test sandbox sets 0).
 */
export async function reach(url: string, init: RequestInit = {}, waitMs = Number(process.env.MANTA_SERVER_WAIT_MS ?? RESTART_WAIT_MS), everyMs = RETRY_EVERY_MS): Promise<Response> {
  const until = Date.now() + waitMs;
  const stop = callSignal.getStore();
  for (;;) {
    const lastTry = () => Date.now() + everyMs > until;
    try {
      const res = await fetch(url, init);
      if (!(await isRestarting(res)) || lastTry()) return res;
    } catch (e) {
      if (!isRefused(e) || lastTry()) throw e;
    }
    await pause(everyMs, stop);
  }
}

/** JSON request to manta-server; same error semantics as the V1 `call`. */
export async function call(method: string, path: string, body?: unknown, baseUrl = serverUrl()): Promise<any> {
  const res = await reach(`${baseUrl}${path}`, {
    method,
    headers: authHeaders(body),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: text };
  }
  if (!res.ok) {
    throw new Error(json?.error || `manta-server ${res.status}`);
  }
  return json;
}
