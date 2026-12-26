// manta-native `notify` tool — global opencode custom tool.
//
// Install on the opencode host (the Linux box that runs manta-server + opencode):
//   mkdir -p ~/.config/opencode/tools
//   cp <repo>/docs/opencode-tools/notify.ts ~/.config/opencode/tools/notify.ts
//   cp <repo>/docs/opencode-tools/manta-auth.ts ~/.config/opencode/tools/manta-auth.ts
// then `systemctl --user restart opencode-serve` so opencode re-scans tools/.
//
// This tool is a THIN registrar. It POSTs the notification to manta-server
// (127.0.0.1:8787, same box — no SSH hop), which runs it through the
// cross-device router (desktop OS notification and/or mobile Web Push, with
// desktop-first escalation). execute() returns promptly; manta-server owns the
// routing + delivery + any escalation timer.
//
// See docs/manta-tools-notify.md for the routing design and
// docs/manta-tools-scheduler.md for the general "manta tools" pattern.

import { tool } from "@opencode-ai/plugin";
import { boxToken, authHeaders } from "./manta-auth";

const MANTA_SERVER = process.env.MANTA_SERVER_URL || "http://127.0.0.1:8787";

// manta-server enforces `Authorization: Bearer <box_token>` on every /api route
// (M1 auth gate — src/server/auth.mjs). These tools run on the SAME box as the
// same user as manta-server, so they read the token straight from the server's
// own auth store (~/.manta/auth.json, 0600). Re-read on every call (one
// tiny local file) so a token rotation never requires an opencode-serve
// restart. MANTA_BOX_TOKEN env overrides for tests/dev.

const z = tool.schema;

async function call(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${MANTA_SERVER}${path}`, {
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

export const notify = tool({
  description: "Send the user a push notification (computer and phone; the box picks the device). You decide when, and every push makes the next one matter less. Send one when something important the user is waiting for is finished, or when work is stuck until they answer. Don't send one for progress, internal steps, reviews, a task starting, something small, or something they are watching now. One per event: never repeat it, and put things that finished together in one. If the user asked to be told about something, tell them. Their notification preferences, in AGENTS.md or in this chat, override this. Say the outcome or the question itself in one plain sentence, with nothing private. For a waiting question pass its `card`, so they can answer from the lock screen. Set urgent only for something that can't wait minutes. For a reminder at a set time use the schedule tool.",
  args: {
    message: z
      .string()
      .describe("The notification body — what happened / what the user should know."),
    title: z
      .string()
      .optional()
      .describe(
        "Optional short title. Defaults to the current chat's " +
          "'workspace / session-name' so the user can tell which chat it's from.",
      ),
    urgent: z
      .boolean()
      .optional()
      .describe(
        "If true, deliver to every device immediately with no escalation delay " +
          "(blocking tier). Use sparingly — only for things that need eyes now.",
      ),
    card: z
      .string()
      .optional()
      .describe("The id of an open question of this project (for example \"question:<id>\"): the notification then answers it from the lock screen."),
  },
  async execute(args, context) {
    const res = await call("POST", "/api/notify", {
      message: args.message,
      title: args.title,
      urgent: !!args.urgent,
      card: args.card,
      sessionID: context.sessionID,
    });
    return res.message;
  },
});
