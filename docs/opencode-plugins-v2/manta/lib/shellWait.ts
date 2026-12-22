// A long foreground `shell` wait (CI, a deploy) holds the turn, and in a chat the lead leads that leaves every queued message (tracker posts,
// task results) waiting behind it. There, a command asking for more than 5 minutes, or for no limit (0), runs in the background instead:
// OpenCode returns at once and sends the result as a later message. The requested `timeout` stays on the input, and OpenCode applies it to a
// background command too (checked on 2.0.30: scripts/opencode-v2/shell-wait.e2e.mjs).
//
// `execute.before` may replace `event.input`; OpenCode runs the tool with what the hook leaves there. Every other session is left alone (a
// task must stay in its turn while its run goes on), and so is a session whose kind isn't known.

/** The longest limit a foreground command keeps. */
export const MAX_FOREGROUND_MS = 5 * 60_000;

export function createShellWait(deps: { isLed(sessionID: string): boolean }) {
  return {
    beforeExecute(event: any): void {
      const input = event?.input;
      if (event?.tool !== "shell" || !input || input.background === true) return;
      const { timeout } = input;
      // no `timeout` = OpenCode's own foreground default (2 minutes)
      if (typeof timeout !== "number" || (timeout !== 0 && timeout <= MAX_FOREGROUND_MS)) return;
      if (deps.isLed(event.sessionID)) event.input = { ...input, background: true };
    },
  };
}
