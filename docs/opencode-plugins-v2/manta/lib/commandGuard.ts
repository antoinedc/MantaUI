// Ask and Never in chats (src/server/chatCommandRules.mjs): before a shell command runs (the `execute.before` hook), and before
// `serve_page` / `webhook_create` do (index.ts), the box is asked; a sentence back is THROWN, so nothing happens and the model reads why.
// The box knows the settings, which chats are Manta's and the project's own commands. With no answer (restarting, an error), a call on
// Manta's built-in list is refused with "try again" and every other one runs.

import { authHeaders, serverUrl } from "./server.ts";

export const COMMAND_GUARD_TIMEOUT_MS = 10_000;
export const GUARDED_TOOLS = ["serve_page", "webhook_create"];
export const COMMAND_UNCHECKED = "Not run: Manta couldn't check this against your settings; try again";
/** Every command of the built-in list (autonomy.mjs KIND_PATTERNS; the test holds the two together). Only used when the box can't say. */
export const LISTED_COMMAND =
  /\bgh\s+(gist\s+create|repo\s+(create|delete|edit\b.*--visibility)|issue\s+(create|comment)|pr\s+(comment|review)|release\s+delete)|sendmail|\bgit\s+push\b.*--delete|\bdropdb\b|DROP (DATABASE|TABLE)/;

export function createCommandGuard(deps: { fetch: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>; log?: (line: string) => void }) {
  const log = deps.log ?? ((line: string) => console.log(line));
  return {
    async beforeExecute(event: any): Promise<void> {
      const tool = String(event?.tool ?? "");
      const command = tool === "shell" ? event.input?.command : undefined;
      if (tool === "shell" ? typeof command !== "string" : !GUARDED_TOOLS.includes(tool)) return;
      const body = { sessionID: typeof event.sessionID === "string" ? event.sessionID : "", tool, ...(command === undefined ? {} : { command }) };
      let refuse: unknown;
      try {
        const res = await deps.fetch(`${serverUrl()}/api/agent/command-check`, {
          method: "POST",
          headers: authHeaders(body),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(COMMAND_GUARD_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`manta-server ${res.status}`);
        refuse = (await res.json())?.refuse;
        if (refuse !== null && !(typeof refuse === "string" && refuse)) throw new Error("manta-server answered without a verdict");
      } catch (e) {
        const listed = command === undefined || LISTED_COMMAND.test(command);
        log(`[manta] ${tool} not checked against the settings (${listed ? "refused" : "it runs"}): ${String((e as any)?.message ?? e)}`);
        if (listed) throw new Error(COMMAND_UNCHECKED);
        return;
      }
      if (refuse) throw new Error(refuse as string);
    },
  };
}

export function createDefaultCommandGuard() {
  return createCommandGuard({ fetch: (url, init) => fetch(url, init as any) as any });
}
