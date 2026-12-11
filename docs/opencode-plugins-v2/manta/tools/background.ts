// V2-only (listed in V2_ONLY in scripts/opencode-v2/plugin-pack.test.mjs): the five tools a hidden background check-in decides with
// (consolidated work, phase 4a). Each is bound by the box to ONE running check-in session — the box looks the caller's session up and refuses
// any other. The first call that carries its effect out wins; a second is refused ("Already decided for this message").
//
// execute() only forwards to POST /api/background/<op> and returns promptly; the box does the work.

import { call } from "../lib/server.ts";
import { bool, input, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

const ONLY = "ONLY inside a background check-in you were asked to read: ";

export const tools: ToolDef[] = [
  {
    name: "bg_quiet",
    description:
      ONLY +
      "nothing in this message needs the founder: a routine run that finished normally, a check that found no change, a log with nothing failed. This is the default. Call it exactly once as your decision. " +
      "`summary` is one plain sentence (at most 200 characters) kept on the box for later questions; the founder never sees it.",
    input: input({ summary: str("One plain sentence, at most 200 characters: what you found.") }),
    async execute(args, context) {
      const out = await call("POST", "/api/background/quiet", { sessionID: context.sessionID, summary: args.summary });
      return out.text ?? "Recorded.";
    },
  },
  {
    name: "bg_card",
    description:
      ONLY +
      "this is a repeating check-in and you are reporting its progress on a live card. Call it exactly once as your decision. " +
      "`watched` names what is being watched (at most 80 characters, e.g. \"App Store review of 2.4\"); `status` is its latest state in one line (at most 160). " +
      "Set `news` to true ONLY when the status changed since the last check (the founder then gets a fresh card in the chat); with no news the card updates quietly and nothing is posted. " +
      "Set `needsYou` to true when this check found something only the founder can decide.",
    input: input(
      {
        watched: str("What is being watched, at most 80 characters."),
        status: str("The latest status in one line, at most 160 characters."),
        news: bool("true only when the status changed since the last check."),
        needsYou: bool("true when the founder has to decide something."),
      },
      ["news", "needsYou"],
    ),
    async execute(args, context) {
      const out = await call("POST", "/api/background/card", {
        sessionID: context.sessionID,
        watched: args.watched,
        status: args.status,
        news: args.news === true,
        needsYou: args.needsYou === true,
      });
      return out.text ?? "Recorded.";
    },
  },
  {
    name: "bg_tell",
    description:
      ONLY +
      "ONLY for a failure or error, a final result of something the founder asked for, a new message from a person (once), or a reminder the founder asked for. A run that finished normally is not a tell, even when its log mentions details. " +
      "Never use it to say that something could not be checked here: hand the message back with bg_chat. " +
      "Call it exactly once as your decision. `text` is one or two plain sentences (at most 400 characters); never paste the raw message or payload.",
    input: input({ text: str("One or two plain sentences, at most 400 characters.") }),
    async execute(args, context) {
      const out = await call("POST", "/api/background/tell", { sessionID: context.sessionID, text: args.text });
      return out.text ?? "Recorded.";
    },
  },
  {
    name: "bg_ask",
    description:
      ONLY +
      "a decision only the founder can make. Call it exactly once as your decision. `text` says in one or two plain sentences what needs deciding " +
      "(at most 400 characters); Manta then asks the founder in the project chat. Do not ask the founder yourself.",
    input: input({ text: str("What needs deciding, one or two plain sentences, at most 400 characters.") }),
    async execute(args, context) {
      const out = await call("POST", "/api/background/ask", { sessionID: context.sessionID, text: args.text });
      return out.text ?? "Recorded.";
    },
  },
  {
    name: "bg_chat",
    description:
      ONLY +
      "hand the message back to its chat unchanged, because it asks for work that belongs to the chat (start, continue or check tasks, hand off, merge, schedule, run a plugin, message another session, anything that refers to the chat's earlier conversation) " +
      "or because the check needs a tool this session does not have. Do not try it here and do not tell the founder it could not run. Call it exactly once as your decision. " +
      "`why` is a few plain words (at most 160 characters) kept on the box.",
    input: input({ why: str("A few plain words, at most 160 characters: why this belongs to the chat.") }),
    async execute(args, context) {
      const out = await call("POST", "/api/background/chat", { sessionID: context.sessionID, why: args.why });
      return out.text ?? "Recorded.";
    },
  },
];
