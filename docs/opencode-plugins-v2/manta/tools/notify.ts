// V2 twin of docs/opencode-tools/notify.ts → notify. Thin registrar over
// POST /api/notify; manta-server's router owns device selection + delivery.

import { call } from "../lib/server.ts";
import { bool, input, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "notify",
    description: "Send the user a push notification (computer and phone; the box picks the device). You decide when, and every push makes the next one matter less. Send one when something important the user is waiting for is finished, or when work is stuck until they answer. Don't send one for progress, internal steps, reviews, a task starting, something small, or something they are watching now. One per event: never repeat it, and put things that finished together in one. If the user asked to be told about something, tell them. Their notification preferences, in AGENTS.md or in this chat, override this. Say the outcome or the question itself in one plain sentence, with nothing private. For a waiting question pass its `card`, so they can answer from the lock screen. Set urgent only for something that can't wait minutes. For a reminder at a set time use the schedule tool.",
    input: input(
      {
        message: str("The notification body — what happened / what the user should know."),
        title: str(
          "Optional short title. Defaults to the current chat's " +
            "'workspace / session-name' so the user can tell which chat it's from.",
        ),
        urgent: bool(
          "If true, deliver to every device immediately with no escalation delay " +
            "(blocking tier). Use sparingly — only for things that need eyes now.",
        ),
        card: str("The id of an open question of this project (for example \"question:<id>\"): the notification then answers it from the lock screen."),
      },
      ["title", "urgent", "card"],
    ),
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
  },
];
