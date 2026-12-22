// The raw forge merge command in a shell (merges go through Manta: src/server/agentMerge.mjs). Before a `gh pr merge` / `glab mr merge`
// runs, the blocking `execute.before` hook asks the box, which holds the patterns, knows whether this is a chat Manta leads and whether
// the `git_merge` tool can do that merge there; a sentence back is THROWN, so the command never runs and the model reads the tool's name.
// Everything else — no answer, an older server (404), an error — lets the command run: no chat is left without a way to merge. This is
// best effort until the forge login leaves the shell (a script or another spelling slips past).

import { authHeaders, serverUrl } from "./server.ts";

export const MERGE_GUARD_TIMEOUT_MS = 10_000;
/** Only a command that could hold one asks the box; which commands really are merges is the box's call. */
const MAYBE_MERGE = /\b(gh|glab)\b[\s\S]*\bmerge\b/;

export function createMergeGuard(deps: { fetch: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>; log?: (line: string) => void }) {
  const log = deps.log ?? ((line: string) => console.log(line));
  return {
    async beforeExecute(event: any): Promise<void> {
      const command = event?.tool === "shell" ? event.input?.command : undefined;
      if (typeof command !== "string" || !MAYBE_MERGE.test(command)) return;
      const body = { sessionID: typeof event.sessionID === "string" ? event.sessionID : "", command };
      let refuse: unknown;
      try {
        const res = await deps.fetch(`${serverUrl()}/api/agent/merge-command`, {
          method: "POST",
          headers: authHeaders(body),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(MERGE_GUARD_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`manta-server ${res.status}`);
        refuse = (await res.json())?.refuse;
      } catch (e) {
        log(`[manta] merge command not checked (it runs): ${String((e as any)?.message ?? e)}`);
        return;
      }
      if (typeof refuse === "string" && refuse) throw new Error(refuse);
    },
  };
}

export function createDefaultMergeGuard() {
  return createMergeGuard({ fetch: (url, init) => fetch(url, init as any) as any });
}
