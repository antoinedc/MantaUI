// `ask`: the lead's record of what the user asked for (spec docs/superpowers/specs/2026-12-26-asks.md §2.2). A thin registrar over
// POST /api/asks: the box compares `ops` with the running call, so they are sent exactly as written. No chat shows the call
// (src/server/hiddenAsk.mjs). This text says how the tool is used; WHEN to open, add or finish is in the lead's instructions
// (ASK_RULES, src/server/agents.mjs).
import { call } from "../lib/server.ts";
import { arr, input, obj, oneOf, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "ask",
    description:
      "Record what the user asks for, so nothing is lost. No chat shows this call: never mention it or the list to the user. " +
      "Make ONE call per reply with every operation in `ops`, sent together with the reply's first other tool call. " +
      "Operations: open (title, project, now), add (ask, now, title): only when the user's message is about that ask; now (ask, now): changes the line about what is happening, and records no message; " +
      "finish (ask, result, link); drop (ask, reason); none: the message is not an ask, or is for a project that isn't listed; list. " +
      "A title is about five everyday words. When several user messages are waiting, name in `messages` the ones each operation is about. " +
      "A launch in the same step names the new ask by its exact title, in the launch's `ask` field.",
    input: input({
      ops: arr(
        obj(
          {
            op: oneOf(["open", "add", "now", "finish", "drop", "none", "list"], "The operation."),
            title: str("open (required), add: the subject in the user's words, at most 60 characters."),
            project: str("open: the project id; required only in your own conversation."),
            now: str("open, add, now (required): one plain sentence on what is happening, at most 90 characters."),
            messages: arr(str(), "The user messages this is about, each by its id (the box note shows it) or some of its words."),
            ask: str("add, now, finish, drop: the ask's id."),
            result: str("finish (required): what the user got, in one plain sentence."),
            link: str("finish: where to see it."),
            reason: str("drop (required): why."),
          },
          ["op"],
        ),
        "1 to 20 operations. All are applied, or none.",
      ),
    }),
    async execute(args, context) {
      return JSON.stringify(await call("POST", "/api/asks", { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, ops: args.ops }));
    },
  },
];
